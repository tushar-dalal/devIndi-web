// Tests for the two store functions, with Supabase and Dodo Payments simulated.
// Run from the devIndi folder:  node --test admin/store/functions/functions.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import * as hook from "./dodo-webhook/index.ts";
import * as admin from "./admin-orders/index.ts";

const TEST_SECRET = "whsec_" + btoa("test-secret-0123456789abcdef");
const LIVE_SECRET = "whsec_" + btoa("live-secret-0123456789abcdef");
const ADMIN_EMAIL = "owner@example.com";
const ADMIN_PASSWORD = "correct horse battery staple";
const NOW = Date.parse("2026-12-01T10:00:00Z");

async function sha256Hex(t: string) {
  const b = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(t));
  return Array.from(new Uint8Array(b)).map((x) => x.toString(16).padStart(2, "0")).join("");
}

// A tiny fake of Supabase's REST API + Dodo's API.
function world(opts: { keys?: any[]; dbFails?: boolean; pages?: Record<string, any[]>; patchFails?: boolean } = {}) {
  const db: Record<string, any> = { store_orders: new Map(), store_license_keys: new Map(), store_events: [] as any[] };
  const keys = opts.keys ?? [];
  const calls: string[] = [];
  const pk: Record<string, string> = { store_orders: "order_id", store_license_keys: "key_id" };
  const fetchFn = async (input: any, init: any = {}) => {
    const url = new URL(String(input));
    const method = (init.method || "GET").toUpperCase();
    calls.push(`${method} ${url.host}${url.pathname}`);
    if (url.host === "db.test") {
      if (opts.dbFails) return new Response("boom", { status: 500 });
      const table = url.pathname.split("/").pop()!;
      if (method === "POST") {
        const rows = JSON.parse(init.body);
        if (table === "store_events") db.store_events.push(...rows);
        else for (const r of rows) db[table].set(r[pk[table]], { ...(db[table].get(r[pk[table]]) || {}), ...r });
        return new Response(null, { status: 201 });
      }
      let all: any[] = table === "store_events" ? db.store_events : [...db[table].values()];
      for (const [k, v] of url.searchParams) {
        if (v.startsWith("eq.")) all = all.filter((r) => String(r[k]) === v.slice(3));
      }
      return new Response(JSON.stringify(all), { status: 200 });
    }
    if (url.host === "test.dodopayments.com" || url.host === "live.dodopayments.com") {
      const m = url.pathname.match(/^\/license_keys\/([\w-]+)$/);
      if (m && method === "PATCH") {
        if (opts.patchFails) return new Response("{}", { status: 500 });
        const k = keys.find((x) => x.id === m[1]);
        if (!k) return new Response("{}", { status: 404 });
        assert.deepEqual(JSON.parse(init.body), { disabled: true });
        k.status = "disabled";
        return new Response(JSON.stringify(k));
      }
      const res = url.pathname.slice(1);
      const page = Number(url.searchParams.get("page_number") || "0");
      const size = Number(url.searchParams.get("page_size") || "10");
      let items: any[] = res === "license_keys" && !opts.pages?.license_keys ? keys : (opts.pages?.[res] ?? []);
      const cust = url.searchParams.get("customer_id");
      if (cust) items = items.filter((k) => k.customer_id === cust);
      const slice = items.slice(page * size, page * size + size);
      return new Response(JSON.stringify({ items: slice }));
    }
    return new Response("not found", { status: 404 });
  };
  const env: Record<string, string> = {
    SUPABASE_URL: "https://db.test", SUPABASE_SERVICE_ROLE_KEY: "service-key",
    DODO_WEBHOOK_SECRET_TEST: TEST_SECRET, DODO_WEBHOOK_SECRET_LIVE: LIVE_SECRET,
    DODO_API_KEY_TEST: "dodo_test_key",
  };
  return { db, calls, env, deps: { env: (k: string) => env[k], fetch: fetchFn as any, sleep: async () => {}, now: () => NOW } };
}

const payment = (extra: any = {}) => ({
  business_id: "bus_1", type: "payment.succeeded", timestamp: "2026-12-01T09:59:00Z",
  data: { payload_type: "Payment", payment_id: "pay_1001", status: "succeeded", total_amount: 149900, tax: 0,
    currency: "INR", settlement_amount: 1750, settlement_currency: "USD",
    customer: { customer_id: "cus_1", name: "Asha Verma", email: "asha@example.com" },
    product_cart: [{ product_id: "pdt_shotly", quantity: 1 }], created_at: "2026-12-01T09:58:00Z", ...extra },
});
const refund = (extra: any = {}) => ({
  business_id: "bus_1", type: "refund.succeeded", timestamp: "2026-12-02T10:00:00Z",
  data: { payload_type: "Refund", refund_id: "ref_1", payment_id: "pay_1001", amount: 149900, currency: "INR",
    is_partial: false, status: "succeeded", created_at: "2026-12-02T10:00:00Z", ...extra },
});
const dodoKey = (id: string, status = "active") => ({ id, key: `SHOT-${id}-ABCD-EFGH-WXYZ`, status, customer_id: "cus_1",
  payment_id: "pay_1001", product_id: "pdt_shotly", activations_limit: 3, instances_count: 1, created_at: "2026-12-01T09:58:05Z" });

async function send(w: any, payload: any, opts: { secret?: string; ts?: number; id?: string } = {}) {
  const body = JSON.stringify(payload);
  const id = opts.id ?? "msg_" + Math.random().toString(36).slice(2);
  const ts = String(Math.floor((opts.ts ?? NOW) / 1000));
  const sig = await hook.sign(opts.secret ?? TEST_SECRET, id, ts, body);
  return hook.handle(new Request("https://fn.test/dodo-webhook", { method: "POST", body,
    headers: { "webhook-id": id, "webhook-timestamp": ts, "webhook-signature": `v1,${sig}` } }), w.deps);
}
const events = (w: any, name: string) => w.db.store_events.filter((e: any) => e.event_name === name);

test("rejects notifications that aren't signed by Dodo", async () => {
  const w = world();
  const res = await send(w, payment(), { secret: "whsec_" + btoa("someone-else") });
  assert.equal(res.status, 401);
  assert.equal(w.db.store_orders.size, 0);
});

test("rejects old (replayed) notifications", async () => {
  const w = world();
  const res = await send(w, payment(), { ts: NOW - 10 * 60 * 1000 });
  assert.equal(res.status, 401);
});

test("saves a new test-mode order", async () => {
  const w = world();
  const res = await send(w, payment());
  assert.equal(res.status, 200);
  const row = w.db.store_orders.get("pay_1001");
  assert.equal(row.customer_email, "asha@example.com");
  assert.equal(row.status, "paid");
  assert.equal(row.test_mode, true);
  assert.equal(row.settlement_amount, 1750);
  assert.equal(events(w, "payment.succeeded")[0].outcome, "ok");
  assert.match(events(w, "payment.succeeded")[0].detail, /1499\.00 INR/);
});

test("the live signing secret marks orders as live", async () => {
  const w = world();
  await send(w, payment(), { secret: LIVE_SECRET });
  assert.equal(w.db.store_orders.get("pay_1001").test_mode, false);
});

test("saves license keys without the full key", async () => {
  const w = world();
  const res = await send(w, { type: "license_key.created", data: { payload_type: "LicenseKey", ...dodoKey("lic_7") } });
  assert.equal(res.status, 200);
  const row = w.db.store_license_keys.get("lic_7");
  assert.equal(row.key_short, "SHOT…WXYZ");
  assert.equal(row.order_id, "pay_1001");
  assert.ok(!JSON.stringify(row).includes("ABCD-EFGH"));
});

test("full refund disables the order's key and logs it", async () => {
  const keys = [dodoKey("lic_7")];
  const w = world({ keys });
  await send(w, payment());
  const res = await send(w, refund());
  assert.equal(res.status, 200);
  assert.ok(w.calls.includes("PATCH test.dodopayments.com/license_keys/lic_7"));
  assert.equal(keys[0].status, "disabled");
  assert.equal(w.db.store_license_keys.get("lic_7").disabled, true);
  const o = w.db.store_orders.get("pay_1001");
  assert.equal(o.status, "refunded");
  assert.equal(o.refunded_amount, 149900);
  const ev = events(w, "key_disable")[0];
  assert.equal(ev.outcome, "ok");
  assert.match(ev.detail, /disabled after the refund/);
});

test("ignores other customers' and other orders' keys", async () => {
  const other = { ...dodoKey("lic_8"), payment_id: "pay_2000" };
  const keys = [dodoKey("lic_7"), other];
  const w = world({ keys });
  await send(w, payment());
  await send(w, refund());
  assert.equal(other.status, "active");
});

test("a key known only from its notification is still disabled", async () => {
  const keys = [{ ...dodoKey("lic_7"), customer_id: "cus_other" }];
  const w = world({ keys });
  await send(w, { type: "license_key.created", data: keys[0] });
  await send(w, payment());
  await send(w, refund());
  assert.equal(keys[0].status, "disabled");
});

test("a repeated refund notification is handled once", async () => {
  const w = world({ keys: [dodoKey("lic_7")] });
  await send(w, payment());
  await send(w, refund({ is_partial: true, amount: 50000 }));
  await send(w, refund({ is_partial: true, amount: 50000 }));
  assert.equal(w.db.store_orders.get("pay_1001").refunded_amount, 50000);
});

test("partial refund keeps the key active", async () => {
  const keys = [dodoKey("lic_7")];
  const w = world({ keys });
  await send(w, payment());
  await send(w, refund({ is_partial: true, amount: 50000 }));
  assert.ok(!w.calls.some((c) => c.startsWith("PATCH")));
  assert.equal(keys[0].status, "active");
  assert.equal(w.db.store_orders.get("pay_1001").status, "partial_refund");
  assert.equal(events(w, "key_disable")[0].outcome, "skipped");
});

test("partial refunds that add up to the whole price disable the key", async () => {
  const keys = [dodoKey("lic_7")];
  const w = world({ keys });
  await send(w, payment());
  await send(w, refund({ refund_id: "ref_a", is_partial: true, amount: 100000 }));
  await send(w, refund({ refund_id: "ref_b", is_partial: true, amount: 49900 }));
  assert.equal(keys[0].status, "disabled");
  assert.equal(w.db.store_orders.get("pay_1001").status, "refunded");
});

test("an already-disabled key is left alone", async () => {
  const w = world({ keys: [dodoKey("lic_7", "disabled")] });
  await send(w, payment());
  await send(w, refund());
  assert.ok(!w.calls.some((c) => c.startsWith("PATCH")));
  assert.match(events(w, "key_disable")[0].detail, /already disabled/);
});

test("a lost chargeback disables the key", async () => {
  const keys = [dodoKey("lic_7")];
  const w = world({ keys });
  await send(w, payment());
  const res = await send(w, { type: "dispute.lost", data: { payload_type: "Dispute", dispute_id: "dsp_1", payment_id: "pay_1001" } });
  assert.equal(res.status, 200);
  assert.equal(keys[0].status, "disabled");
  assert.equal(w.db.store_orders.get("pay_1001").status, "chargeback");
});

test("without an API key it logs that the key needs disabling by hand", async () => {
  const w = world({ keys: [dodoKey("lic_7")] });
  delete w.env.DODO_API_KEY_TEST;
  await send(w, payment());
  const res = await send(w, refund());
  assert.equal(res.status, 200);
  const ev = events(w, "key_disable")[0];
  assert.equal(ev.outcome, "error");
  assert.match(ev.detail, /by hand/);
});

test("if Dodo refuses, it logs that the key needs disabling by hand", async () => {
  const w = world({ keys: [dodoKey("lic_7")], patchFails: true });
  await send(w, payment());
  await send(w, refund());
  const ev = events(w, "key_disable")[0];
  assert.equal(ev.outcome, "error");
  assert.match(ev.detail, /refused.*by hand/);
});

test("database trouble returns an error so Dodo retries", async () => {
  const w = world({ dbFails: true });
  const res = await send(w, payment());
  assert.equal(res.status, 500);
});

// ---- admin-orders --------------------------------------------------------------
async function adminWorld() {
  const p = (id: string, extra: any = {}) => ({ ...payment().data, payment_id: id, ...extra });
  const w = world({ pages: {
    payments: [p("pay_1001"), p("pay_1002"), p("pay_1003", { refund_status: "full" }), p("pay_9", { status: "failed" })],
    refunds: [{ refund_id: "ref_1", payment_id: "pay_1003", amount: 149900, is_partial: false, status: "succeeded", created_at: "2026-12-02T10:00:00Z" },
              { refund_id: "ref_2", payment_id: "pay_1002", amount: 20000, is_partial: true, status: "succeeded", created_at: "2026-12-03T10:00:00Z" }],
    license_keys: [dodoKey("lic_7"), dodoKey("lic_8")],
  } });
  w.env.ADMIN_LOGIN_HASH = await sha256Hex(ADMIN_EMAIL + ":" + ADMIN_PASSWORD);
  return w;
}
const ask = (w: any, body: any, origin = "https://devindi.in") =>
  admin.handle(new Request("https://fn.test/admin-orders", { method: "POST", body: JSON.stringify(body),
    headers: { "Content-Type": "application/json", Origin: origin } }), w.deps);

test("admin: wrong password gets nothing", async () => {
  const w = await adminWorld();
  w.db.store_orders.set("pay_1001", { order_id: "pay_1001", customer_email: "asha@example.com" });
  const res = await ask(w, { email: ADMIN_EMAIL, password: "guess", action: "list" });
  assert.equal(res.status, 401);
  assert.ok(!(await res.text()).includes("asha"));
});

test("admin: right password lists orders, from devindi.in only", async () => {
  const w = await adminWorld();
  await send(w, payment());
  const res = await ask(w, { email: "  OWNER@example.com ", password: ADMIN_PASSWORD, action: "list" });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("access-control-allow-origin"), "https://devindi.in");
  assert.equal((await res.json()).orders.length, 1);
  const other = await ask(w, { email: ADMIN_EMAIL, password: ADMIN_PASSWORD, action: "list" }, "https://evil.example");
  assert.equal(other.headers.get("access-control-allow-origin"), null);
});

test("admin: sync copies paid orders, refunds and keys", async () => {
  const w = await adminWorld();
  const res = await ask(w, { email: ADMIN_EMAIL, password: ADMIN_PASSWORD, action: "sync" });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.orders.length, 3);
  assert.equal(body.keys.length, 2);
  assert.match(body.note, /test: 3 order\(s\), 2 refund\(s\), 2 license key\(s\)/);
  assert.equal(w.db.store_orders.get("pay_1003").status, "refunded");
  assert.equal(w.db.store_orders.get("pay_1002").status, "partial_refund");
  assert.equal(w.db.store_orders.get("pay_1002").refunded_amount, 20000);
  assert.equal(w.db.store_orders.get("pay_1001").status, "paid");
});

test("admin: sync keeps what notifications saved (tax, settlement)", async () => {
  const w = await adminWorld();
  await send(w, payment());
  await ask(w, { email: ADMIN_EMAIL, password: ADMIN_PASSWORD, action: "sync" });
  assert.equal(w.db.store_orders.get("pay_1001").settlement_amount, 1750);
});

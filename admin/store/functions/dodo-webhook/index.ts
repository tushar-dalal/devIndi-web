// Supabase Edge Function: dodo-webhook
//
// Dodo Payments calls this whenever a payment, refund, dispute or license key changes. It:
//   1. checks the notification really came from Dodo (Standard Webhooks signature),
//   2. saves a private copy of the order / license key in Supabase (store_* tables),
//   3. on a FULL refund (or a lost chargeback), disables that order's license keys
//      through the Dodo API, so Shotly stops working at its next check,
//   4. writes every step to store_events, so the admin Orders page can show what happened.
//
// Self-contained (no imports) so it can be pasted into the Supabase dashboard editor.
// Secrets it needs (Supabase -> Edge Functions -> Secrets). Set the test pair now and the
// live pair at go-live; a missing pair just means that mode isn't accepted:
//   DODO_WEBHOOK_SECRET_TEST / DODO_WEBHOOK_SECRET_LIVE   the endpoint's "whsec_..." signing secret
//   DODO_API_KEY_TEST        / DODO_API_KEY_LIVE          an API key, used to disable keys
// SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are provided by Supabase automatically.
// "Verify JWT" must be OFF for this function: Dodo can't send a Supabase token.

declare const Deno: any;

export interface Deps {
  env: (name: string) => string | undefined;
  fetch: typeof fetch;
  now?: () => number;
}

export type Mode = "live" | "test";
export const DODO_API: Record<Mode, string> = { live: "https://live.dodopayments.com", test: "https://test.dodopayments.com" };
const TOLERANCE_SECONDS = 5 * 60;
const enc = new TextEncoder();

const webhookSecret = (deps: Deps, mode: Mode) => deps.env(mode === "live" ? "DODO_WEBHOOK_SECRET_LIVE" : "DODO_WEBHOOK_SECRET_TEST") || "";
const apiKey = (deps: Deps, mode: Mode) => deps.env(mode === "live" ? "DODO_API_KEY_LIVE" : "DODO_API_KEY_TEST") || "";

// ---- signature (Standard Webhooks: HMAC-SHA256 of "id.timestamp.body") ---------------
function b64ToBytes(s: string): Uint8Array {
  const bin = atob(s);
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}
function bytesToB64(b: Uint8Array): string {
  let s = "";
  for (const x of b) s += String.fromCharCode(x);
  return btoa(s);
}

export async function sign(secret: string, id: string, timestamp: string, body: string): Promise<string> {
  const raw = b64ToBytes(secret.startsWith("whsec_") ? secret.slice(6) : secret);
  const key = await crypto.subtle.importKey("raw", raw, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(`${id}.${timestamp}.${body}`));
  return bytesToB64(new Uint8Array(sig));
}

function sameText(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export async function verifySignature(secret: string, h: { id: string; timestamp: string; signature: string },
                                      body: string, nowMs: number): Promise<boolean> {
  if (!secret || !h.id || !h.timestamp || !h.signature) return false;
  const ts = Number(h.timestamp);
  if (!Number.isFinite(ts) || Math.abs(nowMs / 1000 - ts) > TOLERANCE_SECONDS) return false;
  let expected: string;
  try {
    expected = await sign(secret, h.id, h.timestamp, body);
  } catch {
    return false; // secret isn't valid base64
  }
  // The header can hold several space-separated "v1,<sig>" entries (during a secret rotation).
  return h.signature.split(" ").some((part) => {
    const [version, sig] = part.split(",");
    return version === "v1" && !!sig && sameText(sig, expected);
  });
}

// ---- database (Supabase REST, with the service-role key) ----------------------
function dbHeaders(deps: Deps): Record<string, string> {
  const key = deps.env("STORE_SERVICE_KEY") || deps.env("SUPABASE_SERVICE_ROLE_KEY") || "";
  const h: Record<string, string> = { apikey: key, "Content-Type": "application/json" };
  if (!key.startsWith("sb_")) h.Authorization = `Bearer ${key}`; // legacy JWT keys also go here
  return h;
}

async function select(deps: Deps, query: string): Promise<any[]> {
  const res = await deps.fetch(`${deps.env("SUPABASE_URL")}/rest/v1/${query}`, { headers: dbHeaders(deps) });
  if (!res.ok) throw new Error(`Reading ${query.split("?")[0]} failed (${res.status}): ${await res.text()}`);
  return await res.json();
}

async function upsert(deps: Deps, table: string, rows: object[], onConflict: string): Promise<void> {
  if (!rows.length) return;
  const url = `${deps.env("SUPABASE_URL")}/rest/v1/${table}?on_conflict=${onConflict}`;
  const res = await deps.fetch(url, {
    method: "POST",
    headers: { ...dbHeaders(deps), Prefer: "resolution=merge-duplicates,return=minimal" },
    body: JSON.stringify(rows),
  });
  if (!res.ok) throw new Error(`Saving to ${table} failed (${res.status}): ${await res.text()}`);
}

async function logEvent(deps: Deps, e: { event_name: string; object_id?: string; test_mode?: boolean; outcome: string; detail?: string }) {
  try {
    const res = await deps.fetch(`${deps.env("SUPABASE_URL")}/rest/v1/store_events`, {
      method: "POST",
      headers: { ...dbHeaders(deps), Prefer: "return=minimal" },
      body: JSON.stringify([{ object_id: null, test_mode: false, detail: null, ...e }]),
    });
    if (!res.ok) console.error("store_events insert failed", res.status, await res.text());
  } catch (err) {
    console.error("store_events insert failed", err);
  }
}

// ---- turning Dodo objects into rows ------------------------------------------
export function orderStatus(p: any): string {
  if (p.refund_status === "full") return "refunded";
  if (p.refund_status === "partial") return "partial_refund";
  if (p.status === "succeeded") return "paid";
  return p.status || "unknown";
}

export function orderRow(p: any, test: boolean): Record<string, unknown> {
  const c = p.customer || {};
  const item = (p.product_cart || [])[0] || {};
  return {
    order_id: String(p.payment_id),
    status: orderStatus(p),
    test_mode: test,
    customer_id: c.customer_id ?? null,
    customer_name: c.name ?? null,
    customer_email: c.email ?? null,
    product_id: item.product_id ?? null,
    product_name: item.name ?? null,
    currency: p.currency ?? null,
    tax: p.tax ?? null,
    total: p.total_amount ?? null,
    settlement_amount: p.settlement_amount ?? null,
    settlement_currency: p.settlement_currency ?? null,
    created_at: p.created_at ?? null,
    updated_at: p.updated_at ?? p.created_at ?? null,
    synced_at: new Date().toISOString(),
    raw: p,
  };
}

// Only the first and last four characters are stored, never the full key.
export function shortKey(key: unknown): string | null {
  const k = String(key ?? "").trim();
  return k.length > 10 ? `${k.slice(0, 4)}…${k.slice(-4)}` : null;
}

export function keyRow(k: any, test: boolean): Record<string, unknown> {
  return {
    key_id: String(k.id),
    order_id: k.payment_id ?? null,
    key_short: shortKey(k.key),
    status: k.status ?? null,
    disabled: k.status === "disabled",
    activation_limit: k.activations_limit ?? null,
    instances_count: k.instances_count ?? null,
    product_id: k.product_id ?? null,
    customer_id: k.customer_id ?? null,
    test_mode: test,
    created_at: k.created_at ?? null,
    expires_at: k.expires_at ?? null,
    synced_at: new Date().toISOString(),
  };
}

// ---- disabling keys after a refund or lost chargeback ---------------------------
const q = encodeURIComponent;

async function findKeys(deps: Deps, mode: Mode, key: string, orderId: string): Promise<any[]> {
  const found = new Map<string, any>();
  // Dodo can list keys by customer (not by payment), so look the customer up first.
  const order = (await select(deps, `store_orders?select=customer_id&order_id=eq.${q(orderId)}`))[0];
  if (order?.customer_id) {
    for (let page = 0; page < 20; page++) {
      const res = await deps.fetch(`${DODO_API[mode]}/license_keys?customer_id=${q(order.customer_id)}&page_size=100&page_number=${page}`,
        { headers: { Authorization: `Bearer ${key}` } });
      if (!res.ok) throw new Error(`Couldn't look up the order's keys (${res.status}).`);
      const items: any[] = (await res.json()).items || [];
      for (const k of items) if (k.payment_id === orderId) found.set(String(k.id), k);
      if (items.length < 100) break;
    }
  }
  // Plus any key we were told about by a license_key.created notification.
  for (const s of await select(deps, `store_license_keys?select=key_id,key_short,status&order_id=eq.${q(orderId)}`)) {
    if (!found.has(s.key_id)) found.set(s.key_id, { id: s.key_id, status: s.status, _short: s.key_short });
  }
  return [...found.values()];
}

export async function disableKeysForOrder(deps: Deps, mode: Mode, orderId: string, why: string): Promise<void> {
  const test = mode === "test";
  const key = apiKey(deps, mode);
  const fail = (detail: string, id = orderId) =>
    logEvent(deps, { event_name: "key_disable", object_id: id, test_mode: test, outcome: "error", detail });
  if (!key) {
    await fail(`DODO_API_KEY_${mode.toUpperCase()} is not set, so the key wasn't disabled. Disable it by hand in Dodo (Sales › License Keys).`);
    return;
  }
  let keys: any[];
  try {
    keys = await findKeys(deps, mode, key, orderId);
  } catch (err) {
    await fail(`${err instanceof Error ? err.message : err} Disable it by hand in Dodo (Sales › License Keys).`);
    return;
  }
  if (!keys.length) {
    await logEvent(deps, { event_name: "key_disable", object_id: orderId, test_mode: test, outcome: "skipped",
      detail: "No license keys found for this order." });
    return;
  }
  for (const k of keys) {
    const short = shortKey(k.key) || k._short || k.id;
    if (k.status === "disabled") {
      await logEvent(deps, { event_name: "key_disable", object_id: String(k.id), test_mode: test, outcome: "skipped",
        detail: `Key ${short} was already disabled.` });
      continue;
    }
    const res = await deps.fetch(`${DODO_API[mode]}/license_keys/${q(String(k.id))}`, {
      method: "PATCH",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ disabled: true }),
    });
    if (res.ok) {
      let updated: any = {};
      try { updated = await res.json(); } catch { /* empty body is fine */ }
      const row = keyRow({ ...k, ...updated, id: k.id, status: "disabled" }, test);
      if (!row.key_short) delete row.key_short; // keep the short form we already have
      await upsert(deps, "store_license_keys", [row], "key_id");
      await logEvent(deps, { event_name: "key_disable", object_id: String(k.id), test_mode: test, outcome: "ok",
        detail: `Key ${short} disabled after the ${why} of order ${orderId}.` });
    } else {
      await fail(`Dodo refused to disable key ${short} (${res.status}). Disable it by hand.`, String(k.id));
    }
  }
}

// ---- the request handler -------------------------------------------------------
function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

// Dodo amounts are in the smallest unit (paise, cents).
const amount = (minor: unknown, currency: unknown) =>
  typeof minor === "number" ? `${(minor / 100).toFixed(2)} ${currency ?? ""}`.trim() : "amount unknown";

async function alreadyDone(deps: Deps, event: string, objectId: string): Promise<boolean> {
  const rows = await select(deps, `store_events?select=id&event_name=eq.${q(event)}&object_id=eq.${q(objectId)}&outcome=eq.ok&limit=1`);
  return rows.length > 0;
}

export async function handle(req: Request, deps: Deps): Promise<Response> {
  if (req.method !== "POST") return json(405, { error: "POST only" });
  if (!webhookSecret(deps, "live") && !webhookSecret(deps, "test")) {
    return json(500, { error: "Neither DODO_WEBHOOK_SECRET_TEST nor DODO_WEBHOOK_SECRET_LIVE is set" });
  }
  const raw = await req.text();
  const h = {
    id: req.headers.get("webhook-id") || "",
    timestamp: req.headers.get("webhook-timestamp") || "",
    signature: req.headers.get("webhook-signature") || "",
  };
  const nowMs = (deps.now || Date.now)();
  let mode: Mode | null = null;
  for (const m of ["live", "test"] as Mode[]) {
    if (await verifySignature(webhookSecret(deps, m), h, raw, nowMs)) { mode = m; break; }
  }
  if (!mode) return json(401, { error: "Bad signature" });
  const test = mode === "test";

  let payload: any;
  try {
    payload = JSON.parse(raw);
  } catch {
    return json(400, { error: "Body isn't JSON" });
  }
  const event: string = payload?.type || "unknown";
  const d = payload?.data || {};
  const objectId = String(d.refund_id || d.dispute_id || d.payment_id || d.id || "") || undefined;

  try {
    if (event === "payment.succeeded") {
      await upsert(deps, "store_orders", [orderRow(d, test)], "order_id");
      const who = d.customer?.email ? ` from ${d.customer.email}` : "";
      await logEvent(deps, { event_name: event, object_id: String(d.payment_id), test_mode: test, outcome: "ok",
        detail: `Order ${d.payment_id}${who}, ${amount(d.total_amount, d.currency)}.` });
    } else if (event === "refund.succeeded") {
      const orderId = String(d.payment_id);
      if (d.refund_id && await alreadyDone(deps, event, String(d.refund_id))) return json(200, { ok: true, duplicate: true });
      const order = (await select(deps, `store_orders?select=total,refunded_amount&order_id=eq.${q(orderId)}`))[0] || {};
      const refunded = (order.refunded_amount || 0) + (d.amount || 0);
      const full = d.is_partial === false || (!!order.total && refunded >= order.total);
      await upsert(deps, "store_orders", [{
        order_id: orderId, status: full ? "refunded" : "partial_refund", test_mode: test, refunded: true,
        refunded_amount: refunded, refunded_at: d.created_at ?? new Date().toISOString(), synced_at: new Date().toISOString(),
      }], "order_id");
      await logEvent(deps, { event_name: event, object_id: String(d.refund_id || orderId), test_mode: test, outcome: "ok",
        detail: `${full ? "Full" : "Partial"} refund of order ${orderId}: ${amount(d.amount, d.currency)}.` });
      if (full) {
        await disableKeysForOrder(deps, mode, orderId, "refund");
      } else {
        await logEvent(deps, { event_name: "key_disable", object_id: orderId, test_mode: test, outcome: "skipped",
          detail: "Partial refund: the license key stays active." });
      }
    } else if (event === "dispute.opened") {
      await logEvent(deps, { event_name: event, object_id: objectId, test_mode: test, outcome: "ok",
        detail: `The buyer of order ${d.payment_id} disputed the charge with their bank. Respond in Dodo (Sales › Disputes).` });
    } else if (event === "dispute.lost") {
      const orderId = String(d.payment_id);
      await upsert(deps, "store_orders", [{ order_id: orderId, status: "chargeback", test_mode: test, synced_at: new Date().toISOString() }], "order_id");
      await logEvent(deps, { event_name: event, object_id: objectId, test_mode: test, outcome: "ok",
        detail: `Chargeback lost for order ${orderId}; the money went back to the buyer.` });
      await disableKeysForOrder(deps, mode, orderId, "chargeback");
    } else if (event === "license_key.created") {
      await upsert(deps, "store_license_keys", [keyRow(d, test)], "key_id");
      await logEvent(deps, { event_name: event, object_id: String(d.id), test_mode: test, outcome: "ok",
        detail: `Key ${shortKey(d.key) ?? d.id} for order ${d.payment_id ?? "?"}, ${d.activations_limit ?? "unlimited"} PC(s).` });
    } else {
      await logEvent(deps, { event_name: event, object_id: objectId, test_mode: test, outcome: "skipped",
        detail: "Not an event this function handles." });
    }
    return json(200, { ok: true });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(msg);
    await logEvent(deps, { event_name: event, object_id: objectId, test_mode: test, outcome: "error", detail: msg.slice(0, 500) });
    return json(500, { error: "Couldn't save; Dodo will retry." });
  }
}

if (typeof Deno !== "undefined" && Deno.serve) {
  Deno.serve((req: Request) => handle(req, { env: (k) => Deno.env.get(k), fetch: (...args) => fetch(...args) }));
}

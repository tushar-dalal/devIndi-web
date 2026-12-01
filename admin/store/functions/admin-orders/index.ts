// Supabase Edge Function: admin-orders
//
// The devIndi admin Orders page asks this function for the private order records.
// It only answers when it's sent your real admin email and password: it hashes them
// exactly like admin/index.html does and compares with ADMIN_LOGIN_HASH, here on the
// server, where a visitor can't skip the check.
//
//   POST { email, password, action: "list" }  -> orders, license keys and recent events
//   POST { email, password, action: "sync" }  -> first copies every order, refund and key
//                                               from Dodo Payments (fills gaps), then lists
//
// Self-contained (no imports) so it can be pasted into the Supabase dashboard editor.
// Secrets (Supabase -> Edge Functions -> Secrets):
//   ADMIN_LOGIN_HASH  the EXPECTED_HASH value from admin/index.html
//   DODO_API_KEY_TEST / DODO_API_KEY_LIVE   only needed for "sync" (each mode with a key is synced)
//   ADMIN_ORIGINS     optional; comma-separated sites allowed to call this
//                     (default: https://devindi.in, https://www.devindi.in, http://localhost:8743)
// "Verify JWT" must be OFF for this function (it does its own check).

declare const Deno: any;

export interface Deps {
  env: (name: string) => string | undefined;
  fetch: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}

const DODO_API = { live: "https://live.dodopayments.com", test: "https://test.dodopayments.com" } as const;
type Mode = keyof typeof DODO_API;
const DEFAULT_ORIGINS = "https://devindi.in,https://www.devindi.in,http://localhost:8743";

async function sha256Hex(text: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

function sameText(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export async function isAdmin(deps: Deps, email: unknown, password: unknown): Promise<boolean> {
  const expected = (deps.env("ADMIN_LOGIN_HASH") || "").trim().toLowerCase();
  if (!expected || typeof email !== "string" || typeof password !== "string" || !password) return false;
  return sameText(await sha256Hex(email.trim().toLowerCase() + ":" + password), expected);
}

// ---- database -----------------------------------------------------------------
function dbHeaders(deps: Deps): Record<string, string> {
  const key = deps.env("STORE_SERVICE_KEY") || deps.env("SUPABASE_SERVICE_ROLE_KEY") || "";
  const h: Record<string, string> = { apikey: key, "Content-Type": "application/json" };
  if (!key.startsWith("sb_")) h.Authorization = `Bearer ${key}`;
  return h;
}

async function select(deps: Deps, query: string): Promise<any[]> {
  const res = await deps.fetch(`${deps.env("SUPABASE_URL")}/rest/v1/${query}`, { headers: dbHeaders(deps) });
  if (!res.ok) throw new Error(`Reading ${query.split("?")[0]} failed (${res.status}): ${await res.text()}`);
  return await res.json();
}

async function upsert(deps: Deps, table: string, rows: object[], onConflict: string): Promise<void> {
  for (let i = 0; i < rows.length; i += 200) {
    const res = await deps.fetch(`${deps.env("SUPABASE_URL")}/rest/v1/${table}?on_conflict=${onConflict}`, {
      method: "POST",
      headers: { ...dbHeaders(deps), Prefer: "resolution=merge-duplicates,return=minimal" },
      body: JSON.stringify(rows.slice(i, i + 200)),
    });
    if (!res.ok) throw new Error(`Saving to ${table} failed (${res.status}): ${await res.text()}`);
  }
}

async function logEvent(deps: Deps, row: Record<string, unknown>) {
  try {
    await deps.fetch(`${deps.env("SUPABASE_URL")}/rest/v1/store_events`, {
      method: "POST",
      headers: { ...dbHeaders(deps), Prefer: "return=minimal" },
      body: JSON.stringify([row]),
    });
  } catch { /* the log is best-effort */ }
}

// ---- rows (same mapping as dodo-webhook) ----------------------------------------
function orderStatus(p: any): string {
  if (p.refund_status === "full") return "refunded";
  if (p.refund_status === "partial") return "partial_refund";
  if (p.status === "succeeded") return "paid";
  return p.status || "unknown";
}

// The list endpoints return fewer fields than notifications, so sync only writes these
// columns and leaves the rest (tax, settlement amount, raw) as the notification saved them.
function listOrderRow(p: any, test: boolean, r: { amount: number; at: string | null; full: boolean } | undefined) {
  const c = p.customer || {};
  let status = orderStatus(p);
  if (r && r.amount > 0 && (status === "paid" || status === "partial_refund")) status = r.full ? "refunded" : "partial_refund";
  return {
    order_id: String(p.payment_id), status, test_mode: test, customer_id: c.customer_id ?? null,
    customer_name: c.name ?? null, customer_email: c.email ?? null, currency: p.currency ?? null,
    total: p.total_amount ?? null, created_at: p.created_at ?? null,
    refunded: !!r && r.amount > 0, refunded_amount: r && r.amount > 0 ? r.amount : null, refunded_at: r?.at ?? null,
    synced_at: new Date().toISOString(),
  };
}

function shortKey(key: unknown): string | null {
  const k = String(key ?? "").trim();
  return k.length > 10 ? `${k.slice(0, 4)}…${k.slice(-4)}` : null;
}

function keyRow(k: any, test: boolean): Record<string, unknown> {
  return {
    key_id: String(k.id), order_id: k.payment_id ?? null, key_short: shortKey(k.key), status: k.status ?? null,
    disabled: k.status === "disabled", activation_limit: k.activations_limit ?? null,
    instances_count: k.instances_count ?? null, product_id: k.product_id ?? null, customer_id: k.customer_id ?? null,
    test_mode: test, created_at: k.created_at ?? null, expires_at: k.expires_at ?? null,
    synced_at: new Date().toISOString(),
  };
}

// ---- pulling everything from Dodo ------------------------------------------------
async function pullAll(deps: Deps, mode: Mode, apiKey: string, resource: string): Promise<any[]> {
  const out: any[] = [];
  for (let page = 0; page < 200; page++) {
    const res = await deps.fetch(`${DODO_API[mode]}/${resource}?page_size=100&page_number=${page}`, {
      headers: { Authorization: `Bearer ${apiKey}` },
    });
    if (!res.ok) throw new Error(`Dodo ${mode} ${resource} request failed (${res.status})`);
    const items: any[] = (await res.json()).items || [];
    out.push(...items);
    if (items.length < 100) break;
  }
  return out;
}

async function sync(deps: Deps): Promise<string> {
  const modes = (["test", "live"] as Mode[]).filter((m) => deps.env(m === "live" ? "DODO_API_KEY_LIVE" : "DODO_API_KEY_TEST"));
  if (!modes.length) throw new Error("Neither DODO_API_KEY_TEST nor DODO_API_KEY_LIVE is set, so there's nothing to sync from.");
  const parts: string[] = [];
  for (const mode of modes) {
    const apiKey = deps.env(mode === "live" ? "DODO_API_KEY_LIVE" : "DODO_API_KEY_TEST")!;
    const test = mode === "test";
    const payments = (await pullAll(deps, mode, apiKey, "payments")).filter((p) => p.status === "succeeded");
    const refunds = (await pullAll(deps, mode, apiKey, "refunds")).filter((r) => r.status === "succeeded");
    const keys = await pullAll(deps, mode, apiKey, "license_keys");
    const byPayment = new Map<string, { amount: number; at: string | null; full: boolean }>();
    for (const r of refunds) {
      const cur = byPayment.get(r.payment_id) || { amount: 0, at: null, full: false };
      cur.amount += r.amount || 0;
      if (r.is_partial === false) cur.full = true;
      if (r.created_at && (!cur.at || r.created_at > cur.at)) cur.at = r.created_at;
      byPayment.set(r.payment_id, cur);
    }
    const rows = payments.map((p) => {
      const r = byPayment.get(p.payment_id);
      if (r && p.total_amount && r.amount >= p.total_amount) r.full = true;
      return listOrderRow(p, test, r);
    });
    await upsert(deps, "store_orders", rows, "order_id");
    await upsert(deps, "store_license_keys", keys.map((k) => keyRow(k, test)), "key_id");
    parts.push(`${mode}: ${rows.length} order(s), ${refunds.length} refund(s), ${keys.length} license key(s)`);
  }
  const detail = `Copied from Dodo Payments. ${parts.join("; ")}.`;
  await logEvent(deps, { event_name: "sync", outcome: "ok", detail, test_mode: false, object_id: null });
  return detail;
}

// ---- handler ------------------------------------------------------------------
function cors(deps: Deps, origin: string | null): Record<string, string> {
  const allowed = (deps.env("ADMIN_ORIGINS") || DEFAULT_ORIGINS).split(",").map((s) => s.trim());
  const h: Record<string, string> = {
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "content-type, authorization, apikey, x-client-info",
    Vary: "Origin",
  };
  if (origin && allowed.includes(origin)) h["Access-Control-Allow-Origin"] = origin;
  return h;
}

export async function handle(req: Request, deps: Deps): Promise<Response> {
  const headers = { ...cors(deps, req.headers.get("origin")), "Content-Type": "application/json" };
  const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers });
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers });
  if (req.method !== "POST") return reply(405, { error: "POST only" });

  let body: any = {};
  try {
    body = await req.json();
  } catch {
    return reply(400, { error: "Body isn't JSON" });
  }
  if (!(await isAdmin(deps, body.email, body.password))) {
    await (deps.sleep || ((ms) => new Promise((r) => setTimeout(r, ms))))(800); // slow down guessing
    return reply(401, { error: "Wrong admin email or password." });
  }
  try {
    let note = "";
    if (body.action === "sync") note = await sync(deps);
    const [orders, keys, events] = await Promise.all([
      select(deps, "store_orders?select=order_id,status,test_mode,customer_name,customer_email,product_id,product_name,currency,tax,total,settlement_amount,settlement_currency,refunded,refunded_at,refunded_amount,created_at,updated_at&order=created_at.desc.nullslast&limit=2000"),
      select(deps, "store_license_keys?select=*&limit=5000"),
      select(deps, "store_events?select=*&order=received_at.desc&limit=200"),
    ]);
    return reply(200, { orders, keys, events, note });
  } catch (err) {
    return reply(500, { error: err instanceof Error ? err.message : String(err) });
  }
}

if (typeof Deno !== "undefined" && Deno.serve) {
  Deno.serve((req: Request) => handle(req, { env: (k) => Deno.env.get(k), fetch: (...args) => fetch(...args) }));
}

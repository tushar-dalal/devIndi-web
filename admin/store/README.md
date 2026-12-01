# Store records and automatic refunds

What this sets up:

- **A private copy of every Dodo Payments order, refund and license key** in Supabase, shown on
  **Admin › Orders** (`admin/orders.html`) with search, totals, CSV export and an activity log.
- **Automatic key disabling:** when an order is **fully** refunded (or a chargeback is lost), its
  license key is disabled through the Dodo API, so Shotly stops working at its next check.
  Partial refunds (e.g. a goodwill discount) are recorded but leave the key working.

```
Dodo Payments ──(signed webhook)──► dodo-webhook ──► store_orders / store_license_keys / store_events
                                         │
                                         └─ full refund / lost chargeback ──► Dodo API: disable the key
admin/orders.html ──(your admin email + password)──► admin-orders ──► reads the tables
```

**Privacy:** unlike the analytics tables, these hold buyers' names and emails, so the public
key in `analytics/config.js` can't read them. Only the two functions can, using Supabase's
service-role key, which never leaves Supabase. Full license keys are never copied, only the
short form (first and last four characters).

**Test and live side by side:** Dodo keeps test mode and live mode completely separate (separate
API keys, separate webhook secrets). Both functions accept either; whichever secret a
notification is signed with decides whether the order is marked *test*. Set up the test pair now
and add the live pair when your account is verified.

## One-time setup (about 15 minutes)

### 1. Create (or upgrade) the tables
Supabase › **SQL Editor** › New query › paste all of `supabase-store-setup.sql` › **Run**.
If you ran the old Lemon Squeezy version, this upgrades it in place. Old Lemon Squeezy test orders
stay in the table; to clear them, run `delete from store_orders where order_id not like 'pay_%';`
and `delete from store_license_keys where key_id not like 'lic_%';`.

### 2. Create a Dodo API key
Dodo dashboard (in **Test mode**) › **Developer › API Keys** › create a key named "Supabase".
Copy it straight into step 4. Don't paste it anywhere else.

### 3. Create the functions
Supabase › **Edge Functions** › **Deploy a new function** › **Via editor**:

1. Name it **`dodo-webhook`**, replace the sample code with all of
   `functions/dodo-webhook/index.ts`, and deploy.
2. Open **`admin-orders`** (or create it) and replace its code with
   `functions/admin-orders/index.ts`, and deploy.
3. For **both**, open the function's **Settings** and turn **off** "Enforce JWT verification"
   (Verify JWT). Dodo can't send a Supabase token, and the admin function does its own
   password check.
4. If the old **`lemon-webhook`** function exists, delete it.

### 4. Point Dodo at it, then add the secrets
Dodo dashboard (in **Test mode**) › **Developer › Webhooks** › **Add endpoint**:

- **URL:** `https://pbrcuqgqtuivxmuyrujo.supabase.co/functions/v1/dodo-webhook`
- **Events:** `payment.succeeded`, `refund.succeeded`, `dispute.opened`, `dispute.lost`,
  `license_key.created` (or leave "all events" on; the rest are logged as skipped)

Open the endpoint and copy its **signing secret** (starts with `whsec_`). Then
Supabase › **Edge Functions › Secrets** › add:

| Name | Value |
|---|---|
| `DODO_WEBHOOK_SECRET_TEST` | the test endpoint's signing secret |
| `DODO_API_KEY_TEST` | the test API key from step 2 |
| `ADMIN_LOGIN_HASH` | the `EXPECTED_HASH` value in `admin/index.html` (already set if you did the old setup) |

Remove `LEMON_WEBHOOK_SECRET` and `LEMON_API_KEY` if they're there.

**At go-live**, repeat steps 2 and 4 in **Live mode** and add `DODO_WEBHOOK_SECRET_LIVE` and
`DODO_API_KEY_LIVE`.

### 5. Check it works
1. Make a test purchase from the product's test payment link (card `4242 4242 4242 4242`,
   any future date, any CVC).
2. Open **Admin › Orders** on devindi.in, confirm your admin email and password. The order is
   there with a *test* tag, and its license key under it.
3. Refund it in Dodo (**Sales › Payments** › the payment › Refund). Click **Refresh**: the
   order shows *refunded*, the key shows *disabled*, and the Activity list says
   "Key … disabled after the refund".
4. **Sync from Dodo** copies every order, refund and key across at any time, in case a
   notification was ever missed. (The totals use what Dodo pays you; orders seen only
   through Sync show their price until a notification fills that in.)

## Good to know

- If a step fails (say the API key expired), the Activity list shows it in red with
  "disable it by hand" (Dodo › **Sales › License Keys**). Dodo retries failed notifications for
  about a day and a half.
- Dodo marks its `/license_keys` API as legacy (it's moving to "entitlements"), but it still
  works. If Dodo ever retires it, key disabling will log errors and need updating.
- The admin password check runs on the server, but the hash in `admin/index.html` is public,
  so keep the admin password long and unique.
- Tests (simulated Dodo and Supabase): `node --test admin/store/functions/functions.test.ts`

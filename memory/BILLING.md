# Billing and entitlement (R38, #42)

Clyde has **two paid plans: `starter` ($2.99/mo, hard monthly caps) and `clyde` ($12.99/mo, included limits plus pay-per-use overage at a fixed 50% gross margin net of Polar's fee)**. **Neither is for sale yet:** the site calls them "Coming soon" with no price, and checkout is off (see [Checkout](#checkout)). There is also a **tight free allocation**, announced as the first 10 accounts, and Wen is on the comp **`owner`** plan with no limits (Wen, 2026-11-15). All user-facing text says Clyde, never "memory".

Clyde sells through a merchant of record: **Polar** first, **Paddle** as the fallback. Polar is the legal seller, so it handles sales tax, VAT, invoices, refunds and chargebacks. It pays out to Wen's Canadian bank through Stripe Connect Express. It charges 5% + 50¢ a sale, 1.5% more on non-US cards, and nothing a month.

Two settings in `memory.setting` open things up, and both are off until they say `on`:

1. `open_signup` lets new people make an account.
2. `checkout_open` lets anyone buy or switch a plan. It also needs the provider's secrets in Vault.

While `open_signup` is off, sign-in works exactly as before: only allowlisted emails get in, and nobody is charged or sees a 402. Turn `open_signup` on only once tenancy (R25, #29) gives each owner their own memory. Without tenancy, a paying stranger would read Wen's.

## The access rule

Every agent and owner request whose credential has an **owner** (a Supabase Auth user id) goes through one check, `entitled()`, called from `authenticate()` in `auth.ts`. The owner gets a plan:

| The owner is | Plan |
|---|---|
| a confirmed email on `memory.allowed_email` | that row's `plan`. Wen's is `owner`, which has no limits. Others default to `clyde`, with its limits as hard caps and no overage. |
| holding an entitlement in state `paid` that hasn't ended | the entitlement's `plan` (`starter` or `clyde`) |
| holding one of the free plan's seats (`memory.account.free_slot`, see [Free seats](#free-seats)) | `free` |
| anyone else | none: 402 |

A plan with `open = false` gets nowhere. MCP `tools/call` and every HTTP route answer **402** with what the person can do now. No message has a price or a link to buy. MCP `initialize` and `tools/list` still answer 200, so a client like claude.ai can connect and show the message. A request from a blocked country gets **451**, and so does an owner whose billing country was blocked.

Some credentials have no owner, and the check never runs for them: Wen's runtime, admin, research, backup and cron tokens, and devices claimed before R38.

The answer is cached per owner for `MEMORY_ENTITLEMENT_TTL_MS`, 60,000 ms by default. A revoke, refund, plan change or allowlist removal therefore reaches every instance within a minute. The instance that receives a webhook drops its own cached answer at once. A lookup that fails answers 503, so the check fails closed. Each response carries `Server-Timing: entitlement;dur=<ms>;desc="db"|"cache"`.

## Plans are data

Each tier is one row of `memory.plan`, and each limit is a column. A null limit means no limit.

| Column | Enforced as |
|---|---|
| `open` | false: 402 everywhere |
| `recalls_month`, `remembers_month` | MCP recall and `POST /recall`; MCP remember and `POST /entries`. Counted in `memory.usage`, reset on the 1st (UTC) |
| `openai_tokens_month` | Every OpenAI token a request spends, embeds and judges alike, lands on its owner's counter. At the cap, remember is refused and recall serves keyword ranks, degraded, spending nothing. |
| `blob_bytes_total` | The most file bytes an account holds, a hard stop on every plan. What is used is the sum of `memory.blob.size`, archive batches left out, plus the uploads `upload_blob` promised room to in the last 2 hours. It is added up under a lock at each write, so nothing drifts and a delete gives its room back at once. |
| `egress_bytes_month` | File downloads a month through `get_blob` and `GET /blobs`, a hard stop, counted in `memory.usage` under the same name before a link is given out. Exports never count. |
| `max_file_bytes` | Each file is under this many bytes: 15,000,000. |
| `allow_binary_blobs` | false: Markdown and text files only. The type, name and kind are checked first, then the bytes: strict UTF-8 with no NUL. |
| `connected_agents` | Computers claimed with `POST /devices/claim` and not revoked |
| `burst_calls` / `burst_seconds` | A sliding window shared by every instance, counting MCP `tools/call`, `POST /entries` and `POST /recall`. Hooks are never counted. |
| `artifacts` | false: remember with artifacts, `get_blob`, `upload_blob` and `GET /blobs` refused |
| `features` | jsonb, for flags the design adds |
| `overage` | true (clyde): a limit is what the price includes. Past it, the call goes on and its cost goes to `overage_micro_usd_month`. That cost is invocations at $2/M and OpenAI tokens at the highest price. File storage and downloads never go past their limits, so they add no overage. Only subscribers are billed. An allowlisted owner on clyde gets hard caps. |
| `overage_ceiling_micro_usd_month` | The most overage a month may run up; then 429. Seeded at $20. |
| `seats` | How many new people the plan takes, ever |
| `price_micro_usd_month`, `listed`, `margin_floor` | The cost test holds every listed plan to its margin floor |
| `product_ids` | `{"polar": "<product id>", "paddle": "<price id>"}` |

On a plan without overage, a paid owner past a cap gets **429**, naming the cap and its reset date, and a free owner gets **402**, saying when the limit resets or what to do instead, such as replacing a note. A message never suggests something the free plan refuses. Reads such as `get_entry`, `get_blob` and `check_messages` never count.

A computer asking for wakes (`/wake/*`) never counts either, and writes nothing to `memory.usage` on any plan. Supabase still counts those calls: see [Wakes](DEPLOY.md#wakes) for what to change before many computers enroll.

The seeded rows follow memory/CLYDE-DESIGN.md (R50 #55, R59 #64) and migration `20261122010000`:

- **free** has the seats in `plan.seats`, sharing the monthly API pool in `pool_spend_cap_micro_usd_month`. Each account holds up to 25 notes (one that a newer note replaced doesn't count, so a full account can still replace), with 50 recalls, 15 remembers, and 300K tokens a month across 2 computers, no stored files, no quest board, and no overage. A refusal says to keep the file in Google Drive, S3 or R2 and save the link.
- **starter** costs $2.99 a month and includes hard monthly caps: up to 600 stored notes, 600 recalls, 200 remembers, 100 MB of Markdown and text files (`100000000` bytes, each under 15 MB, no binary files), 1 GB of downloads (`1000000000` bytes), 500K OpenAI tokens, and 3 computers, with 20 calls per 10 s, no quest board, and no overage. It is `listed`, with a `margin_floor` of 0.20 (23.4% net margin under `PLANNED`).
- **clyde** costs $12.99 and includes unlimited stored notes, 2,000 recalls, 500 remembers, 5 GB of any files (`5000000000` bytes, each under 15 MB), 10 GB of downloads (`10000000000` bytes), 1.5M OpenAI tokens, the quest board, and 10 computers, with 20 calls per 10 s. Files and downloads stop at their limits. Past the others, overage is billed up to a ceiling of $20 a month. It is `listed`, with a `margin_floor` of 0.75.
- **partner** is $0, by invite. It has no monthly limits on notes, recalls or tokens. Files default to 5 GB and downloads to 10 GB a month, and an override raises either for one account.
- **owner** has no limits but the 15 MB per file.

### One account's own limits

`memory.account_limit_override` has one row per account, and each column that is set wins over its plan's: `blob_bytes_total`, `egress_bytes_month`, `max_file_bytes`, `allow_binary_blobs`, `entries_total`, `recalls_month`, `writes_month`, `ai_tokens_month` and `computers_max`. `unlimited_storage` and `unlimited_egress` lift those two altogether. A null is the plan's own. `effectiveLimits()` in `billing/entitlement.ts` joins the two where the plan is looked up, so every route and the usage report see the same numbers within a minute.

The main owner sets one signed in, with `GET` and `POST /admin/overrides`. Everyone else gets 403. In the SQL editor:

```sql
select memory.set_account_override('<owner_id>', p_blob_bytes_total => 20000000000, p_reason => 'why');
```

Each call writes the whole row, so name every limit that should stay raised. A `max_file_bytes` over 15 MB also raises the bucket's own limit, and the project's global limit in the Storage settings has to be at least as high. An override goes with the account when it is deleted.

**Changing the free plan takes two edits:** the `free` row, which the server enforces and quotes in its messages, and `FREE` in `proxy/plan.js`, which every page and llms.txt read. `launch_test.ts` fails when the migrations and the site disagree. The pool's size isn't on the site.

`GET /seats` answers `{"seats": "open"}`, `"full"` or, while `open_signup` is off, `"closed"`, never a count (`billing/seats.ts`). On heyclyde.me the Worker asks once a minute at most and answers 503 when it can't tell, and the site says so.

## Free seats

The free plan takes `plan.seats` new people, 10 at launch, one seat each (migration `20261229220000`). `memory.free_seat` is the count, and every seat is given under one lock, by `memory.take_free_seat`.

- **One person** is an address in lower case without its `+tag`, and for Gmail without dots and with `googlemail.com` read as `gmail.com`. The table keeps a keyed hash of that, never the address. The key is the Vault secret `person_hash_key`, which the migration makes. Never replace it: every seat given before would stop matching its person. Restoring the database without it does the same.
- **A seat stays spent.** Deleting an account keeps the hash and that month's use counts. The same person coming back gets the seat and the counts back.
- **Who can take one:** a confirmed address that came through Clyde's own sign-up (the site, the installer, or an app, by email, Google or GitHub). An account made straight at Supabase Auth gets none.
- **Who doesn't count:** accounts from before the migration, paid plans, invites and the allowlist.
- **An invite and a paid plan:** redeeming an invite ends the paid plan it replaces, so `POST /me/invite/redeem` answers 409 with `state: "ends_paid_plan"` and changes nothing until it's sent again with `end_paid_plan: true`. The workspace asks the person first.
- With no seat left, a new person hears it before any email goes out, or right after Google or GitHub. If the key, the count or Supabase Auth fails, nobody gets a seat and they hear to try again.

To take more people: `update memory.plan set seats = 20 where id = 'free';`, and change `FREE` in `proxy/plan.js`.

To take back a seat after a live test, run this as `postgres` in the SQL editor. No route or token reaches it, and it leaves an audit row without the address. Without it, no seat ever reopens. It says `true` when that person had a seat:

```sql
select memory.give_seat_back('the-test-address@example.com');
```

To watch it, `POST /billing/guard` and the console's cost reading carry `seats`: given, refused because full, refused as the same person, new people's emails in the last day, and how often the daily total was reached.

## Overage and the usage meter

Every hour, pg_cron calls `POST /billing/usage/report` with the cron secret. For each subscriber whose `overage_micro_usd_month` is ahead of `overage_reported_micro_usd_month`, this month or last, it sends one Polar event, `clyde_overage`, with:

- `external_customer_id`: the owner
- `metadata.cost_micro_usd`: the cost
- `metadata.charge_micro_usd = ceil(cost / (1 - 0.50 - 0.065))`

After the 6.5% Polar takes, that charge leaves a 50% gross margin. Once Polar accepts the event, the delta is recorded as reported, and a failed one is retried next hour.

In Polar, set this up once:

1. A meter named `clyde_overage`. It filters on event name `clyde_overage` and sums `metadata.charge_micro_usd`.
2. A metered price on the Clyde product: $0.000001 per unit, which is 0.0001 cents.

Paddle has no meter here.

Change a tier with SQL or the console: `PUT /api/v1/billing/plans/<id>` with any of the columns. A change takes hold within the cache's minute, with no deploy. The Clyde design (memory/CLYDE-DESIGN.md) sets the real tiers.

**Margin:** one subscriber using every cap, all tokens priced at $0.15 per million, and Supabase Pro's $25 shared by 20 users. `billing/cost.ts` holds the model, downloads at $0.09 per GB included, and `limits.test.ts`, `plans.test.ts` and `billing.test.ts` in `harness/test/memory` check it against the plan table. CI holds each listed plan to its floor in the last column, where the 20 users also share the payout fee and what Pro includes: 100 GB of storage and 250 GB of downloads. All 20 at their caps fit in that.

| Plan | Payout fee on 1 subscriber, nothing of Pro's allowance | 20 users, nothing of Pro's allowance | 20 users sharing Pro's allowance (`PLANNED`) |
|---|---|---|---|
| `starter`: $2.99, 500K tokens, 100 MB and 1 GB of downloads | costs $4.52 | costs $2.38, a **20.4%** margin | costs $2.29, a **23.4%** margin (floor 0.20 ✓) |
| `clyde`: $12.99, 1.5M tokens, 5 GB and 10 GB of downloads | costs $6.26 (≤ $7.00 ✓) | costs $4.12, a **68.3%** margin | costs $3.11, a **76.0%** margin (floor 0.75 ✓) |

**Clyde's worst case is 68.3%, under its 75% floor.** It takes a subscriber who stores all 5 GB and downloads all 10 GB in a month when Pro's allowance is already used up, which counts some of Pro's $25 twice. Downloads are $0.90 of it. Once stored files pass 100 GB or downloads pass 250 GB a month, work out the margin again without the allowance.

Overage carries its own margin of 50%, so it never lowers this one.

## Webhooks

`POST https://memory.heyclyde.me/billing/polar` (also `/billing/polar/webhook`) and `/billing/paddle`. These routes take no bearer token, only the provider's signature:

- **Polar** uses Standard Webhooks. The headers are `webhook-id`, `webhook-timestamp` and `webhook-signature: v1,<base64>`, an HMAC-SHA256 over `id.timestamp.body`. The key is the base64 after `whsec_`. Endpoints made before 2026-09-08 instead use the UTF-8 bytes of the whole secret, and memory tries both.
- **Paddle** uses `Paddle-Signature: ts=…;h1=<hex>` over `ts:body`.

A delivery is refused when:

- its signature is wrong or missing: 400
- its timestamp is more than 300 s from now, either way: 400
- its body is over 2,000,000 bytes: 413
- the webhook secret isn't in Vault: 503

Each event id applies once (`memory.billing_event`). An event older than the newest one applied for that owner never changes access. An event for an owner with no `memory.account` row is acknowledged with 200 and stores nothing.

| Polar event | Effect |
|---|---|
| `subscription.created` (incomplete) | pending, no access |
| `subscription.active`, `.updated`, `.uncanceled`; status active, trialing or past_due | paid. `past_due` keeps access while Polar retries the card. |
| `subscription.canceled` with `cancel_at_period_end` | paid until `current_period_end` |
| `subscription.revoked` | lapsed |
| `order.refunded`, fully refunded | refunded, and memory revokes the subscription, since a refund alone keeps billing it |
| `order.refunded`, partial | no change |

A subscription whose billing country is blocked is cancelled and refunded through the provider API, and its state becomes `blocked`. The account is marked with the country, its computers are deleted, and its next call gets 451. Each cancel and refund is recorded once it succeeds (`memory.billing_action`). If one fails, the webhook answers 500, and a redelivery retries only what failed.

## Blocked regions

`billing/regions.ts` holds the one list: the EU 27, Iceland, Liechtenstein, Norway, the UK and Switzerland, plus Quebec (`CA-QC`). Every check asks `isBlocked()`:

- sign-up on the consent page: 451, with nothing written and no email sent
- an unpaid tool call: 451 instead of the 402
- checkout: 451
- the webhook's billing country: cancel and refund

A request from a blocked place is refused while it comes from there, and the account works again from anywhere else. `GET /me/export` and `DELETE /me` work from everywhere. Only a blocked billing country closes an account.

The country comes from Cloudflare. The Worker at memory.heyclyde.me overwrites `cf-ipcountry` and `cf-region-code` from `request.cf`, and the function trusts them only on requests that carry the proxy's secret. Unknown (`XX`) and Tor (`T1`) count as blocked. Polar's checkout takes no country restriction, so the webhook is the backstop for a VPN. Paddle's subscription payload has no address, so for Paddle the check stops at sign-up and checkout.

## Sign-up (open_signup on)

`/oauth/consent` asks for an email, then sends a Supabase OTP link with `create_user: true`. Limits:

- **5 emails an hour** to one person, from anywhere, whichever way they come in.
- **5 sign-ins an hour** from one client address. The installer's question before its email counts apart, up to 20.
- **30 emails a day** to new people, all together, or what the setting `new_email_daily_max` says. People already in aren't counted. The installer may send only while the day's total is under two thirds of that, rounded down (20 of the 30), and the rest is for the website and apps.
- The website's sign-in form and the installer send through `/auth/v1/otp` on heyclyde.me, which the Worker hands to the function, so they share these counts.
- A sign-up straight to the function, not through memory.heyclyde.me, is refused with 403 unless the email is allowlisted.
- The website's form (`/invite`, POST `/invite/signup`) has the same limits and takes a Cloudflare Turnstile token too (R93). It answers only the Worker.

Approving then works for any confirmed user. Turning `open_signup` off stops new people. Allowlisted addresses and everyone who already has a confirmed account still get a sign-in link and keep working (R93).

An account without a seat asks for one again at each sign-in check, so raising `seats` reaches them when they come back. Without a seat or a plan they can still read, export and delete what's theirs, and redeem an invite.

### Only the owner (owner_only)

`memory.setting owner_only` keeps everyone but the owner out for a while. Turning off `open_signup` only stops new people, and this stops the ones already in too. Only the exact word `on` turns it on. No row, `off`, `ON`, `true` and an empty value all leave it off.

On:

```sql
insert into memory.setting (name, value) values ('owner_only', 'on') on conflict (name) do update set value = 'on' returning name, value;
```

Off:

```sql
update memory.setting set value = 'off' where name = 'owner_only' returning name, value;
```

- **How fast.** Each running server reads the setting at most once a minute, so on and off each take up to 60 seconds. Wait 61 before checking. Nothing needs a deploy or a restart.
- **Who stays in.** Only the account whose id is the setting `owner_id`, with its computers, apps and website sign-in. It doesn't go by plan, so another account on plan `owner`, such as the store reviewer's, is kept out. Clyde's own runtime, console, research, backup and cron credentials keep working. With no `owner_id` set, no account gets in.
- **What everyone else gets.** 503 with `Retry-After: 300` and "Clyde is closed for a check right now. Nothing you saved is lost. Try again later." That holds for apps, computers, hooks, the website, export, account deletion, invites, the installer and every sign-in. No sign-in email goes out. Nobody is signed out, so the same tokens work again once it's off.
- **MCP apps** still connect and list their tools. A tool call gets the 503, and a batch with a tool call in it gets that one 503 for the whole batch.
- **Computers with no owner.** A `memory.device` row whose `owner_id` is empty is refused too. Set it before turning this on if the owner still uses one.
- **What stays.** Nothing of anyone's is deleted. Background jobs, billing webhooks and `/billing/lapse` carry on.

Some things outlast the minute. A signed download link already handed out works until it expires, 60 seconds after it was made. An export already streaming runs to its end. A signed upload link keeps its own time limit, and it can only write.

Turn it off, and wait the minute, before going back to a version of the function from before this setting. That version doesn't read it, so everyone would be let in at once.

Counters (`memory.usage`, `memory.burst`, `memory.openai_usage`) are written outside the request's own transaction, so nobody waits in line behind a row while a model answers (R92). A call that fails after it was counted stays counted.

## Checkout

Checkout is off unless `memory.setting checkout_open` is `on`. Off, `GET /billing/checkout` answers 403 and `POST /me/billing/upgrade` answers 403, both saying paid plans are coming soon, and neither calls the provider. Webhooks, cancels, refunds and usage reports don't read the setting, so paid accounts carry on. Nothing links to checkout now, so opening it also means putting the links and prices back.

To open it, once the provider is set up:

```sql
insert into memory.setting (name, value) values ('checkout_open', 'on') on conflict (name) do update set value = 'on';
```

`GET /billing/checkout?owner=<auth uid>`, when it's on:

1. checks the country (451).
2. checks that the owner has an account (404).
3. creates a Polar checkout with `external_customer_id = <owner>` for the plan's product. The plan is `?plan=`, else the `checkout_plan` setting, which defaults to `clyde`.
4. answers 302 to it.

While no product id or API token is set, it answers the same 403. `billing_provider = paddle` in `memory.setting` switches checkout to Paddle.

## Tenancy seam (R25)

Everything billing stores is keyed by the owner's Supabase Auth user id. That id lives in `Principal.owner` in `auth.ts`:

- for an OAuth client's JWT, its `sub`
- for a sign-in, its `sub`
- for a device token, `memory.device.owner_id`, set by `/devices/claim`

`memory.account` maps the id to its email. Tenancy adds `owner_id` to the data tables and scopes every query by `Principal.owner`. It also extends the blocked-country delete in `billing/webhooks.ts` to the owner's entries, blobs, messages, retrievals and events. Until then, keep `open_signup` off.

## Secrets (Vault)

| Name | What |
|---|---|
| `gemini_key` | Gemini Decisions API (`gemini-decision-1`) judge key; requires $5 minimum Prepay balance on AI Studio billing, set via `./memory/hooks/set-gemini-key.sh` (falls back to `openai_key` / `gpt-6-luna` when absent) |
| `polar_api_token` | Organization access token: checkout, revoke, refund, list orders |
| `polar_webhook_secret` | The endpoint's `whsec_…` |
| `paddle_api_key`, `paddle_webhook_secret` | Only for the fallback |

Set any of these with `PUT /api/v1/secrets/<name> {"value": "…"}` and the admin token. `billing_setup.sh` sets the Polar ones for you.

Environment variables:

- `POLAR_API_URL`: `https://sandbox-api.polar.sh` for the sandbox.
- `PADDLE_API_URL`
- `MEMORY_ENTITLEMENT_TTL_MS`

## Setting it up

Wen does steps 1 to 4. Each needs an account or bank details, which only he can enter:

1. **Sandbox account.** Go to https://sandbox.polar.sh and sign up with GitHub or email. Create an organization, `heyclyde`. Sandbox accounts are separate from production ones.
2. **Sandbox token.** In the sandbox, go to Settings → Developers → **New token**. Name it `memory`, with no expiry, and tick these scopes:
   - `products:read`, `products:write`
   - `checkouts:write`
   - `subscriptions:read`, `subscriptions:write`
   - `orders:read`
   - `refunds:write`
   - `webhooks:read`, `webhooks:write`

   Copy the token.
3. **Production account.** Go to https://polar.sh, sign up, and create the organization `heyclyde`. Under Settings → **Payouts**, connect Stripe: choose Canada, an individual, and your bank account. Then make a token as in step 2, in production.
4. **Hand over the tokens.** In a terminal, run this for production:

   ```sh
   cd memory && POLAR_TOKEN='<paste the production token>' ./billing_setup.sh
   cd memory && POLAR_TOKEN='<paste the production token>' PLAN=starter CAD_CENTS=419 ./billing_setup.sh
   ```

   For the sandbox, against a Supabase branch's function URL:

   ```sh
   POLAR_TOKEN='<sandbox token>' POLAR_API=https://sandbox-api.polar.sh MEMORY_URL=<branch url> ./billing_setup.sh
   ```

   The script creates the `Clyde` (or `Starter` with `PLAN=starter`) product at the plan's price, and the webhook endpoint `https://memory.heyclyde.me/billing/polar`, subscribed to the eight events above. It stores `polar_webhook_secret` and `polar_api_token` in Vault and sets the plan's `product_ids`. Polar requires a price in the organization's default currency, which for Pennywhistle software is CAD, so Clyde also carries CAD 17.99 (`CAD_CENTS=1799`) plus its metered overage price, and Starter carries CAD 4.19 (`CAD_CENTS=419`). Production products: `clyde` `b71524f6-d19b-4912-8fd7-7a830c79a142` (set up 2026-11-15) and `starter` `d939d4b2-f42a-44c4-863d-62b0d6dbc2f3` (set up 2026-11-22).

The lead agent then checks the result. It reads `select count(*) from vault.decrypted_secrets where name in ('polar_api_token','polar_webhook_secret')`, which should return 2. It also lists Polar's products and webhook endpoints.

Opening for customers is a separate step, done after tenancy lands:

```sql
insert into memory.setting (name, value) values ('open_signup', 'on') on conflict (name) do update set value = 'on';
```

## Console API

All of these take the admin token.

- `GET /api/v1/billing/plans`
- `PUT /api/v1/billing/plans/<id>`: creates or updates a plan, with an audit row.
- `GET /api/v1/billing/entitlements[?state=paid]`: each account with its allowlist plan and subscription.
- `GET /api/v1/billing/usage/<owner>`: that owner's counters.
- `PUT` / `DELETE /api/v1/secrets/<openai_key|gemini_key|polar_api_token|polar_webhook_secret|paddle_api_key|paddle_webhook_secret>`
- `POST /billing/usage/report`: cron secret only. Pg_cron calls it hourly.

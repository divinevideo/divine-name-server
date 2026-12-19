# Divine Name Server

A Cloudflare Worker that gives Divine members a human-readable identity: a `username` that works as a NIP-05 Nostr address, an ActivityPub/WebFinger handle, an ATProto handle, and a profile page at `username.divine.video`. One name, resolvable across the open social protocols.

The Worker owns the username registry, a public reservation and claiming flow, and an admin console. It runs on the public edge (not the ArgoCD-managed GKE stack) and mirrors its read model to Fastly KV so `divine-router` can answer identity lookups at the edge. Because it publishes the public identity model that other services consume, deploy it alongside `divine-router`, `pds.divine.video`, and `entryway.divine.video`.

## Features

- **Username claiming** — Members claim a username with a NIP-98 signed HTTP request that proves ownership of their Nostr key. No sessions, no passwords.
- **Public reservation flow** — A pre-claim reservation path (`names.divine.video`) that gates names behind a Cashu payment or an invite code, confirms ownership by email, and expires unconfirmed holds after 48 hours.
- **NIP-05 verification** — Serves `/.well-known/nostr.json` at both the root domain (`alice@divine.video`) and the per-user subdomain (`_@alice.divine.video`).
- **Subdomain profiles** — `https://alice.divine.video/` renders the Divine web app shell with the user's profile pre-injected, plus Open Graph and Twitter card tags for rich sharing.
- **Lightning addresses (off by default)** — `alice@divine.video` can be paid from any Lightning wallet, with the payment landing in the member's own Cashu wallet. The Worker hands out invoices but cannot redeem them. See [Lightning addresses](#lightning-addresses).
- **ActivityPub discovery** — WebFinger and NodeInfo endpoints make `@alice@divine.video` resolvable on the fediverse and let Divine be counted as an instance.
- **ATProto handles** — Links a username to a `did:plc:` identity so `alice.divine.video` resolves as an ATProto handle (served by `divine-router` from the mirrored record).
- **Admin console** — A React admin UI plus API for reserving, revoking, burning, assigning, restoring, and tagging usernames, with search, stats, and CSV export.
- **Edge mirror** — Every change is reconciled to Fastly KV via a durable sync queue and an hourly cron, so edge reads stay consistent with the D1 source of truth.
- **Recoverable account deletion** — Username release uses an owner-authenticated prepare/rollback lifecycle and a service-authenticated permanent finalize step.
- **One owned name per pubkey** — A partial unique index guarantees each pubkey holds at most one active or pending-release username; claiming a new one auto-revokes the old one.

## Architecture

The Divine Name Server is a **single Cloudflare Worker** (`src/index.ts`, built on [Hono](https://hono.dev)) that behaves differently depending on the hostname it is serving:

| Hostname | Purpose |
|----------|---------|
| `divine.video` | Root NIP-05 (`/.well-known/nostr.json`), WebFinger, NodeInfo |
| `alice.divine.video` | Per-user subdomain: profile page + subdomain NIP-05 |
| `names.divine.video` | Public landing page, reservation flow, email confirmation |
| `names.admin.divine.video` | Admin UI (React SPA) and admin API |

### Storage

- **Cloudflare D1** (`DB`) — The source of truth: the `usernames` registry, `reserved_words`, reservations, tags, and the Fastly sync queue.
- **Cloudflare KV** (`SESSION_KV`) — Keycast OAuth admin sessions.
- **Fastly KV** — An edge mirror of the active username read model, consumed by `divine-router` to answer NIP-05 and ATProto handle lookups close to the user. D1 writes are pushed to Fastly on the request path and reconciled hourly by cron.

### How identity resolves

- **Root NIP-05** — `GET https://divine.video/.well-known/nostr.json?name=alice` returns the single mapping for `alice`. The endpoint requires a `name` parameter (it does not dump the full registry) and falls back to a dot-stripped lookup for legacy dotted handles.
- **Subdomain NIP-05** — `GET https://alice.divine.video/.well-known/nostr.json` returns the user's pubkey under the reserved `_` name, with relay hints when present.
- **Subdomain profile** — `GET https://alice.divine.video/` fetches the Divine web app shell, injects `window.__DIVINE_USER__` (pubkey, npub, display name, avatar pulled from `relay.divine.video`), rewrites the OG/Twitter meta tags, and returns the HTML so the SPA can render the profile. Static assets pass through to the origin.
- **ActivityPub** — `GET /.well-known/webfinger?resource=acct:alice@divine.video` returns a JRD pointing at the user's profile and ActivityPub actor URL. `/.well-known/nodeinfo` and `/nodeinfo/2.1` advertise the instance.

Service subdomains (`names`, `www`, `login`, `pds`, `feed`, `labeler`, `relay`, `media`) are excluded from user-profile routing.

### Admin authentication

Admin API routes are guarded on two axes:

1. **Hostname guard** — Admin routes only activate on `names.admin.divine.video` (or `localhost`/`admin.localhost` in development), so the same Worker on `names.divine.video` cannot reach them.
2. **Authentication** — A request must carry either a cryptographically verified Cloudflare Access JWT (`Cf-Access-Jwt-Assertion`, injected at the edge) or a Keycast OAuth session cookie whose pubkey is in the `ADMIN_PUBKEYS` allowlist.

### Cron reconciliation

A scheduled handler runs hourly (`0 * * * *`):

1. Expires unconfirmed reservations older than 48 hours.
2. Returns deletion-held names to circulation after one year.
3. Restores abandoned pending username releases after their recorded 72-hour recovery deadline; expiry never burns a name.
4. Reconciles usernames changed in the last six hours, plus anything left in the durable Fastly sync queue, into Fastly KV — syncing active names and deleting revoked, burned, pending-release, or held names. Versioned queue entries prevent an older edge operation from clearing newer desired state.
5. Compares 100 more names per run from a durable cursor over the whole `usernames` table (migration `0015`), re-reading each name's current D1 state and reconciling only differences or failed reads, so drift older than the six-hour window heals eventually. Retry-queue payloads are also re-derived from current D1 state. See [Ownership-checked imports and name reconciliation](docs/name-import-reconciliation.md) for the rollout order.
6. Cleans up Lightning address quotes: asks the mint about up to 50 unclaimed quotes whose invoice expired more than a day ago, and deletes only those the mint reports unpaid. Claimed quotes are dropped after 30 days. This step runs last and its failure does not affect the others.

## Getting started

### Prerequisites

- Node.js 22.12+ (the locked `wrangler` refuses to start on anything older)
- A Cloudflare account with Workers and D1 enabled
- (Optional) [Bun](https://bun.sh) for the Vine import scripts

### Setup

```bash
# Install Worker dependencies
npm install

# Apply database migrations to the local D1 database
npx wrangler d1 migrations apply divine-name-server-db --local
```

### Local development

```bash
# Install and build the admin UI (first run, and after admin-ui/ changes)
cd admin-ui && npm install && npm run build && cd ..

# Start the Worker
npm run dev
# Worker: http://localhost:8787
# Admin UI: http://admin.localhost:8787/
```

Admin auth is enforced against the real Cloudflare Access / Keycast paths even locally. To bypass it during development, set `BYPASS_LOCAL_AUTH=true` in `.dev.vars`.

### Testing

```bash
npm test            # Vitest, watch mode
npm run test:once   # single run

cd admin-ui
npm test            # admin UI: typecheck the tests, then a single Vitest run
npm run test:watch  # admin UI: watch mode
```

## Configuration

Bindings and variables live in `wrangler.toml`.

### Bindings

| Binding | Type | Purpose |
|---------|------|---------|
| `DB` | D1 database (`divine-name-server-db`) | Username registry and all persistent state |
| `SESSION_KV` | KV namespace | Keycast OAuth admin sessions |
| `ASSETS` | Static assets (`./admin-ui/dist`) | Admin UI SPA, served with `run_worker_first` |

### Variables and secrets

| Name | Kind | Purpose |
|------|------|---------|
| `ACCESS_TEAM_DOMAIN` | var | Cloudflare Access team domain used to fetch the JWT signing keys |
| `ACCESS_AUD` | var | Audience tag for the Cloudflare Access application protecting the admin host |
| `KEYCAST_URL`, `KEYCAST_CLIENT_ID` | var | Keycast OAuth admin login (`login.divine.video`) |
| `ADMIN_PUBKEYS` | var | Comma-separated hex pubkeys allowed to use Keycast admin sessions |
| `FASTLY_STORE_ID` | var | Fastly KV store the edge mirror writes to |
| `FASTLY_API_TOKEN` | secret | Auth for Fastly KV sync (`wrangler secret put`) |
| `ATPROTO_SYNC_TOKEN` | secret | Bearer token for the internal ATProto sync endpoint |
| `USERNAME_IMPORT_TOKEN` | secret | Bearer token for the internal Vine import endpoint. It can create active names, so keep it separate from the other service tokens; the endpoint answers 503 until it is set |
| `SENDGRID_API_KEY` | secret | Sends reservation-confirmation and assignment emails |
| `ALLOWED_MINTS` | var | Comma-separated Cashu mint allowlist for paid reservations |
| `NAME_PRICE_JSON` | var | Overrides the tiered reservation pricing (JSON of length tier → sats) |
| `INVITE_FAUCET_URL` | var | Base URL of the invite-code faucet |
| `AP_ACTOR_BASE_URL` | var | Base URL for ActivityPub actor links in WebFinger responses |
| `LIGHTNING_ALLOWED_MINTS` | var | Comma-separated Cashu mints that Lightning addresses may use. Checked in under `[vars]` in `wrangler.toml` with default `https://mint.minibits.cash/Bitcoin`. Unset or empty turns Lightning addresses off; an entry that is not a plain `https://` mint URL also turns them off. A secret cannot override it: deploying the var replaces and deletes a secret of the same name, and `wrangler secret put` fails while the var exists |
| `LIGHTNING_ADDRESS_DOMAIN` | var | Domain after the `@` in a Lightning address (default `divine.video`) |
| `LIGHTNING_CALLBACK_BASE_URL` | var | Origin that reaches this Worker's `/api` routes, used in the invoice callback URL. Defaults to the origin the lookup request arrived on. That default is right as long as whatever forwards the lookup here sends this Worker's own host name, as the edge router's forward does; set it explicitly otherwise |
| `LIGHTNING_CALLBACK_IP_LIMITER`, `LIGHTNING_CALLBACK_RECIPIENT_LIMITER` | rate limit bindings | Per-client limits on the invoice callback, defined in `wrangler.toml`: 30 invoices a minute per client address, and 5 a minute per client address for one recipient. Optional in code; without them only the per-recipient limits apply |
| `LIGHTNING_MAX_SENDABLE_SATS` | var | Largest single payment accepted, in sats (default `100000`) |
| `ACCOUNT_STATUS_BATCH_URL` | var | Funnelcake read-only batch account-status endpoint (`https://relay.divine.video/api/admin/users/status`), checked in under `[vars]` |
| `ACCOUNT_STATUS_BATCH_TOKEN` | secret | Read-only bearer token for `ACCOUNT_STATUS_BATCH_URL` (`wrangler secret put`). Required alongside `LIGHTNING_ALLOWED_MINTS`; Lightning address lookups, callbacks, and wallet registration fail closed until it is set |
| `VERIFIED_MINOR_SYNC_TOKEN` | secret | Bearer token relay-manager uses to mark accounts as minors and lift the mark (`PUT`/`DELETE /api/internal/users/:pubkey/verified-minor`). Keep it separate from every other token; the route answers 503 while it is unset. Existing marks remain enforced |

Routes (Worker + zones) and the cron trigger are also declared in `wrangler.toml`.

## Deployment

```bash
# Apply migrations to the production database
npx wrangler d1 migrations apply divine-name-server-db --remote

# Build the admin UI and deploy the Worker
npm run deploy   # == npm run build:admin && wrangler deploy
```

Deploy this Worker **after** the GKE identity services are healthy: it publishes the public read model that `divine-router` and ATProto handle discovery consume.

## API reference

### Public username API (`/api/username`)

All endpoints send permissive CORS headers so the Divine web and Flutter clients can call them.

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/api/username/check/:name` | Check availability and validate format. No auth. |
| `GET` | `/api/username/by-pubkey/:pubkey` | Look up the active username for a pubkey. No auth. |
| `GET` | `/api/username/lookup/:name` | Look up public routing metadata for an active username. The `username_canonical` field contains the matched handle, falling back to the stored name for legacy records. Some imported handles, such as `first..last`, are not valid hostname labels, so check the value before building a URL from it. No auth. |
| `POST` | `/api/username/reserve` | Reserve a name with email + Cashu payment or invite code. |
| `GET` | `/api/username/confirm` | JSON email-confirmation callback for a reservation token. |
| `POST` | `/api/username/claim` | Claim a name with NIP-98 auth. |
| `POST` | `/api/username/release/prepare` | Hide and hold an owned name for an opaque deletion attempt. NIP-98 auth. |
| `GET` | `/api/username/release/attempt` | Read the caller's latest durable release-attempt state. NIP-98 auth. |
| `POST` | `/api/username/release/rollback` | Restore a recoverable release and return its stored terminal state. NIP-98 auth. |
| `POST` | `/api/username/release` | Legacy immediate permanent burn; retained while callers migrate, with removal tracked in #78. |

#### POST /api/username/claim

Claim a username by proving key ownership.

**Authentication:** a NIP-98 event (kind `27235`) sent as `Authorization: Nostr <base64-event>`, with a `u` tag matching the request URL, a `method` tag matching `POST`, and a timestamp within 300 seconds.

**Request body:**

```json
{
  "name": "alice",
  "relays": ["wss://relay.damus.io", "wss://nos.lol"]
}
```

- `name` (required) — 3–20 lowercase alphanumeric characters, not a reserved word.
- `relays` (optional) — up to 50 `wss://` relay hints.

**Success (200):**

```json
{
  "ok": true,
  "name": "alice",
  "pubkey": "3bf0c63fcb93463407af97a5e5ee64fa883d107ef9e558472c4eb9aaaefa459d",
  "profile_url": "https://alice.divine.video/",
  "nip05": {
    "main_domain": "alice@divine.video",
    "underscore_subdomain": "_@alice.divine.video",
    "host_style": "@alice.divine.video"
  }
}
```

**Errors:** `400` invalid username/relays · `401` bad NIP-98 signature · `403` reserved or burned · `409` claimed by another pubkey · `500` internal error.

#### Recoverable release lifecycle

The deletion coordinator supplies one opaque 16–128 character attempt ID across services. Preparing changes the owned row from `active` to `pending-release`; the name stops resolving but remains owned and unavailable to claims. The authenticated owner may roll it back to `active`. Finalizing returns protected words to `reserved`; every other name becomes non-recyclable `held` for one year, then moves to recyclable `revoked`. Finalization clears the deleted owner's public resolution identity and records a pubkey-free release-history breadcrumb. Replays of the same transition are safe. A finalized attempt cannot be rolled back.

```text
active --prepare--> pending-release --rollback--------> active / cancelled
                              |--72h expiry restore---> active / expired-restored
                              `--service finalize-----> held or reserved / finalized
                                                        |
                                                        `--1 year--> revoked / claimable
```

The deletion coordinator uses `Authorization: Bearer <DELETION_COORDINATOR_TOKEN>` for three internal operations. All three resolve the owning pubkey and name from the stored attempt, so a caller cannot substitute its own ownership data:

- `GET /api/internal/username/release/attempt/:attemptId` returns the attempt's `state`, `username`, `pubkey`, and `expires_at`, so the coordinator can check the account binding and the recovery deadline itself. `404` when the attempt is unknown.
- `POST /api/internal/username/release/rollback` accepts `{ "attempt_id": "..." }`, restores the pending-release name to `active`, and cancels the attempt. It also succeeds idempotently when the same owner and name were already restored by cancellation or the 72h expiry sweeper. `409` with `attempt_finalized` once finalization has completed, or `attempt_conflict` for another incompatible state.
- `POST /api/internal/username/release/finalize` accepts `{ "attempt_id": "..." }`, returns protected words to the reserve, and places other names on a one-year hold. `409` with `attempt_expired` past the recovery deadline, `attempt_cancelled` once it was rolled back, or `attempt_conflict` when the name is no longer `pending-release`.

The legacy `POST /api/username/release` compatibility endpoint still performs an immediate permanent burn for clients that have not migrated to the recoverable lifecycle. Like finalize, it also removes the account's Lightning address registration and claimed quotes, and keeps unclaimed ones (see [Lightning addresses](#lightning-addresses)). Its removal is tracked by `TODO(#78)` in the route.

Set the credential with `wrangler secret put DELETION_COORDINATOR_TOKEN`; it is intentionally separate from `ATPROTO_SYNC_TOKEN`.

#### POST /api/username/reserve

Hold a name before claiming it. Requires an `email` plus **either** a `cashu_token` (validated against `ALLOWED_MINTS` and the tiered price for the name length) **or** an `invite_code`. Rate-limited to 5 reservations per email per hour. On success the Worker emails a confirmation link; the hold expires in 48 hours if unconfirmed.

```json
{
  "name": "alice",
  "email": "alice@example.com",
  "cashu_token": "cashuA...",
  "invite_code": "optional-instead-of-payment"
}
```

Reservation pricing is tiered by name length (shorter names cost more) with a curated premium-name list; defaults live in `src/utils/pricing.ts` and can be overridden with `NAME_PRICE_JSON`.

### NIP-05 and discovery

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/.well-known/nostr.json?name=<name>` | Root NIP-05 (requires `name`, returns one mapping) |
| `GET` | `/.well-known/nostr.json` (on a subdomain) | Subdomain NIP-05, returns the `_` mapping |
| `GET` | `/.well-known/webfinger?resource=acct:<user>@divine.video` | WebFinger JRD |
| `GET` | `/.well-known/nodeinfo` | NodeInfo discovery document |
| `GET` | `/nodeinfo/2.1` | NodeInfo 2.1 document (active user count) |

**Subdomain NIP-05 (200):**

```json
{
  "names": { "_": "3bf0c63f...aefa459d" },
  "relays": { "3bf0c63f...aefa459d": ["wss://relay.damus.io", "wss://nos.lol"] }
}
```

**Root NIP-05 (200):**

```json
{
  "names": { "alice": "3bf0c63f...aefa459d" },
  "relays": { "3bf0c63f...aefa459d": ["wss://relay.damus.io"] }
}
```

All identity responses send `Cache-Control: public, max-age=60`.

### Lightning addresses

Enabled when `LIGHTNING_ALLOWED_MINTS` is non-empty (default `https://mint.minibits.cash/Bitcoin` in `wrangler.toml`) and the `ACCOUNT_STATUS_BATCH_TOKEN` secret is set (with `ACCOUNT_STATUS_BATCH_URL`). A member registers the Cashu mint their wallet uses and their wallet's public key. Anyone can then pay `<username>@<domain>` from a Lightning wallet:

1. The payer's wallet reads `/.well-known/lnurlp/<username>` and calls the `callback` it names with an amount.
2. The Worker asks the member's mint for an invoice whose ecash is locked to the member's wallet key (a NUT-20 locked mint quote), records the quote, and returns the invoice.
3. The member's app later lists its quotes, claims the paid ones at the mint with the wallet key, and reports them claimed.

The Worker never holds a balance: the mint releases the ecash only for a signature from the wallet key, which the Worker does not have. If a mint returns a quote that is not locked to that key, or an invoice for a different amount, no invoice is returned.

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `GET` | `/.well-known/lnurlp/<name>` | none | LNURL-pay lookup document (LUD-06, LUD-16) |
| `GET` | `/api/lightning/callback/<name>?amount=<msat>&comment=<text>` | none | Returns `{ "pr": "<invoice>", "routes": [] }` |
| `GET` | `/api/lightning/wallet` | NIP-98 | The caller's registered mint and wallet key |
| `PUT` | `/api/lightning/wallet` | NIP-98 with `payload` tag | Register or replace `{ "mint_url", "wallet_pubkey" }`. Needs an active username (`409` `no_active_username`) and an active account that is neither restricted nor marked as a minor (`403` `account_restricted`; `503` `account_status_unavailable` if status cannot be verified) |
| `DELETE` | `/api/lightning/wallet` | NIP-98 | Stop the address resolving; issued quotes stay listed |
| `GET` | `/api/lightning/quotes` | NIP-98 | The caller's unclaimed quotes, oldest first, 200 per page. `?state=all` adds claimed ones; pass the response's `next_cursor` back as `?cursor=` for the next page |
| `POST` | `/api/lightning/quotes/collected` | NIP-98 with `payload` tag | Report `{ "quotes": [{ "mint_url", "quote_id" }] }` as claimed |

**Lookup (200):**

```json
{
  "tag": "payRequest",
  "callback": "https://names.divine.video/api/lightning/callback/alice",
  "minSendable": 1000,
  "maxSendable": 100000000,
  "metadata": "[[\"text/plain\",\"Sats for alice on Divine\"],[\"text/identifier\",\"alice@divine.video\"]]",
  "commentAllowed": 140
}
```

**Quote list (200):**

```json
{
  "ok": true,
  "quotes": [
    {
      "mint_url": "https://mint.example.com",
      "quote_id": "…",
      "wallet_pubkey": "<64 hex, the key this quote is locked to>",
      "amount_sats": 21,
      "comment": "nice loop",
      "created_at": 1700000000,
      "expires_at": 1700000600,
      "collected_at": null
    }
  ],
  "next_cursor": null
}
```

Rules worth knowing:

- An address resolves only for an active username whose owner has registered a wallet on a mint that is still in the allowlist and whose account is currently `active` in Funnelcake's read-only batch account-status endpoint (`ACCOUNT_STATUS_BATCH_URL`). Older imported names that today's claim rules would reject (an underscore or a dot) resolve as given. A name is matched in its canonical form and as given, against active accounts only. If that reaches two active accounts (for example an older row holding a Unicode name literally, beside another account holding its punycode form), the name resolves to neither, and the wallet endpoints report `lightning_address: null` for an account whose address would not reach it. Reservations and released names never make a name ambiguous.
- Suspended, banned, self-deactivated, and age-review-closed accounts stop resolving (`GET /.well-known/lnurlp/:name` and `GET /api/lightning/callback/:name` return `404` with `Cache-Control: no-store`, matching unknown or unregistered names) and cannot register wallets (`PUT /api/lightning/wallet` returns `403` with `code: "account_restricted"`). The invoice callback checks enforcement status both before calling the mint and again before storing or returning the invoice. If `ACCOUNT_STATUS_BATCH_URL` or `ACCOUNT_STATUS_BATCH_TOKEN` is unset or invalid, or if Funnelcake cannot be reached or returns an unexpected response, receiving fails closed (`404` on lookup and callback, `503` on registration). Withdraw, export, and retraction stay allowed: `GET /api/lightning/wallet` still returns the stored wallet (with `lightning_address: null`), and `DELETE /api/lightning/wallet`, `GET /api/lightning/quotes`, `POST /api/lightning/quotes/collected`, and the hourly quote-cleanup cron do not depend on enforcement status.
- Accounts marked as minors cannot receive. Relay-manager, which keeps the protected-minor registry, reports the mark through `PUT /api/internal/users/:pubkey/verified-minor` (see [Internal API](#internal-api-apiinternal)). Marking removes the account's registration at once, so its address stops resolving. While the mark stands, lookups and callbacks answer `404` as for any address that cannot be paid, `GET /api/lightning/wallet` reports `lightning_address: null` for a registration that is somehow still stored, and `PUT /api/lightning/wallet` answers `403` `account_restricted`, the same reply a suspended account gets. A registration or quote write that lands after the mark is refused by the database. The mark is read from this Worker's own database before Funnelcake is asked, so a marked account's lookups, callbacks and registration attempts do not call Funnelcake. `DELETE /api/lightning/wallet`, `GET /api/lightning/quotes` and `POST /api/lightning/quotes/collected` stay open, so payments already made can still be collected. Lifting the mark does not restore the removed registration; the account's wallet registers again itself.
- `wallet_pubkey` is the 64-character x-only key (a 66-character compressed key is accepted and stored as x-only). It must be a point on the curve and must not be the account's own Nostr key. Quotes are locked to `02` + that key.
- `amount` must be a whole number of sats between 1 and the configured maximum. A mint issues whole sats only.
- `expires_at` is when the invoice stops being payable: the later of the expiry written in the invoice itself and the one the mint reports. An invoice whose expiry cannot be read is not returned to the payer.
- A request to a mint never follows a redirect; a redirect is treated as a failed request.
- A client should read every page of `/api/lightning/quotes`, not only the first: unpaid invoices that anyone can request sort ahead of a later paid one. `next_cursor` is URL-safe and can be placed in the query as it is; the NIP-98 event's `u` tag must be the full URL including that query. A quote created while a client is partway through the pages can be missed on that pass and appears on the next one, so a client should list again later rather than treat one pass as final.
- The two writes require the NIP-98 `payload` tag, so the signature commits to the body.
- A NIP-98 signature is accepted for 300 seconds, as on the username routes, because a hosted signer can take tens of seconds to sign after the event is stamped. `DELETE /api/lightning/wallet` is the exception at 60 seconds: it has no body for the signature to commit to.
- Registration needs an active username. A registration with no name could never resolve and would never be removed, since account deletion starts from a username.
- Limits on the callback, each answered with 429: one client address can request 30 invoices a minute in total and 5 a minute for any one recipient (Cloudflare rate limiting, counted per location, so approximate); one recipient can be issued 400 invoices in a rolling hour across all callers, and can have at most 500 unclaimed invoices that are still payable. Expired unclaimed invoices do not count, so an address that was flooded recovers by itself as the invoices expire. The two per-recipient limits count invoices issued, not requests made: a callback whose mint request fails, or whose answer fails a check, records nothing and counts toward neither. Requests to a mint are bounded by the per-client limits, which are checked before the mint is called. A limiter that fails lets the request through rather than blocking payments, so its limit does not hold while it is failing. The per-recipient counts are read before the insert without a lock, so concurrent requests can overshoot them slightly.
- `wallet_pubkey` on a quote is the key it was locked to when it was issued. After a member re-registers with a different key, older quotes still need the older key.

Known limits:

- **The rate limits slow abuse down; they do not prevent it.** A single client address cannot use up a recipient's hourly allowance, but callers spread over several addresses can, and each unpaid invoice is a row the recipient's app has to page past until the hourly cleanup (50 quotes a run, across all accounts) removes it.
- **Enforcement follows Funnelcake's status snapshot window, and already-issued invoices remain payable at the mint.** `POST /api/admin/users/status` serves Funnelcake's in-process account-status snapshot (refreshed every 10 seconds, bounded to at most 60 seconds stale before falling back to direct reads). `Cache-Control: no-store` prevents edge or client caching from widening that window, and the callback rechecks status after the mint answers, but an invoice already returned to a payer remains payable according to its mint terms (and claimable by the owner via `/api/lightning/quotes`).
- **This Worker knows a mark only once relay-manager sends it.** Nothing here asks for marks: an account marked before relay-manager calls this route, or while the call keeps failing, can register and be paid until the mark arrives. Invoices handed out before the mark stay payable at the mint, and the account can still collect them.
- **Deleting an account keeps the payments it has not collected.** Account deletion removes the registration and the record of claimed quotes. Unclaimed quotes stay, with their payer comments cleared, because one may hold a payment; the account's key can still list and claim them without a username. The hourly cleanup removes each one its mint reports unpaid. A quote that was paid and is never claimed is kept indefinitely, along with the account's public key and the amount. So is an unpaid one whose mint has left the allowlist, or any unpaid one while the allowlist is empty or unusable, because the cleanup asks only allowed mints.
- **A captured `DELETE /api/lightning/wallet` request can be replayed for 60 seconds.** It carries no body to bind the signature to. The effect is limited to removing that same account's registration, which the app can restore.

- **Invoices do not commit to the lookup metadata.** LUD-06 asks the invoice's description hash to equal the hash of `metadata`. A mint quote cannot carry a description hash, so a payer wallet that enforces that check will refuse to pay. Other services that pay Lightning addresses into ecash work the same way.
- **No zap receipts.** The lookup does not set `allowsNostr`, so payments arrive as plain Lightning payments, not NIP-57 zaps.
- **The apex route is not part of this Worker.** `divine.video/.well-known/*` is served by the edge, not by this Worker. Until the edge forwards `/.well-known/lnurlp/*` here, the lookup answers only on hosts routed to this Worker, such as `names.divine.video`.
- **User subdomains never reach these routes.** A `GET` on `<user>.divine.video` is answered by the profile handler first, so addresses exist on the address domain only.

Turning it on, in this order:

1. Apply migration `0019` to production (`npx wrangler d1 migrations apply divine-name-server-db --remote`). Do this before deploying a build with `LIGHTNING_ALLOWED_MINTS` set; the migration only adds two empty tables.
2. Set the account-status token: `npx wrangler secret put ACCOUNT_STATUS_BATCH_TOKEN` (matching Funnelcake's read-only `ACCOUNT_STATUS_BATCH_TOKEN`). `ACCOUNT_STATUS_BATCH_URL` is checked in under `[vars]` in `wrangler.toml`.
3. Deploy the Worker. `wrangler.toml` sets `LIGHTNING_ALLOWED_MINTS = "https://mint.minibits.cash/Bitcoin"` under `[vars]`, and the deploy replaces and deletes any secret of the same name.
4. Have the edge forward `divine.video/.well-known/lnurlp/*` to this Worker.

Until `ACCOUNT_STATUS_BATCH_TOKEN` is set, lookups answer 404 and registration answers 503, whatever the allowlist says.

Refusing accounts marked as minors, in this order:

1. Apply migration `0020` to production (`npx wrangler d1 migrations apply divine-name-server-db --remote`). It adds one empty table and triggers that guard new registration and quote writes. A build deployed before it keeps Lightning working for everyone, because no mark can exist yet, and the mark route answers 500 so its caller retries.
2. Set the token: `npx wrangler secret put VERIFIED_MINOR_SYNC_TOKEN`, and give relay-manager the same value.
3. Have relay-manager send this Worker the same `PUT` and `DELETE` it sends Keycast for each mark, and send the marks that already exist.

To turn it off again, set `LIGHTNING_ALLOWED_MINTS = ""` in `wrangler.toml`, or remove it from `[vars]`, and deploy. A `LIGHTNING_ALLOWED_MINTS` secret cannot turn it off, because a secret cannot share the var's name; deleting the `ACCOUNT_STATUS_BATCH_TOKEN` secret does, with no deploy. The config test in `src/utils/lightning.test.ts` checks the default value, so change it in the same commit. Quotes already issued stay listed for their owners.

### Admin API (`/api/admin`)

Guarded by the hostname + auth rules above. Highlights:

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/api/admin/usernames/search` | Search by name, pubkey, or status |
| `GET` | `/api/admin/usernames/stats` | Registry counts |
| `GET` | `/api/admin/username/:name` | Name detail, including tags |
| `GET` | `/api/admin/username/:name/release-history` | Read pubkey-free deletion release history |
| `POST` | `/api/admin/username/:name/release-hold` | Return a held name to circulation early |
| `POST` | `/api/admin/username/reserve` · `/reserve-bulk` | Reserve one or many names |
| `POST` | `/api/admin/username/revoke` | Revoke (recyclable) or burn (permanent) a name |
| `POST` | `/api/admin/username/restore` | Re-bind a revoked/burned name to a pubkey |
| `POST` | `/api/admin/username/assign` · `/assign-bulk` | Directly assign names to pubkeys |
| `POST` | `/api/admin/username/set-atproto` | Set a name's `did:plc:` and handle-resolution state |
| `GET` | `/api/admin/username/:name/nip05-status` | Compare D1 vs Fastly KV for a name |
| `POST` | `/api/admin/username/:name/sync-to-fastly` · `/api/admin/sync/fastly` | Force edge re-sync |
| `POST` | `/api/admin/sync/fastly/compare` | Read-only, paginated scan of Fastly KV or D1 for drift (`source`: `kv` or `d1`) |
| `POST` | `/api/admin/sync/fastly/repair` | Compare one name with Fastly KV; with `"dry_run": false`, re-sync it from D1 |
| `GET` | `/api/admin/export/csv` | Export the registry as CSV |
| `GET`/`POST`/`DELETE` | `/api/admin/reserved-words[/:word]` | Manage reserved words |
| `POST`/`DELETE` | `/api/admin/username/:name/tags[/:tag]` | Manage per-name tags |
| `POST` | `/api/admin/notify-assignment` | Email a user their assigned name |

Admin sessions are established via the Keycast OAuth flow under `/api/admin/auth/` (`start`, `callback`, `status`, `logout`).

#### Username lifecycle

`revoke` preserves the `pubkey` on revoked and burned rows so the moderation service can later find a banned user's names (`search?q=<pubkey>&status=burned`) and `restore` them if a ban is reversed. `restore` sets the name back to `active`, clears `revoked_at`, re-binds the pubkey (revoking any other active name that pubkey holds), appends an audited note, and re-syncs to Fastly KV. Restoring an already-`active` name returns `409` rather than silently overwriting the current owner.

#### ATProto handle resolution

`set-atproto` records a `did:plc:` and a lifecycle `atproto_state` (`pending`, `ready`, `failed`, `disabled`, or `null`). The record is mirrored to Fastly KV, and `divine-router` serves `/.well-known/atproto-did` only when the name is `active`, the state is `ready`, and a DID is present. The user's PDS-managed DID document must also list `alsoKnownAs: ["at://username.divine.video"]` for bidirectional verification. This Worker does not mint or manage DIDs.

### Internal API (`/api/internal`)

`POST /api/internal/username/set-atproto` — service-to-service variant of the ATProto linking endpoint, authenticated with the `ATPROTO_SYNC_TOKEN` bearer token.

`POST /api/internal/username/import` — ownership-checked import of one archived Vine name, authenticated with the `USERNAME_IMPORT_TOKEN` bearer token. By default it inserts an active `vine-import` row and never updates an existing one. Callers that persist and use the returned name may send `allocate: true` to activate an unassigned reservation or receive a stable available alternative; policy-blocked names remain refused (see the allocation contract in the linked guide). It applies the same reserved-word rules as a self-service claim, without calling the judgment model. A refusal is a `409` with a `code`. `reserved` means the reserved-word list blocks the name, under the same term-scope and respelling rules a claim applies, or a cached judgment verdict blocked it. `unavailable` means the name contains an embedded word that needs judgment, and either no verdict is cached for the current blocklist and judgment settings or the judgment binding is present but `JUDGMENT_BLOCK_MIN` is malformed; with judgment not configured, such a name imports, as a claim of it would succeed. `taken` means the name already has a `usernames` row in any status (including a paid or admin reservation row, which a claim refuses as reserved), the pubkey already owns a name, or the pubkey's owner deleted their account. `reserved` and `unavailable` take precedence over `taken`, with one exception: the name's active owner replaying it gets `taken`, as a claim would let them keep it. See [Ownership-checked imports and name reconciliation](docs/name-import-reconciliation.md).

The deletion coordinator endpoints under `/api/internal/username/release/` are authenticated with `DELETION_COORDINATOR_TOKEN`; their status, rollback, and finalize contracts are documented in [Recoverable release lifecycle](#recoverable-release-lifecycle).

`PUT /api/internal/users/:pubkey/verified-minor` and `DELETE /api/internal/users/:pubkey/verified-minor` — relay-manager marks an account as a minor, or lifts the mark, authenticated with the `VERIFIED_MINOR_SYNC_TOKEN` bearer token. It takes the same verbs and the same `/users/:pubkey/verified-minor` path as the Keycast route relay-manager already calls for that decision, under `/api/internal` here where Keycast's is under `/api/admin` (this Worker's `/api/admin` is a different, Access-protected API). `:pubkey` is 64 hex characters in either case and is stored in lowercase; anything else is a `400`. The `actor` and `reason` query parameters relay-manager sends Keycast are accepted and ignored, so a caller need not send them: this Worker stores only the key and when it first heard of the mark. Its code logs neither, but Cloudflare's invocation logs, which `wrangler.toml` turns on, record each request's URL, including the key in the path and any query string. `PUT` answers `{ "ok": true, "verified_minor": true, "registration_removed": <bool> }`; it records the mark and removes the account's Lightning registration in one transaction, keeps every quote already issued, works for an account with no Keycast row or no username, and repeats safely. `DELETE` answers `{ "ok": true, "verified_minor": false }`, also when there was no mark. A `400` is final: the same key fails the same way again. Any other status is a failure to retry, including the `500` both return before migration `0020` has been applied. What a mark does to Lightning addresses is described under [Lightning addresses](#lightning-addresses).

## Database schema

Migrations under `migrations/` define and evolve the schema (`0001_initial_schema.sql` onward). The core tables:

### usernames

| Column | Type | Description |
|--------|------|-------------|
| `id` | INTEGER | Primary key |
| `name` / `username_display` | TEXT | Display form of the username |
| `username_canonical` | TEXT | Canonical (lowercased, punycode) form used for lookups |
| `pubkey` | TEXT | Hex Nostr public key |
| `relays` | TEXT | JSON array of relay hints (max 50) |
| `status` | TEXT | `active`, `reserved`, `revoked`, `burned`, `pending-confirmation`, `pending-release`, `held` |
| `recyclable` | INTEGER | Whether a freed name can be reclaimed |
| `atproto_did` / `atproto_state` | TEXT | ATProto handle linkage |
| `created_at` / `updated_at` / `claimed_at` / `revoked_at` | INTEGER | Unix timestamps |
| `reserved_reason` / `admin_notes` | TEXT | Admin metadata |

A partial unique index enforces one owned (`active` or `pending-release`) name per pubkey.

### username_release_attempts

Durable audit records keyed by opaque deletion-attempt ID. Each record stores the canonical name, owner pubkey, state (`pending`, `cancelled`, `finalized`, or `expired-restored`), timestamps, explicit expiry, and service finalizer identity. Admins can inspect recent attempts through `GET /api/admin/username-release-attempts`.

### username_release_history

Append-only, pubkey-free breadcrumbs recording when a name was released by account deletion. Entries remain after the name is reissued and are visible only through the authenticated admin API.

### reserved_words

Protected words (system routes, brand and protocol terms) that cannot be claimed, seeded by `0002_seed_reserved_words.sql` and editable via the admin API.

### lightning_wallets and lightning_mint_quotes

`lightning_wallets` holds one row per account that registered for a Lightning address: its mint URL and wallet public key. It is keyed by account pubkey, not username, so a name that changes hands does not carry the previous owner's wallet.

`lightning_mint_quotes` holds one row per invoice handed to a payer: the mint, the quote id, the recipient, the key the quote was locked to, the amount, and the payer's optional comment. Until the recipient's wallet claims a paid quote, this row is the only record of where the payment is waiting. Rows are removed in three ways only: the hourly cron deletes a quote its mint reports unpaid a day after expiry; it deletes a claimed quote 30 days after the claim; and account deletion removes an account's registration and its claimed quotes, keeping the unclaimed ones.

### verified_minors

One row per account key that relay-manager has marked as a minor: the lowercase key and when this Worker first heard of the mark (migration `0020`). It holds no username, case, reason or moderator. A row is removed when relay-manager lifts the mark; account deletion here does not remove it. Migration `0020` also guards wallet registration and new quote inserts against concurrent marking. Before the migration is applied the table is missing, which the Lightning routes read as no account being marked.

Additional tables cover reservations, spent Cashu proofs, username tags, and the Fastly sync queue — see the corresponding migrations.

## Username and relay rules

**Usernames:** 3–20 characters, lowercase letters and digits only, not a reserved word, unique per active pubkey. Claiming a new name auto-revokes the old one.

**Relay hints:** optional; when present, each must be a valid `wss://` URL of at most 200 characters, with at most 50 per name.

## NIP-05 formats

The service exposes the same pubkey in three forms:

1. `alice@divine.video` — standard NIP-05, resolved at the root domain.
2. `_@alice.divine.video` — subdomain NIP-05 using the reserved `_` name.
3. `@alice.divine.video` — Bluesky-style display form, verified via the subdomain format.

## Security notes

- **Cryptographic claims** — Every claim requires a valid, time-bound NIP-98 signature; there is no session state to hijack.
- **Gated reservations** — Public reservations require payment or an invite code, are rate-limited per email, and are confirmed by email before activation.
- **Admin defense in depth** — A hostname guard plus Cloudflare Access or an allowlisted Keycast session protect every admin route.
- **Namespace protection** — Reserved words and service subdomains keep system routes and brand names unclaimable; burned names are permanently unavailable, while deletion-held names remain unavailable for one year.
- **No hijacking** — A partial unique index prevents taking over a name owned by another pubkey.

## Documentation

Design and rollout notes live under `docs/` (see `docs/plans/` and `docs/superpowers/`). `AGENTS.md` documents contributor and PR conventions.

## License

MIT

---

Part of [Divine](https://divine.video) — your playground for human creativity · [Brand guidelines](https://github.com/divinevideo/brand-guidelines)

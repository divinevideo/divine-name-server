# Ownership-checked imports and name reconciliation

The name server owns D1 name registration and mirrors its current state to
Fastly. Import callers must use `POST /api/internal/username/import` rather
than write KV directly. The route requires a dedicated `USERNAME_IMPORT_TOKEN`
bearer token and fails closed with 503 until an operator provisions it. It does
not accept the ATProto or deletion service tokens.

Example request (synthetic public key):

```json
{"name":"creator-example","pubkey":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","relays":[]}
```

201 means D1 inserted an active `vine-import` row. KV synchronization is attempted
and failures remain queued for cron retry. A 409 never updates an existing row or
syncs a skipped assignment, and its JSON body carries a `code`:

- `reserved`: the reserved-word list blocks the name. The import runs the same
  reserved-word check as a claim (each term's whole or token scope and
  digit-for-letter respellings, plus a cached judgment verdict). The body also
  carries `category`, the trimmed blocklist category of the term that refused
  the name (for example `Hate Groups`), or `null` when no category can be
  known: a cached judgment verdict records only that the name was blocked, so
  a category is reported only when every term judged for the name shares one
  label. Categories are moderator-entered free text, so a caller that exempts
  a category must compare trimmed, case-insensitive labels and treat a
  missing, null or unrecognized category as one it cannot exempt.
- `unavailable`: the name contains an embedded word that needs the judgment
  check, and no verdict is cached for the current blocklist and judgment
  settings. The import never calls the judgment model, because bulk imports
  would spend the per-minute budget live sign-ups share. This is not permanent:
  once any live request completes the judgment check for that exact name, its
  verdict is cached, and a re-import follows it until the blocklist, the
  judgment threshold or the judgment policy next changes. With the judgment
  binding present, a malformed `JUDGMENT_BLOCK_MIN` makes every ambiguous name
  `unavailable`, even one with a cached verdict; once it is fixed, a re-import
  follows any verdict cached under the corrected threshold.
- `taken`: the name already has a `usernames` row in any status, including a
  paid or admin reservation row that a claim refuses as reserved; or the pubkey
  cannot receive an imported name, because it already owns a name or its owner
  has completed an account deletion (an import never rebuilds a public identity
  that deletion removed). `reserved` and `unavailable` take precedence: a name
  that already has a row but that the list blocks comes back `reserved`, except
  for a replay by its active owner (below).

`taken` does not say which of those applied, so a caller cannot tell a name
collision from a pubkey that is already settled: treat every 409 as a skipped
assignment and do not retry it with a suffix. A replay by the name's active
owner returns 409 `taken` and leaves ownership unchanged, even if the name has
since been blocked: as with claims, blocking a name stops new people taking it
but does not take it off whoever holds it. Current DNS-label validation applies
to new imports; legacy names with dots or underscores need separate operator
review, not silent backfill conversion.

### Restored-name allocation

Callers that consume the returned `name` can opt in by adding `"allocate":true`
to the request. Without it, the import retains the behavior above so older
publishers cannot accidentally advertise a requested name instead of an assigned
alternative. A 201 response's `name` is authoritative and must be persisted and
used for both the profile handle and its NIP-05 address.

In allocation mode, an unassigned `reserved` row can become active only when
both its pubkey and reservation email are null. Email-backed reservations and
every other owner's row remain unchanged. Collisions try up to eight stable
alternatives: the canonical name plus the first twelve pubkey hex characters,
then a numeric suffix if needed. Long labels are shortened to the DNS limit;
encoded international names use a neutral `vine` stem for alternatives. An
account that already owns an active valid name receives that name again, so
retries do not accumulate aliases.

The requested name and every alternative still pass the reserved-word policy.
Hate-related terms remain blocked, including when a `reserved` row already
exists; adding a suffix never rescues a prohibited requested name. Unavailable
judgments refuse new assignments without calling the model. Pending account
release and completed deletion still prevent allocation. A 409 reports
`unavailable` when all alternatives are occupied or cannot be confirmed clear.
A `reserved` answer reports the same `category` field as a non-allocating
import, whichever name the policy refused. The public claim API and legacy
import requests keep their existing rules.

`scripts/import-vine-users.ts` now calls that endpoint for each assignment. It
has no direct Fastly or Wrangler write path. Inject PostgreSQL credentials and,
for `--apply`, `NAME_SERVER_URL` plus `USERNAME_IMPORT_TOKEN` using the credential
manager. Default execution and `--dry-run` read candidates only and report just
the candidate count; `--limit=N` bounds the source query. `--apply` registers
candidates one request at a time, each with a 30-second deadline; conflicts and
invalid rows are counted and skipped. Malformed vanity JSON falls back to the
original username. A service or network error stops the run with a fixed message
(the HTTP status when there was one) and prints the counts so far with
`"stopped": true`. There is no resume point: a re-run starts from the first
candidate, and names already imported return 409, so they are counted as
conflicts. Usage and configuration mistakes, such as the rejected obsolete
`--skip-fastly` flag, print their own fixed message; driver and provider errors
are never printed. No credentials are loaded from sibling `.env` files and
reports contain aggregate counts only.

Before a live `--apply`, verify that the script's derived labels agree with the
names already published in the archived profiles. The script preserves case,
strips combining accents and converts other non-ASCII/non-alphanumeric
characters to collapsed hyphens; this is not proof that another publisher used
the same rule. The derivation is `deriveImportName` in `src/utils/vine-import.ts`;
run it over the archive rows to list the labels to check, since the script's own
report carries counts only. A mismatched label must be reviewed rather than
bulk-registered. For an operator-reviewed backfill, the import API accepts an
explicitly chosen name and validates it without silently rewriting punctuation.
Already-owned pubkeys return 409, so a later attempt with a different label
cannot repair a wrong initial assignment. The code change does not run or
authorize that live backfill or settle names that require a different
publishing rule.

## Operator comparison and repair

These endpoints use the existing admin hostname and authentication boundary:

- `POST /api/admin/sync/fastly/compare` with
  `{"source":"kv","limit":100,"cursor":null}` scans a Fastly key page for
  owner/metadata mismatches, entries without D1 rows, and inactive D1 rows.
  Follow its returned cursor until null, even if a page has no differences.
- Repeat with `source: "d1"` to find active D1 rows with missing KV keys.
  The two scans have separate cursor domains. Neither scan writes data. Errors
  fail the page rather than count a failed read as a match, and the cause is
  logged. A stored value that is not a JSON object is reported as drift
  (`invalid-kv-data` for an active name, `no-d1-row` or `inactive-d1-row` when no
  active row owns the key) instead of failing the page. A key that differs from a
  name only by case, such as `user:Alice` next to `alice`, is not the key the edge
  resolves, so it is reported as `no-d1-row` and left to operator review. Results
  name the affected key and reason, without copying public keys or provider
  errors.
- `POST /api/admin/sync/fastly/repair` with `{"name":"creator-example"}`
  defaults to read-only comparison. Explicit `"dry_run":false` reconciles the
  current D1 state, verifies the result, and retains unsuccessful writes in the
  retry queue. It requires an existing D1 row at entry; inactive rows have their
  stale KV entries deleted. If ownership changes
  during repair, reconciliation follows that newer D1 state.

Comparison is a paginated observation, not an atomic snapshot of either store.
Orphaned KV entries are never automatically imported or deleted by these tools.
An operator must verify provenance before backfilling through the import API.
Do not derive a new owner from a mismatched KV entry.

Migration `0015_add_fastly_sweep_cursor.sql` stores full-table sweep progress.
Once it is applied, each hourly cron invocation also reconciles up to 100 D1 rows
(including nonactive rows), after the existing recent-change and retry-queue
sync. It first compares each key with current D1 state and only reconciles
differences or unsuccessful reads, re-reading current ownership for each write.
An already matching page causes no cache or retry-queue writes. At the end of the table it
wraps to the beginning. KV failures are queued; database failures preserve the
page for retry. At an hourly schedule, 100,000 rows take about 42 days per full
pass. This is eventual self-healing, not a ban on writes made with other
services' Fastly credentials.

The retry queue identifies names needing work, not authoritative payloads. Cron
re-reads D1 for queued names even outside the recent-change window and clears
only the queue generation it observed, preserving concurrent newer enqueues.

## Rollout order

Merging to `main` deploys the Worker automatically, and the deploy workflow does
not apply D1 migrations. The sweep reads its cursor table on every cron run, so
apply the migration before merging:

1. Apply `0015_add_fastly_sweep_cursor.sql` to the remote D1 database:
   `npx wrangler d1 migrations apply divine-name-server-db --remote`.
2. Provision the import token: `npx wrangler secret put USERNAME_IMPORT_TOKEN`.
   Until it is set the import route answers 503.
3. Merge. From the next hourly run the cron also sweeps.
4. Run the live repair and the imported-name backfill as separate operator
   steps. Neither is part of the deploy.

Steps 1, 2 and 4 are operator actions that this change does not perform. If the
Worker is deployed before step 1, each hourly run completes its normal
reconciliation and then fails with `no such table: fastly_sweep_cursor` until the
migration is applied. Nothing else is affected, and the sweep starts from the
first row once the table exists. The sweep has no switch of its own: it runs
whenever the Fastly credentials are configured.

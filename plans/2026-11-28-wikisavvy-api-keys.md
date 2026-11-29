# Independent personal API keys — first release

## Confirmed scope

The user selected API keys, delegated policy choices, and approved proceeding.
Implement locally only; no commit, push, deployment, proxy or identity changes.

- Read-only personal credentials bound to one live workspace member.
- Members create/list/revoke their own keys. Workspace owners/admins may list
  workspace key metadata and revoke, never retrieve credentials or mint for others.
- Default expiry 30 days; allowed lifetime 1–90 days; no perpetual credentials.
- Generate a 256-bit random secret, reveal once, store only a SHA-256 digest.
- Check active key, expiry, read-only scope, live user/workspace and workspace
  request binding on every request without a positive authentication cache.
- Revocation denies authentication begun after revocation commits. In-flight
  requests are not retroactively cancelled.
- Key management requires a persisted interactive session. Keys cannot access
  security, SSO, credential management, Templates management or collaboration.
- Initially allow only explicitly marked page-info, search/suggestions and
  private attachment download routes. Their existing live content authorization
  remains mandatory. Expand the allowlist only after focused review/tests.
- Keep legacy EE implementation and entitlement checker separate. OAuth,
  authorized applications, write access and service accounts are out of scope.

## Integration boundary

Authentik currently gates public API traffic before application authentication.
These credentials do not bypass that gate. UI and operator notes must say so.
External machine ingress needs a separate reviewed operational design and approval.

## Threat model

Protect credential confidentiality, cross-workspace isolation, current content
permissions and session-only administration from malicious members, stolen/revoked
keys, forged scopes, confused cookie/Bearer credentials and stale role/session data.
Never log raw credentials, put them in URLs/local storage/query caches, return
digests in metadata, or allow key-bearing requests to mint reusable user tokens.
Only an explicit Bearer credential is accepted; reject ambiguous session cookies.

## Small implementation steps and verification

1. `core/api-key/` lifecycle service and credential helpers; additive migration
   `20261128T080000-wikisavvy-personal-api-keys.ts` and database type.
   Real isolated PostgreSQL tests first: hash-only persistence, one-time response,
   expiry boundaries, actor roles, workspace isolation, revocation, live disabled
   users, malformed/tampered/legacy credentials and digest omission.
2. `common/guards/jwt-auth.guard.ts`, auth strategy and explicit handler decorator:
   independent opaque Bearer validation, exact read-only route allowlist,
   session-only denial and fail-closed legacy JWT API-key handling.
   Run baseline guard/strategy/route tests before edits; add allow/deny and
   cookie/header regression cases and controller HTTP integration.
3. Session-bound API-key controller and global provider module registered in
   `core/core.module.ts`. Safe create/revoke audit metadata; no credential values.
   Verify persisted-session requirement, DTO validation, no-store responses and
   live authorization; preserve original page/file/search checks.
4. `features/api-key/` independent personal/workspace screens at original routes
   in `App.tsx`; leave authorized-apps unavailable. Create once-only secret dialog,
   expiry/status metadata, confirmed revocation and bounded paginated listing.
   Component tests for roles, loading/empty/error, reveal dismissal, revocation,
   pagination and honest Authentik notice; no credential query-cache persistence.
5. Relevant backend/client regressions, production type-checks, changed-file lint,
   formatting/diff checks and separate self-review. Add exact-image/native
   acceptance before any later release approval; do not claim live deployment.

## Known baseline

No independent API-key service is registered. JWT API-key validation delegates to
an absent EE module. The inherited write-scope branch skips route metadata; the
new credential path must never enter that branch. The metadata/scopes table
already exists, without a credential digest. Original key settings routes are
unavailable status screens. Full server type-check and client lint have previously
documented baseline failures; rerun relevant checks and distinguish regressions.

## Local implementation and verification — 2026-11-28

- Added the independent global `core/api-key/` module, session-bound metadata,
  creation and revocation endpoints under `/api/wikisavvy/api-keys`.
- Opaque Bearer credentials are accepted without browser `authToken` cookies.
  A separate handler marker permits exactly:
  - `POST /api/pages/info`
  - `POST /api/search`
  - `POST /api/search/suggest` (pages only, never the user/group directory)
  - `GET /api/files/:fileId/:fileName`
- Keys cannot use inherited OAuth/legacy read annotations to reach other routes.
  Existing JWT/OAuth behavior and the legacy entitlement checker are unchanged.
- Personal and workspace management screens replace only the original two
  API-key routes. Authorized applications remain unavailable. Admins have no
  mint-for-others UI or endpoint.
- The creation response has `Cache-Control: no-store`. The one-time secret uses
  masked, analytics-excluded component state only, not mutation/query caches or
  browser storage. Dismissal/identity changes remove the secret from the screen.
- A genuine PostgreSQL row-lock test exposed expiry after a blocked last-used
  update. Authentication now rechecks expiry after the awaited database write.
- The additive nullable digest column preserves metadata-only legacy rows, but
  does not authenticate or reveal them as personal keys. The CHECK restricts
  digest-bearing records to read scope and expiry within 90 days of issuance.
  Schema reversal refuses to discard digest records, including revoked ones.

Verified locally:

- `node scripts/test-wikisavvy-api-keys.mjs`: **108 tests passed** across lifecycle,
  actual module construction, real JWT/cookie HTTP, scope/expiry/revocation,
  suggestion-directory isolation and prior guard/audit/archive regressions.
- Full client suite: **113 files / 1,417 tests passed**, including ten new
  component tests and updated routing expectations.
- Isolated regressions: **110 OIDC**, **68 page-permission**, **79 Templates**
  tests passed.
- Client type-check and production server type-check passed. Server Nest build,
  client Vite production build and changed application-file backend ESLint passed.
- Full server type-check retains the known
  `persistence.extension.spec.ts(44,17)` constructor-arity error. Client ESLint
  remains blocked by the missing TanStack plugin entry, not a clean lint result.
- Complete local amd64 working-tree test image:
  `sha256:33a7b92d3c2252948f463e70f24711937e70468653043a53b5f9f876dc811ed1`.
  `scripts/test-wikisavvy-api-keys-runtime.mjs --image <that digest>` passed
  **48 checks**, with **67 real migrations** and **no server bind mount**.
  Checks cover actual setup/login/sessions, real module wiring, page/file bytes,
  filtered search/suggestions, live restrictions and grant revocation, owner
  revocation, expiry, disabled users, metadata secrecy and sanitized audit.
- Separate self-review covered authorization boundaries, credential storage,
  SQL/input handling, response/cache disclosure, dependency graph, migration
  preservation, UI states and test gaps. No independent audit is claimed.

The test image is not a committed, published or deployable release artifact.
No commit, push, remote access, Authentik, Caddy, DNS or production changes occurred.
Manual rendered-browser and accessibility acceptance remain unperformed.

Before any production rollout, build from the reviewed committed source, prepare
a schema-aware recovery image containing this exact new forward migration, obtain
fresh exact `prd` approval, and repeat backup/restore/off-host/staging checks.
The previous untouched image lacks migration 67 and is not a safe startup recovery
target after migration. Never remove key digests or rewrite migration history to
make rollback work. External automation ingress remains a separately reviewed
security/operational task; no blanket API bypass is authorized.

## Release request — 2026-11-29

The user requested commit, push and deployment of this first API-key release.
The local-only statements above record the implementation phase, not a standing
prohibition on this newly requested release work.

Review/stage only this verified feature, run relevant checks and the available
commit hook, then commit and push `main` to `AI-Savvy-NL/docmost`. Build a complete
amd64 image from that committed source and repeat native acceptance on its exact
digest. Prepare and verify the previous Templates application plus the identical
new forward migration as the schema-aware recovery artifact.

Production access still requires a fresh bounded UTC window and explicit `prd`
approval naming the exact release, sole additive migration and recovery artifact.
Keep Authentik, Caddy, DNS, operational environment and licenses unchanged; machine
ingress is not included. Preserve current production data with a fresh consistent
backup, isolated restore/migration/recovery rehearsal and verified off-host copy
before guarded cutover. Do not deploy the prior uncommitted working-tree image.

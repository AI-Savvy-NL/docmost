# Optional personal API-key writes

## Approved scope

The user requested optional write mode, selected page creation/update and
attachments, confirmed the proposed restrictions, and requested implementation,
tests, commit, push and deployment.

- Existing personal keys remain read-only and unchanged. No scope-upgrade endpoint.
- New keys default to read-only. Explicit `access: "read-write"` grants canonical
  `["read", "write"]`; omitted or `"read"` grants `["read"]`.
- The only new personal-key handlers are `POST /api/pages/create`,
  `POST /api/pages/update`, and `POST /api/files/upload`.
- Reuse current live owner/workspace/page/space permissions, expiry and revocation.
- Page writes support title, icon and JSON/Markdown/HTML content through the
  existing collaborative document path. Content edits specify append/prepend/replace.
- Uploads create new regular page attachments. Personal keys cannot overwrite
  attachment IDs, upload/manage covers, or use other upload routes.
- No deletion, moving pages, user/security/permission/key management, service
  accounts, broad inherited write privileges or blanket `/api/*` ingress.
- Key issuance/revocation remains session-only. Retain one-time masked credentials,
  hash-only persistence, no-store responses and safe audit metadata.

## Concrete implementation

1. Add a new forward migration extending the digest-bearing key CHECK to exactly
   the two canonical scope arrays while retaining all hash/expiry constraints.
   Do not edit migration `20261128T080000`. Reversal must refuse while any write
   key record exists, including revoked records.
2. Extend `core/api-key/api-key.dto.ts`, `api-key.service.ts` and a shared pure
   scope validator. Add real PostgreSQL tests before implementation for default
   scopes, opt-in scopes, invalid input, constraint preservation and guarded down.
3. Add an explicit personal-write handler decorator. Extend
   `common/guards/jwt-auth.guard.ts` without entering the permissive legacy write
   branch. Keep the existing four read handlers and fail closed on unmarked,
   session-only, invalid or insufficient scopes.
4. Mark only page create/update and regular-file upload. Reject personal-key
   cover update fields, upload `attachmentId` and non-regular upload types before
   mutations. Preserve browser/OAuth behavior and existing content checks.
5. Extend `features/api-key/api-key-api.ts` and `api-keys-page.tsx` with read-only
   default, explicit read/write selector and warning, accurate scope metadata,
   and the actual narrow-ingress boundary. No editing existing key scopes.
6. Extend backend/controller/component tests and full-app native image acceptance
   to create/update/read-back/upload/download, denial on readonly/restricted/
   cross-workspace/expired/revoked credentials, malformed inputs, upload bounds,
   denied cover/overwrite/delete/security actions and current browser regressions.

## Verification and release

- Baseline: 108 backend tests and 10 API-key UI tests passed before changes.
- The default pnpm shim fails `ENOEXEC`; direct Node execution is used.
  Client Vitest requires `/opt/homebrew/bin/node` (26.10.0), not default Node 24.
- Run narrow predictive tests at each step, then full client, OIDC,
  page-permission and Templates regressions, builds/type-checks and relevant lint.
- Review the complete diff separately before committing and pushing.
- Build a clean committed amd64 release and schema-aware recovery, verify exact
  image behavior and preserved credentials/data. Recovery must retain the new
  schema and fail closed for write keys rather than deleting records.
- Deployment requires a new explicit production window naming exact artifacts,
  migration and the three additional Caddy POST routes. Earlier windows do not
  authorize this release. Do not modify existing active keys or existing content
  during acceptance; any production fixtures and cleanup need exact approval.

## Risks

- Database constraint, authentication and guard must agree on canonical scopes.
- The existing legacy write branch bypasses handler metadata; never reuse it.
- Cover changes and upload replacements can delete/overwrite files, so personal
  key requests reject those inputs even though interactive users retain them.
- Keep page updates on the existing Yjs path; direct database content updates
  would desynchronize browser editors.
- Real uploads may create storage objects and queue indexing; test failure
  cleanup and current upload bounds in isolated fixtures.

## Local verification — 2026-12-08

- Fresh API-key/backend suite: 150 tests passed. Full client suite: 113 files,
  1,419 tests passed. Production server and client type-checks passed.
- Fresh regression suites: 110 OIDC, 68 page-permission and 79 Templates tests
  passed. Backend lint passed for all nine changed application TypeScript files.
- Full-server type-checking still reports the unchanged persistence-spec
  constructor-arity error. Client ESLint still cannot load its TanStack plugin.
  No active pre-commit hook is installed; do not claim a hook pass.
- The complete local amd64 working-tree image passed 109 native checks with 68
  real migrations and no server bind mount. This includes content read-back,
  collaborative append/prepend/replace, upload/download bytes, 413 size limits,
  unchanged stored files after rejected uploads, permissions and scope denials,
  expiry/revocation, denied overwrites/covers/deletion and existing reader behavior.
- Page creation returns metadata rather than document content; native acceptance
  reads content back through page-info instead of assuming it is in that response.
- Added `scripts/test-wikisavvy-api-key-writes-recovery.mjs` to rehearse the
  previous release → candidate → schema-aware recovery → candidate sequence.
  It must pass against exact committed-source release/recovery images before
  production approval, including preserved reader digests and disabled write
  credentials during recovery. No production deployment is claimed here.

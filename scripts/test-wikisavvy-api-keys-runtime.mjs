import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import {
  APPLICATION_STARTUP_TIMEOUT_MS,
  REQUEST_TIMEOUT_MS,
  runtimeOptions,
  safeFixtureError,
  waitForReady,
} from "./wikisavvy-runtime-fixture.mjs";

const runtime = runtimeOptions(process.argv.slice(2));
assert.equal(
  runtime.bindCompiledServer,
  false,
  "Select a complete local image with --image",
);
const postgres = createRequire(resolve("apps/server/package.json"))("postgres");
const suffix = randomUUID();
const names = Object.fromEntries(
  ["db", "redis", "app"].map((kind) => [
    kind,
    `wikisavvy-key-runtime-${kind}-${suffix}`,
  ]),
);
const created = [];
const password = randomBytes(32).toString("hex");
const appSecret = randomBytes(32).toString("hex");
const loginPassword = randomBytes(24).toString("hex");
let db;
let checks = 0;
let stage = "fixture startup";
let lastRequest;
function docker(args, env = process.env) {
  return spawnSync("docker", args, { env, encoding: "utf8", timeout: 30000 });
}
function check(value) {
  assert.ok(value, `Runtime assertion failed during ${stage}`);
  checks++;
}
function start(name, args, env) {
  const result = docker(
    [
      "run",
      "--rm",
      "-d",
      "--name",
      name,
      "--label",
      "io.wikisavvy.test=api-key-runtime",
      ...args,
    ],
    env,
  );
  check(result.status === 0);
  created.push(name);
}
function address(port) {
  const result = docker(["port", names.db, `${port}/tcp`]).stdout.trim();
  assert.match(result, /^127\.0\.0\.1:\d+$/);
  return result;
}
function storedFilesFingerprint() {
  const result = docker([
    "exec",
    names.app,
    "node",
    "-e",
    "const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');function walk(dir){return fs.readdirSync(dir,{withFileTypes:true}).flatMap(e=>{const p=path.join(dir,e.name);return e.isDirectory()?walk(p):[[p,crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex')]];});}console.log(JSON.stringify(walk('/app/data/storage').sort((a,b)=>a[0].localeCompare(b[0]))));",
  ]);
  assert.equal(result.status, 0, "Fixture storage inventory failed");
  return result.stdout.trim();
}
try {
  start(
    names.db,
    [
      "-p",
      "127.0.0.1::5432",
      "-p",
      "127.0.0.1::3000",
      "--tmpfs",
      "/var/lib/postgresql:rw,size=512m",
      "-e",
      "POSTGRES_PASSWORD",
      "-e",
      "POSTGRES_DB=wikisavvy_key_runtime_test",
      "postgres@sha256:2ea8630df176ad090ec92136dee850397c5af8781e4bcf2e4162593691c61bbc",
    ],
    { ...process.env, POSTGRES_PASSWORD: password },
  );
  await waitForReady(
    () =>
      docker(["exec", names.db, "pg_isready", "-U", "postgres"]).status === 0,
  );
  start(names.redis, [
    "--network",
    `container:${names.db}`,
    "redis@sha256:7f7d30b7fdd09467bac58198a1f166dd69789d348d4fe859cccb20e0cf287fbe",
    "redis-server",
    "--save",
    "",
    "--appendonly",
    "no",
  ]);
  await waitForReady(
    () =>
      docker(["exec", names.redis, "redis-cli", "ping"]).stdout.trim() ===
      "PONG",
  );
  start(
    names.app,
    [
      "--network",
      `container:${names.db}`,
      "--tmpfs",
      "/app/data/storage:rw,uid=1000,gid=1000,size=64m",
      "-e",
      "DATABASE_URL",
      "-e",
      "APP_SECRET",
      "-e",
      "REDIS_URL=redis://127.0.0.1:6379",
      "-e",
      "APP_URL=http://localhost:3000",
      "-e",
      "DISABLE_TELEMETRY=true",
      "-e",
      "CLOUD=false",
      "-e",
      "NODE_ENV=production",
      "-e",
      "FILE_UPLOAD_SIZE_LIMIT=16kb",
      runtime.image,
    ],
    {
      ...process.env,
      DATABASE_URL: `postgres://postgres:${password}@127.0.0.1:5432/wikisavvy_key_runtime_test`,
      APP_SECRET: appSecret,
    },
  );
  const origin = `http://${address(3000)}`;
  async function request(path, body = {}, auth = {}, method = "POST") {
    lastRequest = { path, method };
    const response = await fetch(`${origin}/api/${path}`, {
      method,
      headers: {
        ...(method === "POST" ? { "content-type": "application/json" } : {}),
        ...(auth.cookie ? { cookie: auth.cookie } : {}),
        ...(auth.key ? { authorization: `Bearer ${auth.key}` } : {}),
      },
      ...(method === "POST" ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    lastRequest.status = response.status;
    return response;
  }
  async function success(path, body, auth) {
    const response = await request(path, body, auth);
    check(response.status === 200);
    return (await response.json()).data;
  }
  stage = "real bootstrap and migrations";
  await waitForReady(
    async () => {
      try {
        return (
          await fetch(`${origin}/api/health`, {
            signal: AbortSignal.timeout(2000),
          })
        ).ok;
      } catch {
        return false;
      }
    },
    { timeoutMs: APPLICATION_STARTUP_TIMEOUT_MS },
  );
  db = postgres(
    `postgres://postgres:${password}@${address(5432)}/wikisavvy_key_runtime_test`,
    { onnotice: () => {} },
  );
  const migrations = (
    await db`select name from kysely_migration order by name`
  ).map((row) => row.name);
  const expected = readdirSync("apps/server/src/database/migrations")
    .filter((name) => name.endsWith(".ts"))
    .map((name) => name.slice(0, -3))
    .sort();
  check(JSON.stringify(migrations) === JSON.stringify(expected));
  const workspace = await success("auth/setup", {
    name: "Local key owner",
    email: "key-owner@example.invalid",
    password: loginPassword,
    workspaceName: "Key fixture",
  });
  async function login(email) {
    const response = await request("auth/login", {
      email,
      password: loginPassword,
    });
    check(response.status === 200);
    const cookie = response.headers.get("set-cookie")?.split(";")[0];
    check(cookie?.startsWith("authToken="));
    return { cookie };
  }
  const ownerAuth = await login("key-owner@example.invalid");
  const owner = (
    await db`select id from users where workspace_id=${workspace.id} and role='owner'`
  )[0];
  const space = (
    await db`select id from spaces where workspace_id=${workspace.id} and deleted_at is null limit 1`
  )[0];
  check(!!space);
  await db`update spaces set visibility='private',is_personal=false where id=${space.id}`;
  const memberId = randomUUID();
  await db`insert into users (id,name,email,password,role,workspace_id,email_verified_at)
    select ${memberId},'Key member','key-member@example.invalid',password,'member',workspace_id,now() from users where id=${owner.id}`;
  await db`insert into space_members (space_id,user_id,role,added_by_id) values (${space.id},${memberId},'reader',${owner.id})`;
  const memberAuth = await login("key-member@example.invalid");
  const page = await success(
    "pages/create",
    { title: "ApiKeyVisibleFixture", spaceId: space.id },
    ownerAuth,
  );
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aZl8AAAAASUVORK5CYII=",
    "base64",
  );
  const form = new FormData();
  form.append("pageId", page.id);
  form.append(
    "file",
    new Blob([png], { type: "image/png" }),
    "key-fixture.png",
  );
  const upload = await fetch(`${origin}/api/files/upload`, {
    method: "POST",
    headers: ownerAuth,
    body: form,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  check(upload.status === 200);
  const uploaded = await upload.json();
  const file = uploaded.data ?? uploaded;
  stage = "native creation, digest storage and session-only management";
  const minted = await success(
    "wikisavvy/api-keys/create",
    { name: "Native reader" },
    memberAuth,
  );
  const keyAuth = { key: minted.credential };
  const stored = (
    await db`select * from api_keys where id=${minted.key.id}`
  )[0];
  check(
    stored.credential_hash ===
      createHash("sha256").update(minted.credential).digest("hex"),
  );
  check(!JSON.stringify(stored).includes(minted.credential));
  const metadata = await success("wikisavvy/api-keys", {}, memberAuth);
  check(metadata.items.some((row) => row.id === minted.key.id));
  check(
    !JSON.stringify(metadata).includes(minted.credential) &&
      !JSON.stringify(metadata).includes(stored.credential_hash),
  );
  check((await request("wikisavvy/api-keys", {}, keyAuth)).status === 403);
  check(
    (await request("wikisavvy/api-keys/create", { name: "Denied" }, keyAuth))
      .status === 403,
  );
  check(
    (await request("wikisavvy/api-keys/workspace", {}, memberAuth)).status ===
      403,
  );
  check((await request("templates", {}, keyAuth)).status === 403);
  check(
    (
      await request(
        "pages/create",
        { spaceId: space.id, title: "Denied" },
        keyAuth,
      )
    ).status === 403,
  );
  stage = "real page, file and permission-filtered search reads";
  check(
    (await success("pages/info", { pageId: page.id }, keyAuth)).id === page.id,
  );
  const bytes = await request(
    `files/${file.id}/key-fixture.png`,
    {},
    keyAuth,
    "GET",
  );
  check(
    bytes.status === 200 && Buffer.from(await bytes.arrayBuffer()).equals(png),
  );
  const search = await success(
    "search",
    { query: "ApiKeyVisibleFixture" },
    keyAuth,
  );
  check(search.items.some((row) => row.id === page.id));
  const suggestions = await success(
    "search/suggest",
    { query: "", includeUsers: true, includeGroups: true, includePages: true },
    keyAuth,
  );
  check(suggestions.users.length === 0 && suggestions.groups.length === 0);
  check(suggestions.pages.some((row) => row.id === page.id));
  async function uploadFor(auth, pageId, payload = png, extra = {}) {
    const form = new FormData();
    form.append("pageId", pageId);
    for (const [key, value] of Object.entries(extra)) form.append(key, value);
    form.append(
      "file",
      new Blob([payload], { type: "image/png" }),
      "writer.png",
    );
    lastRequest = { path: "files/upload", method: "POST" };
    const response = await fetch(`${origin}/api/files/upload`, {
      method: "POST",
      headers: {
        ...(auth.cookie ? { cookie: auth.cookie } : {}),
        ...(auth.key ? { authorization: `Bearer ${auth.key}` } : {}),
      },
      body: form,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    lastRequest.status = response.status;
    return response;
  }
  stage = "opt-in writer scopes never override current content permissions";
  const writer = await success(
    "wikisavvy/api-keys/create",
    { name: "Native writer", access: "read-write" },
    memberAuth,
  );
  const writerAuth = { key: writer.credential };
  check(JSON.stringify(writer.key.scopes) === '["read","write"]');
  check(
    (
      await request(
        "pages/create",
        { title: "Denied", spaceId: space.id },
        writerAuth,
      )
    ).status === 403,
  );
  check(
    (
      await request(
        "pages/update",
        { pageId: page.id, title: "Denied" },
        writerAuth,
      )
    ).status === 403,
  );
  check((await uploadFor(writerAuth, page.id)).status === 403);
  await db`update space_members set role='writer' where space_id=${space.id} and user_id=${memberId}`;
  check(
    (
      await request(
        "pages/update",
        { pageId: page.id, title: "Denied" },
        keyAuth,
      )
    ).status === 403,
  );
  check((await uploadFor(keyAuth, page.id)).status === 403);
  const written = await success(
    "pages/create",
    {
      title: "Writer-created page",
      spaceId: space.id,
      content: "Initial writer content",
      format: "markdown",
    },
    writerAuth,
  );
  const writtenReadback = await success(
    "pages/info",
    { pageId: written.id },
    writerAuth,
  );
  check(
    written.creatorId === memberId &&
      JSON.stringify(writtenReadback.content).includes(
        "Initial writer content",
      ),
  );
  const child = await success(
    "pages/create",
    { title: "Writer child", spaceId: space.id, parentPageId: written.id },
    writerAuth,
  );
  check(child.parentPageId === written.id);
  stage = "writer updates use the real collaborative content pipeline";
  for (const [operation, content] of [
    ["append", "Appended via key"],
    ["prepend", "Prepended via key"],
    ["replace", "Replacement via key"],
  ]) {
    await success(
      "pages/update",
      { pageId: written.id, content, operation, format: "markdown" },
      writerAuth,
    );
    await waitForReady(async () =>
      String(
        (await db`select text_content from pages where id=${written.id}`)[0]
          .text_content,
      ).includes(content),
    );
    const read = await success(
      "pages/info",
      { pageId: written.id },
      writerAuth,
    );
    check(JSON.stringify(read.content).includes(content));
    if (operation === "replace")
      check(!JSON.stringify(read.content).includes("Initial writer content"));
  }
  const renamed = await success(
    "pages/update",
    { pageId: written.id, title: "Updated by writer", icon: "📝" },
    writerAuth,
  );
  check(renamed.title === "Updated by writer" && renamed.icon === "📝");
  check(
    (
      await request(
        "pages/update",
        {
          pageId: written.id,
          title: "Must not change",
          content: { type: "unknown" },
          operation: "replace",
          format: "json",
        },
        writerAuth,
      )
    ).status === 400,
  );
  check(
    (await success("pages/info", { pageId: written.id }, writerAuth)).title ===
      renamed.title,
  );
  for (const fields of [{ coverPhoto: null }, { coverPosition: 0 }])
    check(
      (
        await request(
          "pages/update",
          { pageId: written.id, ...fields },
          writerAuth,
        )
      ).status === 400,
    );
  stage =
    "new page attachments retain size limits and reject destructive upload modes";
  const writerUpload = await uploadFor(writerAuth, written.id);
  check(writerUpload.status === 200);
  const writerUploaded = await writerUpload.json();
  const writerFile = writerUploaded.data ?? writerUploaded;
  const writerBytes = await request(
    `files/${writerFile.id}/writer.png`,
    {},
    writerAuth,
    "GET",
  );
  check(
    writerBytes.status === 200 &&
      Buffer.from(await writerBytes.arrayBuffer()).equals(png),
  );
  const attachmentCount = +(
    await db`select count(*) as count from attachments`
  )[0].count;
  const storageBeforeRejectedUploads = storedFilesFingerprint();
  check(
    (
      await uploadFor(writerAuth, written.id, png, {
        attachmentId: writerFile.id,
      })
    ).status === 400,
  );
  check(
    (await uploadFor(writerAuth, written.id, png, { type: "page-cover" }))
      .status === 400,
  );
  check(
    (
      await uploadFor(
        writerAuth,
        written.id,
        Buffer.concat([png, Buffer.alloc(17 * 1024)]),
      )
    ).status === 413,
  );
  check(
    +(await db`select count(*) as count from attachments`)[0].count ===
      attachmentCount,
  );
  check(storedFilesFingerprint() === storageBeforeRejectedUploads);
  for (const path of [
    "pages/delete",
    "pages/move",
    "wikisavvy/api-keys",
    "wikisavvy/api-keys/create",
    "wikisavvy/api-keys/revoke",
    "templates/create",
  ])
    check(
      (await request(path, { pageId: written.id }, writerAuth)).status === 403,
    );
  check(
    (
      await request(
        "pages/update",
        { pageId: written.id, title: "Denied mixed auth" },
        { ...ownerAuth, ...writerAuth },
      )
    ).status === 401,
  );
  stage =
    "writer grants follow live restricted-page and cross-workspace boundaries";
  const writerAccess = randomUUID();
  await db`insert into page_access (id,page_id,workspace_id,space_id,access_level,creator_id)
    values (${writerAccess},${written.id},${workspace.id},${space.id},'restricted',${owner.id})`;
  await db`insert into page_permissions (page_access_id,user_id,role,added_by_id) values (${writerAccess},${owner.id},'writer',${owner.id})`;
  check(
    (
      await request(
        "pages/update",
        { pageId: written.id, title: "Denied" },
        writerAuth,
      )
    ).status === 403,
  );
  check(
    (
      await request(
        "pages/create",
        { parentPageId: written.id, spaceId: space.id },
        writerAuth,
      )
    ).status === 403,
  );
  check((await uploadFor(writerAuth, written.id)).status === 403);
  await db`insert into page_permissions (page_access_id,user_id,role,added_by_id) values (${writerAccess},${memberId},'reader',${owner.id})`;
  check(
    (await request("pages/info", { pageId: written.id }, writerAuth)).status ===
      200,
  );
  check(
    (
      await request(
        "pages/update",
        { pageId: written.id, title: "Denied" },
        writerAuth,
      )
    ).status === 403,
  );
  await db`update page_permissions set role='writer' where page_access_id=${writerAccess} and user_id=${memberId}`;
  check(
    (
      await request(
        "pages/update",
        { pageId: written.id, title: "Live writer grant" },
        writerAuth,
      )
    ).status === 200,
  );
  await db`delete from page_permissions where page_access_id=${writerAccess} and user_id=${memberId}`;
  check(
    (
      await request(
        "pages/update",
        { pageId: written.id, title: "Revoked grant" },
        writerAuth,
      )
    ).status === 403,
  );
  const foreignWorkspace = randomUUID(),
    foreignSpace = randomUUID(),
    foreignPage = randomUUID();
  await db`insert into workspaces(id,name,hostname) values (${foreignWorkspace},'Foreign fixture','foreign-key-fixture')`;
  await db`insert into spaces(id,name,slug,workspace_id) values (${foreignSpace},'Foreign fixture','foreign-fixture',${foreignWorkspace})`;
  await db`insert into pages(id,slug_id,title,space_id,workspace_id) values (${foreignPage},${randomUUID()},'Foreign fixture',${foreignSpace},${foreignWorkspace})`;
  check(
    [403, 404].includes(
      (
        await request(
          "pages/create",
          { spaceId: foreignSpace, title: "Denied" },
          writerAuth,
        )
      ).status,
    ),
  );
  check(
    [403, 404].includes(
      (
        await request(
          "pages/update",
          { pageId: foreignPage, title: "Denied" },
          writerAuth,
        )
      ).status,
    ),
  );
  check([403, 404].includes((await uploadFor(writerAuth, foreignPage)).status));
  check(
    +(
      await db`select count(*) as count from pages where workspace_id=${foreignWorkspace}`
    )[0].count === 1,
  );
  await db`update pages set deleted_at=now() where id=${written.id}`;
  check(
    (
      await request(
        "pages/update",
        { pageId: written.id, title: "Deleted" },
        writerAuth,
      )
    ).status === 404,
  );
  check((await uploadFor(writerAuth, written.id)).status === 404);
  stage =
    "writer expiry and revocation remain immediate and readers stay unchanged";
  const expiringWriter = await success(
    "wikisavvy/api-keys/create",
    { name: "Expiring writer", access: "read-write" },
    memberAuth,
  );
  await db`update api_keys set expires_at=clock_timestamp() where id=${expiringWriter.key.id}`;
  check(
    (
      await request(
        "pages/create",
        { spaceId: space.id },
        { key: expiringWriter.credential },
      )
    ).status === 401,
  );
  await success(
    "wikisavvy/api-keys/revoke",
    { keyId: writer.key.id },
    memberAuth,
  );
  check(
    (await request("pages/create", { spaceId: space.id }, writerAuth))
      .status === 401,
  );
  check(
    JSON.stringify(
      (await db`select scopes from api_keys where id=${minted.key.id}`)[0]
        .scopes,
    ) === '["read"]',
  );
  await db`update space_members set role='reader' where space_id=${space.id} and user_id=${memberId}`;
  stage = "live restriction and grant revocation";
  const access = randomUUID();
  await db`insert into page_access (id,page_id,workspace_id,space_id,access_level,creator_id)
    values (${access},${page.id},${workspace.id},${space.id},'restricted',${owner.id})`;
  await db`insert into page_permissions (page_access_id,user_id,role,added_by_id) values (${access},${owner.id},'writer',${owner.id})`;
  check(
    (await request("pages/info", { pageId: page.id }, keyAuth)).status === 403,
  );
  check(
    (await request(`files/${file.id}/key-fixture.png`, {}, keyAuth, "GET"))
      .status === 403,
  );
  check(
    !(
      await success("search", { query: "ApiKeyVisibleFixture" }, keyAuth)
    ).items.some((row) => row.id === page.id),
  );
  await db`insert into page_permissions (page_access_id,user_id,role,added_by_id) values (${access},${memberId},'reader',${owner.id})`;
  check(
    (await request("pages/info", { pageId: page.id }, keyAuth)).status === 200,
  );
  await db`delete from page_permissions where page_access_id=${access} and user_id=${memberId}`;
  check(
    (await request("pages/info", { pageId: page.id }, keyAuth)).status === 403,
  );
  stage =
    "admin revocation, expiry, disabled users and preserved browser sessions";
  await success(
    "wikisavvy/api-keys/revoke",
    { keyId: minted.key.id },
    ownerAuth,
  );
  check(
    (await request("pages/info", { pageId: page.id }, keyAuth)).status === 401,
  );
  const expiring = await success(
    "wikisavvy/api-keys/create",
    { name: "Expiring" },
    memberAuth,
  );
  await db`update api_keys set expires_at=clock_timestamp() where id=${expiring.key.id}`;
  check(
    (
      await request(
        "search",
        { query: "Fixture" },
        { key: expiring.credential },
      )
    ).status === 401,
  );
  const disabled = await success(
    "wikisavvy/api-keys/create",
    { name: "Disabled" },
    memberAuth,
  );
  await db`update users set deactivated_at=now() where id=${memberId}`;
  check(
    (
      await request(
        "search",
        { query: "Fixture" },
        { key: disabled.credential },
      )
    ).status === 401,
  );
  check((await request("wikisavvy/api-keys", {}, memberAuth)).status === 401);
  check(
    (await request("pages/info", { pageId: page.id }, ownerAuth)).status ===
      200,
  );
  stage = "safe audit records and client artifact";
  await waitForReady(
    async () =>
      +(
        await db`select count(*) as count from audit where workspace_id=${workspace.id} and event='api_key.created'`
      )[0].count >= 3,
  );
  const audits =
    await db`select metadata from audit where workspace_id=${workspace.id} and event like 'api_key.%'`;
  check(
    !JSON.stringify(audits).includes(minted.credential) &&
      !JSON.stringify(audits).includes(disabled.credential),
  );
  const shell = await fetch(origin, {
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  check(shell.status === 200 && (await shell.text()).includes("WikiSavvy"));
  check(
    docker([
      "exec",
      names.app,
      "node",
      "-e",
      "const fs=require('node:fs');if(!fs.readdirSync('/app/apps/client/dist/assets').some(x=>x.startsWith('api-keys-page-')))process.exitCode=1",
    ]).status === 0,
  );
  console.log(
    JSON.stringify({
      passed: true,
      checks,
      image: runtime.image,
      serverBindMount: false,
      migrations: migrations.length,
    }),
  );
} catch (error) {
  console.error(
    "API-key runtime failed; credential-bearing diagnostics withheld.",
  );
  console.error(
    JSON.stringify({
      stage,
      checksCompleted: checks,
      error: safeFixtureError(error),
      lastRequest,
    }),
  );
  if (created.includes(names.app)) {
    const logs = docker(["logs", names.app]);
    const text = logs.stdout + logs.stderr;
    for (const [label, pattern] of [
      [
        "Nest dependency resolution failure",
        /UnknownDependenciesException|Nest can't resolve dependencies/,
      ],
      ["Missing runtime module", /Cannot find module/],
      ["Migration failure", /Failed to execute migration/],
    ])
      if (pattern.test(text)) console.error(label);
  }
  process.exitCode = 1;
} finally {
  if (db) await db.end({ timeout: 5 });
  for (const name of created.reverse()) {
    if (docker(["stop", "--time", "5", name]).status !== 0) {
      console.error(`Could not clean up test container ${name}`);
      process.exitCode = 1;
    }
  }
}

import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import {
  APPLICATION_STARTUP_TIMEOUT_MS,
  REQUEST_TIMEOUT_MS,
  safeFixtureError,
  waitForReady,
} from "./wikisavvy-runtime-fixture.mjs";

const args = process.argv.slice(2);
assert.equal(
  args.length,
  6,
  "Use --image <digest> --recovery-image <digest> --legacy-image <digest>",
);
assert.equal(args[0], "--image");
assert.equal(args[2], "--recovery-image");
assert.equal(args[4], "--legacy-image");
const [primary, recovery, legacy] = [args[1], args[3], args[5]];
for (const image of [primary, recovery, legacy])
  assert.match(image, /^sha256:[0-9a-f]{64}$/);
const postgres = createRequire(resolve("apps/server/package.json"))("postgres");
const suffix = randomUUID();
const names = Object.fromEntries(
  ["db", "redis", "app", "legacy"].map((kind) => [
    kind,
    `wikisavvy-key-write-recovery-${kind}-${suffix}`,
  ]),
);
const created = new Map();
const password = randomBytes(32).toString("hex");
const appSecret = randomBytes(32).toString("hex");
const loginPassword = randomBytes(24).toString("hex");
let db, origin, lastRequest;
let stage = "isolated recovery fixture startup";
let checks = 0;
function docker(args, env = process.env) {
  return spawnSync("docker", args, { env, encoding: "utf8", timeout: 30000 });
}
function check(value) {
  assert.ok(value, `Write-key recovery assertion failed during ${stage}`);
  checks++;
}
function start(name, args, env, autoRemove = true) {
  check(
    docker(
      [
        "run",
        ...(autoRemove ? ["--rm"] : []),
        "-d",
        "--name",
        name,
        "--label",
        "io.wikisavvy.test=api-key-write-recovery",
        ...args,
      ],
      env,
    ).status === 0,
  );
  created.set(name, autoRemove);
}
function stop(name) {
  if (!created.has(name)) return;
  const state = docker(["inspect", "--format", "{{.State.Running}}", name]);
  if (state.status === 0 && state.stdout.trim() === "true")
    assert.equal(
      docker(["stop", "--time", "10", name]).status,
      0,
      "Owned fixture stop failed",
    );
  if (!created.get(name) && state.status === 0)
    assert.equal(
      docker(["rm", name]).status,
      0,
      "Owned fixture cleanup failed",
    );
  created.delete(name);
}
function address(port) {
  const value = docker(["port", names.db, `${port}/tcp`]).stdout.trim();
  assert.match(value, /^127\.0\.0\.1:\d+$/);
  return value;
}
function startApp(image, name = names.app, autoRemove = true) {
  start(
    name,
    [
      "--network",
      `container:${names.db}`,
      "--volumes-from",
      names.db,
      "-e",
      "DATABASE_URL",
      "-e",
      "APP_SECRET",
      "-e",
      "REDIS_URL=redis://127.0.0.1:6379",
      "-e",
      "APP_URL=http://localhost:3000",
      "-e",
      "NODE_ENV=production",
      "-e",
      "CLOUD=false",
      "-e",
      "DISABLE_TELEMETRY=true",
      image,
    ],
    {
      ...process.env,
      DATABASE_URL: `postgres://postgres:${password}@127.0.0.1:5432/wikisavvy_key_write_recovery`,
      APP_SECRET: appSecret,
    },
    autoRemove,
  );
}
async function healthy() {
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
}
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
async function fingerprint() {
  const data = {
    keys: await db`select id,name,creator_id,workspace_id,credential_hash,scopes,expires_at,created_at,updated_at,deleted_at from api_keys order by id`,
    templates: await db`select * from templates order by id`,
    attachments: await db`select * from attachments order by id`,
    pages:
      await db`select id,slug_id,title,content,ydoc,workspace_id,space_id,parent_page_id from pages order by id`,
    migrations: await db`select * from kysely_migration order by name`,
  };
  return createHash("sha256").update(JSON.stringify(data)).digest("hex");
}
try {
  for (const image of [primary, recovery, legacy])
    check(docker(["image", "inspect", image]).status === 0);
  start(
    names.db,
    [
      "-p",
      "127.0.0.1::5432",
      "-p",
      "127.0.0.1::3000",
      "--tmpfs",
      "/var/lib/postgresql:rw,size=512m",
      "--mount",
      "type=volume,destination=/app/data/storage",
      "-e",
      "POSTGRES_PASSWORD",
      "-e",
      "POSTGRES_DB=wikisavvy_key_write_recovery",
      "postgres@sha256:2ea8630df176ad090ec92136dee850397c5af8781e4bcf2e4162593691c61bbc",
    ],
    { ...process.env, POSTGRES_PASSWORD: password },
  );
  check(
    docker(["exec", names.db, "chown", "1000:1000", "/app/data/storage"])
      .status === 0,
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
  origin = `http://${address(3000)}`;
  db = postgres(
    `postgres://postgres:${password}@${address(5432)}/wikisavvy_key_write_recovery`,
    { onnotice: () => {} },
  );
  stage = "seed real prior-release data and an existing read-only credential";
  startApp(legacy);
  await healthy();
  const workspace = await success("auth/setup", {
    name: "Recovery owner",
    email: "key-write-recovery@example.invalid",
    password: loginPassword,
    workspaceName: "Write-key recovery fixture",
  });
  const login = await request("auth/login", {
    email: "key-write-recovery@example.invalid",
    password: loginPassword,
  });
  check(login.status === 200);
  const cookie = login.headers.get("set-cookie")?.split(";")[0];
  check(cookie?.startsWith("authToken="));
  const browser = { cookie };
  const space = (
    await db`select id from spaces where workspace_id=${workspace.id} and deleted_at is null limit 1`
  )[0];
  check(!!space);
  const page = await success(
    "pages/create",
    {
      spaceId: space.id,
      title: "Preserved prior page",
      content: "Prior page body",
      format: "markdown",
    },
    browser,
  );
  const reader = await success(
    "wikisavvy/api-keys/create",
    { name: "Existing reader" },
    browser,
  );
  const readerAuth = { key: reader.credential };
  const readerBefore = await fingerprint();
  check(
    (await request("pages/info", { pageId: page.id }, readerAuth)).status ===
      200,
  );
  check((await fingerprint()) === readerBefore);
  const bytes = Buffer.from("write-key recovery fixture file bytes");
  const form = new FormData();
  form.append("pageId", page.id);
  form.append(
    "file",
    new Blob([bytes], { type: "application/octet-stream" }),
    "recovery.bin",
  );
  const uploaded = await fetch(`${origin}/api/files/upload`, {
    method: "POST",
    headers: { cookie },
    body: form,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  check(uploaded.status === 200);
  const body = await uploaded.json();
  const file = body.data ?? body;
  const template = await success(
    "templates/create",
    { sourcePageId: page.id, confirmRestrictedSource: true },
    browser,
  );
  check(!!template.id);
  const beforeMigration = (
    await db`select credential_hash,scopes from api_keys where id=${reader.key.id}`
  )[0];
  stop(names.app);
  stage =
    "forward migration preserves existing credential and enables opt-in writer";
  startApp(primary);
  await healthy();
  const inventory = await db`select name from kysely_migration order by name`;
  check(
    inventory.length === 68 &&
      inventory.some(
        (row) =>
          row.name === "20261129T180000-wikisavvy-personal-api-key-writes",
      ),
  );
  const afterMigration = (
    await db`select credential_hash,scopes from api_keys where id=${reader.key.id}`
  )[0];
  check(JSON.stringify(beforeMigration) === JSON.stringify(afterMigration));
  check(
    (await request("pages/info", { pageId: page.id }, readerAuth)).status ===
      200,
  );
  check(
    (await request("pages/create", { spaceId: space.id }, readerAuth))
      .status === 403,
  );
  const writer = await success(
    "wikisavvy/api-keys/create",
    { name: "Recovery writer", access: "read-write" },
    browser,
  );
  const revoked = await success(
    "wikisavvy/api-keys/create",
    { name: "Revoked writer", access: "read-write" },
    browser,
  );
  await success(
    "wikisavvy/api-keys/revoke",
    { keyId: revoked.key.id },
    browser,
  );
  const writerAuth = { key: writer.credential };
  const written = await success(
    "pages/create",
    {
      spaceId: space.id,
      title: "Writer page",
      content: "Writer body",
      format: "markdown",
    },
    writerAuth,
  );
  check(
    (await request("pages/info", { pageId: written.id }, writerAuth)).status ===
      200,
  );
  check(
    (
      await request(
        "pages/create",
        { spaceId: space.id },
        { key: revoked.credential },
      )
    ).status === 401,
  );
  stop(names.app);
  const beforeRecovery = await fingerprint();
  stage =
    "untouched prior image refuses the new migration instead of corrupting data";
  startApp(legacy, names.legacy, false);
  await waitForReady(() => {
    const logs = docker(["logs", names.legacy]);
    return /previously executed migration .* is missing/.test(
      logs.stdout + logs.stderr,
    );
  });
  check(true);
  stop(names.legacy);
  check((await fingerprint()) === beforeRecovery);
  stage =
    "schema-aware recovery keeps readers usable and write credentials fail closed";
  startApp(recovery);
  await healthy();
  check(
    (await request("pages/info", { pageId: page.id }, readerAuth)).status ===
      200,
  );
  check(
    (await request("pages/create", { spaceId: space.id }, readerAuth))
      .status === 403,
  );
  for (const credential of [writer.credential, revoked.credential]) {
    check(
      (await request("pages/info", { pageId: page.id }, { key: credential }))
        .status === 401,
    );
    check(
      (
        await request(
          "pages/update",
          { pageId: written.id, title: "Must not change" },
          { key: credential },
        )
      ).status === 401,
    );
  }
  check(
    (await request("templates/info", { templateId: template.id }, browser))
      .status === 200,
  );
  const recoveredFile = await request(
    `files/${file.id}/recovery.bin`,
    {},
    readerAuth,
    "GET",
  );
  check(
    recoveredFile.status === 200 &&
      Buffer.from(await recoveredFile.arrayBuffer()).equals(bytes),
  );
  check((await fingerprint()) === beforeRecovery);
  stop(names.app);
  stage =
    "forward return restores writer behavior with byte-identical retained records";
  startApp(primary);
  await healthy();
  check((await fingerprint()) === beforeRecovery);
  check(
    (await request("pages/info", { pageId: page.id }, readerAuth)).status ===
      200,
  );
  check(
    (
      await request(
        "pages/update",
        { pageId: written.id, title: "Writer restored" },
        writerAuth,
      )
    ).status === 200,
  );
  const readback = await success(
    "pages/info",
    { pageId: written.id },
    writerAuth,
  );
  check(
    readback.title === "Writer restored" &&
      JSON.stringify(readback.content).includes("Writer body"),
  );
  check(
    (
      await request(
        "pages/create",
        { spaceId: space.id },
        { key: revoked.credential },
      )
    ).status === 401,
  );
  const forwardFile = await request(
    `files/${file.id}/recovery.bin`,
    {},
    readerAuth,
    "GET",
  );
  check(
    forwardFile.status === 200 &&
      Buffer.from(await forwardFile.arrayBuffer()).equals(bytes),
  );
  console.log(
    JSON.stringify({
      passed: true,
      checks,
      primary,
      recovery,
      legacyRefused: true,
      readerPreserved: true,
      writerFailsClosedDuringRecovery: true,
      revokedWriterRemainsRevoked: true,
      dataFingerprint: beforeRecovery,
    }),
  );
} catch (error) {
  console.error(
    "Write-key recovery rehearsal failed; credential-bearing diagnostics withheld.",
  );
  console.error(
    JSON.stringify({
      stage,
      checksCompleted: checks,
      error: safeFixtureError(error),
      lastRequest,
    }),
  );
  process.exitCode = 1;
} finally {
  if (db) await db.end({ timeout: 5 });
  for (const name of [...created.keys()].reverse()) {
    try {
      stop(name);
    } catch {
      console.error(`Could not clean up owned fixture ${name}`);
      process.exitCode = 1;
    }
  }
}

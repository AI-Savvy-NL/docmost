import { randomBytes, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";

const name = `wikisavvy-api-key-test-${randomUUID()}`;
const password = randomBytes(32).toString("hex");
const image =
  "postgres@sha256:2ea8630df176ad090ec92136dee850397c5af8781e4bcf2e4162593691c61bbc";
let created = false;
function docker(args, env = process.env) {
  return spawnSync("docker", args, { env, encoding: "utf8", timeout: 30000 });
}
try {
  const start = docker(
    [
      "run",
      "--rm",
      "-d",
      "--name",
      name,
      "--label",
      "io.wikisavvy.test=api-keys",
      "-p",
      "127.0.0.1::5432",
      "--tmpfs",
      "/var/lib/postgresql:rw,size=512m",
      "-e",
      "POSTGRES_PASSWORD",
      "-e",
      "POSTGRES_DB=wikisavvy_api_key_test",
      image,
    ],
    { ...process.env, POSTGRES_PASSWORD: password },
  );
  if (start.status !== 0)
    throw new Error("Local API-key fixture could not start");
  created = true;
  let ready = false;
  for (let attempt = 0; attempt < 60; attempt++) {
    if (docker(["exec", name, "pg_isready", "-U", "postgres"]).status === 0) {
      ready = true;
      break;
    }
    await delay(500);
  }
  if (!ready) throw new Error("Local API-key fixture not ready");
  const address = docker(["port", name, "5432/tcp"]).stdout.trim();
  if (!/^127\.0\.0\.1:\d+$/.test(address)) throw new Error("Unexpected bind");
  const config = JSON.parse(
    readFileSync(resolve("apps/server/package.json"), "utf8"),
  ).jest;
  config.rootDir = resolve("apps/server/src");
  config.transform["^.+\\.(t|j)sx?$"] = [
    "ts-jest",
    { tsconfig: { allowJs: true, module: "CommonJS" } },
  ];
  config.transformIgnorePatterns = [
    "/node_modules/(?!(\\.pnpm/)?(nanoid|uuid|image-dimensions|marked|happy-dom|@fastify\\+cookie|@fastify/cookie|cookie)(@|/))",
  ];
  const result = spawnSync(
    process.execPath,
    [
      resolve("apps/server/node_modules/jest/bin/jest.js"),
      "--config",
      JSON.stringify(config),
      "--runInBand",
      "--runTestsByPath",
      ...(process.argv.length > 2
        ? process.argv.slice(2)
        : [
            "src/core/api-key/api-key.integration.spec.ts",
            "src/core/api-key/api-key-search.spec.ts",
            "src/core/api-key/api-key-write-controllers.spec.ts",
            "src/common/guards/personal-api-key.guard.spec.ts",
            "src/common/guards/jwt-auth.guard.spec.ts",
            "src/common/guards/api-key-read-routes.spec.ts",
            "src/core/audit/audit.controller.spec.ts",
            "src/core/space/space-archive.controller.spec.ts",
          ]),
    ],
    {
      cwd: resolve("apps/server"),
      stdio: "inherit",
      env: {
        ...process.env,
        WIKISAVVY_API_KEY_TEST_DATABASE_URL: `postgres://postgres:${password}@${address}/wikisavvy_api_key_test`,
      },
    },
  );
  process.exitCode = result.status ?? 1;
} catch {
  console.error(
    "Local API-key fixture failed; credential-bearing diagnostics withheld.",
  );
  process.exitCode = 1;
} finally {
  if (created && docker(["stop", "--time", "5", name]).status !== 0) {
    console.error(`Could not clean up test container ${name}`);
    process.exitCode = 1;
  }
}

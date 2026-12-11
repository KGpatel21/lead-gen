/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * node-postgres pool for a real Postgres (server mode, or local mode with
 * LOCAL_DATABASE_URL). SSL is resolved by sslMode.ts; inside Docker a
 * localhost URL is rewritten to the compose service name.
 */

import fs from "fs";
import pg from "pg";
import { resolveSslConfig } from "../sslMode";

// --- Docker detection --------------------------------------------------------
// The kernel drops a `/.dockerenv` marker in every Docker container.
// Kubernetes / containerd also set /.dockerenv or /run/.containerenv.
function detectContainerRuntime(): boolean {
  if (process.env.RUNNING_IN_DOCKER === "true" || process.env.RUNNING_IN_DOCKER === "1") return true;
  try {
    if (fs.existsSync("/.dockerenv")) return true;
    if (fs.existsSync("/run/.containerenv")) return true;
    if (process.platform === "linux") {
      const cgroup = fs.readFileSync("/proc/1/cgroup", "utf8");
      if (/docker|containerd|kubepods|podman/.test(cgroup)) return true;
    }
  } catch {
    /* not linux / permission denied — assume not in a container */
  }
  return false;
}

const IS_CONTAINER = detectContainerRuntime();
const COMPOSE_PG_HOSTNAME = process.env.COMPOSE_PG_HOSTNAME || "postgres";

function rewriteLocalhostForDocker(rawUrl: string): { url: string; rewritten: boolean } {
  if (!IS_CONTAINER) return { url: rawUrl, rewritten: false };
  try {
    const u = new URL(rawUrl);
    if (u.hostname === "localhost" || u.hostname === "127.0.0.1" || u.hostname === "::1") {
      u.hostname = COMPOSE_PG_HOSTNAME;
      return { url: u.toString(), rewritten: true };
    }
  } catch {
    // Malformed URL — hand off to pg which will surface its own error.
  }
  return { url: rawUrl, rewritten: false };
}

export function createPgPool(rawUrl: string): { pool: pg.Pool; host: string | null } {
const { url: effectiveDatabaseUrl, rewritten } = rewriteLocalhostForDocker(rawUrl);
const sslResolution = resolveSslConfig(effectiveDatabaseUrl);

// Belt-and-braces: prevent the pg driver from reading PGSSLMODE / PGSSL* on
// its own if we've decided SSL is off. `ssl: false` in the Pool config
// already wins in node-pg >=8, but stripping the env is a safety net for
// any transitive lib that reaches for the env var directly.
if (sslResolution.ssl === false) {
  delete process.env.PGSSLMODE;
  delete process.env.PGSSL;
  delete process.env.PGSSLCERT;
  delete process.env.PGSSLKEY;
  delete process.env.PGSSLROOTCERT;
  delete process.env.PGSSLCRL;
}

if (rewritten) {
  const safe = effectiveDatabaseUrl.replace(/:\/\/[^:]+:[^@]+@/, "://***:***@");
  console.warn(
    `[db.pool] container runtime detected — rewrote DATABASE_URL localhost → ${COMPOSE_PG_HOSTNAME}: ${safe}`
  );
}

console.log(
  `[db.pool] host=${sslResolution.host ?? "?"} ssl=${sslResolution.ssl === false ? "disabled" : "enabled"} — ${sslResolution.reason}`
);

const pool = new pg.Pool({
  connectionString: effectiveDatabaseUrl,
  ssl: sslResolution.ssl,
  max: 20,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 10_000,
});

pool.on("error", (err) => {
  console.error("[db.pool] idle client error:", err.message);
});
return { pool, host: sslResolution.host ?? null };
}

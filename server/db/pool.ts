/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * The shared database handle every repository uses.
 *
 * `pool` is a thin facade over whichever storage is active (see
 * storage/storageConfig.ts): an Excel workbook, a local database or a
 * server Postgres. Repositories keep calling pool.query()/pool.connect()
 * exactly as before.
 */

import type pg from "pg";
import { storage } from "./storage/storageManager";

type QueryArgs = [text: string | { text: string; values?: unknown[] }, values?: unknown[]];

export const pool = {
  query: (...args: QueryArgs): Promise<pg.QueryResult<any>> => {
    const p: Promise<pg.QueryResult<any>> = (storage.pool as any).query(...args);
    const text = typeof args[0] === "string" ? args[0] : args[0].text;
    // Lets server/local modes keep the Excel copy + lead workbooks current.
    return p.then((r) => { storage.noteStatement(text); return r; });
  },
  connect: (): Promise<pg.PoolClient> => (storage.pool as any).connect(),
  on: (event: string, fn: (...a: any[]) => void) => (storage.pool as any).on(event, fn),
  end: (): Promise<void> => (storage.pool as any).end(),
  get totalCount(): number { return (storage.pool as any).totalCount ?? 0; },
  get idleCount(): number { return (storage.pool as any).idleCount ?? 0; },
  get waitingCount(): number { return (storage.pool as any).waitingCount ?? 0; },
};

pool.on("error", (err: Error) => {
  console.error("[db.pool] idle client error:", err.message);
});

export async function withTransaction<T>(
  fn: (client: pg.PoolClient) => Promise<T>
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    try {
      await client.query("ROLLBACK");
    } catch {
      /* ignore rollback failure */
    }
    throw err;
  } finally {
    client.release();
  }
}

export async function pingDatabase(): Promise<boolean> {
  const r = await pool.query("SELECT 1 AS ok");
  return r.rows[0]?.ok === 1;
}

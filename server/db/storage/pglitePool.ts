/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * A node-postgres-compatible Pool on top of PGlite (Postgres compiled to
 * WebAssembly, running inside this process). Lets every repository keep
 * calling pool.query()/pool.connect() unchanged whether the data lives in
 * a server Postgres, an embedded on-disk database or an Excel workbook.
 *
 * PGlite has a single connection, so a checked-out client (used for
 * BEGIN … COMMIT) holds an exclusive lock: plain pool.query() calls wait
 * until it is released. That keeps transactions isolated exactly as they
 * would be with a real pool.
 */

import { PGlite } from "@electric-sql/pglite";
import { pgcrypto } from "@electric-sql/pglite/contrib/pgcrypto";

export interface QueryResultLike {
  rows: any[];
  rowCount: number;
  fields: Array<{ name: string; dataTypeID: number }>;
  command?: string;
}

const MULTI_STATEMENT_ERR = /cannot insert multiple commands into a prepared statement/i;
const WRITE_RE = /^\s*(insert|update|delete|create|alter|drop|truncate|merge|do|copy|with\b[\s\S]*\b(insert|update|delete)\b)/i;

export function isWriteStatement(text: string): boolean {
  return WRITE_RE.test(text);
}

class Mutex {
  private tail: Promise<void> = Promise.resolve();
  private holders = 0;
  get locked() { return this.holders > 0; }
  async acquire(): Promise<() => void> {
    let release!: () => void;
    const next = new Promise<void>((r) => (release = r));
    const prev = this.tail;
    this.tail = prev.then(() => next);
    await prev;
    this.holders++;
    let done = false;
    return () => {
      if (done) return;
      done = true;
      this.holders--;
      release();
    };
  }
}

export class PglitePool {
  readonly db: PGlite;
  private readonly lock = new Mutex();
  /** Called after every statement that may have changed data. */
  onWrite: (() => void) | null = null;
  private listeners: Record<string, Array<(...a: any[]) => void>> = {};

  constructor(dataDir?: string) {
    // dataDir undefined → in-memory (Excel mode); otherwise persisted on disk.
    this.db = new PGlite(dataDir ? { dataDir, extensions: { pgcrypto } } : { extensions: { pgcrypto } });
  }

  async ready(): Promise<void> {
    await this.db.waitReady;
  }

  /** Run one statement without taking the pool lock (caller holds it or doesn't need it). */
  async rawQuery(text: string, values?: unknown[]): Promise<QueryResultLike> {
    let res: any;
    try {
      res = await this.db.query(text, (values as any[]) ?? []);
    } catch (err: any) {
      if ((!values || values.length === 0) && MULTI_STATEMENT_ERR.test(err?.message || "")) {
        const all = await this.db.exec(text);
        res = all[all.length - 1] ?? { rows: [], fields: [] };
      } else {
        throw err;
      }
    }
    if (this.onWrite && isWriteStatement(text)) this.onWrite();
    const rows = res.rows ?? [];
    return {
      rows,
      rowCount: typeof res.affectedRows === "number" && res.affectedRows > 0 ? res.affectedRows : rows.length,
      fields: (res.fields ?? []).map((f: any) => ({ name: f.name, dataTypeID: f.dataTypeID })),
    };
  }

  async query(textOrConfig: string | { text: string; values?: unknown[] }, values?: unknown[]): Promise<QueryResultLike> {
    const text = typeof textOrConfig === "string" ? textOrConfig : textOrConfig.text;
    const vals = typeof textOrConfig === "string" ? values : textOrConfig.values ?? values;
    const release = await this.lock.acquire();
    try {
      return await this.rawQuery(text, vals);
    } finally {
      release();
    }
  }

  /** Exclusive client for transactions. Other callers wait until release(). */
  async connect() {
    const release = await this.lock.acquire();
    const warn = setTimeout(() => {
      console.warn("[storage] a database transaction has been open for over 60s");
    }, 60_000);
    return {
      query: (textOrConfig: string | { text: string; values?: unknown[] }, values?: unknown[]) => {
        const text = typeof textOrConfig === "string" ? textOrConfig : textOrConfig.text;
        const vals = typeof textOrConfig === "string" ? values : textOrConfig.values ?? values;
        return this.rawQuery(text, vals);
      },
      release: () => {
        clearTimeout(warn);
        release();
      },
    };
  }

  /** Run fn with exclusive access (used by the Excel importer/exporter). */
  async exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const release = await this.lock.acquire();
    try {
      return await fn();
    } finally {
      release();
    }
  }

  on(event: string, fn: (...a: any[]) => void) {
    (this.listeners[event] ||= []).push(fn);
    return this;
  }

  async end(): Promise<void> {
    await this.db.close();
  }

  // node-pg Pool counters, for /metrics-style callers.
  get totalCount() { return 1; }
  get idleCount() { return this.lock.locked ? 0 : 1; }
  get waitingCount() { return 0; }
}

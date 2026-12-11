/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Excel workbook <-> database.
 *
 *   exportDatabaseToWorkbook(pool, file)  every table → one sheet (header row
 *                                         = column names), written atomically.
 *   importWorkbookIntoDatabase(pool, file) sheets → tables (replaces rows).
 *
 * Works against any pool (PGlite or a real Postgres), so it is also used to
 * carry data across when you switch between Excel / local / server mode.
 *
 * Cell format (so the file stays readable and editable in Excel):
 *   text/varchar/uuid → text      numbers → numbers      booleans → TRUE/FALSE
 *   timestamps/dates  → Excel dates (UTC)                 json/arrays → JSON text
 *   NULL → empty cell. Values longer than Excel's 32,767-character cell limit
 *   go to a side file (<workbook>.overflow.json) and the cell shows a marker.
 */

import fs from "fs";
import path from "path";
import ExcelJS from "exceljs";

type AnyPool = {
  query: (text: string, values?: unknown[]) => Promise<{ rows: any[]; rowCount?: number | null }>;
  connect: () => Promise<{ query: (text: string, values?: unknown[]) => Promise<{ rows: any[] }>; release: () => void }>;
};

interface ColumnInfo {
  name: string;
  dataType: string;   // information_schema data_type
  udt: string;        // udt_name (e.g. _text for text[])
  nullable: boolean;
  hasDefault: boolean;
}

interface TableInfo {
  name: string;
  columns: ColumnInfo[];
  primaryKey: string[];
}

const EXCEL_CELL_LIMIT = 32_000;
const OVERFLOW_MARKER = "⟪stored in overflow file⟫";
const META_SHEET = "_about";

/** Regenerable caches: kept out of the workbook to keep it small. */
export const SKIPPED_TABLES = new Set(
  (process.env.EXCEL_SKIP_TABLES || "google_places_cache,firecrawl_cache")
    .split(",").map((s) => s.trim()).filter(Boolean)
);

export async function describeSchema(pool: AnyPool): Promise<TableInfo[]> {
  const cols = await pool.query(
    `SELECT c.table_name, c.column_name, c.data_type, c.udt_name, c.is_nullable, c.column_default
       FROM information_schema.columns c
       JOIN information_schema.tables t
         ON t.table_name = c.table_name AND t.table_schema = c.table_schema
      WHERE c.table_schema = 'public' AND t.table_type = 'BASE TABLE'
      ORDER BY c.table_name, c.ordinal_position`
  );
  const pks = await pool.query(
    `SELECT tc.table_name, kcu.column_name
       FROM information_schema.table_constraints tc
       JOIN information_schema.key_column_usage kcu
         ON kcu.constraint_name = tc.constraint_name AND kcu.table_schema = tc.table_schema
      WHERE tc.table_schema = 'public' AND tc.constraint_type = 'PRIMARY KEY'
      ORDER BY tc.table_name, kcu.ordinal_position`
  );
  const tables = new Map<string, TableInfo>();
  for (const r of cols.rows) {
    const t = tables.get(r.table_name) ?? { name: r.table_name, columns: [], primaryKey: [] };
    t.columns.push({
      name: r.column_name,
      dataType: String(r.data_type),
      udt: String(r.udt_name),
      nullable: r.is_nullable === "YES",
      hasDefault: r.column_default !== null && r.column_default !== undefined,
    });
    tables.set(r.table_name, t);
  }
  for (const r of pks.rows) tables.get(r.table_name)?.primaryKey.push(r.column_name);
  return orderByForeignKeys(pool, [...tables.values()]);
}

/** Parents before children, so imports satisfy foreign keys without superuser tricks. */
async function orderByForeignKeys(pool: AnyPool, tables: TableInfo[]): Promise<TableInfo[]> {
  const fk = await pool.query(
    `SELECT DISTINCT tc.table_name AS child, ccu.table_name AS parent
       FROM information_schema.table_constraints tc
       JOIN information_schema.constraint_column_usage ccu
         ON ccu.constraint_name = tc.constraint_name AND ccu.table_schema = tc.table_schema
      WHERE tc.table_schema = 'public' AND tc.constraint_type = 'FOREIGN KEY'`
  );
  const deps = new Map<string, Set<string>>();
  for (const t of tables) deps.set(t.name, new Set());
  for (const r of fk.rows) if (r.child !== r.parent && deps.has(r.child)) deps.get(r.child)!.add(r.parent);
  const out: TableInfo[] = [];
  const seen = new Set<string>();
  const byName = new Map(tables.map((t) => [t.name, t]));
  const visit = (name: string, stack: Set<string>) => {
    if (seen.has(name) || stack.has(name)) return;
    stack.add(name);
    for (const p of deps.get(name) ?? []) visit(p, stack);
    stack.delete(name);
    seen.add(name);
    const t = byName.get(name);
    if (t) out.push(t);
  };
  for (const t of [...tables].sort((a, b) => a.name.localeCompare(b.name))) visit(t.name, new Set());
  return out;
}

const isJson = (c: ColumnInfo) => c.dataType === "json" || c.dataType === "jsonb";
const isArray = (c: ColumnInfo) => c.dataType === "ARRAY" || c.udt.startsWith("_");
const isBool = (c: ColumnInfo) => c.dataType === "boolean";
const isTimestamp = (c: ColumnInfo) => c.dataType.startsWith("timestamp");
const isDate = (c: ColumnInfo) => c.dataType === "date";
const isNumber = (c: ColumnInfo) =>
  ["integer", "bigint", "smallint", "real", "double precision", "numeric", "decimal"].includes(c.dataType);
const isBytea = (c: ColumnInfo) => c.dataType === "bytea";

function sheetNameFor(table: string, used: Set<string>): string {
  let base = table.slice(0, 31);
  let name = base;
  let i = 2;
  while (used.has(name.toLowerCase())) {
    const suffix = `~${i++}`;
    name = base.slice(0, 31 - suffix.length) + suffix;
  }
  used.add(name.toLowerCase());
  return name;
}

function toCell(col: ColumnInfo, v: unknown): unknown {
  if (v === null || v === undefined) return null;
  if (isJson(col) || isArray(col)) return JSON.stringify(v);
  if (isBytea(col)) return Buffer.isBuffer(v) ? `base64:${v.toString("base64")}` : String(v);
  if (isBool(col)) return Boolean(v);
  if (isTimestamp(col) || isDate(col)) {
    const d = v instanceof Date ? v : new Date(String(v));
    return isNaN(d.getTime()) ? String(v) : d;
  }
  if (isNumber(col)) {
    const n = typeof v === "number" ? v : Number(v);
    // Keep big integers / precise numerics exact as text.
    return Number.isFinite(n) && Math.abs(n) <= Number.MAX_SAFE_INTEGER && String(n) === String(v).replace(/\.0+$/, "") ? n : String(v);
  }
  if (typeof v === "object") return JSON.stringify(v);
  return String(v);
}

/** Normalise whatever Excel hands back (rich text, hyperlinks, formulas) to a plain value. */
function plainCellValue(v: any): unknown {
  if (v === null || v === undefined) return null;
  if (v instanceof Date) return v;
  if (typeof v === "object") {
    if (Array.isArray(v.richText)) return v.richText.map((p: any) => p.text).join("");
    if ("result" in v) return plainCellValue(v.result);
    if ("text" in v) return plainCellValue(v.text);
    if ("error" in v) return null;
  }
  return v;
}

function fromCell(col: ColumnInfo, raw: unknown): { value: unknown; omit?: boolean } {
  let v = plainCellValue(raw);
  if (v === "" || v === null || v === undefined) {
    if (!col.nullable) {
      if (col.hasDefault) return { value: undefined, omit: true };
      if (isJson(col)) return { value: isArray(col) ? "[]" : "{}" };
      if (isArray(col)) return { value: [] };
      if (isBool(col)) return { value: false };
      if (isNumber(col)) return { value: 0 };
      return { value: "" };
    }
    return { value: null };
  }
  if (isJson(col)) {
    if (typeof v === "string") {
      try { JSON.parse(v); return { value: v }; } catch { return { value: JSON.stringify(v) }; }
    }
    return { value: JSON.stringify(v) };
  }
  if (isArray(col)) {
    if (typeof v === "string") {
      try { const a = JSON.parse(v); return { value: Array.isArray(a) ? a : [a] }; } catch { return { value: v.split(",").map((s) => s.trim()) }; }
    }
    return { value: [v] };
  }
  if (isBool(col)) {
    if (typeof v === "boolean") return { value: v };
    return { value: ["true", "1", "yes", "y"].includes(String(v).trim().toLowerCase()) };
  }
  if (isTimestamp(col) || isDate(col)) {
    if (v instanceof Date) return { value: isDate(col) ? v.toISOString().slice(0, 10) : v.toISOString() };
    return { value: String(v) };
  }
  if (isNumber(col)) {
    if (typeof v === "number") return { value: v };
    const n = Number(String(v).replace(/,/g, ""));
    return { value: Number.isFinite(n) ? n : null };
  }
  if (isBytea(col)) {
    const s = String(v);
    return { value: s.startsWith("base64:") ? Buffer.from(s.slice(7), "base64") : Buffer.from(s) };
  }
  if (v instanceof Date) return { value: v.toISOString() };
  return { value: String(v) };
}

function overflowPath(file: string) {
  return `${file.replace(/\.xlsx$/i, "")}.overflow.json`;
}
const overflowKey = (table: string, pk: unknown[], col: string) => `${table}\u0001${JSON.stringify(pk)}\u0001${col}`;

export interface ExportResult {
  file: string;
  tables: number;
  rows: number;
  bytes: number;
}

/** Write every table to `file` (atomic: temp file + rename). */
export async function exportDatabaseToWorkbook(pool: AnyPool, file: string): Promise<ExportResult> {
  const schema = await describeSchema(pool);
  const wb = new ExcelJS.Workbook();
  wb.creator = "Outbound.AI portal";
  wb.created = new Date();
  const used = new Set<string>([META_SHEET.toLowerCase()]);
  const about = wb.addWorksheet(META_SHEET);
  about.columns = [
    { header: "sheet", key: "sheet", width: 32 },
    { header: "table", key: "table", width: 32 },
    { header: "rows", key: "rows", width: 10 },
  ];
  about.getRow(1).font = { bold: true };
  const overflow: Record<string, string> = {};
  let totalRows = 0;

  for (const t of schema) {
    if (SKIPPED_TABLES.has(t.name)) continue;
    const order = t.primaryKey.length ? ` ORDER BY ${t.primaryKey.map((c) => `"${c}"`).join(", ")}` : "";
    const res = await pool.query(`SELECT * FROM "${t.name}"${order}`);
    const sheetName = sheetNameFor(t.name, used);
    const ws = wb.addWorksheet(sheetName, { views: [{ state: "frozen", ySplit: 1 }] });
    ws.columns = t.columns.map((c) => ({
      header: c.name,
      key: c.name,
      width: Math.min(40, Math.max(10, c.name.length + 2)),
      style: isTimestamp(c) ? { numFmt: "yyyy-mm-dd hh:mm:ss" } : isDate(c) ? { numFmt: "yyyy-mm-dd" } : {},
    }));
    ws.getRow(1).font = { bold: true };
    for (const row of res.rows) {
      const out: Record<string, unknown> = {};
      for (const c of t.columns) {
        let cell = toCell(c, row[c.name]);
        if (typeof cell === "string" && cell.length > EXCEL_CELL_LIMIT) {
          overflow[overflowKey(t.name, t.primaryKey.map((k) => row[k]), c.name)] = cell;
          cell = OVERFLOW_MARKER;
        }
        out[c.name] = cell;
      }
      ws.addRow(out);
    }
    about.addRow({ sheet: sheetName, table: t.name, rows: res.rows.length });
    totalRows += res.rows.length;
  }
  about.addRow({});
  about.addRow({ sheet: "exported at", table: new Date().toISOString() });
  about.addRow({ sheet: "note", table: "Edit rows freely; keep the header row and sheet names. Empty cell = NULL." });

  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.writing-${process.pid}.xlsx`;
  await wb.xlsx.writeFile(tmp);
  const ovTmp = `${overflowPath(file)}.writing`;
  fs.writeFileSync(ovTmp, JSON.stringify(overflow));
  // rename fails with EBUSY/EPERM on Windows while Excel has the file open;
  // the caller retries later and keeps the data in memory meanwhile.
  try {
    fs.renameSync(tmp, file);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    try { fs.unlinkSync(ovTmp); } catch { /* ignore */ }
    throw err;
  }
  if (Object.keys(overflow).length) fs.renameSync(ovTmp, overflowPath(file));
  else { try { fs.unlinkSync(ovTmp); } catch { /* ignore */ } try { fs.unlinkSync(overflowPath(file)); } catch { /* ignore */ } }
  return { file, tables: schema.length, rows: totalRows, bytes: fs.statSync(file).size };
}

export interface ImportResult {
  file: string;
  tables: number;
  rows: number;
  skippedSheets: string[];
}

/**
 * Replace the contents of every table that has a sheet in `file`.
 * Tables without a sheet are left alone. Runs in one transaction.
 */
export async function importWorkbookIntoDatabase(
  pool: AnyPool,
  file: string,
  opts: { useClient?: { query: (t: string, v?: unknown[]) => Promise<any> } } = {}
): Promise<ImportResult> {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(file);
  let overflow: Record<string, string> = {};
  try { overflow = JSON.parse(fs.readFileSync(overflowPath(file), "utf8")); } catch { /* none */ }

  // Map sheet → table via the _about sheet, falling back to the sheet name.
  const sheetToTable = new Map<string, string>();
  const about = wb.getWorksheet(META_SHEET);
  about?.eachRow((row, n) => {
    if (n === 1) return;
    const s = plainCellValue(row.getCell(1).value);
    const t = plainCellValue(row.getCell(2).value);
    if (typeof s === "string" && typeof t === "string" && /^[a-z_][a-z0-9_]*$/.test(t)) sheetToTable.set(s, t);
  });

  // With a caller-held client (PGlite exclusive lock), every query must go
  // through that client — pool.query would wait on the lock forever.
  const q: AnyPool = opts.useClient
    ? { query: (t, v) => opts.useClient!.query(t, v), connect: pool.connect }
    : pool;
  const schema = await describeSchema(q);
  const byName = new Map(schema.map((t) => [t.name, t]));
  const plan: Array<{ table: TableInfo; ws: ExcelJS.Worksheet }> = [];
  const skippedSheets: string[] = [];
  wb.eachSheet((ws) => {
    if (ws.name === META_SHEET) return;
    const table = byName.get(sheetToTable.get(ws.name) ?? ws.name);
    if (!table || SKIPPED_TABLES.has(table.name)) { skippedSheets.push(ws.name); return; }
    plan.push({ table, ws });
  });
  // Import parents first.
  const rank = new Map(schema.map((t, i) => [t.name, i]));
  plan.sort((a, b) => rank.get(a.table.name)! - rank.get(b.table.name)!);

  const own = opts.useClient ? null : await pool.connect();
  const client = opts.useClient ?? own!;
  let rows = 0;
  try {
    if (own) await client.query("BEGIN");
    // Clear children before parents.
    for (const { table } of [...plan].reverse()) await client.query(`DELETE FROM "${table.name}"`);
    for (const { table, ws } of plan) {
      const header = ws.getRow(1);
      const colIndex: Array<{ col: ColumnInfo; idx: number }> = [];
      header.eachCell((cell, idx) => {
        const name = String(plainCellValue(cell.value) ?? "").trim();
        const col = table.columns.find((c) => c.name === name);
        if (col) colIndex.push({ col, idx });
      });
      if (!colIndex.length) continue;
      const pkIdx = table.primaryKey.map((k) => colIndex.find((c) => c.col.name === k));
      for (let r = 2; r <= ws.rowCount; r++) {
        const row = ws.getRow(r);
        if (!row.hasValues) continue;
        const names: string[] = [];
        const values: unknown[] = [];
        const pkValues = pkIdx.map((p) => (p ? plainCellValue(row.getCell(p.idx).value) : null));
        for (const { col, idx } of colIndex) {
          let raw: unknown = row.getCell(idx).value;
          if (plainCellValue(raw) === OVERFLOW_MARKER) {
            raw = overflow[overflowKey(table.name, pkValues.map((v) => (v instanceof Date ? v.toISOString() : v)), col.name)]
              ?? overflow[overflowKey(table.name, pkValues, col.name)] ?? null;
          }
          const { value, omit } = fromCell(col, raw);
          if (omit) continue;
          names.push(`"${col.name}"`);
          values.push(value);
        }
        if (!names.length) continue;
        const ph = values.map((_, i) => `$${i + 1}`).join(", ");
        await client.query(`INSERT INTO "${table.name}" (${names.join(", ")}) VALUES (${ph})`, values);
        rows++;
      }
    }
    if (own) await client.query("COMMIT");
  } catch (err) {
    if (own) { try { await client.query("ROLLBACK"); } catch { /* ignore */ } }
    throw err;
  } finally {
    own?.release();
  }
  return { file, tables: plan.length, rows, skippedSheets };
}

/** Rows per table (for the storage status screen). */
export async function tableCounts(pool: AnyPool): Promise<Record<string, number>> {
  const schema = await describeSchema(pool);
  const out: Record<string, number> = {};
  for (const t of schema) {
    const r = await pool.query(`SELECT COUNT(*)::int AS n FROM "${t.name}"`);
    out[t.name] = Number(r.rows[0]?.n ?? 0);
  }
  return out;
}

// Foto de SOLO LECTURA para la migración 0039 (cheques "Fuera de cartera
// (histórico)"). La usan el ejecutor (dentro de su transacción, antes y
// después del trabajo) y el auditor (contra la base, sin transacción), así
// ambos comparan exactamente lo mismo. Solo SELECT/PRAGMA; devuelve conteos,
// importes agregados y huellas sha256 — nunca datos de cheques ni de clientes.
//
// Lo que la 0039 NUNCA puede cambiar:
//   - el esquema, salvo las dos columnas nuevas de received_checks;
//   - ninguna fila de received_checks en sus columnas previas (estado,
//     importe, custodia, fechas, origen…);
//   - Caja, cobros, entregas ni rendiciones (conteos e importes).

import { createHash } from "crypto";

export interface Snapshot0039Client {
  execute(sql: string, params?: any[]): Promise<{ rows: any[] }>;
}

export const MIGRATION_0039_COLUMN_NAMES = ["out_of_portfolio_at", "out_of_portfolio_by"] as const;

/** Tablas de Caja, cobros, entregas y rendiciones: [clave, tabla, expresión de importe en centavos o null]. */
export const WATCHED_TABLES_0039: ReadonlyArray<readonly [string, string, string | null]> = [
  // Cobros
  ["cobros_pagos", "payments", "ROUND(COALESCE(SUM(amount), 0) * 100)"],
  ["cobros_medios_pago", "payment_splits", "COALESCE(SUM(amount_cents), 0)"],
  ["cobros_lotes", "payment_batches", null],
  ["cobros_medios_lote", "payment_batch_splits", "COALESCE(SUM(amount_cents), 0)"],
  ["cobros_contado_periodo", "cash_period_payments", null],
  ["cobros_ajustes", "payment_amount_adjustments", "COALESCE(SUM(amount_cents), 0)"],
  ["cobros_fondeo_titular", "payment_batch_funding_allocations", "COALESCE(SUM(amount_cents), 0)"],
  // Caja
  ["caja_cobros_manuales", "cash_entries", "ROUND(COALESCE(SUM(amount), 0) * 100)"],
  ["caja_deudas", "cash_debts", "ROUND(COALESCE(SUM(amount), 0) * 100)"],
  ["caja_gastos", "cash_expenses", "ROUND(COALESCE(SUM(amount), 0) * 100)"],
  ["caja_dinero_propio", "own_money_movements", "ROUND(COALESCE(SUM(amount), 0) * 100)"],
  ["caja_cuenta_corriente", "insured_account_movements", null],
  // Entregas de cheques
  ["entregas", "check_deliveries", "COALESCE(SUM(amount_cents), 0)"],
  // Rendiciones
  ["rendiciones", "remittances", null],
  ["rendiciones_partidas", "remittance_items", "ROUND(COALESCE(SUM(amount), 0) * 100)"],
  ["rendiciones_medios", "remittance_allocations", "COALESCE(SUM(amount_cents), 0)"],
];

export interface Snapshot0039 {
  /** Cuántas de las 2 columnas nuevas existen (0, 1 o 2). */
  columns0039: number;
  /** Definición exacta de las columnas nuevas: INTEGER, nullable, sin default; _by con FK a users(id). */
  columns0039DefinitionOk: boolean;
  /** Huella del esquema completo SIN las columnas de la 0039 (tablas, índices, triggers, vistas y columnas). */
  schemaFingerprint: string;
  /** Huella de todas las filas de received_checks en sus columnas previas a la 0039. */
  checksFingerprint: string;
  values: Record<string, number>;
}

function sha(parts: unknown[]): string {
  const h = createHash("sha256");
  for (const p of parts) { h.update(JSON.stringify(p)); h.update("\n"); }
  return h.digest("hex");
}

async function one(db: Snapshot0039Client, sql: string): Promise<number> {
  return Number((await db.execute(sql)).rows[0]?.c ?? 0);
}

/** Saca las columnas de la 0039 de un CREATE TABLE (SQLite las agrega al final con ALTER TABLE ADD COLUMN). */
function stripColumns0039(createSql: string): string {
  return createSql
    .replace(/,\s*out_of_portfolio_at\s+INTEGER\s*/i, "")
    .replace(/,\s*out_of_portfolio_by\s+INTEGER\s+REFERENCES\s+users\s*\(\s*id\s*\)\s*/i, "");
}

export async function takeSnapshot0039(db: Snapshot0039Client): Promise<Snapshot0039> {
  const cols = (await db.execute("PRAGMA table_info(received_checks)")).rows as any[];
  if (cols.length === 0) throw new Error("No existe la tabla received_checks.");
  const isNew = (name: string) => (MIGRATION_0039_COLUMN_NAMES as readonly string[]).includes(name);
  const newCols = cols.filter((c) => isNew(String(c.name)));
  const fks = (await db.execute("PRAGMA foreign_key_list(received_checks)")).rows as any[];
  const byCol = newCols.find((c) => c.name === "out_of_portfolio_by");
  const atCol = newCols.find((c) => c.name === "out_of_portfolio_at");
  const defOk = (c: any) => c && String(c.type).toUpperCase() === "INTEGER" && Number(c.notnull) === 0 && c.dflt_value == null && Number(c.pk) === 0;
  const columns0039DefinitionOk = newCols.length === 2 && defOk(atCol) && defOk(byCol)
    && fks.some((f) => f.from === "out_of_portfolio_by" && f.table === "users" && (f.to == null || f.to === "id"))
    && !fks.some((f) => f.from === "out_of_portfolio_at");

  const preCols = cols.filter((c) => !isNew(String(c.name)));
  const master = (await db.execute(
    "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name"
  )).rows as any[];
  const schemaFingerprint = sha([
    ...master.map((m) => [m.type, m.name, m.tbl_name, m.type === "table" && m.name === "received_checks" ? stripColumns0039(String(m.sql)) : m.sql]),
    preCols.map((c) => [c.cid, c.name, c.type, c.notnull, c.dflt_value, c.pk]),
    fks.filter((f) => !isNew(String(f.from))).map((f) => [f.from, f.table, f.to]),
  ]);

  const names = preCols.map((c) => String(c.name));
  const rows = (await db.execute(`SELECT ${names.map((n) => `"${n}"`).join(", ")} FROM received_checks ORDER BY id`)).rows as any[];
  const checksFingerprint = sha(rows.map((r) => names.map((n) => r[n] ?? null)));

  const values: Record<string, number> = {
    columnas_0039: newCols.length,
    columnas_received_checks: cols.length,
    objetos_esquema: master.length,
    cheques_total: await one(db, "SELECT COUNT(*) AS c FROM received_checks"),
    cheques_importe_cents: await one(db, "SELECT COALESCE(SUM(amount_cents), 0) AS c FROM received_checks"),
    cheques_en_cartera: await one(db, "SELECT COUNT(*) AS c FROM received_checks WHERE status = 'en_cartera'"),
    cheques_entregado_compania: await one(db, "SELECT COUNT(*) AS c FROM received_checks WHERE status = 'entregado_compania'"),
    cheques_cobrado: await one(db, "SELECT COUNT(*) AS c FROM received_checks WHERE status = 'cobrado'"),
    cheques_rechazado: await one(db, "SELECT COUNT(*) AS c FROM received_checks WHERE status = 'rechazado'"),
    cheques_anulado: await one(db, "SELECT COUNT(*) AS c FROM received_checks WHERE status = 'anulado'"),
    custodia_pendiente: await one(db, "SELECT COUNT(*) AS c FROM received_checks WHERE custody_verification = 'pendiente'"),
    custodia_pendiente_importe_cents: await one(db, "SELECT COALESCE(SUM(amount_cents), 0) AS c FROM received_checks WHERE custody_verification = 'pendiente'"),
    custodia_verificado: await one(db, "SELECT COUNT(*) AS c FROM received_checks WHERE custody_verification = 'verificado'"),
    custodia_sin_marca: await one(db, "SELECT COUNT(*) AS c FROM received_checks WHERE custody_verification IS NULL"),
  };
  for (const [key, table, amountExpr] of WATCHED_TABLES_0039) {
    values[`${key}_filas`] = await one(db, `SELECT COUNT(*) AS c FROM ${table}`);
    if (amountExpr) values[`${key}_importe_cents`] = await one(db, `SELECT ${amountExpr} AS c FROM ${table}`);
  }
  if (newCols.length === 2) {
    values.fuera_de_cartera = await one(db, "SELECT COUNT(*) AS c FROM received_checks WHERE out_of_portfolio_at IS NOT NULL");
    values.fuera_de_cartera_importe_cents = await one(db, "SELECT COALESCE(SUM(amount_cents), 0) AS c FROM received_checks WHERE out_of_portfolio_at IS NOT NULL");
    values.columnas_0039_no_nulas = await one(db, "SELECT COUNT(*) AS c FROM received_checks WHERE out_of_portfolio_at IS NOT NULL OR out_of_portfolio_by IS NOT NULL");
    values.fuera_de_cartera_marca_incompleta = await one(db,
      "SELECT COUNT(*) AS c FROM received_checks WHERE (out_of_portfolio_at IS NULL) <> (out_of_portfolio_by IS NULL)");
    values.fuera_de_cartera_no_historico = await one(db,
      "SELECT COUNT(*) AS c FROM received_checks WHERE out_of_portfolio_at IS NOT NULL AND (custody_verification IS NULL OR custody_verification <> 'pendiente')");
    values.fuera_de_cartera_usuario_inexistente = await one(db,
      "SELECT COUNT(*) AS c FROM received_checks r WHERE r.out_of_portfolio_by IS NOT NULL AND NOT EXISTS (SELECT 1 FROM users u WHERE u.id = r.out_of_portfolio_by)");
    values.fuera_de_cartera_con_entrega_activa = await one(db,
      "SELECT COUNT(*) AS c FROM received_checks r WHERE r.out_of_portfolio_at IS NOT NULL AND EXISTS (SELECT 1 FROM check_deliveries d WHERE d.received_check_id = r.id AND d.status IN ('entregado', 'devolucion_pendiente'))");
  }
  return { columns0039: newCols.length, columns0039DefinitionOk, schemaFingerprint, checksFingerprint, values };
}

/** Claves que la 0039 nunca cambia (todo menos las de las columnas nuevas y el conteo de columnas). */
export function invariantKeys0039(values: Record<string, number>): string[] {
  const variant = new Set([
    "columnas_0039", "columnas_received_checks", "fuera_de_cartera", "fuera_de_cartera_importe_cents", "columnas_0039_no_nulas",
    "fuera_de_cartera_marca_incompleta", "fuera_de_cartera_no_historico", "fuera_de_cartera_usuario_inexistente", "fuera_de_cartera_con_entrega_activa",
  ]);
  return Object.keys(values).filter((k) => !variant.has(k)).sort();
}

// Foto de SOLO LECTURA para la migración 0040 (cuotas "Pagada (histórico)").
// La usan el ejecutor (dentro de su transacción, antes y después del trabajo)
// y el auditor (contra la base, sin transacción), así ambos comparan
// exactamente lo mismo. Solo SELECT/PRAGMA; devuelve conteos, importes
// agregados y huellas sha256 — nunca datos de cuotas, pólizas ni clientes.
//
// Lo que la 0040 NUNCA puede cambiar:
//   - el esquema, salvo sus 13 objetos (tabla de eventos, 2 índices, la
//     columna historical_paid_event_id y 9 triggers);
//   - ninguna fila de policy_installments en sus columnas previas (estado,
//     importe, vencimiento, nota, rendida…);
//   - Caja, cobros, cheques, entregas ni rendiciones (conteos e importes).

import { createHash } from "crypto";
import { MIGRATION_0040_COLUMN, MIGRATION_0040_STATEMENTS, MIGRATION_0040_TABLE } from "./apply-0040-installment-historical-paid";
import { WATCHED_TABLES_0039 } from "./snapshot-0039-received-checks-out-of-portfolio";

export interface Snapshot0040Client {
  execute(sql: string, params?: any[]): Promise<{ rows: any[] }>;
}

/** Cobros, Caja, entregas y rendiciones (las mismas que vigila la 0039) + cheques recibidos. */
export const WATCHED_TABLES_0040: ReadonlyArray<readonly [string, string, string | null]> = [
  ...WATCHED_TABLES_0039,
  ["cheques", "received_checks", "COALESCE(SUM(amount_cents), 0)"],
];

/** Objetos de la 0040 en sqlite_master (todo menos la columna). */
const OBJECTS_0040 = MIGRATION_0040_STATEMENTS.filter((s) => s.kind !== "column");
const OBJECT_NAMES_0040 = new Set(OBJECTS_0040.map((s) => s.name));

export interface Snapshot0040 {
  /** Cuántos de los 13 objetos de la 0040 existen (0 = pre, 13 = post). */
  objects0040: number;
  /** Los 13 existen con la definición exacta del aplicador (SQL de tabla, índices y triggers; columna INTEGER nullable sin default con FK a la tabla de eventos). */
  definition0040Ok: boolean;
  /** Huella del esquema completo SIN los objetos de la 0040. */
  schemaFingerprint: string;
  /** Huella de todas las filas de policy_installments en sus columnas previas a la 0040. */
  installmentsFingerprint: string;
  values: Record<string, number>;
}

function sha(parts: unknown[]): string {
  const h = createHash("sha256");
  for (const p of parts) { h.update(JSON.stringify(p)); h.update("\n"); }
  return h.digest("hex");
}

const norm = (sql: unknown) => String(sql ?? "").replace(/\s+/g, " ").replace(/;\s*$/, "").trim();

async function one(db: Snapshot0040Client, sql: string): Promise<number> {
  return Number((await db.execute(sql)).rows[0]?.c ?? 0);
}

/** Saca la columna de la 0040 del CREATE TABLE de policy_installments (SQLite la agrega al final con ADD COLUMN). */
function stripColumn0040(createSql: string): string {
  return createSql.replace(/,\s*historical_paid_event_id\s+INTEGER\s+REFERENCES\s+installment_historical_paid_events\s*\(\s*id\s*\)\s*/i, "");
}

export async function takeSnapshot0040(db: Snapshot0040Client): Promise<Snapshot0040> {
  const cols = (await db.execute("PRAGMA table_info(policy_installments)")).rows as any[];
  if (cols.length === 0) throw new Error("No existe la tabla policy_installments.");
  const fks = (await db.execute("PRAGMA foreign_key_list(policy_installments)")).rows as any[];
  const newCol = cols.find((c) => String(c.name) === MIGRATION_0040_COLUMN);
  const master = (await db.execute(
    "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name"
  )).rows as any[];

  const present = OBJECTS_0040.filter((s) => master.some((m) => m.type === s.kind && m.name === s.name));
  const objects0040 = present.length + (newCol ? 1 : 0);
  const sameSql = OBJECTS_0040.every((s) => {
    const m = master.find((x) => x.type === s.kind && x.name === s.name);
    return m && norm(m.sql) === norm(s.ddl);
  });
  const colOk = !!newCol && String(newCol.type).toUpperCase() === "INTEGER" && Number(newCol.notnull) === 0
    && newCol.dflt_value == null && Number(newCol.pk) === 0
    && fks.some((f) => f.from === MIGRATION_0040_COLUMN && f.table === MIGRATION_0040_TABLE && (f.to == null || f.to === "id"));
  const definition0040Ok = objects0040 === MIGRATION_0040_STATEMENTS.length && sameSql && colOk;

  const preCols = cols.filter((c) => String(c.name) !== MIGRATION_0040_COLUMN);
  const schemaFingerprint = sha([
    ...master
      .filter((m) => !OBJECT_NAMES_0040.has(String(m.name)))
      .map((m) => [m.type, m.name, m.tbl_name, m.type === "table" && m.name === "policy_installments" ? stripColumn0040(String(m.sql)) : m.sql]),
    preCols.map((c) => [c.cid, c.name, c.type, c.notnull, c.dflt_value, c.pk]),
    fks.filter((f) => f.from !== MIGRATION_0040_COLUMN).map((f) => [f.from, f.table, f.to]),
  ]);

  const names = preCols.map((c) => String(c.name));
  const rows = (await db.execute(`SELECT ${names.map((n) => `"${n}"`).join(", ")} FROM policy_installments ORDER BY id`)).rows as any[];
  const installmentsFingerprint = sha(rows.map((r) => names.map((n) => r[n] ?? null)));

  const values: Record<string, number> = {
    objetos_0040: objects0040,
    columnas_policy_installments: cols.length,
    objetos_esquema: master.length,
    cuotas_total: await one(db, "SELECT COUNT(*) AS c FROM policy_installments"),
    cuotas_importe_cents: await one(db, "SELECT CAST(ROUND(COALESCE(SUM(amount), 0) * 100) AS INTEGER) AS c FROM policy_installments"),
    cuotas_pendiente: await one(db, "SELECT COUNT(*) AS c FROM policy_installments WHERE status = 'pendiente'"),
    cuotas_vencida: await one(db, "SELECT COUNT(*) AS c FROM policy_installments WHERE status = 'vencida'"),
    cuotas_pagada: await one(db, "SELECT COUNT(*) AS c FROM policy_installments WHERE status = 'pagada'"),
    cuotas_no_exigible: await one(db, "SELECT COUNT(*) AS c FROM policy_installments WHERE status = 'no_exigible'"),
    cuotas_duplicada: await one(db, "SELECT COUNT(*) AS c FROM policy_installments WHERE status = 'duplicada'"),
    cuotas_rendidas: await one(db, "SELECT COUNT(*) AS c FROM policy_installments WHERE rendered = 1"),
    // "pagada" sin ningún pago no anulado: las marcadas a mano antes de la 0040 (la 0040 no las reclasifica).
    cuotas_pagada_sin_pago: await one(db,
      "SELECT COUNT(*) AS c FROM policy_installments i WHERE i.status = 'pagada' AND NOT EXISTS (SELECT 1 FROM payments p WHERE p.installment_id = i.id AND p.status <> 'anulado')"),
  };
  for (const [key, table, amountExpr] of WATCHED_TABLES_0040) {
    values[`${key}_filas`] = await one(db, `SELECT COUNT(*) AS c FROM ${table}`);
    if (amountExpr) values[`${key}_importe_cents`] = await one(db, `SELECT ${amountExpr} AS c FROM ${table}`);
  }
  const tableExists = master.some((m) => m.type === "table" && m.name === MIGRATION_0040_TABLE);
  if (newCol && tableExists) {
    values.cuotas_marcadas = await one(db, `SELECT COUNT(*) AS c FROM policy_installments WHERE ${MIGRATION_0040_COLUMN} IS NOT NULL`);
    values.cuotas_marcadas_importe_cents = await one(db,
      `SELECT CAST(ROUND(COALESCE(SUM(amount), 0) * 100) AS INTEGER) AS c FROM policy_installments WHERE ${MIGRATION_0040_COLUMN} IS NOT NULL`);
    values.eventos = await one(db, `SELECT COUNT(*) AS c FROM ${MIGRATION_0040_TABLE}`);
    values.eventos_marcar = await one(db, `SELECT COUNT(*) AS c FROM ${MIGRATION_0040_TABLE} WHERE action = 'marcar'`);
    values.eventos_revertir = await one(db, `SELECT COUNT(*) AS c FROM ${MIGRATION_0040_TABLE} WHERE action = 'revertir'`);
    // Integridad (siempre 0 con la 0040 aplicada, también después del deploy).
    values.marca_estado_no_pagada = await one(db,
      `SELECT COUNT(*) AS c FROM policy_installments WHERE ${MIGRATION_0040_COLUMN} IS NOT NULL AND status <> 'pagada'`);
    values.marca_evento_invalido = await one(db,
      `SELECT COUNT(*) AS c FROM policy_installments i WHERE i.${MIGRATION_0040_COLUMN} IS NOT NULL AND NOT EXISTS (
         SELECT 1 FROM ${MIGRATION_0040_TABLE} e WHERE e.id = i.${MIGRATION_0040_COLUMN} AND e.action = 'marcar' AND e.installment_id = i.id AND e.policy_id = i.policy_id)`);
    values.marca_ya_revertida = await one(db,
      `SELECT COUNT(*) AS c FROM policy_installments i WHERE i.${MIGRATION_0040_COLUMN} IS NOT NULL AND EXISTS (
         SELECT 1 FROM ${MIGRATION_0040_TABLE} e WHERE e.action = 'revertir' AND e.reverts_event_id = i.${MIGRATION_0040_COLUMN})`);
    values.marca_con_pago_activo = await one(db,
      `SELECT COUNT(*) AS c FROM policy_installments i WHERE i.${MIGRATION_0040_COLUMN} IS NOT NULL AND EXISTS (
         SELECT 1 FROM payments p WHERE p.installment_id = i.id AND p.status <> 'anulado')`);
    values.marca_con_rendicion = await one(db,
      `SELECT COUNT(*) AS c FROM policy_installments i WHERE i.${MIGRATION_0040_COLUMN} IS NOT NULL AND (i.rendered = 1 OR EXISTS (
         SELECT 1 FROM remittance_items r WHERE r.source = 'installment' AND r.source_id = i.id))`);
    values.evento_revertir_sin_original = await one(db,
      `SELECT COUNT(*) AS c FROM ${MIGRATION_0040_TABLE} e WHERE e.action = 'revertir' AND NOT EXISTS (
         SELECT 1 FROM ${MIGRATION_0040_TABLE} o WHERE o.id = e.reverts_event_id AND o.action = 'marcar' AND o.installment_id = e.installment_id)`);
    values.eventos_usuario_inexistente = await one(db,
      `SELECT COUNT(*) AS c FROM ${MIGRATION_0040_TABLE} e WHERE NOT EXISTS (SELECT 1 FROM users u WHERE u.id = e.created_by)`);
  }
  return { objects0040, definition0040Ok, schemaFingerprint, installmentsFingerprint, values };
}

/** Claves de la foto que dependen de la 0040 (todas las demás nunca deben cambiar). */
export const VARIANT_KEYS_0040: ReadonlySet<string> = new Set([
  "objetos_0040", "columnas_policy_installments", "objetos_esquema",
  "cuotas_marcadas", "cuotas_marcadas_importe_cents", "eventos", "eventos_marcar", "eventos_revertir",
  "marca_estado_no_pagada", "marca_evento_invalido", "marca_ya_revertida", "marca_con_pago_activo",
  "marca_con_rendicion", "evento_revertir_sin_original", "eventos_usuario_inexistente",
]);

/** Claves que la 0040 nunca cambia. */
export function invariantKeys0040(values: Record<string, number>): string[] {
  return Object.keys(values).filter((k) => !VARIANT_KEYS_0040.has(k)).sort();
}

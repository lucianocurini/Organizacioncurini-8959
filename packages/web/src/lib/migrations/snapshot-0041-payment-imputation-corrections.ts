// Lecturas de SOLO LECTURA comunes al ejecutor (run-0041-…) y al auditor
// (audit-0041-…) de la migración 0041. Solo SELECT sobre sqlite_master y
// tablas de datos; devuelve conteos, importes agregados y huellas sha256
// (nunca datos de pagos, pólizas ni clientes).
import { createHash } from "crypto";
import { MIGRATION_0041_STATEMENTS, type Sql0041Client } from "./apply-0041-payment-imputation-corrections";

export interface Snapshot0041 {
  /** Huella de sqlite_master SIN los objetos de la 0041. */
  schemaFingerprint: string;
  /** Huella fila por fila de las tablas de datos que la 0041 nunca toca. */
  dataFingerprint: string;
  objects0041: number;
  definition0041Ok: boolean;
  values: Record<string, number>;
}

const NAMES_0041 = new Set(MIGRATION_0041_STATEMENTS.map((s) => s.name));
const norm = (sql: string) => sql.replace(/\s+/g, " ").trim();

/** Tablas de datos cuya huella completa se compara (no incluye sessions). */
export const DATA_TABLES_0041 = [
  "payments", "payment_splits", "payment_batches", "payment_batch_splits", "policy_installments",
  "remittances", "remittance_items", "remittance_allocations", "cash_entries", "cash_period_payments",
  "received_checks", "check_deliveries", "insured_account_movements", "installment_historical_paid_events",
] as const;

async function scalar(db: Sql0041Client, sql: string): Promise<number> {
  const r = await db.execute(sql);
  return Number(r.rows[0]?.v ?? 0);
}

export async function takeSnapshot0041(db: Sql0041Client): Promise<Snapshot0041> {
  const master = await db.execute("SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name");
  const h = createHash("sha256");
  let objects0041 = 0;
  let definitionOk = true;
  const byName = new Map<string, string>();
  for (const row of master.rows as any[]) {
    if (NAMES_0041.has(String(row.name))) { objects0041++; byName.set(String(row.name), norm(String(row.sql ?? ""))); continue; }
    h.update(`${row.type}|${row.name}|${row.tbl_name}|${norm(String(row.sql ?? ""))}\n`);
  }
  for (const s of MIGRATION_0041_STATEMENTS) {
    const got = byName.get(s.name);
    if (got !== undefined && got !== norm(s.ddl)) definitionOk = false;
  }
  if (objects0041 !== MIGRATION_0041_STATEMENTS.length) definitionOk = false;

  const existing = new Set((master.rows as any[]).filter((r) => r.type === "table").map((r) => String(r.name)));
  const d = createHash("sha256");
  for (const t of DATA_TABLES_0041) {
    if (!existing.has(t)) { d.update(`${t}:ausente\n`); continue; }
    const rows = await db.execute(`SELECT * FROM ${t} ORDER BY id`);
    d.update(`${t}:${JSON.stringify(rows.rows)}\n`);
  }

  const values: Record<string, number> = {
    objetos_esquema: (master.rows as any[]).filter((r) => !NAMES_0041.has(String(r.name))).length,
    pagos: await scalar(db, "SELECT COUNT(*) AS v FROM payments"),
    pagos_importe_cents: await scalar(db, "SELECT COALESCE(SUM(CAST(ROUND(amount * 100) AS INTEGER)), 0) AS v FROM payments"),
    cuotas: await scalar(db, "SELECT COUNT(*) AS v FROM policy_installments"),
    lotes: await scalar(db, "SELECT COUNT(*) AS v FROM payment_batches"),
    rendiciones: await scalar(db, "SELECT COUNT(*) AS v FROM remittances"),
    rendiciones_items: await scalar(db, "SELECT COUNT(*) AS v FROM remittance_items"),
    rendiciones_asignaciones: await scalar(db, "SELECT COUNT(*) AS v FROM remittance_allocations"),
    caja_entradas: await scalar(db, "SELECT COUNT(*) AS v FROM cash_entries"),
    caja_entradas_importe_cents: await scalar(db, "SELECT COALESCE(SUM(CAST(ROUND(amount * 100) AS INTEGER)), 0) AS v FROM cash_entries"),
  };
  if (objects0041 === MIGRATION_0041_STATEMENTS.length) {
    values.correcciones = await scalar(db, "SELECT COUNT(*) AS v FROM payment_imputation_corrections");
  }
  return {
    schemaFingerprint: h.digest("hex"), dataFingerprint: d.digest("hex"),
    objects0041, definition0041Ok: definitionOk, values,
  };
}

/** Claves que la 0041 nunca cambia (todas salvo el conteo de correcciones, que no existe antes). */
export function invariantKeys0041(values: Record<string, number>): string[] {
  return Object.keys(values).filter((k) => k !== "correcciones");
}

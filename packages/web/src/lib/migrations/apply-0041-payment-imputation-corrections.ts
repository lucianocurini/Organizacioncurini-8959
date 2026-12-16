// Lógica reutilizable de la migración 0041 (registro de correcciones de
// imputación de pagos — ver src/api/migrations/0041_payment_imputation_corrections.sql).
// Mismo criterio que el resto de los aplicadores: función pura sin
// BEGIN/COMMIT propio + wrapper local que sí los agrega.
//
// Puramente aditiva: 1 tabla de solo alta, 1 índice y 3 triggers (no editar,
// no borrar, y el evento solo se inserta si el pago ya apunta a la cuota
// destino). SIN backfill: ninguna fila existente cambia. Idempotente: si todo
// existe no hace nada; si existe solo una parte (aplicada a medias) aborta sin
// escribir.

export interface Sql0041Client {
  execute(sql: string, params?: any[]): Promise<{ rows: any[] }>;
}

export interface Migration0041Summary {
  applied: string[];
  alreadyApplied: boolean;
  corrections: number;
}

export type Migration0041ObjectKind = "table" | "index" | "trigger";

export const MIGRATION_0041_TABLE = "payment_imputation_corrections";

/** Mismas sentencias, en el mismo orden, que el .sql (lo verifica migration-0041-….test.ts). */
export const MIGRATION_0041_STATEMENTS: ReadonlyArray<{ kind: Migration0041ObjectKind; name: string; ddl: string }> = [
  {
    kind: "table", name: MIGRATION_0041_TABLE,
    ddl: `CREATE TABLE payment_imputation_corrections (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  payment_id INTEGER NOT NULL REFERENCES payments(id),
  payment_batch_id INTEGER REFERENCES payment_batches(id),
  policy_id INTEGER NOT NULL REFERENCES policies(id),
  from_installment_id INTEGER NOT NULL REFERENCES policy_installments(id),
  to_installment_id INTEGER NOT NULL REFERENCES policy_installments(id),
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  from_status_before TEXT NOT NULL,
  from_status_after TEXT NOT NULL,
  to_status_before TEXT NOT NULL,
  to_status_after TEXT NOT NULL,
  reason TEXT NOT NULL CHECK (length(trim(reason)) > 0),
  authorized_by INTEGER NOT NULL REFERENCES users(id),
  created_at INTEGER NOT NULL,
  CHECK (from_installment_id <> to_installment_id)
)`,
  },
  {
    kind: "index", name: "payment_imputation_corrections_payment_idx",
    ddl: "CREATE INDEX payment_imputation_corrections_payment_idx ON payment_imputation_corrections (payment_id)",
  },
  {
    kind: "trigger", name: "payment_imputation_corrections_no_update",
    ddl: `CREATE TRIGGER payment_imputation_corrections_no_update
BEFORE UPDATE ON payment_imputation_corrections
BEGIN
  SELECT RAISE(ABORT, 'payment_imputation_corrections es de solo alta: no se edita.');
END`,
  },
  {
    kind: "trigger", name: "payment_imputation_corrections_no_delete",
    ddl: `CREATE TRIGGER payment_imputation_corrections_no_delete
BEFORE DELETE ON payment_imputation_corrections
BEGIN
  SELECT RAISE(ABORT, 'payment_imputation_corrections es de solo alta: no se borra.');
END`,
  },
  {
    kind: "trigger", name: "payment_imputation_corrections_matches_payment",
    ddl: `CREATE TRIGGER payment_imputation_corrections_matches_payment
BEFORE INSERT ON payment_imputation_corrections
WHEN NOT EXISTS (SELECT 1 FROM payments WHERE id = NEW.payment_id AND installment_id = NEW.to_installment_id)
BEGIN
  SELECT RAISE(ABORT, 'payment_imputation_corrections: el pago debe estar ya vinculado a la cuota destino.');
END`,
  },
];

export class Migration0041Error extends Error {}

async function exists(db: Sql0041Client, kind: Migration0041ObjectKind, name: string): Promise<boolean> {
  const r = await db.execute("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = ? AND name = ?", [kind, name]);
  return Number(r.rows[0].c) > 0;
}

/** Trabajo puro de la migración 0041, SIN BEGIN/COMMIT/ROLLBACK (quien llama decide la atomicidad). */
export async function applyMigration0041PaymentImputationCorrectionsWork(db: Sql0041Client): Promise<Migration0041Summary> {
  for (const t of ["payments", "payment_batches", "policies", "policy_installments", "users"]) {
    const r = await db.execute("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name = ?", [t]);
    if (Number(r.rows[0].c) === 0) throw new Migration0041Error(`No existe la tabla ${t}.`);
  }
  const payCols = await db.execute("PRAGMA table_info(payments)");
  if (!payCols.rows.some((c: any) => String(c.name) === "installment_id")) throw new Migration0041Error("Falta la columna payments.installment_id.");

  const present: string[] = [];
  for (const s of MIGRATION_0041_STATEMENTS) if (await exists(db, s.kind, s.name)) present.push(s.name);
  if (present.length === MIGRATION_0041_STATEMENTS.length) {
    const r = await db.execute(`SELECT COUNT(*) AS c FROM ${MIGRATION_0041_TABLE}`);
    return { applied: [], alreadyApplied: true, corrections: Number(r.rows[0].c) };
  }
  if (present.length > 0) {
    throw new Migration0041Error(`Migración 0041 aplicada a medias (ya existen: ${present.join(", ")}). Revisar antes de continuar.`);
  }
  for (const s of MIGRATION_0041_STATEMENTS) await db.execute(s.ddl);
  const r = await db.execute(`SELECT COUNT(*) AS c FROM ${MIGRATION_0041_TABLE}`);
  if (Number(r.rows[0].c) !== 0) throw new Migration0041Error("Resultado inesperado: el registro de correcciones no quedó vacío.");
  return { applied: MIGRATION_0041_STATEMENTS.map((s) => s.name), alreadyApplied: false, corrections: 0 };
}

/** Uso local/tests (bun:sqlite): agrega BEGIN/COMMIT/ROLLBACK alrededor del trabajo puro. */
export async function applyMigration0041PaymentImputationCorrections(db: Sql0041Client): Promise<Migration0041Summary> {
  await db.execute("BEGIN");
  try {
    const summary = await applyMigration0041PaymentImputationCorrectionsWork(db);
    await db.execute("COMMIT");
    return summary;
  } catch (e) {
    await db.execute("ROLLBACK");
    throw e;
  }
}

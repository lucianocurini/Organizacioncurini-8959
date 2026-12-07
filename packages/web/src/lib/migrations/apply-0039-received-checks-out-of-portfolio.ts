// Lógica reutilizable de la migración 0039 (cheques históricos "Fuera de
// cartera" — ver src/api/migrations/0039_received_checks_out_of_portfolio.sql).
// Mismo criterio que el resto de los aplicadores: función pura sin
// BEGIN/COMMIT propio + wrapper local que sí los agrega.
//
// Puramente aditiva: 2 columnas nullable en received_checks, SIN backfill.
// Ninguna fila cambia. Idempotente: si las dos columnas ya existen no hace
// nada; si existe solo una (aplicada a medias) aborta sin escribir.

export interface Sql0039Client {
  execute(sql: string, params?: any[]): Promise<{ rows: any[] }>;
}

export interface Migration0039Summary {
  columnsAdded: string[];
  alreadyApplied: boolean;
  checksBefore: number;
  checksAfter: number;
  markedOutOfPortfolio: number;
}

export const MIGRATION_0039_COLUMNS: ReadonlyArray<{ name: string; ddl: string }> = [
  { name: "out_of_portfolio_at", ddl: "ALTER TABLE received_checks ADD COLUMN out_of_portfolio_at INTEGER" },
  { name: "out_of_portfolio_by", ddl: "ALTER TABLE received_checks ADD COLUMN out_of_portfolio_by INTEGER REFERENCES users(id)" },
];

export class Migration0039Error extends Error {}

async function columnNames(db: Sql0039Client): Promise<Set<string>> {
  const r = await db.execute("PRAGMA table_info(received_checks)");
  return new Set(r.rows.map((row: any) => String(row.name)));
}

async function count(db: Sql0039Client, sql: string): Promise<number> {
  const r = await db.execute(sql);
  return Number(r.rows[0].c);
}

/** Trabajo puro de la migración 0039, SIN BEGIN/COMMIT/ROLLBACK (quien llama decide la atomicidad). */
export async function applyMigration0039ReceivedChecksOutOfPortfolioWork(db: Sql0039Client): Promise<Migration0039Summary> {
  const before = await columnNames(db);
  if (before.size === 0) throw new Migration0039Error("No existe la tabla received_checks.");
  if (!before.has("custody_verification")) throw new Migration0039Error("Falta la migración 0038 (custody_verification).");
  const present = MIGRATION_0039_COLUMNS.filter((c) => before.has(c.name)).map((c) => c.name);
  const checksBefore = await count(db, "SELECT COUNT(*) AS c FROM received_checks");

  if (present.length === MIGRATION_0039_COLUMNS.length) {
    const marked = await count(db, "SELECT COUNT(*) AS c FROM received_checks WHERE out_of_portfolio_at IS NOT NULL");
    return { columnsAdded: [], alreadyApplied: true, checksBefore, checksAfter: checksBefore, markedOutOfPortfolio: marked };
  }
  if (present.length > 0) {
    throw new Migration0039Error(`Migración 0039 aplicada a medias (columnas: ${present.join(", ")}). Revisar antes de continuar.`);
  }

  for (const c of MIGRATION_0039_COLUMNS) await db.execute(c.ddl);

  const checksAfter = await count(db, "SELECT COUNT(*) AS c FROM received_checks");
  const marked = await count(db, "SELECT COUNT(*) AS c FROM received_checks WHERE out_of_portfolio_at IS NOT NULL OR out_of_portfolio_by IS NOT NULL");
  if (checksAfter !== checksBefore || marked !== 0) {
    throw new Migration0039Error(`Resultado inesperado: cheques ${checksBefore}->${checksAfter}, marcados fuera de cartera=${marked}.`);
  }
  return {
    columnsAdded: MIGRATION_0039_COLUMNS.map((c) => c.name), alreadyApplied: false,
    checksBefore, checksAfter, markedOutOfPortfolio: 0,
  };
}

/** Uso local/tests (bun:sqlite): agrega BEGIN/COMMIT/ROLLBACK alrededor del trabajo puro. */
export async function applyMigration0039ReceivedChecksOutOfPortfolio(db: Sql0039Client): Promise<Migration0039Summary> {
  await db.execute("BEGIN");
  try {
    const summary = await applyMigration0039ReceivedChecksOutOfPortfolioWork(db);
    await db.execute("COMMIT");
    return summary;
  } catch (e) {
    await db.execute("ROLLBACK");
    throw e;
  }
}

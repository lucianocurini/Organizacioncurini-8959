// Lógica reutilizable de la migración 0038 (verificación de custodia de
// cheques — ver src/api/migrations/0038_received_checks_custody.sql). Mismo
// criterio que el resto de los aplicadores desde 0017: función pura sin
// BEGIN/COMMIT propio + wrapper local que sí los agrega.
//
// Puramente aditiva: tabla nueva check_deliveries (vacía, con su índice
// único parcial contra el doble uso), 3 columnas nullable en received_checks y un backfill
// que SOLO marca 'pendiente' los cheques con status='en_cartera'. Ningún
// status cambia. Idempotente: el backfill corre únicamente en la misma
// ejecución que agrega custody_verification; si la columna ya existía no se
// toca ninguna fila (así nunca se marca como pendiente un cheque nuevo).

export interface Sql0038Client {
  execute(sql: string, params?: any[]): Promise<{ rows: any[] }>;
}

export interface Migration0038Summary {
  columnsAdded: string[];
  checkDeliveriesTableCreated: boolean;
  alreadyApplied: boolean;
  checksBefore: number;
  checksAfter: number;
  enCarteraBefore: number;
  markedPending: number;
}

export const MIGRATION_0038_COLUMNS: ReadonlyArray<{ name: string; ddl: string }> = [
  {
    name: "custody_verification",
    ddl: "ALTER TABLE received_checks ADD COLUMN custody_verification TEXT CHECK (custody_verification IS NULL OR custody_verification IN ('pendiente', 'verificado'))",
  },
  { name: "custody_verified_at", ddl: "ALTER TABLE received_checks ADD COLUMN custody_verified_at INTEGER" },
  { name: "custody_verified_by", ddl: "ALTER TABLE received_checks ADD COLUMN custody_verified_by INTEGER REFERENCES users(id)" },
];

export const MIGRATION_0038_CHECK_DELIVERIES_DDL = `CREATE TABLE check_deliveries (
  id                      INTEGER PRIMARY KEY AUTOINCREMENT,
  received_check_id       INTEGER NOT NULL REFERENCES received_checks(id),
  remittance_id           INTEGER REFERENCES remittances(id),
  remittance_number       INTEGER NOT NULL,
  company_id              INTEGER NOT NULL REFERENCES companies(id),
  company_name            TEXT NOT NULL,
  delivered_on            TEXT NOT NULL,
  amount_cents            INTEGER NOT NULL CHECK (amount_cents > 0),
  status                  TEXT NOT NULL DEFAULT 'entregado'
                            CHECK (status IN ('entregado', 'devolucion_pendiente', 'devuelto')),
  remittance_cancelled_at INTEGER,
  returned_at             INTEGER,
  returned_by             INTEGER REFERENCES users(id),
  created_by              INTEGER REFERENCES users(id),
  created_at              INTEGER NOT NULL
)`;

export const MIGRATION_0038_INDEXES: ReadonlyArray<{ name: string; ddl: string }> = [
  {
    name: "ux_check_deliveries_active_check",
    ddl: "CREATE UNIQUE INDEX ux_check_deliveries_active_check ON check_deliveries(received_check_id) WHERE status IN ('entregado', 'devolucion_pendiente')",
  },
  { name: "idx_check_deliveries_remittance_id", ddl: "CREATE INDEX idx_check_deliveries_remittance_id ON check_deliveries(remittance_id)" },
];

export const MIGRATION_0038_BACKFILL_SQL =
  "UPDATE received_checks SET custody_verification = 'pendiente' WHERE status = 'en_cartera'";

export class Migration0038Error extends Error {}

async function columnNames(db: Sql0038Client): Promise<Set<string>> {
  const r = await db.execute("PRAGMA table_info(received_checks)");
  return new Set(r.rows.map((row: any) => String(row.name)));
}

async function count(db: Sql0038Client, sql: string): Promise<number> {
  const r = await db.execute(sql);
  return Number(r.rows[0].c);
}

/**
 * Trabajo puro de la migración 0038, SIN BEGIN/COMMIT/ROLLBACK (quien llama
 * decide la atomicidad). Aborta sin escribir si encuentra la migración
 * aplicada a medias (alguna columna sí y otra no): nunca la "completa" a
 * ciegas.
 */
export async function applyMigration0038ReceivedChecksCustodyWork(db: Sql0038Client): Promise<Migration0038Summary> {
  const before = await columnNames(db);
  if (before.size === 0) throw new Migration0038Error("No existe la tabla received_checks.");
  const present = MIGRATION_0038_COLUMNS.filter((c) => before.has(c.name)).map((c) => c.name);
  const existingObjects = new Set(
    (await db.execute(
      "SELECT name FROM sqlite_master WHERE name IN ('check_deliveries', 'ux_check_deliveries_active_check', 'idx_check_deliveries_remittance_id')"
    )).rows.map((r: any) => String(r.name)),
  );
  const checksBefore = await count(db, "SELECT COUNT(*) AS c FROM received_checks");
  const enCarteraBefore = await count(db, "SELECT COUNT(*) AS c FROM received_checks WHERE status = 'en_cartera'");

  if (present.length === MIGRATION_0038_COLUMNS.length && existingObjects.size === 3) {
    return {
      columnsAdded: [], checkDeliveriesTableCreated: false, alreadyApplied: true,
      checksBefore, checksAfter: checksBefore, enCarteraBefore, markedPending: 0,
    };
  }
  if (present.length > 0 || existingObjects.size > 0) {
    throw new Migration0038Error(
      `Migración 0038 aplicada a medias (columnas: ${present.join(", ") || "ninguna"}; objetos: ${[...existingObjects].join(", ") || "ninguno"}). ` +
      `Revisar antes de continuar.`
    );
  }

  await db.execute(MIGRATION_0038_CHECK_DELIVERIES_DDL);
  for (const ix of MIGRATION_0038_INDEXES) await db.execute(ix.ddl);
  for (const c of MIGRATION_0038_COLUMNS) await db.execute(c.ddl);
  await db.execute(MIGRATION_0038_BACKFILL_SQL);

  const markedPending = await count(db, "SELECT COUNT(*) AS c FROM received_checks WHERE custody_verification = 'pendiente'");
  const checksAfter = await count(db, "SELECT COUNT(*) AS c FROM received_checks");
  const otherStatusMarked = await count(db, "SELECT COUNT(*) AS c FROM received_checks WHERE custody_verification IS NOT NULL AND status <> 'en_cartera'");
  if (markedPending !== enCarteraBefore || checksAfter !== checksBefore || otherStatusMarked !== 0) {
    throw new Migration0038Error(
      `Backfill inesperado: pendientes=${markedPending}, en_cartera antes=${enCarteraBefore}, ` +
      `cheques ${checksBefore}->${checksAfter}, marcados fuera de cartera=${otherStatusMarked}.`
    );
  }
  return {
    columnsAdded: MIGRATION_0038_COLUMNS.map((c) => c.name), checkDeliveriesTableCreated: true, alreadyApplied: false,
    checksBefore, checksAfter, enCarteraBefore, markedPending,
  };
}

/** Uso local/tests (bun:sqlite): agrega BEGIN/COMMIT/ROLLBACK alrededor del trabajo puro. */
export async function applyMigration0038ReceivedChecksCustody(db: Sql0038Client): Promise<Migration0038Summary> {
  await db.execute("BEGIN");
  try {
    const summary = await applyMigration0038ReceivedChecksCustodyWork(db);
    await db.execute("COMMIT");
    return summary;
  } catch (e) {
    await db.execute("ROLLBACK");
    throw e;
  }
}

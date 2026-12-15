// Lógica reutilizable de la migración 0040 (cuotas "Pagada (histórico)" —
// ver src/api/migrations/0040_installment_historical_paid.sql). Mismo
// criterio que el resto de los aplicadores: función pura sin BEGIN/COMMIT
// propio + wrapper local que sí los agrega.
//
// Puramente aditiva: 1 tabla de auditoría (solo alta), 2 índices, 1 columna
// nullable en policy_installments y 9 triggers (auditoría de solo alta, cobros
// y rendiciones bloqueados con marca, y la marca misma: estado 'pagada'
// obligatorio, solo se limpia con un evento 'revertir', solo apunta a un
// 'marcar' de la misma cuota, ninguna cuota nace marcada). SIN backfill: ninguna fila
// existente cambia (las cuotas marcadas "pagada" a mano antes de esta
// migración quedan sin marca). Idempotente: si todo existe no hace nada; si
// existe solo una parte (aplicada a medias) aborta sin escribir.

export interface Sql0040Client {
  execute(sql: string, params?: any[]): Promise<{ rows: any[] }>;
}

export interface Migration0040Summary {
  applied: string[];
  alreadyApplied: boolean;
  installmentsBefore: number;
  installmentsAfter: number;
  /** Huella de (id, status, amount, due_date, notes, rendered) de todas las cuotas: igual antes y después. */
  installmentsFingerprintUnchanged: boolean;
  markedInstallments: number;
  events: number;
}

export type Migration0040ObjectKind = "table" | "index" | "column" | "trigger";

export const MIGRATION_0040_TABLE = "installment_historical_paid_events";
export const MIGRATION_0040_COLUMN = "historical_paid_event_id";

/** Mismas sentencias, en el mismo orden, que el .sql (lo verifica migration-0040-….test.ts). */
export const MIGRATION_0040_STATEMENTS: ReadonlyArray<{ kind: Migration0040ObjectKind; name: string; ddl: string }> = [
  {
    kind: "table", name: MIGRATION_0040_TABLE,
    ddl: `CREATE TABLE installment_historical_paid_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  operation_id TEXT NOT NULL,
  installment_id INTEGER NOT NULL REFERENCES policy_installments(id),
  policy_id INTEGER NOT NULL REFERENCES policies(id),
  action TEXT NOT NULL CHECK (action IN ('marcar', 'revertir')),
  previous_status TEXT NOT NULL,
  new_status TEXT NOT NULL,
  reason TEXT NOT NULL CHECK (length(trim(reason)) > 0),
  reverts_event_id INTEGER REFERENCES installment_historical_paid_events(id),
  created_by INTEGER NOT NULL REFERENCES users(id),
  created_at INTEGER NOT NULL,
  CHECK ((action = 'revertir') = (reverts_event_id IS NOT NULL))
)`,
  },
  {
    kind: "index", name: "installment_historical_paid_events_installment_idx",
    ddl: "CREATE INDEX installment_historical_paid_events_installment_idx ON installment_historical_paid_events (installment_id)",
  },
  {
    kind: "index", name: "installment_historical_paid_events_operation_idx",
    ddl: "CREATE INDEX installment_historical_paid_events_operation_idx ON installment_historical_paid_events (operation_id)",
  },
  {
    kind: "column", name: MIGRATION_0040_COLUMN,
    ddl: "ALTER TABLE policy_installments ADD COLUMN historical_paid_event_id INTEGER REFERENCES installment_historical_paid_events(id)",
  },
  {
    kind: "trigger", name: "installment_historical_paid_events_no_update",
    ddl: `CREATE TRIGGER installment_historical_paid_events_no_update
BEFORE UPDATE ON installment_historical_paid_events
BEGIN
  SELECT RAISE(ABORT, 'installment_historical_paid_events es de solo alta: no se edita.');
END`,
  },
  {
    kind: "trigger", name: "installment_historical_paid_events_no_delete",
    ddl: `CREATE TRIGGER installment_historical_paid_events_no_delete
BEFORE DELETE ON installment_historical_paid_events
BEGIN
  SELECT RAISE(ABORT, 'installment_historical_paid_events es de solo alta: no se borra.');
END`,
  },
  {
    kind: "trigger", name: "payments_block_historical_paid_insert",
    ddl: `CREATE TRIGGER payments_block_historical_paid_insert
BEFORE INSERT ON payments
WHEN NEW.installment_id IS NOT NULL AND NEW.status <> 'anulado'
  AND EXISTS (SELECT 1 FROM policy_installments WHERE id = NEW.installment_id AND historical_paid_event_id IS NOT NULL)
BEGIN
  SELECT RAISE(ABORT, 'CUOTA_PAGADA_HISTORICA: la cuota está marcada como pagada (histórico) y no admite cobros.');
END`,
  },
  {
    kind: "trigger", name: "payments_block_historical_paid_update",
    ddl: `CREATE TRIGGER payments_block_historical_paid_update
BEFORE UPDATE OF installment_id, status ON payments
WHEN NEW.installment_id IS NOT NULL AND NEW.status <> 'anulado'
  AND EXISTS (SELECT 1 FROM policy_installments WHERE id = NEW.installment_id AND historical_paid_event_id IS NOT NULL)
BEGIN
  SELECT RAISE(ABORT, 'CUOTA_PAGADA_HISTORICA: la cuota está marcada como pagada (histórico) y no admite cobros.');
END`,
  },
  {
    kind: "trigger", name: "remittance_items_block_historical_paid_insert",
    ddl: `CREATE TRIGGER remittance_items_block_historical_paid_insert
BEFORE INSERT ON remittance_items
WHEN NEW.source = 'installment' AND NEW.source_id IS NOT NULL
  AND EXISTS (SELECT 1 FROM policy_installments WHERE id = NEW.source_id AND historical_paid_event_id IS NOT NULL)
BEGIN
  SELECT RAISE(ABORT, 'CUOTA_PAGADA_HISTORICA: la cuota está marcada como pagada (histórico) y no se puede rendir.');
END`,
  },
  {
    kind: "trigger", name: "policy_installments_historical_paid_status",
    ddl: `CREATE TRIGGER policy_installments_historical_paid_status
BEFORE UPDATE OF status, historical_paid_event_id ON policy_installments
WHEN NEW.historical_paid_event_id IS NOT NULL AND NEW.status <> 'pagada'
BEGIN
  SELECT RAISE(ABORT, 'CUOTA_PAGADA_HISTORICA: con la marca histórica vigente el estado debe seguir siendo pagada; usá «Revertir marca histórica».');
END`,
  },
  {
    kind: "trigger", name: "policy_installments_historical_paid_clear",
    ddl: `CREATE TRIGGER policy_installments_historical_paid_clear
BEFORE UPDATE OF historical_paid_event_id ON policy_installments
WHEN OLD.historical_paid_event_id IS NOT NULL
  AND (NEW.historical_paid_event_id IS NULL OR NEW.historical_paid_event_id <> OLD.historical_paid_event_id)
  AND NOT EXISTS (SELECT 1 FROM installment_historical_paid_events
                  WHERE action = 'revertir' AND installment_id = OLD.id AND reverts_event_id = OLD.historical_paid_event_id)
BEGIN
  SELECT RAISE(ABORT, 'CUOTA_PAGADA_HISTORICA: la marca histórica solo se quita con la reversión oficial (evento revertir con motivo).');
END`,
  },
  {
    kind: "trigger", name: "policy_installments_historical_paid_set",
    ddl: `CREATE TRIGGER policy_installments_historical_paid_set
BEFORE UPDATE OF historical_paid_event_id ON policy_installments
WHEN NEW.historical_paid_event_id IS NOT NULL
  AND (OLD.historical_paid_event_id IS NULL OR NEW.historical_paid_event_id <> OLD.historical_paid_event_id)
  AND NOT EXISTS (SELECT 1 FROM installment_historical_paid_events
                  WHERE id = NEW.historical_paid_event_id AND action = 'marcar' AND installment_id = NEW.id)
BEGIN
  SELECT RAISE(ABORT, 'CUOTA_PAGADA_HISTORICA: la marca histórica debe apuntar a un evento marcar de esta misma cuota.');
END`,
  },
  {
    kind: "trigger", name: "policy_installments_historical_paid_insert",
    ddl: `CREATE TRIGGER policy_installments_historical_paid_insert
BEFORE INSERT ON policy_installments
WHEN NEW.historical_paid_event_id IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'CUOTA_PAGADA_HISTORICA: una cuota nueva no puede nacer con marca histórica.');
END`,
  },
];

export class Migration0040Error extends Error {}

async function exists(db: Sql0040Client, kind: Migration0040ObjectKind, name: string): Promise<boolean> {
  if (kind === "column") {
    const r = await db.execute("PRAGMA table_info(policy_installments)");
    return r.rows.some((row: any) => String(row.name) === name);
  }
  const r = await db.execute("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = ? AND name = ?", [kind, name]);
  return Number(r.rows[0].c) > 0;
}

async function count(db: Sql0040Client, sql: string): Promise<number> {
  const r = await db.execute(sql);
  return Number(r.rows[0].c);
}

const FINGERPRINT_SQL =
  "SELECT COUNT(*) AS c, COALESCE(SUM(id * 7 + length(status) * 13 + CAST(ROUND(amount * 100) AS INTEGER) + length(due_date) + COALESCE(length(notes), 0) + rendered), 0) AS f, " +
  "COALESCE(group_concat(id || ':' || status || ':' || CAST(ROUND(amount * 100) AS INTEGER) || ':' || due_date || ':' || COALESCE(notes, '') || ':' || rendered, '|'), '') AS g " +
  "FROM (SELECT * FROM policy_installments ORDER BY id)";

async function fingerprint(db: Sql0040Client): Promise<string> {
  const r = await db.execute(FINGERPRINT_SQL);
  const row = r.rows[0];
  return `${row.c}|${row.f}|${row.g}`;
}

/** Trabajo puro de la migración 0040, SIN BEGIN/COMMIT/ROLLBACK (quien llama decide la atomicidad). */
export async function applyMigration0040InstallmentHistoricalPaidWork(db: Sql0040Client): Promise<Migration0040Summary> {
  const piCols = await db.execute("PRAGMA table_info(policy_installments)");
  if (piCols.rows.length === 0) throw new Migration0040Error("No existe la tabla policy_installments.");
  if (!piCols.rows.some((c: any) => String(c.name) === "rendered")) throw new Migration0040Error("Falta la columna policy_installments.rendered.");
  if (!piCols.rows.some((c: any) => String(c.name) === "duplicate_of_installment_id")) throw new Migration0040Error("Falta la migración 0035 (duplicate_of_installment_id).");
  const payCols = await db.execute("PRAGMA table_info(payments)");
  if (!payCols.rows.some((c: any) => String(c.name) === "installment_id")) throw new Migration0040Error("Falta la columna payments.installment_id.");
  const riCols = await db.execute("PRAGMA table_info(remittance_items)");
  if (!riCols.rows.some((c: any) => String(c.name) === "source_id")) throw new Migration0040Error("Falta la tabla remittance_items.");

  const present: string[] = [];
  for (const s of MIGRATION_0040_STATEMENTS) if (await exists(db, s.kind, s.name)) present.push(s.name);
  const installmentsBefore = await count(db, "SELECT COUNT(*) AS c FROM policy_installments");

  if (present.length === MIGRATION_0040_STATEMENTS.length) {
    return {
      applied: [], alreadyApplied: true, installmentsBefore, installmentsAfter: installmentsBefore,
      installmentsFingerprintUnchanged: true,
      markedInstallments: await count(db, `SELECT COUNT(*) AS c FROM policy_installments WHERE ${MIGRATION_0040_COLUMN} IS NOT NULL`),
      events: await count(db, `SELECT COUNT(*) AS c FROM ${MIGRATION_0040_TABLE}`),
    };
  }
  if (present.length > 0) {
    throw new Migration0040Error(`Migración 0040 aplicada a medias (ya existen: ${present.join(", ")}). Revisar antes de continuar.`);
  }

  const before = await fingerprint(db);
  for (const s of MIGRATION_0040_STATEMENTS) await db.execute(s.ddl);
  const after = await fingerprint(db);

  const installmentsAfter = await count(db, "SELECT COUNT(*) AS c FROM policy_installments");
  const marked = await count(db, `SELECT COUNT(*) AS c FROM policy_installments WHERE ${MIGRATION_0040_COLUMN} IS NOT NULL`);
  const events = await count(db, `SELECT COUNT(*) AS c FROM ${MIGRATION_0040_TABLE}`);
  if (installmentsAfter !== installmentsBefore || before !== after || marked !== 0 || events !== 0) {
    throw new Migration0040Error(
      `Resultado inesperado: cuotas ${installmentsBefore}->${installmentsAfter}, huella igual=${before === after}, marcadas=${marked}, eventos=${events}.`,
    );
  }
  return {
    applied: MIGRATION_0040_STATEMENTS.map((s) => s.name), alreadyApplied: false,
    installmentsBefore, installmentsAfter, installmentsFingerprintUnchanged: true, markedInstallments: 0, events: 0,
  };
}

/** Uso local/tests (bun:sqlite): agrega BEGIN/COMMIT/ROLLBACK alrededor del trabajo puro. */
export async function applyMigration0040InstallmentHistoricalPaid(db: Sql0040Client): Promise<Migration0040Summary> {
  await db.execute("BEGIN");
  try {
    const summary = await applyMigration0040InstallmentHistoricalPaidWork(db);
    await db.execute("COMMIT");
    return summary;
  } catch (e) {
    await db.execute("ROLLBACK");
    throw e;
  }
}

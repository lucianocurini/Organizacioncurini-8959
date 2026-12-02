/**
 * Migración 0038 (custodia de cheques) contra una SQLite descartable en el
 * directorio temporal. Datos 100% sintéticos; nunca dev.db ni Turso.
 */
import { describe, test, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, readFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  applyMigration0038ReceivedChecksCustody, Migration0038Error, MIGRATION_0038_BACKFILL_SQL,
  MIGRATION_0038_CHECK_DELIVERIES_DDL, MIGRATION_0038_INDEXES,
} from "../../lib/migrations/apply-0038-received-checks-custody";

const RECEIVED_CHECKS_0028 = `CREATE TABLE received_checks (
  id INTEGER PRIMARY KEY AUTOINCREMENT, batch_split_id INTEGER, payment_split_id INTEGER,
  check_number TEXT NOT NULL, bank_name TEXT NOT NULL, bank_code TEXT, drawer_name TEXT, drawer_document TEXT,
  issue_date TEXT, due_date TEXT NOT NULL, amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  currency TEXT NOT NULL DEFAULT 'ARS',
  status TEXT NOT NULL DEFAULT 'en_cartera' CHECK (status IN ('en_cartera', 'entregado_compania', 'cobrado', 'rechazado', 'anulado')),
  notes TEXT, received_at INTEGER NOT NULL, delivered_at INTEGER, cleared_at INTEGER, rejected_at INTEGER, cancelled_at INTEGER,
  created_by INTEGER REFERENCES users(id), created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  CHECK ((batch_split_id IS NOT NULL) + (payment_split_id IS NOT NULL) = 1)
)`;

function withDb(fn: (sqlite: Database, client: any) => Promise<void>) {
  return async () => {
    const dir = mkdtempSync(join(tmpdir(), "migration-0038-"));
    const sqlite = new Database(join(dir, "disposable.db"));
    const client = {
      async execute(sql: string, params: unknown[] = []) {
        const stmt = sqlite.prepare(sql);
        try {
          const upper = sql.trim().toUpperCase();
          if (upper.startsWith("SELECT") || upper.startsWith("PRAGMA")) return { rows: stmt.all(...(params as any[])) as any[] };
          stmt.run(...(params as any[]));
          return { rows: [] };
        } finally {
          stmt.finalize();
        }
      },
    };
    try {
      sqlite.run("CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT)");
      sqlite.run("INSERT INTO users (name) VALUES ('QA')");
      sqlite.run(RECEIVED_CHECKS_0028);
      await fn(sqlite, client);
    } finally {
      sqlite.close();
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

function insertCheck(sqlite: Database, status: string, n: number) {
  sqlite.run(
    `INSERT INTO received_checks (batch_split_id, check_number, bank_name, due_date, amount_cents, status, received_at, created_at, updated_at)
     VALUES (1, ?, 'QA Banco', '2028-01-10', ?, ?, 1, 1, 1)`,
    [`QA-${n}`, 1000 * n, status],
  );
}

const rows = (sqlite: Database) =>
  sqlite.query("SELECT id, status, amount_cents, custody_verification AS cv, custody_verified_at AS at, custody_verified_by AS by FROM received_checks ORDER BY id").all() as any[];

describe("Migración 0038 — custodia de cheques", () => {
  test("marca 'pendiente' SOLO los cheques en_cartera; ningún status ni importe cambia", withDb(async (sqlite, client) => {
    const statuses = ["en_cartera", "en_cartera", "entregado_compania", "cobrado", "rechazado", "anulado", "en_cartera"];
    statuses.forEach((s, i) => insertCheck(sqlite, s, i + 1));
    const before = sqlite.query("SELECT id, status, amount_cents FROM received_checks ORDER BY id").all() as any[];

    const summary = await applyMigration0038ReceivedChecksCustody(client);
    expect(summary.alreadyApplied).toBe(false);
    expect(summary.columnsAdded).toEqual(["custody_verification", "custody_verified_at", "custody_verified_by"]);
    expect(summary.enCarteraBefore).toBe(3);
    expect(summary.markedPending).toBe(3);
    expect(summary.checksBefore).toBe(7);
    expect(summary.checksAfter).toBe(7);

    const after = rows(sqlite);
    expect(after.map((r) => ({ id: r.id, status: r.status, amount_cents: r.amount_cents }))).toEqual(before);
    expect(after.map((r) => r.cv)).toEqual(["pendiente", "pendiente", null, null, null, null, "pendiente"]);
    expect(after.every((r) => r.at === null && r.by === null)).toBe(true);
  }));

  test("idempotente: re-ejecutar no toca filas y un cheque nuevo queda sin verificación pendiente", withDb(async (sqlite, client) => {
    insertCheck(sqlite, "en_cartera", 1);
    await applyMigration0038ReceivedChecksCustody(client);
    insertCheck(sqlite, "en_cartera", 2); // recibido después de la migración
    const again = await applyMigration0038ReceivedChecksCustody(client);
    expect(again.alreadyApplied).toBe(true);
    expect(again.markedPending).toBe(0);
    expect(rows(sqlite).map((r) => r.cv)).toEqual(["pendiente", null]);
  }));

  test("base vacía: agrega las columnas sin marcar nada", withDb(async (sqlite, client) => {
    const s = await applyMigration0038ReceivedChecksCustody(client);
    expect(s.markedPending).toBe(0);
    const cols = (sqlite.query("PRAGMA table_info(received_checks)").all() as any[]).map((c) => c.name);
    expect(cols).toContain("custody_verification");
    expect(cols).toContain("custody_verified_at");
    expect(cols).toContain("custody_verified_by");
  }));

  test("CHECK: custody_verification solo admite NULL, 'pendiente' o 'verificado'", withDb(async (sqlite, client) => {
    insertCheck(sqlite, "en_cartera", 1);
    await applyMigration0038ReceivedChecksCustody(client);
    expect(() => sqlite.run("UPDATE received_checks SET custody_verification = 'entregado' WHERE id = 1")).toThrow();
    sqlite.run("UPDATE received_checks SET custody_verification = 'verificado' WHERE id = 1");
    expect(rows(sqlite)[0].cv).toBe("verificado");
  }));

  test("aplicada a medias: aborta sin escribir nada", withDb(async (sqlite, client) => {
    insertCheck(sqlite, "en_cartera", 1);
    sqlite.run("ALTER TABLE received_checks ADD COLUMN custody_verified_at INTEGER");
    await expect(applyMigration0038ReceivedChecksCustody(client)).rejects.toBeInstanceOf(Migration0038Error);
    const cols = (sqlite.query("PRAGMA table_info(received_checks)").all() as any[]).map((c) => c.name);
    expect(cols).not.toContain("custody_verification");
    expect(cols).not.toContain("custody_verified_by");
    expect(sqlite.query("SELECT name FROM sqlite_master WHERE name = 'check_deliveries'").all().length).toBe(0);
  }));

  test("tabla check_deliveries a medias (sin las columnas): también aborta sin escribir", withDb(async (sqlite, client) => {
    sqlite.run("CREATE TABLE check_deliveries (id INTEGER PRIMARY KEY)");
    await expect(applyMigration0038ReceivedChecksCustody(client)).rejects.toBeInstanceOf(Migration0038Error);
    const cols = (sqlite.query("PRAGMA table_info(received_checks)").all() as any[]).map((c) => c.name);
    expect(cols).not.toContain("custody_verification");
  }));

  test("check_deliveries nace vacía y el índice único impide dos entregas activas del mismo cheque", withDb(async (sqlite, client) => {
    insertCheck(sqlite, "entregado_compania", 1);
    insertCheck(sqlite, "en_cartera", 2);
    const s = await applyMigration0038ReceivedChecksCustody(client);
    expect(s.checkDeliveriesTableCreated).toBe(true);
    expect((sqlite.query("SELECT COUNT(*) AS c FROM check_deliveries").get() as any).c).toBe(0); // no se reconstruyen entregas viejas
    const ins = (status: string) => sqlite.run(
      `INSERT INTO check_deliveries (received_check_id, remittance_id, remittance_number, company_id, company_name, delivered_on, amount_cents, status, created_at)
       VALUES (2, NULL, 9, 1, 'QA Compañía', '2028-05-02', 2000, ?, 1)`, [status],
    );
    ins("entregado");
    expect(() => ins("entregado")).toThrow(); // segunda entrega activa
    expect(() => ins("devolucion_pendiente")).toThrow(); // también activa
    sqlite.run("UPDATE check_deliveries SET status = 'devuelto'");
    ins("entregado"); // devuelta la anterior, se puede volver a entregar
    expect(() => ins("prestado")).toThrow(); // CHECK de estados
    expect(() => sqlite.run(
      `INSERT INTO check_deliveries (received_check_id, remittance_number, company_id, company_name, delivered_on, amount_cents, created_at)
       VALUES (2, 9, 1, 'QA', '2028-05-02', 0, 1)`,
    )).toThrow(); // importe > 0
  }));

  test("el .sql de la migración coincide con el aplicador (mismo backfill, columnas, tabla e índices)", () => {
    const sql = readFileSync(join(import.meta.dir, "..", "migrations", "0038_received_checks_custody.sql"), "utf8");
    expect(sql).toContain(MIGRATION_0038_BACKFILL_SQL);
    for (const col of ["custody_verification TEXT", "custody_verified_at INTEGER", "custody_verified_by INTEGER REFERENCES users(id)"]) {
      expect(sql).toContain(col);
    }
    const squash = (t: string) => t.replace(/\s+/g, " ").trim();
    expect(squash(sql)).toContain(squash(MIGRATION_0038_CHECK_DELIVERIES_DDL));
    for (const ix of MIGRATION_0038_INDEXES) expect(squash(sql)).toContain(squash(ix.ddl));
  });
});

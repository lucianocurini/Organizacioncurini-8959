/**
 * Migración 0040 (cuotas "Pagada (histórico)") — aplicador sobre SQLite en
 * memoria (bun:sqlite). Nunca dev.db ni Turso. Datos sintéticos.
 */
import { describe, test, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync } from "fs";
import { join } from "path";
import {
  applyMigration0040InstallmentHistoricalPaid, Migration0040Error, MIGRATION_0040_STATEMENTS,
} from "../../lib/migrations/apply-0040-installment-historical-paid";

function client(sqlite: Database) {
  return {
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
}

/** Tablas mínimas con las columnas que la 0040 exige, y cuotas en distintos estados. */
function seeded(): Database {
  const db = new Database(":memory:");
  db.run("PRAGMA foreign_keys=ON");
  db.run("CREATE TABLE users (id INTEGER PRIMARY KEY)");
  db.run("CREATE TABLE policies (id INTEGER PRIMARY KEY)");
  db.run(`CREATE TABLE policy_installments (
    id INTEGER PRIMARY KEY, policy_id INTEGER NOT NULL REFERENCES policies(id), number INTEGER NOT NULL, due_date TEXT NOT NULL,
    amount REAL NOT NULL, status TEXT NOT NULL DEFAULT 'pendiente', notes TEXT, rendered INTEGER NOT NULL DEFAULT 0,
    duplicate_of_installment_id INTEGER
  )`);
  db.run("CREATE TABLE payments (id INTEGER PRIMARY KEY, installment_id INTEGER, status TEXT NOT NULL, amount REAL NOT NULL)");
  db.run("CREATE TABLE remittance_items (id INTEGER PRIMARY KEY, source TEXT NOT NULL, source_id INTEGER, amount REAL NOT NULL)");
  db.run("INSERT INTO users (id) VALUES (1)");
  db.run("INSERT INTO policies (id) VALUES (10)");
  db.run(`INSERT INTO policy_installments (id, policy_id, number, due_date, amount, status, notes, rendered) VALUES
    (1, 10, 1, '2025-01-10', 1000, 'pagada', NULL, 0),
    (2, 10, 2, '2025-02-10', 1000, 'pagada', 'marcada a mano antes de la 0040', 0),
    (3, 10, 3, '2025-03-10', 1000, 'vencida', NULL, 0),
    (4, 10, 4, '2027-04-10', 1000, 'pendiente', 'nota', 1)`);
  db.run("INSERT INTO payments (id, installment_id, status, amount) VALUES (100, 1, 'confirmado', 1000)");
  return db;
}
const snapshot = (db: Database) => db.query("SELECT id, policy_id, number, due_date, amount, status, notes, rendered FROM policy_installments ORDER BY id").all();
const names = (db: Database, type: string) =>
  (db.query("SELECT name FROM sqlite_master WHERE type = ? AND name NOT LIKE 'sqlite_%' ORDER BY name").all(type) as any[]).map((r) => r.name);

describe("migración 0040", () => {
  test("crea tabla, índices, columna y triggers sin tocar ninguna cuota (ni reclasificar las pagadas a mano)", async () => {
    const db = seeded();
    const before = snapshot(db);
    const s = await applyMigration0040InstallmentHistoricalPaid(client(db));
    expect(s.alreadyApplied).toBe(false);
    expect(s.applied).toEqual(MIGRATION_0040_STATEMENTS.map((x) => x.name));
    expect(s).toMatchObject({ installmentsBefore: 4, installmentsAfter: 4, installmentsFingerprintUnchanged: true, markedInstallments: 0, events: 0 });
    expect(snapshot(db)).toEqual(before);
    const col = (db.query("PRAGMA table_info(policy_installments)").all() as any[]).find((c) => c.name === "historical_paid_event_id");
    expect([col.notnull, col.dflt_value]).toEqual([0, null]);
    expect(db.query("SELECT COUNT(*) AS c FROM policy_installments WHERE historical_paid_event_id IS NOT NULL").get()).toEqual({ c: 0 });
    expect(names(db, "trigger")).toEqual([
      "installment_historical_paid_events_no_delete", "installment_historical_paid_events_no_update",
      "payments_block_historical_paid_insert", "payments_block_historical_paid_update",
      "policy_installments_historical_paid_clear", "policy_installments_historical_paid_insert",
      "policy_installments_historical_paid_set", "policy_installments_historical_paid_status",
      "remittance_items_block_historical_paid_insert",
    ]);
    expect(names(db, "index")).toEqual(["installment_historical_paid_events_installment_idx", "installment_historical_paid_events_operation_idx"]);
  });

  test("idempotente: la segunda ejecución no hace nada", async () => {
    const db = seeded();
    await applyMigration0040InstallmentHistoricalPaid(client(db));
    const s = await applyMigration0040InstallmentHistoricalPaid(client(db));
    expect(s.alreadyApplied).toBe(true);
    expect(s.applied).toEqual([]);
  });

  test("aplicada a medias o sin la 0035: aborta sin escribir", async () => {
    const half = seeded();
    half.run(MIGRATION_0040_STATEMENTS[0]!.ddl);
    await expect(applyMigration0040InstallmentHistoricalPaid(client(half))).rejects.toBeInstanceOf(Migration0040Error);
    expect((half.query("PRAGMA table_info(policy_installments)").all() as any[]).some((c) => c.name === "historical_paid_event_id")).toBe(false);
    expect(names(half, "trigger")).toEqual([]);

    const no35 = new Database(":memory:");
    no35.run("CREATE TABLE policy_installments (id INTEGER PRIMARY KEY, status TEXT, rendered INTEGER)");
    await expect(applyMigration0040InstallmentHistoricalPaid(client(no35))).rejects.toThrow("0035");
  });

  test("el .sql y el aplicador declaran las mismas sentencias, en el mismo orden (sin backfill)", () => {
    const sql = readFileSync(join(import.meta.dir, "..", "migrations", "0040_installment_historical_paid.sql"), "utf8");
    const norm = (s: string) => s.replace(/\s+/g, " ").replace(/;\s*$/, "").trim();
    const statements = sql
      .split("--> statement-breakpoint")
      .map((chunk) => chunk.split("\n").filter((l) => !l.trim().startsWith("--")).join("\n"))
      .map(norm)
      .filter(Boolean);
    expect(statements).toEqual(MIGRATION_0040_STATEMENTS.map((s) => norm(s.ddl)));
    expect(statements.join(" ")).not.toMatch(/\bUPDATE policy_installments\b|\bINSERT INTO\b|\bDROP\b/i);
  });

  test("triggers: la auditoría es de solo alta y una cuota marcada no admite cobros ni rendiciones", async () => {
    const db = seeded();
    await applyMigration0040InstallmentHistoricalPaid(client(db));
    db.run(`INSERT INTO installment_historical_paid_events (id, operation_id, installment_id, policy_id, action, previous_status, new_status, reason, created_by, created_at)
      VALUES (1, 'op-1', 3, 10, 'marcar', 'vencida', 'pagada', 'pagó en la compañía', 1, 0)`);
    db.run("UPDATE policy_installments SET status = 'pagada', historical_paid_event_id = 1 WHERE id = 3");

    expect(() => db.run("UPDATE installment_historical_paid_events SET reason = 'x' WHERE id = 1")).toThrow("solo alta");
    expect(() => db.run("DELETE FROM installment_historical_paid_events WHERE id = 1")).toThrow("solo alta");
    expect(() => db.run("INSERT INTO payments (installment_id, status, amount) VALUES (3, 'confirmado', 1000)")).toThrow("CUOTA_PAGADA_HISTORICA");
    expect(() => db.run("INSERT INTO payments (installment_id, status, amount) VALUES (3, 'pendiente', 1000)")).toThrow("CUOTA_PAGADA_HISTORICA");
    expect(() => db.run("UPDATE payments SET installment_id = 3 WHERE id = 100")).toThrow("CUOTA_PAGADA_HISTORICA");
    expect(() => db.run("INSERT INTO remittance_items (source, source_id, amount) VALUES ('installment', 3, 1000)")).toThrow("CUOTA_PAGADA_HISTORICA");
    // Sin la marca, o un pago anulado, o un ítem que no es de cuota: sin cambios respecto de antes.
    db.run("INSERT INTO payments (installment_id, status, amount) VALUES (3, 'anulado', 1000)");
    db.run("INSERT INTO payments (installment_id, status, amount) VALUES (2, 'confirmado', 1000)");
    db.run("INSERT INTO remittance_items (source, source_id, amount) VALUES ('payment', 3, 1000)");
    db.run("UPDATE payments SET status = 'anulado' WHERE id = 100");
    // Motivo vacío y revertir sin apuntar al evento original: rechazados por la base.
    expect(() => db.run(`INSERT INTO installment_historical_paid_events (operation_id, installment_id, policy_id, action, previous_status, new_status, reason, created_by, created_at)
      VALUES ('op-2', 3, 10, 'marcar', 'vencida', 'pagada', '   ', 1, 0)`)).toThrow();
    expect(() => db.run(`INSERT INTO installment_historical_paid_events (operation_id, installment_id, policy_id, action, previous_status, new_status, reason, created_by, created_at)
      VALUES ('op-3', 3, 10, 'revertir', 'pagada', 'vencida', 'error de carga', 1, 0)`)).toThrow();
  });

  test("marca vigente ⇒ estado 'pagada'; solo la reversión oficial la limpia; sin cambios parciales; cuotas sin marca, igual que antes", async () => {
    const db = seeded();
    await applyMigration0040InstallmentHistoricalPaid(client(db));
    const row = (id: number) => db.query("SELECT status, amount, due_date, notes, historical_paid_event_id AS mark FROM policy_installments WHERE id = ?").get(id);
    db.run(`INSERT INTO installment_historical_paid_events (id, operation_id, installment_id, policy_id, action, previous_status, new_status, reason, created_by, created_at)
      VALUES (1, 'op-1', 3, 10, 'marcar', 'vencida', 'pagada', 'pagó en la compañía', 1, 0)`);
    // Marcar con un evento ajeno o inexistente: rechazado.
    expect(() => db.run("UPDATE policy_installments SET status = 'pagada', historical_paid_event_id = 1 WHERE id = 4")).toThrow("CUOTA_PAGADA_HISTORICA");
    expect(() => db.run("UPDATE policy_installments SET status = 'pagada', historical_paid_event_id = 999 WHERE id = 3")).toThrow("CUOTA_PAGADA_HISTORICA");
    // Marcar con su propio evento y estado 'pagada': aceptado. Con otro estado: rechazado.
    expect(() => db.run("UPDATE policy_installments SET historical_paid_event_id = 1 WHERE id = 3")).toThrow("CUOTA_PAGADA_HISTORICA"); // sigue 'vencida'
    db.run("UPDATE policy_installments SET status = 'pagada', historical_paid_event_id = 1 WHERE id = 3");
    const marked = row(3);

    // Lápiz de la versión anterior: un único UPDATE con todos los campos → rechazado entero, nada cambia.
    for (const status of ["pendiente", "vencida", "no_exigible", "duplicada"]) {
      expect(() => db.run(`UPDATE policy_installments SET due_date = '2025-04-01', amount = 9999, status = '${status}', notes = 'pisado' WHERE id = 3`)).toThrow("CUOTA_PAGADA_HISTORICA");
    }
    expect(row(3)).toEqual(marked);
    // El mismo lápiz reenviando 'pagada' (la pantalla manda todos los campos): se acepta.
    db.run("UPDATE policy_installments SET due_date = '2025-03-10', amount = 1000, status = 'pagada', notes = 'nota editada' WHERE id = 3");
    expect(row(3)).toEqual({ ...(marked as any), notes: "nota editada" });

    // Quitar la marca sin evento 'revertir': rechazado (aunque se devuelva el estado en la misma sentencia).
    expect(() => db.run("UPDATE policy_installments SET status = 'vencida', historical_paid_event_id = NULL WHERE id = 3")).toThrow("CUOTA_PAGADA_HISTORICA");
    expect(() => db.run("UPDATE policy_installments SET historical_paid_event_id = NULL WHERE id = 3")).toThrow("CUOTA_PAGADA_HISTORICA");
    // Reversión oficial: primero el evento, después estado + marca en UNA sentencia.
    db.run(`INSERT INTO installment_historical_paid_events (id, operation_id, installment_id, policy_id, action, previous_status, new_status, reason, reverts_event_id, created_by, created_at)
      VALUES (2, 'op-2', 3, 10, 'revertir', 'pagada', 'vencida', 'se marcó por error', 1, 1, 0)`);
    db.run("UPDATE policy_installments SET status = 'vencida', historical_paid_event_id = NULL WHERE id = 3");
    expect(row(3)).toMatchObject({ status: "vencida", mark: null, notes: "nota editada" });
    expect((db.query("SELECT id, action FROM installment_historical_paid_events ORDER BY id").all() as any[])).toEqual([{ id: 1, action: "marcar" }, { id: 2, action: "revertir" }]);
    // Sin marca, el lápiz vuelve a cambiar el estado libremente (incluida "Pagada", que no se retira).
    db.run("UPDATE policy_installments SET status = 'pagada' WHERE id = 3");
    db.run("UPDATE policy_installments SET status = 'pendiente', amount = 1200 WHERE id = 3");
    expect(row(3)).toMatchObject({ status: "pendiente", amount: 1200, mark: null });

    // Ninguna cuota nace marcada.
    expect(() => db.run("INSERT INTO policy_installments (policy_id, number, due_date, amount, status, historical_paid_event_id) VALUES (10, 9, '2025-09-10', 1000, 'pagada', 1)")).toThrow("CUOTA_PAGADA_HISTORICA");
  });
});

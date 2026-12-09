/**
 * Migración 0039 (cheques "Fuera de cartera (histórico)") — aplicador sobre
 * SQLite en memoria (bun:sqlite). Nunca dev.db ni Turso. Datos sintéticos.
 */
import { describe, test, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync } from "fs";
import { join } from "path";
import {
  applyMigration0039ReceivedChecksOutOfPortfolio, Migration0039Error, MIGRATION_0039_COLUMNS,
} from "../../lib/migrations/apply-0039-received-checks-out-of-portfolio";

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

/** received_checks con las columnas de 0023 + 0038 y tres cheques (histórico pendiente, verificado y nuevo). */
function seeded(): Database {
  const db = new Database(":memory:");
  db.run("CREATE TABLE users (id INTEGER PRIMARY KEY)");
  db.run(`CREATE TABLE received_checks (
    id INTEGER PRIMARY KEY, status TEXT NOT NULL DEFAULT 'en_cartera', amount_cents INTEGER NOT NULL,
    custody_verification TEXT CHECK (custody_verification IS NULL OR custody_verification IN ('pendiente', 'verificado')),
    custody_verified_at INTEGER, custody_verified_by INTEGER REFERENCES users(id)
  )`);
  db.run("INSERT INTO received_checks (id, status, amount_cents, custody_verification) VALUES (1, 'en_cartera', 100, 'pendiente'), (2, 'en_cartera', 200, 'verificado'), (3, 'en_cartera', 300, NULL)");
  return db;
}
const snapshot = (db: Database) => db.query("SELECT id, status, amount_cents, custody_verification FROM received_checks ORDER BY id").all();

describe("migración 0039", () => {
  test("agrega las dos columnas nullable sin tocar ninguna fila", async () => {
    const db = seeded();
    const before = snapshot(db);
    const s = await applyMigration0039ReceivedChecksOutOfPortfolio(client(db));
    expect(s).toEqual({ columnsAdded: ["out_of_portfolio_at", "out_of_portfolio_by"], alreadyApplied: false, checksBefore: 3, checksAfter: 3, markedOutOfPortfolio: 0 });
    expect(snapshot(db)).toEqual(before);
    const cols = (db.query("PRAGMA table_info(received_checks)").all() as any[]).filter((c) => c.name.startsWith("out_of_portfolio"));
    expect(cols.map((c) => [c.name, c.notnull, c.dflt_value])).toEqual([["out_of_portfolio_at", 0, null], ["out_of_portfolio_by", 0, null]]);
    expect(db.query("SELECT COUNT(*) AS c FROM received_checks WHERE out_of_portfolio_at IS NOT NULL").get()).toEqual({ c: 0 });
  });

  test("idempotente: la segunda ejecución no hace nada", async () => {
    const db = seeded();
    await applyMigration0039ReceivedChecksOutOfPortfolio(client(db));
    const s = await applyMigration0039ReceivedChecksOutOfPortfolio(client(db));
    expect(s.alreadyApplied).toBe(true);
    expect(s.columnsAdded).toEqual([]);
  });

  test("aplicada a medias o sin la 0038: aborta sin escribir", async () => {
    const half = seeded();
    half.run(MIGRATION_0039_COLUMNS[0]!.ddl);
    await expect(applyMigration0039ReceivedChecksOutOfPortfolio(client(half))).rejects.toBeInstanceOf(Migration0039Error);
    expect((half.query("PRAGMA table_info(received_checks)").all() as any[]).some((c) => c.name === "out_of_portfolio_by")).toBe(false);

    const no38 = new Database(":memory:");
    no38.run("CREATE TABLE received_checks (id INTEGER PRIMARY KEY, status TEXT)");
    await expect(applyMigration0039ReceivedChecksOutOfPortfolio(client(no38))).rejects.toThrow("0038");
  });

  test("el .sql y el aplicador declaran las mismas columnas (sin backfill)", () => {
    const sql = readFileSync(join(import.meta.dir, "..", "migrations", "0039_received_checks_out_of_portfolio.sql"), "utf8");
    const statements = sql.split("\n").filter((l) => l.trim() && !l.trim().startsWith("--")).join("\n");
    for (const c of MIGRATION_0039_COLUMNS) expect(statements).toContain(c.ddl);
    expect(statements).not.toMatch(/\bUPDATE\b|\bCREATE TABLE\b|\bDROP\b/i);
  });
});

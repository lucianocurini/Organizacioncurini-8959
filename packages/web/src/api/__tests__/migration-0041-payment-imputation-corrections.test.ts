/**
 * Migración 0041 — registro de correcciones de imputación (solo alta).
 * SQLite descartable del directorio temporal (nunca dev.db ni Turso); datos
 * 100% ficticios. No importa `app` ni `database`.
 */
import { describe, test, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { createClient } from "@libsql/client";
import { mkdtempSync, readFileSync, copyFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { buildDisposableSchema } from "./support/disposable-db";
import {
  MIGRATION_0041_STATEMENTS, applyMigration0041PaymentImputationCorrections, Migration0041Error,
} from "../../lib/migrations/apply-0041-payment-imputation-corrections";
import { takeSnapshot0041 } from "../../lib/migrations/snapshot-0041-payment-imputation-corrections";
import { runMigration0041InTransaction, targetRejection0041 } from "../../lib/migrations/run-0041-payment-imputation-corrections";
import { runAudit0041, assessAgainstPrevious0041 } from "../../lib/migrations/audit-0041-payment-imputation-corrections";

const SQL_FILE = join(import.meta.dir, "..", "migrations", "0041_payment_imputation_corrections.sql");
const norm = (s: string) => s.replace(/\s+/g, " ").trim().replace(/;$/, "");
const TIMEOUT = 60_000;

function client(db: Database) {
  return {
    async execute(sql: string, params: any[] = []) {
      const stmt = db.prepare(sql);
      try { return { rows: stmt.all(...params) as any[] }; } finally { stmt.finalize(); }
    },
  };
}

/** Base previa a la 0041, con datos ficticios: un pago de lote en la cuota 2 (de 2). */
async function pre0041(): Promise<string> {
  const path = join(mkdtempSync(join(tmpdir(), "migration-0041-")), "disposable.db");
  await buildDisposableSchema(path, { excludeSql: ["0041_payment_imputation_corrections.sql"] });
  const db = new Database(path);
  db.run("INSERT INTO users (id, name, email, password, role, active) VALUES (1, 'FICT Admin', 'fict-0041@test.local', 'x', 'admin', 1)");
  db.run("INSERT INTO companies (id, name) VALUES (1, 'FICT Compañía')");
  db.run("INSERT INTO insureds (id, name) VALUES (1, 'FICT Asegurado')");
  db.run("INSERT INTO policies (id, policy_number, type, status, company_id, insured_id, start_date, end_date) VALUES (10, 'FICT-0041', 'automotor', 'activa', 1, 1, '2026-08-01', '2027-02-01')");
  db.run("INSERT INTO policy_installments (id, policy_id, number, due_date, amount, status) VALUES (100, 10, 1, '2026-11-01', 1500, 'pagada'), (101, 10, 2, '2026-12-01', 1500, 'pagada')");
  db.run("INSERT INTO payment_batches (id, insured_id, base_amount_cents, total_received_cents, received_amount_cents, payment_date, status, created_at, updated_at) VALUES (7, 1, 150000, 150000, 150000, '2026-11-17', 'confirmado', 1795000000, 1795000000)");
  db.run("INSERT INTO payments (id, policy_id, amount, payment_method, payment_date, status, installment_id, batch_id) VALUES (50, 10, 1500, 'lote', '2026-11-17', 'confirmado', 101, 7)");
  db.close();
  return path;
}

describe("Migración 0041 — payment_imputation_corrections", () => {
  test("el .sql tiene exactamente las sentencias del aplicador, en el mismo orden", () => {
    const fromFile = readFileSync(SQL_FILE, "utf8").split("--> statement-breakpoint")
      .map((s) => s.split("\n").filter((l) => !l.trim().startsWith("--")).join("\n")).map(norm).filter(Boolean);
    expect(fromFile).toEqual(MIGRATION_0041_STATEMENTS.map((s) => norm(s.ddl)));
  });

  test("aplica sin cambiar ningún dato; segunda vez no hace nada; aplicada a medias aborta sin escribir", async () => {
    const path = await pre0041();
    const db = new Database(path);
    try {
      const before = await takeSnapshot0041(client(db));
      expect(before.objects0041).toBe(0);
      const s1 = await applyMigration0041PaymentImputationCorrections(client(db));
      expect(s1.alreadyApplied).toBe(false);
      expect(s1.applied.length).toBe(MIGRATION_0041_STATEMENTS.length);
      const after = await takeSnapshot0041(client(db));
      expect(after.definition0041Ok).toBe(true);
      expect(after.dataFingerprint).toBe(before.dataFingerprint);
      expect(after.schemaFingerprint).toBe(before.schemaFingerprint);
      expect(after.values.correcciones).toBe(0);
      const s2 = await applyMigration0041PaymentImputationCorrections(client(db));
      expect(s2.alreadyApplied).toBe(true);
    } finally { db.close(); }

    const partialPath = await pre0041();
    const p = new Database(partialPath);
    try {
      p.run(MIGRATION_0041_STATEMENTS[0]!.ddl);
      const objectsBefore = (p.query("SELECT COUNT(*) AS c FROM sqlite_master").get() as any).c;
      await expect(applyMigration0041PaymentImputationCorrections(client(p))).rejects.toBeInstanceOf(Migration0041Error);
      expect((p.query("SELECT COUNT(*) AS c FROM sqlite_master").get() as any).c).toBe(objectsBefore);
    } finally { p.close(); }
  }, TIMEOUT);

  test("solo alta: no se edita ni se borra; el evento exige que el pago ya apunte a la cuota destino; CHECKs", async () => {
    const path = await pre0041();
    const db = new Database(path);
    try {
      await applyMigration0041PaymentImputationCorrections(client(db));
      const insert = (o: Record<string, unknown> = {}) => {
        const v = { payment_id: 50, from_installment_id: 100, to_installment_id: 101, amount_cents: 150000, reason: "FICT motivo", ...o };
        db.run(`INSERT INTO payment_imputation_corrections (payment_id, payment_batch_id, policy_id, from_installment_id, to_installment_id, amount_cents,
          from_status_before, from_status_after, to_status_before, to_status_after, reason, authorized_by, created_at)
          VALUES (?, 7, 10, ?, ?, ?, 'pagada', 'vencida', 'pagada', 'pagada', ?, 1, 1795000000)`,
          [v.payment_id, v.from_installment_id, v.to_installment_id, v.amount_cents, v.reason] as any);
      };
      // El pago 50 está en la cuota 101: como destino, válido.
      insert();
      expect((db.query("SELECT COUNT(*) AS c FROM payment_imputation_corrections").get() as any).c).toBe(1);
      expect(() => db.run("UPDATE payment_imputation_corrections SET reason = 'otro'")).toThrow(/solo alta/);
      expect(() => db.run("DELETE FROM payment_imputation_corrections")).toThrow(/solo alta/);
      // Destino distinto de la cuota actual del pago → rechazado.
      expect(() => insert({ from_installment_id: 101, to_installment_id: 100 })).toThrow(/ya vinculado a la cuota destino/);
      expect(() => insert({ reason: "   " })).toThrow();
      expect(() => insert({ from_installment_id: 101 })).toThrow();
      expect(() => insert({ amount_cents: 0 })).toThrow();
      expect((db.query("SELECT COUNT(*) AS c FROM payment_imputation_corrections").get() as any).c).toBe(1);
    } finally { db.close(); }
  }, TIMEOUT);

  test("ejecutor: ensayo revierte; --commit aplica; la auditoría da pre → post «coincide_con_aplicada»", async () => {
    const path = await pre0041();
    const url = `file:${path}`;
    const c = createClient({ url });
    try {
      const pre = await runAudit0041(c);
      expect(pre.phase).toBe("pre");
      const dry = await runMigration0041InTransaction(c, { commit: false });
      expect(dry.outcome).toBe("rolled_back");
      const stillPre = await runAudit0041(c);
      expect(assessAgainstPrevious0041(pre, stillPre).verdict).toBe("no_aplicada");
      const committed = await runMigration0041InTransaction(c, { commit: true });
      expect(committed.outcome).toBe("committed");
      const post = await runAudit0041(c);
      expect(post.phase).toBe("post");
      expect(post.alerts).toEqual([]);
      expect(assessAgainstPrevious0041(pre, post).verdict).toBe("coincide_con_aplicada");
      const again = await runMigration0041InTransaction(c, { commit: true });
      expect(again.summary.alreadyApplied).toBe(true);
      expect(assessAgainstPrevious0041(post, await runAudit0041(c)).verdict).toBe("compatible_sin_confirmar");
    } finally { c.close(); }
  }, TIMEOUT);

  test("destinos: el ensayo nunca contra una URL remota; nunca dev.db; file: solo dentro del temporal", async () => {
    expect(targetRejection0041("libsql://example.turso.io", false)).toMatch(/solo se admite contra un SQLite temporal/);
    expect(targetRejection0041("libsql://example.turso.io", true)).toBeNull();
    expect(targetRejection0041("file:dev.db", true)).toMatch(/dev\.db/);
    const path = await pre0041();
    expect(targetRejection0041(`file:${path}`, false)).toBeNull();
    const outside = join(import.meta.dir, "no-existe.db");
    expect(targetRejection0041(`file:${outside}`, true)).toMatch(/no existe/);
    // Copia fuera del temporal (en el propio directorio del test) → rechazada.
    const local = join(import.meta.dir, `.tmp-0041-${Date.now()}.db`);
    copyFileSync(path, local);
    try { expect(targetRejection0041(`file:${local}`, true)).toMatch(/directorio temporal/); }
    finally { (await import("fs")).rmSync(local, { force: true }); }
  }, TIMEOUT);
});

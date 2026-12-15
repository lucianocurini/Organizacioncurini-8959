/**
 * Ejecutor (run-0040) y auditor de solo lectura (audit-0040) de la migración
 * 0040, corridos como PROCESO HIJO igual que en la ventana de producción,
 * contra bases libsql de archivo en el directorio temporal del sistema con el
 * esquema REAL anterior a la 0040 (bootstrap del repo sin la 0040) y datos
 * 100% sintéticos. Nunca el dev.db real ni Turso: las URL remotas solo se
 * prueban en el ENSAYO, que las rechaza antes de conectar.
 */
import { test, expect, describe, beforeAll, afterAll, setDefaultTimeout } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync, mkdirSync, copyFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { createClient } from "@libsql/client";
import { buildDisposableSchema } from "./support/disposable-db";
import {
  runMigration0040InTransaction, Migration0040CommitUncertainError, Migration0040ConservationError, targetRejection0040,
} from "../../lib/migrations/run-0040-installment-historical-paid";
import { runAudit0040, assessAgainstPrevious0040 } from "../../lib/migrations/audit-0040-installment-historical-paid";
import { MIGRATION_0040_STATEMENTS } from "../../lib/migrations/apply-0040-installment-historical-paid";

const MIGRATIONS = join(import.meta.dir, "..", "..", "lib", "migrations");
const RUNNER = join(MIGRATIONS, "run-0040-installment-historical-paid.ts");
const AUDITOR = join(MIGRATIONS, "audit-0040-installment-historical-paid.ts");
const WEB_ROOT = join(import.meta.dir, "..", "..", "..");
setDefaultTimeout(30_000);
const dir = mkdtempSync(join(tmpdir(), "run-0040-"));
afterAll(() => { try { rmSync(dir, { recursive: true, force: true }); } catch { /* Windows: archivo aún bloqueado */ } });

const COLUMN_DDL = MIGRATION_0040_STATEMENTS.find((s) => s.kind === "column")!.ddl;
const TABLE_DDL = MIGRATION_0040_STATEMENTS.find((s) => s.kind === "table")!.ddl;
const TRIGGERS = MIGRATION_0040_STATEMENTS.filter((s) => s.kind === "trigger");

// [id, policy_id, number, due_date, amount, status, rendered, notes]
const INSTALLMENTS: Array<[number, number, number, string, number, string, number, string | null]> = [
  [1, 1, 1, "2026-08-10", 1000, "pagada", 0, null],            // cobrada en la oficina (payment 1)
  [2, 1, 2, "2026-09-10", 1000, "vencida", 1, "rendida"],       // rendida como adeudada
  [3, 1, 3, "2026-10-10", 1000, "pagada", 0, "a mano (lápiz)"], // "pagada" sin pago: la 0040 no la reclasifica
  [4, 1, 4, "2026-11-10", 1234.56, "vencida", 0, null],
  [5, 2, 1, "2027-02-10", 2000, "pendiente", 0, null],
  [6, 2, 2, "2027-03-10", 2000, "no_exigible", 0, null],
];

let template = "";
beforeAll(async () => {
  template = join(dir, "plantilla-pre-0040.db");
  await buildDisposableSchema(template, { excludeSql: ["0040_installment_historical_paid.sql"] });
  const db = new Database(template);
  db.run(`INSERT INTO users (id, name, email, password, role, active) VALUES (1, 'SYN Admin', 'syn-0040@test.local', 'x', 'admin', 1)`);
  db.run(`INSERT INTO companies (id, name) VALUES (1, 'SYN Compañía')`);
  db.run(`INSERT INTO insureds (id, name) VALUES (1, 'SYN Asegurado')`);
  for (const id of [1, 2]) {
    db.run(`INSERT INTO policies (id, policy_number, type, status, company_id, insured_id, start_date, end_date)
      VALUES (?, ?, 'automotor', 'activa', 1, 1, '2026-07-01', '2027-06-30')`, [id, `SYN-0040-${id}`]);
  }
  for (const [id, policyId, number, due, amount, status, rendered, notes] of INSTALLMENTS) {
    db.run(`INSERT INTO policy_installments (id, policy_id, number, due_date, amount, status, rendered, notes) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [id, policyId, number, due, amount, status, rendered, notes]);
  }
  db.run(`INSERT INTO payments (id, policy_id, installment_id, amount, payment_method, payment_date, status, rendered) VALUES (1, 1, 1, 1000, 'efectivo', '2026-08-09', 'confirmado', 0)`);
  db.run(`INSERT INTO remittances (id, date, canal, total_amount, total_paid) VALUES (1, '2026-09-15', 'directo', 1000, 1000)`);
  db.run(`INSERT INTO remittance_items (remittance_id, source, source_id, amount, debtor_status) VALUES (1, 'installment', 2, 1000, 'adeudado')`);
  db.run(`INSERT INTO cash_entries (client_name, amount, payment_method, payment_date) VALUES ('SYN', 4500, 'efectivo', '2026-12-01')`);
  db.close();
});

let n = 0;
/** Copia de la plantilla pre-0040 (con cambios opcionales). */
function preMigrationDb(extra?: (db: Database) => void): string {
  const path = join(dir, `db-${++n}.db`);
  copyFileSync(template, path);
  if (extra) { const db = new Database(path); try { extra(db); } finally { db.close(); } }
  return path;
}

async function cliWithEnv(script: string, url: string, extraEnv: Record<string, string>, ...args: string[]) {
  const proc = Bun.spawn([process.execPath, "--no-env-file", script, ...args], {
    cwd: WEB_ROOT, stdout: "pipe", stderr: "pipe",
    env: { ...process.env, ...extraEnv, DATABASE_URL: url, DATABASE_AUTH_TOKEN: "token-sintetico-no-usar" },
  });
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  const line = stdout.split(/\r?\n/).find((l) => l.startsWith("RESULT_JSON:"));
  return { code, stdout, stderr, result: line ? JSON.parse(line.slice("RESULT_JSON:".length)) : null };
}
const cli = (script: string, url: string, ...args: string[]) => cliWithEnv(script, url, {}, ...args);
const runCli = (path: string, ...args: string[]) => cli(RUNNER, `file:${path}`, ...args);
const auditCli = (path: string, ...args: string[]) => cli(AUDITOR, `file:${path}`, ...args);
const bytes = (p: string) => Bun.hash(readFileSync(p));

/** Lectura directa (solo lectura): columnas, objetos del esquema y todas las filas que la 0040 no puede tocar. */
function read(dbPath: string) {
  const db = new Database(dbPath, { readonly: true });
  try {
    const cols = (db.query("PRAGMA table_info(policy_installments)").all() as any[]).map((c) => c.name);
    const objects = (db.query("SELECT type, name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name").all() as any[]).map((r) => `${r.type}:${r.name}`);
    const installments = db.query("SELECT * FROM policy_installments ORDER BY id").all() as any[];
    const payments = db.query("SELECT * FROM payments ORDER BY id").all() as any[];
    const remittanceItems = db.query("SELECT * FROM remittance_items ORDER BY id").all() as any[];
    const cashEntries = db.query("SELECT * FROM cash_entries ORDER BY id").all() as any[];
    return { cols, objects, installments, payments, remittanceItems, cashEntries };
  } finally {
    db.close();
  }
}
const withoutNew = (rows: any[]) => rows.map(({ historical_paid_event_id, ...rest }) => rest);
const NEW_OBJECTS = MIGRATION_0040_STATEMENTS.filter((s) => s.kind !== "column").map((s) => `${s.kind}:${s.name}`);

// ─── Ejecutor ───────────────────────────────────────────────────────────────

describe("run-0040 — ensayo (escribe y revierte) y destinos", () => {
  test("ensayo contra un SQLite temporal: valida todo, revierte y no deja nada escrito", async () => {
    const path = preMigrationDb();
    const before = read(path);
    const r = await runCli(path);
    expect(r.code).toBe(0);
    expect(r.result).toMatchObject({
      mode: "dry-run", outcome: "rolled_back",
      summary: { alreadyApplied: false, installmentsBefore: 6, installmentsAfter: 6, installmentsFingerprintUnchanged: true, markedInstallments: 0, events: 0 },
      conservation: { definition0040Ok: true, markedAfter: 0, eventsAfter: 0, changedKeys: [] },
    });
    expect(r.result.summary.applied).toEqual(MIGRATION_0040_STATEMENTS.map((s) => s.name));
    expect(read(path)).toEqual(before);
    expect(r.stdout).toMatch(/ensayo \(escribe y revierte\)/);
    expect(r.stdout).not.toContain(dir);
    expect(r.stdout + r.stderr).not.toContain("token-sintetico-no-usar");
  });

  test("el ensayo rechaza URL remotas sin conectar; inexistente, dev.db y fuera del temporal se rechazan en ambos modos", async () => {
    for (const url of ["libsql://ejemplo.invalid", "https://ejemplo.invalid"]) {
      const r = await cli(RUNNER, url);
      expect(r.code).toBe(2);
      expect(r.result).toMatchObject({ mode: "dry-run", outcome: "refused" });
      expect(r.stdout).not.toContain("ejemplo.invalid");
    }
    const missing = join(dir, "no-existe.db");
    const sub = join(dir, `sub-${++n}`);
    mkdirSync(sub);
    const devCopy = join(sub, "dev.db");
    copyFileSync(preMigrationDb(), devCopy);
    const devBytes = bytes(devCopy);
    const childTmp = join(dir, `tmp-hijo-${++n}`);
    mkdirSync(childTmp);
    const outside = preMigrationDb();
    const outsideBytes = bytes(outside);
    for (const args of [[], ["--commit"]]) {
      expect((await runCli(missing, ...args)).code).toBe(2);
      const r = await runCli(devCopy, ...args);
      expect(r.code).toBe(2);
      expect(r.result.error).toMatch(/nunca se ejecuta contra dev\.db/);
      const o = await cliWithEnv(RUNNER, `file:${outside}`, { TEMP: childTmp, TMP: childTmp, TMPDIR: childTmp }, ...args);
      expect(o.code).toBe(2);
      expect(o.result.error).toMatch(/solo se admite dentro del directorio temporal/);
    }
    expect(existsSync(missing)).toBe(false);
    expect(bytes(devCopy)).toBe(devBytes);
    expect(bytes(outside)).toBe(outsideBytes);
  });

  test("targetRejection0040: reglas exactas por modo y destino", () => {
    const tempRoot = join(dir, `raiz-${++n}`);
    mkdirSync(tempRoot);
    const inside = join(tempRoot, "base.db");
    writeFileSync(inside, "");
    for (const commit of [true, false]) {
      expect(targetRejection0040(`file:${inside}`, commit, tempRoot)).toBeNull();
      expect(targetRejection0040(`file:${join(tempRoot, "dev.db")}`, commit, tempRoot)).toMatch(/dev\.db/);
      expect(targetRejection0040(`file:${join(tempRoot, "no-existe.db")}`, commit, tempRoot)).toMatch(/no existe/);
    }
    expect(targetRejection0040("libsql://ejemplo.invalid", true, tempRoot)).toBeNull();
    expect(targetRejection0040("libsql://ejemplo.invalid", false, tempRoot)).toMatch(/nunca contra una base remota/);
  });
});

describe("run-0040 --commit — primera aplicación, segunda ejecución y esquema parcial", () => {
  test("primera aplicación: solo agrega los 13 objetos; ninguna cuota, pago, rendición ni Caja cambia; nada queda marcado", async () => {
    const path = preMigrationDb();
    const before = read(path);
    const r = await runCli(path, "--commit");
    expect(r.code).toBe(0);
    expect(r.result).toMatchObject({
      mode: "commit", outcome: "committed",
      summary: { alreadyApplied: false, installmentsBefore: 6, installmentsAfter: 6, installmentsFingerprintUnchanged: true, markedInstallments: 0, events: 0 },
      conservation: { definition0040Ok: true, markedAfter: 0, eventsAfter: 0, changedKeys: [] },
    });
    const c = r.result.conservation;
    expect(c.schemaFingerprintAfter).toBe(c.schemaFingerprintBefore);
    expect(c.installmentsFingerprintAfter).toBe(c.installmentsFingerprintBefore);
    expect(c.valuesBefore).toMatchObject({ cuotas_total: 6, cuotas_importe_cents: 823456, cuotas_pagada: 2, cuotas_pagada_sin_pago: 1, cuotas_rendidas: 1, cobros_pagos_filas: 1, rendiciones_partidas_filas: 1 });

    const after = read(path);
    expect(after.cols).toEqual([...before.cols, "historical_paid_event_id"]);
    expect(after.objects).toEqual([...before.objects, ...NEW_OBJECTS].sort());
    expect(withoutNew(after.installments)).toEqual(before.installments);
    expect(after.installments.every((x) => x.historical_paid_event_id === null)).toBe(true);   // incluida la "pagada" a mano (id 3)
    expect([after.payments, after.remittanceItems, after.cashEntries]).toEqual([before.payments, before.remittanceItems, before.cashEntries]);
  });

  test("segunda ejecución (después de usar la función: una marca y una reversión): alreadyApplied y no cambia nada", async () => {
    const path = preMigrationDb();
    expect((await runCli(path, "--commit")).code).toBe(0);
    const db = new Database(path);
    db.run(`INSERT INTO installment_historical_paid_events (id, operation_id, installment_id, policy_id, action, previous_status, new_status, reason, created_by, created_at)
      VALUES (1, 'op-1', 4, 1, 'marcar', 'vencida', 'pagada', 'SYN pagó en la compañía', 1, 1700000000)`);
    db.run("UPDATE policy_installments SET status = 'pagada', historical_paid_event_id = 1 WHERE id = 4");
    db.run(`INSERT INTO installment_historical_paid_events (id, operation_id, installment_id, policy_id, action, previous_status, new_status, reason, created_by, created_at)
      VALUES (2, 'op-2', 5, 2, 'marcar', 'pendiente', 'pagada', 'SYN', 1, 1700000000)`);
    db.run("UPDATE policy_installments SET status = 'pagada', historical_paid_event_id = 2 WHERE id = 5");
    db.run(`INSERT INTO installment_historical_paid_events (id, operation_id, installment_id, policy_id, action, previous_status, new_status, reason, reverts_event_id, created_by, created_at)
      VALUES (3, 'op-3', 5, 2, 'revertir', 'pagada', 'pendiente', 'SYN error', 2, 1, 1700000100)`);
    db.run("UPDATE policy_installments SET status = 'pendiente', historical_paid_event_id = NULL WHERE id = 5");
    db.close();
    const between = read(path);
    const r = await runCli(path, "--commit");
    expect(r.code).toBe(0);
    expect(r.result).toMatchObject({ outcome: "committed", summary: { alreadyApplied: true, applied: [], markedInstallments: 1, events: 3 }, conservation: { changedKeys: [] } });
    expect(read(path)).toEqual(between);
  });

  test("esquema parcial (solo la tabla; tabla y columna sin triggers; un trigger faltante): exit 1 y no se escribe nada", async () => {
    const partials: Array<(db: Database) => void> = [
      (db) => db.run(TABLE_DDL),
      (db) => { db.run(TABLE_DDL); db.run(COLUMN_DDL); },
      (db) => { for (const s of MIGRATION_0040_STATEMENTS.filter((x) => x.name !== TRIGGERS[0]!.name)) db.run(s.ddl); },
    ];
    for (const make of partials) {
      const path = preMigrationDb(make);
      const before = read(path);
      const fileBefore = bytes(path);
      const r = await runCli(path, "--commit");
      expect(r.code).toBe(1);
      expect(r.result).toMatchObject({ mode: "commit", outcome: "aborted" });
      expect(r.result.error).toMatch(/aplicada a medias/);
      expect(read(path)).toEqual(before);
      expect(bytes(path)).toBe(fileBefore);
      const a = await auditCli(path);
      expect(a.code).toBe(1);
      expect(a.result.phase).toBe("parcial");
    }
  });

  test("sin la 0035 aplicada (esquema real sin duplicate_of_installment_id): exit 1 sin escribir", async () => {
    const path = preMigrationDb((db) => {
      for (const ix of db.query("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'policy_installments' AND sql LIKE '%duplicate_of_installment_id%'").all() as any[]) {
        db.run(`DROP INDEX "${ix.name}"`);
      }
      db.run("ALTER TABLE policy_installments DROP COLUMN duplicate_of_installment_id");
    });
    const before = read(path);
    const fileBefore = bytes(path);
    const r = await runCli(path, "--commit");
    expect(r.code).toBe(1);
    expect(r.result).toMatchObject({ outcome: "aborted" });
    expect(r.result.error).toMatch(/Falta la migración 0035/);
    expect(read(path)).toEqual(before);
    expect(bytes(path)).toBe(fileBefore);
  });
});

describe("run-0040 — controles antes del COMMIT y resultado incierto", () => {
  /** Cliente libsql real que, después del ALTER de la columna, ejecuta SQL extra dentro de la transacción. */
  function clientTampering(path: string, extraSql: string) {
    const real = createClient({ url: `file:${path}` });
    const wrapped = {
      async transaction(mode: "write") {
        const tx = await real.transaction(mode);
        return {
          async execute(stmt: any) {
            const rs = await tx.execute(stmt);
            if (stmt.sql === COLUMN_DDL) await tx.execute(extraSql);
            return rs;
          },
          rollback: () => tx.rollback(), close: () => tx.close(), commit: () => tx.commit(),
        };
      },
      close: () => real.close(),
    };
    return { client: wrapped as any, real };
  }

  test("cualquier cambio fuera de los objetos de la 0040 revierte TODO (ni siquiera quedan la tabla ni la columna)", async () => {
    // [SQL extra, mensaje esperado, ¿lo frena el control de conservación del ejecutor? (si no, lo frena antes el aplicador)]
    const cases: Array<[string, RegExp, boolean]> = [
      ["UPDATE policy_installments SET amount = amount + 1 WHERE id = 4", /huella igual=false|alguna cuota existente cambió/, false],
      ["UPDATE policy_installments SET notes = 'pisada' WHERE id = 1", /huella igual=false|alguna cuota existente cambió/, false],
      ["INSERT INTO payments (policy_id, installment_id, amount, payment_method, payment_date, status) VALUES (2, 5, 2000, 'efectivo', '2027-02-01', 'confirmado')", /cobros_pagos_filas/, true],
      ["INSERT INTO cash_entries (client_name, amount, payment_method, payment_date) VALUES ('SYN', 1, 'efectivo', '2026-12-02')", /caja_cobros_manuales_filas/, true],
      ["CREATE INDEX idx_extra_0040 ON policy_installments(historical_paid_event_id)", /el esquema cambió/, true],
    ];
    for (const [extra, expected, conservation] of cases) {
      const path = preMigrationDb();
      const before = read(path);
      const { client, real } = clientTampering(path, extra);
      let err: unknown = null;
      try { await runMigration0040InTransaction(client, { commit: true }); } catch (e) { err = e; }
      real.close();
      expect(err).toBeInstanceOf(Error);
      if (conservation) expect(err).toBeInstanceOf(Migration0040ConservationError);
      expect(String((err as Error).message)).toMatch(expected);
      expect(read(path)).toEqual(before);
    }
  });

  /** Cliente libsql real cuyo commit falla: antes de confirmar (no aplicado) o después (aplicado). */
  function clientWithFailingCommit(path: string, when: "before" | "after") {
    const real = createClient({ url: `file:${path}` });
    const wrapped = {
      async transaction(mode: "write") {
        const tx = await real.transaction(mode);
        return {
          execute: (stmt: any) => tx.execute(stmt), rollback: () => tx.rollback(), close: () => tx.close(),
          async commit() {
            if (when === "after") await tx.commit(); else await tx.rollback();
            throw new Error("conexión perdida (simulada) al confirmar");
          },
        };
      },
      close: () => real.close(),
    };
    return { client: wrapped as any, real };
  }

  test("COMMIT incierto: el ejecutor no sabe; el auditor con --previous dice no_aplicada o coincide_con_aplicada, sin reintentar", async () => {
    for (const when of ["before", "after"] as const) {
      const path = preMigrationDb();
      const prev = join(dir, `prev-${when}-${n}.json`);
      expect((await auditCli(path, "--out", prev)).code).toBe(0);
      const { client, real } = clientWithFailingCommit(path, when);
      let err: unknown = null;
      try { await runMigration0040InTransaction(client, { commit: true }); } catch (e) { err = e; }
      real.close();
      expect(err).toBeInstanceOf(Migration0040CommitUncertainError);
      expect(String((err as Error).message)).toMatch(/Resultado incierto.*Mantené la pausa de escrituras y no reintentes.*--previous/);
      const fileBefore = bytes(path);
      const a = await auditCli(path, "--previous", prev);
      expect(a.code).toBe(0);
      expect(a.result.assessment.verdict).toBe(when === "before" ? "no_aplicada" : "coincide_con_aplicada");
      expect(a.result.assessment.message).toMatch(/Mantené la pausa.*No reintentes automáticamente/);
      expect(bytes(path)).toBe(fileBefore); // verificar por lectura no escribe nada
    }
  });
});

// ─── Auditor de solo lectura ────────────────────────────────────────────────

describe("audit-0040 — solo lectura", () => {
  test("antes de migrar: fase pre, totales y sin alertas; no modifica el archivo ni muestra datos de clientes", async () => {
    const path = preMigrationDb();
    const before = bytes(path);
    const r = await auditCli(path);
    expect(r.code).toBe(0);
    expect(r.result.phase).toBe("pre");
    expect(r.result.alerts).toEqual([]);
    expect(r.result.values).toMatchObject({
      objetos_0040: 0, cuotas_total: 6, cuotas_importe_cents: 823456, cuotas_pendiente: 1, cuotas_vencida: 2, cuotas_pagada: 2,
      cuotas_no_exigible: 1, cuotas_rendidas: 1, cuotas_pagada_sin_pago: 1, cobros_pagos_filas: 1, cobros_pagos_importe_cents: 100000,
    });
    expect(r.result.values.cuotas_marcadas).toBeUndefined();
    expect(bytes(path)).toBe(before);
    expect(r.stdout).toMatch(/solo lectura/);
    expect(r.stdout + r.stderr).not.toContain("token-sintetico-no-usar");
    expect(r.stdout).not.toMatch(/SYN Asegurado|SYN-0040|a mano \(lápiz\)/);
  });

  test("pre → post con --previous: coincide_con_aplicada; mismas huellas y totales; nada marcado", async () => {
    const path = preMigrationDb();
    const prev = join(dir, `prev-ok-${n}.json`);
    expect((await auditCli(path, "--out", prev)).code).toBe(0);
    expect((await runCli(path, "--commit")).code).toBe(0);
    const post = await auditCli(path, "--previous", prev);
    expect(post.code).toBe(0);
    expect(post.result.phase).toBe("post");
    expect(post.result.alerts).toEqual([]);
    expect(post.result.assessment.verdict).toBe("coincide_con_aplicada");
    const pre = JSON.parse(readFileSync(prev, "utf8"));
    expect(post.result.installmentsFingerprint).toBe(pre.installmentsFingerprint);
    expect(post.result.schemaFingerprint).toBe(pre.schemaFingerprint);
    expect(post.result.values).toMatchObject({ objetos_0040: 13, cuotas_marcadas: 0, eventos: 0, columnas_policy_installments: pre.values.columnas_policy_installments + 1 });
  });

  test("post → post (segunda ejecución sin cambios): compatible_sin_confirmar", async () => {
    const path = preMigrationDb();
    expect((await runCli(path, "--commit")).code).toBe(0);
    const prev = join(dir, `prev-2nd-${n}.json`);
    expect((await auditCli(path, "--out", prev)).code).toBe(0);
    expect((await runCli(path, "--commit")).result.summary.alreadyApplied).toBe(true);
    const a = await auditCli(path, "--previous", prev);
    expect(a.code).toBe(0);
    expect(a.result.assessment.verdict).toBe("compatible_sin_confirmar");
  });

  test("después del deploy: marcas válidas sin alertas; un evento de un usuario inexistente se detecta (exit 1)", async () => {
    const path = preMigrationDb();
    expect((await runCli(path, "--commit")).code).toBe(0);
    const db = new Database(path);
    db.run(`INSERT INTO installment_historical_paid_events (id, operation_id, installment_id, policy_id, action, previous_status, new_status, reason, created_by, created_at)
      VALUES (1, 'op-1', 4, 1, 'marcar', 'vencida', 'pagada', 'SYN', 1, 1700000000)`);
    db.run("UPDATE policy_installments SET status = 'pagada', historical_paid_event_id = 1 WHERE id = 4");
    db.close();
    const ok = await auditCli(path);
    expect(ok.code).toBe(0);
    expect(ok.result.values).toMatchObject({ cuotas_marcadas: 1, cuotas_marcadas_importe_cents: 123456, eventos: 1, eventos_marcar: 1 });
    const db2 = new Database(path);
    db2.run(`INSERT INTO installment_historical_paid_events (operation_id, installment_id, policy_id, action, previous_status, new_status, reason, created_by, created_at)
      VALUES ('op-x', 5, 2, 'marcar', 'pendiente', 'pagada', 'SYN', 999, 1700000000)`);
    db2.close();
    const bad = await auditCli(path);
    expect(bad.code).toBe(1);
    expect(bad.result.alerts.map((x: any) => x.key)).toEqual(["eventos_usuario_inexistente"]);
  });

  test("--previous detecta escrituras durante la pausa → discrepancia", async () => {
    const cases: Array<[string, RegExp]> = [
      ["UPDATE policy_installments SET amount = amount + 1 WHERE id = 5", /cuotas_importe_cents/],
      ["UPDATE policy_installments SET notes = 'otra' WHERE id = 6", /dato de cuotas existentes/],
      ["INSERT INTO payments (policy_id, installment_id, amount, payment_method, payment_date, status) VALUES (2, 5, 2000, 'efectivo', '2027-02-01', 'confirmado')", /cobros_pagos_filas/],
    ];
    for (const [sql, expected] of cases) {
      const path = preMigrationDb();
      const prev = join(dir, `prev-disc-${++n}.json`);
      expect((await auditCli(path, "--out", prev)).code).toBe(0);
      const db = new Database(path);
      db.run(sql);
      db.close();
      const a = await auditCli(path, "--previous", prev);
      expect(a.code).toBe(1);
      expect(a.result.assessment.verdict).toBe("discrepancia");
      expect(a.result.assessment.message).toMatch(expected);
    }
  });

  test("--out nunca sobrescribe; archivo inexistente o argumentos inválidos → exit 2", async () => {
    const path = preMigrationDb();
    const out = join(dir, `out-${n}.json`);
    writeFileSync(out, "contenido previo");
    expect((await auditCli(path, "--out", out)).code).toBe(2);
    expect(readFileSync(out, "utf8")).toBe("contenido previo");
    const missing = join(dir, "no-existe-audit.db");
    expect((await auditCli(missing)).code).toBe(2);
    expect(existsSync(missing)).toBe(false);
    expect((await auditCli(path, "--desconocido")).code).toBe(2);
    const bad = join(dir, `bad-${n}.json`);
    writeFileSync(bad, "{no es json");
    expect((await auditCli(path, "--previous", bad)).code).toBe(2);
  });

  test("runAudit0040 y assessAgainstPrevious0040 como funciones devuelven lo mismo que el CLI", async () => {
    const path = preMigrationDb();
    const client = createClient({ url: `file:${path}` });
    try {
      const fn = await runAudit0040(client);
      expect(fn).toEqual((await auditCli(path)).result);
      expect(assessAgainstPrevious0040(fn, fn).verdict).toBe("no_aplicada");
    } finally {
      client.close();
    }
  });
});

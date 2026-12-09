/**
 * Ejecutor (run-0039) y auditor de solo lectura (audit-0039) de la migración
 * 0039, corridos como PROCESO HIJO igual que en la ventana de producción,
 * contra bases libsql de archivo en el directorio temporal del sistema con el
 * esquema REAL anterior a la 0039 (bootstrap del repo sin la 0039) y datos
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
  runMigration0039InTransaction, Migration0039CommitUncertainError, Migration0039ConservationError, targetRejection0039,
} from "../../lib/migrations/run-0039-received-checks-out-of-portfolio";
import { runAudit0039, assessAgainstPrevious0039 } from "../../lib/migrations/audit-0039-received-checks-out-of-portfolio";
import { MIGRATION_0039_COLUMNS } from "../../lib/migrations/apply-0039-received-checks-out-of-portfolio";

const MIGRATIONS = join(import.meta.dir, "..", "..", "lib", "migrations");
const RUNNER = join(MIGRATIONS, "run-0039-received-checks-out-of-portfolio.ts");
const AUDITOR = join(MIGRATIONS, "audit-0039-received-checks-out-of-portfolio.ts");
const WEB_ROOT = join(import.meta.dir, "..", "..", "..");
setDefaultTimeout(30_000);
const dir = mkdtempSync(join(tmpdir(), "run-0039-"));
afterAll(() => { try { rmSync(dir, { recursive: true, force: true }); } catch { /* Windows: archivo aún bloqueado */ } });

// [id, status, amount_cents, custody_verification]
const CHECKS: Array<[number, string, number, string | null]> = [
  [1, "en_cartera", 1000000, "pendiente"],   // histórico A verificar
  [2, "en_cartera", 2505050, "verificado"],  // histórico ya verificado
  [3, "en_cartera", 700000, null],           // recibido después de la 0038
  [4, "entregado_compania", 300000, null],   // entregado en una rendición (check_deliveries)
  [5, "cobrado", 150000, null],
  [6, "rechazado", 90000, null],
  [7, "anulado", 40000, "pendiente"],        // histórico cuyo cobro se anuló después de la 0038
  [8, "en_cartera", 333300, "pendiente"],    // otro histórico A verificar
];
const ALL_CENTS = CHECKS.reduce((s, c) => s + c[2], 0);

let template = "";
beforeAll(async () => {
  template = join(dir, "plantilla-pre-0039.db");
  await buildDisposableSchema(template, { excludeSql: ["0039_received_checks_out_of_portfolio.sql"] });
  const db = new Database(template);
  db.run(`INSERT INTO users (id, name, email, password, role, active) VALUES (1, 'QA', 'qa-0039@test.local', 'x', 'admin', 1)`);
  db.run(`INSERT INTO companies (id, name) VALUES (1, 'QA Compañía')`);
  for (const [id, status, cents, custody] of CHECKS) {
    db.run(
      `INSERT INTO received_checks (id, batch_split_id, check_number, bank_name, drawer_name, due_date, amount_cents, status, notes,
         received_at, delivered_at, created_by, created_at, updated_at, custody_verification, custody_verified_at, custody_verified_by)
       VALUES (?, ?, ?, 'SYN Banco', 'SYN Librador', '2027-08-10', ?, ?, 'nota sintética', 1700000000, ?, 1, 1700000000, 1700000000, ?, ?, ?)`,
      [id, 100 + id, `SYN-${id}`, cents, status, status === "entregado_compania" ? 1700000500 : null,
        custody, custody === "verificado" ? 1700000900 : null, custody === "verificado" ? 1 : null],
    );
  }
  db.run(`INSERT INTO check_deliveries (received_check_id, remittance_id, remittance_number, company_id, company_name, delivered_on, amount_cents, status, created_at)
    VALUES (4, NULL, 51, 1, 'QA Compañía', '2027-07-02', 300000, 'entregado', 1700000500)`);
  db.close();
});

let n = 0;
/** Copia de la plantilla pre-0039 (con cambios opcionales). */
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

/** Lectura directa (solo lectura): columnas, esquema y todas las filas que la 0039 no puede tocar. */
function read(dbPath: string) {
  const db = new Database(dbPath, { readonly: true });
  try {
    const cols = (db.query("PRAGMA table_info(received_checks)").all() as any[]).map((c) => c.name);
    const objects = (db.query("SELECT type, name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name").all() as any[]).map((r) => `${r.type}:${r.name}`);
    const checks = db.query("SELECT * FROM received_checks ORDER BY id").all() as any[];
    const deliveries = db.query("SELECT * FROM check_deliveries ORDER BY id").all() as any[];
    return { cols, objects, checks, deliveries };
  } finally {
    db.close();
  }
}
const withoutNew = (checks: any[]) => checks.map(({ out_of_portfolio_at, out_of_portfolio_by, ...rest }) => rest);

// ─── Ejecutor ───────────────────────────────────────────────────────────────

describe("run-0039 — ensayo (escribe y revierte) y destinos", () => {
  test("ensayo contra un SQLite temporal: valida todo, revierte y no deja nada escrito", async () => {
    const path = preMigrationDb();
    const before = read(path);
    const r = await runCli(path);
    expect(r.code).toBe(0);
    expect(r.result).toMatchObject({
      mode: "dry-run", outcome: "rolled_back",
      summary: { alreadyApplied: false, columnsAdded: ["out_of_portfolio_at", "out_of_portfolio_by"], checksBefore: 8, checksAfter: 8 },
      conservation: { columns0039DefinitionOk: true, newColumnsNonNull: 0, changedKeys: [] },
    });
    expect(read(path)).toEqual(before);
    expect(r.stdout).toMatch(/ensayo \(escribe y revierte\)/);
    expect(r.stdout).not.toContain(dir);
    expect(r.stdout + r.stderr).not.toContain("token-sintetico-no-usar");
  });

  test("el ensayo rechaza URL remotas sin conectar; inexistente y dev.db se rechazan en ambos modos sin tocarlos", async () => {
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
    for (const args of [[], ["--commit"]]) {
      expect((await runCli(missing, ...args)).code).toBe(2);
      const r = await runCli(devCopy, ...args);
      expect(r.code).toBe(2);
      expect(r.result.error).toMatch(/nunca se ejecuta contra dev\.db/);
      expect(r.stdout).not.toMatch(/Migración 0039 — destino/);
    }
    expect(existsSync(missing)).toBe(false);
    expect(bytes(devCopy)).toBe(devBytes);
  });

  test("un archivo fuera del directorio temporal se rechaza en ambos modos sin modificarlo", async () => {
    const childTmp = join(dir, `tmp-hijo-${++n}`);
    mkdirSync(childTmp);
    const outside = preMigrationDb();
    const before = bytes(outside);
    for (const args of [["--commit"], []]) {
      const r = await cliWithEnv(RUNNER, `file:${outside}`, { TEMP: childTmp, TMP: childTmp, TMPDIR: childTmp }, ...args);
      expect(r.code).toBe(2);
      expect(r.result.error).toMatch(/solo se admite dentro del directorio temporal/);
    }
    expect(bytes(outside)).toBe(before);
  });

  test("targetRejection0039: reglas exactas por modo y destino", () => {
    const tempRoot = join(dir, `raiz-${++n}`);
    mkdirSync(tempRoot);
    const inside = join(tempRoot, "base.db");
    writeFileSync(inside, "");
    for (const commit of [true, false]) {
      expect(targetRejection0039(`file:${inside}`, commit, tempRoot)).toBeNull();
      expect(targetRejection0039(`file:${join(tempRoot, "dev.db")}`, commit, tempRoot)).toMatch(/dev\.db/);
      expect(targetRejection0039(`file:${join(tempRoot, "no-existe.db")}`, commit, tempRoot)).toMatch(/no existe/);
    }
    expect(targetRejection0039("libsql://ejemplo.invalid", true, tempRoot)).toBeNull();
    expect(targetRejection0039("libsql://ejemplo.invalid", false, tempRoot)).toMatch(/nunca contra una base remota/);
  });
});

describe("run-0039 --commit — primera aplicación, segunda ejecución y esquema parcial", () => {
  test("primera aplicación: solo agrega las 2 columnas, en NULL; ninguna fila, estado, importe ni entrega cambia", async () => {
    const path = preMigrationDb();
    const before = read(path);
    const r = await runCli(path, "--commit");
    expect(r.code).toBe(0);
    expect(r.result).toMatchObject({
      mode: "commit", outcome: "committed",
      summary: { alreadyApplied: false, columnsAdded: ["out_of_portfolio_at", "out_of_portfolio_by"], checksBefore: 8, checksAfter: 8, markedOutOfPortfolio: 0 },
      conservation: { columns0039DefinitionOk: true, newColumnsNonNull: 0, changedKeys: [] },
    });
    const c = r.result.conservation;
    expect(c.schemaFingerprintAfter).toBe(c.schemaFingerprintBefore);
    expect(c.checksFingerprintAfter).toBe(c.checksFingerprintBefore);
    expect(c.valuesBefore).toMatchObject({ cheques_total: 8, cheques_importe_cents: ALL_CENTS, custodia_pendiente: 3, entregas_filas: 1 });

    const after = read(path);
    expect(after.cols).toEqual([...before.cols, "out_of_portfolio_at", "out_of_portfolio_by"]);
    expect(after.objects).toEqual(before.objects);
    expect(withoutNew(after.checks)).toEqual(before.checks);
    expect(after.checks.every((x) => x.out_of_portfolio_at === null && x.out_of_portfolio_by === null)).toBe(true);
    expect(after.deliveries).toEqual(before.deliveries);
  });

  test("segunda ejecución (con un cheque ya marcado después del deploy): alreadyApplied y no cambia nada", async () => {
    const path = preMigrationDb();
    expect((await runCli(path, "--commit")).code).toBe(0);
    const db = new Database(path);
    db.run("UPDATE received_checks SET out_of_portfolio_at = 1700003000, out_of_portfolio_by = 1, updated_at = 1700003000 WHERE id = 8");
    db.close();
    const between = read(path);
    const r = await runCli(path, "--commit");
    expect(r.code).toBe(0);
    expect(r.result).toMatchObject({ outcome: "committed", summary: { alreadyApplied: true, columnsAdded: [], markedOutOfPortfolio: 1 }, conservation: { changedKeys: [] } });
    expect(read(path)).toEqual(between);
  });

  test("esquema parcial (una sola columna): exit 1 y no se escribe nada", async () => {
    for (const ddl of [MIGRATION_0039_COLUMNS[0]!.ddl, MIGRATION_0039_COLUMNS[1]!.ddl]) {
      const path = preMigrationDb((db) => db.run(ddl));
      const before = read(path);
      const r = await runCli(path, "--commit");
      expect(r.code).toBe(1);
      expect(r.result).toMatchObject({ mode: "commit", outcome: "aborted" });
      expect(r.result.error).toMatch(/aplicada a medias/);
      expect(read(path)).toEqual(before);
    }
  });

  test("sin la 0038 aplicada: exit 1 sin escribir", async () => {
    const path = join(dir, `sin-0038-${++n}.db`);
    const db = new Database(path);
    db.run("CREATE TABLE received_checks (id INTEGER PRIMARY KEY, status TEXT, amount_cents INTEGER)");
    db.close();
    const r = await runCli(path, "--commit");
    expect(r.code).toBe(1);
    expect(read2cols(path)).toEqual(["id", "status", "amount_cents"]);
  });
});
function read2cols(p: string) {
  const db = new Database(p, { readonly: true });
  try { return (db.query("PRAGMA table_info(received_checks)").all() as any[]).map((c) => c.name); } finally { db.close(); }
}

describe("run-0039 — controles antes del COMMIT y resultado incierto", () => {
  /** Cliente libsql real que, después del ALTER de out_of_portfolio_by, ejecuta SQL extra dentro de la transacción. */
  function clientTampering(path: string, extraSql: string) {
    const real = createClient({ url: `file:${path}` });
    const wrapped = {
      async transaction(mode: "write") {
        const tx = await real.transaction(mode);
        return {
          async execute(stmt: any) {
            const rs = await tx.execute(stmt);
            if (stmt.sql === MIGRATION_0039_COLUMNS[1]!.ddl) await tx.execute(extraSql);
            return rs;
          },
          rollback: () => tx.rollback(), close: () => tx.close(), commit: () => tx.commit(),
        };
      },
      close: () => real.close(),
    };
    return { client: wrapped as any, real };
  }

  test("cualquier cambio fuera de las 2 columnas nuevas revierte TODO (ni siquiera quedan las columnas)", async () => {
    // [SQL extra, mensaje esperado, ¿lo frena el control de conservación del ejecutor? (si no, lo frena antes el aplicador)]
    const cases: Array<[string, RegExp, boolean]> = [
      ["UPDATE received_checks SET amount_cents = amount_cents + 1 WHERE id = 5", /algún cheque existente cambió/, true],
      ["UPDATE received_checks SET status = 'anulado' WHERE id = 6", /algún cheque existente cambió/, true],
      ["UPDATE received_checks SET custody_verification = 'verificado' WHERE id = 1", /algún cheque existente cambió/, true],
      // Columnas nuevas cargadas: la primera barrera es el control propio del aplicador.
      ["UPDATE received_checks SET out_of_portfolio_at = 1, out_of_portfolio_by = 1 WHERE id = 1", /marcados fuera de cartera=1/, false],
      ["INSERT INTO check_deliveries (received_check_id, remittance_number, company_id, company_name, delivered_on, amount_cents, status, created_at) VALUES (5, 52, 1, 'QA', '2027-07-03', 150000, 'devuelto', 1)", /entregas_filas/, true],
      ["CREATE INDEX idx_extra_0039 ON received_checks(out_of_portfolio_at)", /el esquema cambió/, true],
    ];
    for (const [extra, expected, conservation] of cases) {
      const path = preMigrationDb();
      const before = read(path);
      const { client, real } = clientTampering(path, extra);
      let err: unknown = null;
      try { await runMigration0039InTransaction(client, { commit: true }); } catch (e) { err = e; }
      real.close();
      expect(err).toBeInstanceOf(Error);
      if (conservation) expect(err).toBeInstanceOf(Migration0039ConservationError);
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

  test("COMMIT incierto: el ejecutor no sabe; el auditor con --previous dice no_aplicada o coincide_con_aplicada", async () => {
    for (const when of ["before", "after"] as const) {
      const path = preMigrationDb();
      const prev = join(dir, `prev-${when}-${n}.json`);
      expect((await auditCli(path, "--out", prev)).code).toBe(0);
      const { client, real } = clientWithFailingCommit(path, when);
      let err: unknown = null;
      try { await runMigration0039InTransaction(client, { commit: true }); } catch (e) { err = e; }
      real.close();
      expect(err).toBeInstanceOf(Migration0039CommitUncertainError);
      expect(String((err as Error).message)).toMatch(/Resultado incierto.*Mantené la pausa de escrituras y no reintentes.*--previous/);
      const a = await auditCli(path, "--previous", prev);
      expect(a.code).toBe(0);
      expect(a.result.assessment.verdict).toBe(when === "before" ? "no_aplicada" : "coincide_con_aplicada");
      expect(a.result.assessment.message).toMatch(/Mantené la pausa/);
    }
  });
});

// ─── Auditor de solo lectura ────────────────────────────────────────────────

describe("audit-0039 — solo lectura", () => {
  test("antes de migrar: fase pre, totales y sin alertas; no modifica el archivo ni muestra datos de cheques", async () => {
    const path = preMigrationDb();
    const before = bytes(path);
    const r = await auditCli(path);
    expect(r.code).toBe(0);
    expect(r.result.phase).toBe("pre");
    expect(r.result.alerts).toEqual([]);
    expect(r.result.values).toMatchObject({
      columnas_0039: 0, cheques_total: 8, cheques_importe_cents: ALL_CENTS, cheques_en_cartera: 4, cheques_entregado_compania: 1,
      cheques_cobrado: 1, cheques_rechazado: 1, cheques_anulado: 1, custodia_pendiente: 3, custodia_verificado: 1, custodia_sin_marca: 4,
      entregas_filas: 1, entregas_importe_cents: 300000,
    });
    expect(r.result.values.fuera_de_cartera).toBeUndefined();
    expect(bytes(path)).toBe(before);
    expect(r.stdout).toMatch(/solo lectura/);
    expect(r.stdout + r.stderr).not.toContain("token-sintetico-no-usar");
    expect(r.stdout).not.toMatch(/SYN-|SYN Banco|SYN Librador|nota sintética/);
  });

  test("pre → post con --previous: coincide_con_aplicada; mismas huellas y totales; columnas en NULL", async () => {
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
    expect(post.result.checksFingerprint).toBe(pre.checksFingerprint);
    expect(post.result.schemaFingerprint).toBe(pre.schemaFingerprint);
    expect(post.result.values.columnas_received_checks).toBe(pre.values.columnas_received_checks + 2);
    expect(post.result.values).toMatchObject({ columnas_0039: 2, columnas_0039_no_nulas: 0, fuera_de_cartera: 0 });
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

  test("esquema parcial: fase parcial con alerta (exit 1)", async () => {
    const path = preMigrationDb((db) => db.run(MIGRATION_0039_COLUMNS[0]!.ddl));
    const r = await auditCli(path);
    expect(r.code).toBe(1);
    expect(r.result.phase).toBe("parcial");
    expect(r.result.alerts.map((x: any) => x.key)).toEqual(["columnas_0039"]);
  });

  test("después del deploy detecta marcas inconsistentes (exit 1)", async () => {
    const path = preMigrationDb();
    expect((await runCli(path, "--commit")).code).toBe(0);
    const db = new Database(path);
    db.run("UPDATE received_checks SET out_of_portfolio_at = 1 WHERE id = 1");                             // sin usuario
    db.run("UPDATE received_checks SET out_of_portfolio_at = 1, out_of_portfolio_by = 1 WHERE id = 2");    // verificado, no histórico pendiente
    db.run("UPDATE received_checks SET out_of_portfolio_at = 1, out_of_portfolio_by = 999 WHERE id = 8"); // usuario inexistente
    db.close();
    const r = await auditCli(path);
    expect(r.code).toBe(1);
    expect(r.result.alerts.map((x: any) => x.key).sort()).toEqual([
      "fuera_de_cartera_marca_incompleta", "fuera_de_cartera_no_historico", "fuera_de_cartera_usuario_inexistente",
    ]);
  });

  test("--previous detecta escrituras durante la pausa → discrepancia", async () => {
    const cases: Array<[string, RegExp]> = [
      ["UPDATE received_checks SET amount_cents = amount_cents + 100 WHERE id = 5", /cheques_importe_cents/],
      ["UPDATE received_checks SET notes = 'otra' WHERE id = 3", /dato de cheques existentes/],
      ["INSERT INTO check_deliveries (received_check_id, remittance_number, company_id, company_name, delivered_on, amount_cents, status, created_at) VALUES (5, 52, 1, 'QA', '2027-07-03', 150000, 'devuelto', 1)", /entregas_filas/],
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

  test("runAudit0039 y assessAgainstPrevious0039 como funciones devuelven lo mismo que el CLI", async () => {
    const path = preMigrationDb();
    const client = createClient({ url: `file:${path}` });
    try {
      const fn = await runAudit0039(client);
      expect(fn).toEqual((await auditCli(path)).result);
      expect(assessAgainstPrevious0039(fn, fn).verdict).toBe("no_aplicada");
    } finally {
      client.close();
    }
  });
});

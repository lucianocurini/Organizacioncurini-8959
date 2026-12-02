/**
 * Ejecutor (run-0038) y auditor de solo lectura (audit-0038) de la migración
 * 0038, corridos como PROCESO HIJO igual que en el deploy, contra bases
 * libsql de archivo en el directorio temporal del sistema con un esquema
 * pre-0038 mínimo y datos 100% sintéticos. Nunca el dev.db real ni Turso:
 * - destinos locales (file:): en el ensayo Y con --commit, solo un archivo
 *   existente dentro del directorio temporal, nunca un dev.db (acá se usan
 *   copias sintéticas llamadas dev.db, dentro del temporal);
 * - URL remotas: el rechazo antes de conectar es del ENSAYO. Con --commit una
 *   URL remota se acepta (es el modo para la base real), así que ninguna
 *   prueba la usa: no hay tráfico de red.
 */
import { test, expect, describe, afterAll, setDefaultTimeout } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync, mkdirSync, copyFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { createClient } from "@libsql/client";
import {
  runMigration0038InTransaction, Migration0038CommitUncertainError, Migration0038ConservationError, targetRejection0038,
} from "../../lib/migrations/run-0038-received-checks-custody";
import { runAudit0038, assessUncertainCommit0038 } from "../../lib/migrations/audit-0038-received-checks-custody";
import { MIGRATION_0038_BACKFILL_SQL } from "../../lib/migrations/apply-0038-received-checks-custody";

const MIGRATIONS = join(import.meta.dir, "..", "..", "lib", "migrations");
const RUNNER = join(MIGRATIONS, "run-0038-received-checks-custody.ts");
const AUDITOR = join(MIGRATIONS, "audit-0038-received-checks-custody.ts");
const WEB_ROOT = join(import.meta.dir, "..", "..", "..");
// Cada prueba lanza varios procesos bun (ejecutor y auditor reales): el límite
// de 5 s por defecto queda corto en una máquina cargada.
setDefaultTimeout(30_000);
const dir = mkdtempSync(join(tmpdir(), "run-0038-"));
afterAll(() => { try { rmSync(dir, { recursive: true, force: true }); } catch { /* Windows: archivo aún bloqueado */ } });

// Cheques sintéticos: [id, status, amount_cents]. Tres en cartera, el resto fuera.
const CHECKS: Array<[number, string, number]> = [
  [1, "en_cartera", 1000000], [2, "en_cartera", 2505050], [3, "en_cartera", 700000],
  [4, "entregado_compania", 300000], [5, "cobrado", 150000], [6, "rechazado", 90000], [7, "anulado", 40000],
];
const EN_CARTERA_CENTS = 1000000 + 2505050 + 700000;
const ALL_CENTS = CHECKS.reduce((s, c) => s + c[2], 0);

let n = 0;
/** Base con la forma real anterior a la 0038 (received_checks de la 0028) y rendiciones viejas que mencionan cheques. */
function preMigrationDb(extra?: (db: Database) => void): string {
  const path = join(dir, `db-${++n}.db`);
  const db = new Database(path);
  db.run("PRAGMA foreign_keys=ON");
  db.run(`CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT)`);
  db.run(`CREATE TABLE companies (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL)`);
  db.run(`CREATE TABLE remittances (id INTEGER PRIMARY KEY AUTOINCREMENT, date TEXT NOT NULL)`);
  db.run(`CREATE TABLE received_checks (
    id INTEGER PRIMARY KEY AUTOINCREMENT, batch_split_id INTEGER, payment_split_id INTEGER,
    check_number TEXT NOT NULL, bank_name TEXT NOT NULL, bank_code TEXT, drawer_name TEXT, drawer_document TEXT,
    issue_date TEXT, due_date TEXT NOT NULL, amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
    currency TEXT NOT NULL DEFAULT 'ARS',
    status TEXT NOT NULL DEFAULT 'en_cartera' CHECK (status IN ('en_cartera', 'entregado_compania', 'cobrado', 'rechazado', 'anulado')),
    notes TEXT, received_at INTEGER NOT NULL, delivered_at INTEGER, cleared_at INTEGER, rejected_at INTEGER, cancelled_at INTEGER,
    created_by INTEGER REFERENCES users(id), created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
    CHECK ((batch_split_id IS NOT NULL) + (payment_split_id IS NOT NULL) = 1)
  )`);
  db.run(`CREATE TABLE remittance_allocations (id INTEGER PRIMARY KEY AUTOINCREMENT, remittance_id INTEGER NOT NULL REFERENCES remittances(id),
    received_check_id INTEGER REFERENCES received_checks(id), method TEXT NOT NULL, amount_cents INTEGER NOT NULL)`);
  db.run(`INSERT INTO users (id, name) VALUES (1, 'QA')`);
  db.run(`INSERT INTO companies (id, name) VALUES (1, 'QA Compañía')`);
  for (const [id, status, cents] of CHECKS) {
    db.run(
      `INSERT INTO received_checks (id, batch_split_id, check_number, bank_name, drawer_name, due_date, amount_cents, status, notes,
         received_at, delivered_at, created_by, created_at, updated_at)
       VALUES (?, ?, ?, 'SYN Banco', 'SYN Librador', '2027-08-10', ?, ?, 'nota sintética', 1700000000, ?, 1, 1700000000, 1700000000)`,
      [id, 100 + id, `SYN-${id}`, cents, status, status === "entregado_compania" ? 1700000500 : null],
    );
  }
  // Rendiciones viejas: dos cheques en cartera y el entregado figuran como origen del dinero (no son entregas).
  db.run(`INSERT INTO remittances (id, date) VALUES (50, '2027-07-01'), (51, '2027-07-02')`);
  db.run(`INSERT INTO remittance_allocations (remittance_id, received_check_id, method, amount_cents) VALUES
    (50, 1, 'cheque', 1000000), (50, 2, 'cheque', 2505050), (51, 4, 'cheque', 300000)`);
  extra?.(db);
  db.close();
  return path;
}

async function cli(script: string, url: string, ...args: string[]) {
  // Igual que en el procedimiento: --no-env-file, nunca se cargan .env.
  return cliWithEnv(script, url, {}, ...args);
}
/** Igual que cli(), con variables de entorno extra para el proceso hijo (p. ej. su directorio temporal). */
async function cliWithEnv(script: string, url: string, extraEnv: Record<string, string>, ...args: string[]) {
  const proc = Bun.spawn([process.execPath, "--no-env-file", script, ...args], {
    cwd: WEB_ROOT, stdout: "pipe", stderr: "pipe",
    env: { ...process.env, ...extraEnv, DATABASE_URL: url, DATABASE_AUTH_TOKEN: "token-sintetico-no-usar" },
  });
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  const line = stdout.split(/\r?\n/).find((l) => l.startsWith("RESULT_JSON:"));
  return { code, stdout, stderr, result: line ? JSON.parse(line.slice("RESULT_JSON:".length)) : null };
}
const runCli = (path: string, ...args: string[]) => cli(RUNNER, `file:${path}`, ...args);
const auditCli = (path: string, ...args: string[]) => cli(AUDITOR, `file:${path}`, ...args);

/** Lectura directa del archivo (solo lectura): objetos de la 0038 y todas las filas de cheques. */
function read(dbPath: string) {
  const db = new Database(dbPath, { readonly: true });
  try {
    const cols = (db.query("PRAGMA table_info(received_checks)").all() as any[]).map((c) => c.name);
    const objects = (db.query("SELECT name FROM sqlite_master WHERE name IN ('check_deliveries', 'ux_check_deliveries_active_check', 'idx_check_deliveries_remittance_id') ORDER BY name").all() as any[]).map((r) => r.name);
    const checks = db.query("SELECT * FROM received_checks ORDER BY id").all() as any[];
    const deliveries = objects.includes("check_deliveries") ? (db.query("SELECT COUNT(*) AS c FROM check_deliveries").get() as any).c : null;
    return { cols, objects, checks, deliveries };
  } finally {
    db.close();
  }
}
/** Filas de cheques sin las columnas nuevas: lo que la migración nunca puede cambiar. */
const preColumns = (checks: any[]) => checks.map(({ custody_verification, custody_verified_at, custody_verified_by, ...rest }) => rest);
const custodyById = (checks: any[]) => Object.fromEntries(checks.map((c) => [c.id, c.custody_verification]));

// ─── Ejecutor ───────────────────────────────────────────────────────────────

describe("run-0038 — ensayo (escribe y revierte): solo SQLite temporal", () => {
  test("contra un SQLite temporal: calcula el resumen, revierte y no deja nada escrito", async () => {
    const path = preMigrationDb();
    const before = read(path);
    const r = await runCli(path);
    expect(r.code).toBe(0);
    expect(r.result).toMatchObject({ mode: "dry-run", outcome: "rolled_back", summary: { markedPending: 3, enCarteraBefore: 3, checksBefore: 7, checksAfter: 7 } });
    expect(read(path)).toEqual(before);
    expect(r.stdout).toMatch(/ensayo \(escribe y revierte\)/);
    expect(r.stdout).not.toContain(dir);
    expect(r.stdout + r.stderr).not.toContain("token-sintetico-no-usar");
  });

  test("el ensayo rechaza URL remotas sin conectar (exit 2); con --commit se aceptarían, por eso no se prueban acá", async () => {
    for (const url of ["libsql://ejemplo.invalid", "https://ejemplo.invalid", "wss://ejemplo.invalid"]) {
      const r = await cli(RUNNER, url);
      expect(r.code).toBe(2);
      expect(r.result).toMatchObject({ mode: "dry-run", outcome: "refused" });
      expect(r.result.error).toMatch(/nunca contra una base remota/);
      expect(r.stdout).not.toContain("ejemplo.invalid");
    }
  });

  test("un archivo inexistente se rechaza en ambos modos y no se crea", async () => {
    const missing = join(dir, "no-existe.db");
    for (const args of [[], ["--commit"]]) {
      const r = await runCli(missing, ...args);
      expect(r.code).toBe(2);
      expect(r.result.outcome).toBe("refused");
      expect(existsSync(missing)).toBe(false);
    }
  });
});

describe("run-0038 — destinos locales: mismas restricciones en el ensayo y con --commit", () => {
  const bytes = (p: string) => Bun.hash(readFileSync(p));
  /** Copia sintética de una base pre-0038 en una subcarpeta nueva, con el nombre pedido. */
  function copyAs(fileName: string): string {
    const sub = join(dir, `sub-${++n}`);
    mkdirSync(sub);
    const target = join(sub, fileName);
    copyFileSync(preMigrationDb(), target);
    return target;
  }

  test("--commit rechaza un dev.db (copia sintética dentro del temporal) sin abrirlo ni modificarlo, igual que el ensayo", async () => {
    for (const name of ["dev.db", "DEV.db"]) {
      const devCopy = copyAs(name);
      const before = bytes(devCopy);
      for (const args of [["--commit"], []]) {
        const r = await runCli(devCopy, ...args);
        expect(r.code).toBe(2);
        expect(r.result).toMatchObject({ mode: args.length ? "commit" : "dry-run", outcome: "refused" });
        expect(r.result.error).toMatch(/nunca se ejecuta contra dev\.db/);
        expect(r.stdout).not.toMatch(/Migración 0038 — destino/); // rechazado antes de crear el cliente
      }
      expect(bytes(devCopy)).toBe(before);
      expect(read(devCopy).objects).toEqual([]);
    }
  });

  test("--commit rechaza un archivo fuera del directorio temporal sin modificarlo; dentro del temporal sí migra", async () => {
    // El hijo usa como directorio temporal una subcarpeta: la base de `dir`
    // queda FUERA de su temporal sin crear nada fuera del temporal real.
    const childTmp = join(dir, `tmp-hijo-${++n}`);
    mkdirSync(childTmp);
    const childEnv = { TEMP: childTmp, TMP: childTmp, TMPDIR: childTmp };

    const outside = preMigrationDb();
    const before = bytes(outside);
    for (const args of [["--commit"], []]) {
      const r = await cliWithEnv(RUNNER, `file:${outside}`, childEnv, ...args);
      expect(r.code).toBe(2);
      expect(r.result).toMatchObject({ mode: args.length ? "commit" : "dry-run", outcome: "refused" });
      expect(r.result.error).toMatch(/solo se admite dentro del directorio temporal/);
      expect(r.stdout).not.toMatch(/Migración 0038 — destino/);
    }
    expect(bytes(outside)).toBe(before);
    expect(read(outside).objects).toEqual([]);

    const inside = join(childTmp, "descartable.db");
    copyFileSync(preMigrationDb(), inside);
    const ok = await cliWithEnv(RUNNER, `file:${inside}`, childEnv, "--commit");
    expect(ok.code).toBe(0);
    expect(ok.result).toMatchObject({ mode: "commit", outcome: "committed", summary: { markedPending: 3, alreadyApplied: false } });
    expect(read(inside).objects).toEqual(["check_deliveries", "idx_check_deliveries_remittance_id", "ux_check_deliveries_active_check"]);
  });

  test("targetRejection0038: reglas exactas por modo y destino", () => {
    const tempRoot = join(dir, `raiz-${++n}`);
    mkdirSync(tempRoot);
    const inside = join(tempRoot, "base.db");
    writeFileSync(inside, "");
    const outside = join(dir, `fuera-${n}.db`);
    writeFileSync(outside, "");
    for (const commit of [true, false]) {
      expect(targetRejection0038(`file:${inside}`, commit, tempRoot)).toBeNull();
      expect(targetRejection0038(`file:${outside}`, commit, tempRoot)).toMatch(/dentro del directorio temporal/);
      expect(targetRejection0038(`file:${join(tempRoot, "no-existe.db")}`, commit, tempRoot)).toMatch(/no existe/);
      expect(targetRejection0038(`file:${join(tempRoot, "dev.db")}`, commit, tempRoot)).toMatch(/nunca se ejecuta contra dev\.db/);
    }
    // URL remota: solo con --commit (base real); el ensayo la rechaza.
    expect(targetRejection0038("libsql://ejemplo.invalid", true, tempRoot)).toBeNull();
    expect(targetRejection0038("libsql://ejemplo.invalid", false, tempRoot)).toMatch(/nunca contra una base remota/);
  });
});

describe("run-0038 --commit — conserva los cheques, marca A verificar y no inventa entregas", () => {
  test("primera ejecución: estados e importes intactos; solo los 3 en cartera quedan A verificar; ninguna entrega", async () => {
    const path = preMigrationDb();
    const before = read(path);
    const r = await runCli(path, "--commit");
    expect(r.code).toBe(0);
    expect(r.result).toMatchObject({
      mode: "commit", outcome: "committed",
      summary: { alreadyApplied: false, checkDeliveriesTableCreated: true, markedPending: 3, enCarteraBefore: 3, checksBefore: 7, checksAfter: 7 },
      conservation: { amountCentsBefore: ALL_CENTS, amountCentsAfter: ALL_CENTS, pendingOutsideCartera: 0, deliveriesAfter: 0 },
    });
    expect(r.result.conservation.checksFingerprintAfter).toBe(r.result.conservation.checksFingerprintBefore);
    expect(r.result.conservation.byStatusAfter).toEqual(r.result.conservation.byStatusBefore);

    const after = read(path);
    expect(preColumns(after.checks)).toEqual(before.checks); // estados, importes y demás datos: idénticos
    expect(custodyById(after.checks)).toEqual({ 1: "pendiente", 2: "pendiente", 3: "pendiente", 4: null, 5: null, 6: null, 7: null });
    expect(after.checks.every((c) => c.custody_verified_at === null && c.custody_verified_by === null)).toBe(true);
    expect(after.objects).toEqual(["check_deliveries", "idx_check_deliveries_remittance_id", "ux_check_deliveries_active_check"]);
    expect(after.deliveries).toBe(0); // ni las rendiciones viejas ni el cheque ya entregado generan entregas
  });

  test("segunda ejecución con un cheque nuevo recibido en el medio (y uno verificado): no cambia nada", async () => {
    const path = preMigrationDb();
    expect((await runCli(path, "--commit")).code).toBe(0);
    // Entre ambas ejecuciones: entra un cheque nuevo (sin marca) y se verifica uno histórico.
    const db = new Database(path);
    db.run(`INSERT INTO received_checks (id, batch_split_id, check_number, bank_name, due_date, amount_cents, status, received_at, created_at, updated_at)
      VALUES (8, 108, 'SYN-8', 'SYN Banco', '2027-09-01', 555500, 'en_cartera', 1700001000, 1700001000, 1700001000)`);
    db.run(`UPDATE received_checks SET custody_verification = 'verificado', custody_verified_at = 1700002000, custody_verified_by = 1 WHERE id = 2`);
    db.close();
    const between = read(path);

    const r = await runCli(path, "--commit");
    expect(r.code).toBe(0);
    expect(r.result).toMatchObject({
      outcome: "committed",
      summary: { alreadyApplied: true, columnsAdded: [], checkDeliveriesTableCreated: false, markedPending: 0, checksBefore: 8, checksAfter: 8 },
      conservation: { deliveriesAfter: 0 },
    });
    const after = read(path);
    expect(after).toEqual(between); // ni una fila distinta, columnas nuevas incluidas
    expect(custodyById(after.checks)[8]).toBeNull(); // el cheque nuevo NO queda A verificar
    expect(custodyById(after.checks)[2]).toBe("verificado"); // el verificado no vuelve a pendiente
  });

  test("aplicada a medias: exit 1 y no se escribe nada (ni la tabla ni las otras columnas)", async () => {
    const path = preMigrationDb((db) => db.run("ALTER TABLE received_checks ADD COLUMN custody_verified_at INTEGER"));
    const before = read(path);
    const r = await runCli(path, "--commit");
    expect(r.code).toBe(1);
    expect(r.result).toMatchObject({ mode: "commit", outcome: "aborted" });
    expect(r.result.error).toMatch(/aplicada a medias/);
    expect(read(path)).toEqual(before);
  });
});

describe("run-0038 — controles antes del COMMIT y resultado incierto", () => {
  /** Cliente libsql real que intercepta el backfill para simular un error de la migración. */
  function clientTampering(path: string, extraSql: string) {
    const real = createClient({ url: `file:${path}` });
    const wrapped = {
      async transaction(mode: "write") {
        const tx = await real.transaction(mode);
        return {
          async execute(stmt: any) {
            const rs = await tx.execute(stmt);
            if (stmt.sql === MIGRATION_0038_BACKFILL_SQL) await tx.execute(extraSql);
            return rs;
          },
          rollback: () => tx.rollback(), close: () => tx.close(), commit: () => tx.commit(),
        };
      },
      close: () => real.close(),
    };
    return { client: wrapped as any, real };
  }

  test("si un cheque cambiara de importe o estado durante la migración, se revierte TODO", async () => {
    for (const extra of [
      "UPDATE received_checks SET amount_cents = amount_cents + 1 WHERE id = 5",
      "UPDATE received_checks SET status = 'anulado' WHERE id = 6",
    ]) {
      const path = preMigrationDb();
      const before = read(path);
      const { client, real } = clientTampering(path, extra);
      let err: unknown = null;
      try { await runMigration0038InTransaction(client, { commit: true }); } catch (e) { err = e; }
      real.close();
      expect(err).toBeInstanceOf(Migration0038ConservationError);
      expect(String((err as Error).message)).toMatch(/algún cheque existente cambió/);
      expect(read(path)).toEqual(before);
    }
  });

  test("si apareciera una entrega durante la migración, se revierte TODO", async () => {
    const path = preMigrationDb();
    const before = read(path);
    const { client, real } = clientTampering(path,
      "INSERT INTO check_deliveries (received_check_id, remittance_number, company_id, company_name, delivered_on, amount_cents, created_at) VALUES (4, 51, 1, 'QA', '2027-07-02', 300000, 1)");
    let err: unknown = null;
    try { await runMigration0038InTransaction(client, { commit: true }); } catch (e) { err = e; }
    real.close();
    expect(err).toBeInstanceOf(Migration0038ConservationError);
    expect(String((err as Error).message)).toMatch(/la migración nunca crea entregas/);
    expect(read(path)).toEqual(before);
  });

  /** Cliente libsql real cuyo commit falla: antes de confirmar (no aplicado) o después (aplicado). */
  function clientWithFailingCommit(path: string, when: "before" | "after") {
    const real = createClient({ url: `file:${path}` });
    const wrapped = {
      async transaction(mode: "write") {
        const tx = await real.transaction(mode);
        return {
          execute: (stmt: any) => tx.execute(stmt),
          rollback: () => tx.rollback(),
          close: () => tx.close(),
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
      try { await runMigration0038InTransaction(client, { commit: true }); } catch (e) { err = e; }
      real.close();
      expect(err).toBeInstanceOf(Migration0038CommitUncertainError);
      expect(String((err as Error).message)).toMatch(/Resultado incierto.*Mantené la pausa de escrituras y no reintentes.*--previous/);
      expect((err as Migration0038CommitUncertainError).summary.markedPending).toBe(3);
      const a = await auditCli(path, "--previous", prev);
      expect(a.code).toBe(0);
      expect(a.result.assessment.verdict).toBe(when === "before" ? "no_aplicada" : "coincide_con_aplicada");
      expect(a.result.assessment.message).toMatch(/Mantené la pausa/);
    }
  });
});

// ─── Auditor de solo lectura ────────────────────────────────────────────────

describe("audit-0038 — solo lectura", () => {
  const bytes = (p: string) => Bun.hash(readFileSync(p));

  test("antes de migrar: fase pre, A verificar a marcar y totales; sin alertas y sin modificar el archivo", async () => {
    const path = preMigrationDb();
    const before = bytes(path);
    const r = await auditCli(path);
    expect(r.code).toBe(0);
    expect(r.result.phase).toBe("pre");
    expect(r.result.alerts).toEqual([]);
    expect(r.result.values).toMatchObject({
      columnas_0038: 0, tabla_entregas_existe: 0, indices_entregas: 0, cheques_total: 7, cheques_importe_cents: ALL_CENTS,
      cheques_en_cartera: 3, cheques_en_cartera_importe_cents: EN_CARTERA_CENTS, a_marcar_a_verificar: 3,
      cheques_entregado_compania: 1, cheques_cobrado: 1, cheques_rechazado: 1, cheques_anulado: 1, cheques_en_rendiciones_historicas: 3,
    });
    expect(bytes(path)).toBe(before);
    expect(r.stdout).toMatch(/solo lectura/);
    expect(r.stdout + r.stderr).not.toContain("token-sintetico-no-usar");
    expect(r.stdout).not.toMatch(/SYN-|SYN Banco|SYN Librador/); // solo conteos e importes agregados
  });

  test("después de migrar: fase post; mismos totales que antes; 3 A verificar por el importe en cartera; 0 entregas", async () => {
    const path = preMigrationDb();
    const pre = (await auditCli(path)).result;
    expect((await runCli(path, "--commit")).code).toBe(0);
    const post = await auditCli(path);
    expect(post.code).toBe(0);
    expect(post.result.phase).toBe("post");
    expect(post.result.alerts).toEqual([]);
    for (const k of ["cheques_total", "cheques_importe_cents", "cheques_en_cartera", "cheques_entregado_compania", "cheques_cobrado", "cheques_rechazado", "cheques_anulado"]) {
      expect(post.result.values[k]).toBe(pre.values[k]);
    }
    expect(post.result.values).toMatchObject({
      columnas_0038: 3, tabla_entregas_existe: 1, indices_entregas: 2,
      a_verificar: 3, a_verificar_importe_cents: EN_CARTERA_CENTS, verificados: 0, sin_marca_de_custodia: 4,
      a_verificar_fuera_de_cartera: 0, entregas_total: 0, entregas_activas: 0,
    });
  });

  test("segunda ejecución con un cheque nuevo en el medio: --previous da compatible_sin_confirmar", async () => {
    const path = preMigrationDb();
    expect((await runCli(path, "--commit")).code).toBe(0);
    const db = new Database(path);
    db.run(`INSERT INTO received_checks (id, batch_split_id, check_number, bank_name, due_date, amount_cents, status, received_at, created_at, updated_at)
      VALUES (8, 108, 'SYN-8', 'SYN Banco', '2027-09-01', 555500, 'en_cartera', 1700001000, 1700001000, 1700001000)`);
    db.close();
    const prev = join(dir, `prev-second-${n}.json`);
    expect((await auditCli(path, "--out", prev)).code).toBe(0);
    expect((await runCli(path, "--commit")).result.summary.alreadyApplied).toBe(true);
    const a = await auditCli(path, "--previous", prev);
    expect(a.code).toBe(0);
    expect(a.result.assessment.verdict).toBe("compatible_sin_confirmar");
    expect(a.result.values).toMatchObject({ cheques_total: 8, cheques_en_cartera: 4, a_verificar: 3, sin_marca_de_custodia: 5 });
  });

  test("aplicada a medias: fase parcial con alerta (exit 1)", async () => {
    const path = preMigrationDb((db) => db.run("CREATE TABLE check_deliveries (id INTEGER PRIMARY KEY)"));
    const r = await auditCli(path);
    expect(r.code).toBe(1);
    expect(r.result.phase).toBe("parcial");
    expect(r.result.alerts.map((x: any) => x.key)).toEqual(["objetos_0038"]);
  });

  test("después de migrar detecta datos inconsistentes de custodia y de entregas (exit 1)", async () => {
    const path = preMigrationDb();
    expect((await runCli(path, "--commit")).code).toBe(0);
    const db = new Database(path);
    db.run("UPDATE received_checks SET custody_verification = 'verificado' WHERE id = 3"); // sin quién ni cuándo
    db.run(`INSERT INTO check_deliveries (received_check_id, remittance_id, remittance_number, company_id, company_name, delivered_on, amount_cents, status, created_at)
      VALUES (1, 50, 50, 1, 'QA', '2027-07-01', 999, 'entregado', 1)`); // cheque en cartera, importe parcial
    db.close();
    const r = await auditCli(path);
    expect(r.code).toBe(1);
    expect(r.result.alerts.map((x: any) => x.key).sort()).toEqual([
      "entregas_activas_con_cheque_no_entregado", "entregas_importe_distinto", "verificados_sin_quien_o_cuando",
    ]);
  });

  test("--previous detecta escrituras durante la pausa (cambió el importe de un cheque) → discrepancia", async () => {
    const path = preMigrationDb();
    const prev = join(dir, `prev-disc-${n}.json`);
    expect((await auditCli(path, "--out", prev)).code).toBe(0);
    const db = new Database(path);
    db.run("UPDATE received_checks SET amount_cents = amount_cents + 100 WHERE id = 5");
    db.close();
    const a = await auditCli(path, "--previous", prev);
    expect(a.code).toBe(1);
    expect(a.result.assessment.verdict).toBe("discrepancia");
    expect(a.result.assessment.message).toMatch(/cheques_importe_cents/);
  });

  test("--out nunca sobrescribe; archivo inexistente o argumentos inválidos → exit 2", async () => {
    const path = preMigrationDb();
    const out = join(dir, `out-${n}.json`);
    writeFileSync(out, "contenido previo");
    const r = await auditCli(path, "--out", out);
    expect(r.code).toBe(2);
    expect(readFileSync(out, "utf8")).toBe("contenido previo");
    const missing = join(dir, "no-existe-audit.db");
    expect((await auditCli(missing)).code).toBe(2);
    expect(existsSync(missing)).toBe(false);
    expect((await auditCli(path, "--desconocido")).code).toBe(2);
    const bad = join(dir, `bad-${n}.json`);
    writeFileSync(bad, "{no es json");
    expect((await auditCli(path, "--previous", bad)).code).toBe(2);
  });

  test("runAudit0038 y assessUncertainCommit0038 como funciones devuelven lo mismo que el CLI", async () => {
    const path = preMigrationDb();
    const client = createClient({ url: `file:${path}` });
    try {
      const fn = await runAudit0038(client);
      const viaCli = (await auditCli(path)).result;
      expect(fn).toEqual(viaCli);
      expect(assessUncertainCommit0038(fn, fn).verdict).toBe("no_aplicada");
    } finally {
      client.close();
    }
  });
});

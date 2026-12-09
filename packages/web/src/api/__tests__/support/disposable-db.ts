/**
 * SQLite descartable para tests de endpoints (nunca dev.db ni Turso).
 *
 * - buildDisposableSchema(path): esquema real = migraciones .sql + tablas
 *   previas a las migraciones + aplicadores 0035-0038 (mismo bootstrap que
 *   los runners *.runner.ts).
 * - runSuiteInDisposableDb(suitePath): crea una base nueva en el directorio
 *   temporal del sistema y corre `bun test <suite>.suite.ts` en un PROCESO
 *   HIJO con DATABASE_URL apuntando a ella. Hace falta un proceso aparte
 *   porque `app`/`database` se importan una sola vez por proceso: dentro de
 *   la corrida normal de `bun test` el import cacheado apuntaría a dev.db.
 *   Los archivos *.suite.ts no los toma `bun test` solo (no matchean
 *   *.test.ts) y además exigen esta base (ver require-disposable-db.ts).
 */
import { Database } from "bun:sqlite";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

const MIGRATIONS_DIR = join(import.meta.dir, "..", "..", "migrations");
const WEB_ROOT = join(import.meta.dir, "..", "..", "..", "..");
const WITH_APPLIER = new Set([
  "0035_traceable_duplicate_invalidation.sql", "0036_account_holder_funding.sql",
  "0037_cash_period_payment_children.sql", "0038_received_checks_custody.sql",
]);

/**
 * opts.excludeSql: migraciones .sql (por nombre de archivo) que NO se aplican,
 * para armar el esquema real "anterior" a una migración nueva (p. ej. la base
 * previa a la 0039 en run-0039-….test.ts). Por defecto se aplican todas.
 */
export async function buildDisposableSchema(path: string, opts: { excludeSql?: readonly string[] } = {}): Promise<void> {
  const excluded = new Set(opts.excludeSql ?? []);
  const { applyMigration0035TraceableDuplicateInvalidation } = await import("../../../lib/migrations/apply-0035-traceable-duplicate-invalidation");
  const { applyMigration0036AccountHolderFunding } = await import("../../../lib/migrations/apply-0036-account-holder-funding");
  const { applyMigration0037CashPeriodPaymentChildren } = await import("../../../lib/migrations/apply-0037-cash-period-payment-children");
  const { applyMigration0038ReceivedChecksCustody } = await import("../../../lib/migrations/apply-0038-received-checks-custody");
  const sqlite = new Database(path);
  try {
    sqlite.run("PRAGMA foreign_keys=ON");
    sqlite.run(`CREATE TABLE policy_installments (
      id integer PRIMARY KEY AUTOINCREMENT NOT NULL, policy_id integer NOT NULL, number integer NOT NULL,
      due_date text NOT NULL, amount real NOT NULL, status text NOT NULL DEFAULT 'pendiente', notes text, created_at integer,
      FOREIGN KEY (policy_id) REFERENCES policies(id) ON UPDATE no action ON DELETE no action
    )`);
    sqlite.run(`CREATE TABLE task_templates (
      id integer PRIMARY KEY AUTOINCREMENT NOT NULL, title text NOT NULL, description text, day_of_month integer,
      "order" integer NOT NULL DEFAULT 0, active integer NOT NULL DEFAULT 1, is_admin_only integer NOT NULL DEFAULT 0,
      created_by integer, created_at integer,
      FOREIGN KEY (created_by) REFERENCES users(id) ON UPDATE no action ON DELETE no action
    )`);
    sqlite.run(`CREATE TABLE tasks (
      id integer PRIMARY KEY AUTOINCREMENT NOT NULL, template_id integer, month_year text NOT NULL, title text NOT NULL,
      description text, due_date text, status text NOT NULL DEFAULT 'pendiente', is_recurring integer NOT NULL DEFAULT 0,
      is_admin_only integer NOT NULL DEFAULT 0, created_by integer, created_at integer, completed_at integer,
      FOREIGN KEY (template_id) REFERENCES task_templates(id) ON UPDATE no action ON DELETE no action,
      FOREIGN KEY (created_by) REFERENCES users(id) ON UPDATE no action ON DELETE no action
    )`);
    for (const file of readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith(".sql") && !WITH_APPLIER.has(f) && !excluded.has(f)).sort()) {
      const sql = readFileSync(join(MIGRATIONS_DIR, file), "utf8");
      for (const stmt of sql.split("--> statement-breakpoint").map((s) => s.trim()).filter(Boolean)) sqlite.run(stmt);
    }
    sqlite.run(`ALTER TABLE policies ADD COLUMN is_fleet integer NOT NULL DEFAULT 0`);
    sqlite.run(`ALTER TABLE policies ADD COLUMN is_rebilling integer NOT NULL DEFAULT 0`);
    sqlite.run(`ALTER TABLE policies ADD COLUMN renewed_from_id integer`);
    sqlite.run(`ALTER TABLE policies ADD COLUMN parent_policy_id integer`);
    sqlite.run(`ALTER TABLE insureds ADD COLUMN created_by integer REFERENCES users(id)`);
    sqlite.run(`ALTER TABLE payments ADD COLUMN installment_id integer REFERENCES policy_installments(id)`);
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
    await applyMigration0035TraceableDuplicateInvalidation(client as any);
    await applyMigration0036AccountHolderFunding(client as any);
    await applyMigration0037CashPeriodPaymentChildren(client as any);
    await applyMigration0038ReceivedChecksCustody(client as any);
  } finally {
    sqlite.close();
  }
}

export interface SuiteRunResult {
  exitCode: number | null;
  timedOut: boolean;
  pass: number;
  fail: number;
  /** Nombres de los tests fallidos, tal como los imprime bun test. */
  failures: string[];
  /** Salida del hijo sin URLs ni tokens. */
  output: string;
}

export function sanitizeOutput(text: string): string {
  return text
    .replace(/(?:libsql|https?|file):\/\/?\S+/gi, "[url-redactada]")
    .replace(/(DATABASE_AUTH_TOKEN|authToken)\s*[=:]\s*\S+/gi, "$1=[redactado]");
}

export async function runSuiteInDisposableDb(suitePath: string, timeoutMs = 300_000): Promise<SuiteRunResult> {
  const dir = mkdtempSync(join(tmpdir(), "suite-descartable-"));
  const dbPath = join(dir, "disposable.db");
  try {
    await buildDisposableSchema(dbPath);
    const env: Record<string, string | undefined> = { ...process.env };
    delete env.DATABASE_URL;
    delete env.DATABASE_AUTH_TOKEN;
    env.NODE_ENV = "test";
    env.DATABASE_URL = `file:${dbPath}`;
    env.DATABASE_AUTH_TOKEN = "local-test-disposable";
    env.DISPOSABLE_TEST_DB = dbPath;
    const proc = Bun.spawn([process.execPath, "--no-env-file", "test", suitePath], { env, cwd: WEB_ROOT, stdout: "pipe", stderr: "pipe" });
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; proc.kill(); }, timeoutMs);
    const [stdout, stderr, exitCode] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    clearTimeout(timer);
    const output = sanitizeOutput(`${stdout}\n${stderr}`);
    const num = (re: RegExp) => Number(output.match(re)?.[1] ?? 0);
    return {
      exitCode, timedOut,
      pass: num(/^\s*(\d+) pass\s*$/m),
      fail: num(/^\s*(\d+) fail\s*$/m),
      failures: [...output.matchAll(/^\(fail\) (.+?)(?: \[\d+(?:\.\d+)?m?s\])?$/gm)].map((m) => m[1]!),
      output,
    };
  } finally {
    // Windows puede retener el archivo unos instantes después de cerrar el hijo.
    for (let i = 0; i < 10; i++) {
      try { rmSync(dir, { recursive: true, force: true }); break; } catch { await new Promise((r) => setTimeout(r, 200)); }
    }
  }
}

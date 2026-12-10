/**
 * GET /api/cash/summary por período — recargo Pronto Pago una sola vez,
 * recargo de lote anulado excluido y gastos anulados excluidos. Test HTTP real
 * (app.fetch) contra una SQLite descartable en un PROCESO HIJO
 * (caja-summary-period-pronto-pago.runner.ts). Este archivo nunca importa
 * `app`/`database`. Datos 100% ficticios; nunca dev.db ni Turso.
 */
import { test, expect, beforeAll, describe } from "bun:test";
import { join } from "path";

const RUNNER_PATH = join(import.meta.dir, "caja-summary-period-pronto-pago.runner.ts");
const WEB_ROOT = join(import.meta.dir, "..", "..", "..");
const CHILD_TIMEOUT_MS = 180_000;

const EXPECTED_CHECKS = [
  "P1. lote con recargo: cobrado $10.900 una sola vez (período y total), todo pendiente",
  "P2. lote rendido por Pronto Pago: rendido $10.900, pendiente $0, cobrado sigue en $10.900",
  "P3. individual con recargo: cobrado $10.900 (el recargo de un pago individual SÍ cuenta)",
  "P4. individual rendido por Pronto Pago: rendido $10.900, pendiente $0, cobrado sin cambios",
  "P5. lote anulado: ni su cuota ni su recargo cuentan; su recargo queda guardado como anulado",
  "P6. gastos del período: sin anulados ni de otro mes; flujo neto coherente",
  "P7. consultar el resumen no escribe nada: filas, cartera de cheques, rendiciones y aportes idénticos",
];

interface CheckResult { name: string; pass: boolean; message?: string }
const sanitize = (t: string) => t.replace(/(?:libsql|https?|file):\/\/\S+/gi, "[url-redactada]").replace(/(DATABASE_AUTH_TOKEN|authToken)\s*[=:]\s*\S+/gi, "$1=[redactado]");

let exitCode: number | null = null;
let results: CheckResult[] = [];
let setupError: string | null = null;
let stderrText = "";

beforeAll(async () => {
  const env = { ...process.env };
  delete env.DATABASE_URL;
  delete env.DATABASE_AUTH_TOKEN;
  const proc = Bun.spawn([process.execPath, "--no-env-file", RUNNER_PATH], { env, cwd: WEB_ROOT, stdout: "pipe", stderr: "pipe" });
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; proc.kill(); }, CHILD_TIMEOUT_MS);
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  clearTimeout(timer);
  exitCode = code;
  stderrText = sanitize(stderr);
  const idx = stdout.lastIndexOf("RESULT_JSON:");
  if (idx === -1) { setupError = timedOut ? "El proceso hijo no terminó a tiempo." : "El proceso hijo no imprimió resultados."; return; }
  try { results = JSON.parse(stdout.slice(idx + "RESULT_JSON:".length).trim()).results; }
  catch { setupError = "No se pudo parsear el JSON de resultados del proceso hijo."; }
}, CHILD_TIMEOUT_MS + 10_000);

function assertCheck(name: string): void {
  const note = stderrText ? `\n--- stderr del proceso hijo ---\n${stderrText}` : "";
  if (setupError) throw new Error(`${setupError}${note}`);
  const r = results.find((x) => x.name === name);
  if (!r) throw new Error(`El proceso hijo no reportó "${name}".${note}`);
  if (!r.pass) throw new Error(`${r.message ?? "falló sin mensaje"}${note}`);
  expect(r.pass).toBe(true);
}

describe("Proceso hijo aislado (caja-summary-period-pronto-pago.runner.ts)", () => {
  test("exit code 0 y exactamente los checks esperados", () => {
    if (setupError) throw new Error(`${setupError}\n${stderrText}`);
    expect(results.map((r) => r.name).sort()).toEqual([...EXPECTED_CHECKS].sort());
    expect(exitCode).toBe(0);
  });
});

describe("Caja por período — recargo Pronto Pago y gastos anulados", () => {
  for (const name of EXPECTED_CHECKS) test(name, () => assertCheck(name));
});

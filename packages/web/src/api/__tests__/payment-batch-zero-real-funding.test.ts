/**
 * "Cobrar en lote" con titular sin dinero nuevo (splits: []) — test HTTP real
 * (app.fetch) contra una SQLite descartable en un PROCESO HIJO
 * (payment-batch-zero-real-funding.runner.ts). Este archivo nunca importa
 * `app`/`database`: solo orquesta el proceso hijo. Datos 100% sintéticos.
 */
import { test, expect, beforeAll, describe } from "bun:test";
import { join } from "path";

const RUNNER_PATH = join(import.meta.dir, "payment-batch-zero-real-funding.runner.ts");
const WEB_ROOT = join(import.meta.dir, "..", "..", "..");
const CHILD_TIMEOUT_MS = 240_000;

const EXPECTED_CHECKS = [
  "L1. una cuota de OTRO asegurado, 100% con saldo del titular, sin medios reales: pagada, saldo consumido una vez, sin dinero ni Caja nuevos",
  "L2. lote con varias pólizas y asegurados (incluye Pronto Pago Rivadavia cubierto por el saldo): financiación hacia cada pago y recargo",
  "L3. rendiciones parciales del lote: cada cuota se rinde una vez con el medio real entregado; Caja baja exactamente lo rendido; anular y volver a rendir sin duplicar",
  "L4. anular el lote antes de rendir: aplicación anulada, saldo restituido exacto, cuotas pendientes, Caja sin cambios",
  "L5. anular un lote con cuotas rendidas: bloqueado, saldo y aplicación intactos",
  "L6. rechazos sin escribir: saldo insuficiente sin deuda, saldo mayor al total o al disponible, redondeo sin medios, sin saldo aplicado, legacy, medio en $0, POST /payments",
  "L7. doble clic: dos requests simultáneos con la misma clave → un solo lote y la misma respuesta",
  "L8. dos claves distintas consumen el mismo saldo al mismo tiempo: una pasa, la otra se rechaza; el saldo nunca queda negativo",
  "L9. el saldo cambió entre la vista previa y la confirmación (otra operación lo consumió) → se rechaza sin escribir",
  "L10. huellas: solo cambian las tablas esperadas (sin medios, cheques, ajustes ni movimientos de otros asegurados)",
  "D1. saldo insuficiente + deuda autorizada del titular, sin medios reales: total = 0 + crédito + deuda; deuda en el titular aunque la póliza sea de otro; Caja sin cambios",
  "D2. deuda: exige autorización expresa y motivo; sin autorización no se genera",
  "D3. rendición parcial de un lote con crédito + deuda: Caja baja exactamente lo entregado a la compañía, una vez por cuota",
  "D4. cobro posterior de la deuda: ingreso real registrado una vez, saldo del titular en 0, sin volver a cobrar las cuotas originales",
  "D5. anular (antes de rendir) un lote con crédito + deuda: se anulan la aplicación y la deuda, el crédito se restituye exacto, Caja sin cambios",
  "D6. concurrencia con deuda: dos lotes simultáneos del mismo titular con el mismo saldo → uno solo se registra",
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
  const marker = "RESULT_JSON:";
  const idx = stdout.lastIndexOf(marker);
  if (idx === -1) { setupError = timedOut ? `El proceso hijo no terminó en ${CHILD_TIMEOUT_MS}ms.` : "El proceso hijo no imprimió resultados."; return; }
  try { results = (JSON.parse(stdout.slice(idx + marker.length).trim()) as { results: CheckResult[] }).results; }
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

describe("Proceso hijo aislado (payment-batch-zero-real-funding.runner.ts)", () => {
  test("exit code 0 y exactamente los checks esperados", () => {
    if (setupError) throw new Error(`${setupError}\n${stderrText}`);
    expect(results.map((r) => r.name).sort()).toEqual([...EXPECTED_CHECKS].sort());
    expect(exitCode).toBe(0);
  });
});

describe("Cobrar en lote con titular sin dinero nuevo", () => {
  for (const name of EXPECTED_CHECKS) test(name, () => assertCheck(name));
});

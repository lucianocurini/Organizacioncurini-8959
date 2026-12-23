/**
 * Excedente por redondeo positivo autorizado al rendir un pago de contado —
 * test HTTP real (app.fetch) contra una SQLite descartable en un PROCESO HIJO
 * (remittance-authorized-rounding.runner.ts). Este archivo nunca importa
 * `app`/`database`: solo orquesta el proceso hijo y transcribe sus
 * resultados. Datos 100% sintéticos; nunca dev.db ni Turso.
 */
import { test, expect, beforeAll, describe } from "bun:test";
import { join } from "path";

const RUNNER_PATH = join(import.meta.dir, "remittance-authorized-rounding.runner.ts");
const WEB_ROOT = join(import.meta.dir, "..", "..", "..");
const CHILD_TIMEOUT_MS = 180_000;

const EXPECTED_CHECKS = [
  "R1. redondeo positivo autorizado (+$0,21): confirma, el cheque se entrega completo y Caja baja exactamente $1.212.530,00",
  "R2. cheque exacto sin ajuste: igual que hoy",
  "R3. redondeo negativo (−$0,79): sin completar se rechaza; completando $0,79 en efectivo confirma (igual que hoy)",
  "R4. diferencias no autorizadas se rechazan sin escribir: sin ajuste, por encima del ajuste, ajuste que no coincide, otra compañía, contado mixto",
  "R5. dos contados en la misma rendición (uno con excedente, otro exacto): total entregado = contractual + $0,21",
  "R6. anular la rendición: vuelve a pendiente, Caja vuelve a contar los $0,21, cheque en devolución pendiente, se vuelve a rendir una sola vez, el ajuste no cambia",
  "R7. anular el cobro antes de rendir: el contado deja de estar pendiente y ya no se puede rendir con su excedente",
  "R8. concurrencia: dos rendiciones simultáneas del mismo contado con excedente → una sola se guarda",
  "R9. sin cheques: con excedente solo se acepta contractual + excedente exacto (ni el contractual solo ni la tolerancia de $1); sin excedente, la tolerancia de $1 sigue igual",
  "R10. coherencia: declarar solo el contractual se rechaza (con y sin cheques); con el excedente, entregado = totalPaid = allocations = baja de Caja; sin ajustes ni saldos nuevos",
];

interface CheckResult { name: string; pass: boolean; message?: string }

function sanitize(text: string): string {
  return text
    .replace(/(?:libsql|https?|file):\/\/\S+/gi, "[url-redactada]")
    .replace(/(DATABASE_AUTH_TOKEN|authToken)\s*[=:]\s*\S+/gi, "$1=[redactado]");
}

let exitCode: number | null = null;
let results: CheckResult[] = [];
let setupError: string | null = null;
let sanitizedStderr = "";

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
  sanitizedStderr = sanitize(stderr);
  const marker = "RESULT_JSON:";
  const idx = stdout.lastIndexOf(marker);
  if (idx === -1) {
    setupError = timedOut ? `El proceso hijo no terminó dentro de ${CHILD_TIMEOUT_MS}ms.` : "El proceso hijo no imprimió resultados.";
    return;
  }
  try {
    results = (JSON.parse(stdout.slice(idx + marker.length).trim()) as { results: CheckResult[] }).results;
  } catch {
    setupError = "No se pudo parsear el JSON de resultados del proceso hijo.";
  }
}, CHILD_TIMEOUT_MS + 10_000);

function assertCheck(name: string): void {
  const stderrNote = sanitizedStderr ? `\n--- stderr del proceso hijo ---\n${sanitizedStderr}` : "";
  if (setupError) throw new Error(`${setupError}${stderrNote}`);
  const r = results.find((x) => x.name === name);
  if (!r) throw new Error(`El proceso hijo no reportó "${name}".${stderrNote}`);
  if (!r.pass) throw new Error(`${r.message ?? "falló sin mensaje"}${stderrNote}`);
  expect(r.pass).toBe(true);
}

describe("Proceso hijo aislado (remittance-authorized-rounding.runner.ts)", () => {
  test("exit code 0 y exactamente los checks esperados", () => {
    if (setupError) throw new Error(`${setupError}\n${sanitizedStderr}`);
    expect(results.map((r) => r.name).sort()).toEqual([...EXPECTED_CHECKS].sort());
    expect(exitCode).toBe(0);
  });
});

describe("Rendición con redondeo positivo autorizado", () => {
  for (const name of EXPECTED_CHECKS) {
    test(name, () => assertCheck(name));
  }
});

/**
 * Cartera física de cheques (Migración 0038) — test HTTP real (app.fetch)
 * contra una SQLite descartable en un PROCESO HIJO
 * (check-portfolio-endpoint.runner.ts). Este archivo nunca importa
 * `app`/`database`: solo orquesta el proceso hijo y transcribe sus resultados.
 * Datos 100% sintéticos; nunca dev.db ni Turso.
 */
import { test, expect, beforeAll, describe } from "bun:test";
import { join } from "path";

const RUNNER_PATH = join(import.meta.dir, "check-portfolio-endpoint.runner.ts");
const WEB_ROOT = join(import.meta.dir, "..", "..", "..");
const CHILD_TIMEOUT_MS = 180_000;

const EXPECTED_CHECKS = [
  "K1. los cheques históricos que figuraban en cartera quedan A verificar; ninguno En cartera",
  "K2. un cheque de una rendición vieja NO pasa a Utilizados: sigue A verificar y muestra la rendición como dato",
  "K3. anulados no se listan; un cheque entregado aparece solo en Utilizados",
  "K4. cheques nuevos (lote y pago individual) recibidos después de la 0038 aparecen directo En cartera",
  "K5. confirmar un histórico lo pasa a En cartera con quién y cuándo; sin cambiar status ni Caja",
  "K6. confirmar dos veces, un cheque nuevo, uno entregado, uno anulado o inexistente → rechazado sin cambios",
  "K7. cheque en_cartera con el cobro anulado (dato legacy): A verificar marcado y no se puede confirmar",
  "K8. anular el cobro de un cheque A verificar sigue funcionando: el cheque pasa a anulado y sale de la cartera",
  "K9. solo administradores: un usuario común recibe 403 en el listado y al confirmar",
  "K10. cada cheque aparece en un solo grupo y los totales cuadran con las filas",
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

describe("Proceso hijo aislado (check-portfolio-endpoint.runner.ts)", () => {
  test("exit code 0 y exactamente los checks esperados", () => {
    if (setupError) throw new Error(`${setupError}\n${sanitizedStderr}`);
    expect(results.map((r) => r.name).sort()).toEqual([...EXPECTED_CHECKS].sort());
    expect(exitCode).toBe(0);
  });
});

describe("Cartera física de cheques", () => {
  for (const name of EXPECTED_CHECKS) {
    test(name, () => assertCheck(name));
  }
});

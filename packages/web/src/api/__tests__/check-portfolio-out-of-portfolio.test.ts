/**
 * "Marcar como fuera de cartera" (Caja → Cartera de cheques → A verificar,
 * migración 0039) — test HTTP real (app.fetch) contra una SQLite descartable
 * en un PROCESO HIJO (check-portfolio-out-of-portfolio.runner.ts). Este
 * archivo nunca importa `app`/`database`: solo orquesta el proceso hijo y
 * transcribe sus resultados. Datos 100% sintéticos; nunca dev.db ni Turso.
 */
import { test, expect, beforeAll, describe } from "bun:test";
import { join } from "path";

const RUNNER_PATH = join(import.meta.dir, "check-portfolio-out-of-portfolio.runner.ts");
const WEB_ROOT = join(import.meta.dir, "..", "..", "..");
const CHILD_TIMEOUT_MS = 180_000;

const EXPECTED_CHECKS = [
  "F1. un admin marca dos históricos A verificar: pasan a Fuera de cartera (histórico) con quién y cuándo",
  "F2. no se marcan como entregados ni cobrados: status 'en_cartera' y custodia 'pendiente' sin cambios",
  "F3. sin entregas, rendiciones, cobros ni movimientos de Caja",
  "F4. los marcados no aparecen en el selector de Rendiciones y una rendición con uno de ellos se rechaza",
  "F5. todo o nada: si uno de los elegidos ya no está pendiente se rechaza toda la operación sin marcar ninguno",
  "F6. rechaza (409) nuevos, verificados, usados, anulados, ya marcados e inexistentes, sin escribir",
  "F7. histórico con cobro anulado legacy (A verificar) también se puede marcar",
  "F8. pedidos inválidos → 400 sin escribir (vacío, repetidos, ids inválidos, cantidad confirmada distinta)",
  "F9. solo administradores: usuario común 403 y sin sesión 401, sin cambios",
  "F10. dos pedidos simultáneos que se superponen: uno pasa y el otro se rechaza completo",
  "F11. un marcado ya no se confirma en la oficina; cheques nuevos siguen igual (En cartera y entregables)",
  "F12. cada cheque aparece en un solo grupo y los totales cuadran con las filas",
  "F13. si el UPDATE marca menos cheques de los pedidos, se revierte todo: ninguno marcado, sin Caja ni entregas",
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

describe("Proceso hijo aislado (check-portfolio-out-of-portfolio.runner.ts)", () => {
  test("exit code 0 y exactamente los checks esperados", () => {
    if (setupError) throw new Error(`${setupError}\n${sanitizedStderr}`);
    expect(results.map((r) => r.name).sort()).toEqual([...EXPECTED_CHECKS].sort());
    expect(exitCode).toBe(0);
  });
});

describe("Marcar como fuera de cartera", () => {
  for (const name of EXPECTED_CHECKS) {
    test(name, () => assertCheck(name));
  }
});

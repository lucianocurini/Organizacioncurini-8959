/**
 * Entrega de cheques de cartera al rendir (Etapa 2, bloque 2 — Migración 0038) — test HTTP real (app.fetch)
 * contra una SQLite descartable en un PROCESO HIJO
 * (remittance-check-delivery-endpoint.runner.ts). Este archivo nunca importa
 * `app`/`database`: solo orquesta el proceso hijo y transcribe sus resultados.
 * Datos 100% sintéticos; nunca dev.db ni Turso.
 */
import { test, expect, beforeAll, describe } from "bun:test";
import { join } from "path";

const RUNNER_PATH = join(import.meta.dir, "remittance-check-delivery-endpoint.runner.ts");
const WEB_ROOT = join(import.meta.dir, "..", "..", "..");
const CHILD_TIMEOUT_MS = 180_000;

const EXPECTED_CHECKS = [
  "D1. un cheque recibido en otro cobro (lote de otra compañía) rinde un pago individual: cheque completo + transferencia por el faltante",
  "D2. reglas de importes: no se parte un cheque, no se genera sobrante y los medios deben sumar el total (todo se rechaza sin escribir nada)",
  "D3. solo cheques En cartera: un histórico A verificar no se puede elegir hasta verificarlo; uno anulado nunca",
  "D4. dos rendiciones simultáneas con el mismo cheque: una sola se guarda; la otra se rechaza sin escribir nada",
  "D5. si la rendición falla por otra partida, el cheque no queda entregado (todo en la misma transacción)",
  "D6. anular la rendición NO devuelve el cheque a cartera: queda con devolución pendiente hasta confirmarla; después se puede volver a usar",
  "D7. rendición con partidas de dos compañías: el cheque entra si no supera lo de la compañía elegida",
  "D8. una rendición sin cheques funciona igual que antes y no registra entregas",
  "D9. permisos: cualquier usuario ve los cheques disponibles al rendir; confirmar devolución es solo de administradores",
  "D10. partida con medio contable «Cheque» pagada por transferencia sin elegir cheques: el comprobante dice Cheque en la partida y Transferencia en los medios; los cheques recibidos siguen en cartera",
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

describe("Proceso hijo aislado (remittance-check-delivery-endpoint.runner.ts)", () => {
  test("exit code 0 y exactamente los checks esperados", () => {
    if (setupError) throw new Error(`${setupError}\n${sanitizedStderr}`);
    expect(results.map((r) => r.name).sort()).toEqual([...EXPECTED_CHECKS].sort());
    expect(exitCode).toBe(0);
  });
});

describe("Entrega de cheques de cartera al rendir", () => {
  for (const name of EXPECTED_CHECKS) {
    test(name, () => assertCheck(name));
  }
});

/**
 * Cuotas "Pagada (histórico)" (Migración 0040) — marcar y revertir en lote,
 * todo o nada, solo administradores, y concurrencia con cobros y
 * rendiciones. Test HTTP real (app.fetch) contra una SQLite descartable en un
 * PROCESO HIJO (installment-historical-paid.runner.ts). Este archivo nunca
 * importa `app`/`database`. Datos 100% ficticios; nunca dev.db ni Turso.
 */
import { test, expect, beforeAll, describe } from "bun:test";
import { join } from "path";

const RUNNER_PATH = join(import.meta.dir, "installment-historical-paid.runner.ts");
const WEB_ROOT = join(import.meta.dir, "..", "..", "..");
const CHILD_TIMEOUT_MS = 240_000;

const EXPECTED_CHECKS = [
  "H1. marcar en lote: quedan 'pagada' con marca y un evento por cuota; nada más cambia",
  "H2. permisos: un usuario común marca (queda a su nombre) pero no revierte; sin sesión 401 y suspendido 403",
  "H3. entrada inválida: motivo vacío, sin cuotas o repetidas → 400 sin cambios",
  "H4. todo o nada: si una cuota no es elegible no se marca ninguna y se explica cuál y por qué",
  "H5. una cuota marcada deja de ofrecerse para cobrar o rendir, y cobrarla o rendirla se rechaza",
  "H6. no se confunde con un pago de la oficina: la cobrada no tiene marca; detalle y auditoría lo muestran",
  "H7. el lápiz no puede cambiar el estado de una marcada; reenviar el mismo estado sí se acepta",
  "H8. el recálculo de estado respeta la marca (y no toca las pagadas a mano, que siguen como antes)",
  "H9. revertir: vuelve a pendiente/vencida, queda disponible para cobrar y se puede cobrar; el evento original sigue intacto",
  "H10. revertir es todo o nada: con una cuota sin marca no se revierte ninguna",
  "H11. no reclasifica: las 'pagada' cargadas a mano antes quedan sin marca y no se pueden marcar ni revertir",
  "H12. concurrencia real marcar ↔ cobrar (dos procesos): nunca prosperan las dos; el estado final es coherente",
  "H13. concurrencia real marcar ↔ rendir como adeudada (dos procesos): nunca prosperan las dos; el estado final es coherente",
  "H14. concurrencia real marcar ↔ marcar (doble envío, dos procesos): una sola marca y un solo evento por cuota",
  "H15. otra operación cobra o rinde ENTRE la validación y la escritura del marcado: 409 y el lote entero se revierte",
  "H16. el marcado se confirma ENTRE la validación y la escritura de un cobro o rendición: la base lo rechaza",
  "H17. lápiz: una cuota SIN marca se edita igual que antes (incluido 'Pagada'); con marca, el estado queda protegido en la base sin cambios parciales",
];

interface CheckResult { name: string; pass: boolean; message?: string; detail?: unknown }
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
  // Distribución de resultados de las carreras (informativa, para el reporte).
  for (const r of results) if (r.detail !== undefined) console.log(`[detalle] ${r.name}: ${JSON.stringify(r.detail)}`);
}, CHILD_TIMEOUT_MS + 10_000);

function assertCheck(name: string): void {
  const note = stderrText ? `\n--- stderr del proceso hijo ---\n${stderrText.slice(-4000)}` : "";
  if (setupError) throw new Error(`${setupError}${note}`);
  const r = results.find((x) => x.name === name);
  if (!r) throw new Error(`El proceso hijo no reportó "${name}".${note}`);
  if (!r.pass) throw new Error(`${r.message ?? "falló sin mensaje"}${note}`);
  expect(r.pass).toBe(true);
}

describe("Proceso hijo aislado (installment-historical-paid.runner.ts)", () => {
  test("exit code 0 y exactamente los checks esperados", () => {
    if (setupError) throw new Error(`${setupError}\n${stderrText.slice(-4000)}`);
    expect(results.map((r) => r.name).sort()).toEqual([...EXPECTED_CHECKS].sort());
    expect(exitCode).toBe(0);
  });
});

describe("Cuotas «Pagada (histórico)»", () => {
  for (const name of EXPECTED_CHECKS) test(name, () => assertCheck(name));
});

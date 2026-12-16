/**
 * Reimputación puntual de un pago hijo de lote con registro de auditoría
 * (migración 0041). Test HTTP real (app.fetch) contra una SQLite descartable
 * en un PROCESO HIJO (payment-reimputation.runner.ts). Este archivo nunca
 * importa `app`/`database`. Datos 100% ficticios; nunca dev.db ni Turso.
 */
import { test, expect, beforeAll, describe } from "bun:test";
import { join } from "path";

const RUNNER_PATH = join(import.meta.dir, "payment-reimputation.runner.ts");
const WEB_ROOT = join(import.meta.dir, "..", "..", "..");
const CHILD_TIMEOUT_MS = 300_000;

const EXPECTED_CHECKS = [
  "R0. punto de partida = caso real: pago en dic, rendido con ítem y asignación propios; nov «pagada» sin respaldo; auditoría «pendiente»",
  "R1. ensayo por la línea de comandos (sin --commit): exit 0, valida todo, revierte; base idéntica y auditoría «no_aplicada»",
  "R2. la regla general no se relaja: PUT /payments sigue rechazando cambiar la cuota del pago (409)",
  "A1. si falla el registro de auditoría, tampoco se mueve el pago: todo revertido y sin evento",
  "R3. --commit por la línea de comandos: el pago queda en nov; nov «pagada» con ese respaldo; dic vuelve a pendiente/vencida",
  "E1. el evento registra quién autorizó, cuándo, el motivo, el pago, el lote, la póliza, las cuotas, el importe y los estados",
  "E2. el registro es de solo alta: el evento no se edita ni se borra",
  "E3. auditoría: «aplicada» y, contra la anterior, «coincide_con_aplicada»",
  "R4. el pago conserva importe, fecha, lote, estado y rendido; ninguna otra columna cambió",
  "R5. pago, lote y rendición no guardan aparte período, vencimiento ni n.º de cuota: nada queda contradictorio",
  "R6. Caja idéntica (GET /cash/summary antes = después)",
  "R7. la rendición conserva su historial: mismos ítems, asignaciones, importes y listado",
  "R8. el lote conserva encabezado, medios e integridad; su detalle muestra la cuota de nov",
  "R9. dic vuelve a ofrecerse para cobrar (individual y lote) y es cobrable; nov no se ofrece",
  "R10. cobrar dic después funciona y no duplica: un pago por cuota",
  "R11. repetir la corrección se rechaza (el pago ya no está en dic) sin cambios ni evento nuevo",
  "R12. revertir con la misma herramienta en sentido inverso: el vínculo vuelve a dic, quedan ambos eventos, Caja y la rendición no cambian",
  "V1. autoriza un usuario que no es administrador → rechaza",
  "V2. autoriza un administrador suspendido → rechaza",
  "V3. autoriza un usuario inexistente → rechaza",
  "V4. motivo vacío → rechaza",
  "N1. nov con un pago propio confirmado → rechaza",
  "N2. nov con un pago confirmado por OTRO importe → rechaza (no se trata como «sin pago»)",
  "N3. nov con marca «Pagada (histórico)» → rechaza",
  "N4. nov rendida como adeudada → rechaza",
  "N5. importes distintos entre cuotas → rechaza",
  "N6. el pago tiene recargo Pronto Pago → rechaza",
  "N7. póliza equivocada en los parámetros → rechaza",
  "N8. el pago guarda un período propio → rechaza (quedaría contradictorio)",
  "D1. destinos de la línea de comandos: ensayo contra URL remota → exit 2 sin conectar; motivo faltante → exit 2",
  "D2. sin la migración 0041 la corrección se rechaza («falta_migracion_0041»)",
  "P1. el recálculo en SQL de la herramienta da el mismo estado que el de la aplicación en todos los casos",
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
}, CHILD_TIMEOUT_MS + 10_000);

function assertCheck(name: string): void {
  const note = stderrText ? `\n--- stderr del proceso hijo ---\n${stderrText.slice(-4000)}` : "";
  if (setupError) throw new Error(`${setupError}${note}`);
  const r = results.find((x) => x.name === name);
  if (!r) throw new Error(`El proceso hijo no reportó "${name}".${note}`);
  if (!r.pass) throw new Error(`${r.message ?? "falló sin mensaje"}${note}`);
  expect(r.pass).toBe(true);
}

describe("Proceso hijo aislado (payment-reimputation.runner.ts)", () => {
  test("exit code 0 y exactamente los checks esperados", () => {
    if (setupError) throw new Error(`${setupError}\n${stderrText.slice(-4000)}`);
    expect(results.map((r) => r.name).sort()).toEqual([...EXPECTED_CHECKS].sort());
    expect(exitCode).toBe(0);
  });
});

describe("Reimputación puntual de un pago con registro de auditoría", () => {
  for (const name of EXPECTED_CHECKS) test(name, () => assertCheck(name));
});

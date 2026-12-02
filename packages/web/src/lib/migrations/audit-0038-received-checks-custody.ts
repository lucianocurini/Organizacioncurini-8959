// Auditoría de SOLO LECTURA para la migración 0038 (cartera de cheques:
// verificación de custodia + check_deliveries). Ejecuta únicamente las
// consultas SELECT fijas de abajo — sin transacción, sin DDL, sin UPDATE — y
// solo devuelve conteos e importes agregados (nunca datos de cheques ni de
// clientes). Se corre antes de migrar, después de migrar, después del deploy
// y, sobre todo, si el ejecutor informó "resultado incierto" (exit 3).
// Mismo procedimiento que audit-0037-cash-period-payment-children.ts.
//
// Uso (desde packages/web, siempre con --no-env-file):
//   bun --no-env-file src/lib/migrations/audit-0038-received-checks-custody.ts [--out <archivo.json>] [--previous <archivo.json>]
//   (DATABASE_URL y DATABASE_AUTH_TOKEN en el entorno del proceso)
//
// Fases: "pre" (ningún objeto de la 0038), "post" (las 3 columnas, la tabla
// y sus 2 índices) o "parcial" (cualquier otra combinación: alerta, la
// migración se negaría a correr). --out guarda el resultado y NUNCA
// sobrescribe un archivo existente. --previous <auditoría inmediatamente
// anterior> evalúa el estado tras un exit 3: no_aplicada /
// coincide_con_aplicada / compatible_sin_confirmar / discrepancia. Ningún
// veredicto autoriza reintentar ni levantar la pausa: es una decisión manual.
//
// Nunca imprime el token ni la URL completa. Salida: una línea
// "RESULT_JSON:{...}". Exit 0 = sin alertas (o veredicto distinto de
// discrepancia), 1 = alertas o discrepancia, 2 = uso inválido, 4 = error de
// conexión/consulta.

import { createClient, type Client } from "@libsql/client";
import { existsSync, readFileSync, writeFileSync } from "fs";
import { resolve } from "path";
import { describeDatabaseTarget } from "./run-0037-cash-period-payment-children";

export interface AuditQuery {
  key: string;
  description: string;
  sql: string;
  /** Si se indica, el valor esperado; cualquier otro valor es una alerta. */
  expect?: number;
}

// Comunes: no dependen de los objetos nuevos.
export const AUDIT_0038_COMMON: readonly AuditQuery[] = [
  { key: "columnas_0038", description: "columnas nuevas presentes en received_checks (0 a 3)",
    sql: "SELECT COUNT(*) AS c FROM pragma_table_info('received_checks') WHERE name IN ('custody_verification', 'custody_verified_at', 'custody_verified_by')" },
  { key: "tabla_entregas_existe", description: "tabla check_deliveries existe (1) o no (0)",
    sql: "SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name = 'check_deliveries'" },
  { key: "indices_entregas", description: "índices de check_deliveries presentes (0 a 2)",
    sql: "SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'index' AND name IN ('ux_check_deliveries_active_check', 'idx_check_deliveries_remittance_id')" },
  { key: "cheques_total", description: "filas en received_checks (debe ser igual antes y después de migrar)",
    sql: "SELECT COUNT(*) AS c FROM received_checks" },
  { key: "cheques_importe_cents", description: "suma de amount_cents de todos los cheques (debe ser igual antes y después)",
    sql: "SELECT COALESCE(SUM(amount_cents), 0) AS c FROM received_checks" },
  { key: "cheques_en_cartera", description: "cheques con status en_cartera",
    sql: "SELECT COUNT(*) AS c FROM received_checks WHERE status = 'en_cartera'" },
  { key: "cheques_en_cartera_importe_cents", description: "importe de los cheques en_cartera",
    sql: "SELECT COALESCE(SUM(amount_cents), 0) AS c FROM received_checks WHERE status = 'en_cartera'" },
  { key: "cheques_entregado_compania", description: "cheques con status entregado_compania",
    sql: "SELECT COUNT(*) AS c FROM received_checks WHERE status = 'entregado_compania'" },
  { key: "cheques_cobrado", description: "cheques con status cobrado",
    sql: "SELECT COUNT(*) AS c FROM received_checks WHERE status = 'cobrado'" },
  { key: "cheques_rechazado", description: "cheques con status rechazado",
    sql: "SELECT COUNT(*) AS c FROM received_checks WHERE status = 'rechazado'" },
  { key: "cheques_anulado", description: "cheques con status anulado",
    sql: "SELECT COUNT(*) AS c FROM received_checks WHERE status = 'anulado'" },
  { key: "cheques_en_rendiciones_historicas", description: "cheques que figuran en remittance_allocations (dato informativo: no son entregas)",
    sql: "SELECT COUNT(DISTINCT received_check_id) AS c FROM remittance_allocations WHERE received_check_id IS NOT NULL" },
];

// Antes de migrar: no referencia objetos nuevos.
export const AUDIT_0038_PRE: readonly AuditQuery[] = [
  { key: "a_marcar_a_verificar", description: "cheques que la migración dejará 'A verificar' (= cheques_en_cartera)",
    sql: "SELECT COUNT(*) AS c FROM received_checks WHERE status = 'en_cartera'" },
];

// Ya migrada.
export const AUDIT_0038_POST: readonly AuditQuery[] = [
  { key: "a_verificar", description: "cheques con custodia 'pendiente' (A verificar)",
    sql: "SELECT COUNT(*) AS c FROM received_checks WHERE custody_verification = 'pendiente'" },
  { key: "a_verificar_importe_cents", description: "importe de los cheques A verificar",
    sql: "SELECT COALESCE(SUM(amount_cents), 0) AS c FROM received_checks WHERE custody_verification = 'pendiente'" },
  { key: "verificados", description: "cheques con custodia 'verificado'",
    sql: "SELECT COUNT(*) AS c FROM received_checks WHERE custody_verification = 'verificado'" },
  { key: "sin_marca_de_custodia", description: "cheques sin marca de custodia (recibidos después de migrar, o fuera de cartera al migrar)",
    sql: "SELECT COUNT(*) AS c FROM received_checks WHERE custody_verification IS NULL" },
  { key: "a_verificar_fuera_de_cartera", description: "cheques A verificar que ya no están en_cartera (p. ej. se anuló su cobro después de migrar)",
    sql: "SELECT COUNT(*) AS c FROM received_checks WHERE custody_verification = 'pendiente' AND status <> 'en_cartera'" },
  { key: "custodia_invalida", expect: 0, description: "valores de custodia fuera de NULL/pendiente/verificado",
    sql: "SELECT COUNT(*) AS c FROM received_checks WHERE custody_verification IS NOT NULL AND custody_verification NOT IN ('pendiente', 'verificado')" },
  { key: "verificados_sin_quien_o_cuando", expect: 0, description: "verificados sin usuario o sin fecha de verificación",
    sql: "SELECT COUNT(*) AS c FROM received_checks WHERE custody_verification = 'verificado' AND (custody_verified_by IS NULL OR custody_verified_at IS NULL)" },
  { key: "entregas_total", description: "filas en check_deliveries (0 justo después de migrar: no se reconstruyen entregas)",
    sql: "SELECT COUNT(*) AS c FROM check_deliveries" },
  { key: "entregas_activas", description: "entregas en estado entregado o devolucion_pendiente",
    sql: "SELECT COUNT(*) AS c FROM check_deliveries WHERE status IN ('entregado', 'devolucion_pendiente')" },
  { key: "entregas_activas_duplicadas", expect: 0, description: "cheques con más de una entrega activa",
    sql: "SELECT COUNT(*) AS c FROM (SELECT received_check_id FROM check_deliveries WHERE status IN ('entregado', 'devolucion_pendiente') GROUP BY received_check_id HAVING COUNT(*) > 1)" },
  { key: "entregas_de_cheque_inexistente", expect: 0, description: "entregas que apuntan a un cheque que no existe",
    sql: "SELECT COUNT(*) AS c FROM check_deliveries d WHERE NOT EXISTS (SELECT 1 FROM received_checks r WHERE r.id = d.received_check_id)" },
  { key: "entregas_activas_con_cheque_no_entregado", expect: 0, description: "entregas activas cuyo cheque no está entregado_compania",
    sql: "SELECT COUNT(*) AS c FROM check_deliveries d INNER JOIN received_checks r ON r.id = d.received_check_id WHERE d.status IN ('entregado', 'devolucion_pendiente') AND r.status <> 'entregado_compania'" },
  { key: "entregas_importe_distinto", expect: 0, description: "entregas cuyo importe no es el del cheque completo",
    sql: "SELECT COUNT(*) AS c FROM check_deliveries d INNER JOIN received_checks r ON r.id = d.received_check_id WHERE d.amount_cents <> r.amount_cents" },
];

export type Audit0038Phase = "pre" | "post" | "parcial";

export interface Audit0038Result {
  phase: Audit0038Phase;
  values: Record<string, number>;
  alerts: Array<{ key: string; value: number; expected: number; description: string }>;
}

function assertReadOnly(q: AuditQuery): void {
  if (!/^\s*SELECT\b/i.test(q.sql) || /;\s*\S/.test(q.sql)) throw new Error(`Consulta de auditoría no permitida: ${q.key}`);
}

export async function runAudit0038(client: Client): Promise<Audit0038Result> {
  const values: Record<string, number> = {};
  const alerts: Audit0038Result["alerts"] = [];
  const run = async (queries: readonly AuditQuery[]) => {
    for (const q of queries) {
      assertReadOnly(q);
      const rs = await client.execute(q.sql);
      const value = Number((rs.rows[0] as any)?.c ?? 0);
      values[q.key] = value;
      if (q.expect !== undefined && value !== q.expect) alerts.push({ key: q.key, value, expected: q.expect, description: q.description });
    }
  };
  await run(AUDIT_0038_COMMON);
  const objects = values.columnas_0038! + values.tabla_entregas_existe! + values.indices_entregas!;
  const phase: Audit0038Phase = objects === 0 ? "pre" : objects === 6 ? "post" : "parcial";
  if (phase === "pre") await run(AUDIT_0038_PRE);
  else if (phase === "post") await run(AUDIT_0038_POST);
  else {
    alerts.push({
      key: "objetos_0038", value: objects, expected: 6,
      description: "la 0038 está aplicada a medias (columnas, tabla o índices): el ejecutor se negaría a correr",
    });
  }
  return { phase, values, alerts };
}

// ─── Después de un exit 3 del ejecutor (resultado incierto) ───────────────
//
// El auditor solo describe el estado actual; "post" NO alcanza para seguir.
// Se compara contra la auditoría INMEDIATAMENTE ANTERIOR a la ejecución
// incierta. En todos los casos: mantener la pausa y no reintentar solo.

export type UncertainCommitVerdict =
  | "no_aplicada"               // idéntico al anterior (pre) y había algo por aplicar
  | "coincide_con_aplicada"     // pasó exactamente al estado que la ejecución debía producir
  | "compatible_sin_confirmar"  // ya estaba migrada y quedó igual
  | "discrepancia";             // cualquier otra cosa: frenar y revisar

export interface UncertainCommitAssessment0038 {
  verdict: UncertainCommitVerdict;
  message: string;
}

const KEEP_PAUSED = "Mantené la pausa de escrituras. No reintentes automáticamente: la decisión de continuar es manual.";

/** Valores que la migración nunca cambia: si alguno difiere, hubo escrituras o un problema mayor. */
const INVARIANT_KEYS = [
  "cheques_total", "cheques_importe_cents", "cheques_en_cartera", "cheques_en_cartera_importe_cents",
  "cheques_entregado_compania", "cheques_cobrado", "cheques_rechazado", "cheques_anulado", "cheques_en_rendiciones_historicas",
] as const;

export function assessUncertainCommit0038(previous: Audit0038Result, current: Audit0038Result): UncertainCommitAssessment0038 {
  const pv = previous.values, cv = current.values;
  const result = (verdict: UncertainCommitVerdict, message: string) => ({ verdict, message: `${message} ${KEEP_PAUSED}` });

  const changed = INVARIANT_KEYS.filter((k) => (pv[k] ?? 0) !== (cv[k] ?? 0));
  if (changed.length > 0) {
    return result("discrepancia", `Cambiaron datos de cheques que la migración nunca toca (${changed.join(", ")}): hubo escrituras durante la pausa o un problema mayor. Frená y revisá.`);
  }
  if (previous.phase === "parcial" || current.phase === "parcial" || current.alerts.length > 0) {
    return result("discrepancia", `La base está aplicada a medias o la auditoría actual tiene ${current.alerts.length} alerta(s). Frená y revisá.`);
  }
  if (previous.phase === "pre" && current.phase === "pre") {
    return result("no_aplicada", `La base está igual que en la auditoría anterior (sin objetos de la 0038): la ejecución no se aplicó.`);
  }
  if (previous.phase === "pre" && current.phase === "post") {
    const ok = cv.a_verificar === pv.a_marcar_a_verificar
      && cv.a_verificar_importe_cents === pv.cheques_en_cartera_importe_cents
      && cv.verificados === 0 && cv.entregas_total === 0 && cv.a_verificar_fuera_de_cartera === 0;
    return ok
      ? result("coincide_con_aplicada", `El estado coincide con el que la ejecución debía dejar (${cv.a_verificar} cheque(s) A verificar, ninguna entrega), pero no se pudo confirmar el resultado de esa ejecución.`)
      : result("discrepancia", `La base quedó migrada pero no como se esperaba (A verificar ${cv.a_verificar}/${pv.a_marcar_a_verificar}, entregas ${cv.entregas_total}). Frená y revisá.`);
  }
  if (previous.phase === "post" && current.phase === "post") {
    const same = ["a_verificar", "a_verificar_importe_cents", "verificados", "sin_marca_de_custodia", "entregas_total", "entregas_activas"]
      .every((k) => (pv[k] ?? 0) === (cv[k] ?? 0));
    return same
      ? result("compatible_sin_confirmar", "La base ya estaba migrada y quedó igual: compatible con lo esperado, pero no se pudo confirmar el resultado de esa ejecución.")
      : result("discrepancia", "La base ya estaba migrada pero cambiaron sus marcas de custodia o entregas. Frená y revisá.");
  }
  return result("discrepancia", `Transición inesperada (${previous.phase} → ${current.phase}). Frená y revisá.`);
}

function parseArgs(argv: string[]): { out: string | null; previous: string | null } | null {
  let out: string | null = null, previous: string | null = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if ((a === "--out" || a === "--previous") && argv[i + 1] && !argv[i + 1]!.startsWith("--")) {
      if (a === "--out") out = argv[++i]!; else previous = argv[++i]!;
    } else {
      return null;
    }
  }
  return { out, previous };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (!args) {
    console.error("Uso: bun audit-0038-received-checks-custody.ts [--out <archivo.json>] [--previous <auditoría-anterior.json>]");
    process.exit(2);
  }
  if (args.out && existsSync(args.out)) {
    console.error("El archivo de --out ya existe: no se sobrescribe.");
    process.exit(2);
  }
  let previous: Audit0038Result | null = null;
  if (args.previous) {
    try {
      previous = JSON.parse(readFileSync(args.previous, "utf8")) as Audit0038Result;
      if (!previous || !["pre", "post", "parcial"].includes(previous.phase) || typeof previous.values !== "object") throw new Error("formato");
    } catch {
      console.error("No se pudo leer la auditoría anterior (--previous).");
      process.exit(2);
    }
  }
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error("Falta DATABASE_URL.");
    process.exit(2);
  }
  // libsql crea el archivo si no existe: nunca se audita un archivo inexistente.
  if (url.startsWith("file:") && !existsSync(resolve(url.slice("file:".length)))) {
    console.error("El archivo de DATABASE_URL no existe.");
    process.exit(2);
  }
  console.log(`Auditoría 0038 (solo lectura) — destino: ${describeDatabaseTarget(url)}`);
  const client = createClient({ url, authToken: process.env.DATABASE_AUTH_TOKEN });
  let code = 0;
  try {
    const result = await runAudit0038(client);
    if (args.out) writeFileSync(args.out, JSON.stringify(result, null, 2), { flag: "wx" });
    if (previous) {
      const assessment = assessUncertainCommit0038(previous, result);
      console.log(`RESULT_JSON:${JSON.stringify({ ...result, assessment })}`);
      console.log(`Evaluación tras resultado incierto: ${assessment.verdict} — ${assessment.message}`);
      code = assessment.verdict === "discrepancia" ? 1 : 0;
    } else {
      console.log(`RESULT_JSON:${JSON.stringify(result)}`);
      code = result.alerts.length > 0 ? 1 : 0;
    }
  } catch (e: any) {
    console.log(`RESULT_JSON:${JSON.stringify({ error: String(e?.message ?? e) })}`);
    code = 4;
  } finally {
    client.close();
  }
  process.exit(code);
}

if (import.meta.main) await main();

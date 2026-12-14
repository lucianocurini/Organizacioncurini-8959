// Auditoría de SOLO LECTURA para la migración 0040 (cuotas "Pagada
// (histórico)"). Ejecuta únicamente las lecturas fijas de snapshot-0040-…
// (SELECT y PRAGMA de lectura) — sin transacción, sin DDL, sin UPDATE — y solo
// devuelve conteos, importes agregados y huellas sha256 (nunca datos de
// cuotas, pólizas ni clientes). Mismo procedimiento que
// audit-0039-received-checks-out-of-portfolio.ts. Guía operativa:
// GUIA-0040-installment-historical-paid.md.
//
// Uso (desde packages/web, siempre con --no-env-file):
//   bun --no-env-file src/lib/migrations/audit-0040-installment-historical-paid.ts [--out <archivo.json>] [--previous <archivo.json>]
//   (DATABASE_URL y DATABASE_AUTH_TOKEN en el entorno del proceso)
//
// Fases: "pre" (ningún objeto de la 0040), "post" (los 13 con la definición
// exacta) o "parcial" (algunos, o con otra definición: alerta, el ejecutor se
// negaría a correr). --out guarda el resultado y NUNCA sobrescribe un archivo
// existente.
//
// --previous <auditoría inmediatamente anterior> compara ambas fotos. Sirve
// para verificar la ejecución (esperado: coincide_con_aplicada) y, sobre todo,
// para evaluar un exit 3 del ejecutor: no_aplicada / coincide_con_aplicada /
// compatible_sin_confirmar / discrepancia. Solo vale comparar fotos tomadas
// DENTRO de la misma pausa de escrituras. Ningún veredicto autoriza reintentar
// ni levantar la pausa: es una decisión manual.
//
// Nunca imprime el token ni la URL completa. Salida: una línea
// "RESULT_JSON:{...}". Exit 0 = sin alertas (o veredicto distinto de
// discrepancia), 1 = alertas o discrepancia, 2 = uso inválido, 4 = error de
// conexión/consulta.

import { createClient, type Client } from "@libsql/client";
import { existsSync, readFileSync, writeFileSync } from "fs";
import { resolve } from "path";
import { describeDatabaseTarget } from "./run-0037-cash-period-payment-children";
import { MIGRATION_0040_STATEMENTS } from "./apply-0040-installment-historical-paid";
import { takeSnapshot0040, invariantKeys0040 } from "./snapshot-0040-installment-historical-paid";

export type Audit0040Phase = "pre" | "post" | "parcial";

export interface Audit0040Result {
  phase: Audit0040Phase;
  schemaFingerprint: string;
  installmentsFingerprint: string;
  definition0040Ok: boolean;
  values: Record<string, number>;
  alerts: Array<{ key: string; value: number; expected: number; description: string }>;
}

const OBJECTS_TOTAL = MIGRATION_0040_STATEMENTS.length;

/** Con la 0040 aplicada, estos valores deben ser 0 siempre (también después del deploy y de usar la función). */
export const AUDIT_0040_POST_EXPECT_ZERO: ReadonlyArray<readonly [string, string]> = [
  ["marca_estado_no_pagada", "cuotas con marca histórica cuyo estado no es 'pagada'"],
  ["marca_evento_invalido", "cuotas cuya marca no apunta a un evento 'marcar' de esa misma cuota y póliza"],
  ["marca_ya_revertida", "cuotas con marca vigente que ya tiene un evento 'revertir'"],
  ["marca_con_pago_activo", "cuotas marcadas que tienen un pago no anulado"],
  ["marca_con_rendicion", "cuotas marcadas que figuran rendidas o en una rendición"],
  ["evento_revertir_sin_original", "eventos 'revertir' que no apuntan a un 'marcar' de la misma cuota"],
  ["eventos_usuario_inexistente", "eventos registrados por un usuario que no existe"],
];

/** Lectura de solo lectura: el cliente solo recibe SELECT y PRAGMA de lectura. */
function readOnlyClient(client: Client) {
  return {
    async execute(sql: string) {
      const s = sql.trim();
      const pragmaOk = /^PRAGMA\s+(table_info|foreign_key_list)\s*\(\s*policy_installments\s*\)$/i.test(s);
      if (!(/^SELECT\b/i.test(s) || pragmaOk) || /;\s*\S/.test(s)) throw new Error("Consulta de auditoría no permitida.");
      const rs = await client.execute(s);
      return { rows: rs.rows as any[] };
    },
  };
}

export async function runAudit0040(client: Client): Promise<Audit0040Result> {
  const snap = await takeSnapshot0040(readOnlyClient(client));
  const alerts: Audit0040Result["alerts"] = [];
  let phase: Audit0040Phase;
  if (snap.objects0040 === 0) phase = "pre";
  else if (snap.objects0040 === OBJECTS_TOTAL && snap.definition0040Ok) phase = "post";
  else {
    phase = "parcial";
    alerts.push({
      key: "objetos_0040", value: snap.objects0040, expected: OBJECTS_TOTAL,
      description: "la 0040 está aplicada a medias o con otra definición: el ejecutor se negaría a correr",
    });
  }
  if (phase === "post") {
    for (const [key, description] of AUDIT_0040_POST_EXPECT_ZERO) {
      const value = snap.values[key] ?? 0;
      if (value !== 0) alerts.push({ key, value, expected: 0, description });
    }
  }
  return {
    phase, schemaFingerprint: snap.schemaFingerprint, installmentsFingerprint: snap.installmentsFingerprint,
    definition0040Ok: snap.definition0040Ok, values: snap.values, alerts,
  };
}

// ─── Comparación con la auditoría inmediatamente anterior ────────────────

export type Verdict0040 =
  | "no_aplicada"               // igual que la anterior (pre) y había algo por aplicar
  | "coincide_con_aplicada"     // pasó exactamente al estado que la migración debía producir
  | "compatible_sin_confirmar"  // ya estaba migrada y quedó igual
  | "discrepancia";             // cualquier otra cosa: frenar y revisar

export interface Assessment0040 {
  verdict: Verdict0040;
  message: string;
}

const KEEP_PAUSED = "Mantené la pausa de escrituras. No reintentes automáticamente: la decisión de continuar es manual.";

export function assessAgainstPrevious0040(previous: Audit0040Result, current: Audit0040Result): Assessment0040 {
  const pv = previous.values, cv = current.values;
  const result = (verdict: Verdict0040, message: string) => ({ verdict, message: `${message} ${KEEP_PAUSED}` });

  const changed = invariantKeys0040(pv).filter((k) => (pv[k] ?? 0) !== (cv[k] ?? 0));
  if (changed.length > 0) {
    return result("discrepancia", `Cambiaron conteos o importes que la migración nunca toca (${changed.join(", ")}): hubo escrituras durante la pausa o un problema mayor. Frená y revisá.`);
  }
  if (previous.installmentsFingerprint !== current.installmentsFingerprint) {
    return result("discrepancia", "Cambió algún dato de cuotas existentes (estado, importe, vencimiento, nota u otra columna previa): la migración nunca lo hace. Frená y revisá.");
  }
  if (previous.schemaFingerprint !== current.schemaFingerprint) {
    return result("discrepancia", "Cambió el esquema fuera de los objetos de la 0040. Frená y revisá.");
  }
  if (previous.phase === "parcial" || current.phase === "parcial" || current.alerts.length > 0) {
    return result("discrepancia", `La base está aplicada a medias o la auditoría actual tiene ${current.alerts.length} alerta(s). Frená y revisá.`);
  }
  if (previous.phase === "pre" && current.phase === "pre") {
    return result("no_aplicada", "La base está igual que en la auditoría anterior (sin objetos de la 0040): la migración no se aplicó.");
  }
  if (previous.phase === "pre" && current.phase === "post") {
    const ok = (cv.columnas_policy_installments ?? 0) === (pv.columnas_policy_installments ?? 0) + 1
      && (cv.objetos_esquema ?? 0) === (pv.objetos_esquema ?? 0) + (OBJECTS_TOTAL - 1)
      && cv.cuotas_marcadas === 0 && cv.eventos === 0 && current.definition0040Ok;
    return ok
      ? result("coincide_con_aplicada", "El estado coincide exactamente con el que la migración debía dejar: solo se agregaron la tabla de eventos, sus índices, la columna y los triggers; ninguna cuota quedó marcada y no cambió ningún dato.")
      : result("discrepancia", `La base quedó migrada pero no como se esperaba (columnas ${pv.columnas_policy_installments}→${cv.columnas_policy_installments}, objetos ${pv.objetos_esquema}→${cv.objetos_esquema}, marcadas ${cv.cuotas_marcadas}, eventos ${cv.eventos}). Frená y revisá.`);
  }
  if (previous.phase === "post" && current.phase === "post") {
    const same = ["columnas_policy_installments", "objetos_esquema", "cuotas_marcadas", "cuotas_marcadas_importe_cents", "eventos"]
      .every((k) => (pv[k] ?? 0) === (cv[k] ?? 0));
    return same
      ? result("compatible_sin_confirmar", "La base ya estaba migrada y quedó igual: compatible con lo esperado.")
      : result("discrepancia", "La base ya estaba migrada pero cambiaron sus marcas o eventos. Frená y revisá.");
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
    console.error("Uso: bun audit-0040-installment-historical-paid.ts [--out <archivo.json>] [--previous <auditoría-anterior.json>]");
    process.exit(2);
  }
  if (args.out && existsSync(args.out)) {
    console.error("El archivo de --out ya existe: no se sobrescribe.");
    process.exit(2);
  }
  let previous: Audit0040Result | null = null;
  if (args.previous) {
    try {
      previous = JSON.parse(readFileSync(args.previous, "utf8")) as Audit0040Result;
      if (!previous || !["pre", "post", "parcial"].includes(previous.phase) || typeof previous.values !== "object"
        || typeof previous.installmentsFingerprint !== "string" || typeof previous.schemaFingerprint !== "string") throw new Error("formato");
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
  console.log(`Auditoría 0040 (solo lectura) — destino: ${describeDatabaseTarget(url)}`);
  const client = createClient({ url, authToken: process.env.DATABASE_AUTH_TOKEN });
  let code = 0;
  try {
    const result = await runAudit0040(client);
    if (args.out) writeFileSync(args.out, JSON.stringify(result, null, 2), { flag: "wx" });
    if (previous) {
      const assessment = assessAgainstPrevious0040(previous, result);
      console.log(`RESULT_JSON:${JSON.stringify({ ...result, assessment })}`);
      console.log(`Comparación con la auditoría anterior: ${assessment.verdict} — ${assessment.message}`);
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

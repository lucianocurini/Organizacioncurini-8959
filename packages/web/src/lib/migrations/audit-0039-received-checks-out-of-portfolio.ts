// Auditoría de SOLO LECTURA para la migración 0039 (cheques históricos
// "Fuera de cartera"). Ejecuta únicamente las lecturas fijas de
// snapshot-0039-… (SELECT y PRAGMA de lectura) — sin transacción, sin DDL,
// sin UPDATE — y solo devuelve conteos, importes agregados y huellas sha256
// (nunca datos de cheques ni de clientes). Mismo procedimiento que
// audit-0038-received-checks-custody.ts. Guía operativa:
// GUIA-0039-received-checks-out-of-portfolio.md.
//
// Uso (desde packages/web, siempre con --no-env-file):
//   bun --no-env-file src/lib/migrations/audit-0039-received-checks-out-of-portfolio.ts [--out <archivo.json>] [--previous <archivo.json>]
//   (DATABASE_URL y DATABASE_AUTH_TOKEN en el entorno del proceso)
//
// Fases: "pre" (ninguna columna de la 0039), "post" (las 2 columnas con la
// definición exacta) o "parcial" (una sola columna, o definición distinta:
// alerta, el ejecutor se negaría a correr). --out guarda el resultado y NUNCA
// sobrescribe un archivo existente.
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
import { takeSnapshot0039, invariantKeys0039 } from "./snapshot-0039-received-checks-out-of-portfolio";

export type Audit0039Phase = "pre" | "post" | "parcial";

export interface Audit0039Result {
  phase: Audit0039Phase;
  schemaFingerprint: string;
  checksFingerprint: string;
  columns0039DefinitionOk: boolean;
  values: Record<string, number>;
  alerts: Array<{ key: string; value: number; expected: number; description: string }>;
}

/** Con la 0039 aplicada, estos valores deben ser 0 siempre (también después del deploy). */
export const AUDIT_0039_POST_EXPECT_ZERO: ReadonlyArray<readonly [string, string]> = [
  ["fuera_de_cartera_marca_incompleta", "cheques con fecha de marca sin usuario, o usuario sin fecha"],
  ["fuera_de_cartera_no_historico", "marcados fuera de cartera que no son históricos pendientes (custodia distinta de 'pendiente')"],
  ["fuera_de_cartera_usuario_inexistente", "marcados por un usuario que no existe"],
  ["fuera_de_cartera_con_entrega_activa", "marcados fuera de cartera que figuran con una entrega activa"],
];

/** Lectura de solo lectura: el cliente solo recibe SELECT y PRAGMA de lectura. */
function readOnlyClient(client: Client) {
  return {
    async execute(sql: string) {
      const s = sql.trim();
      const pragmaOk = /^PRAGMA\s+(table_info|foreign_key_list)\s*\(\s*received_checks\s*\)$/i.test(s);
      if (!(/^SELECT\b/i.test(s) || pragmaOk) || /;\s*\S/.test(s)) throw new Error("Consulta de auditoría no permitida.");
      const rs = await client.execute(s);
      return { rows: rs.rows as any[] };
    },
  };
}

export async function runAudit0039(client: Client): Promise<Audit0039Result> {
  const snap = await takeSnapshot0039(readOnlyClient(client));
  const alerts: Audit0039Result["alerts"] = [];
  let phase: Audit0039Phase;
  if (snap.columns0039 === 0) phase = "pre";
  else if (snap.columns0039 === 2 && snap.columns0039DefinitionOk) phase = "post";
  else {
    phase = "parcial";
    alerts.push({
      key: "columnas_0039", value: snap.columns0039, expected: 2,
      description: "la 0039 está aplicada a medias o con otra definición: el ejecutor se negaría a correr",
    });
  }
  if (phase === "post") {
    for (const [key, description] of AUDIT_0039_POST_EXPECT_ZERO) {
      const value = snap.values[key] ?? 0;
      if (value !== 0) alerts.push({ key, value, expected: 0, description });
    }
  }
  return {
    phase, schemaFingerprint: snap.schemaFingerprint, checksFingerprint: snap.checksFingerprint,
    columns0039DefinitionOk: snap.columns0039DefinitionOk, values: snap.values, alerts,
  };
}

// ─── Comparación con la auditoría inmediatamente anterior ────────────────

export type Verdict0039 =
  | "no_aplicada"               // igual que la anterior (pre) y había algo por aplicar
  | "coincide_con_aplicada"     // pasó exactamente al estado que la migración debía producir
  | "compatible_sin_confirmar"  // ya estaba migrada y quedó igual
  | "discrepancia";             // cualquier otra cosa: frenar y revisar

export interface Assessment0039 {
  verdict: Verdict0039;
  message: string;
}

const KEEP_PAUSED = "Mantené la pausa de escrituras. No reintentes automáticamente: la decisión de continuar es manual.";

export function assessAgainstPrevious0039(previous: Audit0039Result, current: Audit0039Result): Assessment0039 {
  const pv = previous.values, cv = current.values;
  const result = (verdict: Verdict0039, message: string) => ({ verdict, message: `${message} ${KEEP_PAUSED}` });

  const changed = invariantKeys0039(pv).filter((k) => (pv[k] ?? 0) !== (cv[k] ?? 0));
  if (changed.length > 0) {
    return result("discrepancia", `Cambiaron conteos o importes que la migración nunca toca (${changed.join(", ")}): hubo escrituras durante la pausa o un problema mayor. Frená y revisá.`);
  }
  if (previous.checksFingerprint !== current.checksFingerprint) {
    return result("discrepancia", "Cambió algún dato de cheques existentes (estado, importe, custodia u otra columna previa): la migración nunca lo hace. Frená y revisá.");
  }
  if (previous.schemaFingerprint !== current.schemaFingerprint) {
    return result("discrepancia", "Cambió el esquema fuera de las dos columnas de la 0039. Frená y revisá.");
  }
  if (previous.phase === "parcial" || current.phase === "parcial" || current.alerts.length > 0) {
    return result("discrepancia", `La base está aplicada a medias o la auditoría actual tiene ${current.alerts.length} alerta(s). Frená y revisá.`);
  }
  if (previous.phase === "pre" && current.phase === "pre") {
    return result("no_aplicada", "La base está igual que en la auditoría anterior (sin columnas de la 0039): la migración no se aplicó.");
  }
  if (previous.phase === "pre" && current.phase === "post") {
    const ok = (cv.columnas_received_checks ?? 0) === (pv.columnas_received_checks ?? 0) + 2
      && cv.columnas_0039_no_nulas === 0 && cv.fuera_de_cartera === 0 && current.columns0039DefinitionOk;
    return ok
      ? result("coincide_con_aplicada", "El estado coincide exactamente con el que la migración debía dejar: solo se agregaron las 2 columnas, en NULL para todos los cheques, y no cambió ningún dato.")
      : result("discrepancia", `La base quedó migrada pero no como se esperaba (columnas ${pv.columnas_received_checks}→${cv.columnas_received_checks}, no nulas ${cv.columnas_0039_no_nulas}). Frená y revisá.`);
  }
  if (previous.phase === "post" && current.phase === "post") {
    const same = ["columnas_received_checks", "fuera_de_cartera", "fuera_de_cartera_importe_cents", "columnas_0039_no_nulas"]
      .every((k) => (pv[k] ?? 0) === (cv[k] ?? 0));
    return same
      ? result("compatible_sin_confirmar", "La base ya estaba migrada y quedó igual: compatible con lo esperado.")
      : result("discrepancia", "La base ya estaba migrada pero cambiaron sus marcas de fuera de cartera. Frená y revisá.");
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
    console.error("Uso: bun audit-0039-received-checks-out-of-portfolio.ts [--out <archivo.json>] [--previous <auditoría-anterior.json>]");
    process.exit(2);
  }
  if (args.out && existsSync(args.out)) {
    console.error("El archivo de --out ya existe: no se sobrescribe.");
    process.exit(2);
  }
  let previous: Audit0039Result | null = null;
  if (args.previous) {
    try {
      previous = JSON.parse(readFileSync(args.previous, "utf8")) as Audit0039Result;
      if (!previous || !["pre", "post", "parcial"].includes(previous.phase) || typeof previous.values !== "object"
        || typeof previous.checksFingerprint !== "string" || typeof previous.schemaFingerprint !== "string") throw new Error("formato");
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
  console.log(`Auditoría 0039 (solo lectura) — destino: ${describeDatabaseTarget(url)}`);
  const client = createClient({ url, authToken: process.env.DATABASE_AUTH_TOKEN });
  let code = 0;
  try {
    const result = await runAudit0039(client);
    if (args.out) writeFileSync(args.out, JSON.stringify(result, null, 2), { flag: "wx" });
    if (previous) {
      const assessment = assessAgainstPrevious0039(previous, result);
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

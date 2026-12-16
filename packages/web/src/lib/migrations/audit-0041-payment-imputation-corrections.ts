// Auditoría de SOLO LECTURA para la migración 0041 (registro de correcciones
// de imputación). Ejecuta únicamente las lecturas fijas de snapshot-0041-…
// (SELECT y PRAGMA de lectura) — sin transacción, sin DDL, sin UPDATE — y solo
// devuelve conteos, importes agregados y huellas sha256. Mismo procedimiento
// que audit-0040-installment-historical-paid.ts.
//
// Uso (desde packages/web, siempre con --no-env-file):
//   bun --no-env-file src/lib/migrations/audit-0041-payment-imputation-corrections.ts [--out <archivo.json>] [--previous <archivo.json>]
//
// Fases: "pre" (ningún objeto de la 0041), "post" (los 5 con la definición
// exacta) o "parcial" (alerta). --out NUNCA sobrescribe. --previous compara
// con la auditoría inmediatamente anterior: no_aplicada / coincide_con_aplicada
// / compatible_sin_confirmar / discrepancia. Ningún veredicto autoriza reintentar.
//
// Exit 0 = sin alertas (o veredicto distinto de discrepancia), 1 = alertas o
// discrepancia, 2 = uso inválido, 4 = error de conexión/consulta.

import { createClient, type Client } from "@libsql/client";
import { existsSync, readFileSync, writeFileSync } from "fs";
import { resolve } from "path";
import { describeDatabaseTarget } from "./run-0037-cash-period-payment-children";
import { MIGRATION_0041_STATEMENTS } from "./apply-0041-payment-imputation-corrections";
import { takeSnapshot0041, invariantKeys0041 } from "./snapshot-0041-payment-imputation-corrections";

export type Audit0041Phase = "pre" | "post" | "parcial";

export interface Audit0041Result {
  phase: Audit0041Phase;
  schemaFingerprint: string;
  dataFingerprint: string;
  definition0041Ok: boolean;
  values: Record<string, number>;
  alerts: Array<{ key: string; value: number; expected: number; description: string }>;
}

const OBJECTS_TOTAL = MIGRATION_0041_STATEMENTS.length;

/** Lectura de solo lectura: el cliente solo recibe SELECT y PRAGMA table_info. */
export function readOnlyClient0041(client: Client) {
  return {
    async execute(sql: string, params: any[] = []) {
      const s = sql.trim();
      const pragmaOk = /^PRAGMA\s+table_info\s*\(\s*[a-z_]+\s*\)$/i.test(s);
      if (!(/^SELECT\b/i.test(s) || pragmaOk) || /;\s*\S/.test(s)) throw new Error("Consulta de auditoría no permitida.");
      const rs = await client.execute({ sql: s, args: params });
      return { rows: rs.rows as any[] };
    },
  };
}

export async function runAudit0041(client: Client): Promise<Audit0041Result> {
  const snap = await takeSnapshot0041(readOnlyClient0041(client));
  const alerts: Audit0041Result["alerts"] = [];
  let phase: Audit0041Phase;
  if (snap.objects0041 === 0) phase = "pre";
  else if (snap.objects0041 === OBJECTS_TOTAL && snap.definition0041Ok) phase = "post";
  else {
    phase = "parcial";
    alerts.push({ key: "objetos_0041", value: snap.objects0041, expected: OBJECTS_TOTAL, description: "la 0041 está aplicada a medias o con otra definición" });
  }
  return { phase, schemaFingerprint: snap.schemaFingerprint, dataFingerprint: snap.dataFingerprint, definition0041Ok: snap.definition0041Ok, values: snap.values, alerts };
}

export type Verdict0041 = "no_aplicada" | "coincide_con_aplicada" | "compatible_sin_confirmar" | "discrepancia";

export function assessAgainstPrevious0041(previous: Audit0041Result, current: Audit0041Result): { verdict: Verdict0041; message: string } {
  const KEEP = "No reintentes automáticamente: la decisión de continuar es manual.";
  const result = (verdict: Verdict0041, message: string) => ({ verdict, message: `${message} ${KEEP}` });
  const pv = previous.values, cv = current.values;
  const changed = invariantKeys0041(pv).filter((k) => (pv[k] ?? 0) !== (cv[k] ?? 0));
  if (changed.length > 0) return result("discrepancia", `Cambiaron conteos o importes que la migración nunca toca (${changed.join(", ")}).`);
  if (previous.dataFingerprint !== current.dataFingerprint) return result("discrepancia", "Cambió alguna fila de datos existente: la migración nunca lo hace.");
  if (previous.schemaFingerprint !== current.schemaFingerprint) return result("discrepancia", "Cambió el esquema fuera de los objetos de la 0041.");
  if (previous.phase === "parcial" || current.phase === "parcial" || current.alerts.length > 0) return result("discrepancia", "La base está aplicada a medias o la auditoría actual tiene alertas.");
  if (previous.phase === "pre" && current.phase === "pre") return result("no_aplicada", "La base está igual que en la auditoría anterior: la migración no se aplicó.");
  if (previous.phase === "pre" && current.phase === "post") {
    return (cv.correcciones ?? 0) === 0 && current.definition0041Ok
      ? result("coincide_con_aplicada", "Solo se agregaron la tabla de correcciones, su índice y sus triggers; el registro está vacío y no cambió ningún dato.")
      : result("discrepancia", `La base quedó migrada pero no como se esperaba (correcciones ${cv.correcciones}).`);
  }
  if (previous.phase === "post" && current.phase === "post") {
    return (pv.correcciones ?? 0) === (cv.correcciones ?? 0)
      ? result("compatible_sin_confirmar", "La base ya estaba migrada y quedó igual.")
      : result("discrepancia", "La base ya estaba migrada pero cambió el registro de correcciones.");
  }
  return result("discrepancia", `Transición inesperada (${previous.phase} → ${current.phase}).`);
}

function parseArgs(argv: string[]): { out: string | null; previous: string | null } | null {
  let out: string | null = null, previous: string | null = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if ((a === "--out" || a === "--previous") && argv[i + 1] && !argv[i + 1]!.startsWith("--")) {
      if (a === "--out") out = argv[++i]!; else previous = argv[++i]!;
    } else return null;
  }
  return { out, previous };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (!args) { console.error("Uso: bun audit-0041-payment-imputation-corrections.ts [--out <archivo.json>] [--previous <auditoría-anterior.json>]"); process.exit(2); }
  if (args.out && existsSync(args.out)) { console.error("El archivo de --out ya existe: no se sobrescribe."); process.exit(2); }
  let previous: Audit0041Result | null = null;
  if (args.previous) {
    try {
      previous = JSON.parse(readFileSync(args.previous, "utf8")) as Audit0041Result;
      if (!previous || !["pre", "post", "parcial"].includes(previous.phase) || typeof previous.values !== "object" || typeof previous.dataFingerprint !== "string") throw new Error("formato");
    } catch { console.error("No se pudo leer la auditoría anterior (--previous)."); process.exit(2); }
  }
  const url = process.env.DATABASE_URL;
  if (!url) { console.error("Falta DATABASE_URL."); process.exit(2); }
  if (url.startsWith("file:") && !existsSync(resolve(url.slice("file:".length)))) { console.error("El archivo de DATABASE_URL no existe."); process.exit(2); }
  console.log(`Auditoría 0041 (solo lectura) — destino: ${describeDatabaseTarget(url)}`);
  const client = createClient({ url, authToken: process.env.DATABASE_AUTH_TOKEN });
  let code = 0;
  try {
    const result = await runAudit0041(client);
    if (args.out) writeFileSync(args.out, JSON.stringify(result, null, 2), { flag: "wx" });
    if (previous) {
      const assessment = assessAgainstPrevious0041(previous, result);
      console.log(`RESULT_JSON:${JSON.stringify({ ...result, assessment })}`);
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

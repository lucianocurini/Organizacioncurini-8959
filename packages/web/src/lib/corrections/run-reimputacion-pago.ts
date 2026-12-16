// Ejecutor de una reimputación PUNTUAL de un pago hijo de lote
// (payment-reimputation.ts) en UNA sola transacción de escritura
// (client.transaction("write")): mueve el pago, recalcula ambas cuotas y
// registra el evento en payment_imputation_corrections (migración 0041). Si
// cualquier paso falla —incluido el registro del evento— se revierte TODO.
// Guía operativa: src/lib/migrations/GUIA-0041-reimputacion-pago.md.
//
// Uso (desde packages/web, siempre con `bun --no-env-file`):
//   bun --no-env-file src/lib/corrections/run-reimputacion-pago.ts \
//     --payment <id> --batch <id> --policy <id> --from <cuotaId> --to <cuotaId> \
//     --amount-cents <n> --authorized-by <userId admin> --reason-file <archivo.txt> [--commit]
//
//   --commit   Aplica y confirma. Único modo admitido contra la base real.
//   (sin flag) ENSAYO: ejecuta todo (escribe) y hace ROLLBACK. Solo contra un
//              SQLite existente del directorio temporal, nunca dev.db.
// El motivo se lee de un archivo de texto (UTF-8) para no depender de comillas
// en la terminal; nunca se imprime (solo su largo).
//
// Nunca imprime el token ni la URL completa. Salida: una línea "RESULT_JSON:{...}".
// Códigos de salida:
//   0  OK (committed, o ensayo revertido)
//   1  ABORTADO / RECHAZADO antes del COMMIT: no quedó nada escrito
//   2  uso inválido / destino no permitido: no se conectó a la base
//   3  RESULTADO INCIERTO: falló el COMMIT. NO reintentar; comparar con
//      audit-reimputacion-pago.ts --previous <auditoría inmediatamente anterior>.

import { createClient, type Client } from "@libsql/client";
import { existsSync, readFileSync } from "fs";
import { reimputePaymentWork, ReimputationRejected, type ReimputationParams, type ReimputationReport, type SqlClient } from "./payment-reimputation";
import { targetRejection0040 } from "../migrations/run-0040-installment-historical-paid";
import { describeDatabaseTarget } from "../migrations/run-0037-cash-period-payment-children";
import { toArgentinaCalendarDay } from "../dates/argentina-date";

export function targetRejectionReimputation(url: string, commit: boolean, tempRoot?: string): string | null {
  const r = targetRejection0040(url, commit, tempRoot);
  return r ? r.replace(/La migración 0040/g, "La reimputación") : null;
}

export class ReimputationCommitUncertainError extends Error {
  constructor(public readonly report: ReimputationReport, public readonly cause: unknown) {
    super(
      `Resultado incierto: falló la confirmación (COMMIT) de la reimputación (${String((cause as any)?.message ?? cause)}). ` +
      `No reintentes: corré audit-reimputacion-pago.ts con --previous <auditoría inmediatamente anterior>.`
    );
  }
}

export interface RunReimputationResult {
  mode: "dry-run" | "commit";
  outcome: "committed" | "rolled_back";
  report: ReimputationReport;
}

export async function runReimputationInTransaction(
  client: Client, params: ReimputationParams, options: { commit: boolean; today?: string; nowSeconds?: number },
): Promise<RunReimputationResult> {
  const tx = await client.transaction("write");
  let report: ReimputationReport;
  try {
    const adapter: SqlClient = {
      async execute(sql: string, args: any[] = []) {
        const rs = await tx.execute({ sql, args });
        return { rows: rs.rows as any[] };
      },
    };
    report = await reimputePaymentWork(adapter, params, {
      today: options.today ?? toArgentinaCalendarDay(),
      nowSeconds: options.nowSeconds ?? Math.floor(Date.now() / 1000),
    });
  } catch (e) {
    try { await tx.rollback(); } catch { /* ya cerrada o conexión perdida */ }
    tx.close();
    throw e;
  }
  if (!options.commit) {
    try { await tx.rollback(); } finally { tx.close(); }
    return { mode: "dry-run", outcome: "rolled_back", report };
  }
  try {
    await tx.commit();
  } catch (e) {
    tx.close();
    throw new ReimputationCommitUncertainError(report, e);
  }
  tx.close();
  return { mode: "commit", outcome: "committed", report };
}

const INT_FLAGS = ["--payment", "--batch", "--policy", "--from", "--to", "--amount-cents", "--authorized-by"] as const;

export function parseReimputationArgs(argv: string[]): { params: ReimputationParams; commit: boolean } | string {
  const values = new Map<string, string>();
  let commit = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--commit") { commit = true; continue; }
    if (([...INT_FLAGS, "--reason-file"] as string[]).includes(a) && argv[i + 1] !== undefined && !argv[i + 1]!.startsWith("--")) {
      if (values.has(a)) return `Argumento repetido: ${a}`;
      values.set(a, argv[++i]!);
      continue;
    }
    return `Argumento no reconocido: ${a}`;
  }
  const ints: Record<string, number> = {};
  for (const f of INT_FLAGS) {
    const v = values.get(f);
    if (v === undefined || !/^\d{1,12}$/.test(v) || Number(v) <= 0) return `Falta o es inválido ${f} (entero positivo).`;
    ints[f] = Number(v);
  }
  const reasonFile = values.get("--reason-file");
  if (!reasonFile) return "Falta --reason-file <archivo.txt>.";
  if (!existsSync(reasonFile)) return "No existe el archivo de --reason-file.";
  const reason = readFileSync(reasonFile, "utf8").replace(/^﻿/, "").trim();
  if (!reason) return "El motivo está vacío.";
  return {
    commit,
    params: {
      paymentId: ints["--payment"]!, batchId: ints["--batch"]!, policyId: ints["--policy"]!,
      fromInstallmentId: ints["--from"]!, toInstallmentId: ints["--to"]!, expectedAmountCents: ints["--amount-cents"]!,
      authorizedBy: ints["--authorized-by"]!, reason,
    },
  };
}

async function main(): Promise<void> {
  const parsed = parseReimputationArgs(process.argv.slice(2));
  if (typeof parsed === "string") {
    console.error(`Uso: bun run-reimputacion-pago.ts --payment <id> --batch <id> --policy <id> --from <id> --to <id> --amount-cents <n> --authorized-by <userId> --reason-file <archivo> [--commit]. ${parsed}`);
    process.exit(2);
  }
  const url = process.env.DATABASE_URL;
  if (!url) { console.error("Falta DATABASE_URL."); process.exit(2); }
  const rejection = targetRejectionReimputation(url, parsed.commit);
  if (rejection) {
    console.log(`RESULT_JSON:${JSON.stringify({ mode: parsed.commit ? "commit" : "dry-run", outcome: "refused", error: rejection })}`);
    process.exit(2);
  }
  console.log(`Reimputación — destino: ${describeDatabaseTarget(url)} — modo: ${parsed.commit ? "COMMIT" : "ensayo (escribe y revierte)"}`);
  const client = createClient({ url, authToken: process.env.DATABASE_AUTH_TOKEN });
  let code = 0;
  try {
    const result = await runReimputationInTransaction(client, parsed.params, { commit: parsed.commit });
    console.log(`RESULT_JSON:${JSON.stringify(result)}`);
  } catch (e: any) {
    if (e instanceof ReimputationCommitUncertainError) {
      console.log(`RESULT_JSON:${JSON.stringify({ mode: "commit", outcome: "uncertain", error: e.message, reportBeforeCommit: e.report })}`);
      code = 3;
    } else {
      const failures = e instanceof ReimputationRejected ? e.failures : undefined;
      console.log(`RESULT_JSON:${JSON.stringify({ mode: parsed.commit ? "commit" : "dry-run", outcome: failures ? "rejected" : "aborted", failures, error: String(e?.message ?? e) })}`);
      code = 1;
    }
  } finally {
    client.close();
  }
  process.exit(code);
}

if (import.meta.main) await main();

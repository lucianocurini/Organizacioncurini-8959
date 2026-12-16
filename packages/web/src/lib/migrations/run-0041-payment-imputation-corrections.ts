// Ejecutor de la migración 0041 (registro de correcciones de imputación: 1
// tabla de solo alta, 1 índice y 3 triggers) en UNA sola transacción de
// escritura (client.transaction("write")). Envuelve el trabajo puro
// applyMigration0041PaymentImputationCorrectionsWork (apply-0041-…), que no
// emite BEGIN/COMMIT/ROLLBACK: si cualquier control falla antes del COMMIT, se
// revierte TODO. Mismo procedimiento que run-0040-installment-historical-paid.ts.
// Guía operativa: GUIA-0041-reimputacion-pago.md.
//
// Antes de confirmar verifica dentro de la misma transacción (snapshot-0041-…):
//   - el esquema solo cambió en los 5 objetos de la 0041, con la definición exacta;
//   - ninguna fila de pagos, lotes, cuotas, rendiciones, Caja, cheques ni cuenta
//     corriente cambió (huella fila por fila idéntica) y los conteos/importes son iguales;
//   - el registro de correcciones quedó vacío.
//
// Dos modos (desde packages/web, siempre con `bun --no-env-file`):
//   --commit   Aplica y confirma. Único modo admitido contra la base real.
//   (sin flag) ENSAYO: ejecuta todo (ESCRIBE: CREATE) y hace ROLLBACK. Solo
//              contra un SQLite del directorio temporal, nunca dev.db.
//
// Nunca imprime el token ni la URL completa. Salida: una línea
// "RESULT_JSON:{...}". Códigos de salida:
//   0  OK (committed, o ensayo revertido)
//   1  ABORTADO antes del COMMIT: no quedó nada escrito
//   2  uso inválido / destino no permitido: no se conectó a la base
//   3  RESULTADO INCIERTO: falló el COMMIT. NO reintentar; comparar con el
//      auditor (--previous <auditoría inmediatamente anterior>).

import { createClient, type Client } from "@libsql/client";
import {
  applyMigration0041PaymentImputationCorrectionsWork, type Migration0041Summary, type Sql0041Client,
} from "./apply-0041-payment-imputation-corrections";
import { takeSnapshot0041, invariantKeys0041 } from "./snapshot-0041-payment-imputation-corrections";
import { targetRejection0040 } from "./run-0040-installment-historical-paid";
import { describeDatabaseTarget } from "./run-0037-cash-period-payment-children";

/** Mismas reglas de destino que la 0040 (validadas ANTES de conectar). null = permitido. */
export function targetRejection0041(url: string, commit: boolean, tempRoot?: string): string | null {
  const r = targetRejection0040(url, commit, tempRoot);
  return r ? r.replace(/0040/g, "0041") : null;
}

export interface Migration0041Conservation {
  schemaFingerprintBefore: string;
  schemaFingerprintAfter: string;
  dataFingerprintBefore: string;
  dataFingerprintAfter: string;
  definition0041Ok: boolean;
  correctionsAfter: number;
  changedKeys: string[];
  valuesBefore: Record<string, number>;
}

export interface Run0041Result {
  mode: "dry-run" | "commit";
  outcome: "committed" | "rolled_back";
  summary: Migration0041Summary;
  conservation: Migration0041Conservation;
}

export class Migration0041ConservationError extends Error {}

export class Migration0041CommitUncertainError extends Error {
  constructor(public readonly summary: Migration0041Summary, public readonly cause: unknown) {
    super(
      `Resultado incierto: falló la confirmación (COMMIT) de la migración 0041 (${String((cause as any)?.message ?? cause)}). ` +
      `La transacción pudo haberse confirmado o no. No reintentes: corré el auditor con --previous <auditoría inmediatamente anterior>.`
    );
  }
}

/** Trabajo de 0041 + controles de conservación, SIN BEGIN/COMMIT propios. */
export async function applyMigration0041WithConservationChecks(db: Sql0041Client): Promise<{ summary: Migration0041Summary; conservation: Migration0041Conservation }> {
  const before = await takeSnapshot0041(db);
  const summary = await applyMigration0041PaymentImputationCorrectionsWork(db);
  const after = await takeSnapshot0041(db);
  const changedKeys = invariantKeys0041(before.values).filter((k) => before.values[k] !== after.values[k]);
  const conservation: Migration0041Conservation = {
    schemaFingerprintBefore: before.schemaFingerprint, schemaFingerprintAfter: after.schemaFingerprint,
    dataFingerprintBefore: before.dataFingerprint, dataFingerprintAfter: after.dataFingerprint,
    definition0041Ok: after.definition0041Ok, correctionsAfter: after.values.correcciones ?? 0,
    changedKeys, valuesBefore: before.values,
  };
  if (before.schemaFingerprint !== after.schemaFingerprint) throw new Migration0041ConservationError("Migración 0041 abortada: el esquema cambió fuera de los objetos de la 0041.");
  if (!after.definition0041Ok) throw new Migration0041ConservationError("Migración 0041 abortada: los objetos de la 0041 no quedaron con la definición esperada.");
  if (before.dataFingerprint !== after.dataFingerprint) throw new Migration0041ConservationError("Migración 0041 abortada: cambió alguna fila de datos existente.");
  if (!summary.alreadyApplied && conservation.correctionsAfter !== 0) throw new Migration0041ConservationError("Migración 0041 abortada: el registro de correcciones no quedó vacío.");
  if (changedKeys.length > 0) throw new Migration0041ConservationError(`Migración 0041 abortada: cambiaron conteos o importes (${changedKeys.join(", ")}).`);
  return { summary, conservation };
}

export async function runMigration0041InTransaction(client: Client, options: { commit: boolean }): Promise<Run0041Result> {
  const tx = await client.transaction("write");
  let work: { summary: Migration0041Summary; conservation: Migration0041Conservation };
  try {
    const adapter: Sql0041Client = {
      async execute(sql: string, params: any[] = []) {
        const rs = await tx.execute({ sql, args: params });
        return { rows: rs.rows as any[] };
      },
    };
    work = await applyMigration0041WithConservationChecks(adapter);
  } catch (e) {
    try { await tx.rollback(); } catch { /* ya cerrada o conexión perdida */ }
    tx.close();
    throw e;
  }
  if (!options.commit) {
    try { await tx.rollback(); } finally { tx.close(); }
    return { mode: "dry-run", outcome: "rolled_back", ...work };
  }
  try {
    await tx.commit();
  } catch (e) {
    tx.close();
    throw new Migration0041CommitUncertainError(work.summary, e);
  }
  tx.close();
  return { mode: "commit", outcome: "committed", ...work };
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const unknown = args.filter((a) => a !== "--commit");
  if (unknown.length > 0) {
    console.error(`Uso: bun run-0041-payment-imputation-corrections.ts [--commit]. Argumento(s) no reconocido(s): ${unknown.join(" ")}`);
    process.exit(2);
  }
  const url = process.env.DATABASE_URL;
  if (!url) { console.error("Falta DATABASE_URL."); process.exit(2); }
  const commit = args.includes("--commit");
  const rejection = targetRejection0041(url, commit);
  if (rejection) {
    console.log(`RESULT_JSON:${JSON.stringify({ mode: commit ? "commit" : "dry-run", outcome: "refused", error: rejection })}`);
    process.exit(2);
  }
  console.log(`Migración 0041 — destino: ${describeDatabaseTarget(url)} — modo: ${commit ? "COMMIT" : "ensayo (escribe y revierte)"}`);
  const client = createClient({ url, authToken: process.env.DATABASE_AUTH_TOKEN });
  let code = 0;
  try {
    const result = await runMigration0041InTransaction(client, { commit });
    console.log(`RESULT_JSON:${JSON.stringify(result)}`);
  } catch (e: any) {
    if (e instanceof Migration0041CommitUncertainError) {
      console.log(`RESULT_JSON:${JSON.stringify({ mode: "commit", outcome: "uncertain", error: e.message, summaryBeforeCommit: e.summary })}`);
      code = 3;
    } else {
      console.log(`RESULT_JSON:${JSON.stringify({ mode: commit ? "commit" : "dry-run", outcome: "aborted", error: String(e?.message ?? e) })}`);
      code = 1;
    }
  } finally {
    client.close();
  }
  process.exit(code);
}

if (import.meta.main) await main();

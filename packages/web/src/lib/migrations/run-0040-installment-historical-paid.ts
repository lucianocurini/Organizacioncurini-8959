// Ejecutor de la migración 0040 (cuotas "Pagada (histórico)": tabla de
// auditoría, columna historical_paid_event_id y 9 triggers) en UNA sola
// transacción de escritura (client.transaction("write")). Envuelve el trabajo
// puro applyMigration0040InstallmentHistoricalPaidWork (apply-0040-…), que no
// emite BEGIN/COMMIT/ROLLBACK: si cualquier control falla antes del COMMIT, se
// revierte TODO. Mismo procedimiento que run-0039-received-checks-out-of-
// portfolio.ts. Guía operativa: GUIA-0040-installment-historical-paid.md.
//
// Además de los controles del aplicador, antes de confirmar verifica dentro
// de la misma transacción (snapshot-0040-…, mismas lecturas que el auditor):
//   - el esquema solo cambió en los 13 objetos de la 0040, con la definición
//     exacta del aplicador;
//   - ninguna cuota cambió en sus columnas previas (estado, importe,
//     vencimiento, nota, rendida…): huella idéntica antes y después;
//   - ninguna cuota quedó marcada y la tabla de eventos quedó vacía;
//   - Caja, cobros, cheques, entregas y rendiciones: mismos conteos e importes.
//
// Dos modos (desde packages/web, siempre con `bun --no-env-file`):
//   --commit   Aplica y confirma. Único modo admitido contra la base real.
//   (sin flag) ENSAYO: ejecuta todo (ESCRIBE: CREATE/ALTER) y hace ROLLBACK.
//              Nunca contra una URL remota. Para revisar la base real: el
//              auditor de solo lectura (audit-0040-…).
//
// Destinos locales (file:), EN AMBOS MODOS: solo un archivo SQLite que ya
// exista dentro del directorio temporal del sistema, y nunca dev.db.
//
// Nunca imprime el token ni la URL completa. Salida: una línea
// "RESULT_JSON:{...}". Códigos de salida:
//   0  OK (committed, o ensayo revertido)
//   1  ABORTADO antes del COMMIT: no quedó nada escrito
//   2  uso inválido / destino no permitido: no se conectó a la base
//   3  RESULTADO INCIERTO: falló el COMMIT. Mantener la pausa, NO reintentar
//      y comparar con el auditor (--previous <auditoría inmediatamente anterior>).

import { createClient, type Client } from "@libsql/client";
import { existsSync, realpathSync } from "fs";
import { tmpdir } from "os";
import { basename, resolve, sep } from "path";
import {
  applyMigration0040InstallmentHistoricalPaidWork,
  type Migration0040Summary,
  type Sql0040Client,
} from "./apply-0040-installment-historical-paid";
import { takeSnapshot0040, invariantKeys0040, type Snapshot0040 } from "./snapshot-0040-installment-historical-paid";
import { describeDatabaseTarget } from "./run-0037-cash-period-payment-children";

/** Mismas reglas que targetRejection0039: valida el destino ANTES de conectar. null = permitido. */
export function targetRejection0040(url: string, commit: boolean, tempRoot: string = tmpdir()): string | null {
  if (!url.startsWith("file:")) {
    return commit ? null
      : "El ensayo escribe y luego revierte: solo se admite contra un SQLite temporal (file:), nunca contra una base remota. " +
        "Para revisar la base real usá el auditor de solo lectura.";
  }
  const raw = url.slice("file:".length);
  const isDevDb = (p: string) => basename(p).toLowerCase() === "dev.db";
  if (isDevDb(raw)) return "La migración 0040 nunca se ejecuta contra dev.db.";
  const abs = resolve(raw);
  if (!existsSync(abs)) return "El archivo de DATABASE_URL no existe (nunca se crea una base nueva).";
  const real = realpathSync(abs);
  if (isDevDb(real)) return "La migración 0040 nunca se ejecuta contra dev.db.";
  const normCase = (p: string) => (process.platform === "win32" ? p.toLowerCase() : p);
  const root = normCase(realpathSync(resolve(tempRoot)));
  if (!normCase(real).startsWith(root.endsWith(sep) ? root : root + sep)) {
    return "Un destino local (file:) solo se admite dentro del directorio temporal del sistema.";
  }
  return null;
}

export interface Migration0040Conservation {
  schemaFingerprintBefore: string;
  schemaFingerprintAfter: string;
  installmentsFingerprintBefore: string;
  installmentsFingerprintAfter: string;
  definition0040Ok: boolean;
  markedAfter: number;
  eventsAfter: number;
  /** Claves (conteos/importes) que cambiaron; siempre [] en un resultado OK. */
  changedKeys: string[];
  valuesBefore: Record<string, number>;
}

export interface Run0040Result {
  mode: "dry-run" | "commit";
  outcome: "committed" | "rolled_back";
  summary: Migration0040Summary;
  conservation: Migration0040Conservation;
}

export class Migration0040ConservationError extends Error {}

/** El COMMIT falló: no se sabe si la transacción quedó confirmada. */
export class Migration0040CommitUncertainError extends Error {
  constructor(public readonly summary: Migration0040Summary, public readonly cause: unknown) {
    super(
      `Resultado incierto: falló la confirmación (COMMIT) de la migración 0040 (${String((cause as any)?.message ?? cause)}). ` +
      `La transacción pudo haberse confirmado o no. Mantené la pausa de escrituras y no reintentes: corré el auditor con ` +
      `--previous <auditoría inmediatamente anterior> y decidí manualmente según la comparación.`
    );
  }
}

/**
 * Trabajo de 0040 + controles de conservación, SIN BEGIN/COMMIT propios.
 * Lanza (y el caller revierte) ante cualquier cambio fuera de los objetos de la 0040.
 */
export async function applyMigration0040WithConservationChecks(db: Sql0040Client): Promise<{ summary: Migration0040Summary; conservation: Migration0040Conservation }> {
  const before: Snapshot0040 = await takeSnapshot0040(db);
  const summary = await applyMigration0040InstallmentHistoricalPaidWork(db);
  const after: Snapshot0040 = await takeSnapshot0040(db);

  const changedKeys = invariantKeys0040(before.values).filter((k) => before.values[k] !== after.values[k]);
  const conservation: Migration0040Conservation = {
    schemaFingerprintBefore: before.schemaFingerprint, schemaFingerprintAfter: after.schemaFingerprint,
    installmentsFingerprintBefore: before.installmentsFingerprint, installmentsFingerprintAfter: after.installmentsFingerprint,
    definition0040Ok: after.definition0040Ok,
    markedAfter: after.values.cuotas_marcadas ?? 0, eventsAfter: after.values.eventos ?? 0,
    changedKeys, valuesBefore: before.values,
  };

  if (before.schemaFingerprint !== after.schemaFingerprint) {
    throw new Migration0040ConservationError("Migración 0040 abortada: el esquema cambió fuera de los objetos de la 0040.");
  }
  if (!after.definition0040Ok) {
    throw new Migration0040ConservationError("Migración 0040 abortada: los objetos de la 0040 no quedaron con la definición esperada.");
  }
  if (before.installmentsFingerprint !== after.installmentsFingerprint) {
    throw new Migration0040ConservationError("Migración 0040 abortada: alguna cuota existente cambió de datos (estado, importe, vencimiento, nota u otra columna previa).");
  }
  if (!summary.alreadyApplied && (conservation.markedAfter !== 0 || conservation.eventsAfter !== 0)) {
    throw new Migration0040ConservationError(
      `Migración 0040 abortada: quedaron ${conservation.markedAfter} cuota(s) marcadas y ${conservation.eventsAfter} evento(s); deben quedar en 0.`,
    );
  }
  if (changedKeys.length > 0) {
    throw new Migration0040ConservationError(`Migración 0040 abortada: cambiaron conteos o importes que la migración nunca toca (${changedKeys.join(", ")}).`);
  }
  return { summary, conservation };
}

/**
 * Corre 0040 dentro de una transacción de escritura.
 * - Error antes del COMMIT → rollback y se relanza el error original (nada escrito).
 * - Error DURANTE el COMMIT → Migration0040CommitUncertainError (estado desconocido).
 */
export async function runMigration0040InTransaction(client: Client, options: { commit: boolean }): Promise<Run0040Result> {
  const tx = await client.transaction("write");
  let work: { summary: Migration0040Summary; conservation: Migration0040Conservation };
  try {
    const adapter: Sql0040Client = {
      async execute(sql: string, params: any[] = []) {
        const rs = await tx.execute({ sql, args: params });
        return { rows: rs.rows as any[] };
      },
    };
    work = await applyMigration0040WithConservationChecks(adapter);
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
    throw new Migration0040CommitUncertainError(work.summary, e);
  }
  tx.close();
  return { mode: "commit", outcome: "committed", ...work };
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const unknown = args.filter((a) => a !== "--commit");
  if (unknown.length > 0) {
    console.error(`Uso: bun run-0040-installment-historical-paid.ts [--commit]. Argumento(s) no reconocido(s): ${unknown.join(" ")}`);
    process.exit(2);
  }
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error("Falta DATABASE_URL.");
    process.exit(2);
  }
  const commit = args.includes("--commit");
  const rejection = targetRejection0040(url, commit);
  if (rejection) {
    console.log(`RESULT_JSON:${JSON.stringify({ mode: commit ? "commit" : "dry-run", outcome: "refused", error: rejection })}`);
    process.exit(2);
  }
  console.log(`Migración 0040 — destino: ${describeDatabaseTarget(url)} — modo: ${commit ? "COMMIT" : "ensayo (escribe y revierte)"}`);
  const client = createClient({ url, authToken: process.env.DATABASE_AUTH_TOKEN });
  let code = 0;
  try {
    const result = await runMigration0040InTransaction(client, { commit });
    console.log(`RESULT_JSON:${JSON.stringify(result)}`);
  } catch (e: any) {
    if (e instanceof Migration0040CommitUncertainError) {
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

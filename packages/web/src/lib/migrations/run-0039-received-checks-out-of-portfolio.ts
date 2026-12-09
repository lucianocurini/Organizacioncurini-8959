// Ejecutor de la migración 0039 (cheques históricos "Fuera de cartera":
// out_of_portfolio_at / out_of_portfolio_by en received_checks) en UNA sola
// transacción de escritura (client.transaction("write")). Envuelve el trabajo
// puro applyMigration0039ReceivedChecksOutOfPortfolioWork (apply-0039-…),
// que no emite BEGIN/COMMIT/ROLLBACK: si cualquier control falla antes del
// COMMIT, se revierte TODO. Mismo procedimiento que run-0038-received-checks-
// custody.ts. Guía operativa: GUIA-0039-received-checks-out-of-portfolio.md.
//
// Además de los controles del aplicador, antes de confirmar verifica dentro
// de la misma transacción (snapshot-0039-…, mismas lecturas que el auditor):
//   - el esquema solo cambió en las dos columnas nuevas, con la definición
//     exacta (INTEGER, nullable, sin default; _by con FK a users);
//   - las columnas nuevas quedaron en NULL para todos los cheques;
//   - ninguna fila de received_checks cambió en sus columnas previas (estado,
//     importe, custodia…): huella idéntica antes y después;
//   - Caja, cobros, entregas y rendiciones: mismos conteos e importes.
//
// Dos modos (desde packages/web, siempre con `bun --no-env-file`):
//   --commit   Aplica y confirma. Único modo admitido contra la base real.
//   (sin flag) ENSAYO: ejecuta todo (ESCRIBE: ALTER TABLE) y hace ROLLBACK.
//              Nunca contra una URL remota. Para revisar la base real: el
//              auditor de solo lectura (audit-0039-…).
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
  applyMigration0039ReceivedChecksOutOfPortfolioWork,
  type Migration0039Summary,
  type Sql0039Client,
} from "./apply-0039-received-checks-out-of-portfolio";
import { takeSnapshot0039, invariantKeys0039, type Snapshot0039 } from "./snapshot-0039-received-checks-out-of-portfolio";
import { describeDatabaseTarget } from "./run-0037-cash-period-payment-children";

/** Mismas reglas que targetRejection0038: valida el destino ANTES de conectar. null = permitido. */
export function targetRejection0039(url: string, commit: boolean, tempRoot: string = tmpdir()): string | null {
  if (!url.startsWith("file:")) {
    return commit ? null
      : "El ensayo escribe y luego revierte: solo se admite contra un SQLite temporal (file:), nunca contra una base remota. " +
        "Para revisar la base real usá el auditor de solo lectura.";
  }
  const raw = url.slice("file:".length);
  const isDevDb = (p: string) => basename(p).toLowerCase() === "dev.db";
  if (isDevDb(raw)) return "La migración 0039 nunca se ejecuta contra dev.db.";
  const abs = resolve(raw);
  if (!existsSync(abs)) return "El archivo de DATABASE_URL no existe (nunca se crea una base nueva).";
  const real = realpathSync(abs);
  if (isDevDb(real)) return "La migración 0039 nunca se ejecuta contra dev.db.";
  const norm = (p: string) => (process.platform === "win32" ? p.toLowerCase() : p);
  const root = norm(realpathSync(resolve(tempRoot)));
  if (!norm(real).startsWith(root.endsWith(sep) ? root : root + sep)) {
    return "Un destino local (file:) solo se admite dentro del directorio temporal del sistema.";
  }
  return null;
}

export interface Migration0039Conservation {
  schemaFingerprintBefore: string;
  schemaFingerprintAfter: string;
  checksFingerprintBefore: string;
  checksFingerprintAfter: string;
  columns0039DefinitionOk: boolean;
  newColumnsNonNull: number;
  /** Claves (conteos/importes) que cambiaron; siempre [] en un resultado OK. */
  changedKeys: string[];
  valuesBefore: Record<string, number>;
}

export interface Run0039Result {
  mode: "dry-run" | "commit";
  outcome: "committed" | "rolled_back";
  summary: Migration0039Summary;
  conservation: Migration0039Conservation;
}

export class Migration0039ConservationError extends Error {}

/** El COMMIT falló: no se sabe si la transacción quedó confirmada. */
export class Migration0039CommitUncertainError extends Error {
  constructor(public readonly summary: Migration0039Summary, public readonly cause: unknown) {
    super(
      `Resultado incierto: falló la confirmación (COMMIT) de la migración 0039 (${String((cause as any)?.message ?? cause)}). ` +
      `La transacción pudo haberse confirmado o no. Mantené la pausa de escrituras y no reintentes: corré el auditor con ` +
      `--previous <auditoría inmediatamente anterior> y decidí manualmente según la comparación.`
    );
  }
}

/**
 * Trabajo de 0039 + controles de conservación, SIN BEGIN/COMMIT propios.
 * Lanza (y el caller revierte) ante cualquier cambio fuera de las dos columnas nuevas.
 */
export async function applyMigration0039WithConservationChecks(db: Sql0039Client): Promise<{ summary: Migration0039Summary; conservation: Migration0039Conservation }> {
  const before: Snapshot0039 = await takeSnapshot0039(db);
  const summary = await applyMigration0039ReceivedChecksOutOfPortfolioWork(db);
  const after: Snapshot0039 = await takeSnapshot0039(db);

  const keys = invariantKeys0039(before.values);
  const changedKeys = keys.filter((k) => before.values[k] !== after.values[k]);
  const newColumnsNonNull = after.values.columnas_0039_no_nulas ?? 0;
  const conservation: Migration0039Conservation = {
    schemaFingerprintBefore: before.schemaFingerprint, schemaFingerprintAfter: after.schemaFingerprint,
    checksFingerprintBefore: before.checksFingerprint, checksFingerprintAfter: after.checksFingerprint,
    columns0039DefinitionOk: after.columns0039DefinitionOk, newColumnsNonNull, changedKeys, valuesBefore: before.values,
  };

  if (before.schemaFingerprint !== after.schemaFingerprint) {
    throw new Migration0039ConservationError("Migración 0039 abortada: el esquema cambió fuera de las dos columnas nuevas de received_checks.");
  }
  if (!after.columns0039DefinitionOk) {
    throw new Migration0039ConservationError("Migración 0039 abortada: las columnas nuevas no quedaron con la definición esperada.");
  }
  if (before.checksFingerprint !== after.checksFingerprint) {
    throw new Migration0039ConservationError("Migración 0039 abortada: algún cheque existente cambió de datos (estado, importe, custodia u otra columna previa).");
  }
  if (!summary.alreadyApplied && newColumnsNonNull !== 0) {
    throw new Migration0039ConservationError(`Migración 0039 abortada: ${newColumnsNonNull} cheque(s) quedaron con las columnas nuevas cargadas; deben quedar en NULL.`);
  }
  if (changedKeys.length > 0) {
    throw new Migration0039ConservationError(`Migración 0039 abortada: cambiaron conteos o importes que la migración nunca toca (${changedKeys.join(", ")}).`);
  }
  return { summary, conservation };
}

/**
 * Corre 0039 dentro de una transacción de escritura.
 * - Error antes del COMMIT → rollback y se relanza el error original (nada escrito).
 * - Error DURANTE el COMMIT → Migration0039CommitUncertainError (estado desconocido).
 */
export async function runMigration0039InTransaction(client: Client, options: { commit: boolean }): Promise<Run0039Result> {
  const tx = await client.transaction("write");
  let work: { summary: Migration0039Summary; conservation: Migration0039Conservation };
  try {
    const adapter: Sql0039Client = {
      async execute(sql: string, params: any[] = []) {
        const rs = await tx.execute({ sql, args: params });
        return { rows: rs.rows as any[] };
      },
    };
    work = await applyMigration0039WithConservationChecks(adapter);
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
    throw new Migration0039CommitUncertainError(work.summary, e);
  }
  tx.close();
  return { mode: "commit", outcome: "committed", ...work };
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const unknown = args.filter((a) => a !== "--commit");
  if (unknown.length > 0) {
    console.error(`Uso: bun run-0039-received-checks-out-of-portfolio.ts [--commit]. Argumento(s) no reconocido(s): ${unknown.join(" ")}`);
    process.exit(2);
  }
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error("Falta DATABASE_URL.");
    process.exit(2);
  }
  const commit = args.includes("--commit");
  const rejection = targetRejection0039(url, commit);
  if (rejection) {
    console.log(`RESULT_JSON:${JSON.stringify({ mode: commit ? "commit" : "dry-run", outcome: "refused", error: rejection })}`);
    process.exit(2);
  }
  console.log(`Migración 0039 — destino: ${describeDatabaseTarget(url)} — modo: ${commit ? "COMMIT" : "ensayo (escribe y revierte)"}`);
  const client = createClient({ url, authToken: process.env.DATABASE_AUTH_TOKEN });
  let code = 0;
  try {
    const result = await runMigration0039InTransaction(client, { commit });
    console.log(`RESULT_JSON:${JSON.stringify(result)}`);
  } catch (e: any) {
    if (e instanceof Migration0039CommitUncertainError) {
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

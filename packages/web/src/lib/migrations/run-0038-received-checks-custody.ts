// Ejecutor de la migración 0038 (cartera de cheques: verificación de custodia
// + check_deliveries) en UNA sola transacción de escritura
// (client.transaction("write")). Envuelve el trabajo puro
// applyMigration0038ReceivedChecksCustodyWork (apply-0038-received-checks-
// custody.ts), que no emite BEGIN/COMMIT/ROLLBACK: si cualquier control falla
// antes del COMMIT, se revierte TODO (tabla, índices, columnas y marcas).
// Mismo procedimiento que run-0037-cash-period-payment-children.ts.
//
// Además de los controles del aplicador, antes de confirmar verifica dentro
// de la misma transacción que:
//   - cada cheque existente conserva exactamente sus datos previos (id,
//     estado, importe, fechas, origen…): huella idéntica antes y después;
//   - solo los cheques en cartera quedaron "pendiente" (A verificar);
//   - no se creó ninguna entrega: check_deliveries no reconstruye historial.
//
// Dos modos (desde packages/web, siempre con `bun --no-env-file`):
//   --commit   Aplica y confirma. Único modo admitido contra la base real
//              (URL remota libsql://, https://…).
//   (sin flag) ENSAYO: ejecuta todo (ESCRIBE: CREATE, ALTER, UPDATE) y hace
//              ROLLBACK. Nunca contra una URL remota. Para revisar la base
//              real: el auditor de solo lectura (audit-0038-received-checks-custody.ts).
//
// Destinos locales (file:), EN AMBOS MODOS: solo un archivo SQLite que ya
// exista dentro del directorio temporal del sistema, y nunca dev.db (ni por
// nombre ni a través de un enlace). Cualquier otro destino local se rechaza
// con salida 2 antes de crear el cliente: no se abre ni se modifica.
//
// Nunca imprime el token ni la URL completa. Salida: una línea
// "RESULT_JSON:{...}". Códigos de salida:
//   0  OK (committed, o ensayo revertido)
//   1  ABORTADO antes del COMMIT: no quedó nada escrito
//   2  uso inválido / destino no permitido: no se conectó a la base
//   3  RESULTADO INCIERTO: falló el COMMIT. Mantener la pausa, NO reintentar
//      y comparar con el auditor (--previous <auditoría inmediatamente anterior>).

import { createClient, type Client } from "@libsql/client";
import { createHash } from "crypto";
import { existsSync, realpathSync } from "fs";
import { tmpdir } from "os";
import { basename, resolve, sep } from "path";
import {
  applyMigration0038ReceivedChecksCustodyWork,
  type Migration0038Summary,
  type Sql0038Client,
} from "./apply-0038-received-checks-custody";
import { describeDatabaseTarget } from "./run-0037-cash-period-payment-children";

/**
 * Valida el destino ANTES de conectar. Devuelve null si está permitido, o el
 * motivo del rechazo.
 *  - file: (ensayo y --commit): archivo existente, dentro del directorio
 *    temporal del sistema, y nunca dev.db (nombre escrito o ruta real).
 *  - cualquier otra URL: solo con --commit (base real); el ensayo la rechaza.
 */
export function targetRejection0038(url: string, commit: boolean, tempRoot: string = tmpdir()): string | null {
  if (!url.startsWith("file:")) {
    return commit ? null
      : "El ensayo escribe y luego revierte: solo se admite contra un SQLite temporal (file:), nunca contra una base remota. " +
        "Para revisar la base real usá el auditor de solo lectura.";
  }
  const raw = url.slice("file:".length);
  const isDevDb = (p: string) => basename(p).toLowerCase() === "dev.db";
  if (isDevDb(raw)) return "La migración 0038 nunca se ejecuta contra dev.db.";
  const abs = resolve(raw);
  if (!existsSync(abs)) return "El archivo de DATABASE_URL no existe (nunca se crea una base nueva).";
  const real = realpathSync(abs);
  if (isDevDb(real)) return "La migración 0038 nunca se ejecuta contra dev.db.";
  const norm = (p: string) => (process.platform === "win32" ? p.toLowerCase() : p);
  const root = norm(realpathSync(resolve(tempRoot)));
  if (!norm(real).startsWith(root.endsWith(sep) ? root : root + sep)) {
    return "Un destino local (file:) solo se admite dentro del directorio temporal del sistema.";
  }
  return null;
}

/** Columnas de received_checks ANTERIORES a la 0038 — las que nunca deben cambiar. */
const PRE_0038_CHECK_COLUMNS = [
  "id", "batch_split_id", "payment_split_id", "check_number", "bank_name", "bank_code", "drawer_name",
  "drawer_document", "issue_date", "due_date", "amount_cents", "currency", "status", "notes", "received_at",
  "delivered_at", "cleared_at", "rejected_at", "cancelled_at", "created_by", "created_at", "updated_at",
] as const;

export interface Migration0038Conservation {
  checksFingerprintBefore: string;
  checksFingerprintAfter: string;
  amountCentsBefore: number;
  amountCentsAfter: number;
  byStatusBefore: Record<string, number>;
  byStatusAfter: Record<string, number>;
  pendingOutsideCartera: number;
  deliveriesAfter: number;
}

export interface Run0038Result {
  mode: "dry-run" | "commit";
  outcome: "committed" | "rolled_back";
  summary: Migration0038Summary;
  conservation: Migration0038Conservation;
}

export class Migration0038ConservationError extends Error {}

/** El COMMIT falló: no se sabe si la transacción quedó confirmada. */
export class Migration0038CommitUncertainError extends Error {
  constructor(public readonly summary: Migration0038Summary, public readonly cause: unknown) {
    super(
      `Resultado incierto: falló la confirmación (COMMIT) de la migración 0038 (${String((cause as any)?.message ?? cause)}). ` +
      `La transacción pudo haberse confirmado o no. Mantené la pausa de escrituras y no reintentes: corré el auditor con ` +
      `--previous <auditoría inmediatamente anterior> y decidí manualmente según la comparación.`
    );
  }
}

async function checksSnapshot(db: Sql0038Client) {
  const cols = new Set((await db.execute("PRAGMA table_info(received_checks)")).rows.map((r: any) => String(r.name)));
  const present = PRE_0038_CHECK_COLUMNS.filter((c) => cols.has(c));
  const rows = (await db.execute(`SELECT ${present.join(", ")} FROM received_checks ORDER BY id`)).rows;
  const hash = createHash("sha256");
  let amountCents = 0;
  const byStatus: Record<string, number> = {};
  for (const r of rows as any[]) {
    hash.update(JSON.stringify(present.map((c) => r[c] ?? null)));
    hash.update("\n");
    amountCents += Number(r.amount_cents);
    byStatus[r.status] = (byStatus[r.status] ?? 0) + 1;
  }
  return { fingerprint: hash.digest("hex"), amountCents, byStatus };
}

async function count(db: Sql0038Client, sql: string): Promise<number> {
  return Number((await db.execute(sql)).rows[0]?.c ?? 0);
}

/**
 * Trabajo de 0038 + controles de conservación, SIN BEGIN/COMMIT propios.
 * Lanza (y el caller revierte) si algún cheque cambió, si se marcó como
 * pendiente un cheque fuera de cartera o si aparece alguna entrega nueva.
 */
export async function applyMigration0038WithConservationChecks(db: Sql0038Client): Promise<{ summary: Migration0038Summary; conservation: Migration0038Conservation }> {
  const before = await checksSnapshot(db);
  const deliveriesTableBefore = (await count(db, "SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name = 'check_deliveries'")) === 1;
  const deliveriesBefore = deliveriesTableBefore ? await count(db, "SELECT COUNT(*) AS c FROM check_deliveries") : 0;

  const summary = await applyMigration0038ReceivedChecksCustodyWork(db);

  const after = await checksSnapshot(db);
  const pendingOutsideCartera = summary.alreadyApplied
    ? 0
    : await count(db, "SELECT COUNT(*) AS c FROM received_checks WHERE custody_verification = 'pendiente' AND status <> 'en_cartera'");
  const deliveriesAfter = await count(db, "SELECT COUNT(*) AS c FROM check_deliveries");
  const conservation: Migration0038Conservation = {
    checksFingerprintBefore: before.fingerprint, checksFingerprintAfter: after.fingerprint,
    amountCentsBefore: before.amountCents, amountCentsAfter: after.amountCents,
    byStatusBefore: before.byStatus, byStatusAfter: after.byStatus,
    pendingOutsideCartera, deliveriesAfter,
  };
  if (before.fingerprint !== after.fingerprint || before.amountCents !== after.amountCents) {
    throw new Migration0038ConservationError("Migración 0038 abortada: algún cheque existente cambió de datos (estado, importe u otra columna previa).");
  }
  if (pendingOutsideCartera !== 0) {
    throw new Migration0038ConservationError(`Migración 0038 abortada: ${pendingOutsideCartera} cheque(s) fuera de cartera quedaron "A verificar".`);
  }
  if (deliveriesAfter !== deliveriesBefore) {
    throw new Migration0038ConservationError(`Migración 0038 abortada: aparecieron ${deliveriesAfter - deliveriesBefore} entrega(s) de cheques; la migración nunca crea entregas.`);
  }
  return { summary, conservation };
}

/**
 * Corre 0038 dentro de una transacción de escritura.
 * - Error antes del COMMIT → rollback y se relanza el error original (nada escrito).
 * - Error DURANTE el COMMIT → Migration0038CommitUncertainError (estado desconocido).
 */
export async function runMigration0038InTransaction(client: Client, options: { commit: boolean }): Promise<Run0038Result> {
  const tx = await client.transaction("write");
  let work: { summary: Migration0038Summary; conservation: Migration0038Conservation };
  try {
    const adapter: Sql0038Client = {
      async execute(sql: string, params: any[] = []) {
        const rs = await tx.execute({ sql, args: params });
        return { rows: rs.rows as any[] };
      },
    };
    work = await applyMigration0038WithConservationChecks(adapter);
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
    throw new Migration0038CommitUncertainError(work.summary, e);
  }
  tx.close();
  return { mode: "commit", outcome: "committed", ...work };
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const unknown = args.filter((a) => a !== "--commit");
  if (unknown.length > 0) {
    console.error(`Uso: bun run-0038-received-checks-custody.ts [--commit]. Argumento(s) no reconocido(s): ${unknown.join(" ")}`);
    process.exit(2);
  }
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error("Falta DATABASE_URL.");
    process.exit(2);
  }
  const commit = args.includes("--commit");
  // Antes de createClient: libsql crearía un archivo inexistente, y un destino
  // local fuera del temporal (o dev.db) nunca se abre, en ningún modo.
  const rejection = targetRejection0038(url, commit);
  if (rejection) {
    console.log(`RESULT_JSON:${JSON.stringify({ mode: commit ? "commit" : "dry-run", outcome: "refused", error: rejection })}`);
    process.exit(2);
  }
  console.log(`Migración 0038 — destino: ${describeDatabaseTarget(url)} — modo: ${commit ? "COMMIT" : "ensayo (escribe y revierte)"}`);
  const client = createClient({ url, authToken: process.env.DATABASE_AUTH_TOKEN });
  let code = 0;
  try {
    const result = await runMigration0038InTransaction(client, { commit });
    console.log(`RESULT_JSON:${JSON.stringify(result)}`);
  } catch (e: any) {
    if (e instanceof Migration0038CommitUncertainError) {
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

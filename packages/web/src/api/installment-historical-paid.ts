// "Pagada (histórico)" — marcar en lote cuotas de UNA póliza como pagadas
// fuera de la oficina, y revertir esa marca (Migración 0040). Lo usan las
// rutas POST /policies/:id/installments/historical-paid/{mark,revert} y
// GET …/events de index.ts. Reglas puras en src/lib/installments/historical-paid.ts.
//
// Garantías:
// - Todo o nada: una sola transacción; si una cuota no es elegible se
//   informa cuál y por qué y no se escribe nada.
// - Nunca crea pagos ni movimientos de Caja, cuenta corriente o Rendiciones;
//   no cambia importe, vencimiento ni nota. Solo status +
//   historical_paid_event_id, y un evento de auditoría por cuota.
// - Concurrencia: el UPDATE de cada cuota repite TODAS las condiciones en la
//   misma sentencia (estado, sin rendir, sin pago no anulado, sin ítem de
//   rendición). Si otra operación cobró o rindió la cuota entre la lectura y
//   la escritura, afecta 0 filas y se revierte el lote completo. Del otro
//   lado, los triggers de la 0040 impiden cobrar o rendir una cuota ya
//   marcada: nunca prosperan las dos operaciones.
import { and, desc, eq, inArray, isNull, ne, sql } from "drizzle-orm";
import { randomUUID } from "crypto";
import {
  installmentHistoricalPaidEvents, payments, policies, policyInstallments, remittanceItems, users,
} from "./database/schema";
import {
  HISTORICAL_PAID_MARKABLE_STATUSES, findHistoricalPaidMarkProblems, findHistoricalPaidRevertProblems,
  statusAfterHistoricalPaidRevert, type HistoricalPaidProblem, type InstallmentForHistoricalPaid,
} from "../lib/installments/historical-paid";

export class HistoricalPaidNotFoundError extends Error {}

export class HistoricalPaidNotEligibleError extends Error {
  constructor(public readonly problems: HistoricalPaidProblem[]) {
    super("Hay cuotas que no se pueden procesar. No se aplicó ningún cambio.");
  }
}

/** Otra operación cambió una cuota entre la validación y la escritura: no se aplicó nada. */
export class HistoricalPaidConflictError extends Error {
  constructor(public readonly installmentId: number) {
    super(`La cuota ${installmentId} cambió mientras se procesaba (otra operación la cobró, rindió o marcó). No se aplicó ningún cambio.`);
  }
}

export interface HistoricalPaidResult {
  operationId: string;
  installments: Array<{ installmentId: number; eventId: number; status: string }>;
}

async function loadRows(tx: any, ids: readonly number[]): Promise<Array<InstallmentForHistoricalPaid & { dueDate: string }>> {
  const rows = await tx.select({
    id: policyInstallments.id, policyId: policyInstallments.policyId, number: policyInstallments.number,
    status: policyInstallments.status, rendered: policyInstallments.rendered, dueDate: policyInstallments.dueDate,
    historicalPaidEventId: policyInstallments.historicalPaidEventId,
  }).from(policyInstallments).where(inArray(policyInstallments.id, [...ids])).all();
  const paid = await tx.select({ id: payments.installmentId }).from(payments)
    .where(and(inArray(payments.installmentId, [...ids]), ne(payments.status, "anulado"))).all();
  const remitted = await tx.select({ id: remittanceItems.sourceId }).from(remittanceItems)
    .where(and(eq(remittanceItems.source, "installment"), inArray(remittanceItems.sourceId, [...ids]))).all();
  const paidSet = new Set(paid.map((r: any) => r.id));
  const remittedSet = new Set(remitted.map((r: any) => r.id));
  return rows.map((r: any) => ({
    ...r, rendered: Number(r.rendered), hasActivePayment: paidSet.has(r.id), hasRemittanceItem: remittedSet.has(r.id),
  }));
}

const noActivePayment = sql`NOT EXISTS (SELECT 1 FROM payments p WHERE p.installment_id = ${policyInstallments.id} AND p.status <> 'anulado')`;
const noRemittanceItem = sql`NOT EXISTS (SELECT 1 FROM remittance_items ri WHERE ri.source = 'installment' AND ri.source_id = ${policyInstallments.id})`;

async function assertPolicy(tx: any, policyId: number): Promise<void> {
  const p = await tx.select({ id: policies.id }).from(policies).where(eq(policies.id, policyId)).get();
  if (!p) throw new HistoricalPaidNotFoundError("La póliza no existe.");
}

export async function markInstallmentsHistoricalPaid(db: any, input: {
  policyId: number; installmentIds: readonly number[]; reason: string; userId: number; now?: Date;
}): Promise<HistoricalPaidResult> {
  const now = input.now ?? new Date();
  return db.transaction(async (tx: any) => {
    await assertPolicy(tx, input.policyId);
    const rows = await loadRows(tx, input.installmentIds);
    const problems = findHistoricalPaidMarkProblems(input.installmentIds, rows, input.policyId);
    if (problems.length > 0) throw new HistoricalPaidNotEligibleError(problems);

    const byId = new Map(rows.map((r) => [r.id, r]));
    const operationId = randomUUID();
    const out: HistoricalPaidResult["installments"] = [];
    for (const id of input.installmentIds) {
      const row = byId.get(id)!;
      const [ev] = await tx.insert(installmentHistoricalPaidEvents).values({
        operationId, installmentId: id, policyId: input.policyId, action: "marcar",
        previousStatus: row.status, newStatus: "pagada", reason: input.reason,
        revertsEventId: null, createdBy: input.userId, createdAt: now,
      }).returning({ id: installmentHistoricalPaidEvents.id });
      const updated = await tx.update(policyInstallments)
        .set({ status: "pagada", historicalPaidEventId: ev.id })
        .where(and(
          eq(policyInstallments.id, id),
          eq(policyInstallments.policyId, input.policyId),
          inArray(policyInstallments.status, [...HISTORICAL_PAID_MARKABLE_STATUSES]),
          eq(policyInstallments.rendered, 0),
          isNull(policyInstallments.historicalPaidEventId),
          noActivePayment,
          noRemittanceItem,
        ))
        .returning({ id: policyInstallments.id });
      if (updated.length !== 1) throw new HistoricalPaidConflictError(id);
      out.push({ installmentId: id, eventId: ev.id, status: "pagada" });
    }
    return { operationId, installments: out };
  });
}

export async function revertInstallmentsHistoricalPaid(db: any, input: {
  policyId: number; installmentIds: readonly number[]; reason: string; userId: number; todayArgentina: string; now?: Date;
}): Promise<HistoricalPaidResult> {
  const now = input.now ?? new Date();
  return db.transaction(async (tx: any) => {
    await assertPolicy(tx, input.policyId);
    const rows = await loadRows(tx, input.installmentIds);
    const problems = findHistoricalPaidRevertProblems(input.installmentIds, rows, input.policyId);
    if (problems.length > 0) throw new HistoricalPaidNotEligibleError(problems);

    const byId = new Map(rows.map((r) => [r.id, r]));
    const operationId = randomUUID();
    const out: HistoricalPaidResult["installments"] = [];
    for (const id of input.installmentIds) {
      const row = byId.get(id)!;
      const newStatus = statusAfterHistoricalPaidRevert(row.dueDate, input.todayArgentina);
      const [ev] = await tx.insert(installmentHistoricalPaidEvents).values({
        operationId, installmentId: id, policyId: input.policyId, action: "revertir",
        previousStatus: "pagada", newStatus, reason: input.reason,
        revertsEventId: row.historicalPaidEventId, createdBy: input.userId, createdAt: now,
      }).returning({ id: installmentHistoricalPaidEvents.id });
      const updated = await tx.update(policyInstallments)
        .set({ status: newStatus, historicalPaidEventId: null })
        .where(and(
          eq(policyInstallments.id, id),
          eq(policyInstallments.policyId, input.policyId),
          eq(policyInstallments.status, "pagada"),
          eq(policyInstallments.historicalPaidEventId, row.historicalPaidEventId!),
          eq(policyInstallments.rendered, 0),
          noActivePayment,
          noRemittanceItem,
        ))
        .returning({ id: policyInstallments.id });
      if (updated.length !== 1) throw new HistoricalPaidConflictError(id);
      out.push({ installmentId: id, eventId: ev.id, status: newStatus });
    }
    return { operationId, installments: out };
  });
}

/** Auditoría de la póliza: todos los eventos (marcar y revertir), más nuevos primero. */
export async function listHistoricalPaidEvents(db: any, policyId: number) {
  return db.select({
    id: installmentHistoricalPaidEvents.id,
    operationId: installmentHistoricalPaidEvents.operationId,
    installmentId: installmentHistoricalPaidEvents.installmentId,
    installmentNumber: policyInstallments.number,
    installmentDueDate: policyInstallments.dueDate,
    installmentRebillingId: policyInstallments.rebillingId,
    action: installmentHistoricalPaidEvents.action,
    previousStatus: installmentHistoricalPaidEvents.previousStatus,
    newStatus: installmentHistoricalPaidEvents.newStatus,
    reason: installmentHistoricalPaidEvents.reason,
    revertsEventId: installmentHistoricalPaidEvents.revertsEventId,
    createdAt: installmentHistoricalPaidEvents.createdAt,
    createdByName: users.name,
  }).from(installmentHistoricalPaidEvents)
    .innerJoin(policyInstallments, eq(installmentHistoricalPaidEvents.installmentId, policyInstallments.id))
    .leftJoin(users, eq(installmentHistoricalPaidEvents.createdBy, users.id))
    .where(eq(installmentHistoricalPaidEvents.policyId, policyId))
    .orderBy(desc(installmentHistoricalPaidEvents.id))
    .all();
}

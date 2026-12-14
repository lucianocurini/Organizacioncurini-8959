// Recalcula policy_installments.status a partir de los payments confirmados
// vinculados, después de crear/editar/borrar un payment (Etapa 3A).
//
// Regla: la cuota queda "pagada" solo si existe al menos un payment que sea
// TODAS estas cosas a la vez:
//   - vinculado a esa cuota (installmentId = X);
//   - status = "confirmado" (nunca "anulado" ni "pendiente");
//   - su importe coincide EXACTAMENTE en centavos con el importe de la cuota.
// No alcanza con "cualquier confirmado" — un payment confirmado pero con un
// importe distinto (dato corrupto, o un histórico de antes de que existiera
// esta validación) NO puede justificar "pagada": no hay pago parcial, así
// que un importe que no coincide no es una cuota saldada.
//
// Si no existe ningún payment que cumpla las tres condiciones, la cuota
// vuelve a "pendiente" o "vencida" según la fecha — misma comparación que ya
// usa GET /policies/:id/installments (index.ts) para el update perezoso de
// "vencida": row.dueDate < today (string YYYY-MM-DD, comparación léxica).
//
// No implementa pago parcial: la cuota es binaria (pagada / no pagada), tal
// como funciona hoy el resto del sistema. No modifica datos históricos por
// su cuenta — si un payment viejo no cumple la condición de importe, esta
// función simplemente no lo cuenta como válido; no lo corrige ni lo toca.
//
// Etapa "Anular póliza": una cuota "no_exigible" (anulación manual de la
// póliza con effectiveDate <= dueDate, ver src/lib/policies/cancellation.ts)
// nunca vuelve sola a "pendiente"/"vencida" acá — solo un pago confirmado
// válido (cubierto por la rama de arriba) puede sacarla de no_exigible. Si
// ya existiera un pago confirmado válido para una cuota no_exigible, no
// debería haber sido marcada así por el endpoint de cancelación (que excluye
// pagadas/rendidas de esa clasificación) — de ocurrir igual, esta función la
// reconcilia a "pagada" como cualquier otra cuota, sin tratamiento especial.

import { eq, and } from "drizzle-orm";
import { payments, policyInstallments } from "../../api/database/schema";
import { toArgentinaCalendarDay } from "../dates/argentina-date";

export async function recalculateInstallmentPaymentStatus(tx: any, installmentId: number): Promise<void> {
  const installment = await tx
    .select({
      dueDate: policyInstallments.dueDate, amount: policyInstallments.amount, status: policyInstallments.status,
      historicalPaidEventId: policyInstallments.historicalPaidEventId,
    })
    .from(policyInstallments)
    .where(eq(policyInstallments.id, installmentId))
    .get();
  if (!installment) return; // la cuota ya no existe (p.ej. borrada en la misma operación) — nada que recalcular

  const confirmedPayments = await tx
    .select({ id: payments.id, amount: payments.amount })
    .from(payments)
    .where(and(eq(payments.installmentId, installmentId), eq(payments.status, "confirmado")))
    .all();

  const expectedCents = Math.round(installment.amount * 100);
  const hasValidPayment = confirmedPayments.some((p: any) => Math.round(p.amount * 100) === expectedCents);

  // Migración 0035: una cuota 'duplicada' nunca se reconcilia por esta vía —
  // ni a pagada, ni a pendiente/vencida. En el flujo normal esto nunca debería
  // dispararse (los guards de creación de payments ya rechazan imputar sobre
  // una cuota duplicada — ver isInstallmentDuplicate en index.ts), pero si de
  // todos modos se llega acá (dato corrupto, payment histórico previo a la
  // invalidación) se preserva el marcador de auditoría sin excepción.
  if (installment.status === "duplicada") return;

  if (hasValidPayment) {
    await tx.update(policyInstallments).set({ status: "pagada" }).where(eq(policyInstallments.id, installmentId));
    return;
  }

  if (installment.status === "no_exigible") return; // conserva no_exigible — no hay pago válido que la reactive

  // Migración 0040: una cuota "Pagada (histórico)" está pagada SIN un pago en
  // la oficina (por definición no tiene ninguno) — no se reconcilia a
  // pendiente/vencida acá. Solo sale de "pagada" revirtiendo la marca, con
  // motivo (POST /policies/:id/installments/historical-paid/revert).
  if (installment.historicalPaidEventId != null) return;

  const today = toArgentinaCalendarDay();
  const newStatus = installment.dueDate < today ? "vencida" : "pendiente";
  await tx.update(policyInstallments).set({ status: newStatus }).where(eq(policyInstallments.id, installmentId));
}

// Excedente por redondeo positivo autorizado al rendir un pago de contado —
// reglas puras, sin DB.
//
// Regla comercial (confirmada por el titular de la oficina): cuando un pago de
// contado se cobró con un redondeo POSITIVO registrado y autorizado
// (payment_amount_adjustments, accountDifferenceResolution="ajuste_redondeo"),
// ese excedente se entrega íntegramente a la compañía junto con el contado. No
// genera saldo a favor del asegurado ni de la oficina, ni ningún ajuste nuevo.
//
// El importe contractual del contado (cash_period_payments.cashAmountCents /
// payment_batches.totalReceivedCents) no cambia: el excedente solo habilita
// que los medios entregados (y los cheques a la compañía) lo incluyan.
//
// Nada fuera de ese caso cambia: redondeo negativo, cobros sin ajuste, lotes
// mixtos y los demás tipos de cobranza siguen con las reglas de siempre.

import { MAX_ROUNDING_ADJUSTMENT_CENTS } from "./insured-account";
import { normalizeCompanyName } from "./remittance-checks";

export interface CashPeriodRoundingInput {
  /** Lote mixto (Migración 0037): nunca lleva redondeo (el alta exige recibido = imputado). */
  mixedBatch: boolean;
  batchStatus: string | null;
  cashPeriodStatus: string;
  cashPeriodRendered: number;
  /** Aplicado: siempre el contado contractual. */
  totalReceivedCents: number;
  /** Dinero real recibido (SUM de los medios del cobro). */
  receivedAmountCents: number | null;
  cashAmountCents: number;
  /** Ajustes de payment_amount_adjustments del lote (paymentBatchId = lote). */
  adjustments: ReadonlyArray<{ amountCents: number }>;
}

/**
 * Excedente positivo autorizado de un pago de contado, en centavos (0 si no
 * corresponde). Solo hay excedente si TODO esto se cumple:
 *  - contado puro (no mixto), cobro y contado confirmados, sin rendir;
 *  - el aplicado es exactamente el contado contractual;
 *  - hay UN solo ajuste registrado para el lote, positivo;
 *  - el ajuste es exactamente recibido − aplicado (la diferencia real);
 *  - no supera el tope vigente (MAX_ROUNDING_ADJUSTMENT_CENTS).
 * Cualquier otro estado devuelve 0: nunca se inventa ni se completa un excedente.
 */
export function resolveAuthorizedRoundingExcessCents(input: CashPeriodRoundingInput): number {
  if (input.mixedBatch) return 0;
  if (input.batchStatus !== "confirmado") return 0;
  if (input.cashPeriodStatus !== "confirmado" || input.cashPeriodRendered !== 0) return 0;
  if (input.totalReceivedCents !== input.cashAmountCents) return 0;
  if (input.receivedAmountCents == null) return 0;
  if (input.adjustments.length !== 1) return 0;
  const adjustment = input.adjustments[0]!.amountCents;
  if (!Number.isInteger(adjustment) || adjustment <= 0) return 0;
  if (adjustment > MAX_ROUNDING_ADJUSTMENT_CENTS) return 0;
  if (adjustment !== input.receivedAmountCents - input.totalReceivedCents) return 0;
  return adjustment;
}

export interface RemittanceTotalInput {
  /** Suma de los medios declarados (centavos). */
  breakdownTotalCents: number;
  /** Total contractual a rendir (partidas + recargos automáticos, centavos). */
  totalCents: number;
  /** Suma de los excedentes autorizados de los contados de la rendición. */
  authorizedExcessCents: number;
}

/**
 * Total que se valida contra los medios. Regla definitiva: si la rendición
 * incluye un contado con excedente autorizado, el total es SIEMPRE el
 * contractual más el excedente completo (se entrega íntegro a la compañía);
 * si no, el contractual de siempre.
 */
export function resolveRemittanceDeliveredTotalCents(input: Pick<RemittanceTotalInput, "totalCents" | "authorizedExcessCents">): number {
  return input.authorizedExcessCents > 0 ? input.totalCents + input.authorizedExcessCents : input.totalCents;
}

/**
 * Si los medios no cuadran con el total. Con excedente autorizado: al centavo
 * contra contractual + excedente, con o sin cheques (sin la tolerancia general
 * de $1). Sin excedente, sin cambios: al centavo con cheques, $1 sin cheques.
 */
export function isRemittanceBreakdownMismatch(input: RemittanceTotalInput & { hasChecks: boolean }): boolean {
  const expected = resolveRemittanceDeliveredTotalCents(input);
  if (input.authorizedExcessCents > 0 || input.hasChecks) return input.breakdownTotalCents !== expected;
  return Math.abs(input.breakdownTotalCents - expected) > 100;
}

/** Mensaje del rechazo cuando hay excedente autorizado y los medios no lo cubren exacto. */
export function authorizedExcessMismatchMessage(input: RemittanceTotalInput): string {
  const f = (c: number) => `$${(c / 100).toFixed(2)}`;
  return `La suma de los medios (${f(input.breakdownTotalCents)}) debe ser exactamente el total a rendir más el redondeo ` +
    `autorizado: ${f(input.totalCents + input.authorizedExcessCents)} (${f(input.totalCents)} + ${f(input.authorizedExcessCents)}). ` +
    `El excedente se entrega íntegro a la compañía.`;
}

/**
 * Excedente autorizado que corresponde a la compañía de destino de los
 * cheques (siempre se entrega, ver resolveRemittanceDeliveredTotalCents):
 * solo el de las partidas de esa compañía (nunca el de otra, para que
 * un excedente no compense lo que se le rinde a otra compañía).
 */
export function authorizedExcessForCompany(
  entries: ReadonlyArray<{ companyName: string | null; authorizedExcessCents: number }>,
  companyName: string | null,
): number {
  const target = normalizeCompanyName(companyName);
  if (!target) return 0;
  return entries.reduce((s, e) => (normalizeCompanyName(e.companyName) === target ? s + e.authorizedExcessCents : s), 0);
}

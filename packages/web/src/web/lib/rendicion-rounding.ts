// Nueva rendición → excedente por redondeo positivo autorizado de los pagos de
// contado. Usa las MISMAS reglas puras que POST /api/remittances
// (src/lib/payments/remittance-rounding.ts); el backend vuelve a calcular y
// validar todo dentro de la transacción, desde los ajustes registrados.
//
// Regla definitiva: si hay excedente autorizado, los medios deben ser
// exactamente contractual + excedente, con o sin cheques (sin la tolerancia
// general de $1). Sin excedente, todo sigue igual.

import {
  resolveRemittanceDeliveredTotalCents, authorizedExcessForCompany, isRemittanceBreakdownMismatch,
} from "../../lib/payments/remittance-rounding";

interface RendicionItemForRounding {
  source?: string;
  amount: number;
  companyName?: string | null;
  cashPeriodPayment?: { mixedBatch?: boolean; authorizedRoundingExcessCents?: number | null } | null;
}

/** Excedente autorizado que informa el listado para un contado puro (0 para todo lo demás). */
export function itemAuthorizedExcessCents(item: RendicionItemForRounding): number {
  if (item.source !== "payment_batch") return 0;
  if (item.cashPeriodPayment?.mixedBatch) return 0;
  const v = Number(item.cashPeriodPayment?.authorizedRoundingExcessCents ?? 0);
  return Number.isInteger(v) && v > 0 ? v : 0;
}

export interface RendicionAmountsInput {
  items: ReadonlyArray<RendicionItemForRounding>;
  /** Total contractual a rendir (partidas + recargos automáticos), en centavos. */
  contractualTotalCents: number;
  /** Suma de los medios declarados (efectivo + transferencia + cheques), en centavos. */
  breakdownTotalCents: number;
  hasChecks: boolean;
  /** Lo que se rinde a la compañía de destino sin excedente (destinationAmountCents). */
  baseDestinationCents: number;
  deliveryCompanyName: string | null;
}

export interface RendicionAmounts {
  /** Suma de los excedentes autorizados de los contados elegidos. */
  authorizedExcessCents: number;
  /** Lo que hay que entregar: contractual + excedente (= contractual si no hay excedente). */
  totalToDeliverCents: number;
  /** Mismo criterio que el backend (ver isRemittanceBreakdownMismatch). */
  breakdownMismatch: boolean;
  /** Tope de cheques para la compañía de destino (con el excedente de sus contados). */
  destinationCents: number;
}

export function computeRendicionAmounts(input: RendicionAmountsInput): RendicionAmounts {
  const perItem = input.items.map((i) => ({ companyName: i.companyName ?? null, authorizedExcessCents: itemAuthorizedExcessCents(i) }));
  const authorizedExcessCents = perItem.reduce((s, e) => s + e.authorizedExcessCents, 0);
  const totalToDeliverCents = resolveRemittanceDeliveredTotalCents({ totalCents: input.contractualTotalCents, authorizedExcessCents });
  return {
    authorizedExcessCents,
    totalToDeliverCents,
    breakdownMismatch: isRemittanceBreakdownMismatch({
      breakdownTotalCents: input.breakdownTotalCents, totalCents: input.contractualTotalCents, authorizedExcessCents, hasChecks: input.hasChecks,
    }),
    destinationCents: input.baseDestinationCents
      + (authorizedExcessCents > 0 ? authorizedExcessForCompany(perItem, input.deliveryCompanyName) : 0),
  };
}

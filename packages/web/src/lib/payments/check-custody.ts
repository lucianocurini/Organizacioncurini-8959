// Cartera física de cheques (Etapa 2, bloque 1) — reglas puras, sin DB.
//
// received_checks.status dice en qué etapa del ciclo está un cheque, pero
// hasta ahora ningún circuito lo movía al rendir: un cheque histórico que
// figura 'en_cartera' puede no estar en la oficina. La migración 0038 marca
// esos cheques con custody_verification='pendiente' y esta clasificación los
// muestra "A verificar" hasta que alguien confirme que están físicamente.
//
// Nunca se deduce una entrega a partir de rendiciones viejas: que un cheque
// aparezca en remittance_allocations es solo un dato informativo para quien
// verifica, no cambia el grupo.

import type { ReceivedCheckStatus } from "./received-checks";

export type CustodyVerification = "pendiente" | "verificado";
export type CheckCustodyGroup = "en_cartera" | "a_verificar" | "utilizado";

export interface CheckCustodyInput {
  status: ReceivedCheckStatus | string;
  custodyVerification: CustodyVerification | string | null;
  /** Estado de la operación de origen: payment_batches.status o payments.status. */
  originStatus: string | null;
}

export interface CheckCustodyClassification {
  /** null = no se lista (cheque anulado). */
  group: CheckCustodyGroup | null;
  /** La operación que originó el cheque está anulada pero el cheque sigue 'en_cartera' (dato anterior a 0028). */
  originCancelled: boolean;
  /** Se puede confirmar que está físicamente (pasa a En cartera). */
  canConfirmCustody: boolean;
}

const DELIVERED_STATUSES: ReadonlySet<string> = new Set(["entregado_compania", "cobrado", "rechazado"]);

export function classifyCheckCustody(input: CheckCustodyInput): CheckCustodyClassification {
  if (input.status === "anulado") return { group: null, originCancelled: false, canConfirmCustody: false };
  if (DELIVERED_STATUSES.has(input.status)) return { group: "utilizado", originCancelled: false, canConfirmCustody: false };
  if (input.status !== "en_cartera") {
    // Vocabulario desconocido: nunca se lo da por presente.
    return { group: "a_verificar", originCancelled: false, canConfirmCustody: false };
  }

  // Cheque 'en_cartera' cuya operación está anulada: dato legacy (antes de
  // 0028 anular no pasaba el cheque a 'anulado'). Puede haberse devuelto al
  // cliente: queda A verificar y no se puede confirmar desde acá.
  const originCancelled = input.originStatus === "anulado";
  if (originCancelled) return { group: "a_verificar", originCancelled: true, canConfirmCustody: false };

  if (input.custodyVerification === "pendiente") return { group: "a_verificar", originCancelled: false, canConfirmCustody: true };
  if (input.custodyVerification == null || input.custodyVerification === "verificado") {
    return { group: "en_cartera", originCancelled: false, canConfirmCustody: false };
  }
  return { group: "a_verificar", originCancelled: false, canConfirmCustody: false };
}

export interface CustodyGroupTotals {
  count: number;
  amountCents: number;
}

export function sumCustodyGroup(rows: ReadonlyArray<{ amountCents: number }>): CustodyGroupTotals {
  return { count: rows.length, amountCents: rows.reduce((s, r) => s + r.amountCents, 0) };
}

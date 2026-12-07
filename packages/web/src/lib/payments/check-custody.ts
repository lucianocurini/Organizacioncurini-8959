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
export type CheckCustodyGroup = "en_cartera" | "a_verificar" | "utilizado" | "fuera_de_cartera";

export interface CheckCustodyInput {
  status: ReceivedCheckStatus | string;
  custodyVerification: CustodyVerification | string | null;
  /** Estado de la operación de origen: payment_batches.status o payments.status. */
  originStatus: string | null;
  /** Migración 0039: un administrador marcó el cheque histórico como fuera de cartera. */
  outOfPortfolioAt?: Date | string | number | null;
}

export interface CheckCustodyClassification {
  /** null = no se lista (cheque anulado). */
  group: CheckCustodyGroup | null;
  /** La operación que originó el cheque está anulada pero el cheque sigue 'en_cartera' (dato anterior a 0028). */
  originCancelled: boolean;
  /** Se puede confirmar que está físicamente (pasa a En cartera). */
  canConfirmCustody: boolean;
  /**
   * Se puede marcar "Fuera de cartera (histórico)": SOLO un cheque histórico
   * (custody_verification='pendiente', status 'en_cartera') que sigue A
   * verificar. Incluye los de cobro anulado legacy (también están A verificar
   * y pueden haberse devuelto). Nunca un cheque nuevo, verificado, usado,
   * anulado ni ya marcado.
   */
  canMarkOutOfPortfolio: boolean;
}

const DELIVERED_STATUSES: ReadonlySet<string> = new Set(["entregado_compania", "cobrado", "rechazado"]);

function result(group: CheckCustodyGroup | null, originCancelled = false, canConfirmCustody = false, canMarkOutOfPortfolio = false): CheckCustodyClassification {
  return { group, originCancelled, canConfirmCustody, canMarkOutOfPortfolio };
}

export function classifyCheckCustody(input: CheckCustodyInput): CheckCustodyClassification {
  if (input.status === "anulado") return result(null);
  if (DELIVERED_STATUSES.has(input.status)) return result("utilizado");
  if (input.status !== "en_cartera") {
    // Vocabulario desconocido: nunca se lo da por presente.
    return result("a_verificar");
  }

  // Marcado fuera de cartera (0039): sale de A verificar y nunca vuelve a
  // estar disponible. status/custody_verification quedan como estaban.
  if (input.outOfPortfolioAt != null) return result("fuera_de_cartera");

  const historicalPending = input.custodyVerification === "pendiente";

  // Cheque 'en_cartera' cuya operación está anulada: dato legacy (antes de
  // 0028 anular no pasaba el cheque a 'anulado'). Puede haberse devuelto al
  // cliente: queda A verificar y no se puede confirmar desde acá.
  const originCancelled = input.originStatus === "anulado";
  if (originCancelled) return result("a_verificar", true, false, historicalPending);

  if (historicalPending) return result("a_verificar", false, true, true);
  if (input.custodyVerification == null || input.custodyVerification === "verificado") {
    return result("en_cartera");
  }
  return result("a_verificar");
}

export interface CustodyGroupTotals {
  count: number;
  amountCents: number;
}

export function sumCustodyGroup(rows: ReadonlyArray<{ amountCents: number }>): CustodyGroupTotals {
  return { count: rows.length, amountCents: rows.reduce((s, r) => s + r.amountCents, 0) };
}

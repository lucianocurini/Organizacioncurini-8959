// Cheques de cartera entregados en una rendición (Etapa 2, bloque 2) —
// reglas puras, sin DB.
//
// En "Cómo se paga a la compañía" el medio Cheque ya no es un importe libre:
// son cheques físicos elegidos de la cartera, cada uno por su importe
// completo (nunca se parte uno ni se genera un sobrante). Un cheque puede
// venir de cualquier cobro (individual o lote): no se relaciona con la póliza,
// cuota ni cobro de las partidas que se rinden.

import { classifyCheckCustody } from "./check-custody";

export class RemittanceCheckSelectionError extends Error {}

/** Normaliza deliveredCheckIds del body: enteros positivos, sin repetidos. */
export function normalizeDeliveredCheckIds(raw: unknown): number[] {
  if (raw == null) return [];
  if (!Array.isArray(raw)) throw new RemittanceCheckSelectionError("Los cheques elegidos deben enviarse como una lista.");
  const ids = raw.map((v) => Number(v));
  if (ids.some((id) => !Number.isInteger(id) || id <= 0)) {
    throw new RemittanceCheckSelectionError("Hay un cheque elegido inválido.");
  }
  if (new Set(ids).size !== ids.length) throw new RemittanceCheckSelectionError("El mismo cheque está elegido dos veces.");
  return ids;
}

/** Un cheque se puede entregar solo si está En cartera (no A verificar, no usado, no anulado, origen vigente). */
export function isCheckSelectableForRemittance(check: {
  status: string;
  custodyVerification: string | null;
  originStatus: string | null;
  /** Migración 0039: un cheque marcado fuera de cartera nunca se entrega. */
  outOfPortfolioAt?: Date | string | number | null;
}): boolean {
  if (check.status !== "en_cartera") return false;
  return classifyCheckCustody(check).group === "en_cartera";
}

export interface RemittanceMeansInput {
  /** Importe declarado en el medio Cheque (centavos). */
  chequeCents: number;
  /** Suma de todos los medios declarados (centavos). */
  breakdownTotalCents: number;
  /** Total a rendir (partidas + recargos automáticos, centavos). */
  totalCents: number;
  /** Importes completos de los cheques elegidos (centavos). */
  selectedCheckAmountsCents: ReadonlyArray<number>;
}

/**
 * Reglas de los medios cuando interviene el medio Cheque:
 *  - el medio Cheque es exactamente la suma de los cheques elegidos (por su
 *    importe completo); sin cheques elegidos, el medio Cheque debe ser 0;
 *  - con cheques, la suma de los medios coincide al centavo con el total.
 * Devuelve el mensaje de error, o null si está todo bien.
 */
export function validateRemittanceMeansWithChecks(input: RemittanceMeansInput): string | null {
  const checksTotal = input.selectedCheckAmountsCents.reduce((s, c) => s + c, 0);
  if (input.selectedCheckAmountsCents.length === 0) {
    return input.chequeCents > 0
      ? "Para rendir con cheque elegí los cheques de la cartera: el importe en cheque es la suma de los cheques elegidos."
      : null;
  }
  if (input.chequeCents !== checksTotal) {
    return `El importe en cheque ($${(input.chequeCents / 100).toFixed(2)}) debe ser la suma completa de los cheques elegidos ` +
      `($${(checksTotal / 100).toFixed(2)}): un cheque no se puede partir.`;
  }
  if (input.breakdownTotalCents !== input.totalCents) {
    return `La suma de los medios ($${(input.breakdownTotalCents / 100).toFixed(2)}) debe coincidir con el total a rendir ` +
      `($${(input.totalCents / 100).toFixed(2)}).`;
  }
  return null;
}

/**
 * Los cheques elegidos no pueden superar lo que se le rinde a la compañía de
 * destino (no se genera sobrante ni se parte un cheque). Devuelve el mensaje
 * de error, o null.
 */
export function validateChecksWithinDestination(checksTotalCents: number, destinationCents: number, companyName: string): string | null {
  if (checksTotalCents > destinationCents) {
    return `Los cheques elegidos ($${(checksTotalCents / 100).toFixed(2)}) superan lo que se rinde a ${companyName} ` +
      `($${(destinationCents / 100).toFixed(2)}). Un cheque se entrega completo: elegí otro o combiná con otros medios.`;
  }
  return null;
}

export function normalizeCompanyName(name: string | null | undefined): string {
  return String(name ?? "").trim().toLowerCase().replace(/\s+/g, " ");
}

/** "pesos" (número con hasta 2 decimales) → centavos. */
export function toCents(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) ? Math.round(n * 100) : 0;
}

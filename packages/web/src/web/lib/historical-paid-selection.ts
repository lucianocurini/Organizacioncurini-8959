// Selección de cuotas para "Marcar como pagadas (histórico)" / "Revertir
// marca histórica" en Pólizas → Detalle → Cuotas. Helpers puros, sin DOM.
// El servidor vuelve a validar todo (y es la autoridad): esto solo decide qué
// casillas se pueden tildar y qué acción ofrece la barra.

export interface HistoricalPaidInstallmentView {
  id: number;
  number: number;
  dueDate: string;
  amount: number;
  status: string;
  rendered?: number | boolean | null;
  historicalPaidEventId?: number | null;
}

export const isHistoricalPaid = (i: HistoricalPaidInstallmentView): boolean => i.historicalPaidEventId != null;

/** Se puede marcar: pendiente o vencida, sin rendir y sin marca. */
export function canMarkHistoricalPaid(i: HistoricalPaidInstallmentView): boolean {
  return (i.status === "pendiente" || i.status === "vencida") && !i.rendered && !isHistoricalPaid(i);
}

/** Se puede revertir: tiene la marca y sigue pagada. */
export function canRevertHistoricalPaid(i: HistoricalPaidInstallmentView): boolean {
  return isHistoricalPaid(i) && i.status === "pagada";
}

export const canSelectForHistoricalPaid = (i: HistoricalPaidInstallmentView): boolean =>
  canMarkHistoricalPaid(i) || canRevertHistoricalPaid(i);

export type HistoricalPaidSelectionMode = "empty" | "mark" | "revert" | "mixed";

/** Qué acción admite la selección actual: solo marcables → marcar; solo marcadas → revertir; mezcla → ninguna. */
export function historicalPaidSelectionMode(selected: readonly HistoricalPaidInstallmentView[]): HistoricalPaidSelectionMode {
  if (selected.length === 0) return "empty";
  if (selected.every(canMarkHistoricalPaid)) return "mark";
  if (selected.every(canRevertHistoricalPaid)) return "revert";
  return "mixed";
}

/** Total de la selección en centavos (sin errores de punto flotante). */
export function historicalPaidSelectionTotalCents(selected: readonly HistoricalPaidInstallmentView[]): number {
  return selected.reduce((t, i) => t + Math.round(i.amount * 100), 0);
}

/** Cuotas seleccionadas, en el orden de la tabla (las que ya no están se descartan). */
export function pickSelected<T extends HistoricalPaidInstallmentView>(all: readonly T[], selectedIds: ReadonlySet<number>): T[] {
  return all.filter((i) => selectedIds.has(i.id));
}

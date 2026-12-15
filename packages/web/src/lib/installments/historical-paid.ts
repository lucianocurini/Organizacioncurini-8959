// "Pagada (histórico)" — reglas puras (sin DB) para marcar en lote cuotas de
// UNA póliza como pagadas fuera de la oficina, y para revertir esa marca.
// Migración 0040 (ver src/api/migrations/0040_installment_historical_paid.sql).
//
// Marcar nunca crea un pago ni toca Caja, cuenta corriente o Rendiciones; la
// cuota queda status='pagada' + historical_paid_event_id (el evento de
// auditoría). Revertir la devuelve a pendiente/vencida según su vencimiento.
// Todo o nada: si UNA cuota no es elegible, no se aplica ninguna, y se
// informa cuál y por qué.

export const HISTORICAL_PAID_MARKABLE_STATUSES = ["pendiente", "vencida"] as const;
export const HISTORICAL_PAID_MAX_INSTALLMENTS = 200;
export const HISTORICAL_PAID_REASON_MAX = 500;

/** Código del RAISE de los triggers de la 0040 (cobro/rendición sobre una cuota marcada). */
export const HISTORICAL_PAID_TRIGGER_CODE = "CUOTA_PAGADA_HISTORICA";

export interface InstallmentForHistoricalPaid {
  id: number;
  policyId: number;
  number: number;
  status: string;
  rendered: number;
  historicalPaidEventId: number | null;
  /** Algún payment no anulado (confirmado o pendiente) apunta a la cuota. */
  hasActivePayment: boolean;
  /** Algún remittance_items source='installment' apunta a la cuota. */
  hasRemittanceItem: boolean;
}

export interface HistoricalPaidProblem {
  installmentId: number;
  /** Número de cuota, si la cuota existe (para mostrar). */
  number: number | null;
  reasons: string[];
}

export class HistoricalPaidInputError extends Error {}

/** Ids pedidos: lista no vacía de enteros positivos, sin repetidos, con tope. */
export function normalizeHistoricalPaidIds(raw: unknown): number[] {
  if (!Array.isArray(raw) || raw.length === 0) throw new HistoricalPaidInputError("Elegí al menos una cuota.");
  if (raw.length > HISTORICAL_PAID_MAX_INSTALLMENTS) {
    throw new HistoricalPaidInputError(`Se pueden procesar hasta ${HISTORICAL_PAID_MAX_INSTALLMENTS} cuotas por vez.`);
  }
  const ids: number[] = [];
  const seen = new Set<number>();
  for (const v of raw) {
    if (typeof v !== "number" || !Number.isSafeInteger(v) || v <= 0) throw new HistoricalPaidInputError("Hay un identificador de cuota inválido.");
    if (seen.has(v)) throw new HistoricalPaidInputError(`La cuota ${v} está repetida en la selección.`);
    seen.add(v);
    ids.push(v);
  }
  return ids;
}

/** Motivo obligatorio (sin espacios sobrantes), con largo máximo. */
export function normalizeHistoricalPaidReason(raw: unknown): string {
  const reason = typeof raw === "string" ? raw.trim() : "";
  if (reason.length === 0) throw new HistoricalPaidInputError("El motivo es obligatorio.");
  if (reason.length > HISTORICAL_PAID_REASON_MAX) {
    throw new HistoricalPaidInputError(`El motivo puede tener hasta ${HISTORICAL_PAID_REASON_MAX} caracteres.`);
  }
  return reason;
}

function commonProblems(row: InstallmentForHistoricalPaid): string[] {
  const reasons: string[] = [];
  if (row.rendered === 1) reasons.push("ya fue rendida a la compañía");
  if (row.hasActivePayment) reasons.push("tiene un pago registrado en la oficina");
  if (row.hasRemittanceItem) reasons.push("figura en una rendición");
  return reasons;
}

function collect(
  requestedIds: readonly number[],
  rows: readonly InstallmentForHistoricalPaid[],
  policyId: number,
  specific: (row: InstallmentForHistoricalPaid) => string[],
): HistoricalPaidProblem[] {
  const byId = new Map(rows.map((r) => [r.id, r]));
  const problems: HistoricalPaidProblem[] = [];
  for (const id of requestedIds) {
    const row = byId.get(id);
    if (!row) { problems.push({ installmentId: id, number: null, reasons: ["no existe"] }); continue; }
    if (row.policyId !== policyId) { problems.push({ installmentId: id, number: row.number, reasons: ["no pertenece a esta póliza"] }); continue; }
    const reasons = [...specific(row), ...commonProblems(row)];
    if (reasons.length > 0) problems.push({ installmentId: id, number: row.number, reasons });
  }
  return problems;
}

/** Problemas para MARCAR (vacío = se puede aplicar el lote completo). */
export function findHistoricalPaidMarkProblems(
  requestedIds: readonly number[],
  rows: readonly InstallmentForHistoricalPaid[],
  policyId: number,
): HistoricalPaidProblem[] {
  return collect(requestedIds, rows, policyId, (row) => {
    if (row.historicalPaidEventId != null) return ["ya está marcada como pagada (histórico)"];
    if (!(HISTORICAL_PAID_MARKABLE_STATUSES as readonly string[]).includes(row.status)) {
      return [`está en estado «${statusLabel(row.status)}» (solo se marcan pendientes o vencidas)`];
    }
    return [];
  });
}

/** Problemas para REVERTIR la marca (vacío = se puede aplicar el lote completo). */
export function findHistoricalPaidRevertProblems(
  requestedIds: readonly number[],
  rows: readonly InstallmentForHistoricalPaid[],
  policyId: number,
): HistoricalPaidProblem[] {
  return collect(requestedIds, rows, policyId, (row) => {
    if (row.historicalPaidEventId == null) {
      return row.status === "pagada"
        ? ["está pagada pero no tiene la marca histórica (se pagó en la oficina o se marcó a mano antes): no se revierte por acá"]
        : ["no está marcada como pagada (histórico)"];
    }
    if (row.status !== "pagada") return [`tiene la marca pero está en estado «${statusLabel(row.status)}»`];
    return [];
  });
}

/** Estado al revertir: mismo criterio que recalculateInstallmentPaymentStatus (dueDate < hoy → vencida). */
export function statusAfterHistoricalPaidRevert(dueDate: string, todayArgentina: string): "pendiente" | "vencida" {
  return dueDate < todayArgentina ? "vencida" : "pendiente";
}

export function statusLabel(status: string): string {
  switch (status) {
    case "pendiente": return "Pendiente";
    case "vencida": return "Vencida";
    case "pagada": return "Pagada";
    case "no_exigible": return "No exigible";
    case "duplicada": return "Duplicada";
    default: return status;
  }
}

/** Texto de una lista de problemas, una línea por cuota. */
export function describeHistoricalPaidProblems(problems: readonly HistoricalPaidProblem[]): string {
  return problems
    .map((p) => `Cuota ${p.number != null ? `#${p.number}` : `id ${p.installmentId}`}: ${p.reasons.join("; ")}.`)
    .join("\n");
}

/** ¿La base estaba tomada por otra escritura (SQLITE_BUSY)? Nada se aplicó: se puede reintentar. */
export function isSqliteBusyError(e: unknown): boolean {
  for (let cur: any = e, i = 0; cur != null && i < 5; cur = cur.cause, i++) {
    if (cur?.code === "SQLITE_BUSY" || (typeof cur?.message === "string" && cur.message.includes("SQLITE_BUSY"))) return true;
  }
  return false;
}

/** ¿El error viene de un trigger de la 0040? (drizzle envuelve el error de libsql en `cause`). */
export function isHistoricalPaidTriggerError(e: unknown): boolean {
  for (let cur: any = e, i = 0; cur != null && i < 5; cur = cur.cause, i++) {
    if (typeof cur?.message === "string" && cur.message.includes(HISTORICAL_PAID_TRIGGER_CODE)) return true;
  }
  return false;
}

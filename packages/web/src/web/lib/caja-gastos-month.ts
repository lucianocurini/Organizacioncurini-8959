// Filtro mensual de la sección "Gastos y Sueldos" de Caja — funciones puras,
// sin React ni red. Reutiliza las reglas de mes de lib/expenses-month.ts (las
// mismas del filtro de Cobranzas → Gastos): el mes de un gasto sale de su
// `date` ("YYYY-MM-DD", día calendario de Argentina) por comparación de texto,
// nunca con `new Date(str)`.
//
// Es SOLO de presentación de esa sección: Caja sigue cargando el histórico
// completo (GET /api/cash/expenses sin parámetro) y sus totales generales
// siguen saliendo de GET /api/cash/summary — nada de acá participa de esos
// cálculos ni cambia cómo se cargan, editan o anulan gastos y sueldos.
import { toArgentinaCalendarDay } from "../../lib/dates/argentina-date";
import {
  EXPENSES_ALL_MONTHS,
  expensesMonthOfDate,
  isDateInExpensesMonth,
  type ExpensesMonthKey,
  type ExpensesMonthSelection,
} from "../../lib/expenses-month";

/** Mes actual de Argentina ("YYYY-MM") para el instante dado (por defecto, ahora). */
export function currentArgentinaExpensesMonth(now: Date | number = new Date()): ExpensesMonthKey {
  return expensesMonthOfDate(toArgentinaCalendarDay(now))!;
}

/** Filas de la selección: "all" devuelve todo el historial; un mes, solo las de su fecha. */
export function filterCajaExpensesByMonth<T extends { date?: string | null }>(
  rows: ReadonlyArray<T>,
  selection: ExpensesMonthSelection,
): T[] {
  if (selection === EXPENSES_ALL_MONTHS) return [...rows];
  return rows.filter((r) => isDateInExpensesMonth(r.date, selection));
}

export interface CajaExpensesSummary {
  /** Filas no anuladas (badge de la sección). */
  activeCount: number;
  gastos: { count: number; amountCents: number };
  sueldos: { count: number; amountCents: number };
  conciliados: number;
  anulados: number;
}

/** Contadores e importes de la sección — mismo criterio que antes (sin anulados), sobre las filas recibidas. */
export function summarizeCajaExpenses(
  rows: ReadonlyArray<{ type?: string | null; status?: string | null; amount?: number | null }>,
): CajaExpensesSummary {
  const s: CajaExpensesSummary = { activeCount: 0, gastos: { count: 0, amountCents: 0 }, sueldos: { count: 0, amountCents: 0 }, conciliados: 0, anulados: 0 };
  for (const r of rows) {
    if (r.status === "anulado") { s.anulados++; continue; }
    s.activeCount++;
    if (r.status === "conciliado") s.conciliados++;
    const cents = Math.round((Number(r.amount) || 0) * 100);
    if (r.type === "gasto_operativo") { s.gastos.count++; s.gastos.amountCents += cents; }
    else if (r.type === "sueldo") { s.sueldos.count++; s.sueldos.amountCents += cents; }
  }
  return s;
}

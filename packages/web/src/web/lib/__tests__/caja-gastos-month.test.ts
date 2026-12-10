// Filtro mensual de Caja → Gastos y Sueldos (helpers puros). Datos ficticios.
import { describe, test, expect } from "bun:test";
import { currentArgentinaExpensesMonth, filterCajaExpensesByMonth, summarizeCajaExpenses } from "../caja-gastos-month";

// Historial ficticio alrededor del cambio de año.
const ROWS = [
  { id: 1, type: "gasto_operativo", date: "2026-12-01", amount: 1000, status: "registrado" },
  { id: 2, type: "sueldo", date: "2026-12-31", amount: 50000, status: "conciliado", salaryPeriod: "2026-12" },
  { id: 3, type: "gasto_operativo", date: "2026-12-31", amount: 250.5, status: "anulado" },
  { id: 4, type: "gasto_operativo", date: "2027-01-01", amount: 700, status: "registrado" },
  // Sueldo de diciembre PAGADO en enero: se filtra por la fecha del movimiento, no por el período salarial.
  { id: 5, type: "sueldo", date: "2027-01-05", amount: 52000, status: "registrado", salaryPeriod: "2026-12" },
  { id: 6, type: "gasto_operativo", date: "2026-11-30", amount: 300, status: "registrado" },
];
const ids = (rows: Array<{ id: number }>) => rows.map((r) => r.id);

describe("mes actual de Argentina por defecto", () => {
  test("31/12 a las 23:59 en Argentina (02:59 UTC del 1/1) sigue siendo diciembre", () => {
    expect(currentArgentinaExpensesMonth(new Date("2027-01-01T02:59:59Z"))).toBe("2026-12");
  });
  test("00:00 del 1/1 en Argentina (03:00 UTC) ya es enero del año siguiente", () => {
    expect(currentArgentinaExpensesMonth(new Date("2027-01-01T03:00:00Z"))).toBe("2027-01");
  });
  test("acepta un timestamp numérico", () => {
    expect(currentArgentinaExpensesMonth(Date.parse("2026-12-15T12:00:00Z"))).toBe("2026-12");
  });
});

describe("filtro por fecha del movimiento", () => {
  test("diciembre: solo filas con fecha de diciembre, incluido el 31 y la anulada", () => {
    expect(ids(filterCajaExpensesByMonth(ROWS, "2026-12"))).toEqual([1, 2, 3]);
  });
  test("enero: el 1/1 y el sueldo de diciembre pagado en enero", () => {
    expect(ids(filterCajaExpensesByMonth(ROWS, "2027-01"))).toEqual([4, 5]);
  });
  test("'Todos los meses' conserva el historial completo, en el mismo orden", () => {
    expect(ids(filterCajaExpensesByMonth(ROWS, "all"))).toEqual([1, 2, 3, 4, 5, 6]);
  });
  test("no modifica el arreglo recibido", () => {
    const copy = JSON.parse(JSON.stringify(ROWS));
    filterCajaExpensesByMonth(ROWS, "2026-12");
    expect(ROWS).toEqual(copy);
  });
  test("un mes sin movimientos devuelve vacío; fechas faltantes nunca entran", () => {
    expect(filterCajaExpensesByMonth(ROWS, "2027-02")).toEqual([]);
    expect(filterCajaExpensesByMonth([{ id: 9, date: null }], "2026-12")).toEqual([]);
  });
});

describe("contadores e importes de la sección", () => {
  test("diciembre: 1 gasto, 1 sueldo, 1 conciliado, 1 anulado (fuera de los importes)", () => {
    expect(summarizeCajaExpenses(filterCajaExpensesByMonth(ROWS, "2026-12"))).toEqual({
      activeCount: 2,
      gastos: { count: 1, amountCents: 100000 },
      sueldos: { count: 1, amountCents: 5000000 },
      conciliados: 1,
      anulados: 1,
    });
  });
  test("enero: acompaña el mes elegido", () => {
    expect(summarizeCajaExpenses(filterCajaExpensesByMonth(ROWS, "2027-01"))).toEqual({
      activeCount: 2,
      gastos: { count: 1, amountCents: 70000 },
      sueldos: { count: 1, amountCents: 5200000 },
      conciliados: 0,
      anulados: 0,
    });
  });
  test("historial completo: mismos números que el cálculo anterior de la sección (sin anulados)", () => {
    const s = summarizeCajaExpenses(ROWS);
    expect(s.gastos).toEqual({ count: 3, amountCents: 100000 + 70000 + 30000 });
    expect(s.sueldos).toEqual({ count: 2, amountCents: 5000000 + 5200000 });
    expect(s.activeCount).toBe(5);
  });
});

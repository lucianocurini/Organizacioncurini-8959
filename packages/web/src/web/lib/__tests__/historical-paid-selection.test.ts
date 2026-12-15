// Selección para "Marcar como pagadas (histórico)" / "Revertir marca histórica". Datos sintéticos.
import { describe, test, expect } from "bun:test";
import {
  canMarkHistoricalPaid, canRevertHistoricalPaid, canSelectForHistoricalPaid, historicalPaidSelectionMode,
  historicalPaidSelectionTotalCents, pickSelected,
} from "../historical-paid-selection";

const inst = (id: number, over: Record<string, any> = {}) => ({ id, number: id, dueDate: "2026-08-10", amount: 1000, status: "vencida", rendered: 0, historicalPaidEventId: null, ...over });

describe("historical-paid-selection", () => {
  test("se marcan solo pendientes/vencidas sin rendir y sin marca", () => {
    expect(canMarkHistoricalPaid(inst(1))).toBe(true);
    expect(canMarkHistoricalPaid(inst(2, { status: "pendiente" }))).toBe(true);
    expect(canMarkHistoricalPaid(inst(3, { status: "pagada" }))).toBe(false);        // cobrada en la oficina o marcada a mano antes
    expect(canMarkHistoricalPaid(inst(4, { status: "no_exigible" }))).toBe(false);
    expect(canMarkHistoricalPaid(inst(5, { rendered: 1 }))).toBe(false);
    expect(canMarkHistoricalPaid(inst(6, { status: "pagada", historicalPaidEventId: 9 }))).toBe(false);
  });

  test("se revierten solo las que tienen la marca (nunca una pagada en la oficina)", () => {
    expect(canRevertHistoricalPaid(inst(1, { status: "pagada", historicalPaidEventId: 9 }))).toBe(true);
    expect(canRevertHistoricalPaid(inst(2, { status: "pagada" }))).toBe(false);
    expect(canSelectForHistoricalPaid(inst(2, { status: "pagada" }))).toBe(false);
  });

  test("modo de la selección: marcar, revertir, mezcla o vacío", () => {
    const a = inst(1), b = inst(2, { status: "pendiente" }), m = inst(3, { status: "pagada", historicalPaidEventId: 9 });
    expect(historicalPaidSelectionMode([])).toBe("empty");
    expect(historicalPaidSelectionMode([a, b])).toBe("mark");
    expect(historicalPaidSelectionMode([m])).toBe("revert");
    expect(historicalPaidSelectionMode([a, m])).toBe("mixed");
  });

  test("total en centavos exactos y selección en el orden de la tabla", () => {
    const list = [inst(1, { amount: 0.1 }), inst(2, { amount: 0.2 }), inst(3, { amount: 1234.56 })];
    expect(historicalPaidSelectionTotalCents(list)).toBe(123486);
    expect(pickSelected(list, new Set([3, 1, 99])).map((i) => i.id)).toEqual([1, 3]);
  });
});

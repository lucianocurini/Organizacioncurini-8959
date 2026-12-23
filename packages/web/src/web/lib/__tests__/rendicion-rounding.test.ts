// Tests puros de src/web/lib/rendicion-rounding.ts — sin DB ni DOM.
import { describe, test, expect } from "bun:test";
import { computeRendicionAmounts, itemAuthorizedExcessCents } from "../rendicion-rounding";

const cash = (excess: number, companyName = "Norte", extra: Record<string, any> = {}) => ({
  source: "payment_batch", amount: 1212529.79, companyName,
  cashPeriodPayment: { mixedBatch: false, authorizedRoundingExcessCents: excess, ...extra },
});

function amounts(items: any[], breakdownTotalCents: number, hasChecks: boolean, deliveryCompanyName: string | null = "Norte") {
  const contractualTotalCents = items.reduce((s, i) => s + Math.round(i.amount * 100), 0);
  const baseDestinationCents = items.filter((i) => i.companyName === deliveryCompanyName).reduce((s, i) => s + Math.round(i.amount * 100), 0);
  return computeRendicionAmounts({ items, contractualTotalCents, breakdownTotalCents, hasChecks, baseDestinationCents, deliveryCompanyName });
}

describe("itemAuthorizedExcessCents", () => {
  test("solo contados puros con excedente entero positivo", () => {
    expect(itemAuthorizedExcessCents(cash(21))).toBe(21);
    expect(itemAuthorizedExcessCents(cash(21, "Norte", { mixedBatch: true }))).toBe(0);
    expect(itemAuthorizedExcessCents(cash(-79))).toBe(0);
    expect(itemAuthorizedExcessCents(cash(0.5))).toBe(0);
    expect(itemAuthorizedExcessCents({ source: "payment", amount: 1, cashPeriodPayment: { authorizedRoundingExcessCents: 21 } })).toBe(0);
    expect(itemAuthorizedExcessCents({ source: "payment_batch", amount: 1 })).toBe(0);
  });
});

describe("computeRendicionAmounts", () => {
  test("cheque completo de contractual + excedente: válido y amplía el destino", () => {
    const a = amounts([cash(21)], 121253000, true);
    expect(a.authorizedExcessCents).toBe(21);
    expect(a.totalToDeliverCents).toBe(121253000);
    expect(a.breakdownMismatch).toBe(false);
    expect(a.destinationCents).toBe(121253000);
  });
  test("regla definitiva: con excedente, solo contractual + excedente exacto, con o sin cheques", () => {
    for (const hasChecks of [true, false]) {
      expect(amounts([cash(21)], 121253000, hasChecks).breakdownMismatch).toBe(false);
      expect(amounts([cash(21)], 121252979, hasChecks).breakdownMismatch).toBe(true); // solo contractual
      expect(amounts([cash(21)], 121252990, hasChecks).breakdownMismatch).toBe(true); // intermedio
      expect(amounts([cash(21)], 121253001, hasChecks).breakdownMismatch).toBe(true); // de más
      expect(amounts([cash(21)], 121252999, hasChecks).breakdownMismatch).toBe(true); // sin tolerancia de $1
    }
  });
  test("sin excedente: igual que antes (al centavo con cheques, $1 sin cheques)", () => {
    expect(amounts([cash(0)], 121253000, true).breakdownMismatch).toBe(true);
    expect(amounts([cash(0)], 121253000, false).breakdownMismatch).toBe(false);
    expect(amounts([cash(0)], 121253080, false).breakdownMismatch).toBe(true);
    expect(amounts([cash(0)], 121253000, true).destinationCents).toBe(121252979);
  });
  test("el excedente de una compañía no amplía el destino de otra", () => {
    const items = [cash(21, "Norte"), { source: "payment", amount: 1212529.79, companyName: "Sur" }];
    const a = amounts(items, 2 * 121252979 + 21, true, "Sur");
    expect(a.breakdownMismatch).toBe(false);
    expect(a.destinationCents).toBe(121252979);
  });
});

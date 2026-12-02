import { describe, test, expect } from "bun:test";
import {
  normalizeDeliveredCheckIds, isCheckSelectableForRemittance, validateRemittanceMeansWithChecks,
  validateChecksWithinDestination, normalizeCompanyName, toCents, RemittanceCheckSelectionError,
} from "../../lib/payments/remittance-checks";

describe("normalizeDeliveredCheckIds", () => {
  test("ausente → lista vacía; ids válidos se conservan en orden", () => {
    expect(normalizeDeliveredCheckIds(undefined)).toEqual([]);
    expect(normalizeDeliveredCheckIds(null)).toEqual([]);
    expect(normalizeDeliveredCheckIds([3, "7"])).toEqual([3, 7]);
  });
  test("rechaza repetidos, no enteros, negativos y no-listas", () => {
    for (const bad of [[1, 1], [1.5], [0], [-2], ["x"], "1", { id: 1 }]) {
      expect(() => normalizeDeliveredCheckIds(bad)).toThrow(RemittanceCheckSelectionError);
    }
  });
});

describe("isCheckSelectableForRemittance", () => {
  const base = { status: "en_cartera", custodyVerification: null as string | null, originStatus: "confirmado" };
  test("En cartera (nuevo o verificado) → sí", () => {
    expect(isCheckSelectableForRemittance(base)).toBe(true);
    expect(isCheckSelectableForRemittance({ ...base, custodyVerification: "verificado" })).toBe(true);
  });
  test("A verificar, usado, anulado o con el cobro anulado → no", () => {
    expect(isCheckSelectableForRemittance({ ...base, custodyVerification: "pendiente" })).toBe(false);
    expect(isCheckSelectableForRemittance({ ...base, status: "entregado_compania" })).toBe(false);
    expect(isCheckSelectableForRemittance({ ...base, status: "anulado" })).toBe(false);
    expect(isCheckSelectableForRemittance({ ...base, originStatus: "anulado" })).toBe(false);
  });
});

describe("validateRemittanceMeansWithChecks", () => {
  test("sin cheques: el medio Cheque debe ser 0", () => {
    expect(validateRemittanceMeansWithChecks({ chequeCents: 0, breakdownTotalCents: 100, totalCents: 100, selectedCheckAmountsCents: [] })).toBeNull();
    expect(validateRemittanceMeansWithChecks({ chequeCents: 500, breakdownTotalCents: 500, totalCents: 500, selectedCheckAmountsCents: [] })).toContain("elegí los cheques");
  });
  test("con cheques: el medio Cheque es la suma completa y los medios suman el total al centavo", () => {
    expect(validateRemittanceMeansWithChecks({ chequeCents: 3000, breakdownTotalCents: 5000, totalCents: 5000, selectedCheckAmountsCents: [1000, 2000] })).toBeNull();
    expect(validateRemittanceMeansWithChecks({ chequeCents: 2500, breakdownTotalCents: 5000, totalCents: 5000, selectedCheckAmountsCents: [1000, 2000] })).toContain("no se puede partir");
    expect(validateRemittanceMeansWithChecks({ chequeCents: 3000, breakdownTotalCents: 5001, totalCents: 5000, selectedCheckAmountsCents: [3000] })).toContain("debe coincidir");
  });
});

test("validateChecksWithinDestination: nunca un sobrante", () => {
  expect(validateChecksWithinDestination(1000, 1000, "QA")).toBeNull();
  expect(validateChecksWithinDestination(999, 1000, "QA")).toBeNull();
  expect(validateChecksWithinDestination(1001, 1000, "QA Seguros")).toContain("superan lo que se rinde a QA Seguros");
});

test("normalizeCompanyName y toCents", () => {
  expect(normalizeCompanyName("  QA   Seguros ")).toBe("qa seguros");
  expect(normalizeCompanyName(null)).toBe("");
  expect(toCents(123.45)).toBe(12345);
  expect(toCents("10")).toBe(1000);
  expect(toCents("x")).toBe(0);
  expect(toCents(0.1 + 0.2)).toBe(30);
});

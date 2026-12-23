// Tests puros de src/lib/payments/remittance-rounding.ts — sin DB.
import { describe, test, expect } from "bun:test";
import {
  resolveAuthorizedRoundingExcessCents, resolveRemittanceDeliveredTotalCents, authorizedExcessForCompany,
  isRemittanceBreakdownMismatch, authorizedExcessMismatchMessage, type CashPeriodRoundingInput,
} from "../../lib/payments/remittance-rounding";

function input(overrides: Partial<CashPeriodRoundingInput> = {}): CashPeriodRoundingInput {
  return {
    mixedBatch: false, batchStatus: "confirmado", cashPeriodStatus: "confirmado", cashPeriodRendered: 0,
    totalReceivedCents: 121252979, receivedAmountCents: 121253000, cashAmountCents: 121252979,
    adjustments: [{ amountCents: 21 }],
    ...overrides,
  };
}

describe("resolveAuthorizedRoundingExcessCents", () => {
  test("redondeo positivo registrado, igual a recibido − aplicado → excedente", () => {
    expect(resolveAuthorizedRoundingExcessCents(input())).toBe(21);
  });
  test("tope: 500 centavos sí, 501 no", () => {
    expect(resolveAuthorizedRoundingExcessCents(input({ receivedAmountCents: 121253479, adjustments: [{ amountCents: 500 }] }))).toBe(500);
    expect(resolveAuthorizedRoundingExcessCents(input({ receivedAmountCents: 121253480, adjustments: [{ amountCents: 501 }] }))).toBe(0);
  });
  test("redondeo negativo nunca es excedente", () => {
    expect(resolveAuthorizedRoundingExcessCents(input({ receivedAmountCents: 121252900, adjustments: [{ amountCents: -79 }] }))).toBe(0);
  });
  test("sin ajuste, dos ajustes, o ajuste que no coincide con la diferencia → 0", () => {
    expect(resolveAuthorizedRoundingExcessCents(input({ adjustments: [] }))).toBe(0);
    expect(resolveAuthorizedRoundingExcessCents(input({ adjustments: [{ amountCents: 21 }, { amountCents: 21 }] }))).toBe(0);
    expect(resolveAuthorizedRoundingExcessCents(input({ adjustments: [{ amountCents: 15 }] }))).toBe(0);
    expect(resolveAuthorizedRoundingExcessCents(input({ adjustments: [{ amountCents: 20.5 }] }))).toBe(0);
  });
  test("lote mixto, anulado, contado anulado o ya rendido → 0", () => {
    expect(resolveAuthorizedRoundingExcessCents(input({ mixedBatch: true }))).toBe(0);
    expect(resolveAuthorizedRoundingExcessCents(input({ batchStatus: "anulado" }))).toBe(0);
    expect(resolveAuthorizedRoundingExcessCents(input({ batchStatus: null }))).toBe(0);
    expect(resolveAuthorizedRoundingExcessCents(input({ cashPeriodStatus: "anulado" }))).toBe(0);
    expect(resolveAuthorizedRoundingExcessCents(input({ cashPeriodRendered: 1 }))).toBe(0);
  });
  test("aplicado distinto del contado, o recibido NULL → 0", () => {
    expect(resolveAuthorizedRoundingExcessCents(input({ totalReceivedCents: 121252980, receivedAmountCents: 121253001 }))).toBe(0);
    expect(resolveAuthorizedRoundingExcessCents(input({ receivedAmountCents: null }))).toBe(0);
  });
});

describe("resolveRemittanceDeliveredTotalCents", () => {
  const base = { totalCents: 121252979, authorizedExcessCents: 21 };
  test("con excedente → siempre contractual + excedente", () => {
    expect(resolveRemittanceDeliveredTotalCents(base)).toBe(121253000);
  });
  test("sin excedente → el contractual", () => {
    expect(resolveRemittanceDeliveredTotalCents({ totalCents: 100, authorizedExcessCents: 0 })).toBe(100);
  });
});

describe("isRemittanceBreakdownMismatch", () => {
  const base = { totalCents: 121252979, authorizedExcessCents: 21 };
  test("con excedente: exacto contra contractual + excedente, con o sin cheques, sin tolerancia de $1", () => {
    for (const hasChecks of [true, false]) {
      expect(isRemittanceBreakdownMismatch({ ...base, hasChecks, breakdownTotalCents: 121253000 })).toBe(false);
      expect(isRemittanceBreakdownMismatch({ ...base, hasChecks, breakdownTotalCents: 121252979 })).toBe(true);
      expect(isRemittanceBreakdownMismatch({ ...base, hasChecks, breakdownTotalCents: 121252999 })).toBe(true);
      expect(isRemittanceBreakdownMismatch({ ...base, hasChecks, breakdownTotalCents: 121253001 })).toBe(true);
      expect(isRemittanceBreakdownMismatch({ ...base, hasChecks, breakdownTotalCents: 121253100 })).toBe(true);
    }
  });
  test("sin excedente: sin cambios (al centavo con cheques, $1 sin cheques)", () => {
    const none = { totalCents: 10000, authorizedExcessCents: 0 };
    expect(isRemittanceBreakdownMismatch({ ...none, hasChecks: true, breakdownTotalCents: 10001 })).toBe(true);
    expect(isRemittanceBreakdownMismatch({ ...none, hasChecks: false, breakdownTotalCents: 10100 })).toBe(false);
    expect(isRemittanceBreakdownMismatch({ ...none, hasChecks: false, breakdownTotalCents: 9900 })).toBe(false);
    expect(isRemittanceBreakdownMismatch({ ...none, hasChecks: false, breakdownTotalCents: 10101 })).toBe(true);
  });
  test("el mensaje de rechazo informa contractual, excedente y total exacto", () => {
    const msg = authorizedExcessMismatchMessage({ ...base, breakdownTotalCents: 121252979 });
    expect(msg).toContain("$1212530.00 ($1212529.79 + $0.21)");
    expect(msg).toContain("$1212529.79)");
  });
});

describe("authorizedExcessForCompany", () => {
  const entries = [
    { companyName: "El Norte", authorizedExcessCents: 21 },
    { companyName: " el  norte ", authorizedExcessCents: 4 },
    { companyName: "Sur", authorizedExcessCents: 300 },
    { companyName: null, authorizedExcessCents: 50 },
  ];
  test("solo el excedente de la compañía de destino", () => {
    expect(authorizedExcessForCompany(entries, "El Norte")).toBe(25);
    expect(authorizedExcessForCompany(entries, "Sur")).toBe(300);
    expect(authorizedExcessForCompany(entries, "Otra")).toBe(0);
    expect(authorizedExcessForCompany(entries, null)).toBe(0);
  });
});

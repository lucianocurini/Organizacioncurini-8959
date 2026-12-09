import { describe, test, expect } from "bun:test";
import { classifyCheckCustody, sumCustodyGroup } from "../../lib/payments/check-custody";

const c = (status: string, custodyVerification: string | null, originStatus: string | null = "confirmado") =>
  classifyCheckCustody({ status, custodyVerification, originStatus });

describe("classifyCheckCustody", () => {
  test("cheque nuevo (sin verificación pendiente) en cartera → En cartera", () => {
    expect(c("en_cartera", null)).toEqual({ group: "en_cartera", originCancelled: false, canConfirmCustody: false, canMarkOutOfPortfolio: false });
  });
  test("histórico pendiente → A verificar, se puede confirmar o marcar fuera de cartera", () => {
    expect(c("en_cartera", "pendiente")).toEqual({ group: "a_verificar", originCancelled: false, canConfirmCustody: true, canMarkOutOfPortfolio: true });
  });
  test("histórico verificado → En cartera", () => {
    expect(c("en_cartera", "verificado").group).toBe("en_cartera");
  });
  test("entregado, cobrado y rechazado → Utilizados (aunque tenga verificación pendiente)", () => {
    for (const s of ["entregado_compania", "cobrado", "rechazado"]) {
      expect(c(s, null).group).toBe("utilizado");
      expect(c(s, "pendiente").group).toBe("utilizado");
    }
  });
  test("anulado → no se lista", () => {
    expect(c("anulado", null).group).toBeNull();
    expect(c("anulado", "pendiente").group).toBeNull();
  });
  test("en_cartera con la operación anulada (dato anterior a 0028) → A verificar, sin poder confirmar", () => {
    // Histórico (pendiente) con cobro anulado: sigue A verificar y se puede marcar fuera de cartera; uno nuevo no.
    expect(c("en_cartera", "pendiente", "anulado")).toEqual({ group: "a_verificar", originCancelled: true, canConfirmCustody: false, canMarkOutOfPortfolio: true });
    expect(c("en_cartera", null, "anulado")).toEqual({ group: "a_verificar", originCancelled: true, canConfirmCustody: false, canMarkOutOfPortfolio: false });
    expect(c("en_cartera", "verificado", "anulado").group).toBe("a_verificar");
  });
  test("valores desconocidos nunca cuentan como presentes", () => {
    expect(c("depositado", null)).toEqual({ group: "a_verificar", originCancelled: false, canConfirmCustody: false, canMarkOutOfPortfolio: false });
    expect(c("en_cartera", "otra cosa")).toEqual({ group: "a_verificar", originCancelled: false, canConfirmCustody: false, canMarkOutOfPortfolio: false });
  });
});

describe("Fuera de cartera (histórico) — migración 0039", () => {
  const m = (status: string, custodyVerification: string | null, originStatus: string | null = "confirmado") =>
    classifyCheckCustody({ status, custodyVerification, originStatus, outOfPortfolioAt: new Date("2026-12-04T12:00:00Z") });

  test("histórico marcado → Fuera de cartera; ya no se confirma ni se vuelve a marcar", () => {
    expect(m("en_cartera", "pendiente")).toEqual({ group: "fuera_de_cartera", originCancelled: false, canConfirmCustody: false, canMarkOutOfPortfolio: false });
    expect(m("en_cartera", "pendiente", "anulado").group).toBe("fuera_de_cartera");
  });
  test("anulado o usado ganan sobre la marca (nunca se reaparece en cartera)", () => {
    expect(m("anulado", "pendiente").group).toBeNull();
    expect(m("entregado_compania", "pendiente").group).toBe("utilizado");
  });
  test("solo los históricos pendientes son elegibles: nuevos, verificados y usados no", () => {
    expect(c("en_cartera", null).canMarkOutOfPortfolio).toBe(false);
    expect(c("en_cartera", "verificado").canMarkOutOfPortfolio).toBe(false);
    for (const s of ["entregado_compania", "cobrado", "rechazado", "anulado"]) expect(c(s, "pendiente").canMarkOutOfPortfolio).toBe(false);
  });
  test("sin marca (null/undefined) la clasificación no cambia", () => {
    expect(classifyCheckCustody({ status: "en_cartera", custodyVerification: "pendiente", originStatus: "confirmado", outOfPortfolioAt: null }).group).toBe("a_verificar");
  });
});

test("sumCustodyGroup", () => {
  expect(sumCustodyGroup([])).toEqual({ count: 0, amountCents: 0 });
  expect(sumCustodyGroup([{ amountCents: 150 }, { amountCents: 250 }])).toEqual({ count: 2, amountCents: 400 });
});

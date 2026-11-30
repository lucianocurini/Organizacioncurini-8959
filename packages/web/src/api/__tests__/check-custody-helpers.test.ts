import { describe, test, expect } from "bun:test";
import { classifyCheckCustody, sumCustodyGroup } from "../../lib/payments/check-custody";

const c = (status: string, custodyVerification: string | null, originStatus: string | null = "confirmado") =>
  classifyCheckCustody({ status, custodyVerification, originStatus });

describe("classifyCheckCustody", () => {
  test("cheque nuevo (sin verificación pendiente) en cartera → En cartera", () => {
    expect(c("en_cartera", null)).toEqual({ group: "en_cartera", originCancelled: false, canConfirmCustody: false });
  });
  test("histórico pendiente → A verificar, se puede confirmar", () => {
    expect(c("en_cartera", "pendiente")).toEqual({ group: "a_verificar", originCancelled: false, canConfirmCustody: true });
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
    expect(c("en_cartera", "pendiente", "anulado")).toEqual({ group: "a_verificar", originCancelled: true, canConfirmCustody: false });
    expect(c("en_cartera", null, "anulado")).toEqual({ group: "a_verificar", originCancelled: true, canConfirmCustody: false });
    expect(c("en_cartera", "verificado", "anulado").group).toBe("a_verificar");
  });
  test("valores desconocidos nunca cuentan como presentes", () => {
    expect(c("depositado", null)).toEqual({ group: "a_verificar", originCancelled: false, canConfirmCustody: false });
    expect(c("en_cartera", "otra cosa")).toEqual({ group: "a_verificar", originCancelled: false, canConfirmCustody: false });
  });
});

test("sumCustodyGroup", () => {
  expect(sumCustodyGroup([])).toEqual({ count: 0, amountCents: 0 });
  expect(sumCustodyGroup([{ amountCents: 150 }, { amountCents: 250 }])).toEqual({ count: 2, amountCents: 400 });
});

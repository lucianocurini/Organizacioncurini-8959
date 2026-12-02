// rendidoPorMedioDePago — reglas puras (lib/payments/caja-summary.ts).
import { describe, test, expect } from "bun:test";
import {
  classifyRemittanceForRendido, classifyRemittanceMedioDePago, accumulateMedioDePago, emptyMedioDePagoAccumulator,
  accumulateRemittanceContribution, emptyRendidoAccumulator, type RemittanceForRendido,
} from "../../lib/payments/caja-summary";

type Alloc = { method: string; amountCents: number; isProntoPagoSurcharge?: boolean };

/** Rendición bajo el modelo de allocations (state "complete"). */
function complete(allocs: Alloc[], breakdown: Record<string, number>, deliveredChequeCents = 0) {
  const sum = allocs.reduce((s, a) => s + a.amountCents, 0);
  const r: RemittanceForRendido = {
    remittanceId: 1, date: "2027-07-15",
    allocations: allocs.map((a) => ({ method: a.method, amountCents: a.amountCents, isProntoPagoSurcharge: a.isProntoPagoSurcharge ?? false })),
    expectedCollectedCents: sum, hasRealMoneyItems: true, legacyPaymentBreakdownRaw: JSON.stringify(breakdown),
  };
  const contribution = classifyRemittanceForRendido(r);
  return { contribution, cls: classifyRemittanceMedioDePago({ contribution, paymentBreakdownRaw: JSON.stringify(breakdown), deliveredChequeCents }) };
}
/** Rendición histórica sin allocations (state "legacy"): lo rendido sale del propio desglose. */
function legacy(breakdown: Record<string, number>, deliveredChequeCents = 0) {
  const raw = JSON.stringify(breakdown);
  const contribution = classifyRemittanceForRendido({
    remittanceId: 2, date: "2026-01-10", allocations: [], expectedCollectedCents: 0, hasRealMoneyItems: true, legacyPaymentBreakdownRaw: raw,
  });
  return { contribution, cls: classifyRemittanceMedioDePago({ contribution, paymentBreakdownRaw: raw, deliveredChequeCents }) };
}

describe("classifyRemittanceMedioDePago", () => {
  test("caso de prueba: partidas con medio contable Cheque pagadas por transferencia, sin cheques entregados → $30.000 transferencia, $0 cheque", () => {
    const { cls } = complete([{ method: "cheque", amountCents: 2000000 }, { method: "cheque", amountCents: 1000000 }], { transferencia: 30000 });
    expect(cls).toEqual({ ownCents: 3000000, recargoCents: 0, verified: true, byMedioCents: { efectivo: 0, transferencia: 3000000, cheque: 0 }, reason: null });
  });

  test("cheque declarado y respaldado por entregas físicas al centavo → verificado", () => {
    const { cls } = complete([{ method: "efectivo", amountCents: 5000000 }], { cheque: 30000, transferencia: 20000 }, 3000000);
    expect(cls!.verified).toBe(true);
    expect(cls!.byMedioCents).toEqual({ efectivo: 0, transferencia: 2000000, cheque: 3000000 });
  });

  test("cheque declarado sin entregas registradas (rendición vieja) → sin medio verificable, nunca desde allocations", () => {
    const { cls } = complete([{ method: "cheque", amountCents: 100000 }], { cheque: 1000 });
    expect(cls).toEqual({ ownCents: 100000, recargoCents: 0, verified: false, byMedioCents: { efectivo: 0, transferencia: 0, cheque: 0 }, reason: "cheque_sin_entregas_registradas" });
    const partial = complete([{ method: "efectivo", amountCents: 100000 }], { cheque: 1000 }, 60000);
    expect(partial.cls!.reason).toBe("cheque_sin_entregas_registradas");
  });

  test("redondeo histórico: cobrado $380.003, declarado $380.000 → no coincide al centavo → sin medio verificable", () => {
    const { cls } = complete([{ method: "efectivo", amountCents: 38000300 }], { efectivo: 380000 });
    expect(cls!.verified).toBe(false);
    expect(cls!.reason).toBe("no_coincide_con_lo_rendido");
    expect(cls!.ownCents).toBe(38000300);
  });

  test("diferencia de centavos dentro de la vieja tolerancia de $1 → tampoco se verifica", () => {
    const { cls } = complete([{ method: "transferencia", amountCents: 100050 }], { transferencia: 1000 });
    expect(cls!.reason).toBe("no_coincide_con_lo_rendido");
  });

  test("dinero directo a compañía: una rendición solo directa no aporta dinero propio; mezclada, su parte propia queda sin medio", () => {
    const onlyDirect = complete([{ method: "transferencia_compania", amountCents: 38000000 }], { transferencia: 380000 });
    expect(onlyDirect.cls).toBeNull();
    const mixed = complete([{ method: "efectivo", amountCents: 100000 }, { method: "transferencia_compania", amountCents: 38000000 }], { transferencia: 381000 });
    expect(mixed.cls).toEqual({ ownCents: 100000, recargoCents: 0, verified: false, byMedioCents: { efectivo: 0, transferencia: 0, cheque: 0 }, reason: "mezcla_directo_compania" });
    const declaredDirect = complete([{ method: "efectivo", amountCents: 100000 }], { efectivo: 1000, link_pago: 500 });
    expect(declaredDirect.cls!.reason).toBe("mezcla_directo_compania");
  });

  test("recargo Pronto Pago: queda dentro del medio verificado e informado aparte, no se suma dos veces", () => {
    const { cls } = complete([{ method: "efectivo", amountCents: 100000 }, { method: "efectivo", amountCents: 90000, isProntoPagoSurcharge: true }], { transferencia: 1900 });
    expect(cls).toEqual({ ownCents: 190000, recargoCents: 90000, verified: true, byMedioCents: { efectivo: 0, transferencia: 190000, cheque: 0 }, reason: null });
    const acc = emptyMedioDePagoAccumulator();
    accumulateMedioDePago(cls, acc);
    expect(acc.totalCents).toBe(190000);
    expect(acc.byMedioCents.transferencia + acc.byMedioCents.efectivo + acc.byMedioCents.cheque + acc.sinMedioVerificableCents).toBe(acc.totalCents);
    expect(acc.recargoCents).toBe(90000);
  });

  test("históricas sin allocations: desglose solo con efectivo/transferencia se verifica; una clave pronto_pago o desconocida no dice el medio", () => {
    expect(legacy({ efectivo: 500, transferencia: 300 }).cls!.byMedioCents).toEqual({ efectivo: 50000, transferencia: 30000, cheque: 0 });
    expect(legacy({ efectivo: 500, pronto_pago: 900 }).cls!.reason).toBe("clave_sin_medio");
    expect(legacy({ combinado: 800 }).cls!.reason).toBe("clave_sin_medio");
    expect(legacy({ cheque: 800 }).cls!.reason).toBe("cheque_sin_entregas_registradas");
    expect(legacy({ efectivo: 200, transferencia_compania: 800 }).cls!.reason).toBe("mezcla_directo_compania");
  });

  test("sin dinero rendido (solo deuda) o inconsistente → no aporta", () => {
    const zero = classifyRemittanceForRendido({ remittanceId: 3, date: "x", allocations: [], expectedCollectedCents: 0, hasRealMoneyItems: false, legacyPaymentBreakdownRaw: "{}" });
    expect(classifyRemittanceMedioDePago({ contribution: zero, paymentBreakdownRaw: "{}", deliveredChequeCents: 0 })).toBeNull();
    const bad = classifyRemittanceForRendido({
      remittanceId: 4, date: "x", allocations: [{ method: "efectivo", amountCents: 100, isProntoPagoSurcharge: false }],
      expectedCollectedCents: 999, hasRealMoneyItems: true, legacyPaymentBreakdownRaw: "{}",
    });
    expect(classifyRemittanceMedioDePago({ contribution: bad, paymentBreakdownRaw: "{\"efectivo\":1}", deliveredChequeCents: 0 })).toBeNull();
  });
});

test("el total por medio de pago es siempre el mismo dinero propio que rendidoPorMetodo.total", () => {
  const cases = [
    complete([{ method: "cheque", amountCents: 3000000 }], { transferencia: 30000 }),
    complete([{ method: "efectivo", amountCents: 38000300 }], { efectivo: 380000 }),
    complete([{ method: "efectivo", amountCents: 100000 }, { method: "transferencia_compania", amountCents: 38000000 }], { transferencia: 381000 }),
    complete([{ method: "efectivo", amountCents: 100000 }, { method: "efectivo", amountCents: 90000, isProntoPagoSurcharge: true }], { transferencia: 1900 }),
    legacy({ efectivo: 500, pronto_pago: 900, raro: 10 }),
  ];
  const rend = emptyRendidoAccumulator();
  const medio = emptyMedioDePagoAccumulator();
  for (const c of cases) {
    accumulateRemittanceContribution(c.contribution, rend);
    accumulateMedioDePago(c.cls, medio);
  }
  expect(medio.totalCents).toBe(rend.cartera.totalCents + rend.otrosLegacyCents);
  expect(medio.byMedioCents.efectivo + medio.byMedioCents.transferencia + medio.byMedioCents.cheque + medio.sinMedioVerificableCents).toBe(medio.totalCents);
  expect(medio.recargoCents).toBe(rend.cartera.recargosProntoPagoCents);
  expect(medio.sinMedioVerificableCount).toBe(3);
});

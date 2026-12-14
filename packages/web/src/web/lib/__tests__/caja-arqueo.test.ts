// Simulador de arqueo — helpers puros (src/web/lib/caja-arqueo.ts). Datos ficticios.
import { describe, test, expect } from "bun:test";
import {
  parseArsAmountToCents, pesosToCentsOrNull, computeArqueo, formatArqueoCorte, type ParsedArsAmount,
} from "../caja-arqueo";

const ok = (cents: number): ParsedArsAmount => ({ kind: "ok", cents });
const empty: ParsedArsAmount = { kind: "empty" };

describe("parseArsAmountToCents", () => {
  test("formato argentino: miles con punto, decimales con coma", () => {
    expect(parseArsAmountToCents("1.234,56")).toEqual(ok(123456));
    expect(parseArsAmountToCents("1.840.915,36")).toEqual(ok(184091536));
    expect(parseArsAmountToCents("1234,5")).toEqual(ok(123450));
    expect(parseArsAmountToCents("1234")).toEqual(ok(123400));
    expect(parseArsAmountToCents("12.345")).toEqual(ok(1234500));
    expect(parseArsAmountToCents("  $ 1.000,01 ")).toEqual(ok(100001));
  });

  test("vacío no es cero; \"0\" sí es cero", () => {
    expect(parseArsAmountToCents("")).toEqual(empty);
    expect(parseArsAmountToCents("   ")).toEqual(empty);
    expect(parseArsAmountToCents("0")).toEqual(ok(0));
    expect(parseArsAmountToCents("0,00")).toEqual(ok(0));
  });

  test("rechaza formatos ambiguos o inválidos en vez de adivinar", () => {
    for (const s of ["1234.56", "1,234.56", "12.34", "1.2345", "1,234", "-100", "abc", "1.234,567", "1..234", ",50"]) {
      expect(parseArsAmountToCents(s).kind).toBe("invalid");
    }
  });
});

describe("pesosToCentsOrNull", () => {
  test("redondea a centavos y rechaza lo que no es número", () => {
    expect(pesosToCentsOrNull(1840915.36)).toBe(184091536);
    expect(pesosToCentsOrNull(-500.5)).toBe(-50050);
    expect(pesosToCentsOrNull(undefined)).toBeNull();
    expect(pesosToCentsOrNull(NaN)).toBeNull();
    expect(pesosToCentsOrNull("100")).toBeNull();
  });
});

describe("computeArqueo: fondos esperados − (efectivo + cheques + Mercado Pago)", () => {
  const expected = 184091536; // $1.840.915,36

  test("faltante: los fondos reales no alcanzan", () => {
    const r = computeArqueo(expected, { efectivo: ok(100000000), cheques: ok(50000000), mercadoPago: ok(30000000) });
    expect(r).toEqual({ status: "faltante", expectedCents: expected, realCents: 180000000, diffCents: 4091536, absDiffCents: 4091536 });
  });

  test("sobrante: hay más fondos reales que esperados", () => {
    const r = computeArqueo(expected, { efectivo: ok(100000000), cheques: ok(60000000), mercadoPago: ok(30000000) });
    expect(r).toEqual({ status: "sobrante", expectedCents: expected, realCents: 190000000, diffCents: -5908464, absDiffCents: 5908464 });
  });

  test("cuadra: diferencia exacta de cero, sin errores de punto flotante", () => {
    // 1.000.000,10 + 500.000,20 + 340.915,06 = 1.840.915,36 (en pesos con decimales daría 1840915.3600000001).
    const fields = {
      efectivo: parseArsAmountToCents("1.000.000,10"),
      cheques: parseArsAmountToCents("500.000,20"),
      mercadoPago: parseArsAmountToCents("340.915,06"),
    };
    const r = computeArqueo(pesosToCentsOrNull(1840915.36), fields);
    expect(r.status).toBe("cuadra");
    if (r.status === "cuadra") { expect(r.diffCents).toBe(0); expect(r.realCents).toBe(expected); }
  });

  test("incompleto: un campo vacío no se toma como $0", () => {
    const r = computeArqueo(expected, { efectivo: ok(184091536), cheques: ok(0), mercadoPago: empty });
    expect(r).toEqual({ status: "incompleto", missing: ["mercadoPago"], invalid: [] });
    // Con los tres en $0 explícito sí hay resultado (todo faltante).
    expect(computeArqueo(expected, { efectivo: ok(0), cheques: ok(0), mercadoPago: ok(0) }).status).toBe("faltante");
  });

  test("incompleto: campos vacíos e inválidos se informan por separado", () => {
    const r = computeArqueo(expected, { efectivo: empty, cheques: { kind: "invalid", message: "x" }, mercadoPago: empty });
    expect(r).toEqual({ status: "incompleto", missing: ["efectivo", "mercadoPago"], invalid: ["cheques"] });
  });

  test("sin fondos esperados legibles no hay resultado", () => {
    expect(computeArqueo(null, { efectivo: ok(1), cheques: ok(1), mercadoPago: ok(1) })).toEqual({ status: "sin_esperado" });
  });
});

describe("formatArqueoCorte", () => {
  test("hora y fecha en Argentina (UTC−3), para \"Resumen consultado a las…\"", () => {
    expect(formatArqueoCorte(new Date("2026-12-13T18:05:09Z"))).toBe("15:05:09 del 13/12/2026");
    // Cerca de medianoche UTC sigue siendo el día anterior en Argentina.
    expect(formatArqueoCorte(new Date("2026-12-14T01:30:00Z"))).toBe("22:30:00 del 13/12/2026");
  });
});

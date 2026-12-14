// Simulador de arqueo de Caja de oficina — helpers puros (sin DOM, sin fetch).
//
// Compara "Fondos esperados en oficina" (summary.diferencia de GET
// /api/cash/summary, tomado tal cual: ya es pendiente total − adelantos por
// recuperar, nunca se recalcula ni se vuelve a restar nada acá) contra los
// fondos reales que la oficina cuenta a mano: efectivo contado, cheques
// físicos verificados y la parte del saldo de Mercado Pago que corresponde a
// cobranzas. Solo simula: no guarda nada ni genera movimientos.
//
// Todo el cálculo es en centavos enteros. Un campo vacío NO es $0: mientras
// falte alguno de los tres, no hay resultado.

export type ParsedArsAmount =
  | { kind: "empty" }
  | { kind: "invalid"; message: string }
  | { kind: "ok"; cents: number };

export const ARS_AMOUNT_FORMAT_MESSAGE = "Usá el formato 1.234,56 (punto para miles, coma para decimales).";

// Formato argentino estricto: miles con punto (grupos de 3) o sin separador,
// decimales con coma (1 o 2 dígitos). Sin signo: un conteo no es negativo.
// "1234.56" se rechaza a propósito (sería ambiguo: ¿miles o decimales?).
const INTEGER_PART = String.raw`(\d{1,3}(?:\.\d{3})+|\d+)`;
const WITH_DECIMALS = new RegExp(`^${INTEGER_PART},(\\d{1,2})$`);
const WITHOUT_DECIMALS = new RegExp(`^${INTEGER_PART}$`);

/** Lee un importe tipeado en pesos ("1.234,56", "$ 1234,5", "0") y lo devuelve en centavos. */
export function parseArsAmountToCents(raw: string): ParsedArsAmount {
  const s = raw.trim().replace(/^\$\s*/, "");
  if (s === "") return { kind: "empty" };
  let integerPart: string;
  let decimals = "";
  const withDecimals = WITH_DECIMALS.exec(s);
  if (withDecimals) {
    integerPart = withDecimals[1]!;
    decimals = withDecimals[2]!;
  } else if (WITHOUT_DECIMALS.test(s)) {
    integerPart = s;
  } else {
    return { kind: "invalid", message: ARS_AMOUNT_FORMAT_MESSAGE };
  }
  const cents = Number(integerPart.replace(/\./g, "")) * 100 + Number(decimals.padEnd(2, "0"));
  if (!Number.isSafeInteger(cents)) return { kind: "invalid", message: "El importe es demasiado grande." };
  return { kind: "ok", cents };
}

/** Pesos de la API (número con decimales) a centavos; null si no es un número finito. */
export function pesosToCentsOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? Math.round(value * 100) : null;
}

export type ArqueoFieldKey = "efectivo" | "cheques" | "mercadoPago";

export const ARQUEO_FIELD_LABELS: Record<ArqueoFieldKey, string> = {
  efectivo: "Efectivo contado",
  cheques: "Cheques físicos verificados",
  mercadoPago: "Saldo de Mercado Pago que corresponde a cobranzas",
};

export const ARQUEO_FIELD_ORDER: readonly ArqueoFieldKey[] = ["efectivo", "cheques", "mercadoPago"];

export type ArqueoResult =
  | { status: "sin_esperado" }
  | { status: "incompleto"; missing: ArqueoFieldKey[]; invalid: ArqueoFieldKey[] }
  | {
      status: "faltante" | "sobrante" | "cuadra";
      expectedCents: number;
      realCents: number;
      /** Fondos esperados − fondos reales: positivo = faltante, negativo = sobrante. */
      diffCents: number;
      /** |diffCents|, para mostrar sin signo junto a la etiqueta. */
      absDiffCents: number;
    };

/**
 * Fondos esperados − (efectivo + cheques + Mercado Pago), en centavos.
 * Solo da resultado con los tres campos completos y válidos.
 */
export function computeArqueo(
  expectedCents: number | null,
  fields: Record<ArqueoFieldKey, ParsedArsAmount>,
): ArqueoResult {
  if (expectedCents === null || !Number.isSafeInteger(expectedCents)) return { status: "sin_esperado" };
  const missing = ARQUEO_FIELD_ORDER.filter((k) => fields[k].kind === "empty");
  const invalid = ARQUEO_FIELD_ORDER.filter((k) => fields[k].kind === "invalid");
  if (missing.length > 0 || invalid.length > 0) return { status: "incompleto", missing, invalid };
  const realCents = ARQUEO_FIELD_ORDER.reduce((t, k) => t + (fields[k] as { cents: number }).cents, 0);
  const diffCents = expectedCents - realCents;
  return {
    status: diffCents > 0 ? "faltante" : diffCents < 0 ? "sobrante" : "cuadra",
    expectedCents,
    realCents,
    diffCents,
    absDiffCents: Math.abs(diffCents),
  };
}

/**
 * Hora y fecha de la consulta del resumen, en hora de Argentina, para leerse
 * después de "Resumen consultado a las…": "15:05:09 del 13/12/2026".
 */
export function formatArqueoCorte(d: Date): string {
  const tz = "America/Argentina/Buenos_Aires";
  const hora = d.toLocaleTimeString("es-AR", { timeZone: tz, hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });
  const fecha = d.toLocaleDateString("es-AR", { timeZone: tz, day: "2-digit", month: "2-digit", year: "numeric" });
  return `${hora} del ${fecha}`;
}

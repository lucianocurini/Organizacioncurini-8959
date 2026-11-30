// Nueva rendición → medio Cheque = cheques de cartera elegidos (Etapa 2,
// bloque 2). Helpers puros del lado del cliente; el backend vuelve a validar
// todo dentro de la transacción (POST /api/remittances).

export interface AvailableCheck {
  id: number;
  checkNumber: string;
  bankName: string;
  drawerName: string | null;
  dueDate: string;
  amountCents: number;
  origin: { type: "batch" | "payment"; id: number; status: string; date: string | null };
  insuredDisplay: string;
}

export function normalizeCompanyName(name: string | null | undefined): string {
  return String(name ?? "").trim().toLowerCase().replace(/\s+/g, " ");
}

/**
 * Importe que se rinde a una compañía (centavos): partidas de esa compañía y,
 * si es Rivadavia, el recargo Pronto Pago automático (el único recargo que
 * suma el backend, siempre de Rivadavia).
 */
export function destinationAmountCents(
  items: ReadonlyArray<{ amount: number; companyName?: string | null }>,
  companyName: string | null | undefined,
  autoSurchargeTotal = 0,
): number {
  const target = normalizeCompanyName(companyName);
  if (!target) return 0;
  let cents = 0;
  for (const i of items) if (normalizeCompanyName(i.companyName) === target) cents += Math.round(i.amount * 100);
  if (target.includes("rivadavia")) cents += Math.round(autoSurchargeTotal * 100);
  return cents;
}

/** Si todas las partidas son de una misma compañía conocida, se propone esa. */
export function defaultDeliveryCompanyId(
  items: ReadonlyArray<{ companyName?: string | null }>,
  companies: ReadonlyArray<{ id: number; name: string }>,
): number | null {
  const names = new Set(items.map((i) => normalizeCompanyName(i.companyName)).filter(Boolean));
  if (names.size !== 1) return null;
  const [only] = [...names];
  return companies.find((c) => normalizeCompanyName(c.name) === only)?.id ?? null;
}

export function sumCheckCents(checks: ReadonlyArray<{ amountCents: number }>): number {
  return checks.reduce((s, c) => s + c.amountCents, 0);
}

/** Mensaje que impide confirmar, o null. */
export function chequeSelectionError(input: {
  selectedTotalCents: number;
  companyId: number | null;
  companyName: string | null;
  destinationCents: number;
}): string | null {
  if (input.selectedTotalCents === 0) return null;
  if (input.companyId == null) return "Elegí la compañía que recibe los cheques.";
  if (input.selectedTotalCents > input.destinationCents) {
    return `Los cheques elegidos superan lo que se rinde a ${input.companyName ?? "esa compañía"}. ` +
      "Un cheque se entrega completo: elegí otro o combiná con otros medios.";
  }
  return null;
}

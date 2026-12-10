// Helpers puros de Caja (adaptación a remittance_allocations) — GET
// /api/cash/summary. Sin DB, sin efectos secundarios: reciben filas ya
// leídas por el endpoint y devuelven resultados explícitos, mismo estilo que
// batches.ts/received-checks.ts/remittance-allocations.ts.
//
// Reutiliza OWN_METHODS/DIRECT_COMPANY_METHODS de splits.ts y
// classifyRemittanceAllocationState de remittance-allocations.ts — una sola
// fuente de verdad para "qué método es propio/directo compañía" y para "cómo
// se clasifica una rendición" (no se duplica esa lógica acá).
//
// IMPORTANTE — cómo se infiere si una rendición fue creada bajo el modelo de
// allocations sin una columna nueva (no se crea migración para esto): si una
// rendición confirmada tiene CERO allocations pero sus remittance_items
// incluyen algún source 'payment' o 'cash_entry' (dinero real, no solo
// installment/manual_debt), solo puede ser una rendición histórica anterior
// a la migración 0024 — porque POST /remittances (código actual) nunca deja
// confirmar una rendición con dinero real sin generar sus allocations
// coincidentes. Ver classifyRemittanceForRendido.

import { OWN_METHODS, DIRECT_COMPANY_METHODS } from "./splits";
import { classifyRemittanceAllocationState } from "./remittance-allocations";
import { toArgentinaCalendarDay } from "../dates/argentina-date";
import { apportionCents } from "./apportion";

// ─── Métodos contables ──────────────────────────────────────────────────────

// Medios reales que representan un instrumento de pago concreto.
export const CONTABLE_METHODS = ["efectivo", "transferencia", "cheque", "link_pago", "transferencia_compania"] as const;
export type ContableMethod = (typeof CONTABLE_METHODS)[number];
const CONTABLE_METHODS_SET: ReadonlySet<string> = new Set(CONTABLE_METHODS);
export function isContableMethod(method: string): method is ContableMethod {
  return CONTABLE_METHODS_SET.has(method);
}

// Etiquetas de resumen que aparecen en campos legacy (payments.paymentMethod,
// payment_batch_splits creados para recargos de batch, remittances.
// paymentBreakdown) pero NUNCA son un instrumento real — nunca deben tratarse
// como un método contable.
export const NON_INSTRUMENT_LABELS: ReadonlySet<string> = new Set(["combinado", "lote", "pronto_pago"]);

// ─── Buckets de dinero (centavos) ──────────────────────────────────────────

export interface MoneyBucketCents {
  efectivoCents: number;
  transferenciaCents: number;
  chequeCents: number;
  recargosProntoPagoCents: number;
  totalCents: number;
}

export interface DirectCompanyBucketCents {
  transferenciaCompaniaCents: number;
  linkPagoCents: number;
  totalCents: number;
}

export function emptyMoneyBucket(): MoneyBucketCents {
  return { efectivoCents: 0, transferenciaCents: 0, chequeCents: 0, recargosProntoPagoCents: 0, totalCents: 0 };
}
export function emptyDirectCompanyBucket(): DirectCompanyBucketCents {
  return { transferenciaCompaniaCents: 0, linkPagoCents: 0, totalCents: 0 };
}

function addOwnMethodCents(bucket: MoneyBucketCents, method: string, cents: number): void {
  if (method === "efectivo") bucket.efectivoCents += cents;
  else if (method === "transferencia") bucket.transferenciaCents += cents;
  else if (method === "cheque") bucket.chequeCents += cents;
  else return; // método fuera de OWN_METHODS: no se suma a ningún lado (defensivo, no debería pasar)
  bucket.totalCents += cents;
}

function addDirectCompanyCents(bucket: DirectCompanyBucketCents, method: string, cents: number): void {
  if (method === "transferencia_compania") bucket.transferenciaCompaniaCents += cents;
  else if (method === "link_pago") bucket.linkPagoCents += cents;
  else return;
  bucket.totalCents += cents;
}

// ─── Cartera pendiente (Sección 2) ─────────────────────────────────────────

export interface CarteraInconsistency {
  sourceType: "standalone_payment" | "batch" | "batch_split_check";
  sourceId: number;
  reason: string;
}

// A. Pago standalone confirmado y rendered=0 — usa sus payment_splits reales,
// nunca payments.paymentMethod. Si la suma de splits no coincide con el
// importe del pago, se reporta como inconsistencia y NO se suma (no se
// inventa el desglose).
export interface StandalonePaymentForCartera {
  paymentId: number;
  amountCents: number;
  splits: ReadonlyArray<{ method: string; amountCents: number }>;
}

export function applyStandalonePaymentToCartera(
  payment: StandalonePaymentForCartera,
  cartera: MoneyBucketCents,
  directoCompania: DirectCompanyBucketCents,
  inconsistencias: CarteraInconsistency[]
): void {
  const splitSum = payment.splits.reduce((s, x) => s + x.amountCents, 0);
  if (splitSum !== payment.amountCents) {
    inconsistencias.push({
      sourceType: "standalone_payment",
      sourceId: payment.paymentId,
      reason:
        `La suma de los medios del pago ${payment.paymentId} ($${(splitSum / 100).toFixed(2)}) no coincide con su importe ` +
        `($${(payment.amountCents / 100).toFixed(2)}).`,
    });
    return;
  }
  for (const s of payment.splits) {
    if (OWN_METHODS.has(s.method)) addOwnMethodCents(cartera, s.method, s.amountCents);
    else if (DIRECT_COMPANY_METHODS.has(s.method)) addDirectCompanyCents(directoCompania, s.method, s.amountCents);
  }
}

// B/C. Cobro múltiple (payment_batches) — agrupado por batchId, contado una
// sola vez. Un split cheque usa received_checks para trazabilidad (la suma
// de checks debe coincidir exactamente con el split; se suma UNA vez al
// bucket cheque, nunca además el split padre).
export interface BatchCheckForCartera {
  id: number;
  amountCents: number;
}
export interface BatchSplitForCartera {
  method: string;
  amountCents: number;
  checks: ReadonlyArray<BatchCheckForCartera>;
}
export interface BatchChildForCartera {
  paymentId: number;
  status: string; // confirmado | pendiente | anulado
  rendered: number; // 0 | 1
  // Etapa "rendición por cuota" (Migración 0029): payments.amount de ESTE
  // hijo, en centavos — base del prorrateo cuando el batch queda con
  // hijos rendered mixto (algunos ya rendidos, otros no). Antes de esta
  // etapa un batch mixto era imposible (assertCompletePaymentBatches lo
  // impedía) y este campo no hacía falta.
  amountCents: number;
}
export interface BatchForCartera {
  batchId: number;
  status: string; // payment_batches.status: confirmado | anulado
  splits: ReadonlyArray<BatchSplitForCartera>;
  children: ReadonlyArray<BatchChildForCartera>;
  // Fase 2C (sobrantes/faltantes): dinero APLICADO/imputado del batch
  // completo (payment_batches.totalReceivedCents = base + recargo). Cuando
  // difiere de SUM(splits) (dinero real) porque el batch tiene una
  // diferencia ya resuelta vía accountDifferenceResolution (Fase 2B,
  // Migración 0030), la porción "sobrante" (real > aplicado) NUNCA debe
  // contarse acá — se contabiliza exclusivamente vía creditoActivoEnCajaCents
  // (ver insured-account.ts), sin importar si la cuota asociada ya se rindió
  // o no; sumar ambos duplicaría el sobrante mientras la cuota sigue
  // pendiente. undefined = sin diferencia conocida (todo batch previo a Fase
  // 2B, o backfill 1:1 de la Migración 0030): se comporta exactamente igual
  // que antes de esta fase (sin cap).
  appliedAmountCents?: number;
}

// apportionCents (reparto Hamilton/resto mayor) vive ahora en ./apportion —
// extraída para poder reutilizarse desde account-holder-funding.ts sin
// duplicar el algoritmo. Comportamiento idéntico al de la función privada
// original (mismo nombre, misma firma). Usada acá solo para ESTIMAR/MOSTRAR
// cuánta plata de un batch parcialmente rendido sigue en la oficina, por
// método — nunca para decidir qué instrumento físico (cheque/transferencia)
// se le entrega a qué compañía, eso lo define cada rendición real con su
// propio instrumento de salida (ver Migración 0029).

export interface BatchCarteraResult {
  // Porción del total REAL capeado (min(real, aplicado)) que corresponde a
  // los hijos YA rendidos de este batch — complemento exacto de lo que este
  // mismo cálculo dejó en cartera (nunca se recalcula por separado, evita
  // drift de redondeo: rendido = capeado - pendiente). 0 si el batch está
  // anulado o no tiene ningún hijo confirmado. Usado por totalCobrado —
  // nunca por cartera/cajaNeta, que no lo necesitan (ver caller en index.ts).
  renderedRealCents: number;
}

export function applyBatchToCartera(
  batch: BatchForCartera,
  cartera: MoneyBucketCents,
  directoCompania: DirectCompanyBucketCents,
  inconsistencias: CarteraInconsistency[]
): BatchCarteraResult {
  if (batch.status !== "confirmado") return { renderedRealCents: 0 }; // batches anulados no aportan cartera pendiente ni cobrado histórico

  const confirmedChildren = batch.children.filter((c) => c.status === "confirmado");
  if (confirmedChildren.length === 0) return { renderedRealCents: 0 }; // sin hijos confirmados, nada que contar

  // Etapa "rendición por cuota": cobrar por lote no obliga a rendir el lote
  // completo — un batch puede quedar con algunos hijos ya rendidos y otros
  // no, sin que eso sea una inconsistencia. Los hijos ya rendidos salen de
  // cartera pendiente; los que faltan rendir, siguen.
  const pendingChildren = confirmedChildren.filter((c) => c.rendered === 0);

  const totalChildrenAmountCents = confirmedChildren.reduce((s, c) => s + c.amountCents, 0);
  const pendingChildrenAmountCents = pendingChildren.reduce((s, c) => s + c.amountCents, 0);

  // Fase 2C: la base a prorratear/repartir nunca puede superar lo APLICADO
  // del batch — un sobrante real (SUM(splits) > appliedAmountCents) se
  // excluye acá y se contabiliza aparte, siempre, vía creditoActivoEnCajaCents
  // (ver comentario de BatchForCartera.appliedAmountCents más arriba). Un
  // faltante (SUM(splits) < appliedAmountCents) usa el real sin cambios —
  // nunca se "infla" Caja con plata que no llegó. Sin diferencia conocida
  // (appliedAmountCents undefined, o igual al real — todo batch previo a
  // Fase 2B), min(real, aplicado) = real: comportamiento idéntico a antes.
  const realSplitsTotalCents = batch.splits.reduce((s, sp) => s + sp.amountCents, 0);
  const appliedTotalCents = batch.appliedAmountCents ?? realSplitsTotalCents;
  const cappedTotalCents = Math.min(realSplitsTotalCents, appliedTotalCents);

  // splitCentsToApply[i] = cuánto de CADA split del batch corresponde a la
  // porción todavía pendiente de rendir, sobre la base ya capeada arriba.
  // Caso común (nadie se rindió todavía, sin diferencia): el split completo,
  // mismo comportamiento exacto que antes de esta etapa. Caso mixto y/o con
  // diferencia: se prorratea en proporción a cuánto de la base del batch
  // (suma de payments.amount de sus hijos) sigue sin rendir — una sola
  // operación de redondeo por batch (el total prorrateado), y apportionCents
  // reparte ese total exacto entre los splits (como pesos) sin drift.
  const pendingTargetCents = totalChildrenAmountCents > 0
    ? Math.round((cappedTotalCents * pendingChildrenAmountCents) / totalChildrenAmountCents)
    : 0;
  // Complemento exacto (nunca se prorratea por separado — mismo cappedTotalCents
  // de arriba menos lo pendiente ya calculado): esto es lo que "sale" de
  // cartera hacia rendido a medida que se rinden hijos, sin que el TOTAL
  // capeado del batch cambie nunca por el solo hecho de rendir — evita el
  // salto artificial que tenía totalCobrado antes de esta corrección (un
  // lote con diferencia mostraba un total distinto según cuántos hijos
  // estuvieran rendidos, cuando la plata real capeada del lote es la misma).
  const renderedRealCents = cappedTotalCents - pendingTargetCents;

  if (pendingChildren.length === 0) return { renderedRealCents }; // todos los hijos confirmados ya fueron rendidos — nada queda en cartera

  const splitCentsToApply = apportionCents(pendingTargetCents, batch.splits.map((s) => s.amountCents));

  batch.splits.forEach((split, i) => {
    const cents = splitCentsToApply[i]!;
    if (cents <= 0) return;
    if (split.method === "cheque") {
      const checksSum = split.checks.reduce((s, c) => s + c.amountCents, 0);
      if (checksSum !== split.amountCents) {
        inconsistencias.push({
          sourceType: "batch_split_check",
          sourceId: batch.batchId,
          reason:
            `La suma de los cheques del cobro ${batch.batchId} ($${(checksSum / 100).toFixed(2)}) no coincide con el split ` +
            `cheque ($${(split.amountCents / 100).toFixed(2)}).`,
        });
        return; // no sumar este split parcialmente
      }
      addOwnMethodCents(cartera, "cheque", cents); // una sola vez, nunca además el split padre
    } else if (OWN_METHODS.has(split.method)) {
      addOwnMethodCents(cartera, split.method, cents);
    } else if (DIRECT_COMPANY_METHODS.has(split.method)) {
      addDirectCompanyCents(directoCompania, split.method, cents);
    }
  });

  return { renderedRealCents };
}

// D. Pronto Pago standalone — cash_entry pronto_pago_surcharge rendered=0
// cuyo payment asociado NO es hijo de batch. Categoría separada, nunca
// atribuida a un método real.
export function applyStandaloneSurchargeToCartera(amountCents: number, cartera: MoneyBucketCents): void {
  cartera.recargosProntoPagoCents += amountCents;
  cartera.totalCents += amountCents;
}

// G. Ingresos manuales normales de cash_entries — método real del propio
// registro (nunca "combinado"/"lote"/"pronto_pago", ya que entryType='normal'
// no usa esas etiquetas).
export function applyManualCashEntryToCartera(
  method: string,
  amountCents: number,
  cartera: MoneyBucketCents,
  directoCompania: DirectCompanyBucketCents
): void {
  if (DIRECT_COMPANY_METHODS.has(method)) addDirectCompanyCents(directoCompania, method, amountCents);
  else if (OWN_METHODS.has(method)) addOwnMethodCents(cartera, method, amountCents);
}

// ─── Agrupar instrumentos para expectedCollectedCents (Sección 3) ─────────

// Junta, a partir de las allocations YA existentes de una rendición, los ids
// distintos de pago standalone / batch / cash_entry que hacen falta consultar
// para reconstruir expectedCollectedCents con calculateExpectedCollectedCents
// de remittance-allocations.ts (misma fuente autoritativa que usa POST
// /remittances: payments.amount, payment_batches.totalReceivedCents,
// cash_entries.amount — nunca resumando las mismas allocations). Un batch con
// varios splits/cheques solo debe agruparse UNA vez acá.
//
// Migración 0029 (rendición por cuota): un payment HIJO de un batch rendido
// de forma independiente (batch_child_payment, ver
// resolveBatchChildPaymentInstrument en remittance-allocations.ts) genera una
// allocation con paymentId Y paymentBatchId simultáneos — paymentBatchId ahí
// es puramente denormalizado (trazabilidad de "de qué lote vino"), nunca
// significa "este batch se rindió completo". Solo una allocation con
// paymentBatchId SIN paymentId (batch_split/batch_split_check reales, ver
// resolveBatchInstruments) representa de verdad el instrumento de cobranza
// del batch entero, y debe sumar su dinero real recibido completo
// (receivedAmountCents, con totalReceivedCents solo como fallback si es NULL
// — mismo criterio que POST /remittances; ver GET /cash/summary). Antes de
// este fix, cualquier paymentBatchId no nulo (con o sin paymentId) se trataba
// como batch completo — eso hacía que una rendición con solo algunos hijos de
// un batch (el resto siguen sin rendir, en cartera) comparara la suma real de
// sus allocations contra el batch ENTERO y siempre diera "inconsistent".
export interface AllocationRefForExpected {
  paymentId: number | null;
  paymentBatchId: number | null;
  cashEntryId: number | null;
}
export interface DistinctExpectedSources {
  standalonePaymentIds: number[];
  batchIds: number[];
  cashEntryIds: number[];
}
export function collectDistinctExpectedSources(
  allocations: ReadonlyArray<AllocationRefForExpected>
): DistinctExpectedSources {
  const paymentIds = new Set<number>();
  const batchIds = new Set<number>();
  const cashEntryIds = new Set<number>();
  for (const a of allocations) {
    if (a.paymentBatchId != null && a.paymentId != null) paymentIds.add(a.paymentId); // batch_child_payment: hijo individual, no el batch completo
    else if (a.paymentBatchId != null) batchIds.add(a.paymentBatchId); // batch_split/batch_split_check: instrumento del batch completo real
    else if (a.paymentId != null) paymentIds.add(a.paymentId);
    if (a.cashEntryId != null) cashEntryIds.add(a.cashEntryId);
  }
  return {
    standalonePaymentIds: [...paymentIds],
    batchIds: [...batchIds],
    cashEntryIds: [...cashEntryIds],
  };
}

// ─── Rendido por método (Sección 3) ────────────────────────────────────────

export interface RemittanceInconsistency {
  remittanceId: number;
  date: string;
  allocationSumCents: number;
  expectedCollectedCents: number;
  reason: string;
}

export interface AllocationForRendido {
  method: string;
  amountCents: number;
  // true si esta allocation viene de un cash_entry con
  // entry_type='pronto_pago_surcharge' (recargo, nunca un método real).
  isProntoPagoSurcharge: boolean;
}

export interface RemittanceForRendido {
  remittanceId: number;
  date: string;
  allocations: ReadonlyArray<AllocationForRendido>;
  // Suma autoritativa esperada (solo hace falta cuando allocations.length>0
  // — ver calculateExpectedCollectedCents de remittance-allocations.ts).
  expectedCollectedCents: number;
  // true si remittance_items de esta rendición incluye algún source
  // 'payment'/'cash_entry' (dinero real) — distingue legacy de "nueva
  // rendición solo con deuda/no cobrada" cuando allocations.length===0.
  hasRealMoneyItems: boolean;
  // remittances.payment_breakdown crudo (JSON string) — solo se usa cuando
  // allocations.length===0 && hasRealMoneyItems (caso legacy).
  legacyPaymentBreakdownRaw: string;
}

export type RemittanceContributionState = "zero" | "legacy" | "complete" | "inconsistent";

export interface RemittanceContributionBreakdown {
  ownByMethodCents: Partial<Record<"efectivo" | "transferencia" | "cheque", number>>;
  recargosProntoPagoCents: number;
  directCompaniaByMethodCents: Partial<Record<"transferencia_compania" | "link_pago", number>>;
  // Claves legacy desconocidas de paymentBreakdown, en PESOS (mismo formato
  // que el JSON original) — nunca convertidas a un método real.
  legacyUnknown: Record<string, number>;
}

export interface RemittanceContribution {
  state: RemittanceContributionState;
  // Suma en cartera propia y directo compañía que esta rendición aporta al
  // total (0 para "zero"/"inconsistent") — útil para totales de período sin
  // tener que reprocesar el breakdown.
  contributionOwnCents: number;
  contributionDirectCompaniaCents: number;
  breakdown: RemittanceContributionBreakdown;
  inconsistency?: RemittanceInconsistency;
}

function emptyBreakdown(): RemittanceContributionBreakdown {
  return { ownByMethodCents: {}, recargosProntoPagoCents: 0, directCompaniaByMethodCents: {}, legacyUnknown: {} };
}

function parseLegacyPaymentBreakdown(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw || "{}");
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  } catch {
    // JSON inválido -> se trata como vacío, no revienta el resumen de Caja.
  }
  return {};
}

/**
 * Clasifica una rendición confirmada para Caja usando exclusivamente
 * remittance_allocations cuando existen (caso "complete"/"inconsistent",
 * vía classifyRemittanceAllocationState — no se duplica ese criterio acá), o
 * paymentBreakdown legacy cuando no hay ninguna allocation pero sí hubo
 * dinero real (caso "legacy"). Una rendición nueva sin ninguna allocation y
 * sin ítems de dinero real (solo deuda/no cobrada) es "zero" — válida, no
 * contamina los totales.
 */
export function classifyRemittanceForRendido(r: RemittanceForRendido): RemittanceContribution {
  const allocationCount = r.allocations.length;
  const allocationSumCents = r.allocations.reduce((s, a) => s + a.amountCents, 0);

  if (allocationCount === 0 && !r.hasRealMoneyItems) {
    return { state: "zero", contributionOwnCents: 0, contributionDirectCompaniaCents: 0, breakdown: emptyBreakdown() };
  }

  if (allocationCount === 0 && r.hasRealMoneyItems) {
    const raw = parseLegacyPaymentBreakdown(r.legacyPaymentBreakdownRaw);
    const breakdown = emptyBreakdown();
    let ownCents = 0;
    let directCents = 0;
    for (const [key, rawValue] of Object.entries(raw)) {
      const value = Number(rawValue) || 0;
      if (value === 0) continue;
      const cents = Math.round(value * 100);
      if (key === "pronto_pago") {
        breakdown.recargosProntoPagoCents += cents;
        ownCents += cents;
      } else if (key === "efectivo" || key === "transferencia" || key === "cheque") {
        breakdown.ownByMethodCents[key] = (breakdown.ownByMethodCents[key] ?? 0) + cents;
        ownCents += cents;
      } else if (key === "transferencia_compania" || key === "link_pago") {
        breakdown.directCompaniaByMethodCents[key] = (breakdown.directCompaniaByMethodCents[key] ?? 0) + cents;
        directCents += cents;
      } else {
        breakdown.legacyUnknown[key] = (breakdown.legacyUnknown[key] ?? 0) + value;
        ownCents += cents; // incluido en el total histórico, sin atribuir a un método real
      }
    }
    return { state: "legacy", contributionOwnCents: ownCents, contributionDirectCompaniaCents: directCents, breakdown };
  }

  // allocationCount > 0
  const state = classifyRemittanceAllocationState({
    allocationCount,
    allocationSumCents,
    expectedCollectedCents: r.expectedCollectedCents,
    createdUnderAllocationsModel: true,
  });

  if (state === "inconsistent") {
    return {
      state: "inconsistent",
      contributionOwnCents: 0,
      contributionDirectCompaniaCents: 0,
      breakdown: emptyBreakdown(),
      inconsistency: {
        remittanceId: r.remittanceId,
        date: r.date,
        allocationSumCents,
        expectedCollectedCents: r.expectedCollectedCents,
        reason:
          `La suma de las allocations de la rendición ${r.remittanceId} ($${(allocationSumCents / 100).toFixed(2)}) no coincide ` +
          `con el total esperado de dinero realmente cobrado ($${(r.expectedCollectedCents / 100).toFixed(2)}).`,
      },
    };
  }

  const breakdown = emptyBreakdown();
  let ownCents = 0;
  let directCents = 0;
  for (const a of r.allocations) {
    if (a.isProntoPagoSurcharge) {
      breakdown.recargosProntoPagoCents += a.amountCents;
      ownCents += a.amountCents;
      continue;
    }
    if (a.method === "efectivo" || a.method === "transferencia" || a.method === "cheque") {
      breakdown.ownByMethodCents[a.method] = (breakdown.ownByMethodCents[a.method] ?? 0) + a.amountCents;
      ownCents += a.amountCents;
    } else if (a.method === "transferencia_compania" || a.method === "link_pago") {
      breakdown.directCompaniaByMethodCents[a.method] = (breakdown.directCompaniaByMethodCents[a.method] ?? 0) + a.amountCents;
      directCents += a.amountCents;
    }
  }
  return { state: "complete", contributionOwnCents: ownCents, contributionDirectCompaniaCents: directCents, breakdown };
}

// ─── Acumulador de rendido por método ──────────────────────────────────────

export interface RendidoAccumulator {
  cartera: MoneyBucketCents; // rendido en cuentas propias, por método
  otrosLegacyCents: number; // total histórico de claves legacy desconocidas
  directoCompania: DirectCompanyBucketCents;
  remittancesLegacyCount: number;
  remittancesCompleteCount: number;
  remittancesZeroCollectedCount: number;
  inconsistencias: RemittanceInconsistency[];
  legacyUnknownMethods: Record<string, number>; // en pesos, para auditoría
}

export function emptyRendidoAccumulator(): RendidoAccumulator {
  return {
    cartera: emptyMoneyBucket(),
    otrosLegacyCents: 0,
    directoCompania: emptyDirectCompanyBucket(),
    remittancesLegacyCount: 0,
    remittancesCompleteCount: 0,
    remittancesZeroCollectedCount: 0,
    inconsistencias: [],
    legacyUnknownMethods: {},
  };
}

export function accumulateRemittanceContribution(contribution: RemittanceContribution, acc: RendidoAccumulator): void {
  if (contribution.state === "zero") {
    acc.remittancesZeroCollectedCount++;
    return;
  }
  if (contribution.state === "inconsistent") {
    acc.inconsistencias.push(contribution.inconsistency!);
    return;
  }
  if (contribution.state === "legacy") acc.remittancesLegacyCount++;
  else acc.remittancesCompleteCount++;

  const bd = contribution.breakdown;
  for (const [method, cents] of Object.entries(bd.ownByMethodCents)) {
    if (cents) addOwnMethodCents(acc.cartera, method, cents);
  }
  if (bd.recargosProntoPagoCents) {
    acc.cartera.recargosProntoPagoCents += bd.recargosProntoPagoCents;
    acc.cartera.totalCents += bd.recargosProntoPagoCents;
  }
  for (const [method, cents] of Object.entries(bd.directCompaniaByMethodCents)) {
    if (cents) addDirectCompanyCents(acc.directoCompania, method, cents);
  }
  for (const [key, valuePesos] of Object.entries(bd.legacyUnknown)) {
    acc.legacyUnknownMethods[key] = (acc.legacyUnknownMethods[key] ?? 0) + valuePesos;
    acc.otrosLegacyCents += Math.round(valuePesos * 100);
  }
}

// ─── Rendido por medio de pago (dinero propio) ─────────────────────────────
//
// rendidoPorMetodo (arriba) reparte lo rendido según las allocations: el
// medio con que se COBRÓ cada pago individual, o el medio contable elegido
// para las partidas de un lote. No dice cómo se le pagó a la compañía.
// rendidoPorMedioDePago reparte el MISMO dinero propio (mismo total, sin
// cambiar ningún total de Caja) según el desglose que se declaró al rendir
// ("Cómo se paga a la compañía"), pero solo cuando ese desglose se puede
// verificar:
//   1. la rendición no mezcla dinero directo a compañía (ni en sus
//      allocations ni en el desglose: transferencia_compania/link_pago);
//   2. el desglose solo usa efectivo/transferencia/cheque (una clave
//      pronto_pago o desconocida no dice con qué medio se pagó);
//   3. el desglose suma al centavo el dinero propio rendido;
//   4. lo declarado en cheque coincide con las entregas físicas registradas
//      de cheques de cartera (check_deliveries) — sin entregas, cheque = 0.
// Si algo no se cumple, el dinero propio de esa rendición va entero a "Sin
// medio verificable": NUNCA se le asigna un medio desde las allocations ni se
// reparte por aproximación. El recargo Pronto Pago ya está adentro de esos
// importes; se informa aparte como "de los cuales, recargo", sin sumarlo dos veces.

export type MedioDePago = "efectivo" | "transferencia" | "cheque";

export interface RemittanceForMedioDePago {
  contribution: RemittanceContribution;
  /** remittances.payment_breakdown crudo (JSON, en pesos). */
  paymentBreakdownRaw: string;
  /** Suma de check_deliveries de esta rendición (centavos). */
  deliveredChequeCents: number;
}

export type MedioDePagoUnverifiableReason =
  | "mezcla_directo_compania"
  | "clave_sin_medio"
  | "no_coincide_con_lo_rendido"
  | "cheque_sin_entregas_registradas";

export interface MedioDePagoClassification {
  /** Dinero propio de la rendición (centavos) — el mismo que suma rendidoPorMetodo. */
  ownCents: number;
  recargoCents: number;
  verified: boolean;
  byMedioCents: Record<MedioDePago, number>;
  reason: MedioDePagoUnverifiableReason | null;
}

const MEDIOS_DE_PAGO: ReadonlyArray<MedioDePago> = ["efectivo", "transferencia", "cheque"];

export function classifyRemittanceMedioDePago(r: RemittanceForMedioDePago): MedioDePagoClassification | null {
  const c = r.contribution;
  if (c.state === "zero" || c.state === "inconsistent") return null; // no aportan a lo rendido
  const ownCents = c.contributionOwnCents;
  const recargoCents = c.breakdown.recargosProntoPagoCents;
  if (ownCents === 0) return null; // solo dinero directo a compañía: no hay dinero propio que repartir

  const byMedioCents: Record<MedioDePago, number> = { efectivo: 0, transferencia: 0, cheque: 0 };
  const unverified = (reason: MedioDePagoUnverifiableReason): MedioDePagoClassification =>
    ({ ownCents, recargoCents, verified: false, byMedioCents: { efectivo: 0, transferencia: 0, cheque: 0 }, reason });

  if (c.contributionDirectCompaniaCents !== 0) return unverified("mezcla_directo_compania");

  const raw = parseLegacyPaymentBreakdown(r.paymentBreakdownRaw);
  for (const [key, rawValue] of Object.entries(raw)) {
    const cents = Math.round((Number(rawValue) || 0) * 100);
    if (cents === 0) continue;
    if (key === "transferencia_compania" || key === "link_pago") return unverified("mezcla_directo_compania");
    if (!(MEDIOS_DE_PAGO as readonly string[]).includes(key)) return unverified("clave_sin_medio");
    byMedioCents[key as MedioDePago] += cents;
  }

  const declaredCents = byMedioCents.efectivo + byMedioCents.transferencia + byMedioCents.cheque;
  if (declaredCents !== ownCents) return unverified("no_coincide_con_lo_rendido");
  if (byMedioCents.cheque !== r.deliveredChequeCents) return unverified("cheque_sin_entregas_registradas");

  return { ownCents, recargoCents, verified: true, byMedioCents, reason: null };
}

export interface MedioDePagoAccumulator {
  byMedioCents: Record<MedioDePago, number>;
  sinMedioVerificableCents: number;
  sinMedioVerificableCount: number;
  sinMedioVerificableByReason: Partial<Record<MedioDePagoUnverifiableReason, number>>;
  recargoCents: number;
  totalCents: number;
}

export function emptyMedioDePagoAccumulator(): MedioDePagoAccumulator {
  return {
    byMedioCents: { efectivo: 0, transferencia: 0, cheque: 0 },
    sinMedioVerificableCents: 0, sinMedioVerificableCount: 0, sinMedioVerificableByReason: {},
    recargoCents: 0, totalCents: 0,
  };
}

export function accumulateMedioDePago(cls: MedioDePagoClassification | null, acc: MedioDePagoAccumulator): void {
  if (!cls) return;
  acc.totalCents += cls.ownCents;
  acc.recargoCents += cls.recargoCents;
  if (cls.verified) {
    for (const m of MEDIOS_DE_PAGO) acc.byMedioCents[m] += cls.byMedioCents[m];
    return;
  }
  acc.sinMedioVerificableCents += cls.ownCents;
  acc.sinMedioVerificableCount++;
  acc.sinMedioVerificableByReason[cls.reason!] = (acc.sinMedioVerificableByReason[cls.reason!] ?? 0) + 1;
}

// ─── Fase 2C — Caja total incluyendo cuenta corriente de asegurados ────────
//
// cajaNeta (dinero real físicamente en la oficina, pendiente de rendir) =
//   cartera.totalCents           — instrumentos reales pendientes de rendir
//                                   (ya excluye el sobrante de un batch con
//                                   diferencia, ver applyBatchToCartera)
// + creditoActivoEnCajaCents     — sobrante todavía sin consumir/rendir
//                                   (insured-account.ts, calculateCreditActiveInCaja)
// + creditoRegularizadoCents     — espejo positivo de un ajuste_manual que
//                                   redujo crédito (insured-account.ts,
//                                   calculateCreditRegularizedInCaja) — se
//                                   suma exactamente para CANCELAR la resta
//                                   que ya aplicó creditoActivoEnCajaCents,
//                                   así un ajuste_manual nunca mueve el total
// + cobrosSaldoDeudorCents       — dinero real que entra a saldar una deuda
//                                   de cuenta corriente previa (insured-
//                                   account.ts, calculateCobroSaldoDeudorInCaja)
// + roundingAdjustmentCreditCents — sobrante real de un ajuste por redondeo
//                                   (payment_amount_adjustments, ver
//                                   insured-account.ts,
//                                   calculatePaymentAmountAdjustmentCreditInCaja)
//                                   — un faltante de redondeo nunca resta acá
//                                   (esa porción ya quedó fuera de
//                                   cartera.totalCents vía el Math.min de
//                                   applyBatchToCartera, sin relación con esta
//                                   tabla): sumarlo de nuevo en negativo lo
//                                   duplicaría. Tabla ajena a cuenta corriente
//                                   del asegurado (sin insuredId) — nunca se
//                                   mezcla con los 3 términos de arriba.
//
// Nunca se resta saldosAFavorPendientesCents/saldosDeudoresPendientesCents
// acá — son puramente informativos de cuenta corriente (Regla 2/3 del pedido:
// "no restar saldos a favor de Caja", "no sumar saldos deudores como dinero
// real"), ya reflejados indirectamente a través de los 3 términos de arriba.
export function calculateCajaNetaTotalCents(params: {
  carteraTotalCents: number;
  creditoActivoEnCajaCents: number;
  creditoRegularizadoCents: number;
  cobrosSaldoDeudorCents: number;
  roundingAdjustmentCreditCents?: number;
}): number {
  return (
    params.carteraTotalCents +
    params.creditoActivoEnCajaCents +
    params.creditoRegularizadoCents +
    params.cobrosSaldoDeudorCents +
    (params.roundingAdjustmentCreditCents ?? 0)
  );
}

// ─── Conversión a pesos (frontera pública de la API) ───────────────────────

export function centsToPesos(cents: number): number {
  return cents / 100;
}

// ─── Cobrado del período (Sección "Totales del período") ──────────────────
//
// cobradoPeriodo debe reflejar DINERO REAL recibido en el período, nunca lo
// NOMINAL/aplicado a cuotas. Un pago standalone no tiene este problema (su
// payments.amount siempre coincide con la suma de sus splits reales,
// validado en POST /payments) — el problema es específico de los hijos de un
// payment_batches: cada payment hijo guarda el importe NOMINAL de su cuota
// (trazabilidad hacia la compañía, ver POST /payment-batches y POST
// /policies/:id/cash-period-payment), nunca la porción real de dinero que le
// corresponde del batch. Eso diverge del dinero real recibido en 3 casos: un
// pago de contado por período (descuento comercial, Migración 0034), una
// diferencia recibido/aplicado resuelta como sobrante o faltante (Fase 2B,
// Migración 0030), o un ajuste por redondeo. Agrupar por batch UNA sola vez y
// usar receivedAmountCents (dinero real — Migración 0030; fallback a
// totalReceivedCents solo para el backfill histórico donde ambos son
// siempre iguales) es la única forma de no contar de más ni de menos. Un
// batch anulado nunca llega acá (sus payments hijos ya no están
// status='confirmado', ver POST /payment-batches/:id/cancel) — no hace falta
// ningún chequeo extra de estado.
export interface PeriodBatchForCobrado {
  batchId: number;
  receivedCents: number;
  splitGroup: "own" | "direct_company" | "mixed";
}

/**
 * Suma el dinero real de los batches propios (nunca directo compañía) que
 * aportan al período — mismo criterio de exclusión que ya usaba cobradoPeriodo
 * para pagos standalone (paymentGroupById.get(p.id) !== "direct_company").
 * "mixed" no debería ocurrir nunca en un batch real (resolveBatchSplitGroup
 * lo rechaza al crear cualquier payment_batches) — se excluye igual que
 * "direct_company" por seguridad, nunca se asume "own" por defecto.
 */
export function sumOwnBatchReceivedCentsForPeriod(batches: ReadonlyArray<PeriodBatchForCobrado>): number {
  return batches.reduce((s, b) => s + (b.splitGroup === "own" ? b.receivedCents : 0), 0);
}

/**
 * cash_entries que aportan a lo cobrado: cobradoPeriodo (las del período con
 * método propio) y totalCobrado (las ya rendidas). Excluye:
 *  - las anuladas (hoy: el recargo Pronto Pago de un lote anulado, ver POST
 *    /payment-batches/:id/cancel) — no son dinero recibido;
 *  - el recargo Pronto Pago de un payment HIJO de lote: ya está dentro del
 *    dinero real del lote (receivedCents = base + recargo, ver
 *    sumOwnBatchReceivedCentsForPeriod); sumarlo acá lo contaba dos veces.
 * El recargo de un pago individual (no hijo de lote) SÍ cuenta: payments.amount
 * de un standalone no lo incluye. batchIdByPaymentId: batchId del payment al que
 * apunta cada recargo (null = standalone); un recargo cuyo payment no figura se
 * conserva (no se excluye a ciegas).
 */
export function filterCashEntriesForCobrado<E extends { entryType: string; status?: string | null; paymentId: number | null }>(
  entries: ReadonlyArray<E>,
  batchIdByPaymentId: ReadonlyMap<number, number | null>
): E[] {
  return entries.filter((e) => {
    if (e.status === "anulado") return false;
    if (e.entryType === "pronto_pago_surcharge" && e.paymentId != null && batchIdByPaymentId.get(e.paymentId) != null) return false;
    return true;
  });
}

/** Gastos que cuentan en un período: nunca los anulados (mismo criterio que totalGastos y gastosMes). */
export function isExpenseCountedInPeriod(e: { status?: string | null }): boolean {
  return e.status !== "anulado";
}

// ─── Detalle de adeudados (Caja) ────────────────────────────────────────────
//
// Fuente única: las MISMAS filas que ya calculan totalAdeudadoRendiciones/
// totalAdeudadoLegacy en el handler de /cash/summary (remittance_items con
// debtorStatus='adeudado' AND paidAt IS NULL; cash_debts con status=
// 'pendiente') — acá solo se normalizan a filas de detalle, sin volver a
// consultar la DB ni recalcular el total. Cero deduplicación automática
// entre ambas fuentes: no existe ninguna FK que relacione cash_debts con
// remittance_items/policies, así que no hay manera confiable de detectar un
// duplicado real (ver comentario en index.ts junto a debtsLegacy).

export type AdeudadoOrigin = "installment" | "manual_debt" | "cash_debt_legacy";

export interface AdeudadoDetalleItem {
  id: number;
  origen: AdeudadoOrigin;
  deudor: string;
  polizaODescripcion: string | null;
  compania: string | null;
  importe: number;
  fecha: string;
  estado: "pendiente";
}

export interface RemittanceDebtRowForDetalle {
  id: number;
  // remittance_items.source ya viene filtrado a solo debtorStatus='adeudado'
  // — acá solo distingue 'manual_debt' de cualquier otro valor real
  // (hoy siempre 'installment', el único otro source que puede quedar
  // adeudado — 'payment'/'cash_entry' nunca tienen debtorStatus='adeudado').
  source: string;
  policyNumber: string | null;
  debtorName: string | null;
  companyName: string | null;
  amount: number;
  remittanceDate: string;
}

export interface CashDebtLegacyRowForDetalle {
  id: number;
  clientName: string;
  policyNumber: string | null;
  companyName: string | null;
  amount: number;
  // Único dato de fecha disponible en cash_debts para este propósito — no
  // hay una "fecha de rendición" porque nunca pasó por una rendición.
  createdAt: Date | number | string | null;
}

function formatDebtLegacyDate(createdAt: Date | number | string | null): string {
  if (createdAt instanceof Date) return toArgentinaCalendarDay(createdAt);
  // Drizzle guarda created_at como epoch en SEGUNDOS (mode: "timestamp") —
  // acá llega en segundos cuando el driver no lo convirtió a Date.
  if (typeof createdAt === "number") return toArgentinaCalendarDay(createdAt * 1000);
  if (typeof createdAt === "string" && createdAt.length > 0) {
    // Ya es un día calendario (YYYY-MM-DD), sin componente de hora — no hay
    // instante UTC que convertir, se devuelve tal cual.
    if (/^\d{4}-\d{2}-\d{2}$/.test(createdAt)) return createdAt;
    // Timestamp completo en string (ISO u otro parseable): es un instante
    // real, hay que convertirlo a día calendario Argentina, no cortar el
    // string crudo (eso asumía UTC == Argentina, la misma causa raíz que
    // #115).
    const parsed = new Date(createdAt);
    if (!isNaN(parsed.getTime())) return toArgentinaCalendarDay(parsed);
    return createdAt.slice(0, 10);
  }
  return "";
}

export function buildAdeudadosDetalle(
  remittanceDebtRows: ReadonlyArray<RemittanceDebtRowForDetalle>,
  cashDebtRows: ReadonlyArray<CashDebtLegacyRowForDetalle>
): AdeudadoDetalleItem[] {
  const fromRemittances: AdeudadoDetalleItem[] = remittanceDebtRows.map((r) => ({
    id: r.id,
    origen: r.source === "manual_debt" ? "manual_debt" : "installment",
    deudor: r.debtorName ?? "—",
    polizaODescripcion: r.policyNumber,
    compania: r.companyName,
    importe: r.amount,
    fecha: r.remittanceDate,
    estado: "pendiente",
  }));
  const fromLegacy: AdeudadoDetalleItem[] = cashDebtRows.map((d) => ({
    id: d.id,
    origen: "cash_debt_legacy",
    deudor: d.clientName,
    polizaODescripcion: d.policyNumber,
    compania: d.companyName,
    importe: d.amount,
    fecha: formatDebtLegacyDate(d.createdAt),
    estado: "pendiente",
  }));
  return [...fromRemittances, ...fromLegacy];
}

// Lanzada cuando SUM(adeudadosDetalle.importe) no coincide con totalAdeudado
// (comparación en centavos, para no arrastrar errores de punto flotante).
// Nunca se "ajusta" el número para que cierre — ver regla explícita del
// pedido que introdujo esto: si no coincide, es una señal real de que
// alguna fila se está contando en el total pero no en el detalle (o
// viceversa), y debe investigarse, no ocultarse.
export class AdeudadosSumMismatchError extends Error {
  constructor(
    public readonly detalleSumCents: number,
    public readonly totalAdeudadoCents: number
  ) {
    super(
      `adeudadosDetalle no coincide con totalAdeudado: detalle=${detalleSumCents} centavos, ` +
      `totalAdeudado=${totalAdeudadoCents} centavos, diferencia=${detalleSumCents - totalAdeudadoCents} centavos.`
    );
  }
}

export function assertAdeudadosDetalleMatchesTotal(
  detalle: ReadonlyArray<AdeudadoDetalleItem>,
  totalAdeudadoPesos: number
): void {
  const detalleSumCents = detalle.reduce((s, item) => s + Math.round(item.importe * 100), 0);
  const totalAdeudadoCents = Math.round(totalAdeudadoPesos * 100);
  if (detalleSumCents !== totalAdeudadoCents) {
    throw new AdeudadosSumMismatchError(detalleSumCents, totalAdeudadoCents);
  }
}

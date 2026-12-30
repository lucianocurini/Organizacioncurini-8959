import { Hono } from "hono";
import { eq, like, or, desc, asc, and, inArray, lte, gte, isNull, isNotNull, ne, lt, sql } from "drizzle-orm";
import { database as db } from "./database/index";
import {
  users,
  companies,
  insureds,
  policies,
  sessions,
  payments,
  paymentSplits,
  paymentBatches,
  paymentBatchSplits,
  receivedChecks,
  deliveries,
  rebillings,
  claims,
  policyInstallments,
  policyInsuredPersons,
  policyFleetVehicles,
  taskTemplates,
  tasks,
  importLogs,
  cashEntries,
  cashDebts,
  cashExpenses,
  remittances,
  remittanceItems,
  remittanceAllocations,
  commissionEntries,
  ivaEntries,
  ownMoneyMovements,
  insuredAccountMovements,
  paymentAmountAdjustments,
  cashPeriodPayments,
  checkDeliveries,
} from "./database/schema";
import { buildFullBackup, validateFullBackup, EXPECTED_BUSINESS_TABLES } from "./backup/full-backup";
import { nanoid } from "nanoid";
import {
  gmailSearch,
  gmailDownloadAttachment,
  findTxtAttachment,
  gmailConfigured,
} from "../lib/gmail-client";
import { parseElNorteTxtV2 } from "../lib/parsers/el-norte-v2";
import { isValidCalendarDate, buildInstallmentPlan, InstallmentPlanError, addCalendarDays } from "../lib/installments/plan";
import { classifyInstallmentsForRebuild, runInstallmentRebuildTransaction, RebuildConflictError, PolicyNotFoundError } from "../lib/installments/rebuild";
import { parseRebillingPayload, RebillingPayloadError, buildRebillingInstallmentPlan, hasRebillingGroupActivity } from "../lib/installments/rebilling-plan";
import { classifyRebillingGroupForRebuild, runRebillingRebuildTransaction, RebillingRebuildConflictError, RebillingNotFoundError } from "../lib/installments/rebilling-rebuild";
import { validateAndNormalizeSplits, SplitValidationError, classifySplitGroup, isDirectCompanyPaymentMethod, type SplitGroup } from "../lib/payments/splits";
import { buildCashPeriodPendingItem, excludeCashPeriodChildren, type CashPeriodPendingSource } from "../lib/payments/remittance-pending-cash-period";
import { recalculateInstallmentPaymentStatus } from "../lib/payments/installment-status";
import { toArgentinaCalendarDay, resolveArgentinaMonthKey, shiftArgentinaMonth } from "../lib/dates/argentina-date";
import { parseExpensesMonthQuery, expensesMonthRange } from "../lib/expenses-month";
import {
  validateCancellationEffectiveDate, validatePolicyCancellationState, classifyInstallmentsForCancellation,
  appendCancellationNote, isInstallmentNonCollectible, PolicyCancellationValidationError, PolicyAlreadyCancelledError,
  type InstallmentForCancellation,
} from "../lib/policies/cancellation";
import {
  resolveNextRebilling, nextRebillingReviewLabel, type NextRebillingRebillingInput,
} from "../lib/policies/next-rebilling";
import { captureNextRebillingBaseline, syncPolicyNextRebillingDate, NextRebillingSyncConflictError } from "../lib/policies/next-rebilling-sync";
import { effectivePolicyStatus, isEffectivelyVigente, RECALCULABLE_POLICY_STATUSES } from "../lib/policies/effective-status";
import { evaluateAccessoryLink, accessoryLinkReasonLabel, type AccessoryLinkPolicy, type AccessoryLinkReason } from "../lib/policies/accessory-link";
import { classifyAccessoryLinks, groupAccessoriesUnderPrincipals, type GroupedRow } from "../lib/policies/accessory-grouping";
import { applyPolicyListFilters } from "../lib/policies/policy-list";
import { isInstallmentDuplicate, isRebillingDuplicate, excludeDuplicateInstallments, excludeDuplicateRebillings } from "../lib/installments/duplicate-status";
import {
  normalizeBatchItems, normalizeBatchSplits, validateInstallmentsEligibility,
  calculateBaseAmountCents, resolveBatchSplitGroup, calculateApplicableRivadaviaSurcharges,
  calculateBatchTotals, resolveBatchInsuredId, PaymentBatchValidationError,
  SURCHARGE_AMOUNT_CENTS, SURCHARGE_AMOUNT, type BatchItemContext, type NormalizedPaymentBatchSplit,
  type NormalizedPaymentBatchItem,
  checkBatchCancellable, findDisallowedBatchPatchFields, canPatchBatch,
  type BatchCancelChildPayment, type BatchCancelCheck,
} from "../lib/payments/batches";
import {
  normalizeReceivedCheck, validateChecksMatchSplit, findPossibleCheckDuplicates,
  validateCheckStatusTransition, ReceivedCheckValidationError, type NormalizedReceivedCheck,
  isCheckActiveForDuplicateCheck, type ExistingCheckForDuplicateCheck,
} from "../lib/payments/received-checks";
import { classifyCheckCustody, sumCustodyGroup, type CheckCustodyGroup } from "../lib/payments/check-custody";
import {
  normalizeDeliveredCheckIds, isCheckSelectableForRemittance, validateRemittanceMeansWithChecks,
  validateChecksWithinDestination, normalizeCompanyName, toCents, RemittanceCheckSelectionError,
} from "../lib/payments/remittance-checks";
import {
  resolveAuthorizedRoundingExcessCents, resolveRemittanceDeliveredTotalCents, authorizedExcessForCompany,
  isRemittanceBreakdownMismatch, authorizedExcessMismatchMessage,
} from "../lib/payments/remittance-rounding";
// Rendición con pagos de contado: los medios declarados no coinciden con el
// total (contractual; o, con excedente autorizado, contractual + excedente
// exacto). Siempre 400, igual que el chequeo previo a la transacción del resto
// de las rendiciones.
class RemittanceTotalMismatchError extends Error {}

/** Error de una acción sobre la cartera de cheques, con su status HTTP. */
class CheckPortfolioActionError extends Error {
  constructor(public status: number, message: string, public code: string) { super(message); }
}
/** Marcado masivo fuera de cartera rechazado: algún cheque ya no estaba pendiente (rollback completo). */
class CheckPortfolioMarkError extends Error {
  constructor(public changedIds: number[]) { super("CHECKS_NO_LONGER_PENDING"); }
}

// Cola en proceso para las escrituras que mueven cheques de cartera (crear o
// anular una rendición, confirmar una devolución). Dos rendiciones
// simultáneas con el mismo cheque se ejecutan una detrás de otra: la segunda
// relee el cheque dentro de su transacción, lo encuentra usado y se rechaza
// con 409 sin escribir nada. La garantía de fondo sigue en la base (UPDATE
// condicional + índice único ux_check_deliveries_active_check), por si algún
// día corre más de una instancia; la cola evita además que dos transacciones
// de escritura choquen en SQLite local (SQLITE_BUSY al abrir la segunda).
let checkWriteQueue: Promise<unknown> = Promise.resolve();
function withCheckWriteLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = checkWriteQueue.then(fn, fn);
  checkWriteQueue = run.catch(() => undefined);
  return run;
}
import {
  resolveStandalonePaymentInstruments, resolveCashEntryInstrument, resolveBatchChildPaymentInstrument,
  resolveBatchInstruments, buildRemittanceAllocations, validateAllocationOwnership, validateAllocationTotals,
  calculateExpectedCollectedCents, classifyRemittanceAllocationState,
  RemittanceAllocationValidationError, type ResolvedInstrument, type CollectedAmountSource,
} from "../lib/payments/remittance-allocations";
import {
  applyStandalonePaymentToCartera, applyBatchToCartera, applyStandaloneSurchargeToCartera,
  applyManualCashEntryToCartera, collectDistinctExpectedSources, classifyRemittanceForRendido,
  accumulateRemittanceContribution, emptyMoneyBucket, emptyDirectCompanyBucket, emptyRendidoAccumulator,
  classifyRemittanceMedioDePago, accumulateMedioDePago, emptyMedioDePagoAccumulator,
  centsToPesos, buildAdeudadosDetalle, assertAdeudadosDetalleMatchesTotal, AdeudadosSumMismatchError,
  isContableMethod, calculateCajaNetaTotalCents, type CarteraInconsistency, type BatchForCartera,
  sumOwnBatchReceivedCentsForPeriod, type PeriodBatchForCobrado,
  filterCashEntriesForCobrado, isExpenseCountedInPeriod,
} from "../lib/payments/caja-summary";
import {
  calculateBatchReceivedAppliedDifference, validateInsuredAccountMovement, InsuredAccountValidationError,
  summarizeInsuredAccountBalances,
  MAX_ROUNDING_ADJUSTMENT_CENTS, ROUNDING_ADJUSTMENT_REASON, validateRoundingAdjustment,
} from "../lib/payments/insured-account";
import {
  isValidChannel, validateDeliveryLink, DeliveryValidationError,
  hasActiveDuplicateDelivery, DeliveryDuplicateError,
  validateSendTransition, validateDeliverTransition, DeliveryStatusTransitionError,
  DELIVERY_CHANNELS, DELIVERY_CHANNEL_PENDING,
} from "../lib/deliveries/validation";
import {
  validateCashPaymentAmountInput, validateCashPaymentAmountAgainstNominal,
  assertAllInstallmentsEligibleForCashPeriod, checkCashPeriodEligibility, buildCashPeriodPaymentSnapshot,
  getCommissionBaseAmountCents, calculateCashPeriodDeadline, getCashPeriodDeadlineStatus,
  CashPeriodPaymentValidationError, type CashPeriodInstallmentForEligibility,
  apportionCashPeriodChildrenCents, isMixedCashPeriodBatch,
} from "../lib/payments/cash-period-payments";
import { loadAccountMovementCajaTotals } from "./account-holder-funding-caja-loader";
import { resolveAccountMovementCancelPlan } from "./account-holder-batch-cancel-plan";
import {
  insertPaymentBatchRow, checkInstallmentPaymentRace, insertBatchSplitsAndChecks, insertBatchChildren,
  PaymentBatchRaceConditionError, type BatchChildContextForInsert,
} from "./payment-batch-shared-inserts";
import {
  evaluateInstallmentsCollectability, assertInstallmentsCollectable, InstallmentNotCollectableError,
  installmentNotCollectableResponse, loadCollectabilityDiagnostics,
  cashPeriodNotCollectableResponse, hasHistoricalInstallment, CASH_PERIOD_HISTORICAL_INSTALLMENT_MESSAGE,
  assertPoliciesCollectableForPayment, PolicyNotCollectableError, policyNotCollectableResponse,
  loadPolicySelectorPositions,
} from "./installment-collectability-loader";
import {
  parseFundingRequest, AccountHolderFundingRequestError, type FundingRequestParseResult,
} from "../lib/payments/account-holder-funding-request";
import {
  FundingRequestFingerprintInputError, PAYMENT_BATCHES_ENDPOINT, ACCOUNT_FUNDED_PAYMENT_ENDPOINT, type FundingRequestEndpoint,
} from "../lib/payments/account-holder-funding-fingerprint";
import {
  runAccountHolderFundingBatch, findAccountHolderFundingIdempotencyRow, resolveExistingIdempotentFundingRow,
  loadActiveAccountHolderBalanceCents,
} from "./account-holder-funding-batch";
import {
  parseIndividualAccountFundedRequest, buildIndividualAccountFundedBatchBody, findAccountFundingFields,
  IndividualAccountFundingRequestError, type IndividualAccountFundedRequest,
} from "../lib/payments/individual-account-funding-request";
import { loadIndividualAccountFundingSummaries } from "./individual-account-funding-summary";
import { formatAccountHolderFundingBatchSuccess, mapAccountHolderFundingBatchError } from "./payment-batch-titular-response";
import { buildTitularFundingInput, buildTitularFundingDependencies } from "./payment-batch-titular-dependencies";
import { loadAccountHolderBalanceSummary } from "./account-holder-balance";
import { loadBatchFundingDetail } from "./payment-batch-funding-detail";
import {
  markInstallmentsHistoricalPaid, revertInstallmentsHistoricalPaid, listHistoricalPaidEvents,
  HistoricalPaidNotFoundError, HistoricalPaidNotEligibleError, HistoricalPaidConflictError,
} from "./installment-historical-paid";
import {
  normalizeHistoricalPaidIds, normalizeHistoricalPaidReason, HistoricalPaidInputError, isHistoricalPaidTriggerError, isSqliteBusyError,
} from "../lib/installments/historical-paid";

const app = new Hono().basePath("/api");

// Migración 0040: los triggers de la base rechazan cobrar o rendir una cuota
// marcada "Pagada (histórico)" (carrera con el marcado). Ese rechazo se
// devuelve como 409 con un mensaje claro; cualquier otro error sigue igual que
// el manejador por defecto de Hono (HTTPException → su respuesta; si no, 500).
app.onError((err: any, c: any) => {
  if (isHistoricalPaidTriggerError(err)) {
    return c.json({
      error: "La cuota está marcada como pagada (histórico): no admite cobros ni rendiciones. No se aplicó ningún cambio.",
      code: "INSTALLMENT_HISTORICAL_PAID",
    }, 409);
  }
  if (err && typeof err.getResponse === "function") return err.getResponse();
  console.error(err);
  return c.text("Internal Server Error", 500);
});

// ─── Auth Middleware ───────────────────────────────────────────────────────────
async function getUser(c: any) {
  const sessionId = c.req.header("x-session-id");
  if (!sessionId) return null;
  const session = await db
    .select()
    .from(sessions)
    .where(eq(sessions.id, sessionId))
    .get();
  if (!session || new Date(session.expiresAt) < new Date()) return null;
  const user = await db
    .select()
    .from(users)
    .where(eq(users.id, session.userId))
    .get();
  return user || null;
}

function requireAuth(handler: Function) {
  return async (c: any) => {
    const user = await getUser(c);
    if (!user) return c.json({ error: "No autorizado" }, 401);
    if (user.active === 0) return c.json({ error: "Usuario suspendido. Contactá al administrador." }, 403);
    c.set("user", user);
    return handler(c);
  };
}

// ─── Normalize policy type ─────────────────────────────────────────────────────
function serverNormalizeType(val: string): string {
  const v = (val || "").toLowerCase().trim();
  if (v === "automotor" || v === "auto") return "automotor";
  if (v === "motovehiculo" || v === "motovehículo" || v === "moto") return "motovehiculo";
  if (v.includes("motoveh")) return "motovehiculo";
  if (v.includes("auto") || v.includes("vehiculo") || v.includes("vehículo")) return "automotor";
  if (v.includes("moto")) return "motovehiculo";
  if (v.includes("hogar") || v.includes("propiedad") || v.includes("inmueble")) return "hogar";
  if (v.includes("accidente") || v.includes("personal")) return "accidentes";
  if (v.includes("art") || v.includes("riesgo trabajo")) return "art";
  if (v.includes("eco") || v.includes("bicicleta") || v.includes("monopatin")) return "ecomovilidad";
  if (v.includes("resp") && v.includes("civil")) return "responsabilidad_civil";
  if (v.includes("casco")) return "cascos";
  if (v.includes("incendio") && !v.includes("integral")) return "incendio";
  if (v.includes("integral") || v.includes("comercial") || v.includes("empresa")) return "comercial";
  return v || "automotor";
}

// ─── AUTH ──────────────────────────────────────────────────────────────────────
app.post("/auth/login", async (c) => {
  const body = await c.req.json();
  const { email, password } = body;
  const user = await db.select().from(users).where(eq(users.email, email)).get();
  if (!user) return c.json({ error: "Credenciales inválidas" }, 401);
  if (user.active === 0) return c.json({ error: "Usuario suspendido. Contactá al administrador." }, 403);
  const hashBuffer = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(password));
  const hash = Array.from(new Uint8Array(hashBuffer))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  if (user.password !== hash) return c.json({ error: "Credenciales inválidas" }, 401);
  const sessionId = nanoid(32);
  const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
  await db.insert(sessions).values({ id: sessionId, userId: user.id, expiresAt });
  return c.json({ sessionId, user: { id: user.id, name: user.name, email: user.email, role: user.role } }, 200);
});

app.post("/auth/logout", async (c) => {
  const sessionId = c.req.header("x-session-id");
  if (sessionId) {
    await db.delete(sessions).where(eq(sessions.id, sessionId));
  }
  return c.json({ ok: true }, 200);
});

app.get("/auth/me", async (c) => {
  const user = await getUser(c);
  if (!user) return c.json({ error: "No autorizado" }, 401);
  if (user.active === 0) return c.json({ error: "Usuario suspendido. Contactá al administrador." }, 403);
  return c.json({ user: { id: user.id, name: user.name, email: user.email, role: user.role } }, 200);
});

// ─── COMPANIES ────────────────────────────────────────────────────────────────
app.get("/companies", requireAuth(async (c: any) => {
  const list = await db.select().from(companies).orderBy(companies.name).all();
  return c.json(list, 200);
}));

app.post("/companies", requireAuth(async (c: any) => {
  const body = await c.req.json();
  const [company] = await db.insert(companies).values(body).returning();
  return c.json(company, 201);
}));

app.put("/companies/:id", requireAuth(async (c: any) => {
  const body = await c.req.json();
  const [company] = await db.update(companies).set(body).where(eq(companies.id, Number(c.req.param("id")))).returning();
  return c.json(company, 200);
}));

app.delete("/companies/:id", requireAuth(async (c: any) => {
  await db.delete(companies).where(eq(companies.id, Number(c.req.param("id"))));
  return c.json({ ok: true }, 200);
}));

// ─── INSUREDS ─────────────────────────────────────────────────────────────────
app.get("/insureds", requireAuth(async (c: any) => {
  const q = c.req.query("q");
  if (q) {
    const results = await db
      .select()
      .from(insureds)
      .where(or(like(insureds.name, `%${q}%`), like(insureds.dni, `%${q}%`)))
      .orderBy(insureds.name)
      .all();
    return c.json(results, 200);
  }
  const list = await db.select().from(insureds).orderBy(insureds.name).all();
  return c.json(list, 200);
}));

// Etapa 1B-4 — saldo activo de un titular de cuenta, para la UI de "Cobrar en
// lote" (selector de titular + tope de crédito aplicable). Sin escrituras —
// ver account-holder-balance.ts (loadAccountHolderBalanceSummary), mismo
// chequeo de existencia real que ya usa POST /payment-batches en modo
// titular.
app.get("/insureds/:id/account-holder-balance", requireAuth(async (c: any) => {
  const insuredId = Number(c.req.param("id"));
  if (!Number.isSafeInteger(insuredId) || insuredId <= 0) {
    return c.json({ error: "El id del asegurado debe ser un entero positivo." }, 400);
  }
  const summary = await loadAccountHolderBalanceSummary(db, insuredId);
  if (!summary) {
    return c.json({ error: `El asegurado ${insuredId} no existe.` }, 404);
  }
  return c.json(summary, 200);
}));

app.post("/insureds", requireAuth(async (c: any) => {
  const body = await c.req.json();
  const [insured] = await db.insert(insureds).values(body).returning();
  return c.json(insured, 201);
}));

app.put("/insureds/:id", requireAuth(async (c: any) => {
  const body = await c.req.json();
  const [insured] = await db
    .update(insureds)
    .set(body)
    .where(eq(insureds.id, Number(c.req.param("id"))))
    .returning();
  return c.json(insured, 200);
}));

// ─── POLICIES ─────────────────────────────────────────────────────────────────
app.get("/policies", requireAuth(async (c: any) => {
  const { q, type, status, companyId, includeAccessories } = c.req.query();
  // includeAccessories=1: también pólizas accesorias (parentPolicyId no nulo).
  // Lo usa "Imputar pago" para ofrecer las mismas pólizas que "Cobrar en
  // lote" (paridad de la regla de cobrabilidad) — el listado de Pólizas no
  // lo manda y sigue mostrando solo principales, sin cambios.
  const results = await db
    .select({ policy: policies, company: companies, insured: insureds })
    .from(policies)
    .leftJoin(companies, eq(policies.companyId, companies.id))
    .leftJoin(insureds, eq(policies.insuredId, insureds.id))
    .where(includeAccessories === "1" ? undefined : isNull(policies.parentPolicyId))
    .orderBy(desc(policies.createdAt))
    .all();
  // Estado efectivo (por fecha final, día de Argentina) resuelto ANTES del
  // filtro: el filtro de estado, el conteo y la paginación del listado usan
  // el mismo conjunto. policy.status sigue siendo el dato guardado.
  return c.json(applyPolicyListFilters(results, { q, type, status, companyId }, toArgentinaCalendarDay()), 200);
}));

// ─── Selector de pólizas de Cobranzas ─────────────────────────────────────────
//
// Pólizas que se pueden elegir para imputar un cobro en `paymentDate`: SOLO
// las que están en posición cobrable en su cadena de renovación (vigente,
// anterior directa, próxima inmediata o, en un hueco, última terminada) — la
// misma función (evaluatePolicyCollectabilityPosition) que decide la
// cobrabilidad de cada cuota y que valida los cobros de póliza sin cuota.
// Incluye accesorias (cada una con su propia cadena) y marca si tienen cuotas
// cobrables (hasCollectableInstallments, misma evaluación que
// GET /installments/pending-for-payment). Las pólizas fuera de posición
// nunca se devuelven, salvo `includePolicyId` (edición de un pago existente),
// que vuelve con collectable=false y su motivo.
// Registrado ANTES de "/policies/:id" (Hono matchea en orden de registro).
app.get("/policies/collectable-for-payment", requireAuth(async (c: any) => {
  const paymentDate = c.req.query("paymentDate") || toArgentinaCalendarDay();
  if (!isValidCalendarDate(paymentDate)) {
    return c.json({ error: "paymentDate inválida (YYYY-MM-DD)." }, 400);
  }
  const rawInclude = c.req.query("includePolicyId");
  const includePolicyId = rawInclude != null && rawInclude !== "" ? Number(rawInclude) : null;
  if (includePolicyId != null && (!Number.isInteger(includePolicyId) || includePolicyId <= 0)) {
    return c.json({ error: "includePolicyId inválido." }, 400);
  }

  const { positions, policyIdsWithCollectableInstallments } = await loadPolicySelectorPositions(db, paymentDate);
  const rows = await db
    .select({ policy: policies, company: companies, insured: insureds })
    .from(policies)
    .leftJoin(companies, eq(policies.companyId, companies.id))
    .leftJoin(insureds, eq(policies.insuredId, insureds.id))
    .orderBy(desc(policies.createdAt))
    .all();
  const byId = new Map(rows.map((r: any) => [r.policy.id as number, r]));
  const linkInput = (p: any): AccessoryLinkPolicy => ({
    id: p.id, parentPolicyId: p.parentPolicyId ?? null, companyId: p.companyId ?? null,
    insuredId: p.insuredId ?? null, status: p.status ?? null, endDate: p.endDate ?? null,
  });

  const result = [];
  for (const r of rows as any[]) {
    const p = r.policy;
    const position = positions.get(p.id);
    const collectable = position?.collectable === true;
    if (!collectable && p.id !== includePolicyId) continue;
    let accessory: { parentPolicyId: number; parentPolicyNumber: string | null; linkValid: boolean } | null = null;
    if (p.parentPolicyId != null) {
      const parent = byId.get(p.parentPolicyId)?.policy ?? null;
      // La vigencia de la principal NO decide acá (la decide la posición de
      // cada una); el vínculo vale si es estructuralmente correcto.
      const link = evaluateAccessoryLink(linkInput(p), parent ? linkInput(parent) : null, paymentDate);
      accessory = {
        parentPolicyId: p.parentPolicyId,
        parentPolicyNumber: parent?.policyNumber ?? null,
        linkValid: link.valid || link.reason === "principal_no_vigente",
      };
    }
    result.push({
      policy: {
        id: p.id, policyNumber: p.policyNumber, status: p.status, type: p.type,
        insuredId: p.insuredId, companyId: p.companyId, parentPolicyId: p.parentPolicyId ?? null,
        // renewedFromId: para mostrar, junto a la póliza elegida en "Imputar
        // pago", las cuotas de su próxima inmediata (misma cadena).
        renewedFromId: p.renewedFromId ?? null,
        startDate: p.startDate, endDate: p.endDate,
      },
      insured: r.insured ? { id: r.insured.id, name: r.insured.name } : null,
      company: r.company ? { id: r.company.id, name: r.company.name } : null,
      collectable,
      via: position?.collectable ? position.via : null,
      reason: position && !position.collectable ? position.reason : (position ? null : "POLIZA_INEXISTENTE"),
      hasCollectableInstallments: policyIdsWithCollectableInstallments.has(p.id),
      accessory,
    });
  }
  return c.json(result, 200);
}));

// ─── Búsqueda de períodos con contado disponible (rediseño Pago de contado) ────
//
// Único punto de entrada para que Cobranzas ofrezca la alternativa "Pagar de
// contado el período completo" — ya NO existe ningún cobro de contado
// generable desde Pólizas (ver poliza-detail.tsx: solo lectura). Devuelve,
// por cada período (policyId + rebillingId, mismo criterio que en todo este
// archivo) con un importe contado cargado, si sigue siendo elegible
// (checkCashPeriodEligibility — misma regla exacta, todo o nada, que valida
// el POST real) y su vencimiento informativo Vigente/Vencido. Un período
// vencido SIGUE apareciendo con eligible=true si no tiene actividad — el
// vencimiento nunca es un gate, solo display (ver
// calculateCashPeriodDeadline/getCashPeriodDeadlineStatus). Un período no
// eligible se devuelve igual (con eligible=false + ineligibleReasons) para
// que el frontend pueda mostrar por qué desapareció la alternativa, en vez
// de simplemente omitirlo silenciosamente.
// Registrado ANTES de "/policies/:id" a propósito: Hono matchea rutas en
// orden de registro, y "/policies/:id" capturaría "cash-period-search" como
// id (NaN) si esta ruta quedara después.
app.get("/policies/cash-period-search", requireAuth(async (c: any) => {
  const { insuredId, search, companyId, policyId } = c.req.query();
  const today = toArgentinaCalendarDay();
  // Fecha de referencia de la regla de cobrabilidad (ver
  // installment-collectability.ts): la fecha de pago si el caller la manda,
  // si no hoy. Ya no se filtra por policies.status="activa" (foto nunca
  // recalculada) — la vigencia real la decide la regla, período por período.
  const collectabilityDate = c.req.query("paymentDate") || today;
  if (!isValidCalendarDate(collectabilityDate)) {
    return c.json({ error: "paymentDate inválida (YYYY-MM-DD)." }, 400);
  }

  const baseConditions: any[] = [];
  if (insuredId) baseConditions.push(eq(policies.insuredId, Number(insuredId)));
  if (companyId) baseConditions.push(eq(policies.companyId, Number(companyId)));
  if (policyId) baseConditions.push(eq(policies.id, Number(policyId)));

  // Candidatos de emisión/renovación (rebillingId = null): policies con
  // cashPaymentAmountCents cargado.
  const policyCandidates = await db.select({
    policyId: policies.id, policyNumber: policies.policyNumber,
    insuredId: policies.insuredId, insuredName: insureds.name,
    companyId: companies.id, companyName: companies.name,
    cashPaymentAmountCents: policies.cashPaymentAmountCents,
    periodStartDate: policies.startDate,
  }).from(policies)
    .innerJoin(insureds, eq(policies.insuredId, insureds.id))
    .innerJoin(companies, eq(policies.companyId, companies.id))
    .where(and(...baseConditions, isNotNull(policies.cashPaymentAmountCents)))
    .all();

  // Candidatos de refacturación: rebillings con cashPaymentAmountCents
  // cargado, de pólizas que cumplen los mismos filtros.
  const rebillingCandidates = await db.select({
    policyId: policies.id, policyNumber: policies.policyNumber,
    insuredId: policies.insuredId, insuredName: insureds.name,
    companyId: companies.id, companyName: companies.name,
    cashPaymentAmountCents: rebillings.cashPaymentAmountCents,
    periodStartDate: rebillings.billingStart,
    rebillingId: rebillings.id,
  }).from(rebillings)
    .innerJoin(policies, eq(rebillings.policyId, policies.id))
    .innerJoin(insureds, eq(policies.insuredId, insureds.id))
    .innerJoin(companies, eq(policies.companyId, companies.id))
    .where(and(...baseConditions, isNotNull(rebillings.cashPaymentAmountCents)))
    .all();

  type Candidate = {
    policyId: number; policyNumber: string; insuredId: number; insuredName: string;
    companyId: number; companyName: string; cashPaymentAmountCents: number | null;
    periodStartDate: string; rebillingId: number | null;
  };
  let candidates: Candidate[] = [
    ...policyCandidates.map((r) => ({ ...r, rebillingId: null as number | null })),
    ...rebillingCandidates,
  ];

  if (search) {
    const needle = String(search).toLowerCase();
    candidates = candidates.filter((r) =>
      (r.insuredName ?? "").toLowerCase().includes(needle) ||
      (r.policyNumber ?? "").toLowerCase().includes(needle)
    );
  }

  // Elegibilidad + nominal reales por período — SIEMPRE re-derivados de las
  // cuotas actuales (nunca confiar en un valor cacheado), mismo criterio que
  // POST /payment-batches/cash-period-payment.
  const result = await Promise.all(candidates.map(async (cand) => {
    const periodInstallmentRows = await db.select({
      id: policyInstallments.id, amount: policyInstallments.amount,
      status: policyInstallments.status, rendered: policyInstallments.rendered,
    }).from(policyInstallments)
      .where(and(
        eq(policyInstallments.policyId, cand.policyId),
        cand.rebillingId !== null ? eq(policyInstallments.rebillingId, cand.rebillingId) : isNull(policyInstallments.rebillingId),
        // Migración 0035: una cuota duplicada no es parte del período real —
        // ni cuenta en el nominal, ni puede bloquear la elegibilidad.
        excludeDuplicateInstallments(),
      )).all();

    const periodInstallmentIds = periodInstallmentRows.map((r) => r.id);
    const confirmedPaymentRows = periodInstallmentIds.length > 0
      ? await db.select({ installmentId: payments.installmentId }).from(payments)
        .where(and(inArray(payments.installmentId, periodInstallmentIds), eq(payments.status, "confirmado")))
        .all()
      : [];
    const confirmedInstallmentIds = new Set(confirmedPaymentRows.map((p) => p.installmentId));

    const eligibilityRows: CashPeriodInstallmentForEligibility[] = periodInstallmentRows.map((r) => ({
      id: r.id, status: r.status, rendered: r.rendered, hasConfirmedPayment: confirmedInstallmentIds.has(r.id),
    }));
    const eligibility = checkCashPeriodEligibility(eligibilityRows);
    let eligible = eligibility.eligible;
    const reasons = [...eligibility.reasons];
    // Regla única de cobrabilidad: todas las cuotas del período deben ser
    // cobrables en la fecha de referencia (mismo criterio que POST
    // /payment-batches/cash-period-payment, que la revalida).
    // Una cuota anterior a la fecha operativa mínima bloquea el período
    // completo con el mensaje explícito de período.
    if (eligible && periodInstallmentIds.length > 0) {
      const { results } = await evaluateInstallmentsCollectability(db, periodInstallmentIds, collectabilityDate);
      const failed = [...results.values()].flatMap((r) => (r.collectable ? [] : [r]));
      const historical = hasHistoricalInstallment(failed.map((r) => r.reason));
      const messages = [...new Set([
        ...(historical ? [CASH_PERIOD_HISTORICAL_INSTALLMENT_MESSAGE] : []),
        ...failed.filter((r) => r.reason !== "ANTERIOR_FECHA_MINIMA").map((r) => r.message),
      ])];
      if (messages.length > 0) {
        eligible = false;
        reasons.push(...messages);
      }
    }
    const nominalAmountCents = periodInstallmentRows.reduce((s, r) => s + Math.round(r.amount * 100), 0);
    const deadline = calculateCashPeriodDeadline(cand.periodStartDate);

    return {
      policyId: cand.policyId, policyNumber: cand.policyNumber,
      insuredId: cand.insuredId, insuredName: cand.insuredName,
      companyId: cand.companyId, companyName: cand.companyName,
      rebillingId: cand.rebillingId,
      cashPaymentAmountCents: cand.cashPaymentAmountCents,
      nominalAmountCents,
      discountAmountCents: cand.cashPaymentAmountCents !== null ? Math.max(0, nominalAmountCents - cand.cashPaymentAmountCents) : null,
      installmentCount: periodInstallmentRows.length,
      periodStartDate: cand.periodStartDate,
      deadline,
      deadlineStatus: getCashPeriodDeadlineStatus(deadline, today),
      eligible,
      ineligibleReasons: reasons,
    };
  }));

  result.sort((a, b) =>
    (a.insuredName ?? "").localeCompare(b.insuredName ?? "") ||
    (a.policyNumber ?? "").localeCompare(b.policyNumber ?? "") ||
    (a.rebillingId ?? 0) - (b.rebillingId ?? 0)
  );

  return c.json(result, 200);
}));

app.get("/policies/:id", requireAuth(async (c: any) => {
  const id = Number(c.req.param("id"));
  const result = await db
    .select({ policy: policies, company: companies, insured: insureds })
    .from(policies)
    .leftJoin(companies, eq(policies.companyId, companies.id))
    .leftJoin(insureds, eq(policies.insuredId, insureds.id))
    .where(eq(policies.id, id))
    .get();
  if (!result) return c.json({ error: "No encontrada" }, 404);
  const policyRebillings = await db
    .select()
    .from(rebillings)
    .where(eq(rebillings.policyId, id))
    .orderBy(desc(rebillings.billingStart));
  const today = toArgentinaCalendarDay();
  const instRows = await db
    .select()
    .from(policyInstallments)
    .where(eq(policyInstallments.policyId, id))
    .orderBy(policyInstallments.number);
  // auto-mark vencida
  for (const row of instRows) {
    if (row.status === "pendiente" && row.dueDate < today) {
      await db.update(policyInstallments).set({ status: "vencida" }).where(eq(policyInstallments.id, row.id));
      row.status = "vencida";
    }
  }
  // Nombre del usuario que anuló (si la póliza fue anulada manualmente y
  // cancelledBy quedó cargado) — solo para mostrar en el detalle, no cambia
  // ningún campo de policies.
  let cancelledByName: string | null = null;
  if (result.policy.cancelledBy != null) {
    const cancelledByUser = await db.select({ name: users.name }).from(users)
      .where(eq(users.id, result.policy.cancelledBy)).get();
    cancelledByName = cancelledByUser?.name ?? null;
  }

  // Migración 0035 — auditoría de duplicadas: nombres de quien invalidó cada
  // cuota/refacturación duplicada de esta póliza (instRows/policyRebillings
  // YA incluyen las filas 'duplicada' tal cual, sin filtrar — el frontend
  // decide cómo separarlas de las reales; ver src/web/lib/rebilling-groups.ts).
  // Un solo batch de nombres para ambas listas, sin N+1.
  const invalidatedByIds = [
    ...new Set([
      ...instRows.filter((r: any) => r.invalidatedBy != null).map((r: any) => r.invalidatedBy as number),
      ...policyRebillings.filter((r: any) => r.invalidatedBy != null).map((r: any) => r.invalidatedBy as number),
    ]),
  ];
  const invalidatedByNameById = new Map<number, string>();
  if (invalidatedByIds.length > 0) {
    const invalidatedByUsers = await db.select({ id: users.id, name: users.name }).from(users)
      .where(inArray(users.id, invalidatedByIds)).all();
    for (const u of invalidatedByUsers) invalidatedByNameById.set(u.id, u.name);
  }

  // Subpólizas accesoria (accidentes_pasajeros con parentPolicyId = id)
  const subPolicies = await db
    .select({ policy: policies, company: companies, insured: insureds })
    .from(policies)
    .leftJoin(companies, eq(policies.companyId, companies.id))
    .leftJoin(insureds, eq(policies.insuredId, insureds.id))
    .where(eq(policies.parentPolicyId, id));

  // Estado efectivo (solo lectura, ver lib/policies/effective-status.ts) de
  // la póliza y de sus accesorias; si esta póliza es accesoria, su principal
  // y si el vínculo es válido (lib/policies/accessory-link.ts).
  const effectiveStatus = effectivePolicyStatus(result.policy.status, result.policy.endDate, today);
  let parentPolicy: Record<string, unknown> | null = null;
  let accessoryLink: { valid: boolean; reason: string | null; reasonLabel: string | null } | null = null;
  if (result.policy.parentPolicyId != null) {
    const parent = await db.select().from(policies).where(eq(policies.id, result.policy.parentPolicyId)).get();
    const link = evaluateAccessoryLink(result.policy, parent ?? null, today);
    accessoryLink = { valid: link.valid, reason: link.reason, reasonLabel: accessoryLinkReasonLabel(link.reason) };
    parentPolicy = parent && parent.id !== result.policy.id ? {
      id: parent.id, policyNumber: parent.policyNumber, type: parent.type, status: parent.status,
      effectiveStatus: effectivePolicyStatus(parent.status, parent.endDate, today),
      startDate: parent.startDate, endDate: parent.endDate,
    } : null;
  }

  return c.json({
    ...result, effectiveStatus, parentPolicy, accessoryLink,
    rebillings: policyRebillings, installments: instRows,
    subPolicies: subPolicies.map((s) => ({ ...s, effectiveStatus: effectivePolicyStatus(s.policy.status, s.policy.endDate, today) })),
    cancelledByName,
    invalidatedByNames: Object.fromEntries(invalidatedByNameById),
  }, 200);
}));

// ─── Rebillings ───────────────────────────────────────────────────────────────

// Señales de control de flujo dentro de db.transaction — nunca se exponen
// tal cual al cliente, el endpoint las mapea a la respuesta HTTP apropiada
// (mismo patrón que RebuildConflictError en rebuild.ts).
class RebillingDuplicateError extends Error {}

app.get("/policies/:id/rebillings", requireAuth(async (c: any) => {
  const rows = await db
    .select()
    .from(rebillings)
    .where(eq(rebillings.policyId, Number(c.req.param("id"))))
    .orderBy(desc(rebillings.billingStart));
  return c.json(rows, 200);
}));

// Cuotas vinculadas a una refacturación puntual, exclusivamente por
// rebilling_id (nunca por policyId ni por rango de fechas). Refacturaciones
// históricas sin cuotas vinculadas simplemente devuelven [] acá — ese es
// justamente el caso que PUT (caso A) sabe completar.
async function loadRebillingGroup(dbClient: any, rebillingId: number) {
  // Migración 0035: excluye cuotas 'duplicada' — no son parte del grupo real
  // (defensa en profundidad: en el caso común no deberían tener este
  // rebillingId de todos modos, ver duplicate-status.ts).
  return dbClient
    .select({ id: policyInstallments.id, status: policyInstallments.status, rendered: policyInstallments.rendered })
    .from(policyInstallments)
    .where(and(eq(policyInstallments.rebillingId, rebillingId), excludeDuplicateInstallments()))
    .all();
}

async function rebillingGroupActivitySets(dbClient: any, installmentIds: number[]) {
  let paidInstallmentIds = new Set<number>();
  let remittedInstallmentIds = new Set<number>();
  if (installmentIds.length > 0) {
    const payRows = await dbClient.select({ installmentId: payments.installmentId }).from(payments)
      .where(inArray(payments.installmentId, installmentIds)).all();
    paidInstallmentIds = new Set(payRows.map((r: any) => r.installmentId).filter((id: any) => id !== null));

    const remRows = await dbClient.select({ sourceId: remittanceItems.sourceId }).from(remittanceItems)
      .where(and(eq(remittanceItems.source, "installment"), inArray(remittanceItems.sourceId, installmentIds))).all();
    remittedInstallmentIds = new Set(remRows.map((r: any) => r.sourceId).filter((id: any) => id !== null));
  }
  return { paidInstallmentIds, remittedInstallmentIds };
}

// Mensajes separados por endpoint — DELETE conserva el texto original tal
// cual (ver rebilling-installments.test.ts, Caso E, que ya lo verifica
// literal); PUT tiene el suyo porque la acción bloqueada es "editar", no
// "eliminar".
const REB_DELETE_BLOCK_MSG = "No se puede eliminar la refacturación porque tiene cuotas pagadas, rendidas o con movimientos asociados.";
const REB_EDIT_BLOCK_MSG = "No se puede editar la refacturación porque tiene cuotas pagadas, rendidas o con movimientos asociados.";

// ─── Pago de contado por período de facturación (Migración 0034) ──────────
//
// "Período de emisión/renovación" de una póliza = policy_installments con
// policyId=X AND rebillingId IS NULL — mismo criterio de "período" que
// loadRebillingGroup usa para una refacturación puntual (rebillingId=Y), y
// que src/web/lib/rebilling-groups.ts ya usa en el frontend. Se reutilizan
// TAL CUAL rebillingGroupActivitySets/hasRebillingGroupActivity (genéricas,
// no dependen de rebillingId) para decidir si el período de emisión/
// renovación tiene actividad — mismo criterio que ya bloquea la edición del
// plan de una refacturación, sin duplicar esa lógica.
async function loadPolicyBaseInstallmentGroup(dbClient: any, policyId: number) {
  // Migración 0035: excluye cuotas 'duplicada' — no son parte del período real.
  return dbClient
    .select({ id: policyInstallments.id, status: policyInstallments.status, rendered: policyInstallments.rendered })
    .from(policyInstallments)
    .where(and(eq(policyInstallments.policyId, policyId), isNull(policyInstallments.rebillingId), excludeDuplicateInstallments()))
    .all();
}

const POLICY_CASH_PAYMENT_EDIT_BLOCK_MSG =
  "No se puede modificar el importe contado del período de emisión/renovación porque tiene cuotas pagadas, rendidas o con pagos asociados.";
const REB_CASH_PAYMENT_EDIT_BLOCK_MSG =
  "No se puede modificar el importe contado de esta refacturación porque tiene cuotas pagadas, rendidas o con pagos asociados.";

app.post("/policies/:id/rebillings", requireAuth(async (c: any) => {
  const user = c.get("user");
  const policyId = Number(c.req.param("id"));
  const body = await c.req.json();

  // 1. validar póliza
  const policy = await db.select({ id: policies.id }).from(policies).where(eq(policies.id, policyId)).get();
  if (!policy) return c.json({ error: "La póliza no existe." }, 404);

  // 2. validar payload
  let payload;
  try {
    payload = parseRebillingPayload(body);
  } catch (e: any) {
    if (e instanceof RebillingPayloadError) return c.json({ error: e.message }, 400);
    throw e;
  }

  // 5. construir plan (antes de escribir nada — pura, sin DB)
  let plan;
  try {
    plan = buildRebillingInstallmentPlan(payload);
  } catch (e: any) {
    if (e instanceof InstallmentPlanError) return c.json({ error: e.message }, 400);
    throw e;
  }

  // Importe contado (opcional) de ESTA refacturación — Migración 0034. El
  // plan ya está armado acá, así que a diferencia del alta de póliza sí se
  // puede validar contra el nominal real desde el primer momento (Regla 3).
  let cashPaymentAmountCents: number | null;
  try {
    cashPaymentAmountCents = validateCashPaymentAmountInput(body.cashPaymentAmountCents);
    if (cashPaymentAmountCents !== null) {
      const nominalAmountCents = plan.installments.reduce((s, i) => s + Math.round(i.amount * 100), 0);
      validateCashPaymentAmountAgainstNominal(cashPaymentAmountCents, nominalAmountCents);
    }
  } catch (e: any) {
    if (e instanceof CashPeriodPaymentValidationError) return c.json({ error: e.message }, 400);
    throw e;
  }

  try {
    const result = await db.transaction(async (tx) => {
      // Próxima refacturación derivada ANTES del alta (ver next-rebilling-sync.ts).
      const today = toArgentinaCalendarDay();
      const nextRebillingBaseline = await captureNextRebillingBaseline(tx, policyId, today);

      // 3. comprobar duplicado (dentro de la transacción — check-then-insert atómico)
      const duplicate = await checkDuplicateRebilling(policyId, payload.billingStart, payload.billingEnd, payload.premium, tx);
      if (duplicate) {
        throw new RebillingDuplicateError(
          `Ya existe una refacturación para esta póliza con el mismo período (${payload.billingStart} a ${payload.billingEnd}) y la misma prima.`
        );
      }

      // 4. insertar rebilling
      const [rebilling] = await tx.insert(rebillings).values({
        policyId,
        billingStart: payload.billingStart,
        billingEnd: payload.billingEnd,
        premium: payload.premium,
        monthlyFee: payload.monthlyFee,
        sumInsured: payload.sumInsured,
        installmentCount: payload.installmentCount,
        firstDueDate: payload.firstDueDate,
        deductible: payload.deductible,
        notes: payload.notes,
        cashPaymentAmountCents,
        createdBy: user.id,
      }).returning();

      // 6. insertar N policy_installments
      const insertedInstallments = await tx.insert(policyInstallments).values(
        plan.installments.map((row) => ({
          policyId,
          number: row.number,
          dueDate: row.dueDate,
          amount: row.amount,
          status: "pendiente",
          rendered: 0,
          rebillingId: rebilling!.id,
        }))
      ).returning();

      // 7. incrementar policies.installments en N
      await tx.update(policies)
        .set({ installments: sql`COALESCE(${policies.installments}, 0) + ${plan.installments.length}` })
        .where(eq(policies.id, policyId));

      // 8. si deductible fue informado, actualizar la franquicia vigente
      if (payload.deductible !== null) {
        await tx.update(policies).set({ deductible: payload.deductible }).where(eq(policies.id, policyId));
      }

      // 9. próxima refacturación — misma transacción (ver next-rebilling-sync.ts)
      const nextRebillingDateSync = await syncPolicyNextRebillingDate(tx, policyId, { today, baseline: nextRebillingBaseline });

      return { rebilling, installments: insertedInstallments, nextRebillingDateSync };
    });

    return c.json({ ...result.rebilling, installments: result.installments, nextRebillingDateSync: result.nextRebillingDateSync }, 201);
  } catch (e: any) {
    if (e instanceof RebillingDuplicateError) return c.json({ error: e.message }, 409);
    if (e instanceof NextRebillingSyncConflictError) return c.json({ error: e.message }, 409);
    throw e;
  }
}));

app.put("/rebillings/:id", requireAuth(async (c: any) => {
  const id = Number(c.req.param("id"));
  if (!Number.isInteger(id) || id <= 0) {
    return c.json({ error: "ID de refacturación inválido." }, 400);
  }
  const body = await c.req.json();

  const existing = await db.select().from(rebillings).where(eq(rebillings.id, id)).get();
  if (!existing) return c.json({ error: "La refacturación ya no existe" }, 404);
  // Migración 0035: una refacturación invalidada por duplicada no se edita
  // por ninguna vía — está fuera del plan real, corregirla no tiene sentido
  // (la corrección, si hiciera falta, es sobre la CANÓNICA).
  if (isRebillingDuplicate(existing.status)) {
    return c.json({ error: "Esta refacturación fue invalidada por duplicada — no se puede editar." }, 409);
  }

  const currentGroup = await loadRebillingGroup(db, id);
  const currentInstallmentIds = currentGroup.map((i: any) => i.id);
  const { paidInstallmentIds, remittedInstallmentIds } = await rebillingGroupActivitySets(db, currentInstallmentIds);
  const groupHasActivity = hasRebillingGroupActivity(currentGroup, paidInstallmentIds, remittedInstallmentIds);

  // CASO C — hay actividad: bloquear cualquier cambio que afecte fechas,
  // importe o cantidad de cuotas. Solo notes puede cambiar sin riesgo.
  // cashPaymentAmountCents (Migración 0034, Regla 4) sigue el mismo criterio:
  // con actividad, ni siquiera se puede "retirar" — se bloquea cualquier
  // intento de cambiarlo (incluido a null) con su propio mensaje.
  if (groupHasActivity) {
    const touchesPlan =
      body.billingStart !== undefined || body.billingEnd !== undefined ||
      body.monthlyFee !== undefined || body.installmentCount !== undefined ||
      body.firstDueDate !== undefined || body.premium !== undefined || body.deductible !== undefined;
    if (touchesPlan) return c.json({ error: REB_EDIT_BLOCK_MSG }, 409);
    if ("cashPaymentAmountCents" in body) {
      let requestedValue: number | null;
      try {
        requestedValue = validateCashPaymentAmountInput(body.cashPaymentAmountCents);
      } catch (e: any) {
        if (e instanceof CashPeriodPaymentValidationError) return c.json({ error: e.message }, 400);
        throw e;
      }
      if (requestedValue !== existing.cashPaymentAmountCents) {
        return c.json({ error: REB_CASH_PAYMENT_EDIT_BLOCK_MSG }, 409);
      }
    }

    const [row] = await db.update(rebillings)
      .set({ notes: body.notes !== undefined ? (body.notes || null) : existing.notes })
      .where(eq(rebillings.id, id))
      .returning();
    return c.json(row, 200);
  }

  // Sin actividad: si el body no trae installmentCount/firstDueDate, es una
  // edición de METADATA (fecha, período, importe, franquicia, observaciones,
  // etc.) — nunca toca policy_installments. Esta es la única rama que la UI
  // nueva de "Editar datos de la refacturación" usa. Si el body trae esos
  // campos, se toma como el camino LEGACY de regeneración de plan (ver nota
  // más abajo) — la UI nueva nunca los envía desde acá; para corregir el plan
  // existe la acción separada POST /rebillings/:id/installments/rebuild.
  const wantsPlan = body.installmentCount !== undefined || body.firstDueDate !== undefined;
  if (!wantsPlan) {
    // Importe contado (opcional) de esta refacturación — Migración 0034,
    // Regla 3: sin actividad todavía se puede validar contra el nominal REAL
    // ya generado (currentGroup son las cuotas existentes de este grupo).
    let cashPaymentAmountCents: number | null | undefined = undefined;
    if ("cashPaymentAmountCents" in body) {
      try {
        cashPaymentAmountCents = validateCashPaymentAmountInput(body.cashPaymentAmountCents);
      } catch (e: any) {
        if (e instanceof CashPeriodPaymentValidationError) return c.json({ error: e.message }, 400);
        throw e;
      }
      if (cashPaymentAmountCents !== null && currentGroup.length > 0) {
        const nominalRows = await db.select({ amount: policyInstallments.amount }).from(policyInstallments)
          .where(eq(policyInstallments.rebillingId, id)).all();
        const nominalAmountCents = nominalRows.reduce((s: number, r: any) => s + Math.round(r.amount * 100), 0);
        try {
          validateCashPaymentAmountAgainstNominal(cashPaymentAmountCents, nominalAmountCents);
        } catch (e: any) {
          if (e instanceof CashPeriodPaymentValidationError) return c.json({ error: e.message }, 400);
          throw e;
        }
      }
    }
    try {
      const { row, nextRebillingDateSync } = await db.transaction(async (tx) => {
        const today = toArgentinaCalendarDay();
        const nextRebillingBaseline = await captureNextRebillingBaseline(tx, existing.policyId, today);
        const [row] = await tx.update(rebillings).set({
          billingStart: body.billingStart ?? existing.billingStart,
          billingEnd: body.billingEnd ?? existing.billingEnd,
          premium: body.premium !== undefined ? (body.premium ? Number(body.premium) : null) : existing.premium,
          monthlyFee: body.monthlyFee !== undefined ? (body.monthlyFee ? Number(body.monthlyFee) : null) : existing.monthlyFee,
          sumInsured: body.sumInsured !== undefined ? (body.sumInsured ? Number(body.sumInsured) : null) : existing.sumInsured,
          deductible: body.deductible !== undefined ? (body.deductible ? Number(body.deductible) : null) : existing.deductible,
          notes: body.notes !== undefined ? (body.notes || null) : existing.notes,
          cashPaymentAmountCents: cashPaymentAmountCents !== undefined ? cashPaymentAmountCents : existing.cashPaymentAmountCents,
        }).where(eq(rebillings.id, id)).returning();

        // Igual que en el alta y en la corrección de plan: si se informó
        // franquicia, también actualiza la vigente de la póliza. Nunca toca
        // cuotas — esta rama es puramente metadata.
        if (body.deductible !== undefined && body.deductible) {
          await tx.update(policies).set({ deductible: Number(body.deductible) }).where(eq(policies.id, existing.policyId));
        }
        // La regla solo depende de las fechas del período: si no cambiaron
        // (premio, notas, franquicia, contado…), no se recalcula nada.
        const periodChanged = row!.billingStart !== existing.billingStart || row!.billingEnd !== existing.billingEnd;
        const nextRebillingDateSync = periodChanged
          ? await syncPolicyNextRebillingDate(tx, existing.policyId, { today, baseline: nextRebillingBaseline })
          : null;
        return { row, nextRebillingDateSync };
      });
      return c.json({ ...row, nextRebillingDateSync }, 200);
    } catch (e: any) {
      if (e instanceof NextRebillingSyncConflictError) return c.json({ error: e.message }, 409);
      throw e;
    }
  }

  // ── CAMINO LEGACY (regenera el plan a través de PUT) ──────────────────────
  // Se conserva por compatibilidad hacia atrás — algún caller antiguo podría
  // seguir enviando installmentCount/firstDueDate acá — pero la UI nueva
  // (RebillingModal en modo "Editar datos") NUNCA envía estos campos, así que
  // nunca cae en esta rama. Para corregir el plan de forma explícita y
  // confirmada, usar POST /rebillings/:id/installments/rebuild (misma lógica
  // de fondo, vía runRebillingRebuildTransaction — no hay dos implementaciones
  // distintas de "borrar y regenerar", solo dos puertas de entrada).
  let payload;
  try {
    payload = parseRebillingPayload({
      billingStart: body.billingStart ?? existing.billingStart,
      billingEnd: body.billingEnd ?? existing.billingEnd,
      premium: body.premium !== undefined ? body.premium : existing.premium,
      monthlyFee: body.monthlyFee !== undefined ? body.monthlyFee : existing.monthlyFee,
      installmentCount: body.installmentCount ?? existing.installmentCount,
      firstDueDate: body.firstDueDate ?? existing.firstDueDate,
      sumInsured: body.sumInsured !== undefined ? body.sumInsured : existing.sumInsured,
      deductible: body.deductible !== undefined ? body.deductible : existing.deductible,
      notes: body.notes !== undefined ? body.notes : existing.notes,
    });
  } catch (e: any) {
    if (e instanceof RebillingPayloadError) return c.json({ error: e.message }, 400);
    throw e;
  }

  let plan;
  try {
    plan = buildRebillingInstallmentPlan(payload);
  } catch (e: any) {
    if (e instanceof InstallmentPlanError) return c.json({ error: e.message }, 400);
    throw e;
  }

  let result;
  try {
    result = await db.transaction(async (tx) => {
      const today = toArgentinaCalendarDay();
      const nextRebillingBaseline = await captureNextRebillingBaseline(tx, existing.policyId, today);
      const rebuilt = await runRebillingRebuildTransaction(tx, id, plan, payload);
      const nextRebillingDateSync = await syncPolicyNextRebillingDate(tx, rebuilt.policyId, { today, baseline: nextRebillingBaseline });
      return { ...rebuilt, nextRebillingDateSync };
    });
  } catch (e: any) {
    if (e instanceof NextRebillingSyncConflictError) return c.json({ error: e.message }, 409);
    if (e instanceof RebillingRebuildConflictError) return c.json({ error: REB_EDIT_BLOCK_MSG }, 409);
    // Migración 0034: el importe contado de esta refacturación quedó mayor
    // al nuevo nominal del plan reconstruido — mismo camino de fondo que
    // POST /rebillings/:id/installments/rebuild (runRebillingRebuildTransaction).
    if (e instanceof CashPeriodPaymentValidationError) return c.json({ error: e.message }, 409);
    throw e;
  }
  return c.json({ ...result.rebilling, installments: result.insertedRows, nextRebillingDateSync: result.nextRebillingDateSync }, 200);
}));

// Consulta de solo lectura: ¿se puede corregir el plan de cuotas de ESTA
// refacturación puntual? No modifica nada — ver classifyRebillingGroupForRebuild
// (lib/installments/rebilling-rebuild.ts). Acción separada de PUT /rebillings/:id:
// esta es la única vía pensada para reemplazar el grupo de cuotas.
app.get("/rebillings/:id/installments/rebuild-check", requireAuth(async (c: any) => {
  const id = Number(c.req.param("id"));
  if (!Number.isInteger(id) || id <= 0) {
    return c.json({ error: "ID de refacturación inválido." }, 400);
  }
  try {
    const result = await classifyRebillingGroupForRebuild(db, id);
    return c.json(result, 200);
  } catch (e: any) {
    if (e instanceof RebillingNotFoundError) return c.json({ error: "La refacturación ya no existe" }, 404);
    throw e;
  }
}));

// Reconstruye el plan de cuotas de UNA refacturación puntual: borra solo las
// cuotas de ese rebillingId (nunca la emisión original ni otra refacturación)
// y las reemplaza por un plan nuevo. Bloquea completamente si hay actividad
// real (pagada, rendida, payment o remittance_item vinculados).
app.post("/rebillings/:id/installments/rebuild", requireAuth(async (c: any) => {
  const id = Number(c.req.param("id"));
  if (!Number.isInteger(id) || id <= 0) {
    return c.json({ error: "ID de refacturación inválido." }, 400);
  }
  const existing = await db.select().from(rebillings).where(eq(rebillings.id, id)).get();
  if (!existing) return c.json({ error: "La refacturación ya no existe" }, 404);
  // Migración 0035: no se corrige el plan de una refacturación invalidada por
  // duplicada — mismo criterio que PUT /rebillings/:id.
  if (isRebillingDuplicate(existing.status)) {
    return c.json({ error: "Esta refacturación fue invalidada por duplicada — no se puede corregir su plan." }, 409);
  }

  const body = await c.req.json();

  let payload;
  try {
    payload = parseRebillingPayload({
      billingStart: body.billingStart ?? existing.billingStart,
      billingEnd: body.billingEnd ?? existing.billingEnd,
      premium: body.premium !== undefined ? body.premium : existing.premium,
      monthlyFee: body.monthlyFee !== undefined ? body.monthlyFee : existing.monthlyFee,
      installmentCount: body.installmentCount,
      firstDueDate: body.firstDueDate,
      sumInsured: body.sumInsured !== undefined ? body.sumInsured : existing.sumInsured,
      deductible: body.deductible !== undefined ? body.deductible : existing.deductible,
      notes: body.notes !== undefined ? body.notes : existing.notes,
    });
  } catch (e: any) {
    if (e instanceof RebillingPayloadError) return c.json({ error: e.message }, 400);
    throw e;
  }

  let plan;
  try {
    plan = buildRebillingInstallmentPlan(payload);
  } catch (e: any) {
    if (e instanceof InstallmentPlanError) return c.json({ error: e.message }, 400);
    throw e;
  }

  // Chequeo previo (fuera de la transacción): informativo, para devolver 409
  // rápido sin abrir una transacción de escritura innecesaria. La única
  // autorización real para borrar es la reclasificación que
  // runRebillingRebuildTransaction hace con `tx`, inmediatamente antes.
  let precheck;
  try {
    precheck = await classifyRebillingGroupForRebuild(db, id);
  } catch (e: any) {
    if (e instanceof RebillingNotFoundError) return c.json({ error: "La refacturación ya no existe" }, 404);
    throw e;
  }
  if (precheck.classification === "REQUIRES_MANUAL_REVIEW") {
    return c.json({
      error: "La refacturación tiene cuotas con actividad — no se puede corregir el plan.",
      blockingInstallments: precheck.blockingInstallments,
    }, 409);
  }

  try {
    const result = await db.transaction(async (tx) => {
      const today = toArgentinaCalendarDay();
      const nextRebillingBaseline = await captureNextRebillingBaseline(tx, existing.policyId, today);
      const rebuilt = await runRebillingRebuildTransaction(tx, id, plan, payload);
      const nextRebillingDateSync = await syncPolicyNextRebillingDate(tx, rebuilt.policyId, { today, baseline: nextRebillingBaseline });
      return { ...rebuilt, nextRebillingDateSync };
    });
    return c.json({
      rebuilt: true,
      rebillingId: id,
      policyId: result.policyId,
      previousCount: result.previousCount,
      insertedCount: result.insertedRows.length,
      rebilling: result.rebilling,
      installments: result.insertedRows,
      nextRebillingDateSync: result.nextRebillingDateSync,
    }, 200);
  } catch (e: any) {
    if (e instanceof NextRebillingSyncConflictError) return c.json({ error: e.message }, 409);
    if (e instanceof RebillingRebuildConflictError) {
      return c.json({ error: e.message, blockingInstallments: e.blockingInstallments }, 409);
    }
    // Migración 0034: el importe contado de esta refacturación quedó mayor
    // al nuevo nominal del plan reconstruido — la transacción abortó antes
    // de tocar ninguna cuota (ver runRebillingRebuildTransaction).
    if (e instanceof CashPeriodPaymentValidationError) return c.json({ error: e.message }, 409);
    if (e instanceof RebillingNotFoundError) return c.json({ error: "La refacturación ya no existe" }, 404);
    console.error("[POST /rebillings/:id/installments/rebuild]", e?.message, e);
    return c.json({ error: "No se pudo corregir el plan de cuotas." }, 500);
  }
}));

app.delete("/rebillings/:id", requireAuth(async (c: any) => {
  const id = Number(c.req.param("id"));
  if (!Number.isInteger(id) || id <= 0) {
    return c.json({ error: "ID de refacturación inválido." }, 400);
  }

  const rebilling = await db.select({ id: rebillings.id, policyId: rebillings.policyId, status: rebillings.status }).from(rebillings).where(eq(rebillings.id, id)).get();
  if (!rebilling) return c.json({ error: "La refacturación ya no existe" }, 404);
  // Migración 0035: una refacturación invalidada por duplicada nunca se borra
  // físicamente por esta vía — el registro es justamente lo que queda para
  // auditoría. La invalidación (o su reversión) es un acto administrativo
  // aparte, nunca un DELETE.
  if (isRebillingDuplicate(rebilling.status)) {
    return c.json({ error: "Esta refacturación fue invalidada por duplicada — no se puede eliminar (queda como registro de auditoría)." }, 409);
  }

  // Migración 0031 — un seguimiento de Envíos y Entregas vinculado a esta
  // refacturación puntual (deliveries.rebillingId) bloquea el borrado, con
  // el mismo criterio ya usado para pólizas (ver BLOCK_MSG en
  // DELETE /policies/:id) — 409 claro en vez de dejar rebilling_id huérfano
  // o depender de un fallo opaco de FK.
  const linkedDelivery = await db.select({ id: deliveries.id }).from(deliveries)
    .where(eq(deliveries.rebillingId, id)).get();
  if (linkedDelivery) {
    return c.json({ error: "No se puede eliminar la refacturación porque tiene un seguimiento de Envíos y Entregas vinculado." }, 409);
  }

  const linkedInstallments = await loadRebillingGroup(db, id);
  const installmentIds = linkedInstallments.map((i: any) => i.id);
  const { paidInstallmentIds, remittedInstallmentIds } = await rebillingGroupActivitySets(db, installmentIds);
  if (hasRebillingGroupActivity(linkedInstallments, paidInstallmentIds, remittedInstallmentIds)) {
    return c.json({ error: REB_DELETE_BLOCK_MSG }, 409);
  }

  let deletion;
  try {
    deletion = await db.transaction(async (tx) => {
      const today = toArgentinaCalendarDay();
      const nextRebillingBaseline = await captureNextRebillingBaseline(tx, rebilling.policyId, today);
      if (installmentIds.length > 0) {
        await tx.delete(policyInstallments).where(eq(policyInstallments.rebillingId, id));
      }
      await tx.delete(rebillings).where(eq(rebillings.id, id));
      // Nunca por debajo de 0 — refacturaciones históricas sin cuotas (o con
      // policies.installments ya desincronizado) no deben producir un valor negativo.
      if (installmentIds.length > 0) {
        await tx.update(policies)
          .set({ installments: sql`MAX(0, COALESCE(${policies.installments}, 0) - ${installmentIds.length})` })
          .where(eq(policies.id, rebilling.policyId));
      }
      const nextRebillingDateSync = await syncPolicyNextRebillingDate(tx, rebilling.policyId, { today, baseline: nextRebillingBaseline });
      return { deletedInstallments: installmentIds.length, nextRebillingDateSync };
    });
  } catch (e: any) {
    if (e instanceof NextRebillingSyncConflictError) return c.json({ error: e.message }, 409);
    throw e;
  }

  return c.json({ ok: true, deleted: { rebilling: 1, installments: deletion.deletedInstallments }, nextRebillingDateSync: deletion.nextRebillingDateSync }, 200);
}));

// ─── INSTALLMENTS ─────────────────────────────────────────────────────────────
app.get("/policies/:id/installments", requireAuth(async (c: any) => {
  const rows = await db
    .select()
    .from(policyInstallments)
    .where(eq(policyInstallments.policyId, Number(c.req.param("id"))))
    .orderBy(policyInstallments.number);
  // auto-update vencida status
  const today = toArgentinaCalendarDay();
  for (const row of rows) {
    if (row.status === "pendiente" && row.dueDate < today) {
      await db.update(policyInstallments).set({ status: "vencida" }).where(eq(policyInstallments.id, row.id));
      row.status = "vencida";
    }
  }
  return c.json(rows, 200);
}));

// Generate installments for a policy — only for new policies without existing installments
app.post("/policies/:id/installments/generate", requireAuth(async (c: any) => {
  const policyId = Number(c.req.param("id"));
  const body = await c.req.json();

  const policyRow = await db.select({ id: policies.id })
    .from(policies).where(eq(policies.id, policyId)).get();
  if (!policyRow) return c.json({ error: "La póliza no existe." }, 404);

  // 409 if installments already exist — prevents accidental destruction of historical data
  const existing = await db
    .select({ id: policyInstallments.id })
    .from(policyInstallments)
    .where(eq(policyInstallments.policyId, policyId))
    .limit(1)
    .get();
  if (existing) {
    return c.json({
      error: "Esta póliza ya tiene cuotas. La regeneración debe realizarse desde la administración de cuotas.",
    }, 409);
  }
  if (!body.installments?.length) return c.json([], 200);

  // Importe contado (opcional) del período de emisión/renovación —
  // Migración 0034, Etapa "seguridad alta de póliza": POST /policies NUNCA
  // lo persiste (no conoce el nominal todavía) — llega EN ESTE request,
  // junto con el plan recién armado por el frontend (que sí lo conservó
  // temporalmente en el formulario), y acá se valida y persiste ATÓMICO con
  // las cuotas, dentro de la MISMA transacción: si el contado es inválido
  // (o falla cualquier otra parte de la escritura), no se inserta ninguna
  // cuota NI se guarda el contado — la póliza queda exactamente como estaba
  // (cashPaymentAmountCents sigue NULL, nunca un valor sin validar).
  let cashPaymentAmountCents: number | null;
  try {
    cashPaymentAmountCents = validateCashPaymentAmountInput(body.cashPaymentAmountCents);
  } catch (e: any) {
    if (e instanceof CashPeriodPaymentValidationError) return c.json({ error: e.message }, 400);
    throw e;
  }
  if (cashPaymentAmountCents !== null) {
    const nominalAmountCents = body.installments.reduce((s: number, inst: any) => s + Math.round(Number(inst.amount) * 100), 0);
    try {
      validateCashPaymentAmountAgainstNominal(cashPaymentAmountCents, nominalAmountCents);
    } catch (e: any) {
      if (e instanceof CashPeriodPaymentValidationError) return c.json({ error: e.message }, 409);
      throw e;
    }
  }

  const rows = await db.transaction(async (tx) => {
    const inserted = await tx
      .insert(policyInstallments)
      .values(body.installments.map((inst: any) => ({
        policyId,
        number: inst.number,
        dueDate: inst.dueDate,
        amount: Number(inst.amount),
        status: "pendiente",
        notes: inst.notes || null,
      })))
      .returning();
    await tx.update(policies).set({
      installments: body.installments.length,
      cashPaymentAmountCents,
    }).where(eq(policies.id, policyId));
    return inserted;
  });
  return c.json(rows, 201);
}));

// Update a single installment
app.put("/installments/:id", requireAuth(async (c: any) => {
  const id = Number(c.req.param("id"));
  const body = await c.req.json();

  // Migración 0035: esta ruta genérica nunca es la vía para invalidar por
  // duplicada (eso exige duplicateOfInstallmentId + invalidatedBy + reason
  // juntos, vía el saneamiento dedicado) ni para revertirlo — una cuota ya
  // 'duplicada' es un registro de auditoría, no editable por acá.
  const current = await db.select({ status: policyInstallments.status, historicalPaidEventId: policyInstallments.historicalPaidEventId })
    .from(policyInstallments).where(eq(policyInstallments.id, id)).get();
  if (!current) return c.json({ error: "La cuota no existe." }, 404);
  if (isInstallmentDuplicate(current.status)) {
    return c.json({ error: "Esta cuota fue invalidada por duplicada — no se puede editar (queda como registro de auditoría)." }, 409);
  }
  if ("status" in body && isInstallmentDuplicate(body.status)) {
    return c.json({ error: "No se puede marcar una cuota como duplicada desde esta vía — usar el saneamiento dedicado." }, 400);
  }
  // Migración 0040: el estado de una cuota "Pagada (histórico)" solo cambia
  // revirtiendo la marca (queda registrado con motivo); el lápiz no puede
  // pisarlo. Reenviar el mismo estado (la pantalla manda siempre todos los
  // campos) no es un cambio y se acepta.
  if (current.historicalPaidEventId != null && "status" in body && body.status !== current.status) {
    return c.json({
      error: "Esta cuota está marcada como pagada (histórico): para cambiar su estado, un administrador tiene que usar «Revertir marca histórica» en el detalle de la póliza.",
      code: "INSTALLMENT_HISTORICAL_PAID",
    }, 409);
  }

  const update: any = {};
  if ("dueDate" in body) update.dueDate = body.dueDate;
  if ("amount" in body) update.amount = Number(body.amount);
  if ("status" in body) update.status = body.status;
  if ("notes" in body) update.notes = body.notes || null;
  const [row] = await db
    .update(policyInstallments)
    .set(update)
    .where(eq(policyInstallments.id, id))
    .returning();
  return c.json(row, 200);
}));

// ─── Cuotas "Pagada (histórico)" (Migración 0040) ────────────────────────────
// Marcar en lote cuotas de UNA póliza como pagadas fuera de la oficina, y
// revertirlo. Marcar: cualquier usuario autenticado y activo (requireAuth ya
// rechaza sin sesión y suspendidos), sin permisos de administrador. Revertir:
// solo administradores. Motivo obligatorio; todo o nada; cada evento registra
// quién lo hizo. Nunca crea pagos ni toca Caja, cuenta corriente o
// Rendiciones. Ver src/api/installment-historical-paid.ts.
function historicalPaidRoute(action: "mark" | "revert") {
  return requireAuth(async (c: any) => {
    const user = c.get("user");
    if (action === "revert" && user?.role !== "admin") {
      return c.json({ error: "Solo un administrador puede revertir la marca de cuotas pagadas (histórico)." }, 403);
    }
    const policyId = Number(c.req.param("id"));
    if (!Number.isInteger(policyId) || policyId <= 0) return c.json({ error: "ID de póliza inválido." }, 400);
    let body: any;
    try { body = await c.req.json(); } catch { return c.json({ error: "Cuerpo inválido." }, 400); }
    let installmentIds: number[];
    let reason: string;
    try {
      installmentIds = normalizeHistoricalPaidIds(body?.installmentIds);
      reason = normalizeHistoricalPaidReason(body?.reason);
    } catch (e) {
      if (e instanceof HistoricalPaidInputError) return c.json({ error: e.message }, 400);
      throw e;
    }
    try {
      const result = action === "mark"
        ? await markInstallmentsHistoricalPaid(db, { policyId, installmentIds, reason, userId: user.id })
        : await revertInstallmentsHistoricalPaid(db, { policyId, installmentIds, reason, userId: user.id, todayArgentina: toArgentinaCalendarDay() });
      return c.json({ ok: true, ...result }, 200);
    } catch (e) {
      if (e instanceof HistoricalPaidNotFoundError) return c.json({ error: e.message }, 404);
      if (e instanceof HistoricalPaidNotEligibleError) {
        return c.json({ error: e.message, code: "HISTORICAL_PAID_NOT_ELIGIBLE", problems: e.problems }, 409);
      }
      if (e instanceof HistoricalPaidConflictError) {
        return c.json({ error: e.message, code: "HISTORICAL_PAID_CONFLICT", installmentId: e.installmentId }, 409);
      }
      // Otra operación (un cobro, una rendición u otro marcado) tenía la base
      // tomada: la transacción no se aplicó. Mismo sentido que un conflicto.
      if (isSqliteBusyError(e) || isHistoricalPaidTriggerError(e)) {
        return c.json({
          error: "Otra operación estaba modificando estas cuotas al mismo tiempo. No se aplicó ningún cambio: actualizá la pantalla y volvé a intentar.",
          code: "HISTORICAL_PAID_CONFLICT",
        }, 409);
      }
      throw e;
    }
  });
}
app.post("/policies/:id/installments/historical-paid/mark", historicalPaidRoute("mark"));
app.post("/policies/:id/installments/historical-paid/revert", historicalPaidRoute("revert"));

// Auditoría de solo lectura (todos los eventos de la póliza, marcar y revertir).
app.get("/policies/:id/installments/historical-paid/events", requireAuth(async (c: any) => {
  const policyId = Number(c.req.param("id"));
  if (!Number.isInteger(policyId) || policyId <= 0) return c.json({ error: "ID de póliza inválido." }, 400);
  return c.json(await listHistoricalPaidEvents(db, policyId), 200);
}));

// Consulta de solo lectura: ¿se puede reconstruir el plan de cuotas de esta póliza?
// No modifica nada — ver classifyInstallmentsForRebuild (lib/installments/rebuild.ts).
app.get("/policies/:id/installments/rebuild-check", requireAuth(async (c: any) => {
  const policyId = Number(c.req.param("id"));
  if (!Number.isInteger(policyId) || policyId <= 0) {
    return c.json({ error: "ID de póliza inválido." }, 400);
  }
  const policy = await db.select({ id: policies.id }).from(policies).where(eq(policies.id, policyId)).get();
  if (!policy) return c.json({ error: "La póliza no existe." }, 404);

  // classifyInstallmentsForRebuild también valida existencia por su cuenta
  // (PolicyNotFoundError) — este catch es la red de seguridad si esa póliza
  // desaparece entre el chequeo de arriba y esta llamada.
  try {
    const result = await classifyInstallmentsForRebuild(db, policyId);
    return c.json(result, 200);
  } catch (e: any) {
    if (e instanceof PolicyNotFoundError) return c.json({ error: "La póliza no existe." }, 404);
    throw e;
  }
}));

// Reconstruye el plan de cuotas de una póliza: borra las cuotas actuales (solo si
// ninguna tiene actividad real) y las reemplaza por un plan nuevo construido con
// buildInstallmentPlan. Nunca acepta filas de cuotas prearmadas desde el cliente.
app.post("/policies/:id/installments/rebuild", requireAuth(async (c: any) => {
  const policyId = Number(c.req.param("id"));
  if (!Number.isInteger(policyId) || policyId <= 0) {
    return c.json({ error: "ID de póliza inválido." }, 400);
  }
  const policy = await db.select({ id: policies.id }).from(policies).where(eq(policies.id, policyId)).get();
  if (!policy) return c.json({ error: "La póliza no existe." }, 404);

  const body = await c.req.json();

  let plan;
  try {
    plan = buildInstallmentPlan({
      periodStart: body.periodStart,
      periodEnd: body.periodEnd,
      periodAmount: Number(body.periodAmount),
      installmentCount: Number(body.installmentCount),
      firstDueDate: body.firstDueDate || undefined,
      installmentIntervalMonths: body.installmentIntervalMonths != null ? Number(body.installmentIntervalMonths) : undefined,
    });
  } catch (e: any) {
    if (e instanceof InstallmentPlanError) return c.json({ error: e.message }, 400);
    throw e;
  }

  // Chequeo previo (fuera de la transacción): puramente informativo, para
  // devolver 409 rápido y evitar abrir una transacción de escritura cuando ya
  // se sabe que la póliza no es reconstruible. NO autoriza nada por sí mismo —
  // la única autorización real para borrar es la reclasificación que
  // runInstallmentRebuildTransaction hace con el cliente transaccional `tx`,
  // inmediatamente antes del borrado (ver ese archivo).
  let precheck;
  try {
    precheck = await classifyInstallmentsForRebuild(db, policyId);
  } catch (e: any) {
    if (e instanceof PolicyNotFoundError) return c.json({ error: "La póliza no existe." }, 404);
    throw e;
  }
  if (precheck.classification === "REQUIRES_MANUAL_REVIEW") {
    return c.json({
      error: "La póliza tiene cuotas con actividad — no se puede reconstruir el plan.",
      blockingInstallments: precheck.blockingInstallments,
    }, 409);
  }

  try {
    const result = await db.transaction(async (tx) =>
      runInstallmentRebuildTransaction(tx, policyId, plan, {
        periodStart: body.periodStart,
        periodEnd: body.periodEnd,
        periodAmount: Number(body.periodAmount),
      })
    );

    return c.json({
      rebuilt: true,
      previousCount: result.previousCount,
      insertedCount: result.insertedRows.length,
      previousExpectedCount: result.previousExpectedCount,
      newExpectedCount: result.insertedRows.length,
      installments: result.insertedRows,
    }, 200);
  } catch (e: any) {
    if (e instanceof RebuildConflictError) {
      return c.json({
        error: e.message,
        blockingInstallments: e.blockingInstallments,
      }, 409);
    }
    // Migración 0034: el importe contado ya cargado quedó mayor al nuevo
    // nominal del plan reconstruido — la transacción abortó antes de tocar
    // ninguna cuota (ver runInstallmentRebuildTransaction).
    if (e instanceof CashPeriodPaymentValidationError) return c.json({ error: e.message }, 409);
    if (e instanceof PolicyNotFoundError) return c.json({ error: "La póliza no existe." }, 404);
    console.error("[POST /policies/:id/installments/rebuild]", e?.message, e);
    return c.json({ error: "No se pudo reconstruir el plan de cuotas." }, 500);
  }
}));

app.post("/policies", requireAuth(async (c: any) => {
  const user = c.get("user");
  const body = await c.req.json();
  // Normalize and validate billingCycle
  if (!body.billingCycle) body.billingCycle = null;
  else if (!["mensual", "trimestral", "cuatrimestral", "semestral"].includes(body.billingCycle))
    return c.json({ error: `Frecuencia de refacturación inválida: "${body.billingCycle}"` }, 400);
  // Normalize and validate vigencyPeriod
  // "mensual" NUNCA es una vigencia contractual normal (no hay pólizas de
  // vigencia real de 1 mes) — es tolerancia LEGACY únicamente: 15 pólizas
  // de dev.db ya quedaron así por un bug del importador de Mercantil Andina
  // (resolveVigencyPeriod más abajo confundía "período importado de 1 mes" =
  // refacturación mensual con "vigencia de 1 mes"). Se acepta acá solo para
  // que esas pólizas ya existentes se puedan seguir editando/guardando (el
  // <select> de PolicyModal.tsx deliberadamente NO ofrece "mensual" como
  // opción — ver aviso "Vigencia mensual detectada" en el modal). El caso
  // correcto de "la compañía refactura mes a mes" es vigencyPeriod="anual" +
  // billingCycle="mensual", nunca vigencyPeriod="mensual".
  if (!body.vigencyPeriod) body.vigencyPeriod = null;
  else if (!["anual", "semestral", "cuatrimestral", "mensual"].includes(body.vigencyPeriod))
    return c.json({ error: `Período de vigencia inválido: "${body.vigencyPeriod}"` }, 400);
  // Normalize and validate nextRebillingDate: nullable, fecha real, nunca texto arbitrario.
  if (!body.nextRebillingDate) body.nextRebillingDate = null;
  else if (!isValidCalendarDate(body.nextRebillingDate))
    return c.json({ error: `Próxima fecha de refacturación inválida: "${body.nextRebillingDate}"` }, 400);
  // Importe contado (opcional) del período de emisión/renovación —
  // Migración 0034, Etapa "seguridad alta de póliza": al alta NUNCA hay
  // cuotas todavía, así que este endpoint NO PUEDE validarlo contra el
  // nominal (Regla 3) — y por eso NUNCA lo persiste, sin importar qué venga
  // en el body. Antes se guardaba con solo la validación de forma (entero
  // positivo), lo que dejaba una ventana real: una póliza podía quedar para
  // siempre con un importe contado mayor a su nominal si nadie volvía a
  // tocar el campo. El único punto que SÍ conoce el nominal real es POST
  // /policies/:id/installments/generate (recibe el plan recién armado) —
  // ahí se valida y persiste de forma atómica junto con las cuotas (ver ese
  // endpoint). El frontend es responsable de conservar el valor tipeado en
  // el formulario y reenviarlo en esa segunda llamada — nunca acá.
  body.cashPaymentAmountCents = null;
  const today = toArgentinaCalendarDay();
  const daysToEnd = Math.ceil(
    (new Date(body.endDate).getTime() - new Date(today).getTime()) / (1000 * 60 * 60 * 24)
  );
  let status = "activa";
  if (daysToEnd < 0) status = "vencida";
  else if (daysToEnd <= 30) status = "por_vencer";
  body.status = status;
  body.createdBy = user.id;
  // If renewal, mark previous policy as renovada
  if (body.renewedFromId) {
    await db.update(policies).set({ status: "renovada" }).where(eq(policies.id, Number(body.renewedFromId)));
  }
  const [policy] = await db.insert(policies).values(body).returning();
  return c.json(policy, 201);
}));

app.put("/policies/:id", requireAuth(async (c: any) => {
  const id = Number(c.req.param("id"));
  const body = await c.req.json();

  // Cierra la vía lateral: este PUT genérico no gestiona anulaciones. Si el
  // body trae status="cancelada" (venga cual venga el status actual), o si
  // la póliza YA está cancelada y el body trae cualquier otro status
  // (intento de "rehabilitar" por esta vía), se rechaza — la única forma de
  // anular es POST /policies/:id/cancel, y no hay rehabilitación manual en
  // esta versión (ver src/lib/policies/cancellation.ts).
  const current = await db.select({ status: policies.status, cashPaymentAmountCents: policies.cashPaymentAmountCents })
    .from(policies).where(eq(policies.id, id)).get();
  if (!current) return c.json({ error: "La póliza no existe." }, 404);
  if ("status" in body && (body.status === "cancelada" || current.status === "cancelada")) {
    return c.json({ error: "Las anulaciones deben gestionarse mediante la acción específica \"Anular póliza\"." }, 400);
  }

  // Importe contado (opcional) del período de emisión/renovación —
  // Migración 0034, Regla 4: editable libremente hasta que exista actividad
  // real (pago/imputación/rendición) sobre alguna cuota del período; nunca
  // se puede "retirar" (volver a null) ni cambiar después de usado. Regla 3:
  // si el período ya tiene cuotas reales, se revalida acá que el nuevo
  // importe no supere su suma nominal (igual está permitido).
  if ("cashPaymentAmountCents" in body) {
    let newValue: number | null;
    try {
      newValue = validateCashPaymentAmountInput(body.cashPaymentAmountCents);
    } catch (e: any) {
      if (e instanceof CashPeriodPaymentValidationError) return c.json({ error: e.message }, 400);
      throw e;
    }
    if (newValue !== current.cashPaymentAmountCents) {
      const baseGroup = await loadPolicyBaseInstallmentGroup(db, id);
      const baseInstallmentIds = baseGroup.map((i: any) => i.id);
      const { paidInstallmentIds, remittedInstallmentIds } = await rebillingGroupActivitySets(db, baseInstallmentIds);
      if (hasRebillingGroupActivity(baseGroup, paidInstallmentIds, remittedInstallmentIds)) {
        return c.json({ error: POLICY_CASH_PAYMENT_EDIT_BLOCK_MSG }, 409);
      }
      // Etapa "seguridad alta de póliza": sin cuotas todavía, un valor no
      // nulo acá es SIEMPRE no-validable (no hay nominal real contra el
      // cual compararlo) — nunca se acepta por esta vía, aunque el llamador
      // sea directo a la API. La única forma de cargar el importe contado
      // del período de emisión/renovación es POST
      // /policies/:id/installments/generate, atómico junto con el plan
      // real. Retirarlo (volver a null) sigue permitido sin cuotas: no hay
      // nada que validar para vaciar el campo.
      if (newValue !== null && baseGroup.length === 0) {
        return c.json({
          error: "Todavía no existen cuotas para este período — el importe contado se carga junto con el plan, vía POST /policies/:id/installments/generate.",
        }, 409);
      }
      if (newValue !== null && baseGroup.length > 0) {
        const nominalRows = await db.select({ amount: policyInstallments.amount }).from(policyInstallments)
          .where(and(eq(policyInstallments.policyId, id), isNull(policyInstallments.rebillingId))).all();
        const nominalAmountCents = nominalRows.reduce((s: number, r: any) => s + Math.round(r.amount * 100), 0);
        try {
          validateCashPaymentAmountAgainstNominal(newValue, nominalAmountCents);
        } catch (e: any) {
          if (e instanceof CashPeriodPaymentValidationError) return c.json({ error: e.message }, 400);
          throw e;
        }
      }
    }
    body.cashPaymentAmountCents = newValue;
  }

  // Normalize and validate billingCycle
  if ("billingCycle" in body) {
    if (!body.billingCycle) body.billingCycle = null;
    else if (!["mensual", "trimestral", "cuatrimestral", "semestral"].includes(body.billingCycle))
      return c.json({ error: `Frecuencia de refacturación inválida: "${body.billingCycle}"` }, 400);
  }
  // Normalize and validate vigencyPeriod (ver comentario en POST /policies —
  // "mensual" es un valor real que produce el importador de Mercantil Andina).
  if ("vigencyPeriod" in body) {
    if (!body.vigencyPeriod) body.vigencyPeriod = null;
    else if (!["anual", "semestral", "cuatrimestral", "mensual"].includes(body.vigencyPeriod))
      return c.json({ error: `Período de vigencia inválido: "${body.vigencyPeriod}"` }, 400);
  }
  // Normalize and validate nextRebillingDate — solo si se envía (edición parcial no la toca).
  if ("nextRebillingDate" in body) {
    if (!body.nextRebillingDate) body.nextRebillingDate = null;
    else if (!isValidCalendarDate(body.nextRebillingDate))
      return c.json({ error: `Próxima fecha de refacturación inválida: "${body.nextRebillingDate}"` }, 400);
  }
  // El recálculo automático de status por fecha nunca corre sobre una póliza
  // cancelada — ya se rechazó arriba cualquier `status` explícito en el body
  // para ese caso, pero sin este guard este bloque igual recalcularía y
  // pisaría el status con "activa"/"vencida"/"por_vencer" (vía `!body.status`)
  // al editar cualquier otro campo (ej. solo `notes`), "rehabilitando"
  // silenciosamente la póliza sin pasar por ningún endpoint de rehabilitación.
  if (current.status !== "cancelada") {
    const today = toArgentinaCalendarDay();
    const daysToEnd = Math.ceil(
      (new Date(body.endDate).getTime() - new Date(today).getTime()) / (1000 * 60 * 60 * 24)
    );
    if (!body.status || body.status === "activa" || body.status === "por_vencer" || body.status === "vencida") {
      if (daysToEnd < 0) body.status = "vencida";
      else if (daysToEnd <= 30) body.status = "por_vencer";
      else body.status = "activa";
    }
  }
  body.updatedAt = new Date();
  const [policy] = await db
    .update(policies)
    .set(body)
    .where(eq(policies.id, id))
    .returning();
  return c.json(policy, 200);
}));

app.delete("/policies/:id", requireAuth(async (c: any) => {
  const id = Number(c.req.param("id"));
  if (!Number.isInteger(id) || id <= 0) {
    return c.json({ error: "ID de póliza inválido." }, 400);
  }

  const existing = await db.select({ id: policies.id }).from(policies).where(eq(policies.id, id)).get();
  if (!existing) return c.json({ error: "La póliza ya no existe" }, 404);

  const BLOCK_MSG = "No se puede eliminar la póliza porque tiene pagos, cuotas pagadas o rendidas, rendiciones, siniestros o envíos asociados.";

  // Obtener ids de cuotas para checks transitivos
  const instRows = await db.select({ id: policyInstallments.id }).from(policyInstallments)
    .where(eq(policyInstallments.policyId, id)).all();
  const installmentIds = instRows.map(r => r.id);

  // Pagos directos por policyId
  const directPay = await db.select({ id: payments.id }).from(payments)
    .where(eq(payments.policyId, id)).get();
  if (directPay) return c.json({ error: BLOCK_MSG }, 409);

  // Cuotas pagadas o rendidas
  const pagada = await db.select({ id: policyInstallments.id }).from(policyInstallments)
    .where(and(eq(policyInstallments.policyId, id), eq(policyInstallments.status, "pagada"))).get();
  if (pagada) return c.json({ error: BLOCK_MSG }, 409);

  const rendered = await db.select({ id: policyInstallments.id }).from(policyInstallments)
    .where(and(eq(policyInstallments.policyId, id), eq(policyInstallments.rendered, 1))).get();
  if (rendered) return c.json({ error: BLOCK_MSG }, 409);

  if (installmentIds.length > 0) {
    // Pagos vinculados por installmentId
    const payByInst = await db.select({ id: payments.id }).from(payments)
      .where(inArray(payments.installmentId, installmentIds)).get();
    if (payByInst) return c.json({ error: BLOCK_MSG }, 409);

    // Remittance items source=installment
    const remByInst = await db.select({ id: remittanceItems.id }).from(remittanceItems)
      .where(and(eq(remittanceItems.source, "installment"), inArray(remittanceItems.sourceId, installmentIds))).get();
    if (remByInst) return c.json({ error: BLOCK_MSG }, 409);
  }

  // Siniestros
  const claim = await db.select({ id: claims.id }).from(claims)
    .where(eq(claims.policyId, id)).get();
  if (claim) return c.json({ error: BLOCK_MSG }, 409);

  // Envíos
  const delivery = await db.select({ id: deliveries.id }).from(deliveries)
    .where(eq(deliveries.policyId, id)).get();
  if (delivery) return c.json({ error: BLOCK_MSG }, 409);

  // Conteos para respuesta
  const [rebRows, persRows, vehRows] = await Promise.all([
    db.select({ id: rebillings.id }).from(rebillings).where(eq(rebillings.policyId, id)).all(),
    db.select({ id: policyInsuredPersons.id }).from(policyInsuredPersons).where(eq(policyInsuredPersons.policyId, id)).all(),
    db.select({ id: policyFleetVehicles.id }).from(policyFleetVehicles).where(eq(policyFleetVehicles.policyId, id)).all(),
  ]);

  try {
    await db.transaction(async (tx) => {
      if (installmentIds.length > 0)
        await tx.delete(policyInstallments).where(eq(policyInstallments.policyId, id));
      if (rebRows.length > 0)
        await tx.delete(rebillings).where(eq(rebillings.policyId, id));
      if (persRows.length > 0)
        await tx.delete(policyInsuredPersons).where(eq(policyInsuredPersons.policyId, id));
      if (vehRows.length > 0)
        await tx.delete(policyFleetVehicles).where(eq(policyFleetVehicles.policyId, id));
      await tx.delete(policies).where(eq(policies.id, id));
    });
    return c.json({
      ok: true,
      deleted: {
        installments: installmentIds.length,
        rebillings: rebRows.length,
        insuredPersons: persRows.length,
        fleetVehicles: vehRows.length,
      },
    });
  } catch (e: any) {
    console.error("[DELETE /policies/:id]", e?.message, e);
    return c.json({ error: "No se pudo eliminar la póliza." }, 500);
  }
}));

// ─── ANULACIÓN MANUAL DE PÓLIZAS ───────────────────────────────────────────────
// La póliza NUNCA se borra: status pasa a "cancelada" (mismo valor que ya
// escriben los importadores), conservando todo su historial. Solo las cuotas
// pendientes/vencidas con dueDate >= effectiveDate dejan de ser exigibles
// (status="no_exigible") — pagadas, rendidas, y deuda anterior a effectiveDate
// nunca se tocan. Sin rehabilitación en esta versión (ver diagnóstico).
// Ver src/lib/policies/cancellation.ts para el detalle de cada validación.

async function countPendingPaymentsToRender(policyId: number, installmentIds: number[]): Promise<number> {
  const orConditions = installmentIds.length > 0
    ? or(eq(payments.policyId, policyId), inArray(payments.installmentId, installmentIds))
    : eq(payments.policyId, policyId);
  const rows = await db.select({ id: payments.id }).from(payments)
    .where(and(orConditions, eq(payments.rendered, 0), eq(payments.status, "confirmado")))
    .all();
  return rows.length;
}

// POST /api/policies/:id/cancel/preview — solo lectura, no escribe nada.
// Muestra exactamente lo que haría POST /cancel con la misma effectiveDate,
// para que la UI pueda mostrar un resumen antes de pedir confirmación.
app.post("/policies/:id/cancel/preview", requireAuth(async (c: any) => {
  const id = Number(c.req.param("id"));
  if (!Number.isInteger(id) || id <= 0) {
    return c.json({ error: "ID de póliza inválido." }, 400);
  }
  const policy = await db.select().from(policies).where(eq(policies.id, id)).get();
  if (!policy) return c.json({ error: "La póliza no existe." }, 404);

  const body = await c.req.json();

  try {
    validateCancellationEffectiveDate(body.effectiveDate, { startDate: policy.startDate, endDate: policy.endDate });
  } catch (e: any) {
    if (e instanceof PolicyCancellationValidationError) return c.json({ error: e.message }, 400);
    throw e;
  }

  const installmentRows = await db.select({
    id: policyInstallments.id, dueDate: policyInstallments.dueDate,
    status: policyInstallments.status, rendered: policyInstallments.rendered,
  }).from(policyInstallments).where(eq(policyInstallments.policyId, id)).all();

  const classification = classifyInstallmentsForCancellation(installmentRows as InstallmentForCancellation[], body.effectiveDate);
  const pendingPaymentsToRender = await countPendingPaymentsToRender(id, installmentRows.map((i) => i.id));

  return c.json({
    policy,
    effectiveDate: body.effectiveDate,
    installments: {
      paidUnchanged: classification.paidUnchanged.length,
      renderedUnchanged: classification.renderedUnchanged.length,
      priorDebtUnchanged: classification.priorDebtUnchanged.length,
      markedNonCollectible: classification.futureNonCollectible.length,
    },
    pendingPaymentsToRender,
  }, 200);
}));

// POST /api/policies/:id/cancel — anulación real, transaccional.
app.post("/policies/:id/cancel", requireAuth(async (c: any) => {
  const user = c.get("user");
  const id = Number(c.req.param("id"));
  if (!Number.isInteger(id) || id <= 0) {
    return c.json({ error: "ID de póliza inválido." }, 400);
  }

  const body = await c.req.json();
  if (!body.reason || typeof body.reason !== "string" || !body.reason.trim()) {
    return c.json({ error: "El motivo de la anulación es obligatorio." }, 400);
  }
  const reason = body.reason.trim();
  const notes = typeof body.notes === "string" && body.notes.trim() ? body.notes.trim() : null;

  // Chequeo previo (fuera de la transacción): informativo, para devolver
  // 404/409/400 rápido sin abrir una transacción de escritura. La única
  // autorización real es la re-lectura dentro de la transacción, más abajo
  // (mismo patrón que /installments/rebuild-check vs. /rebuild).
  const precheck = await db.select().from(policies).where(eq(policies.id, id)).get();
  if (!precheck) return c.json({ error: "La póliza no existe." }, 404);

  const stateCheck = validatePolicyCancellationState(precheck.status);
  if (!stateCheck.valid) return c.json({ error: stateCheck.errorMessage }, 409);

  try {
    validateCancellationEffectiveDate(body.effectiveDate, { startDate: precheck.startDate, endDate: precheck.endDate });
  } catch (e: any) {
    if (e instanceof PolicyCancellationValidationError) return c.json({ error: e.message }, 400);
    throw e;
  }

  try {
    const result = await db.transaction(async (tx) => {
      // 1-2. Releer dentro de la transacción y validar que no se canceló
      // concurrentemente entre el precheck y acá.
      const current = await tx.select().from(policies).where(eq(policies.id, id)).get();
      if (!current) throw new PolicyCancellationValidationError("La póliza no existe.");
      const txStateCheck = validatePolicyCancellationState(current.status);
      if (!txStateCheck.valid) throw new PolicyAlreadyCancelledError(txStateCheck.errorMessage!);

      // 3. Cargar todas las cuotas de la póliza.
      const installmentRows = await tx.select({
        id: policyInstallments.id, dueDate: policyInstallments.dueDate,
        status: policyInstallments.status, rendered: policyInstallments.rendered,
      }).from(policyInstallments).where(eq(policyInstallments.policyId, id)).all();

      // 4. Clasificar.
      const classification = classifyInstallmentsForCancellation(installmentRows as InstallmentForCancellation[], body.effectiveDate);

      // 5. Actualizar policies.
      const now = new Date();
      await tx.update(policies).set({
        status: "cancelada",
        cancelledAt: now,
        cancellationEffectiveDate: body.effectiveDate,
        cancellationReason: reason,
        cancellationNotes: notes,
        notes: appendCancellationNote(current.notes, reason, notes),
        cancelledBy: user.id,
        cancellationSource: "manual",
        updatedAt: now,
      }).where(eq(policies.id, id));

      // 6. Actualizar únicamente las cuotas futuras no cobrables. 7. Todo lo
      // demás (pagadas, rendidas, deuda anterior, payments, rendiciones,
      // rebillings, siniestros, tareas) queda intacto — no se toca acá.
      const nonCollectibleIds = classification.futureNonCollectible.map((i) => i.id);
      if (nonCollectibleIds.length > 0) {
        await tx.update(policyInstallments).set({ status: "no_exigible" })
          .where(inArray(policyInstallments.id, nonCollectibleIds));
      }

      return { classification, installmentIds: installmentRows.map((i) => i.id) };
    });

    const updatedPolicy = await db.select().from(policies).where(eq(policies.id, id)).get();
    const pendingPaymentsToRender = await countPendingPaymentsToRender(id, result.installmentIds);

    return c.json({
      policy: updatedPolicy,
      effectiveDate: body.effectiveDate,
      installments: {
        paidUnchanged: result.classification.paidUnchanged.length,
        renderedUnchanged: result.classification.renderedUnchanged.length,
        priorDebtUnchanged: result.classification.priorDebtUnchanged.length,
        markedNonCollectible: result.classification.futureNonCollectible.length,
      },
      pendingPaymentsToRender,
    }, 200);
  } catch (e: any) {
    if (e instanceof PolicyAlreadyCancelledError) return c.json({ error: e.message }, 409);
    if (e instanceof PolicyCancellationValidationError) return c.json({ error: e.message }, 404);
    console.error("[POST /policies/:id/cancel]", e?.message, e);
    return c.json({ error: "No se pudo anular la póliza." }, 500);
  }
}));

// ─── DASHBOARD STATS ──────────────────────────────────────────────────────────
app.get("/stats", requireAuth(async (c: any) => {
  const allPolicies = await db
    .select({ policy: policies, company: companies })
    .from(policies)
    .leftJoin(companies, eq(policies.companyId, companies.id))
    .where(isNull(policies.parentPolicyId))
    .all();
  // Conteos por estado efectivo (por fecha final, día de Argentina); cancelada
  // y renovada se cuentan tal cual están guardadas.
  const statsToday = toArgentinaCalendarDay();
  const effOf = (p: (typeof allPolicies)[number]) => effectivePolicyStatus(p.policy.status, p.policy.endDate, statsToday);
  const activas = allPolicies.filter((p) => effOf(p) === "activa").length;
  const vencidas = allPolicies.filter((p) => effOf(p) === "vencida").length;
  const porVencer = allPolicies.filter((p) => effOf(p) === "por_vencer").length;
  const canceladas = allPolicies.filter((p) => p.policy.status === "cancelada").length;
  const vigentes = allPolicies.filter((p) => effOf(p) === "activa" || effOf(p) === "por_vencer");
  const total = vigentes.length;
  const byType: Record<string, number> = {};
  for (const p of vigentes) {
    const t = p.policy.type || "otro";
    byType[t] = (byType[t] || 0) + 1;
  }
  const byCompany: Record<string, { count: number; premium: number }> = {};
  for (const p of vigentes) {
    const cname = p.company?.name || "Sin compañía";
    if (!byCompany[cname]) byCompany[cname] = { count: 0, premium: 0 };
    byCompany[cname].count++;
    byCompany[cname].premium += p.policy.premium || 0;
  }
  const totalPremium = vigentes.reduce((s, p) => s + (p.policy.premium || 0), 0);
  const today = toArgentinaCalendarDay();
  // in30 = today + 30 días calendario (aritmética UTC pura, ver
  // addCalendarDays) — nunca Date.now()+30d.toISOString(), que mezclaría el
  // día de Argentina (today) con un cálculo en UTC real, corriendo el rango
  // en la ventana 21:00–23:59 Arg.
  const in30 = addCalendarDays(today, 30);
  const upcoming = allPolicies.filter((p) => p.policy.endDate >= today && p.policy.endDate <= in30).length;
  return c.json({ total, activas, vencidas, porVencer, canceladas, byType, byCompany, totalPremium, upcoming }, 200);
}));

// ─── BULK IMPORT ──────────────────────────────────────────────────────────────
app.post("/policies/import", requireAuth(async (c: any) => {
  const user = c.get("user");
  const body = await c.req.json();
  const rows: any[] = body.rows || [];
  if (!rows.length) return c.json({ error: "Sin filas" }, 400);
  const results = { imported: 0, skipped: 0, errors: [] as string[] };
  for (const row of rows) {
    try {
      let companyId: number | null = null;
      if (row.company) {
        const existing = await db.select().from(companies).where(eq(companies.name, row.company)).get();
        if (existing) {
          companyId = existing.id;
        } else {
          const [nc] = await db.insert(companies).values({ name: row.company }).returning({ id: companies.id });
          companyId = nc.id;
        }
      }
      let insuredId: number | null = null;
      if (row.insured) {
        const existing = await db.select().from(insureds).where(eq(insureds.name, row.insured)).get();
        if (existing) {
          insuredId = existing.id;
        } else {
          const [ni] = await db
            .insert(insureds)
            .values({ name: row.insured, dni: row.dni || null, phone: row.phone || null, email: row.email || null })
            .returning({ id: insureds.id });
          insuredId = ni.id;
        }
      }
      if (!companyId || !insuredId || !row.policyNumber || !row.startDate || !row.endDate) {
        results.skipped++;
        results.errors.push(`Fila ${results.imported + results.skipped}: datos incompletos`);
        continue;
      }
      const today = toArgentinaCalendarDay();
      const daysToEnd = Math.ceil(
        (new Date(row.endDate).getTime() - new Date(today).getTime()) / (1000 * 60 * 60 * 24)
      );
      let status = "activa";
      if (daysToEnd < 0) status = "vencida";
      else if (daysToEnd <= 30) status = "por_vencer";
      const normalizedType = serverNormalizeType(row.type || "automotor");
      const isMoto = normalizedType === "motovehiculo";
      await db.insert(policies).values({
        policyNumber: String(row.policyNumber),
        type: normalizedType,
        status,
        companyId,
        insuredId,
        premium: row.premium ? Number(row.premium) : null,
        sumInsured: row.sumInsured ? Number(row.sumInsured) : null,
        startDate: row.startDate,
        endDate: row.endDate,
        notes: row.notes || null,
        vehicleBrand: isMoto ? null : row.vehicleBrand || null,
        vehicleModel: isMoto ? null : row.vehicleModel || null,
        vehicleYear: isMoto ? null : row.vehicleYear ? Number(row.vehicleYear) : null,
        vehiclePlate: isMoto ? null : row.vehiclePlate || null,
        motoBrand: isMoto ? row.vehicleBrand || null : null,
        motoModel: isMoto ? row.vehicleModel || null : null,
        motoYear: isMoto ? (row.vehicleYear ? Number(row.vehicleYear) : null) : null,
        motoPlate: isMoto ? row.vehiclePlate || null : null,
        motoEngine: row.motoEngine || null,
        coverageType: row.coverageType || null,
        monthlyFee: row.monthlyFee ? Number(row.monthlyFee) : null,
        deductible: row.deductible ? Number(row.deductible) : null,
        billingCycle: row.billingCycle || null,
        installments: row.installments ? Number(row.installments) : null,
        vigencyPeriod: row.vigencyPeriod || "anual",
        propertyAddress: row.propertyAddress || null,
        businessName: row.businessName || null,
        businessActivity: row.businessActivity || null,
        isRebilling: row.isRebilling ? 1 : 0,
        createdBy: user.id,
      });
      results.imported++;
    } catch (e: any) {
      results.skipped++;
      results.errors.push(`Error en fila: ${e.message}`);
    }
  }
  return c.json(results, 200);
}));

// ─── POLICY INSURED PERSONS ──────────────────────────────────────────────────
app.get("/policies/:id/insured-persons", requireAuth(async (c: any) => {
  const policyId = Number(c.req.param("id"));
  const list = await db.select().from(policyInsuredPersons)
    .where(eq(policyInsuredPersons.policyId, policyId))
    .orderBy(asc(policyInsuredPersons.createdAt));
  return c.json(list, 200);
}));

app.post("/policies/:id/insured-persons", requireAuth(async (c: any) => {
  const policyId = Number(c.req.param("id"));
  const body = await c.req.json();
  const [row] = await db.insert(policyInsuredPersons).values({
    policyId,
    name: body.name,
    dni: body.dni || null,
    birthDate: body.birthDate || null,
    relationship: body.relationship || null,
    phone: body.phone || null,
    email: body.email || null,
    notes: body.notes || null,
  }).returning();
  return c.json(row, 201);
}));

app.put("/policies/:id/insured-persons/:personId", requireAuth(async (c: any) => {
  const personId = Number(c.req.param("personId"));
  const body = await c.req.json();
  const update: any = {};
  if ("name" in body) update.name = body.name;
  if ("dni" in body) update.dni = body.dni || null;
  if ("birthDate" in body) update.birthDate = body.birthDate || null;
  if ("relationship" in body) update.relationship = body.relationship || null;
  if ("phone" in body) update.phone = body.phone || null;
  if ("email" in body) update.email = body.email || null;
  if ("notes" in body) update.notes = body.notes || null;
  const [row] = await db.update(policyInsuredPersons).set(update)
    .where(eq(policyInsuredPersons.id, personId)).returning();
  return c.json(row, 200);
}));

app.delete("/policies/:id/insured-persons/:personId", requireAuth(async (c: any) => {
  const personId = Number(c.req.param("personId"));
  await db.delete(policyInsuredPersons).where(eq(policyInsuredPersons.id, personId));
  return c.json({ ok: true }, 200);
}));

// ─── FLEET VEHICLES ──────────────────────────────────────────────────────────
app.get("/policies/:id/fleet-vehicles", requireAuth(async (c: any) => {
  const policyId = Number(c.req.param("id"));
  const list = await db.select().from(policyFleetVehicles)
    .where(eq(policyFleetVehicles.policyId, policyId))
    .orderBy(asc(policyFleetVehicles.createdAt));
  return c.json(list);
}));

app.post("/policies/:id/fleet-vehicles", requireAuth(async (c: any) => {
  const policyId = Number(c.req.param("id"));
  const body = await c.req.json();
  const [row] = await db.insert(policyFleetVehicles).values({
    policyId,
    brand: body.brand || null,
    model: body.model || null,
    year: body.year ? Number(body.year) : null,
    plate: body.plate || null,
    chasis: body.chasis || null,
    engine: body.engine || null,
    color: body.color || null,
    sumInsured: body.sumInsured ? Number(body.sumInsured) : null,
    notes: body.notes || null,
  }).returning();
  return c.json(row, 201);
}));

app.put("/policies/:id/fleet-vehicles/:vehicleId", requireAuth(async (c: any) => {
  const vehicleId = Number(c.req.param("vehicleId"));
  const body = await c.req.json();
  const update: any = {};
  if (body.brand !== undefined) update.brand = body.brand;
  if (body.model !== undefined) update.model = body.model;
  if (body.year !== undefined) update.year = body.year ? Number(body.year) : null;
  if (body.plate !== undefined) update.plate = body.plate;
  if (body.chasis !== undefined) update.chasis = body.chasis;
  if (body.engine !== undefined) update.engine = body.engine;
  if (body.color !== undefined) update.color = body.color;
  if (body.sumInsured !== undefined) update.sumInsured = body.sumInsured ? Number(body.sumInsured) : null;
  if (body.notes !== undefined) update.notes = body.notes;
  const [row] = await db.update(policyFleetVehicles).set(update)
    .where(eq(policyFleetVehicles.id, vehicleId)).returning();
  return c.json(row);
}));

app.delete("/policies/:id/fleet-vehicles/:vehicleId", requireAuth(async (c: any) => {
  const vehicleId = Number(c.req.param("vehicleId"));
  await db.delete(policyFleetVehicles).where(eq(policyFleetVehicles.id, vehicleId));
  return c.json({ ok: true }, 200);
}));

// ─── PAYMENTS ────────────────────────────────────────────────────────────────
app.get("/payments", requireAuth(async (c: any) => {
  const { policyId, method, status, from, to } = c.req.query();
  let results = await db
    .select({ payment: payments, policy: policies, insured: insureds, company: companies, installment: policyInstallments })
    .from(payments)
    .leftJoin(policies, eq(payments.policyId, policies.id))
    .leftJoin(insureds, eq(policies.insuredId, insureds.id))
    .leftJoin(companies, eq(policies.companyId, companies.id))
    .leftJoin(policyInstallments, eq(payments.installmentId, policyInstallments.id))
    .orderBy(desc(payments.createdAt))
    .all();
  if (policyId) results = results.filter((r) => r.payment.policyId === Number(policyId));
  if (status) results = results.filter((r) => r.payment.status === status);
  if (from) results = results.filter((r) => r.payment.paymentDate >= from);
  if (to) results = results.filter((r) => r.payment.paymentDate <= to);

  // Migración 0034 (rediseño Pago de contado): los hijos de un cobro de
  // período de contado (payments.batchId de una fila en cash_period_payments)
  // NUNCA se muestran como filas propias — cada hijo guarda el importe
  // NOMINAL COMPLETO de su cuota (trazabilidad hacia la cuota real), así que
  // listarlos tal cual los mostraría 4 veces (una por cuota) en vez de UNA
  // sola vez por el importe contado real. Se colapsan acá en una única fila
  // sintética por batch — importe = cashAmountCents (el contractual real,
  // nunca la suma nominal) y método = el/los medio(s) REAL(es) de
  // payment_batch_splits, nunca el literal "contado" que guardan los hijos
  // (esa es la modalidad comercial, no un instrumento — misma distinción que
  // ya hace este archivo para "lote"/"combinado").
  const batchIdsPresent = [...new Set(results.map((r) => r.payment.batchId).filter((id): id is number => id != null))];
  const cashPeriodRows = batchIdsPresent.length > 0
    ? await db.select().from(cashPeriodPayments).where(inArray(cashPeriodPayments.paymentBatchId, batchIdsPresent)).all()
    : [];
  const cashPeriodByBatchId = new Map(cashPeriodRows.map((r) => [r.paymentBatchId, r]));

  // Tipo propio (no typeof results): una fila sintética de contado nunca
  // tiene un payments.id ni installmentId real (colapsa varias cuotas — ver
  // comentario más abajo), así que payment.id/installmentId son SIEMPRE
  // null acá, nunca `number` como en una fila real — este tipo lo refleja
  // con precisión en vez de forzar la forma de una fila real.
  type CashPeriodSyntheticRow = Omit<(typeof results)[number], "payment"> & {
    payment: Omit<(typeof results)[number]["payment"], "id" | "installmentId"> & {
      id: null;
      installmentId: null;
      hasSurcharge: boolean;
      surchargeAmount: number | null;
      hasChecks: boolean;
      splits: { method: string; amountCents: number; notes: string | null }[];
      isCashPeriodPayment: true;
      concept: string;
      cashPeriodPayment: {
        rebillingId: number | null;
        nominalAmountCents: number;
        cashAmountCents: number;
        discountAmountCents: number;
      };
    };
  };
  let cashPeriodSyntheticRows: CashPeriodSyntheticRow[] = [];
  if (cashPeriodByBatchId.size > 0) {
    const cashPeriodBatchIds = [...cashPeriodByBatchId.keys()];
    const batchRows = await db.select().from(paymentBatches).where(inArray(paymentBatches.id, cashPeriodBatchIds)).all();
    const batchById = new Map(batchRows.map((b) => [b.id, b]));

    const batchSplitRows = await db.select().from(paymentBatchSplits).where(inArray(paymentBatchSplits.batchId, cashPeriodBatchIds)).all();
    const splitsByBatchId = new Map<number, { method: string; amountCents: number; notes: string | null }[]>();
    for (const s of batchSplitRows) {
      const arr = splitsByBatchId.get(s.batchId) ?? [];
      arr.push({ method: s.method, amountCents: s.amountCents, notes: s.notes });
      splitsByBatchId.set(s.batchId, arr);
    }

    const batchSplitIds = batchSplitRows.map((s) => s.id);
    const batchChecksSet = new Set<number>();
    if (batchSplitIds.length > 0) {
      const splitIdToBatchId = new Map(batchSplitRows.map((s) => [s.id, s.batchId]));
      const checkRows = await db.select({ batchSplitId: receivedChecks.batchSplitId })
        .from(receivedChecks).where(inArray(receivedChecks.batchSplitId, batchSplitIds)).all();
      for (const chk of checkRows) {
        if (chk.batchSplitId == null) continue;
        const bId = splitIdToBatchId.get(chk.batchSplitId);
        if (bId != null) batchChecksSet.add(bId);
      }
    }

    // Representante (policy/insured/company) de cada contado — cualquiera de
    // SUS hijos sirve (cash_period_payment_id, Migración 0037), todos
    // comparten policyId. Nunca un hijo común de un lote mixto.
    const representativeByBatchId = new Map<number, (typeof results)[number]>();
    for (const r of results) {
      if (r.payment.batchId != null && r.payment.cashPeriodPaymentId != null && !representativeByBatchId.has(r.payment.batchId)) {
        representativeByBatchId.set(r.payment.batchId, r);
      }
    }
    // Lote mixto (Migración 0037): sus medios reales pagan el contado Y
    // otras cuotas — no se pueden atribuir al contado. La fila del contado
    // se muestra entonces como cualquier hijo de lote ("lote"), sin splits.
    const mixedBatchIds = new Set<number>();
    const cashPeriodChildFlags = await db.select({ batchId: payments.batchId, cashPeriodPaymentId: payments.cashPeriodPaymentId })
      .from(payments).where(inArray(payments.batchId, cashPeriodBatchIds)).all();
    const flagsByBatchId = new Map<number, { cashPeriodPaymentId: number | null }[]>();
    for (const f of cashPeriodChildFlags) {
      if (f.batchId == null) continue;
      const arr = flagsByBatchId.get(f.batchId) ?? [];
      arr.push({ cashPeriodPaymentId: f.cashPeriodPaymentId });
      flagsByBatchId.set(f.batchId, arr);
    }
    for (const [bId, flags] of flagsByBatchId) if (isMixedCashPeriodBatch(flags)) mixedBatchIds.add(bId);

    cashPeriodSyntheticRows = [...cashPeriodByBatchId.entries()].flatMap(([batchId, cashPeriodPayment]) => {
      const rep = representativeByBatchId.get(batchId);
      const batch = batchById.get(batchId);
      if (!rep || !batch) return []; // defensivo — no debería pasar (integridad referencial)
      const splits = splitsByBatchId.get(batchId) ?? [];
      // Un cobro de contado confirmado SIEMPRE se crea con al menos un medio
      // real en payment_batch_splits (ver POST /payment-batches/cash-period-payment)
      // — 0 splits acá es la misma categoría de "no debería pasar" que
      // !rep || !batch de arriba, nunca un caso legítimo de "sin método".
      if (splits.length === 0) return [];
      const mixed = mixedBatchIds.has(batchId);
      const resolvedMethod = mixed ? "lote" : splits.length === 1 ? splits[0]!.method : "combinado";
      return [{
        policy: rep.policy, insured: rep.insured, company: rep.company, installment: null,
        payment: {
          // Fila sintética: NO es un payments.id real — nunca editable ni
          // eliminable como pago individual (backend ya rechaza tocar un
          // hijo de batch por separado en PUT/DELETE /payments/:id; acá
          // además se le quita el id real para que el frontend nunca lo
          // ofrezca como si fuera un pago suelto).
          id: null,
          batchId,
          cashPeriodPaymentId: cashPeriodPayment.id,
          policyId: rep.payment.policyId,
          // manualPayer/manualPolicyNumber/manualCompany: exclusivos de la
          // imputación manual sin póliza — un cobro de contado SIEMPRE está
          // vinculado a una póliza real (rep.policy), nunca aplica.
          manualPayer: null,
          manualPolicyNumber: null,
          manualCompany: null,
          amount: cashPeriodPayment.cashAmountCents / 100,
          paymentMethod: resolvedMethod,
          paymentDate: batch.paymentDate,
          // periodMonth: es un dato de imputación de payments STANDALONE
          // (mes contable de una cuota puntual) — un cobro de contado cubre
          // TODO el período de una vez por menos que la suma de cuotas;
          // no hay un único mes al que asignarlo, así que no aplica.
          periodMonth: null,
          status: cashPeriodPayment.status,
          // El período se rinde como UN SOLO instrumento (ver comentario de
          // cash_period_payments en schema.ts) — nunca por cuota individual
          // como un payment standalone. Se expone acá con el mismo nombre de
          // campo que cualquier otro payment (rendered/renderedAt) para que
          // los filtros existentes de Cobranzas ("pendiente de
          // rendir"/"rendidos") sigan funcionando sin lógica nueva — valores
          // reales de cash_period_payments, nunca null (si el período está
          // rendido, esta fila también debe reflejarlo).
          rendered: cashPeriodPayment.rendered,
          renderedAt: cashPeriodPayment.renderedAt,
          // installmentId: el período colapsa VARIAS cuotas en una sola fila
          // (ver comentario de arriba) — no hay una cuota individual a la que
          // apunte esta fila sintética, a diferencia de cada payment hijo
          // real (que sí guarda su installmentId propio, nunca perdido).
          installmentId: null,
          dueDate: null,
          // createdBy: quién confirmó el cobro de contado — valor real de
          // cash_period_payments (mismo criterio que createdAt/rendered de
          // arriba), nunca null.
          createdBy: cashPeriodPayment.createdBy,
          createdAt: cashPeriodPayment.createdAt,
          notes: batch.notes,
          hasSurcharge: false,
          surchargeAmount: null,
          hasChecks: batchChecksSet.has(batchId),
          splits: mixed ? [] : splits,
          isCashPeriodPayment: true,
          concept: "Pago de contado",
          cashPeriodPayment: {
            rebillingId: cashPeriodPayment.rebillingId,
            nominalAmountCents: cashPeriodPayment.nominalAmountCents,
            cashAmountCents: cashPeriodPayment.cashAmountCents,
            discountAmountCents: cashPeriodPayment.discountAmountCents,
          },
        },
      }];
    });

    // Solo se ocultan las cuotas del contado; las cuotas comunes de un lote
    // mixto siguen siendo filas propias, igual que en cualquier lote.
    results = results.filter((r) => r.payment.cashPeriodPaymentId == null);
  }

  const paymentIds = results.map(r => r.payment.id);
  // paymentId → importe guardado del recargo (cash_entries.amount), ver GET /remittances/pending.
  const surchargeAmountByPaymentId = new Map<number, number>();
  const splitsByPayment = new Map<number, { method: string; amountCents: number; notes: string | null }[]>();
  const paymentIdsWithChecks = new Set<number>();
  if (paymentIds.length > 0) {
    const sRows = await db.select({ paymentId: cashEntries.paymentId, amount: cashEntries.amount })
      .from(cashEntries)
      .where(and(inArray(cashEntries.paymentId, paymentIds), eq(cashEntries.entryType, "pronto_pago_surcharge")))
      .all();
    for (const s of sRows) { if (s.paymentId != null) surchargeAmountByPaymentId.set(s.paymentId, s.amount); }

    // Etapa 3A: splits solo de forma aditiva — no reemplaza amount/paymentMethod.
    const splitRows = await db.select({
      id: paymentSplits.id, paymentId: paymentSplits.paymentId, method: paymentSplits.method,
      amountCents: paymentSplits.amountCents, notes: paymentSplits.notes,
    }).from(paymentSplits).where(inArray(paymentSplits.paymentId, paymentIds))
      .orderBy(asc(paymentSplits.id)).all();
    for (const s of splitRows) {
      const arr = splitsByPayment.get(s.paymentId) ?? [];
      arr.push({ method: s.method, amountCents: s.amountCents, notes: s.notes });
      splitsByPayment.set(s.paymentId, arr);
    }

    // Migración 0028: hasChecks — la UI lo usa para no ofrecer "Eliminar"
    // (DELETE ya lo rechaza con 409, pero mostrar el botón como si fuera una
    // acción normal es confuso) y en cambio ofrecer "Anular pago" para
    // pagos con cheques reales asociados.
    const splitIds = splitRows.map((s) => s.id);
    if (splitIds.length > 0) {
      const splitIdToPaymentId = new Map(splitRows.map((s) => [s.id, s.paymentId]));
      const checkRows = await db.select({ paymentSplitId: receivedChecks.paymentSplitId })
        .from(receivedChecks).where(inArray(receivedChecks.paymentSplitId, splitIds)).all();
      for (const chk of checkRows) {
        if (chk.paymentSplitId == null) continue;
        const pId = splitIdToPaymentId.get(chk.paymentSplitId);
        if (pId != null) paymentIdsWithChecks.add(pId);
      }
    }
  }
  // Pago individual con saldo (POST /payments/account-funded): hijo único de
  // un lote con titular, identificado por la fila de idempotencia de ese
  // endpoint (nunca por texto libre). Sus medios reales viven en
  // payment_batch_splits — se exponen como `splits` del pago, junto con el
  // resumen de cuenta corriente (accountFunding).
  const individualFundingByBatchId = await loadIndividualAccountFundingSummaries(
    db, results.map((r) => r.payment.batchId).filter((id): id is number => id != null)
  );
  const individualSplitsOf = (r: (typeof results)[number]) =>
    r.payment.batchId != null ? individualFundingByBatchId.get(r.payment.batchId)?.splits : undefined;

  // Etapa 3B: el filtro `method` matchea si CUALQUIER split del payment usa
  // ese método — payments.paymentMethod puede valer "combinado" y no
  // representa ningún método real por sí solo. Se filtra recién acá (con los
  // splits ya cargados en el query de arriba) para no hacer N+1 consultas.
  if (method) {
    results = results.filter((r) => (individualSplitsOf(r) ?? splitsByPayment.get(r.payment.id) ?? []).some((s) => s.method === method));
    // Los hijos de contado nunca tienen payment_splits propios (sus medios
    // reales viven en payment_batch_splits, ya resueltos en `splits` de la
    // fila sintética) — se filtra por ahí, nunca por r.payment.paymentMethod.
    cashPeriodSyntheticRows = cashPeriodSyntheticRows.filter((r: any) =>
      (r.payment.splits as { method: string }[]).some((s) => s.method === method)
    );
  }
  const combined = [
    ...results.map(r => {
      const funding = r.payment.batchId != null ? individualFundingByBatchId.get(r.payment.batchId) : undefined;
      const base = {
        ...r.payment,
        hasSurcharge: surchargeAmountByPaymentId.has(r.payment.id),
        surchargeAmount: surchargeAmountByPaymentId.get(r.payment.id) ?? null,
        hasChecks: paymentIdsWithChecks.has(r.payment.id),
        dueDate: (r.installment?.dueDate ?? r.payment.dueDate ?? null) as string | null,
        splits: splitsByPayment.get(r.payment.id) ?? [],
      };
      if (!funding) return { ...r, payment: base };
      const { splits: fundingSplits, hasChecks: fundingHasChecks, ...accountFunding } = funding;
      return {
        ...r,
        payment: {
          ...base,
          // Solo presentación (la fila real conserva paymentMethod="lote"):
          // método real del cobro, o "saldo_a_favor" si no hubo medio real.
          paymentMethod: fundingSplits.length === 0 ? "saldo_a_favor" : fundingSplits.length === 1 ? fundingSplits[0]!.method : "combinado",
          notes: funding.notes,
          hasChecks: fundingHasChecks,
          splits: fundingSplits,
          accountFunding,
        },
      };
    }),
    ...cashPeriodSyntheticRows,
  ];
  // orderBy(desc(createdAt)) del query original se pierde al mezclar las
  // filas sintéticas (createdAt de cash_period_payments, no de payments) —
  // se reordena acá con el mismo criterio para que el listado siga viniendo
  // más nuevo primero sin importar si la fila es un pago suelto o un
  // período de contado colapsado.
  combined.sort((a: any, b: any) => {
    const bTime = b.payment.createdAt ? new Date(b.payment.createdAt).getTime() : 0;
    const aTime = a.payment.createdAt ? new Date(a.payment.createdAt).getTime() : 0;
    return bTime - aTime;
  });
  return c.json(combined, 200);
}));

app.post("/payments", requireAuth(async (c: any) => {
  const user = c.get("user");
  const body = await c.req.json();
  // El pago tradicional nunca aplica saldo, deuda ni titular — si llegan esos
  // campos se rechaza en vez de ignorarlos (el cliente creería que se usaron).
  const fundingFields = findAccountFundingFields(body);
  if (fundingFields.length > 0) {
    return c.json({
      error: `Este endpoint no admite financiación con saldo (${fundingFields.join(", ")}). Usá POST /payments/account-funded.`,
      code: "ACCOUNT_FUNDING_FIELDS_NOT_ALLOWED",
    }, 400);
  }
  const hasPolicyId = body.policyId != null && body.policyId !== "";
  const paymentStatus = body.status || "confirmado";
  const isConfirmed = paymentStatus === "confirmado";

  if (body.dueDate && !/^\d{4}-\d{2}-\d{2}$/.test(body.dueDate)) {
    return c.json({ error: "Formato de fecha de vencimiento inválido. Use YYYY-MM-DD." }, 400);
  }

  // Etapa 3A: todo payment nuevo tiene siempre >=1 payment_splits. El frontend
  // actual no envía `splits` — se arma internamente un único split desde
  // paymentMethod/amount, igual que antes.
  // Etapa 3B: se habilitan 2+ splits (medios combinados), con la restricción
  // de que todos deben pertenecer al mismo grupo (own vs. direct_company) —
  // ver classifySplitGroup. Mezclar ambos grupos se rechaza más abajo, antes
  // de cualquier escritura.
  const rawSplits = Array.isArray(body.splits) && body.splits.length > 0
    ? body.splits
    : [{ method: body.paymentMethod, amount: Number(body.amount), notes: null }];

  let normalizedSplits;
  try {
    normalizedSplits = validateAndNormalizeSplits({ paymentAmount: Number(body.amount), splits: rawSplits });
  } catch (e: any) {
    if (e instanceof SplitValidationError) return c.json({ error: e.message }, 400);
    throw e;
  }

  const splitGroup = classifySplitGroup(normalizedSplits.splits);
  if (splitGroup === "mixed") {
    return c.json({ error: "No se pueden combinar medios propios con pagos directos a la compañía en un mismo cobro." }, 400);
  }

  // Migración 0028: un split method="cheque" de un pago INDIVIDUAL puede
  // traer checks[] con la misma forma que ya acepta POST /payment-batches
  // (ver normalizeReceivedCheck/validateChecksMatchSplit en
  // lib/payments/received-checks.ts) — ningún otro método puede traer
  // cheques. Se valida entero antes de tocar la base, igual que el resto de
  // esta ruta.
  interface SplitWithChecks { method: string; amountCents: number; notes: string | null; checks: NormalizedReceivedCheck[] }
  let splitsWithChecks: SplitWithChecks[];
  try {
    splitsWithChecks = normalizedSplits.splits.map((split, i) => {
      const rawChecks = rawSplits[i]?.checks;
      if (split.method === "cheque") {
        if (!Array.isArray(rawChecks) || rawChecks.length === 0) {
          throw new ReceivedCheckValidationError(`El medio de pago cheque (ítem ${i + 1}) debe incluir al menos un cheque.`);
        }
        const checks = rawChecks.map((raw: any, j: number) => normalizeReceivedCheck(raw, `cheque ${j + 1} del ítem ${i + 1}`));
        const totalsCheck = validateChecksMatchSplit(checks, split.amountCents);
        if (!totalsCheck.valid) throw new ReceivedCheckValidationError(totalsCheck.errorMessage!);
        return { ...split, checks };
      }
      if (Array.isArray(rawChecks) && rawChecks.length > 0) {
        throw new ReceivedCheckValidationError(`El ítem ${i + 1} (${split.method}) no puede incluir cheques.`);
      }
      return { ...split, checks: [] };
    });
  } catch (e: any) {
    if (e instanceof ReceivedCheckValidationError) return c.json({ error: e.message }, 400);
    throw e;
  }

  // paymentMethod del padre: con un solo split, su método real (nunca el
  // body.paymentMethod crudo, garantiza por construcción que coincidan). Con
  // 2+ splits, "combinado" — un valor resumen solo para mostrar en UI/listas
  // legacy; ningún cálculo monetario por método debe leer este campo cuando
  // vale "combinado" (ver GET /payments, stats, Caja: todos suman por
  // payment_splits, no por payments.paymentMethod).
  const resolvedPaymentMethod = normalizedSplits.splits.length === 1
    ? normalizedSplits.splits[0]!.method
    : "combinado";

  // Resolve company/insured from DB (never trust frontend for surcharge decision)
  let resolvedCompany: string | null = null;
  let resolvedClient: string | null = null;
  let resolvedPolicyNumber: string | null = null;
  if (hasPolicyId) {
    const pRow = await db.select({
      companyName: companies.name,
      insuredName: insureds.name,
      policyNumber: policies.policyNumber,
    }).from(policies)
      .innerJoin(companies, eq(policies.companyId, companies.id))
      .innerJoin(insureds, eq(policies.insuredId, insureds.id))
      .where(eq(policies.id, Number(body.policyId))).get();
    // La póliza indicada tiene que existir (antes se aceptaba un policyId sin
    // fila real y el pago quedaba colgado de una póliza inexistente).
    if (!pRow) return c.json({ error: "La póliza indicada no existe." }, 404);
    resolvedCompany = pRow?.companyName ?? null;
    resolvedClient = pRow?.insuredName ?? null;
    resolvedPolicyNumber = pRow?.policyNumber ?? null;
  } else {
    resolvedCompany = body.manualCompany ?? null;
    resolvedClient = body.manualPayer ?? null;
    resolvedPolicyNumber = body.manualPolicyNumber ?? null;
  }

  // Etapa 3B: la calificación para Pronto Pago se decide por el GRUPO de
  // splits, no por payments.paymentMethod (que puede valer "combinado", un
  // string que no representa ningún método real). splitGroup ya está
  // garantizado no-mixed en este punto (se rechazó más arriba), así que
  // "own" significa "todos los splits son propios".
  const isRivadavia = resolvedCompany?.toLowerCase().includes("rivadavia") ?? false;
  const qualifiesForProntoPago = isRivadavia && splitGroup === "own" && isConfirmed;
  const shouldCreateSurcharge = qualifiesForProntoPago && body.applyProntoPagoSurcharge !== false;

  // La cuota indicada debe existir siempre que se envíe installmentId, sin
  // importar el status — una FK inválida no la rechaza la base (foreign_keys
  // no está activado acá), así que se valida a mano. Si también viene
  // policyId, deben pertenecer a la misma póliza (evita marcar por error la
  // cuota de otra póliza con un id equivocado).
  let installmentRow: { id: number; amount: number; policyId: number; status: string } | null = null;
  if (body.installmentId) {
    installmentRow = await db.select({
      id: policyInstallments.id, amount: policyInstallments.amount,
      policyId: policyInstallments.policyId, status: policyInstallments.status,
    }).from(policyInstallments).where(eq(policyInstallments.id, Number(body.installmentId))).get() ?? null;
    if (!installmentRow) return c.json({ error: "La cuota indicada no existe." }, 404);
    if (hasPolicyId && installmentRow.policyId !== Number(body.policyId)) {
      return c.json({ error: "La cuota indicada no pertenece a la póliza indicada." }, 400);
    }
    // Anulación manual de la póliza (POST /policies/:id/cancel): esta cuota
    // vence en o después de la fecha efectiva de anulación y ya no es
    // exigible. Se bloquea sin importar isConfirmed — ni siquiera un pago
    // "pendiente" tiene sentido sobre una cuota que la póliza ya no cubre.
    if (isInstallmentNonCollectible(installmentRow.status)) {
      return c.json({ error: "La cuota indicada no es exigible: la póliza fue anulada antes de su vencimiento." }, 409);
    }
    // Migración 0035: una cuota duplicada nunca es cobrable, sin importar
    // isConfirmed — mismo criterio que no_exigible arriba.
    if (isInstallmentDuplicate(installmentRow.status)) {
      return c.json({ error: "La cuota indicada es un duplicado invalidado — no corresponde imputar pagos sobre ella." }, 409);
    }
  }

  // Importe vs. cuota: solo aplica a pagos confirmados vinculados a una cuota.
  // No existe pago parcial todavía — el importe confirmado debe coincidir
  // exactamente en centavos con el importe de la cuota (ver diagnóstico:
  // el recargo Pronto Pago se modela aparte, en cashEntries, nunca se suma a
  // payments.amount — no hay excepción real que justifique aceptar un
  // importe distinto acá). Tampoco se acepta un segundo pago confirmado sobre
  // una cuota que ya está "pagada" — evita duplicar el cobro de una cuota.
  if (installmentRow && isConfirmed) {
    if (installmentRow.status === "pagada") {
      return c.json({ error: "La cuota indicada ya está pagada." }, 409);
    }
    const expectedCents = Math.round(installmentRow.amount * 100);
    if (normalizedSplits.totalCents !== expectedCents) {
      return c.json({
        error: `El importe del pago ($${(normalizedSplits.totalCents / 100).toFixed(2)}) no coincide con el importe de la cuota ($${(expectedCents / 100).toFixed(2)}). Los pagos parciales todavía no están habilitados.`,
      }, 400);
    }
  }

  // Regla única de cobrabilidad (misma que "Cobrar en lote"): se valida acá
  // para responder rápido y OTRA VEZ dentro de la transacción, porque la
  // cuota/póliza pudo cambiar entre la carga de la pantalla y este POST.
  // Solo para pagos confirmados (mismo criterio que el chequeo de importe y
  // de "ya pagada" de arriba): un pago anulado/pendiente no cobra la cuota;
  // si después se confirma, PUT /payments/:id aplica la misma regla.
  const collectInstallmentId = body.installmentId && isConfirmed ? Number(body.installmentId) : null;
  if (collectInstallmentId != null) {
    try {
      await assertInstallmentsCollectable(db, [collectInstallmentId], body.paymentDate);
    } catch (e: any) {
      if (e instanceof InstallmentNotCollectableError) {
        const r = installmentNotCollectableResponse(e);
        return c.json(r.body, r.status);
      }
      throw e;
    }
  }

  // Cobro de póliza SIN cuota (decisión 2026-11-03): la póliza tiene que
  // estar en posición cobrable para la fecha de pago — misma regla de
  // posición que decide las cuotas y el selector. Mismo criterio de alcance
  // que el de cuotas: solo pagos confirmados (PUT revalida si se confirma).
  const collectPolicyWithoutInstallmentId = hasPolicyId && !body.installmentId && isConfirmed ? Number(body.policyId) : null;
  if (collectPolicyWithoutInstallmentId != null) {
    try {
      await assertPoliciesCollectableForPayment(db, [collectPolicyWithoutInstallmentId], body.paymentDate);
    } catch (e: any) {
      if (e instanceof PolicyNotCollectableError) {
        const r = policyNotCollectableResponse(e);
        return c.json(r.body, r.status);
      }
      throw e;
    }
  }

  let payment: any;
  try {
  [payment] = await db.transaction(async (tx) => {
    const [p] = await tx.insert(payments).values({
      policyId: hasPolicyId ? Number(body.policyId) : null,
      installmentId: body.installmentId ? Number(body.installmentId) : null,
      manualPayer: body.manualPayer || null,
      manualPolicyNumber: body.manualPolicyNumber || null,
      manualCompany: body.manualCompany || null,
      amount: Number(body.amount),
      paymentMethod: resolvedPaymentMethod,
      paymentDate: body.paymentDate,
      periodMonth: body.periodMonth || null,
      notes: body.notes || null,
      status: paymentStatus,
      // dueDate: solo para pagos sin installment; con installment la fuente es policy_installments
      dueDate: body.installmentId ? null : (body.dueDate || null),
      createdBy: user.id,
    }).returning();

    // Revalidación transaccional (después del primer INSERT, mismo patrón que
    // el re-chequeo de carrera de POST /payment-batches): si la cuota dejó de
    // ser cobrable, el throw revierte también este insert.
    if (collectInstallmentId != null) {
      await assertInstallmentsCollectable(tx, [collectInstallmentId], body.paymentDate, { excludePaymentIds: [p!.id] });
    }
    if (collectPolicyWithoutInstallmentId != null) {
      await assertPoliciesCollectableForPayment(tx, [collectPolicyWithoutInstallmentId], body.paymentDate);
    }

    // Splits uno por uno (no bulk) porque un split cheque necesita su propio
    // id ya generado antes de poder insertar los cheques que cuelgan de él
    // (payment_split_id) — mismo criterio que POST /payment-batches.
    for (const s of splitsWithChecks) {
      const [insertedSplit] = await tx.insert(paymentSplits).values({
        paymentId: p.id, method: s.method, amountCents: s.amountCents, notes: s.notes,
      }).returning();

      if (s.checks.length > 0) {
        await tx.insert(receivedChecks).values(s.checks.map((chk) => ({
          paymentSplitId: insertedSplit!.id,
          checkNumber: chk.checkNumber,
          bankName: chk.bankName,
          bankCode: chk.bankCode,
          drawerName: chk.drawerName,
          drawerDocument: chk.drawerDocument,
          issueDate: chk.issueDate,
          dueDate: chk.dueDate,
          amountCents: chk.amountCents,
          currency: chk.currency,
          status: "en_cartera",
          notes: chk.notes,
          receivedAt: new Date(),
          createdBy: user.id,
          createdAt: new Date(),
          updatedAt: new Date(),
        })));
      }
    }

    if (body.installmentId && isConfirmed) {
      await tx.update(policyInstallments).set({ status: "pagada" })
        .where(eq(policyInstallments.id, Number(body.installmentId)));
    }

    if (shouldCreateSurcharge) {
      const existing = await db.select({ id: cashEntries.id }).from(cashEntries)
        .where(and(eq(cashEntries.paymentId, p.id), eq(cashEntries.entryType, "pronto_pago_surcharge"))).get();
      if (!existing) {
        await tx.insert(cashEntries).values({
          clientName: resolvedClient ?? "—",
          policyNumber: resolvedPolicyNumber ?? null,
          companyName: resolvedCompany ?? null,
          amount: SURCHARGE_AMOUNT,
          paymentMethod: resolvedPaymentMethod,
          paymentDate: body.paymentDate,
          entryType: "pronto_pago_surcharge",
          paymentId: p.id,
          rendered: 0,
          notes: "Recargo Pronto Pago Rivadavia",
          createdBy: user.id,
        });
      }
    }

    return [p];
  });
  } catch (e: any) {
    if (e instanceof InstallmentNotCollectableError) {
      const r = installmentNotCollectableResponse(e);
      return c.json(r.body, r.status);
    }
    if (e instanceof PolicyNotCollectableError) {
      const r = policyNotCollectableResponse(e);
      return c.json(r.body, r.status);
    }
    throw e;
  }

  const splitsRows = await db.select().from(paymentSplits).where(eq(paymentSplits.paymentId, payment.id)).all();
  const splitIds = splitsRows.map((s) => s.id);
  const checksRows = splitIds.length
    ? await db.select().from(receivedChecks).where(inArray(receivedChecks.paymentSplitId, splitIds)).all()
    : [];
  const checksBySplitId = new Map<number, typeof checksRows>();
  for (const chk of checksRows) {
    const arr = checksBySplitId.get(chk.paymentSplitId!) ?? [];
    arr.push(chk);
    checksBySplitId.set(chk.paymentSplitId!, arr);
  }
  const splitsWithChecksOut = splitsRows.map((s) => ({ ...s, checks: checksBySplitId.get(s.id) ?? [] }));
  return c.json({ ...payment, splits: splitsWithChecksOut }, 201);
}));

app.put("/payments/:id", requireAuth(async (c: any) => {
  const body = await c.req.json();
  const id = Number(c.req.param("id"));
  const fundingFields = findAccountFundingFields(body);
  if (fundingFields.length > 0) {
    return c.json({
      error: `La edición de pagos no admite financiación con saldo (${fundingFields.join(", ")}). Para corregir un cobro con saldo, anulalo y volvé a cargarlo.`,
      code: "ACCOUNT_FUNDING_FIELDS_NOT_ALLOWED",
    }, 400);
  }

  const current = await db.select().from(payments).where(eq(payments.id, id)).get();
  if (!current) return c.json({ error: "Pago no encontrado" }, 404);

  const update: any = {};
  const fields = ["policyId", "installmentId", "manualPayer", "manualPolicyNumber", "manualCompany",
    "amount", "paymentMethod", "paymentDate", "periodMonth", "notes", "status", "dueDate"];
  for (const f of fields) { if (f in body) update[f] = body[f]; }
  if ("policyId" in update && (update.policyId === "" || update.policyId == null)) {
    update.policyId = null;
  } else if ("policyId" in update) {
    update.policyId = Number(update.policyId);
  }
  if ("installmentId" in update && (update.installmentId === "" || update.installmentId == null)) {
    update.installmentId = null;
  } else if ("installmentId" in update) {
    update.installmentId = Number(update.installmentId);
  }
  if ("dueDate" in update && !update.dueDate) {
    update.dueDate = null;
  } else if ("dueDate" in update && !/^\d{4}-\d{2}-\d{2}$/.test(update.dueDate)) {
    return c.json({ error: "Formato de fecha de vencimiento inválido. Use YYYY-MM-DD." }, 400);
  }

  const CONTABLE = ["amount", "paymentMethod", "paymentDate", "policyId", "installmentId", "manualCompany", "status", "dueDate"];
  const bodyHasSplits = Array.isArray(body.splits);
  const hasContableChange = CONTABLE.some(f => f in update) || bodyHasSplits;

  // Etapa 4A: un hijo de un cobro múltiple (payment_batches) no se edita como
  // si fuera un payment standalone — sus medios reales viven en
  // payment_batch_splits del batch, no en payment_splits propios, y su
  // amount/installmentId no se pueden tocar sin dejar baseAmountCents /
  // totalReceivedCents del batch inconsistentes. Cualquier corrección
  // monetaria o de cuota debe hacerse administrando el batch completo (no
  // implementado todavía en 4A — ver src/lib/payments/batches.ts). Las notas
  // sí se pueden editar sin restricción.
  if (current.batchId != null && hasContableChange) {
    return c.json({ error: "Este pago pertenece a un cobro múltiple y debe administrarse desde el cobro completo." }, 409);
  }

  if (current.rendered && hasContableChange) {
    return c.json({ error: "Este pago ya fue rendido. Anulá la rendición primero." }, 409);
  }

  // Enforce: si el payment resultante tiene installmentId, payments.dueDate debe ser null
  const effectiveInstallmentId = "installmentId" in update ? update.installmentId : current.installmentId;
  if (effectiveInstallmentId != null) {
    update.dueDate = null;
  }

  // Etapa 3B: se necesita conocer el desglose actual tanto para decidir si
  // un edit "legacy" (sin `splits`) es seguro, como para clasificar el grupo
  // (own/direct_company) cuando ni amount ni paymentMethod cambian.
  const existingSplitsCheck = await db.select({ id: paymentSplits.id, method: paymentSplits.method, amountCents: paymentSplits.amountCents })
    .from(paymentSplits).where(eq(paymentSplits.paymentId, id)).all();

  const effectiveAmount = Number("amount" in update ? update.amount : current.amount);
  const effectivePaymentMethodForSplit = ("paymentMethod" in update ? update.paymentMethod : current.paymentMethod) as string;
  const splitFieldsChanged = ("amount" in update) || ("paymentMethod" in update);

  // Migración 0028: si algún split actual tiene received_checks reales
  // colgando (payment_split_id), reemplazar/reconstruir el desglose (bulk
  // `splits`, o el atajo legacy de amount/paymentMethod que hace
  // DELETE+INSERT o UPDATE in-place del split) dejaría esos cheques
  // huérfanos o con datos desalineados. Se rechaza explícitamente — mismo
  // criterio que current.rendered/current.batchId más arriba.
  if (bodyHasSplits || splitFieldsChanged) {
    const existingSplitIds = existingSplitsCheck.map((s) => s.id);
    const attachedChecks = existingSplitIds.length > 0
      ? await db.select({ id: receivedChecks.id }).from(receivedChecks)
        .where(inArray(receivedChecks.paymentSplitId, existingSplitIds)).all()
      : [];
    if (attachedChecks.length > 0) {
      return c.json({ error: "Este pago tiene cheques asociados. Para corregirlo, anulá el pago y cargalo nuevamente." }, 409);
    }
  }

  let normalizedSplitUpdate: ReturnType<typeof validateAndNormalizeSplits> | null = null;
  let finalSplitGroup: SplitGroup;

  if (bodyHasSplits) {
    // Reemplazo completo del desglose — se valida entero antes de tocar nada.
    try {
      normalizedSplitUpdate = validateAndNormalizeSplits({ paymentAmount: effectiveAmount, splits: body.splits });
    } catch (e: any) {
      if (e instanceof SplitValidationError) return c.json({ error: e.message }, 400);
      throw e;
    }
    finalSplitGroup = classifySplitGroup(normalizedSplitUpdate.splits);
    if (finalSplitGroup === "mixed") {
      return c.json({ error: "No se pueden combinar medios propios con pagos directos a la compañía en un mismo cobro." }, 400);
    }
    // Igual que en POST: con `splits` explícito, el paymentMethod del padre
    // nunca sale del valor crudo que haya mandado el caller — se deriva.
    update.paymentMethod = normalizedSplitUpdate.splits.length === 1
      ? normalizedSplitUpdate.splits[0]!.method
      : "combinado";
  } else if (splitFieldsChanged) {
    // Compatibilidad con clientes que todavía no envían `splits`: solo es
    // seguro reconstruir un único split si el payment tiene EXACTAMENTE uno
    // hoy. Si ya es un combinado (o está en un estado 0/2+ inconsistente), no
    // se puede adivinar cómo redistribuir amount/paymentMethod entre splits
    // existentes — se rechaza pidiendo el desglose completo, en vez de
    // corromper silenciosamente un cobro combinado.
    if (existingSplitsCheck.length !== 1) {
      return c.json({
        error: `El pago tiene ${existingSplitsCheck.length} split(s) — para modificar el importe o el método de un cobro combinado debe enviarse el desglose completo (\`splits\`).`,
      }, 409);
    }
    try {
      normalizedSplitUpdate = validateAndNormalizeSplits({
        paymentAmount: effectiveAmount,
        splits: [{ method: effectivePaymentMethodForSplit, amount: effectiveAmount }],
      });
    } catch (e: any) {
      if (e instanceof SplitValidationError) return c.json({ error: e.message }, 400);
      throw e;
    }
    finalSplitGroup = classifySplitGroup(normalizedSplitUpdate.splits);
  } else {
    // Ni `splits` ni amount/paymentMethod cambian — el grupo se deriva del
    // desglose actual sin tocarlo (ej. anulación, cambio de notas, etc.).
    finalSplitGroup = classifySplitGroup(existingSplitsCheck);
  }

  // Si cambia installmentId a un valor no nulo, la nueva cuota debe existir y
  // (si también hay policyId efectivo) pertenecerle — mismo criterio que POST.
  const effectivePolicyIdForInstallment = ("policyId" in update ? update.policyId : current.policyId) as number | null;
  let newInstallmentRow: { id: number; amount: number; policyId: number; status: string } | null = null;
  if ("installmentId" in update && update.installmentId != null) {
    newInstallmentRow = await db.select({
      id: policyInstallments.id, amount: policyInstallments.amount,
      policyId: policyInstallments.policyId, status: policyInstallments.status,
    }).from(policyInstallments).where(eq(policyInstallments.id, Number(update.installmentId))).get() ?? null;
    if (!newInstallmentRow) return c.json({ error: "La cuota indicada no existe." }, 404);
    if (effectivePolicyIdForInstallment != null && newInstallmentRow.policyId !== effectivePolicyIdForInstallment) {
      return c.json({ error: "La cuota indicada no pertenece a la póliza indicada." }, 400);
    }
    // Mismo bloqueo que POST /payments: no se puede mover un pago a una cuota
    // que la anulación de su póliza ya dejó no exigible.
    if (isInstallmentNonCollectible(newInstallmentRow.status)) {
      return c.json({ error: "La cuota indicada no es exigible: la póliza fue anulada antes de su vencimiento." }, 409);
    }
    // Migración 0035: mismo bloqueo que POST /payments.
    if (isInstallmentDuplicate(newInstallmentRow.status)) {
      return c.json({ error: "La cuota indicada es un duplicado invalidado — no corresponde imputar pagos sobre ella." }, 409);
    }
  }

  // Importe vs. cuota: mismo criterio que POST — un pago confirmado vinculado
  // a una cuota debe coincidir exactamente en centavos con el importe de esa
  // cuota, y esa cuota no puede tener ya otro pago confirmado válido (evita
  // duplicar el cobro). Solo se revalida si algo relevante cambió.
  const effectiveStatusForAmountCheck = ("status" in update ? update.status : current.status) as string;
  const amountVsInstallmentRelevant = ("amount" in update) || ("installmentId" in update) || ("status" in update);
  if (amountVsInstallmentRelevant && effectiveInstallmentId != null && effectiveStatusForAmountCheck === "confirmado") {
    const installmentRow = newInstallmentRow ?? await db.select({
      id: policyInstallments.id, amount: policyInstallments.amount,
      policyId: policyInstallments.policyId, status: policyInstallments.status,
    }).from(policyInstallments).where(eq(policyInstallments.id, Number(effectiveInstallmentId))).get();
    if (!installmentRow) return c.json({ error: "La cuota indicada no existe." }, 404);
    const expectedCents = Math.round(installmentRow.amount * 100);
    const gotCents = Math.round(effectiveAmount * 100);
    if (gotCents !== expectedCents) {
      return c.json({
        error: `El importe del pago ($${(gotCents / 100).toFixed(2)}) no coincide con el importe de la cuota ($${(expectedCents / 100).toFixed(2)}). Los pagos parciales todavía no están habilitados.`,
      }, 400);
    }
    if (installmentRow.status === "pagada") {
      const otherConfirmed = await db.select({ id: payments.id, amount: payments.amount }).from(payments)
        .where(and(eq(payments.installmentId, installmentRow.id), eq(payments.status, "confirmado"), ne(payments.id, id))).all();
      const hasOtherValid = otherConfirmed.some((p) => Math.round(p.amount * 100) === expectedCents);
      if (hasOtherValid) {
        return c.json({ error: "La cuota indicada ya tiene otro pago confirmado que la cubre." }, 409);
      }
    }
  }

  // Read existing surcharge before transaction
  const existingSurcharge = await db.select().from(cashEntries)
    .where(and(eq(cashEntries.paymentId, id), eq(cashEntries.entryType, "pronto_pago_surcharge"))).get();

  // Effective values after update (for surcharge sync/creation)
  const effectivePolicyId = ("policyId" in update ? update.policyId : current.policyId) as number | null;
  const effectivePaymentMethod = ("paymentMethod" in update ? update.paymentMethod : current.paymentMethod) as string;
  const effectivePaymentDate = ("paymentDate" in update ? update.paymentDate : current.paymentDate) as string;
  const effectiveStatus = ("status" in update ? update.status : current.status) as string;

  // Un recargo ya rendido no se puede tocar sin anular la rendición primero,
  // sin importar si la baja viene de applyProntoPagoSurcharge=false o de
  // anular el payment que lo generó — mismo criterio en ambos casos.
  if ((body.applyProntoPagoSurcharge === false || effectiveStatus === "anulado") && existingSurcharge?.rendered) {
    return c.json({ error: "El recargo ya fue rendido. Anulá la rendición primero." }, 409);
  }

  // Resolve company/insured (needed unless we're only deleting the surcharge)
  let resolvedCompany: string | null = null;
  let resolvedClient: string | null = null;
  let resolvedPolicyNumber: string | null = null;
  if (body.applyProntoPagoSurcharge !== false) {
    if (effectivePolicyId) {
      const pRow = await db.select({
        companyName: companies.name,
        insuredName: insureds.name,
        policyNumber: policies.policyNumber,
      }).from(policies)
        .innerJoin(companies, eq(policies.companyId, companies.id))
        .innerJoin(insureds, eq(policies.insuredId, insureds.id))
        .where(eq(policies.id, effectivePolicyId)).get();
      resolvedCompany = pRow?.companyName ?? null;
      resolvedClient = pRow?.insuredName ?? null;
      resolvedPolicyNumber = pRow?.policyNumber ?? null;
    } else {
      resolvedCompany = ("manualCompany" in update ? update.manualCompany : current.manualCompany) ?? null;
      resolvedClient = ("manualPayer" in update ? update.manualPayer : current.manualPayer) ?? null;
      resolvedPolicyNumber = ("manualPolicyNumber" in update ? update.manualPolicyNumber : current.manualPolicyNumber) ?? null;
    }
  }

  const oldInstallmentId = current.installmentId;
  const newInstallmentId = "installmentId" in update ? update.installmentId : current.installmentId;
  const shouldRecalcInstallment = ("installmentId" in update) || ("status" in update) || ("amount" in update);

  // Regla única de cobrabilidad: el pago resultante COBRA una cuota nueva
  // cuando queda confirmado y (a) se movió a OTRA cuota, o (b) pasa a
  // confirmado desde otro estado — se valida igual que POST /payments (antes
  // y dentro de la transacción). Editar otros campos de un pago ya
  // confirmado sobre la misma cuota no es un cobro nuevo y no pasa por acá.
  // (c) Si sigue confirmado sobre la MISMA cuota pero cambia paymentDate, la
  // cuota se revalida con la fecha nueva (modo existingCollection: la cuota
  // está "pagada" por este mismo pago). Notas u otros datos que no afectan la
  // cobrabilidad no revalidan.
  const startsCollectingInstallment = newInstallmentId != null && effectiveStatus === "confirmado"
    && (Number(newInstallmentId) !== oldInstallmentId || current.status !== "confirmado");
  const changesDateOfCollection = !startsCollectingInstallment && newInstallmentId != null
    && effectiveStatus === "confirmado" && effectivePaymentDate !== current.paymentDate;
  const collectabilityInstallmentId = startsCollectingInstallment || changesDateOfCollection ? Number(newInstallmentId) : null;
  const collectabilityOpts = { excludePaymentIds: [id], existingCollection: changesDateOfCollection };
  if (collectabilityInstallmentId != null) {
    try {
      await assertInstallmentsCollectable(db, [collectabilityInstallmentId], effectivePaymentDate, collectabilityOpts);
    } catch (e: any) {
      if (e instanceof InstallmentNotCollectableError) {
        const r = installmentNotCollectableResponse(e);
        return c.json(r.body, r.status);
      }
      throw e;
    }
  }

  // Cobro de póliza SIN cuota (decisión 2026-11-03): la póliza resultante se
  // revalida con la regla de posición solo cuando el cobro cambia de verdad:
  // cambia la póliza, cambia la fecha, se desvincula la cuota o pasa a
  // confirmado. Editar notas u otros datos de un pago histórico nunca bloquea.
  if ("policyId" in update && update.policyId != null && update.policyId !== current.policyId) {
    const exists = await db.select({ id: policies.id }).from(policies).where(eq(policies.id, update.policyId)).get();
    if (!exists) return c.json({ error: "La póliza indicada no existe." }, 404);
  }
  const collectPolicyWithoutInstallmentId = newInstallmentId == null && effectivePolicyId != null && effectiveStatus === "confirmado"
    && (effectivePolicyId !== current.policyId
      || effectivePaymentDate !== current.paymentDate
      || current.installmentId != null
      || current.status !== "confirmado")
    ? effectivePolicyId : null;
  if (collectPolicyWithoutInstallmentId != null) {
    try {
      await assertPoliciesCollectableForPayment(db, [collectPolicyWithoutInstallmentId], effectivePaymentDate);
    } catch (e: any) {
      if (e instanceof PolicyNotCollectableError) {
        const r = policyNotCollectableResponse(e);
        return c.json(r.body, r.status);
      }
      throw e;
    }
  }

  let payment: any;
  try {
  [payment] = await db.transaction(async (tx) => {
    // `update` puede quedar vacío si el body solo trae applyProntoPagoSurcharge
    // (sin ningún campo de la tabla payments) — drizzle no acepta un
    // .set({}) vacío, así que en ese caso no se toca `payments` en absoluto.
    const [p] = Object.keys(update).length > 0
      ? await tx.update(payments).set(update).where(eq(payments.id, id)).returning()
      : [current];

    if (collectabilityInstallmentId != null) {
      await assertInstallmentsCollectable(tx, [collectabilityInstallmentId], effectivePaymentDate, collectabilityOpts);
    }
    if (collectPolicyWithoutInstallmentId != null) {
      await assertPoliciesCollectableForPayment(tx, [collectPolicyWithoutInstallmentId], effectivePaymentDate);
    }

    if (bodyHasSplits && normalizedSplitUpdate) {
      // Etapa 3B: reemplazo completo del desglose (no diff por id) — se
      // valida entero antes de la transacción, así que acá solo se aplica.
      await tx.delete(paymentSplits).where(eq(paymentSplits.paymentId, id));
      await tx.insert(paymentSplits).values(normalizedSplitUpdate.splits.map((s) => ({
        paymentId: id, method: s.method, amountCents: s.amountCents, notes: s.notes,
      })));
    } else if (normalizedSplitUpdate) {
      // Compatibilidad legacy (sin `splits`, payment con exactamente 1 split
      // hoy): se actualiza in-place, no se borra/recrea — conserva el mismo
      // split.id, igual que en Etapa 3A.
      const existingSplits = await tx.select({ id: paymentSplits.id }).from(paymentSplits)
        .where(eq(paymentSplits.paymentId, id)).all();
      if (existingSplits.length !== 1) {
        throw new Error(`El pago ${id} tiene ${existingSplits.length} splits — se esperaba exactamente 1 para esta ruta de compatibilidad.`);
      }
      const onlySplit = normalizedSplitUpdate.splits[0]!;
      await tx.update(paymentSplits).set({
        method: onlySplit.method, amountCents: onlySplit.amountCents,
      }).where(eq(paymentSplits.id, existingSplits[0]!.id));
    }

    if (shouldRecalcInstallment) {
      if (oldInstallmentId != null) await recalculateInstallmentPaymentStatus(tx, oldInstallmentId);
      if (newInstallmentId != null && newInstallmentId !== oldInstallmentId) {
        await recalculateInstallmentPaymentStatus(tx, newInstallmentId);
      }
    }

    if (effectiveStatus === "anulado") {
      // Un pago anulado nunca debe dejar un recargo Pronto Pago activo
      // colgado (contaría indefinidamente en recargosProntoPago aunque el
      // cobro que lo originó ya no valga) — se borra sin importar qué mandó
      // el caller en applyProntoPagoSurcharge. Ya se validó arriba que, si
      // existe, no está rendido (si lo estuviera, se rechazó con 409 antes
      // de llegar a la transacción).
      if (existingSurcharge && !existingSurcharge.rendered) {
        await tx.delete(cashEntries).where(eq(cashEntries.id, existingSurcharge.id));
      }
      // Migración 0028: un pago anulado no debe dejar sus received_checks
      // en_cartera como si siguieran siendo cobrables — se transicionan a
      // anulado, nunca se borran (mismo criterio que POST
      // /payment-batches/:id/cancel). Este pago nunca llega acá si ya está
      // rendido (bloqueado más arriba), así que sus cheques, si existen,
      // están siempre en_cartera todavía — la transición nunca puede fallar
      // por estado.
      const splitIdsForCancel = existingSplitsCheck.map((s) => s.id);
      const checksToCancel = splitIdsForCancel.length > 0
        ? await tx.select({ id: receivedChecks.id, status: receivedChecks.status }).from(receivedChecks)
          .where(inArray(receivedChecks.paymentSplitId, splitIdsForCancel)).all()
        : [];
      for (const chk of checksToCancel) {
        validateCheckStatusTransition(chk.status as any, "anulado");
        await tx.update(receivedChecks).set({ status: "anulado", cancelledAt: new Date(), updatedAt: new Date() })
          .where(eq(receivedChecks.id, chk.id));
      }
    } else if (body.applyProntoPagoSurcharge === false) {
      if (existingSurcharge) {
        await tx.delete(cashEntries).where(eq(cashEntries.id, existingSurcharge.id));
      }
    } else if (body.applyProntoPagoSurcharge === true) {
      // Etapa 3B: calificación por grupo de splits (finalSplitGroup), no por
      // effectivePaymentMethod — que puede valer "combinado" y no representa
      // ningún método real. finalSplitGroup ya está garantizado no-mixed.
      const isRivadavia = resolvedCompany?.toLowerCase().includes("rivadavia") ?? false;
      if (isRivadavia && finalSplitGroup === "own" && effectiveStatus !== "anulado") {
        if (!existingSurcharge) {
          await tx.insert(cashEntries).values({
            clientName: resolvedClient ?? "—",
            policyNumber: resolvedPolicyNumber ?? null,
            companyName: resolvedCompany ?? null,
            amount: SURCHARGE_AMOUNT,
            paymentMethod: effectivePaymentMethod,
            paymentDate: effectivePaymentDate,
            entryType: "pronto_pago_surcharge",
            paymentId: id,
            rendered: 0,
            notes: "Recargo Pronto Pago Rivadavia",
            createdBy: p.createdBy,
          });
        } else if (!existingSurcharge.rendered) {
          await tx.update(cashEntries).set({
            paymentMethod: effectivePaymentMethod,
            paymentDate: effectivePaymentDate,
            clientName: resolvedClient ?? "—",
            policyNumber: resolvedPolicyNumber ?? null,
            companyName: resolvedCompany ?? null,
          }).where(eq(cashEntries.id, existingSurcharge.id));
        }
      }
    } else {
      // applyProntoPagoSurcharge absent: el caller no tocó el checkbox (el
      // frontend deja de mandarlo apenas la póliza/compañía efectiva deja de
      // ser Rivadavia — ver showSurchargeCheckbox en cobranzas.tsx), pero el
      // pago puede haber dejado de calificar igual (se corrigió la póliza a
      // otra compañía, o el grupo de medios dejó de ser "own"). Sin este
      // chequeo el recargo existente quedaba huérfano sin borrarse: seguía
      // contando como real en GET /remittances/pending y en el total de
      // POST /remittances aunque el pago ya no fuera de Rivadavia (hotfix
      // Pronto Pago Rivadavia — mismo criterio de "sigue calificando" que la
      // rama applyProntoPagoSurcharge===true de arriba).
      if (existingSurcharge && !existingSurcharge.rendered) {
        const isRivadavia = resolvedCompany?.toLowerCase().includes("rivadavia") ?? false;
        const stillQualifies = isRivadavia && finalSplitGroup === "own" && effectiveStatus !== "anulado";
        if (!stillQualifies) {
          await tx.delete(cashEntries).where(eq(cashEntries.id, existingSurcharge.id));
        } else if (hasContableChange) {
          await tx.update(cashEntries).set({
            paymentMethod: effectivePaymentMethod,
            paymentDate: effectivePaymentDate,
            clientName: resolvedClient ?? existingSurcharge.clientName,
            policyNumber: resolvedPolicyNumber ?? existingSurcharge.policyNumber,
            companyName: resolvedCompany ?? existingSurcharge.companyName,
          }).where(eq(cashEntries.id, existingSurcharge.id));
        }
      }
    }

    return [p];
  });
  } catch (e: any) {
    if (e instanceof InstallmentNotCollectableError) {
      const r = installmentNotCollectableResponse(e);
      return c.json(r.body, r.status);
    }
    if (e instanceof PolicyNotCollectableError) {
      const r = policyNotCollectableResponse(e);
      return c.json(r.body, r.status);
    }
    throw e;
  }

  const splitsRows = await db.select().from(paymentSplits).where(eq(paymentSplits.paymentId, payment.id)).all();
  return c.json({ ...payment, splits: splitsRows }, 200);
}));

app.delete("/payments/:id", requireAuth(async (c: any) => {
  const id = Number(c.req.param("id"));
  const current = await db.select({ id: payments.id, rendered: payments.rendered, installmentId: payments.installmentId, batchId: payments.batchId })
    .from(payments).where(eq(payments.id, id)).get();
  if (!current) return c.json({ error: "Pago no encontrado" }, 404);
  // Etapa 4A: no se borra un hijo de batch por separado — ver mismo criterio
  // en PUT /payments/:id.
  if (current.batchId != null) {
    return c.json({ error: "Este pago pertenece a un cobro múltiple y debe administrarse desde el cobro completo." }, 409);
  }
  if (current.rendered) return c.json({ error: "Este pago ya fue rendido. Anulá la rendición primero." }, 409);

  // Migración 0028: un split cheque de este pago puede tener received_checks
  // reales colgando (payment_split_id) — borrar payment_splits físicamente
  // los dejaría huérfanos. Mismo criterio que ya usa 0022/0023 para
  // payment_batch_splits (ON DELETE RESTRICT documental): se prefiere
  // rechazar explícitamente antes que perder en silencio la trazabilidad de
  // un cheque real. anulá (PUT status="anulado") en cambio — no toca splits.
  const existingSplitIdsForDelete = await db.select({ id: paymentSplits.id }).from(paymentSplits)
    .where(eq(paymentSplits.paymentId, id)).all();
  if (existingSplitIdsForDelete.length > 0) {
    const attachedChecks = await db.select({ id: receivedChecks.id }).from(receivedChecks)
      .where(inArray(receivedChecks.paymentSplitId, existingSplitIdsForDelete.map((s) => s.id))).all();
    if (attachedChecks.length > 0) {
      return c.json({ error: "Este pago tiene cheques asociados. Para corregirlo, anulá el pago y cargalo nuevamente." }, 409);
    }
  }

  await db.transaction(async (tx) => {
    await tx.delete(cashEntries).where(
      and(eq(cashEntries.paymentId, id), eq(cashEntries.entryType, "pronto_pago_surcharge"), eq(cashEntries.rendered, 0))
    );
    await tx.delete(paymentSplits).where(eq(paymentSplits.paymentId, id));
    await tx.delete(payments).where(eq(payments.id, id));
    // Etapa 3A: borrar el pago no debe dejar la cuota "pagada" sin ningún
    // payment confirmado vinculado — se recalcula tras el borrado.
    if (current.installmentId != null) {
      await recalculateInstallmentPaymentStatus(tx, current.installmentId);
    }
  });
  return c.json({ ok: true }, 200);
}));

// ─── CUOTAS PENDIENTES DE COBRO (para "Cobrar en lote") ────────────────────────
// Solo lectura. Lista cuotas realmente cobrables — mismo criterio de
// elegibilidad que POST /payment-batches (ver validateInstallmentsEligibility
// en lib/payments/batches.ts), para que el frontend nunca ofrezca seleccionar
// algo que el backend va a rechazar. No es la única autoridad: el POST vuelve
// a validar todo desde cero antes de escribir.
app.get("/installments/pending-for-payment", requireAuth(async (c: any) => {
  const { insuredId, search, companyId, policyId } = c.req.query();
  // Fecha de referencia de la regla de cobrabilidad: la fecha de pago que el
  // usuario va a usar (el modal de confirmación la reenvía al cambiarla); sin
  // ella, hoy en Argentina. Mismo helper que valida el POST — ver
  // installment-collectability.ts. Ya NO se filtra por policies.status: es
  // una foto que nadie recalcula (excluía por_vencer/renovada vigentes e
  // incluía vencidas marcadas "activa").
  const paymentDate = c.req.query("paymentDate") || toArgentinaCalendarDay();
  if (!isValidCalendarDate(paymentDate)) {
    return c.json({ error: "paymentDate inválida (YYYY-MM-DD)." }, 400);
  }

  const conditions = [
    inArray(policyInstallments.status, ["pendiente", "vencida"]),
    eq(policyInstallments.rendered, 0),
  ];
  if (insuredId) conditions.push(eq(policies.insuredId, Number(insuredId)));
  if (companyId) conditions.push(eq(policies.companyId, Number(companyId)));
  if (policyId) conditions.push(eq(policyInstallments.policyId, Number(policyId)));

  let rows = await db.select({
    installmentId: policyInstallments.id,
    installmentNumber: policyInstallments.number,
    dueDate: policyInstallments.dueDate,
    amount: policyInstallments.amount,
    status: policyInstallments.status,
    rebillingId: policyInstallments.rebillingId,
    policyId: policies.id,
    policyNumber: policies.policyNumber,
    policyType: policies.type,
    parentPolicyId: policies.parentPolicyId,
    // Solo para identificar en pantalla la próxima póliza (todavía sin
    // iniciar) por su fecha de inicio — la cobrabilidad la decide la regla.
    policyStartDate: policies.startDate,
    insuredId: policies.insuredId,
    insuredName: insureds.name,
    companyId: companies.id,
    companyName: companies.name,
  }).from(policyInstallments)
    .innerJoin(policies, eq(policyInstallments.policyId, policies.id))
    .innerJoin(insureds, eq(policies.insuredId, insureds.id))
    .innerJoin(companies, eq(policies.companyId, companies.id))
    .where(and(...conditions))
    .all();

  // Excluir cuotas con un payment confirmado ya existente (standalone o hijo
  // de otro batch) — mismo chequeo que el POST hace antes de escribir, para
  // que la lista nunca ofrezca algo que el backend va a rechazar igual.
  if (rows.length > 0) {
    const candidateIds = rows.map((r) => r.installmentId);
    const confirmedRows = await db.select({ installmentId: payments.installmentId })
      .from(payments)
      .where(and(inArray(payments.installmentId, candidateIds), eq(payments.status, "confirmado")))
      .all();
    const confirmedIds = new Set(confirmedRows.map((p) => p.installmentId));
    rows = rows.filter((r) => !confirmedIds.has(r.installmentId));
  }

  // Regla única de cobrabilidad (vigencia, cadena de renovación, fecha
  // operativa mínima, cancelaciones) — exactamente la misma que revalidan los
  // POST dentro de su transacción.
  const viaByInstallmentId = new Map<number, string>();
  if (rows.length > 0) {
    const { results } = await evaluateInstallmentsCollectability(db, rows.map((r) => r.installmentId), paymentDate);
    for (const [id, r] of results) if (r.collectable) viaByInstallmentId.set(id, r.via);
    rows = rows.filter((r) => viaByInstallmentId.has(r.installmentId));
  }

  if (search) {
    const needle = String(search).toLowerCase();
    rows = rows.filter((r) =>
      (r.insuredName ?? "").toLowerCase().includes(needle) ||
      (r.policyNumber ?? "").toLowerCase().includes(needle)
    );
  }

  rows.sort((a, b) =>
    (a.insuredName ?? "").localeCompare(b.insuredName ?? "") ||
    (a.dueDate ?? "").localeCompare(b.dueDate ?? "") ||
    (a.policyNumber ?? "").localeCompare(b.policyNumber ?? "") ||
    a.installmentNumber - b.installmentNumber
  );

  // parentPolicyNumber: solo para la pista visual "Accesoria de póliza X" en
  // el carrito de Cobrar en lote (ver policy-economic-group.ts) — nunca se
  // usa para decidir agrupación real (eso lo hace el backend con
  // parentPolicyId/type, no con el número mostrado). Una sola consulta
  // extra, no N+1, y se degrada a null sin romper nada si la principal no
  // está en este listado (ej. ya no tiene cuotas pendientes).
  const parentPolicyIds = [...new Set(rows.map((r) => r.parentPolicyId).filter((id): id is number => id != null))];
  const parentNumberById = new Map<number, string>();
  if (parentPolicyIds.length > 0) {
    const parentRows = await db.select({ id: policies.id, policyNumber: policies.policyNumber })
      .from(policies).where(inArray(policies.id, parentPolicyIds)).all();
    for (const p of parentRows) parentNumberById.set(p.id, p.policyNumber);
  }
  const result = rows.map((r) => ({
    ...r,
    parentPolicyNumber: r.parentPolicyId != null ? (parentNumberById.get(r.parentPolicyId) ?? null) : null,
    collectabilityVia: viaByInstallmentId.get(r.installmentId)!,
  }));

  return c.json(result, 200);
}));

// Diagnóstico administrativo de la regla de cobrabilidad: SOLO conteos (sin
// nombres, números de póliza ni ids) de cuotas pendientes/vencidas no
// rendidas que quedan fuera de Cobranzas y de anomalías de pólizas/cadenas
// (cancelada sin fecha efectiva, renovada sin sucesor, enlaces rotos,
// cadenas ambiguas). Separado a propósito del listado de cuotas cobrables.
app.get("/installments/collectability-diagnostics", requireAdmin(async (c: any) => {
  const paymentDate = c.req.query("paymentDate") || toArgentinaCalendarDay();
  if (!isValidCalendarDate(paymentDate)) {
    return c.json({ error: "paymentDate inválida (YYYY-MM-DD)." }, 400);
  }
  return c.json(await loadCollectabilityDiagnostics(db, paymentDate), 200);
}));

// ─── PAYMENT BATCHES (Etapa 4A/4B + cobro manual real) ─────────────────────────
// Un payment_batch es el encabezado de un cobro que imputa varios ítems del
// mismo asegurado en un solo evento real (ej. un cheque que cubre varias
// cuotas juntas). Cada ítem sigue siendo un payment hijo individual
// (payments.batchId), sin payment_splits propios — los medios reales viven
// una sola vez en payment_batch_splits. Ver src/lib/payments/batches.ts para
// el detalle de cada validación.
//
// Un ítem puede ser source="installment" (cuota existente, installmentId
// real) o source="manual_payment" (cobro real contra una póliza sin cuota
// puntual — mismo concepto que ya existía para POST /payments standalone
// cuando se manda policyId con installmentId vacío). UN COBRO MANUAL NUNCA ES
// UNA DEUDA: su payment hijo queda confirmado igual que cualquier otro,
// cuenta en Caja y se rinde como dinero real — la única diferencia es que
// installmentId queda NULL y no dispara recalculateInstallmentPaymentStatus
// (no hay cuota que recalcular). Nunca crea policy_installments, cash_debts,
// ni un remittance_item source='manual_debt'. Body legacy sin `source` (solo
// `{installmentId}`) sigue aceptándose como source="installment" — ver
// normalizeBatchItems.
//
// Etapa 4B agrega received_checks colgando de los splits method='cheque' —
// ver src/lib/payments/received-checks.ts. Bloqueos vigentes por ausencia
// deliberada de endpoints (documentado acá para Etapa 4C/4D, que sí los
// necesitará): no existe PUT/DELETE genérico de payment_batches ni de
// payment_batch_splits, así que ningún batch ni ningún split con cheques
// puede anularse/editarse/eliminarse todavía por ninguna vía pública; ningún
// payment hijo se borra individualmente (ver PUT/DELETE /payments/:id más
// abajo, que ya rechazan con 409 cualquier cambio monetario o baja de un
// hijo de batch); y no existe ningún endpoint para cambiar el status de un
// received_checks ni para entregarlo en una rendición — cuando se
// implemente, debe usar validateCheckStatusTransition/
// isCheckAvailableForRemittance de received-checks.ts, nunca escribir status
// a mano.
//
// LÍMITE CONOCIDO — doble submit / idempotencia: no existe una idempotency
// key persistida ni un constraint a nivel DB que impida crear dos batches
// para las mismas cuotas si dos requests llegan verdaderamente en paralelo
// (carrera real, no solo doble click con red normal). La mitigación de esta
// vuelta es de dos capas, ninguna de las cuales requiere migración:
//   1. Frontend: un "submission lock" (deshabilita el botón de confirmar
//      mientras la petición está en vuelo) — evita el caso común (doble
//      click), pero no una carrera entre dos pestañas/usuarios distintos.
//   2. Backend: el chequeo "sin payment confirmado ya existente" se repite
//      DENTRO de la transacción real (con `tx`, no con `db`), inmediatamente
//      antes de insertar — si la otra request ya escribió mientras esta
//      esperaba, esta aborta con 409 y no inserta nada (ver
//      PaymentBatchRaceConditionError más abajo). Esto reduce la ventana de
//      la carrera al mínimo posible sin cambiar el esquema, pero SQLite no
//      tiene aislamiento serializable real entre transacciones concurrentes
//      del mismo proceso salvo por el lock de escritura global que ya usa
//      libsql — en la práctica esto es suficiente para este volumen de uso,
//      pero no es una garantía formal de idempotencia. Una idempotency key
//      persistida (columna nueva + índice único) queda pendiente para
//      cuando se justifique una migración.
app.post("/payment-batches", requireAuth(async (c: any) => {
  const user = c.get("user");
  const body = await c.req.json();
  // Lote con titular SIN dinero nuevo (splits: []): parseFundingRequest solo
  // lo admite en modo titular con saldo a favor aplicado, y el plan de
  // financiación exige la igualdad exacta total = crédito aplicado + deuda
  // autorizada. Sin redondeo sin medios reales (ver createPaymentBatchFromBody).
  // Sin titular, cero medios se sigue rechazando igual que antes.
  return createPaymentBatchFromBody(c, user, body, { endpoint: PAYMENT_BATCHES_ENDPOINT, allowZeroRealSplits: true });
}));

// Opciones del flujo compartido de creación de cobros por lote — POST
// /payment-batches (cero medios solo con titular y saldo aplicado, sin
// redondeo) y POST /payments/account-funded (pago individual con saldo, siempre modo
// titular, persistido como lote de un ítem y registrado con su propio
// endpoint de idempotencia).
interface CreatePaymentBatchOptions {
  endpoint: FundingRequestEndpoint;
  allowZeroRealSplits: boolean;
}

async function createPaymentBatchFromBody(c: any, user: any, body: any, options: CreatePaymentBatchOptions): Promise<Response> {
  if (!body.paymentDate || !/^\d{4}-\d{2}-\d{2}$/.test(body.paymentDate)) {
    return c.json({ error: "Falta o es inválida la fecha de pago (YYYY-MM-DD)." }, 400);
  }
  // Etapa "lote multi-asegurado": ya NO se exige body.insuredId ni un
  // cliente elegido de antemano — un batch es una operación de cobro, no un
  // asegurado. Cada ítem resuelve su propio insuredId (o ninguno, si es una
  // imputación completamente manual) más abajo; el insuredId legacy del
  // batch se DERIVA al final (resolveBatchInsuredId), nunca se exige en el
  // body ni se valida contra él.

  // 1. Validación básica de forma (pura, sin tocar la base todavía) +
  // detección de modo (Etapa 1B-3-E) — parseFundingRequest hace EXACTAMENTE
  // la misma normalización de items/splits/cheques que este endpoint ya
  // hacía inline (mismas funciones, mismo orden: normalizeBatchItems ->
  // normalizeBatchSplits -> cheques por split), nunca una segunda copia de
  // esas reglas. mode="legacy" cuando accountHolderInsuredId está ausente —
  // el resto del handler para ese caso es idéntico al de antes de esta
  // etapa. mode="titular" exige idempotencyKey y nunca deja pasar un campo
  // "solo titular" con un valor no neutro por el camino legacy (ver cabecera
  // de account-holder-funding-request.ts).
  let parsed: FundingRequestParseResult;
  try {
    parsed = parseFundingRequest(body, { endpoint: options.endpoint, allowZeroRealSplits: options.allowZeroRealSplits });
  } catch (e: any) {
    if (
      e instanceof PaymentBatchValidationError || e instanceof ReceivedCheckValidationError ||
      e instanceof AccountHolderFundingRequestError || e instanceof FundingRequestFingerprintInputError
    ) {
      return c.json({ error: e.message }, 400);
    }
    throw e;
  }
  const { normalizedItems, splitsWithChecks, mode } = parsed;
  // Mismos NormalizedPaymentBatchSplit que antes (sin cheques) — derivado de
  // splitsWithChecks para que resolveBatchSplitGroup/receivedCents usen
  // exactamente los mismos valores que ya validó parseFundingRequest, sin
  // volver a normalizar nada.
  const normalizedSplits = splitsWithChecks.map((s) => s.split);

  // El pago individual con saldo solo existe en modo titular (el endpoint
  // siempre resuelve el titular desde la póliza) — defensivo.
  if (options.endpoint === ACCOUNT_FUNDED_PAYMENT_ENDPOINT && mode !== "titular") {
    return c.json({ error: "El pago individual con saldo requiere el titular de la póliza." }, 400);
  }
  // "Cobrar en lote" sin medios reales: el redondeo absorbido por la oficina
  // solo existe con dinero real de por medio — sin medios, el total se cierra
  // únicamente con saldo a favor y deuda autorizada. ("Imputar pago" conserva
  // sus reglas, sin cambios.)
  if (options.endpoint === PAYMENT_BATCHES_ENDPOINT && splitsWithChecks.length === 0 && parsed.dto.roundingCoverageCents > 0) {
    return c.json({
      error: "Sin medios reales no se puede aplicar redondeo: el total debe cubrirse con saldo a favor y, si falta, con deuda autorizada.",
      code: "ZERO_REAL_SPLITS_ROUNDING_NOT_ALLOWED",
    }, 400);
  }

  // Etapa 1B-3-E — replay temprano (ANTES de "el titular debe existir", de
  // "cuotas ya pagadas", de "elegibilidad" y de "cheque posible duplicado"):
  // todas esas validaciones leen estado que el PROPIO cobro original, si ya
  // tuvo éxito, ya modificó (cuota ahora "pagada", payment confirmado,
  // cheque ahora en cartera). Si se ejecutaran antes que este chequeo, un
  // reintento legítimo con la misma idempotencyKey (misma request) sería
  // rechazado por su propio efecto anterior en vez de devolver la respuesta
  // cacheada — justo lo que la idempotencia de este modo existe para evitar
  // (ver "Un replay exitoso debe encontrar la respuesta cacheada antes de
  // cualquier validación DB mutable", Etapa 1B-3-E). runAccountHolderFundingBatch
  // ya hace este mismo lookup como su primer paso (earlyHit) y otra vez
  // dentro de la transacción — esto es una capa adicional para todo lo que
  // el endpoint valida ANTES de invocarla, no un reemplazo de esas dos.
  if (mode === "titular") {
    const earlyIdempotencyRow = await findAccountHolderFundingIdempotencyRow(db, {
      createdBy: user.id,
      endpoint: options.endpoint,
      idempotencyKey: parsed.idempotencyKey!,
    });
    if (earlyIdempotencyRow) {
      try {
        const resolved = resolveExistingIdempotentFundingRow(earlyIdempotencyRow, parsed.fingerprint);
        const formatted = formatAccountHolderFundingBatchSuccess(resolved);
        return c.json(formatted.body as any, formatted.status as any);
      } catch (e: any) {
        const mapped = mapAccountHolderFundingBatchError(e);
        if (mapped) return c.json(mapped.body as any, mapped.status as any);
        throw e;
      }
    }
  }

  // Modo titular: el titular de cuenta debe existir de verdad — nunca se
  // confía en el id que manda el body (mismo criterio que el resto de este
  // endpoint para installmentId/policyId, ver cabecera de batches.ts). Sin
  // este chequeo, un id inexistente reventaría más abajo con un error crudo
  // de FK al insertar payment_batches.account_holder_insured_id (foreign_keys
  // está ON en esta base).
  if (mode === "titular") {
    const accountHolderRow = await db.select({ id: insureds.id }).from(insureds).where(eq(insureds.id, parsed.dto.accountHolderInsuredId!)).get();
    if (!accountHolderRow) {
      return c.json({ error: `El titular de cuenta ${parsed.dto.accountHolderInsuredId} no existe.` }, 404);
    }
  }

  // 2-3. Cargar TODOS los orígenes reales — cuotas existentes y, para cobros
  // manuales, las pólizas indicadas — nunca se confía en
  // policyId/amount/companyId/insuredId/descripción del body. `contexts` se
  // llena por POSICIÓN (idx), nunca por matching de valor: un cobro manual
  // no tiene ningún id propio antes de insertarse (y dos cobros manuales del
  // mismo request pueden compartir policyId), así que installmentId no sirve
  // como clave universal como sí servía cuando todos los ítems eran cuotas.
  // Migración 0037 — contado de un período dentro del lote. No es un "ítem"
  // más de `contexts` (no tiene importe propio ni un único payment hijo):
  // se resuelve aparte, con las mismas reglas que el cobro de contado
  // individual, y aporta su importe de contado a la base del lote.
  const cashPeriodItem = normalizedItems.find(
    (i): i is Extract<NormalizedPaymentBatchItem, { source: "cash_period" }> => i.source === "cash_period"
  ) ?? null;
  const regularItems = normalizedItems.filter((i) => i.source !== "cash_period");
  if (cashPeriodItem) {
    if (mode === "titular") {
      return c.json({
        error: "El contado de un período no se combina con titular de cuenta ni saldo a favor. Cobralo sin titular.",
        code: "CASH_PERIOD_TITULAR_NOT_SUPPORTED",
      }, 400);
    }
    if (body.accountDifferenceResolution != null) {
      return c.json({
        error: "Un lote con contado del período no admite resolver diferencias: el total recibido debe coincidir exactamente con lo imputado.",
        code: "CASH_PERIOD_BATCH_DIFFERENCE_NOT_SUPPORTED",
      }, 400);
    }
  }

  const installmentEntries: { item: Extract<NormalizedPaymentBatchItem, { source: "installment" }>; idx: number }[] = [];
  const policyManualEntries: { item: Extract<NormalizedPaymentBatchItem, { source: "policy_manual_payment" }>; idx: number }[] = [];
  const manualEntries: { item: Extract<NormalizedPaymentBatchItem, { source: "manual_payment" }>; idx: number }[] = [];
  regularItems.forEach((item, idx) => {
    if (item.source === "installment") installmentEntries.push({ item, idx });
    else if (item.source === "policy_manual_payment") policyManualEntries.push({ item, idx });
    else if (item.source === "manual_payment") manualEntries.push({ item, idx });
  });

  const installmentIds = installmentEntries.map((x) => x.item.installmentId);
  const installmentRows = installmentIds.length > 0 ? await db.select({
    installmentId: policyInstallments.id,
    amount: policyInstallments.amount,
    installmentStatus: policyInstallments.status,
    rendered: policyInstallments.rendered,
    policyId: policies.id,
    policyNumber: policies.policyNumber,
    policyType: policies.type,
    parentPolicyId: policies.parentPolicyId,
    policyStatus: policies.status,
    insuredId: policies.insuredId,
    insuredName: insureds.name,
    companyName: companies.name,
  }).from(policyInstallments)
    .innerJoin(policies, eq(policyInstallments.policyId, policies.id))
    .innerJoin(insureds, eq(policies.insuredId, insureds.id))
    .innerJoin(companies, eq(policies.companyId, companies.id))
    .where(inArray(policyInstallments.id, installmentIds))
    .all() : [];

  if (installmentRows.length !== installmentIds.length) {
    const foundIds = new Set(installmentRows.map((r) => r.installmentId));
    const missing = installmentIds.filter((id) => !foundIds.has(id));
    return c.json({ error: `Las siguientes cuotas no existen: ${missing.join(", ")}.` }, 404);
  }
  const installmentRowsById = new Map(installmentRows.map((r) => [r.installmentId, r]));

  // Cobros manuales CON póliza real: la póliza debe existir de verdad —
  // asegurado/compañía se resuelven SIEMPRE desde ella, nunca del body
  // (mismo criterio que POST /payments para su modo "vincular a póliza, sin
  // cuota"). isRivadavia sale de la compañía REAL de esa póliza — misma
  // fuente confiable que un installment.
  const policyManualIds = [...new Set(policyManualEntries.map((x) => x.item.policyId))];
  const policyManualRows = policyManualIds.length > 0 ? await db.select({
    policyId: policies.id,
    policyNumber: policies.policyNumber,
    policyType: policies.type,
    parentPolicyId: policies.parentPolicyId,
    policyStatus: policies.status,
    insuredId: policies.insuredId,
    insuredName: insureds.name,
    companyName: companies.name,
  }).from(policies)
    .innerJoin(insureds, eq(policies.insuredId, insureds.id))
    .innerJoin(companies, eq(policies.companyId, companies.id))
    .where(inArray(policies.id, policyManualIds))
    .all() : [];

  if (policyManualRows.length !== policyManualIds.length) {
    const foundPolicyIds = new Set(policyManualRows.map((r) => r.policyId));
    const missing = policyManualIds.filter((id) => !foundPolicyIds.has(id));
    return c.json({ error: `Las siguientes pólizas no existen: ${missing.join(", ")}.` }, 404);
  }
  const policyManualRowsById = new Map(policyManualRows.map((r) => [r.policyId, r]));

  interface ItemDisplay { insuredName: string | null; policyNumber: string | null; companyName: string | null }
  const contexts: BatchItemContext[] = new Array(regularItems.length);
  const displays: ItemDisplay[] = new Array(regularItems.length);

  for (const { item, idx } of installmentEntries) {
    const r = installmentRowsById.get(item.installmentId)!;
    contexts[idx] = {
      kind: "installment",
      installmentId: r.installmentId,
      policyId: r.policyId,
      insuredId: r.insuredId,
      amount: r.amount,
      installmentStatus: r.installmentStatus,
      rendered: r.rendered,
      policyStatus: r.policyStatus,
      isRivadavia: (r.companyName ?? "").toLowerCase().includes("rivadavia"),
      policyType: r.policyType,
      parentPolicyId: r.parentPolicyId,
      description: null,
      manualPayer: null, manualPolicyNumber: null, manualCompany: null,
    };
    displays[idx] = { insuredName: r.insuredName, policyNumber: r.policyNumber, companyName: r.companyName };
  }
  for (const { item, idx } of policyManualEntries) {
    const r = policyManualRowsById.get(item.policyId)!;
    contexts[idx] = {
      kind: "policy_manual_payment",
      installmentId: null,
      policyId: r.policyId,
      insuredId: r.insuredId,
      amount: item.amountCents / 100,
      installmentStatus: null,
      rendered: null,
      policyStatus: r.policyStatus,
      isRivadavia: (r.companyName ?? "").toLowerCase().includes("rivadavia"),
      policyType: r.policyType,
      parentPolicyId: r.parentPolicyId,
      description: item.description,
      manualPayer: null, manualPolicyNumber: null, manualCompany: null,
    };
    displays[idx] = { insuredName: r.insuredName, policyNumber: r.policyNumber, companyName: r.companyName };
  }
  // Imputación completamente manual: sin ninguna fila real detrás — ni
  // póliza ni asegurado. insuredId SIEMPRE null (no hay ninguna fuente real
  // de la que derivarlo; ver resolveBatchInsuredId). isRivadavia SIEMPRE
  // false: una compañía tipeada a mano no es una fuente confiable para un
  // recargo automático (a diferencia del standalone histórico en
  // POST /payments, que sí lo hace por compatibilidad con datos viejos —
  // ver comentario de cabecera de batches.ts para la decisión completa).
  for (const { item, idx } of manualEntries) {
    contexts[idx] = {
      kind: "manual_payment",
      installmentId: null,
      policyId: null,
      insuredId: null,
      amount: item.amountCents / 100,
      installmentStatus: null,
      rendered: null,
      policyStatus: null,
      isRivadavia: false,
      policyType: null,
      parentPolicyId: null,
      description: item.description,
      manualPayer: item.manualPayer, manualPolicyNumber: item.manualPolicyNumber, manualCompany: item.manualCompany,
    };
    displays[idx] = { insuredName: item.manualPayer, policyNumber: item.manualPolicyNumber, companyName: item.manualCompany };
  }

  // 3b. Contado del período (Migración 0037): mismas validaciones, en el
  // mismo orden, que POST /payment-batches/cash-period-payment — póliza real,
  // refacturación de esa póliza, importe de contado YA cargado (nunca del
  // body), todas las cuotas del período (todo o nada), cobrabilidad con la
  // fecha de pago y snapshot nominal/contado/descuento. Además: ninguna cuota
  // del período puede venir también como ítem suelto del mismo lote.
  let cashPeriod: {
    policyId: number;
    rebillingId: number | null;
    insuredId: number;
    periodInstallmentRows: Array<{ id: number; amount: number }>;
    periodInstallmentIds: number[];
    snapshot: { nominalAmountCents: number; cashAmountCents: number; discountAmountCents: number };
  } | null = null;
  if (cashPeriodItem) {
    const cpPolicy = await db.select({
      id: policies.id, status: policies.status, insuredId: policies.insuredId,
      cashPaymentAmountCents: policies.cashPaymentAmountCents,
    }).from(policies).where(eq(policies.id, cashPeriodItem.policyId)).get();
    if (!cpPolicy) return c.json({ error: `La póliza ${cashPeriodItem.policyId} del contado no existe.` }, 404);
    if (cpPolicy.status === "cancelada") return c.json({ error: "La póliza del contado está cancelada." }, 409);

    let cpCashAmountCents: number | null;
    if (cashPeriodItem.rebillingId !== null) {
      const rebilling = await db.select({
        id: rebillings.id, policyId: rebillings.policyId, cashPaymentAmountCents: rebillings.cashPaymentAmountCents,
      }).from(rebillings).where(eq(rebillings.id, cashPeriodItem.rebillingId)).get();
      if (!rebilling) return c.json({ error: "La refacturación del contado no existe." }, 404);
      if (rebilling.policyId !== cpPolicy.id) return c.json({ error: "La refacturación no pertenece a la póliza del contado." }, 400);
      cpCashAmountCents = rebilling.cashPaymentAmountCents;
    } else {
      cpCashAmountCents = cpPolicy.cashPaymentAmountCents;
    }
    if (cpCashAmountCents === null) {
      return c.json({
        error: "Este período no tiene un importe contado cargado. Cargalo primero en los datos de la póliza/refacturación para poder cobrarlo de contado.",
      }, 400);
    }

    const periodInstallmentRows = await db.select({
      id: policyInstallments.id, amount: policyInstallments.amount,
      status: policyInstallments.status, rendered: policyInstallments.rendered,
    }).from(policyInstallments)
      .where(and(
        eq(policyInstallments.policyId, cpPolicy.id),
        cashPeriodItem.rebillingId !== null
          ? eq(policyInstallments.rebillingId, cashPeriodItem.rebillingId)
          : isNull(policyInstallments.rebillingId),
        excludeDuplicateInstallments(),
      )).all();
    const periodInstallmentIds = periodInstallmentRows.map((r) => r.id);

    const overlapping = installmentIds.filter((id) => periodInstallmentIds.includes(id));
    if (overlapping.length > 0) {
      return c.json({
        error: `${overlapping.length === 1 ? `La cuota ${overlapping[0]} ya está incluida` : `Las cuotas ${overlapping.join(", ")} ya están incluidas`} ` +
          `en el contado del período. Quitalas del lote: el contado cancela todas las cuotas del período por su importe de contado.`,
        code: "CASH_PERIOD_INSTALLMENT_DUPLICATED_IN_BATCH",
        blockingInstallmentIds: overlapping,
      }, 400);
    }

    const cpConfirmedRows = periodInstallmentIds.length > 0
      ? await db.select({ installmentId: payments.installmentId }).from(payments)
        .where(and(inArray(payments.installmentId, periodInstallmentIds), eq(payments.status, "confirmado"))).all()
      : [];
    const cpConfirmedIds = new Set(cpConfirmedRows.map((p) => p.installmentId));
    try {
      assertAllInstallmentsEligibleForCashPeriod(periodInstallmentRows.map((r) => ({
        id: r.id, status: r.status, rendered: r.rendered, hasConfirmedPayment: cpConfirmedIds.has(r.id),
      })));
    } catch (e: any) {
      if (e instanceof CashPeriodPaymentValidationError) {
        return c.json({ error: e.message, blockingInstallmentIds: periodInstallmentIds }, 409);
      }
      throw e;
    }
    try {
      await assertInstallmentsCollectable(db, periodInstallmentIds, body.paymentDate);
    } catch (e: any) {
      if (e instanceof InstallmentNotCollectableError) {
        const r = cashPeriodNotCollectableResponse(e);
        return c.json(r.body, r.status);
      }
      throw e;
    }
    const nominalAmountCents = periodInstallmentRows.reduce((s, r) => s + Math.round(r.amount * 100), 0);
    let snapshot;
    try {
      snapshot = buildCashPeriodPaymentSnapshot(nominalAmountCents, cpCashAmountCents);
    } catch (e: any) {
      if (e instanceof CashPeriodPaymentValidationError) return c.json({ error: e.message }, 400);
      throw e;
    }
    cashPeriod = {
      policyId: cpPolicy.id,
      rebillingId: cashPeriodItem.rebillingId,
      insuredId: cpPolicy.insuredId,
      periodInstallmentRows: periodInstallmentRows.map((r) => ({ id: r.id, amount: r.amount })),
      periodInstallmentIds,
      snapshot,
    };
  }

  // 4. insuredId legacy del batch: DERIVADO de los ítems, nunca exigido ni
  // validado contra el body — un batch puede mezclar libremente ítems de
  // distintos asegurados (ver resolveBatchInsuredId). null si hay más de un
  // asegurado real entre los ítems, o si ninguno tiene uno. El asegurado del
  // contado cuenta como uno más.
  const derivedInsuredId = resolveBatchInsuredId(
    cashPeriod ? [...contexts, { insuredId: cashPeriod.insuredId } as BatchItemContext] : contexts
  );

  // 5. Estado de cada cuota + ausencia de pago confirmado ya existente.
  // Se distingue "ya pagada standalone" (batchId NULL) de "ya pertenece a
  // otro cobro por lote" (batchId NOT NULL) — mismo hecho de fondo (ya existe
  // un payment confirmado para esa cuota), pero el mensaje debe orientar al
  // usuario a la causa real en cada caso, no a una redacción genérica única.
  const alreadyPaidRows = await db.select({ installmentId: payments.installmentId, batchId: payments.batchId })
    .from(payments)
    .where(and(inArray(payments.installmentId, installmentIds), eq(payments.status, "confirmado")))
    .all();
  if (alreadyPaidRows.length > 0) {
    const standaloneIds = alreadyPaidRows.filter((p) => p.batchId == null).map((p) => p.installmentId);
    const batchChildIds = alreadyPaidRows.filter((p) => p.batchId != null).map((p) => p.installmentId);
    const messages = [
      ...standaloneIds.map((id) => `La cuota ${id} ya está pagada.`),
      ...batchChildIds.map((id) => `La cuota ${id} ya pertenece a otro cobro por lote.`),
    ];
    return c.json({
      error: messages.join(" "),
      blockingInstallmentIds: alreadyPaidRows.map((p) => p.installmentId),
    }, 409);
  }
  try {
    validateInstallmentsEligibility(contexts);
  } catch (e: any) {
    if (e instanceof PaymentBatchValidationError) return c.json({ error: e.message }, 409);
    throw e;
  }

  // Regla única de cobrabilidad (vigencia, cadena de renovación, fecha
  // operativa mínima, cancelaciones) — la misma que filtra
  // GET /installments/pending-for-payment y que valida POST /payments. Se
  // repite DENTRO de la transacción (legacy y titular), ver más abajo.
  // Cobros manuales con póliza (sin cuota): misma regla de posición que las
  // cuotas y el selector (decisión 2026-11-03), también dentro de la tx.
  try {
    await assertInstallmentsCollectable(db, installmentIds, body.paymentDate);
    await assertPoliciesCollectableForPayment(db, policyManualIds, body.paymentDate);
  } catch (e: any) {
    if (e instanceof InstallmentNotCollectableError) {
      const r = installmentNotCollectableResponse(e);
      return c.json(r.body, r.status);
    }
    if (e instanceof PolicyNotCollectableError) {
      const r = policyNotCollectableResponse(e);
      return c.json(r.body, r.status);
    }
    throw e;
  }

  // 6. Base = suma de las cuotas (importe exacto de cada una, sin parciales
  // — el body nunca manda un importe por cuota, ver normalizeBatchItems).
  // Migración 0037: el contado aporta su importe de CONTADO (nunca el
  // nominal de sus cuotas) y nunca genera recargo Pronto Pago (mismo
  // criterio que el cobro de contado individual); los recargos de abajo se
  // siguen calculando solo sobre los ítems comunes, con las reglas vigentes.
  const baseAmountCents = calculateBaseAmountCents(contexts) + (cashPeriod?.snapshot.cashAmountCents ?? 0);

  // 7. Grupo de los medios — mixed se rechaza antes de cualquier escritura.
  let splitGroup: SplitGroup;
  try {
    splitGroup = resolveBatchSplitGroup(normalizedSplits);
  } catch (e: any) {
    if (e instanceof PaymentBatchValidationError) return c.json({ error: e.message }, 400);
    throw e;
  }

  // 8. Recargos Pronto Pago aplicables: SURCHARGE_AMOUNT_CENTS por ítem Rivadavia (cuota o
  // cobro manual), solo si TODOS los medios son "own" — nunca por recibo ni
  // por póliza. calculateApplicableRivadaviaSurcharges devuelve los
  // contextos concretos (no ids: un cobro manual no tiene installmentId) —
  // se comparan por identidad de objeto contra `contexts`, con el que
  // comparten referencia porque salen de filtrar ese mismo array.
  const applyProntoPagoSurcharge = body.applyProntoPagoSurcharge !== false;
  const applicableSurchargeContexts = applyProntoPagoSurcharge
    ? calculateApplicableRivadaviaSurcharges(contexts, splitGroup)
    : [];
  const applicableSurchargeSet = new Set(applicableSurchargeContexts);
  const surchargeAmountCents = applicableSurchargeContexts.length * SURCHARGE_AMOUNT_CENTS;

  // 9. Total APLICADO = base + recargos (totals.totalReceivedCents — columna
  // legacy, sin cambio de nombre ni de significado: sigue siendo lo imputado
  // a cuotas, nunca dinero real por sí sola).
  const totals = calculateBatchTotals(baseAmountCents, surchargeAmountCents);

  // 10. Dinero real RECIBIDO vs APLICADO (Fase 2B — sobrantes/faltantes, ver
  // diagnóstico de diseño cerrado 2026-07-21 y Migración 0030).
  // receivedCents = SUM(splits) — dinero real: un cheque nunca se "achica"
  // para cerrar contra las cuotas elegidas (validateChecksMatchSplit, sin
  // cambios, sigue exigiendo que la suma de cheques cierre EXACTO contra su
  // split cheque — la diferencia se resuelve acá, a nivel de TOTAL del
  // cobro, nunca a nivel de un instrumento físico individual).
  // appliedCents = totals.totalReceivedCents, lo imputado a las cuotas
  // elegidas — no cambia con esta fase.
  //
  // Si difieren, el caller debe resolverlo EXPLÍCITAMENTE con
  // accountDifferenceResolution — el backend nunca inventa a qué asegurado
  // atribuir la diferencia, ni aplica un saldo a favor preexistente todavía
  // (fase posterior). Sin diferencia, comportamiento idéntico al de antes de
  // esta fase (ni siquiera se mira accountDifferenceResolution si vino).
  const appliedCents = totals.totalReceivedCents;
  const receivedCents = normalizedSplits.reduce((sum, s) => sum + s.amountCents, 0);

  // Migración 0037 — primera versión del contado en lote: lo recibido (los
  // cheques/medios por su importe real) debe coincidir EXACTO con lo
  // imputado (contado + cuotas comunes + recargos). Sin saldos, sin ajuste
  // por redondeo: esa resolución queda para el proyecto de saldos.
  if (cashPeriod && receivedCents !== appliedCents) {
    return c.json({
      error:
        `La suma de los medios ($${(receivedCents / 100).toFixed(2)}) no coincide con el total imputado del lote ` +
        `($${(appliedCents / 100).toFixed(2)}: contado del período + cuotas + recargos). En un lote con contado ` +
        `deben coincidir exactamente.`,
      code: "CASH_PERIOD_BATCH_AMOUNT_MISMATCH",
      receivedCents, appliedCents, differenceCents: receivedCents - appliedCents,
    }, 400);
  }

  let accountMovementToCreate: { type: "saldo_a_favor" | "saldo_deudor"; reason: string | null; differenceCents: number } | null = null;
  // Tolerancia de redondeo (payment_amount_adjustments, sin insuredId —
  // funciona igual con lote de un asegurado, multiasegurado o 100% manual,
  // ver validateRoundingAdjustment/MAX_ROUNDING_ADJUSTMENT_CENTS en
  // insured-account.ts). Nunca escribe en insured_account_movements.
  let roundingAdjustmentToCreate: { amountCents: number; reason: string } | null = null;

  // Etapa 1B-3-E: accountDifferenceResolution es EXCLUSIVO del camino
  // legacy — parseFundingRequest ya garantiza que viene null en modo
  // titular (mutuamente excluyentes, ver cabecera de
  // account-holder-funding-request.ts). En modo titular, la diferencia
  // real entre dinero recibido y nominal aplicado se explica siempre por
  // crédito/redondeo/deuda — nunca por este mecanismo.
  if (mode === "legacy") {
    const difference = calculateBatchReceivedAppliedDifference(receivedCents, appliedCents);

    if (difference.kind !== "exacto") {
      const expectedAction = difference.kind; // "saldo_a_favor" | "saldo_deudor" — sentido real de la diferencia (no aplica a ajuste_redondeo, que no tiene "sentido" fijo por asegurado)
      const resolution = body.accountDifferenceResolution;

      if (resolution == null || typeof resolution !== "object") {
        return c.json({
          error:
            `La suma de los medios ($${(receivedCents / 100).toFixed(2)}) no coincide con el total a aplicar a las cuotas ` +
            `($${(appliedCents / 100).toFixed(2)}). Indicá accountDifferenceResolution.action ("saldo_a_favor", ` +
            `"saldo_deudor" o "ajuste_redondeo") para continuar.`,
          code: "PAYMENT_BATCH_AMOUNT_DIFFERENCE",
          receivedCents, appliedCents, differenceCents: difference.differenceCents,
        }, 400);
      }

      if (resolution.action === "ajuste_redondeo") {
        // El backend nunca confía en que el frontend ya filtró el tope de $5 —
        // se revalida acá siempre, incluso si llega forzado con una diferencia
        // mayor. A diferencia de saldo_a_favor/saldo_deudor, no exige
        // derivedInsuredId (payment_amount_adjustments no tiene insuredId).
        try {
          validateRoundingAdjustment({ differenceCents: difference.differenceCents });
        } catch (e: any) {
          if (e instanceof InsuredAccountValidationError) return c.json({ error: e.message }, 400);
          throw e;
        }
        const reason = typeof resolution.reason === "string" && resolution.reason.trim()
          ? resolution.reason.trim()
          : ROUNDING_ADJUSTMENT_REASON;
        roundingAdjustmentToCreate = { amountCents: difference.differenceCents, reason };
      } else if (resolution.action === "saldo_a_favor" || resolution.action === "saldo_deudor") {
        if (resolution.action !== expectedAction) {
          return c.json({
            error:
              `accountDifferenceResolution.action ("${resolution.action}") no coincide con el sentido real de la diferencia ` +
              `("${expectedAction}").`,
          }, 400);
        }
        // Multiasegurado (Regla 5) y 100% manual_payment sin asegurado real
        // (Caso B) comparten la misma señal: resolveBatchInsuredId ya devuelve
        // null en ambos casos — ningún dueño único al que atribuir la diferencia.
        if (derivedInsuredId == null) {
          return c.json({
            error:
              "No se puede determinar un único asegurado real para asignar la diferencia de este cobro (el cobro mezcla más de " +
              "un asegurado, o es una imputación 100% manual sin asegurado real). Separá este cobro para poder generar el saldo.",
          }, 400);
        }
        if (resolution.action === "saldo_deudor") {
          const balanceCents = await loadActiveAccountHolderBalanceCents(db, derivedInsuredId);
          if (balanceCents > 0) {
            return c.json({ error: creditAvailableBeforeDebtMessage(balanceCents), code: "CREDIT_AVAILABLE_BEFORE_DEBT" }, 409);
          }
        }
        const reason = typeof resolution.reason === "string" && resolution.reason.trim() ? resolution.reason.trim() : null;
        try {
          validateInsuredAccountMovement({
            insuredId: derivedInsuredId,
            type: resolution.action,
            signedAmountCents: difference.differenceCents,
            reason,
          });
        } catch (e: any) {
          if (e instanceof InsuredAccountValidationError) return c.json({ error: e.message }, 400);
          throw e;
        }
        accountMovementToCreate = { type: resolution.action, reason, differenceCents: difference.differenceCents };
      } else {
        // Cualquier action fuera de las 3 soportadas hoy (incluido, a propósito,
        // un futuro "ajuste_manual"/"devolucion_inmediata" — Caso D, no
        // implementado todavía) se rechaza acá con un mensaje explícito, en vez
        // de caer silenciosamente a ningún branch.
        return c.json({ error: `accountDifferenceResolution.action no soportada en esta etapa: "${resolution.action}".` }, 400);
      }
    }
  }

  // Detección informativa de posibles cheques duplicados (banco+número contra
  // la cartera VIGENTE — ver loadActiveExistingChecksForDuplicateCheck, un
  // cheque de una operación anulada nunca cuenta). Nunca bloquea sola — solo
  // si hay coincidencia Y el caller no mandó confirmPossibleDuplicates:true.
  // La confirmación NO saltea ninguna otra validación (ya corrieron todas
  // arriba).
  const allNewChecks = splitsWithChecks.flatMap((s) => s.checks);
  if (allNewChecks.length > 0) {
    const bankNames = [...new Set(allNewChecks.map((chk) => chk.bankName))];
    const existingChecks = await loadActiveExistingChecksForDuplicateCheck(db, bankNames);

    const duplicates = allNewChecks
      .map((chk) => ({ bankName: chk.bankName, checkNumber: chk.checkNumber, matches: findPossibleCheckDuplicates(chk, existingChecks) }))
      .filter((d) => d.matches.length > 0);

    if (duplicates.length > 0 && body.confirmPossibleDuplicates !== true) {
      return c.json({
        error: "Se detectaron posibles cheques duplicados (mismo banco y número que cheques ya cargados). Confirmá para continuar.",
        code: "CHECK_POSSIBLE_DUPLICATE",
        duplicates,
      }, 409);
    }
  }

  // Etapa 1B-3-E — modo titular: conecta runAccountHolderFundingBatch (Etapa
  // 1B-3-C2, hasta ahora sin ningún caller) usando los MISMOS helpers de
  // inserción que el camino legacy de abajo (payment-batch-shared-inserts.ts)
  // vía callbacks — nunca una segunda versión del flujo de creación. Orden
  // real dentro de la transacción (ya implementado en
  // runAccountHolderFundingBatch, ver ese archivo): idempotencia -> batch ->
  // saldo/plan fresco -> splits+cheques y payments+recargos (un solo
  // callback, createChildRows) -> movimientos/ajuste + funding allocations
  // (persistAccountHolderFundingArtifacts) -> idempotencia completa (última
  // escritura).
  if (mode === "titular") {
    // Etapa 1B-3-E: destinations/realSplits/dependencies se construyen en
    // payment-batch-titular-dependencies.ts — mismo módulo que usan los
    // tests de integración, para que index.ts y los tests ejecuten
    // exactamente el mismo cableado (nunca dos versiones que puedan divergir).
    const { destinations, realSplits, childInsertItems } = buildTitularFundingInput({
      contexts, displays, applicableSurchargeContexts: applicableSurchargeSet, splitsWithChecks,
    });
    const dependencies = buildTitularFundingDependencies({
      derivedInsuredId,
      baseAmountCents: totals.baseAmountCents,
      surchargeAmountCents: totals.surchargeAmountCents,
      totalReceivedCents: totals.totalReceivedCents,
      receivedCents,
      paymentDate: body.paymentDate,
      // Etapa 1B-3-E: notes en modo titular usa el mismo valor YA recortado
      // que entró al fingerprint (parsed.dto.notes) — nunca `body.notes ||
      // null` sin recortar (eso es exclusivo del camino legacy, sin
      // cambios, ver más abajo).
      notes: parsed.dto.notes,
      createdBy: user.id,
      accountHolderInsuredId: parsed.dto.accountHolderInsuredId!,
      installmentIds,
      manualPolicyIds: policyManualIds,
      splitsWithChecks,
      childInsertItems,
    });

    try {
      const result = await runAccountHolderFundingBatch({
        db,
        createdBy: user.id,
        idempotencyKey: parsed.idempotencyKey!,
        requestFingerprint: parsed.fingerprint,
        accountHolderInsuredId: parsed.dto.accountHolderInsuredId!,
        paymentDate: body.paymentDate,
        destinations,
        realSplits,
        creditAppliedCents: parsed.dto.creditAppliedCents,
        roundingCoverageCents: parsed.dto.roundingCoverageCents,
        debtAuthorized: parsed.dto.debtAuthorized,
        debtReason: parsed.dto.debtReason,
        dependencies,
        endpoint: options.endpoint,
      });

      // responseSnapshot es un string opaco (ver account-holder-funding-batch.ts)
      // — nunca se confía en que sea JSON válido, ni siquiera cuando lo
      // acabamos de escribir nosotros mismos en buildResponseSnapshot: un
      // reintento puede haber releído la fila ganadora de OTRA request
      // (carrera UNIQUE) o de una ejecución previa. Un fallo acá nunca debe
      // filtrar el contenido corrupto ni el error de parseo — ver
      // formatAccountHolderFundingBatchSuccess.
      const formatted = formatAccountHolderFundingBatchSuccess(result);
      return c.json(formatted.body as any, formatted.status as any);
    } catch (e: any) {
      const mapped = mapAccountHolderFundingBatchError(e);
      if (mapped) return c.json(mapped.body as any, mapped.status as any);
      throw e;
    }
  }

  // 11-16. Todo o nada: batch, splits, hijos, recargos y recálculo de cuotas
  // en una sola transacción real.
  let batchId: number;
  try {
    batchId = await db.transaction(async (tx) => {
    // El batch se inserta PRIMERO — así la transacción abre en modo escritura
    // desde su primera sentencia (igual que antes de este cambio), en vez de
    // abrir con un SELECT (modo deferred) y recién escalar a escritura en el
    // primer INSERT — ese patrón generaba contención real de locks bajo
    // corridas concurrentes (comprobado: agregar el SELECT como primera
    // sentencia hizo que la suite completa de tests pasara de ~18s a >800s
    // con fallas intermitentes). El re-chequeo de la carrera (ver nota de
    // "LÍMITE CONOCIDO" arriba) sigue siendo real: si encuentra un pago
    // confirmado que no estaba antes, tira la excepción y toda la
    // transacción — incluido este insert — se revierte igual.
    //
    // Etapa 1B-3-E: batch/race-check/splits+cheques/hijos+recargos ahora se
    // insertan vía payment-batch-shared-inserts.ts — mismos inserts, mismo
    // orden, mismos valores que antes de esta etapa (reutilizados también
    // por el modo titular de arriba, nunca una segunda versión).
    const batch = await insertPaymentBatchRow(tx, {
      insuredId: derivedInsuredId,
      baseAmountCents: totals.baseAmountCents,
      surchargeAmountCents: totals.surchargeAmountCents,
      totalReceivedCents: totals.totalReceivedCents,
      // Fase 2B: dinero real recibido — SIEMPRE SUM(splits), sin excepción
      // (Regla 3), esté o no esté "exacto" contra lo aplicado.
      receivedAmountCents: receivedCents,
      paymentDate: body.paymentDate,
      notes: body.notes || null,
      createdBy: user.id,
    });

    // Re-chequeo DENTRO de la transacción real, ya en modo escritura (ver
    // comentario arriba). Si otra request confirmó un pago para alguna de
    // estas cuotas entre el chequeo de más arriba (fuera de la tx) y este
    // punto, se aborta acá — el rollback deshace también el insert del batch
    // recién hecho, así que no queda nada a medias.
    await checkInstallmentPaymentRace(tx, installmentIds);
    // Regla única de cobrabilidad, revalidada con el estado real dentro de la
    // transacción: si algo cambió desde la validación de arriba, el throw
    // revierte también el insert del batch.
    await assertInstallmentsCollectable(tx, installmentIds, body.paymentDate);
    await assertPoliciesCollectableForPayment(tx, policyManualIds, body.paymentDate);

    // Splits uno por uno (no bulk) porque cada split cheque necesita su
    // propio id ya generado antes de poder insertar los cheques que cuelgan
    // de él — nunca se confía en un id de split que mande el frontend.
    await insertBatchSplitsAndChecks(tx, batch.id, splitsWithChecks, user.id);

    // Único hijo "sin ambigüedad" del batch — solo se usa para
    // relatedPaymentId/relatedInstallmentId de un eventual saldo_deudor (ver
    // más abajo). Con 2+ ítems no hay forma no ambigua de elegir "la cuota
    // relacionada" entre varias, así que esos campos quedan null a propósito
    // (decisión documentada, ver Regla 4C del pedido).
    const childInsertItems: BatchChildContextForInsert[] = contexts.map((ctxItem, idx) => ({
      ctxItem, display: displays[idx]!, hasSurcharge: applicableSurchargeSet.has(ctxItem),
    }));
    const { singleChildId } = await insertBatchChildren(tx, batch.id, childInsertItems, body.paymentDate, user.id);

    // Migración 0037 — contado del período dentro del lote: mismo registro
    // que el cobro de contado individual (cash_period_payments con el
    // snapshot + un hijo por cuota a su nominal, paymentMethod "contado"),
    // pero cada hijo queda vinculado a su contado (cash_period_payment_id)
    // para distinguirlo de las cuotas comunes del mismo lote. Carrera y
    // cobrabilidad se revalidan acá, dentro de la transacción real.
    if (cashPeriod) {
      await checkInstallmentPaymentRace(tx, cashPeriod.periodInstallmentIds);
      try {
        await assertInstallmentsCollectable(tx, cashPeriod.periodInstallmentIds, body.paymentDate);
      } catch (e: any) {
        if (e instanceof InstallmentNotCollectableError) throw new CashPeriodNotCollectableInBatchError(e);
        throw e;
      }
      const [cpp] = await tx.insert(cashPeriodPayments).values({
        paymentBatchId: batch.id,
        policyId: cashPeriod.policyId,
        rebillingId: cashPeriod.rebillingId,
        nominalAmountCents: cashPeriod.snapshot.nominalAmountCents,
        cashAmountCents: cashPeriod.snapshot.cashAmountCents,
        discountAmountCents: cashPeriod.snapshot.discountAmountCents,
        status: "confirmado",
        rendered: 0,
        createdBy: user.id,
        createdAt: new Date(),
      }).returning();
      for (const inst of cashPeriod.periodInstallmentRows) {
        await tx.insert(payments).values({
          policyId: cashPeriod.policyId, installmentId: inst.id, amount: inst.amount,
          paymentMethod: "contado", paymentDate: body.paymentDate,
          status: "confirmado", batchId: batch.id, createdBy: user.id,
          cashPeriodPaymentId: cpp!.id,
        });
        await recalculateInstallmentPaymentStatus(tx, inst.id);
      }
    }

    // Fase 2B: movimiento de cuenta corriente por la diferencia
    // recibido/aplicado, ya validado por completo antes de abrir esta
    // transacción (derivedInsuredId real único + accountDifferenceResolution
    // consistente) — acá solo se escribe.
    if (accountMovementToCreate) {
      // Revalidación de "crédito antes que deuda" con el saldo leído dentro de
      // la transacción (ya en modo escritura) — si entró crédito mientras
      // tanto, se revierte todo.
      if (accountMovementToCreate.type === "saldo_deudor") {
        const balanceCents = await loadActiveAccountHolderBalanceCents(tx, derivedInsuredId!);
        if (balanceCents > 0) throw new CreditAvailableBeforeDebtError(creditAvailableBeforeDebtMessage(balanceCents));
      }
      const singleItem = contexts.length === 1 ? contexts[0]! : null;
      await tx.insert(insuredAccountMovements).values({
        insuredId: derivedInsuredId!,
        type: accountMovementToCreate.type,
        signedAmountCents: accountMovementToCreate.differenceCents,
        status: "activo",
        originBatchId: batch.id,
        relatedPaymentId: accountMovementToCreate.type === "saldo_deudor" ? singleChildId : null,
        relatedInstallmentId:
          accountMovementToCreate.type === "saldo_deudor" && singleItem?.kind === "installment"
            ? singleItem.installmentId
            : null,
        reason: accountMovementToCreate.reason,
        createdBy: user.id,
        createdAt: new Date(),
      });
    }

    // Tolerancia de redondeo — ya validada por completo antes de abrir esta
    // transacción (abs<=500 centavos, sin exigir ningún asegurado real).
    // paymentBatchId es la única referencia (XOR de la migración 0030); nunca
    // se escribe insuredId ni se toca insured_account_movements.
    if (roundingAdjustmentToCreate) {
      await tx.insert(paymentAmountAdjustments).values({
        paymentBatchId: batch.id,
        amountCents: roundingAdjustmentToCreate.amountCents,
        reason: roundingAdjustmentToCreate.reason,
        authorizedBy: user.id,
        createdBy: user.id,
        createdAt: new Date(),
      });
    }

    return batch.id;
    });
  } catch (e: any) {
    if (e instanceof PaymentBatchRaceConditionError) {
      return c.json({ error: e.message, blockingInstallmentIds: e.installmentIds }, 409);
    }
    if (e instanceof CashPeriodNotCollectableInBatchError) {
      const r = cashPeriodNotCollectableResponse(e.inner);
      return c.json(r.body, r.status);
    }
    if (e instanceof InstallmentNotCollectableError) {
      const r = installmentNotCollectableResponse(e);
      return c.json(r.body, r.status);
    }
    if (e instanceof PolicyNotCollectableError) {
      const r = policyNotCollectableResponse(e);
      return c.json(r.body, r.status);
    }
    // Contención real de escritura (dos requests verdaderamente simultáneas
    // — no solo secuenciales, ver "LÍMITE CONOCIDO" arriba). SQLite/libsql
    // puede rechazar la segunda transacción con SQLITE_BUSY en vez de
    // encolarla — se mapea a 409 en vez de dejar escapar un 500 crudo, para
    // que el frontend lo trate igual que cualquier otro conflicto de lote.
    if (e instanceof CreditAvailableBeforeDebtError) {
      return c.json({ error: e.message, code: "CREDIT_AVAILABLE_BEFORE_DEBT" }, 409);
    }
    const code = e?.code ?? e?.cause?.code;
    if (code === "SQLITE_BUSY" || code === "SQLITE_LOCKED") {
      return c.json({ error: "Otra operación está en curso sobre estas cuotas — reintentá en unos segundos." }, 409);
    }
    throw e;
  }

  return c.json({ id: batchId }, 201);
}

// Regla "crédito antes que deuda" en el camino legacy de "Cobrar en lote"
// (accountDifferenceResolution=saldo_deudor): ese camino nunca aplica saldo a
// favor, así que si el asegurado TIENE saldo disponible no puede generarse
// deuda nueva — hay que usar el modo titular para aplicarlo primero. Se
// chequea antes y otra vez dentro de la transacción.
class CreditAvailableBeforeDebtError extends Error {}

// Migración 0037: una cuota del contado dejó de ser cobrable entre la
// validación previa y la transacción de un lote mixto — se responde con el
// mensaje de período (cashPeriodNotCollectableResponse), no el de cuota suelta.
class CashPeriodNotCollectableInBatchError extends Error {
  constructor(public readonly inner: InstallmentNotCollectableError) {
    super(inner.message);
  }
}

function creditAvailableBeforeDebtMessage(balanceCents: number): string {
  return `El asegurado tiene saldo a favor disponible ($${(balanceCents / 100).toFixed(2)}): aplicalo con "Titular de cuenta" antes de generar un saldo deudor.`;
}

// ─── PAGO INDIVIDUAL CON SALDO (POST /payments/account-funded) ───────────────
// "Imputar pago" con saldo a favor / deuda autorizada / sobrante: se persiste
// como lote con titular de UN ítem reutilizando createPaymentBatchFromBody
// (mismo plan, idempotencia, Caja, rendición y anulación que "Cobrar en
// lote"). El titular SIEMPRE es el asegurado de la póliza, resuelto acá desde
// la base — el body nunca lo aporta (ver individual-account-funding-request.ts).
// Se identifica como pago individual por la fila de idempotencia con endpoint
// ACCOUNT_FUNDED_PAYMENT_ENDPOINT, nunca por texto libre.
app.post("/payments/account-funded", requireAuth(async (c: any) => {
  const user = c.get("user");
  const rawBody = await c.req.json().catch(() => null);

  let request: IndividualAccountFundedRequest;
  try {
    request = parseIndividualAccountFundedRequest(rawBody);
  } catch (e: any) {
    if (e instanceof IndividualAccountFundingRequestError) return c.json({ error: e.message }, 400);
    throw e;
  }

  const row = await db.select({
    installmentPolicyId: policyInstallments.policyId,
    policyInsuredId: policies.insuredId,
  }).from(policyInstallments)
    .innerJoin(policies, eq(policyInstallments.policyId, policies.id))
    .where(eq(policyInstallments.id, request.installmentId))
    .get();
  if (!row) return c.json({ error: "La cuota indicada no existe." }, 404);
  if (row.installmentPolicyId !== request.policyId) {
    return c.json({ error: "La cuota indicada no pertenece a la póliza indicada." }, 400);
  }
  if (row.policyInsuredId == null) {
    return c.json({ error: "La póliza no tiene asegurado: no hay titular de cuenta para aplicar saldo." }, 400);
  }

  let batchBody: Record<string, unknown>;
  try {
    batchBody = buildIndividualAccountFundedBatchBody(request, row.policyInsuredId);
  } catch (e: any) {
    if (e instanceof AccountHolderFundingRequestError) return c.json({ error: e.message }, 400);
    throw e;
  }
  return createPaymentBatchFromBody(c, user, batchBody, { endpoint: ACCOUNT_FUNDED_PAYMENT_ENDPOINT, allowZeroRealSplits: true });
}));

// ─── PAGO DE CONTADO POR PERÍODO DE FACTURACIÓN (Migración 0034) ──────────
//
// Endpoint DEDICADO — no un modo más de POST /payment-batches de arriba, a
// propósito: ese endpoint calcula baseAmountCents/totalReceivedCents SIEMPRE
// como la suma nominal de las cuotas elegidas (calculateBaseAmountCents), y
// cualquier diferencia contra el dinero real dispara accountDifferenceResolution
// (sobrante/faltante, Fase 2B) — exactamente lo que este flujo NUNCA debe
// hacer con el descuento comercial. Aislar la lógica acá evita tener que
// abrir un "modo contado" condicional en 700 líneas de la ruta general, con
// el riesgo de que un descuento termine filtrándose por ese camino.
//
// Todo o nada (Regla 5): se resuelven TODAS las cuotas del período server-side
// (nunca se aceptan installmentIds del body — a diferencia del batch general,
// acá no hay "carrito", el período completo es la única unidad posible). El
// importe contado tampoco viene del body: es SIEMPRE el ya cargado en
// policies/rebillings.cashPaymentAmountCents (Regla 2 — "debe cargarse antes
// del cobro"), nunca inventado en el momento del cobro.
app.post("/payment-batches/cash-period-payment", requireAuth(async (c: any) => {
  const user = c.get("user");
  const body = await c.req.json();

  if (!body.paymentDate || !/^\d{4}-\d{2}-\d{2}$/.test(body.paymentDate)) {
    return c.json({ error: "Falta o es inválida la fecha de pago (YYYY-MM-DD)." }, 400);
  }
  const policyId = Number(body.policyId);
  if (!Number.isFinite(policyId) || policyId <= 0) {
    return c.json({ error: "policyId inválido." }, 400);
  }
  const rebillingId = body.rebillingId == null ? null : Number(body.rebillingId);
  if (rebillingId !== null && (!Number.isFinite(rebillingId) || rebillingId <= 0)) {
    return c.json({ error: "rebillingId inválido." }, 400);
  }

  let normalizedSplits;
  try {
    normalizedSplits = normalizeBatchSplits(body.splits);
  } catch (e: any) {
    if (e instanceof PaymentBatchValidationError) return c.json({ error: e.message }, 400);
    throw e;
  }

  interface SplitWithChecks { split: NormalizedPaymentBatchSplit; checks: NormalizedReceivedCheck[] }
  let splitsWithChecks: SplitWithChecks[];
  try {
    splitsWithChecks = normalizedSplits.map((split, i) => {
      const rawChecks = body.splits[i]?.checks;
      if (split.method === "cheque") {
        if (!Array.isArray(rawChecks) || rawChecks.length === 0) {
          throw new PaymentBatchValidationError(`El split cheque (medio ${i + 1}) debe incluir al menos un cheque.`);
        }
        const checks = rawChecks.map((raw: any, j: number) => normalizeReceivedCheck(raw, `cheque ${j + 1} del medio ${i + 1}`));
        const totalsCheck = validateChecksMatchSplit(checks, split.amountCents);
        if (!totalsCheck.valid) throw new PaymentBatchValidationError(totalsCheck.errorMessage!);
        return { split, checks };
      }
      if (Array.isArray(rawChecks) && rawChecks.length > 0) {
        throw new PaymentBatchValidationError(`El medio ${i + 1} (${split.method}) no puede incluir cheques.`);
      }
      return { split, checks: [] };
    });
  } catch (e: any) {
    if (e instanceof PaymentBatchValidationError || e instanceof ReceivedCheckValidationError) {
      return c.json({ error: e.message }, 400);
    }
    throw e;
  }

  let splitGroup: SplitGroup;
  try {
    splitGroup = resolveBatchSplitGroup(normalizedSplits);
  } catch (e: any) {
    if (e instanceof PaymentBatchValidationError) return c.json({ error: e.message }, 400);
    throw e;
  }
  void splitGroup; // sin recargos Pronto Pago en este flujo — ver comentario más abajo.

  // 1. Póliza real — asegurado/compañía SIEMPRE se derivan de ella, nunca del body.
  const policy = await db.select({
    id: policies.id, status: policies.status, insuredId: policies.insuredId,
    cashPaymentAmountCents: policies.cashPaymentAmountCents,
  }).from(policies).where(eq(policies.id, policyId)).get();
  if (!policy) return c.json({ error: "La póliza no existe." }, 404);
  if (policy.status === "cancelada") return c.json({ error: "La póliza está cancelada." }, 409);

  // 2. Importe contado del período — SIEMPRE el ya cargado (Regla 2), nunca
  // el del body. rebillingId debe pertenecer de verdad a esta póliza.
  let cashAmountCents: number | null;
  if (rebillingId !== null) {
    const rebilling = await db.select({
      id: rebillings.id, policyId: rebillings.policyId, cashPaymentAmountCents: rebillings.cashPaymentAmountCents,
    }).from(rebillings).where(eq(rebillings.id, rebillingId)).get();
    if (!rebilling) return c.json({ error: "La refacturación no existe." }, 404);
    if (rebilling.policyId !== policyId) return c.json({ error: "La refacturación no pertenece a esta póliza." }, 400);
    cashAmountCents = rebilling.cashPaymentAmountCents;
  } else {
    cashAmountCents = policy.cashPaymentAmountCents;
  }
  if (cashAmountCents === null) {
    return c.json({
      error: "Este período no tiene un importe contado cargado. Cargalo primero en los datos de la póliza/refacturación para poder pagarlo de contado.",
    }, 400);
  }

  // 3. Todas las cuotas del período (Regla 5 — todo o nada, server-side,
  // nunca desde el body) + elegibilidad.
  const periodInstallmentRows = await db.select({
    id: policyInstallments.id, amount: policyInstallments.amount,
    status: policyInstallments.status, rendered: policyInstallments.rendered,
  }).from(policyInstallments)
    .where(and(
      eq(policyInstallments.policyId, policyId),
      rebillingId !== null ? eq(policyInstallments.rebillingId, rebillingId) : isNull(policyInstallments.rebillingId),
      // Migración 0035: una cuota duplicada no es parte del período real.
      excludeDuplicateInstallments(),
    )).all();

  const periodInstallmentIds = periodInstallmentRows.map((r) => r.id);
  const confirmedPaymentRows = periodInstallmentIds.length > 0
    ? await db.select({ installmentId: payments.installmentId }).from(payments)
      .where(and(inArray(payments.installmentId, periodInstallmentIds), eq(payments.status, "confirmado")))
      .all()
    : [];
  const confirmedInstallmentIds = new Set(confirmedPaymentRows.map((p) => p.installmentId));

  const eligibilityRows: CashPeriodInstallmentForEligibility[] = periodInstallmentRows.map((r) => ({
    id: r.id, status: r.status, rendered: r.rendered, hasConfirmedPayment: confirmedInstallmentIds.has(r.id),
  }));
  try {
    assertAllInstallmentsEligibleForCashPeriod(eligibilityRows);
  } catch (e: any) {
    if (e instanceof CashPeriodPaymentValidationError) {
      return c.json({ error: e.message, blockingInstallmentIds: periodInstallmentIds }, 409);
    }
    throw e;
  }
  // Regla única de cobrabilidad aplicada a TODAS las cuotas del período
  // (todo o nada, igual que la elegibilidad de arriba) — mismo criterio que
  // el cobro individual y por lote. Se repite dentro de la transacción.
  // Una cuota anterior a la fecha operativa mínima bloquea el período entero
  // con un mensaje explícito (cashPeriodNotCollectableResponse).
  try {
    await assertInstallmentsCollectable(db, periodInstallmentIds, body.paymentDate);
  } catch (e: any) {
    if (e instanceof InstallmentNotCollectableError) {
      const r = cashPeriodNotCollectableResponse(e);
      return c.json(r.body, r.status);
    }
    throw e;
  }

  // 4. Nominal real + snapshot (Regla 3 revalidada siempre acá, nunca solo
  // al cargar el dato — el plan pudo haberse reconstruido después).
  const nominalAmountCents = periodInstallmentRows.reduce((s, r) => s + Math.round(r.amount * 100), 0);
  let snapshot;
  try {
    snapshot = buildCashPeriodPaymentSnapshot(nominalAmountCents, cashAmountCents);
  } catch (e: any) {
    if (e instanceof CashPeriodPaymentValidationError) return c.json({ error: e.message }, 400);
    throw e;
  }

  // 5. Tolerancia de redondeo (diferencia REAL de instrumentos, nunca el
  // descuento comercial): los medios pueden diferir del importe contado
  // contractual (snapshot.cashAmountCents) hasta $5 inclusive, solo con
  // aceptación explícita — mismo mecanismo auditado que POST
  // /payment-batches (payment_amount_adjustments), pero acá SOLO se acepta
  // "ajuste_redondeo": a diferencia de un lote común, el importe contado ya
  // es un número fijo conocido de antemano (cargado previamente en el
  // período) — cualquier diferencia contra él es un error de captura del
  // instrumento, NUNCA una decisión de cuenta corriente del asegurado
  // (saldo_a_favor/saldo_deudor quedan fuera de este flujo a propósito: el
  // "descuento" ya vive en discountAmountCents, nunca se reinterpreta como
  // faltante/sobrante de cuenta corriente).
  const receivedCents = normalizedSplits.reduce((s, sp) => s + sp.amountCents, 0);
  const difference = calculateBatchReceivedAppliedDifference(receivedCents, snapshot.cashAmountCents);
  let roundingAdjustmentToCreate: { amountCents: number; reason: string } | null = null;
  if (difference.kind !== "exacto") {
    const resolution = body.accountDifferenceResolution;
    if (resolution == null || typeof resolution !== "object") {
      return c.json({
        error:
          `La suma de los medios ($${(receivedCents / 100).toFixed(2)}) no coincide con el importe contado a cobrar ` +
          `($${(snapshot.cashAmountCents / 100).toFixed(2)}). Indicá accountDifferenceResolution.action ("ajuste_redondeo") para continuar.`,
        code: "CASH_PERIOD_PAYMENT_AMOUNT_DIFFERENCE",
        receivedCents, cashAmountCents: snapshot.cashAmountCents, differenceCents: difference.differenceCents,
      }, 400);
    }
    if (resolution.action !== "ajuste_redondeo") {
      return c.json({
        error:
          `Una diferencia entre los medios y el importe contado de un período solo puede resolverse como "ajuste_redondeo" ` +
          `— nunca como saldo a favor/deudor (el importe contado ya es un descuento comercial fijo, no una diferencia de cuenta corriente).`,
      }, 400);
    }
    try {
      validateRoundingAdjustment({ differenceCents: difference.differenceCents });
    } catch (e: any) {
      if (e instanceof InsuredAccountValidationError) return c.json({ error: e.message }, 400);
      throw e;
    }
    const reason = typeof resolution.reason === "string" && resolution.reason.trim()
      ? resolution.reason.trim()
      : ROUNDING_ADJUSTMENT_REASON;
    roundingAdjustmentToCreate = { amountCents: difference.differenceCents, reason };
  }

  // Detección informativa de posibles cheques duplicados — mismo criterio
  // que POST /payment-batches.
  const allNewChecks = splitsWithChecks.flatMap((s) => s.checks);
  if (allNewChecks.length > 0) {
    const bankNames = [...new Set(allNewChecks.map((chk) => chk.bankName))];
    const existingChecks = await loadActiveExistingChecksForDuplicateCheck(db, bankNames);
    const duplicates = allNewChecks
      .map((chk) => ({ bankName: chk.bankName, checkNumber: chk.checkNumber, matches: findPossibleCheckDuplicates(chk, existingChecks) }))
      .filter((d) => d.matches.length > 0);
    if (duplicates.length > 0 && body.confirmPossibleDuplicates !== true) {
      return c.json({
        error: "Se detectaron posibles cheques duplicados (mismo banco y número que cheques ya cargados). Confirmá para continuar.",
        code: "CHECK_POSSIBLE_DUPLICATE",
        duplicates,
      }, 409);
    }
  }

  let result: { batchId: number; cashPeriodPaymentId: number };
  try {
    result = await db.transaction(async (tx) => {
      const [batch] = await tx.insert(paymentBatches).values({
        insuredId: policy.insuredId,
        // Regla 5/7: SIEMPRE el importe contado — nunca la suma nominal.
        // Sin recargos Pronto Pago (una modalidad de descuento comercial no
        // combina con un recargo por pronto pago — ver informe de diagnóstico).
        baseAmountCents: snapshot.cashAmountCents,
        surchargeAmountCents: 0,
        // totalReceivedCents = APLICADO — SIEMPRE el contado contractual,
        // nunca el real: es lo que cancela las cuotas y lo que se rinde a la
        // compañía (Regla 5/7), sin importar si los instrumentos entregados
        // difirieron en centavos (tolerancia de redondeo). receivedAmountCents
        // = dinero REAL recibido (SUM(splits)) — puede diferir hasta $5 con
        // aceptación explícita (ver difference/roundingAdjustmentToCreate
        // arriba); nunca el contado si hay ajuste, para que Caja lo capee
        // igual que cualquier otro lote con diferencia real/aplicado.
        totalReceivedCents: snapshot.cashAmountCents,
        receivedAmountCents: receivedCents,
        paymentDate: body.paymentDate,
        status: "confirmado",
        notes: body.notes || null,
        createdBy: user.id,
      }).returning();

      // Re-chequeo dentro de la transacción real (mismo patrón que POST
      // /payment-batches — PaymentBatchRaceConditionError).
      const raceCheck = await tx.select({ installmentId: payments.installmentId }).from(payments)
        .where(and(inArray(payments.installmentId, periodInstallmentIds), eq(payments.status, "confirmado")))
        .all();
      if (raceCheck.length > 0) {
        throw new PaymentBatchRaceConditionError(raceCheck.map((p: any) => p.installmentId));
      }
      await assertInstallmentsCollectable(tx, periodInstallmentIds, body.paymentDate);

      for (const { split, checks } of splitsWithChecks) {
        const [insertedSplit] = await tx.insert(paymentBatchSplits).values({
          batchId: batch!.id, method: split.method, amountCents: split.amountCents, notes: split.notes,
        }).returning();
        if (checks.length > 0) {
          await tx.insert(receivedChecks).values(checks.map((chk) => ({
            batchSplitId: insertedSplit!.id,
            checkNumber: chk.checkNumber, bankName: chk.bankName, bankCode: chk.bankCode,
            drawerName: chk.drawerName, drawerDocument: chk.drawerDocument,
            issueDate: chk.issueDate, dueDate: chk.dueDate, amountCents: chk.amountCents,
            currency: chk.currency, status: "en_cartera", notes: chk.notes,
            receivedAt: new Date(), createdBy: user.id, createdAt: new Date(), updatedAt: new Date(),
          })));
        }
      }

      // Regla 5/6: NUNCA insured_account_movements por el descuento — no se
      // llama a ese camino en absoluto acá (el descuento comercial vive
      // únicamente en discountAmountCents). payment_amount_adjustments SÍ se
      // usa, pero solo para la diferencia REAL de instrumentos (redondeo),
      // nunca para el descuento — ver roundingAdjustmentToCreate arriba.
      // Se inserta ANTES que los hijos (Migración 0037): cada hijo guarda su
      // cash_period_payment_id.
      const [cashPeriodPayment] = await tx.insert(cashPeriodPayments).values({
        paymentBatchId: batch!.id,
        policyId,
        rebillingId,
        nominalAmountCents: snapshot.nominalAmountCents,
        cashAmountCents: snapshot.cashAmountCents,
        discountAmountCents: snapshot.discountAmountCents,
        status: "confirmado",
        rendered: 0,
        createdBy: user.id,
        createdAt: new Date(),
      }).returning();

      // Cada cuota queda pagada por su importe NOMINAL completo (trazabilidad
      // hacia la compañía intacta) — el descuento vive únicamente en
      // cash_period_payments, nunca prorrateado entre las cuotas.
      for (const inst of periodInstallmentRows) {
        await tx.insert(payments).values({
          policyId, installmentId: inst.id, amount: inst.amount,
          paymentMethod: "contado", paymentDate: body.paymentDate,
          status: "confirmado", batchId: batch!.id, createdBy: user.id,
          cashPeriodPaymentId: cashPeriodPayment!.id,
        });
        await recalculateInstallmentPaymentStatus(tx, inst.id);
      }

      if (roundingAdjustmentToCreate) {
        await tx.insert(paymentAmountAdjustments).values({
          paymentBatchId: batch!.id,
          amountCents: roundingAdjustmentToCreate.amountCents,
          reason: roundingAdjustmentToCreate.reason,
          authorizedBy: user.id,
          createdBy: user.id,
          createdAt: new Date(),
        });
      }

      return { batchId: batch!.id, cashPeriodPaymentId: cashPeriodPayment!.id };
    });
  } catch (e: any) {
    if (e instanceof PaymentBatchRaceConditionError) {
      return c.json({ error: e.message, blockingInstallmentIds: e.installmentIds }, 409);
    }
    if (e instanceof InstallmentNotCollectableError) {
      const r = cashPeriodNotCollectableResponse(e);
      return c.json(r.body, r.status);
    }
    const code = e?.code ?? e?.cause?.code;
    if (code === "SQLITE_BUSY" || code === "SQLITE_LOCKED") {
      return c.json({ error: "Otra operación está en curso sobre este período — reintentá en unos segundos." }, 409);
    }
    throw e;
  }

  return c.json({
    id: result.batchId,
    cashPeriodPaymentId: result.cashPeriodPaymentId,
    nominalAmountCents: snapshot.nominalAmountCents,
    cashAmountCents: snapshot.cashAmountCents,
    discountAmountCents: snapshot.discountAmountCents,
    // Auditable por separado del contado contractual (Regla del ajuste de
    // redondeo): dinero real recibido (puede diferir hasta $5) y el ajuste
    // registrado, si hubo alguno — 0/null cuando cerró exacto.
    actualReceivedCents: receivedCents,
    roundingAdjustmentCents: roundingAdjustmentToCreate?.amountCents ?? 0,
    commissionBaseAmountCents: getCommissionBaseAmountCents(snapshot),
    installmentIds: periodInstallmentIds,
  }, 201);
}));

// GET /api/cash-period-payments/:batchId — detalle de auditoría de un cobro
// de período de contado, por payment_batch_id (1:1). Usado por el
// comprobante (Regla 8: "Pago contado", período, total nominal, descuento,
// importe contado, cuotas canceladas) y por cualquier consumidor futuro de
// la base de comisión real (Regla 9).
app.get("/cash-period-payments/:batchId", requireAuth(async (c: any) => {
  const batchId = Number(c.req.param("batchId"));
  const row = await db.select().from(cashPeriodPayments).where(eq(cashPeriodPayments.paymentBatchId, batchId)).get();
  if (!row) return c.json({ error: "Este cobro no es un pago de contado por período." }, 404);

  const [policy, rebilling, children, batchRow, adjustmentRow] = await Promise.all([
    db.select({ id: policies.id, policyNumber: policies.policyNumber, insuredId: policies.insuredId, insuredName: insureds.name, companyName: companies.name })
      .from(policies)
      .innerJoin(insureds, eq(policies.insuredId, insureds.id))
      .innerJoin(companies, eq(policies.companyId, companies.id))
      .where(eq(policies.id, row.policyId)).get(),
    row.rebillingId != null
      ? db.select({ id: rebillings.id, billingStart: rebillings.billingStart, billingEnd: rebillings.billingEnd })
        .from(rebillings).where(eq(rebillings.id, row.rebillingId)).get()
      : Promise.resolve(null),
    db.select({
      id: payments.id, installmentId: payments.installmentId, amount: payments.amount,
      number: policyInstallments.number, dueDate: policyInstallments.dueDate,
    }).from(payments)
      .leftJoin(policyInstallments, eq(payments.installmentId, policyInstallments.id))
      // Solo las cuotas de ESTE contado (Migración 0037) — en un lote mixto
      // el resto de los hijos son cuotas comunes de otras pólizas.
      .where(eq(payments.cashPeriodPaymentId, row.id)).all(),
    db.select({ receivedAmountCents: paymentBatches.receivedAmountCents }).from(paymentBatches).where(eq(paymentBatches.id, batchId)).get(),
    db.select({ amountCents: paymentAmountAdjustments.amountCents }).from(paymentAmountAdjustments)
      .where(eq(paymentAmountAdjustments.paymentBatchId, batchId)).get(),
  ]);
  const mixedBatch = !!(await db.select({ id: payments.id }).from(payments)
    .where(and(eq(payments.batchId, batchId), isNull(payments.cashPeriodPaymentId))).get());

  return c.json({
    ...row,
    // Auditable por separado del contado contractual (row.cashAmountCents):
    // dinero real recibido y el ajuste por redondeo registrado, si hubo
    // alguno (0/null si cerró exacto) — ver POST
    // /payment-batches/cash-period-payment para la regla completa.
    // Lote mixto (Migración 0037): lo recibido del lote paga también otras
    // cuotas y debe coincidir exacto con lo imputado — al contado le
    // corresponde exactamente su importe de contado.
    actualReceivedCents: mixedBatch ? row.cashAmountCents : (batchRow?.receivedAmountCents ?? row.cashAmountCents),
    mixedBatch,
    roundingAdjustmentCents: adjustmentRow?.amountCents ?? 0,
    commissionBaseAmountCents: getCommissionBaseAmountCents(row),
    policy,
    rebilling,
    cancelledInstallments: children.sort((a: any, b: any) => (a.number ?? 0) - (b.number ?? 0)),
  }, 200);
}));

// ─── Identificación de un batch multi-asegurado ────────────────────────────
// payment_batches.insured_id es un dato DERIVADO y con frecuencia NULL desde
// la migración 0026 (mezcla real, o batch 100% manual) — GET listado/detalle
// nunca deben depender de él como única fuente. Esta función arma, a partir
// de los hijos reales (payments) de un batch, una etiqueta siempre presente:
//   - "Varios asegurados" si hay más de una identidad real distinta entre
//     los hijos (dos+ insuredId reales, o mezcla de insuredId real + manual);
//   - el nombre real, si todos los hijos comparten el mismo insuredId;
//   - el pagador/póliza manual, si el batch es 100% manual_payment
//     (ninguna identidad real) — normalmente un único ítem, pero también
//     cubre el caso de varios manual_payment del mismo pagador;
//   - "Cobro múltiple" como fallback neutral (batch sin hijos, no debería
//     pasar nunca, pero nunca se deja sin etiqueta).
interface BatchChildIdentity {
  insuredId: number | null;
  insuredName: string | null;
  manualPayer: string | null;
  manualPolicyNumber: string | null;
}
interface BatchInsuredDisplay {
  insuredId: number | null;
  insuredName: string | null;
  insuredDisplay: string;
}
function computeBatchInsuredDisplay(children: BatchChildIdentity[]): BatchInsuredDisplay {
  if (children.length === 0) return { insuredId: null, insuredName: null, insuredDisplay: "Cobro múltiple" };
  const identities = new Map<string, string>();
  for (const c of children) {
    if (c.insuredId != null) {
      identities.set(`insured:${c.insuredId}`, c.insuredName ?? `Asegurado #${c.insuredId}`);
    } else {
      const label = c.manualPayer || c.manualPolicyNumber || "Cobro manual";
      identities.set(`manual:${label}`, label);
    }
  }
  if (identities.size > 1) return { insuredId: null, insuredName: null, insuredDisplay: "Varios asegurados" };
  const onlyLabel = [...identities.values()][0]!;
  const onlyRealChild = children.find((c) => c.insuredId != null) ?? null;
  return {
    insuredId: onlyRealChild?.insuredId ?? null,
    insuredName: onlyRealChild?.insuredName ?? null,
    insuredDisplay: onlyLabel,
  };
}

// GET /api/payment-batches — listado resumido, filtrable. Cada fila es un
// batch (nunca se multiplica por sus items/splits/checks) — los conteos se
// calculan aparte, agrupados por batchId, y se mezclan en memoria.
app.get("/payment-batches", requireAuth(async (c: any) => {
  const { insuredId, dateFrom, dateTo, status, limit, offset } = c.req.query();

  const conditions = [];
  // El filtro insuredId ya NO puede leerse directo de payment_batches.
  // insured_id (con frecuencia NULL) — busca batches que tengan ALGÚN hijo
  // cuya póliza pertenezca a ese asegurado, sin importar si el batch tiene
  // otros ítems de otros asegurados o manuales mezclados.
  if (insuredId) {
    const matchingBatchIdRows = await db.select({ batchId: payments.batchId })
      .from(payments)
      .innerJoin(policies, eq(payments.policyId, policies.id))
      .where(and(eq(policies.insuredId, Number(insuredId)), isNotNull(payments.batchId)))
      .all();
    const matchingBatchIds = [...new Set(matchingBatchIdRows.map((r) => r.batchId!))];
    conditions.push(matchingBatchIds.length > 0 ? inArray(paymentBatches.id, matchingBatchIds) : sql`0`);
  }
  if (dateFrom) conditions.push(gte(paymentBatches.paymentDate, String(dateFrom)));
  if (dateTo) conditions.push(lte(paymentBatches.paymentDate, String(dateTo)));
  if (status) conditions.push(eq(paymentBatches.status, String(status)));

  const parsedLimit = Math.min(Math.max(Number(limit) || 50, 1), 200);
  const parsedOffset = Math.max(Number(offset) || 0, 0);

  const batchRows = await db.select({
    id: paymentBatches.id,
    paymentDate: paymentBatches.paymentDate,
    insuredId: paymentBatches.insuredId,
    insuredName: insureds.name,
    status: paymentBatches.status,
    baseAmountCents: paymentBatches.baseAmountCents,
    totalReceivedCents: paymentBatches.totalReceivedCents,
    // Fase 2G: dinero REAL recibido (ver comentario de cabecera de
    // receivedAmountCents en schema.ts) — sin este campo, el listado
    // "Cobros por lote recientes" no tiene forma de distinguir un
    // sobrante/faltante de un cobro exacto. Mismo campo ya expuesto en
    // GET /payment-batches/:id (Fase 2F) — nunca se cambia su significado.
    receivedAmountCents: paymentBatches.receivedAmountCents,
    // Etapa 1B-4: el listado distingue un batch con titular de cuenta (su
    // diferencia real-vs-aplicado NO es un faltante, ver comprobante).
    accountHolderInsuredId: paymentBatches.accountHolderInsuredId,
    notes: paymentBatches.notes,
    createdAt: paymentBatches.createdAt,
  }).from(paymentBatches)
    .leftJoin(insureds, eq(paymentBatches.insuredId, insureds.id))
    .where(conditions.length > 0 ? and(...conditions) : undefined)
    .orderBy(desc(paymentBatches.paymentDate), desc(paymentBatches.id))
    .limit(parsedLimit)
    .offset(parsedOffset)
    .all();

  const batchIds = batchRows.map((b) => b.id);
  let itemCounts = new Map<number, number>();
  let splitCounts = new Map<number, number>();
  let checkCounts = new Map<number, number>();
  // Solo se recalcula por-hijo para los batches SIN insuredId propio — el
  // caso común (un solo asegurado real) ya viene resuelto por el JOIN de
  // arriba, sin consultas extra.
  let insuredDisplayByBatchId = new Map<number, BatchInsuredDisplay>();

  if (batchIds.length > 0) {
    const itemRows = await db.select({ batchId: payments.batchId, n: sql<number>`COUNT(*)` })
      .from(payments).where(inArray(payments.batchId, batchIds)).groupBy(payments.batchId).all();
    itemCounts = new Map(itemRows.map((r) => [r.batchId!, Number(r.n)]));

    const splitRows = await db.select({ batchId: paymentBatchSplits.batchId, n: sql<number>`COUNT(*)` })
      .from(paymentBatchSplits).where(inArray(paymentBatchSplits.batchId, batchIds)).groupBy(paymentBatchSplits.batchId).all();
    splitCounts = new Map(splitRows.map((r) => [r.batchId, Number(r.n)]));

    const checkRows = await db.select({ batchId: paymentBatchSplits.batchId, n: sql<number>`COUNT(*)` })
      .from(receivedChecks)
      .innerJoin(paymentBatchSplits, eq(receivedChecks.batchSplitId, paymentBatchSplits.id))
      .where(inArray(paymentBatchSplits.batchId, batchIds))
      .groupBy(paymentBatchSplits.batchId).all();
    checkCounts = new Map(checkRows.map((r) => [r.batchId, Number(r.n)]));

    const nullInsuredBatchIds = batchRows.filter((b) => b.insuredId == null).map((b) => b.id);
    if (nullInsuredBatchIds.length > 0) {
      const childRows = await db.select({
        batchId: payments.batchId,
        manualPayer: payments.manualPayer,
        manualPolicyNumber: payments.manualPolicyNumber,
        insuredId: policies.insuredId,
        insuredName: insureds.name,
      }).from(payments)
        .leftJoin(policies, eq(payments.policyId, policies.id))
        .leftJoin(insureds, eq(policies.insuredId, insureds.id))
        .where(inArray(payments.batchId, nullInsuredBatchIds))
        .all();
      const childrenByBatch = new Map<number, BatchChildIdentity[]>();
      for (const r of childRows) {
        const arr = childrenByBatch.get(r.batchId!) ?? [];
        arr.push({ insuredId: r.insuredId, insuredName: r.insuredName, manualPayer: r.manualPayer, manualPolicyNumber: r.manualPolicyNumber });
        childrenByBatch.set(r.batchId!, arr);
      }
      for (const bId of nullInsuredBatchIds) {
        insuredDisplayByBatchId.set(bId, computeBatchInsuredDisplay(childrenByBatch.get(bId) ?? []));
      }
    }
  }

  const result = batchRows.map((b) => {
    const display = b.insuredId != null
      ? { insuredId: b.insuredId, insuredName: b.insuredName, insuredDisplay: b.insuredName ?? "—" }
      : insuredDisplayByBatchId.get(b.id)!;
    return {
      id: b.id,
      paymentDate: b.paymentDate,
      insuredId: display.insuredId,
      insuredName: display.insuredName,
      insuredDisplay: display.insuredDisplay,
      status: b.status,
      totalAmountCents: b.baseAmountCents,
      totalReceivedCents: b.totalReceivedCents,
      receivedAmountCents: b.receivedAmountCents,
      accountHolderInsuredId: b.accountHolderInsuredId ?? null,
      itemCount: itemCounts.get(b.id) ?? 0,
      splitCount: splitCounts.get(b.id) ?? 0,
      checkCount: checkCounts.get(b.id) ?? 0,
      notes: b.notes,
      createdAt: b.createdAt,
    };
  });

  return c.json(result, 200);
}));

// GET /api/payment-batches/:id — lectura de auditoría (batch + hijos + cuotas
// + pólizas + compañías + splits + recargos + integridad recalculada). No
// integra todavía con GET /payments ni con Caja.
app.get("/payment-batches/:id", requireAuth(async (c: any) => {
  const id = Number(c.req.param("id"));
  const batch = await db.select().from(paymentBatches).where(eq(paymentBatches.id, id)).get();
  if (!batch) return c.json({ error: "Cobro no encontrado" }, 404);

  const splitsRows = await db.select().from(paymentBatchSplits)
    .where(eq(paymentBatchSplits.batchId, id)).orderBy(asc(paymentBatchSplits.id)).all();

  // Etapa 4B: cheques de cada split cheque, en una sola consulta (sin N+1).
  const splitIds = splitsRows.map((s) => s.id);
  const checksRows = splitIds.length > 0
    ? await db.select().from(receivedChecks).where(inArray(receivedChecks.batchSplitId, splitIds)).all()
    : [];
  const checksBySplitId = new Map<number, typeof checksRows>();
  for (const chk of checksRows) {
    const arr = checksBySplitId.get(chk.batchSplitId) ?? [];
    arr.push(chk);
    checksBySplitId.set(chk.batchSplitId, arr);
  }
  const splitsWithChecksOut = splitsRows.map((s) => ({ ...s, checks: checksBySplitId.get(s.id) ?? [] }));

  const childRows = await db.select({
    payment: payments, installment: policyInstallments, policy: policies, company: companies, insured: insureds,
  }).from(payments)
    .leftJoin(policyInstallments, eq(payments.installmentId, policyInstallments.id))
    .leftJoin(policies, eq(payments.policyId, policies.id))
    .leftJoin(companies, eq(policies.companyId, companies.id))
    .leftJoin(insureds, eq(policies.insuredId, insureds.id))
    .where(eq(payments.batchId, id))
    .all();

  // Etapa "lote multi-asegurado": el resumen de identificación se recalcula
  // SIEMPRE desde los hijos reales, sin importar qué haya quedado guardado
  // en batch.insuredId (dato derivado, puede ser null) — una sola fuente de
  // verdad, misma función que usa el listado.
  const insuredSummary = computeBatchInsuredDisplay(childRows.map((r) => ({
    insuredId: r.insured?.id ?? null,
    insuredName: r.insured?.name ?? null,
    manualPayer: r.payment.manualPayer,
    manualPolicyNumber: r.payment.manualPolicyNumber,
  })));

  const childIds = childRows.map((r) => r.payment.id);
  const surcharges = childIds.length > 0
    ? await db.select().from(cashEntries)
      .where(and(inArray(cashEntries.paymentId, childIds), eq(cashEntries.entryType, "pronto_pago_surcharge")))
      .all()
    : [];

  // Fase 2F: movimiento de cuenta corriente que este batch (o alguno de sus
  // hijos) originó por un sobrante/faltante (Fase 2B) — mismo criterio de
  // búsqueda que loadBatchCancelContext (Fase 2D, sección de anulación más
  // abajo), reutilizado acá SOLO para lectura/mostrar en el comprobante
  // (nunca se anula ni se crea nada desde este endpoint GET). Como máximo hay
  // un movimiento propio de este batch en la práctica (accountMovementToCreate
  // es 0 o 1 por creación, ver POST /payment-batches), pero se devuelve el
  // array completo tal cual, sin asumir cardinalidad, para no ocultar un caso
  // inesperado (ej. status="anulado" tras una anulación posterior del batch).
  const accountMovementConditions = [eq(insuredAccountMovements.originBatchId, id)];
  if (childIds.length > 0) accountMovementConditions.push(inArray(insuredAccountMovements.originPaymentId, childIds));
  const accountMovements = await db.select({
    id: insuredAccountMovements.id,
    insuredId: insuredAccountMovements.insuredId,
    type: insuredAccountMovements.type,
    signedAmountCents: insuredAccountMovements.signedAmountCents,
    status: insuredAccountMovements.status,
    reason: insuredAccountMovements.reason,
  }).from(insuredAccountMovements).where(or(...accountMovementConditions)).all();

  // Tolerancia de redondeo (payment_amount_adjustments, Migración 0030) —
  // deliberadamente en su propia propiedad (amountAdjustments), nunca
  // mezclada dentro de accountMovements: son dos tablas distintas, con
  // esquema y significado distintos (sin insuredId, sin status propio — ver
  // insured-account.ts). Solo por paymentBatchId, igual que POST
  // /payment-batches al crearla; ningún endpoint escribe todavía con
  // paymentId para un batch. Se devuelve el array completo tal cual, sin
  // asumir cardinalidad (en la práctica hoy es 0 o 1 por batch).
  const amountAdjustments = await db.select({
    id: paymentAmountAdjustments.id,
    paymentBatchId: paymentAmountAdjustments.paymentBatchId,
    amountCents: paymentAmountAdjustments.amountCents,
    reason: paymentAmountAdjustments.reason,
    authorizedBy: paymentAmountAdjustments.authorizedBy,
    createdBy: paymentAmountAdjustments.createdBy,
    createdAt: paymentAmountAdjustments.createdAt,
  }).from(paymentAmountAdjustments).where(eq(paymentAmountAdjustments.paymentBatchId, id)).all();

  // Contado del lote (si tiene): sus cuotas cuentan por el importe de
  // contado, no por su nominal — la base del lote nunca incluyó el nominal
  // (Migración 0034 para el contado individual, 0037 para el lote mixto).
  const cashPeriodPayment = await db.select().from(cashPeriodPayments).where(eq(cashPeriodPayments.paymentBatchId, id)).get() ?? null;
  const baseFromChildren = childRows
    .filter((r) => r.payment.cashPeriodPaymentId == null)
    .reduce((s, r) => s + Math.round(r.payment.amount * 100), 0)
    + (cashPeriodPayment && childRows.some((r) => r.payment.cashPeriodPaymentId === cashPeriodPayment.id) ? cashPeriodPayment.cashAmountCents : 0);
  const surchargeFromEntries = surcharges.reduce((s, e) => s + Math.round(e.amount * 100), 0);
  const splitsSum = splitsRows.reduce((s, sp) => s + sp.amountCents, 0);

  // Etapa 4B: integridad cheque-específica. cuequeSplitIds = únicamente los
  // splits method='cheque' de ESTE batch — la base de comparación de
  // "checksBelongOnlyToCheckSplits" (ningún cheque debería colgar de otro
  // split, algo que la FK ya impide, pero se verifica igual como chequeo de
  // integridad explícito, no solo implícito por construcción).
  const chequeSplitIds = new Set(splitsRows.filter((s) => s.method === "cheque").map((s) => s.id));
  const CHECK_VALID_STATUSES = new Set(["en_cartera", "entregado_compania", "cobrado", "rechazado", "anulado"]);

  const checkSplitsHaveChecks = [...chequeSplitIds].every((sid) => (checksBySplitId.get(sid)?.length ?? 0) > 0);
  const checkAmountsMatchSplits = splitsRows
    .filter((s) => s.method === "cheque")
    .every((s) => (checksBySplitId.get(s.id) ?? []).reduce((sum, chk) => sum + chk.amountCents, 0) === s.amountCents);
  const checksBelongOnlyToCheckSplits = checksRows.every((chk) => chequeSplitIds.has(chk.batchSplitId));
  const invalidCheckStatuses = checksRows.filter((chk) => !CHECK_VALID_STATUSES.has(chk.status)).map((chk) => chk.id);

  // Posibles duplicados entre los cheques de ESTE batch y la cartera VIGENTE
  // (incluye otros batches, excluye operaciones anuladas) — una sola
  // consulta por los bancos involucrados.
  let possibleDuplicateChecks: Array<{ checkId: number; matches: ReturnType<typeof findPossibleCheckDuplicates> }> = [];
  if (checksRows.length > 0) {
    const bankNames = [...new Set(checksRows.map((chk) => chk.bankName))];
    const candidates = await loadActiveExistingChecksForDuplicateCheck(db, bankNames);
    possibleDuplicateChecks = checksRows
      .map((chk) => ({ checkId: chk.id, matches: findPossibleCheckDuplicates(chk, candidates.filter((o) => o.id !== chk.id)) }))
      .filter((d) => d.matches.length > 0);
  }

  const integrity = {
    baseMatchesChildren: baseFromChildren === batch.baseAmountCents,
    surchargeMatchesEntries: surchargeFromEntries === batch.surchargeAmountCents,
    totalMatchesBasePlusSurcharge: (batch.baseAmountCents + batch.surchargeAmountCents) === batch.totalReceivedCents,
    // Fase 2B: splitsSum (dinero real) puede diferir de totalReceivedCents
    // (aplicado) A PROPÓSITO cuando el batch tiene un sobrante/faltante
    // resuelto vía accountDifferenceResolution — comparar contra
    // receivedAmountCents (siempre = SUM(splits) en batches nuevos, Regla 3)
    // en vez de totalReceivedCents evita marcar esos batches como
    // "inconsistentes". Fallback a totalReceivedCents solo por si alguna
    // fila quedara sin backfillear (no debería pasar — Migración 0030
    // backfillea el 100%).
    splitsMatchTotal: splitsSum === (batch.receivedAmountCents ?? batch.totalReceivedCents),
    checkSplitsHaveChecks,
    checkAmountsMatchSplits,
    checksBelongOnlyToCheckSplits,
    invalidCheckStatuses,
    possibleDuplicateChecks,
  };

  const { accountHolder, fundingAllocations } = await loadBatchFundingDetail(db, id, batch.accountHolderInsuredId ?? null);

  return c.json({
    batch, insuredSummary, items: childRows, splits: splitsWithChecksOut, surcharges, integrity, accountMovements, amountAdjustments,
    accountHolder, fundingAllocations,
    // Migración 0037: contado del período incluido en el lote (null si no
    // tiene) — el comprobante lo muestra como UNA partida.
    cashPeriodPayment: cashPeriodPayment ? {
      id: cashPeriodPayment.id, policyId: cashPeriodPayment.policyId, rebillingId: cashPeriodPayment.rebillingId,
      nominalAmountCents: cashPeriodPayment.nominalAmountCents, cashAmountCents: cashPeriodPayment.cashAmountCents,
      discountAmountCents: cashPeriodPayment.discountAmountCents, status: cashPeriodPayment.status, rendered: cashPeriodPayment.rendered,
    } : null,
  }, 200);
}));

// ─── ANULACIÓN DE UN LOTE CONFIRMADO (corrección segura, con trazabilidad) ──
//
// "Corregir" un cobro por lote NUNCA es una edición monetaria — es anular
// (con trazabilidad: quién/cuándo/por qué) y cargar un lote nuevo. Un batch
// confirmado solo se puede anular mientras no generó ninguna actividad
// posterior (ver checkBatchCancellable en lib/payments/batches.ts): sin
// hijos rendidos, sin remittance_allocations/remittance_items vinculados, y
// con todos sus cheques todavía "en_cartera". Si CUALQUIERA de esas
// condiciones existe, se bloquea entero (nunca una anulación parcial).
//
// Nunca se hace DELETE físico de payment_batches/payments/
// payment_batch_splits/received_checks/cash_entries — todo permanece como
// historial, solo cambia de status.

/** Datos ya resueltos de la base para decidir si un batch es anulable — reutilizado por cancel-check y cancel. */
async function loadBatchCancelContext(dbOrTx: any, batchId: number) {
  const batch = await dbOrTx.select().from(paymentBatches).where(eq(paymentBatches.id, batchId)).get();
  if (!batch) return null;

  const childRows = await dbOrTx.select({
    payment: payments, installment: policyInstallments, policy: policies,
  }).from(payments)
    .leftJoin(policyInstallments, eq(payments.installmentId, policyInstallments.id))
    .leftJoin(policies, eq(payments.policyId, policies.id))
    .where(eq(payments.batchId, batchId))
    .all();
  const childIds = childRows.map((r: any) => r.payment.id as number);

  const surcharges = childIds.length > 0
    ? await dbOrTx.select().from(cashEntries)
      .where(and(inArray(cashEntries.paymentId, childIds), eq(cashEntries.entryType, "pronto_pago_surcharge")))
      .all()
    : [];
  const surchargeIds = surcharges.map((s: any) => s.id as number);

  const splitsRows = await dbOrTx.select().from(paymentBatchSplits).where(eq(paymentBatchSplits.batchId, batchId)).all();
  const splitIds = splitsRows.map((s: any) => s.id as number);
  const checkRows = splitIds.length > 0
    ? await dbOrTx.select().from(receivedChecks).where(inArray(receivedChecks.batchSplitId, splitIds)).all()
    : [];

  const allocationRows = await dbOrTx.select({ id: remittanceAllocations.id })
    .from(remittanceAllocations).where(eq(remittanceAllocations.paymentBatchId, batchId)).all();

  // Migración 0034: si este batch es un cobro de período de contado, se
  // rinde como UN SOLO remittance_item (source='payment_batch',
  // sourceId=batchId — ver POST /remittances), nunca por cuota — hay que
  // incluir esa condición acá para que itemCount refleje correctamente si
  // ya fue rendido (aunque renderedChildren/allocationCount ya lo bloquean
  // igual de forma independiente, ver checkBatchCancellable).
  const cashPeriodPayment = await dbOrTx.select().from(cashPeriodPayments)
    .where(eq(cashPeriodPayments.paymentBatchId, batchId)).get();

  const itemConditions = [] as any[];
  if (childIds.length > 0) itemConditions.push(and(eq(remittanceItems.source, "payment"), inArray(remittanceItems.sourceId, childIds)));
  if (surchargeIds.length > 0) itemConditions.push(and(eq(remittanceItems.source, "cash_entry"), inArray(remittanceItems.sourceId, surchargeIds)));
  if (cashPeriodPayment) itemConditions.push(and(eq(remittanceItems.source, "payment_batch"), eq(remittanceItems.sourceId, batchId)));
  const itemRows = itemConditions.length > 0
    ? await dbOrTx.select({ id: remittanceItems.id }).from(remittanceItems).where(or(...itemConditions)).all()
    : [];

  // Fase 2D: insured_account_movements que "claramente pertenecen" a este
  // batch — originados directo por él (originBatchId), o por alguno de sus
  // pagos hijos (originPaymentId). Ningún endpoint escribe originPaymentId
  // todavía (solo originBatchId, vía POST /payment-batches con
  // accountDifferenceResolution — Fase 2B), pero se contempla para no dejar
  // un movimiento futuro huérfano si algún día se genera así.
  const accountMovementConditions = [eq(insuredAccountMovements.originBatchId, batchId)];
  if (childIds.length > 0) accountMovementConditions.push(inArray(insuredAccountMovements.originPaymentId, childIds));
  const accountMovements = await dbOrTx.select().from(insuredAccountMovements)
    .where(or(...accountMovementConditions)).all();
  const accountPlan = await resolveAccountMovementCancelPlan(dbOrTx, accountMovements);

  return {
    batch, childRows, childIds, surcharges, checkRows,
    allocationCount: allocationRows.length, itemCount: itemRows.length,
    accountMovements, accountPlan, cashPeriodPayment,
  };
}

function buildCancelCheckInput(ctx: NonNullable<Awaited<ReturnType<typeof loadBatchCancelContext>>>) {
  const childPayments: BatchCancelChildPayment[] = ctx.childRows.map((r: any) => ({
    id: r.payment.id, status: r.payment.status, rendered: r.payment.rendered,
  }));
  const checks: BatchCancelCheck[] = ctx.checkRows.map((c: any) => ({ id: c.id, status: c.status }));
  return {
    batchStatus: ctx.batch.status,
    childPayments,
    remittanceAllocationCount: ctx.allocationCount,
    remittanceItemCount: ctx.itemCount,
    checks,
  };
}

app.get("/payment-batches/:id/cancel-check", requireAuth(async (c: any) => {
  const id = Number(c.req.param("id"));
  const ctx = await loadBatchCancelContext(db, id);
  if (!ctx) return c.json({ error: "Cobro no encontrado" }, 404);

  const result = checkBatchCancellable(buildCancelCheckInput(ctx));

  return c.json({
    canCancel: result.canCancel,
    status: ctx.batch.status,
    blockingReasons: result.blockingReasons,
    affectedPayments: ctx.childRows.map((r: any) => ({
      id: r.payment.id, amount: r.payment.amount,
      installmentId: r.payment.installmentId, policyId: r.payment.policyId,
      manualPayer: r.payment.manualPayer,
    })),
    affectedInstallments: ctx.childRows
      .filter((r: any) => r.installment != null)
      .map((r: any) => ({ id: r.installment.id, number: r.installment.number, dueDate: r.installment.dueDate, amount: r.installment.amount, currentStatus: r.installment.status })),
    checks: ctx.checkRows.map((chk: any) => ({ id: chk.id, checkNumber: chk.checkNumber, bankName: chk.bankName, amountCents: chk.amountCents, status: chk.status })),
    remittanceLinks: { allocationCount: ctx.allocationCount, itemCount: ctx.itemCount },
    surchargeEntries: ctx.surcharges.map((s: any) => ({ id: s.id, amountCents: Math.round(s.amount * 100), rendered: s.rendered })),
    // Fase 2D: movimientos de cuenta corriente que este cobro originó y si
    // anularlos es seguro — ver resolveAccountMovementCancelPlan.
    accountMovements: {
      canCancel: ctx.accountPlan.safe,
      blockReasons: ctx.accountPlan.blockReasons,
      items: ctx.accountMovements.map((m: any) => ({
        id: m.id, type: m.type, signedAmountCents: m.signedAmountCents, status: m.status, insuredId: m.insuredId,
      })),
    },
    // Migración 0034 — presente solo si este batch es un cobro de período de
    // contado (ver GET /cash-period-payments/:batchId para el detalle
    // completo). La UI debe advertir explícitamente que anular revierte el
    // período entero, no una cuota puntual.
    cashPeriodPayment: ctx.cashPeriodPayment ? {
      id: ctx.cashPeriodPayment.id, status: ctx.cashPeriodPayment.status,
      nominalAmountCents: ctx.cashPeriodPayment.nominalAmountCents,
      cashAmountCents: ctx.cashPeriodPayment.cashAmountCents,
      discountAmountCents: ctx.cashPeriodPayment.discountAmountCents,
    } : null,
  }, 200);
}));

class BatchCancelRaceConditionError extends Error {
  constructor(public reasons: string[]) {
    super(`El cobro cambió mientras se procesaba la anulación: ${reasons.join(" ")}`);
  }
}

// Fase 2D: distinto de BatchCancelRaceConditionError a propósito — esto
// nunca es una condición de carrera (el batch en sí sigue siendo anulable),
// es una ambigüedad real e inherente al pool GLOBAL de cuenta corriente (ver
// isSafeToCancelAccountMovementOrigin) que requiere ojo humano, nunca una
// reversa automática adivinada.
class AccountMovementReviewRequiredError extends Error {
  constructor(public reasons: string[]) {
    super(`Requiere revisión manual de cuenta corriente antes de anular: ${reasons.join(" ")}`);
  }
}

app.post("/payment-batches/:id/cancel", requireAuth(async (c: any) => {
  const id = Number(c.req.param("id"));
  const body = await c.req.json().catch(() => ({}));
  const user = c.get("user");

  if (body.confirm !== true) {
    return c.json({ error: "Se requiere confirmación explícita (confirm: true) para anular un cobro." }, 400);
  }
  const reason = typeof body.reason === "string" && body.reason.trim() ? body.reason.trim() : null;

  const preCtx = await loadBatchCancelContext(db, id);
  if (!preCtx) return c.json({ error: "Cobro no encontrado" }, 404);

  if (preCtx.batch.status === "anulado") {
    // Idempotente: una segunda llamada sobre un batch ya anulado no vuelve a
    // tocar nada — responde éxito con el estado actual, no un error.
    return c.json({ ok: true, alreadyCancelled: true, batch: preCtx.batch }, 200);
  }

  const preCheck = checkBatchCancellable(buildCancelCheckInput(preCtx));
  if (!preCheck.canCancel) {
    return c.json({ error: "No se puede anular este cobro.", blockingReasons: preCheck.blockingReasons }, 409);
  }
  // Fase 2D: chequeo aparte del anterior — nunca se mezcla con
  // blockingReasons genéricos, para que el caller pueda distinguir "estado
  // del batch/cheques/rendición" de "ambigüedad real de cuenta corriente".
  if (!preCtx.accountPlan.safe) {
    return c.json({
      error: "No se puede anular este cobro sin revisión manual de su cuenta corriente.",
      code: "ACCOUNT_MOVEMENT_REQUIRES_MANUAL_REVIEW",
      blockingReasons: preCtx.accountPlan.blockReasons,
    }, 409);
  }

  try {
    const result = await db.transaction(async (tx) => {
      // Revalidación completa DENTRO de la transacción — nunca confiar en el
      // chequeo de arriba, hecho fuera de cualquier lock de escritura.
      const ctx = await loadBatchCancelContext(tx, id);
      if (!ctx) throw new BatchCancelRaceConditionError(["El cobro fue eliminado."]);
      if (ctx.batch.status === "anulado") {
        return { alreadyCancelled: true, batch: ctx.batch };
      }
      const check = checkBatchCancellable(buildCancelCheckInput(ctx));
      if (!check.canCancel) throw new BatchCancelRaceConditionError(check.blockingReasons);
      if (!ctx.accountPlan.safe) throw new AccountMovementReviewRequiredError(ctx.accountPlan.blockReasons);

      const now = new Date();

      const [updatedBatch] = await tx.update(paymentBatches).set({
        status: "anulado", cancelledAt: now, cancelledBy: user?.id ?? null, cancellationReason: reason, updatedAt: now,
      }).where(eq(paymentBatches.id, id)).returning();

      // Migración 0034: un cobro de período de contado se anula JUNTO con su
      // batch, nunca por separado — mismo criterio de trazabilidad que
      // payment_batches.cancelledAt/cancelledBy (Migración 0027). El WHERE
      // con status='confirmado' es defensivo (idempotencia), igual que el
      // resto de este endpoint.
      if (ctx.cashPeriodPayment && ctx.cashPeriodPayment.status === "confirmado") {
        await tx.update(cashPeriodPayments).set({
          status: "anulado", cancelledAt: now, cancelledBy: user?.id ?? null,
        }).where(and(eq(cashPeriodPayments.id, ctx.cashPeriodPayment.id), eq(cashPeriodPayments.status, "confirmado")));
      }

      for (const r of ctx.childRows as any[]) {
        await tx.update(payments).set({ status: "anulado" }).where(eq(payments.id, r.payment.id));
      }
      // Recalcular DESPUÉS de anular todos los hijos — si dos hijos distintos
      // apuntaran a la misma cuota (no debería pasar, pero el recálculo es
      // idempotente y barato), el resultado final es el mismo sin importar
      // el orden.
      for (const r of ctx.childRows as any[]) {
        if (r.payment.installmentId != null) {
          await recalculateInstallmentPaymentStatus(tx, r.payment.installmentId);
        }
      }

      if (ctx.surcharges.length > 0) {
        await tx.update(cashEntries).set({ status: "anulado", voidedAt: now })
          .where(and(inArray(cashEntries.id, ctx.surcharges.map((s: any) => s.id)), eq(cashEntries.status, "activo")));
      }

      for (const chk of ctx.checkRows as any[]) {
        validateCheckStatusTransition(chk.status, "anulado");
        await tx.update(receivedChecks).set({ status: "anulado", cancelledAt: now, updatedAt: now }).where(eq(receivedChecks.id, chk.id));
      }

      // Fase 2D: insured_account_movements que este batch (o alguno de sus
      // hijos) originó, ya confirmados como seguros de anular por
      // resolveAccountMovementCancelPlan — nunca se borran, nunca se crea un
      // movimiento nuevo, solo status→anulado. El WHERE con status='activo'
      // es defensivo (idempotencia): si por cualquier motivo ya estaba
      // anulado, este UPDATE no hace nada.
      if (ctx.accountPlan.movementIdsToVoid.length > 0) {
        await tx.update(insuredAccountMovements).set({
          status: "anulado",
          notes: `Anulado automáticamente al cancelar el cobro ${id}.`,
        }).where(and(
          inArray(insuredAccountMovements.id, ctx.accountPlan.movementIdsToVoid),
          eq(insuredAccountMovements.status, "activo"),
        ));
      }

      return {
        alreadyCancelled: false,
        batch: updatedBatch,
        cancelledPaymentIds: ctx.childRows.map((r: any) => r.payment.id),
        freedInstallmentIds: ctx.childRows.filter((r: any) => r.payment.installmentId != null).map((r: any) => r.payment.installmentId),
        voidedSurchargeEntryIds: ctx.surcharges.map((s: any) => s.id),
        voidedCheckIds: ctx.checkRows.map((chk: any) => chk.id),
        voidedAccountMovementIds: ctx.accountPlan.movementIdsToVoid,
        voidedCashPeriodPaymentId: ctx.cashPeriodPayment?.status === "confirmado" ? ctx.cashPeriodPayment.id : null,
      };
    });
    return c.json({ ok: true, ...result }, 200);
  } catch (e: any) {
    if (e instanceof BatchCancelRaceConditionError) {
      return c.json({ error: "No se puede anular este cobro.", blockingReasons: e.reasons }, 409);
    }
    if (e instanceof AccountMovementReviewRequiredError) {
      return c.json({
        error: "No se puede anular este cobro sin revisión manual de su cuenta corriente.",
        code: "ACCOUNT_MOVEMENT_REQUIRES_MANUAL_REVIEW",
        blockingReasons: e.reasons,
      }, 409);
    }
    throw e;
  }
}));

// ─── EDICIÓN ADMINISTRATIVA (solo fecha/notas, nunca datos monetarios) ─────
//
// paymentDate/notes son los únicos campos editables de un batch confirmado
// sin rendir — items/importes/splits/cheques/insuredId/recargos/totales
// exigen anular (POST .../cancel) y crear un lote nuevo. Cambiar paymentDate
// NO mueve dinero entre períodos de Caja: la cartera pendiente (GET
// /cash/summary, sección "cartera") nunca filtra por fecha — es "todo lo
// confirmado y no rendido ahora mismo", sin importar paymentDate. Sí cambia
// qué filtros por rango de fecha (ej. el listado de lotes recientes) van a
// mostrar este batch.
app.patch("/payment-batches/:id", requireAuth(async (c: any) => {
  const id = Number(c.req.param("id"));
  const body = await c.req.json().catch(() => ({}));

  const disallowed = findDisallowedBatchPatchFields(body);
  if (disallowed.length > 0) {
    return c.json({
      error: `Solo se pueden editar paymentDate y notes. Campo(s) no permitido(s): ${disallowed.join(", ")}. ` +
        `Para cambiar importes, cuotas o medios de pago, anulá este cobro y creá uno nuevo.`,
    }, 400);
  }
  if (Object.keys(body).length === 0) {
    return c.json({ error: "No se indicó ningún campo para editar." }, 400);
  }
  if ("paymentDate" in body && !/^\d{4}-\d{2}-\d{2}$/.test(body.paymentDate)) {
    return c.json({ error: "Formato de fecha inválido. Use YYYY-MM-DD." }, 400);
  }

  const batch = await db.select().from(paymentBatches).where(eq(paymentBatches.id, id)).get();
  if (!batch) return c.json({ error: "Cobro no encontrado" }, 404);

  const childRows = await db.select({ id: payments.id, status: payments.status, rendered: payments.rendered, installmentId: payments.installmentId, policyId: payments.policyId })
    .from(payments).where(eq(payments.batchId, id)).all();
  const childPayments: BatchCancelChildPayment[] = childRows.map((r) => ({ id: r.id, status: r.status, rendered: r.rendered }));

  const patchCheck = canPatchBatch(batch.status as any, childPayments);
  if (!patchCheck.canPatch) {
    return c.json({ error: "No se pueden editar los datos de este cobro.", blockingReasons: patchCheck.blockingReasons }, 409);
  }

  const update: any = { updatedAt: new Date() };
  if ("paymentDate" in body) update.paymentDate = body.paymentDate;
  if ("notes" in body) update.notes = body.notes || null;

  // Regla única de cobrabilidad: si cambia paymentDate, TODAS las cuotas que
  // cobran los hijos confirmados del lote se revalidan con la fecha
  // resultante (modo existingCollection: están "pagadas" por este mismo
  // lote), antes y dentro de la transacción. Si alguna no cumple, se rechaza
  // todo y el lote queda intacto. Solo notas → no se revalida.
  const changesPaymentDate = "paymentDate" in body && body.paymentDate !== batch.paymentDate;

  // Un lote con movimientos de cuenta corriente o ajustes de redondeo no
  // puede cambiar de fecha: su effective_date quedaría desincronizada (este
  // PATCH nunca la reescribe). Las notas sí pueden editarse — no afectan
  // saldos. Para corregir la fecha: anular el cobro y volver a cargarlo.
  if (changesPaymentDate && await batchHasAccountArtifacts(db, id, childRows.map((r) => r.id))) {
    return c.json({ error: BATCH_DATE_LOCKED_MESSAGE, code: "BATCH_DATE_LOCKED_BY_ACCOUNT_MOVEMENTS" }, 409);
  }
  const confirmedChildren = childRows.filter((r) => r.status === "confirmado");
  const revalidateInstallmentIds = changesPaymentDate
    ? [...new Set(confirmedChildren.flatMap((r) => (r.installmentId != null ? [r.installmentId] : [])))]
    : [];
  const collectabilityOpts = { excludePaymentIds: confirmedChildren.map((r) => r.id), existingCollection: true };
  // Cobros manuales con póliza (hijos sin cuota): misma regla de posición con
  // la fecha nueva. Solo si cambia la fecha — notas nunca bloquean.
  const revalidatePolicyIds = changesPaymentDate
    ? [...new Set(confirmedChildren.flatMap((r) => (r.installmentId == null && r.policyId != null ? [r.policyId] : [])))]
    : [];

  try {
    if (revalidateInstallmentIds.length > 0) {
      await assertInstallmentsCollectable(db, revalidateInstallmentIds, body.paymentDate, collectabilityOpts);
    }
    await assertPoliciesCollectableForPayment(db, revalidatePolicyIds, body.paymentDate);
    const updated = await db.transaction(async (tx) => {
      const [u] = await tx.update(paymentBatches).set(update).where(eq(paymentBatches.id, id)).returning();
      if (changesPaymentDate && await batchHasAccountArtifacts(tx, id, childRows.map((r) => r.id))) {
        throw new BatchDateLockedError(BATCH_DATE_LOCKED_MESSAGE);
      }
      if (revalidateInstallmentIds.length > 0) {
        await assertInstallmentsCollectable(tx, revalidateInstallmentIds, body.paymentDate, collectabilityOpts);
      }
      await assertPoliciesCollectableForPayment(tx, revalidatePolicyIds, body.paymentDate);
      return u;
    });
    return c.json(updated, 200);
  } catch (e: any) {
    if (e instanceof InstallmentNotCollectableError) {
      const r = installmentNotCollectableResponse(e);
      return c.json(r.body, r.status);
    }
    if (e instanceof PolicyNotCollectableError) {
      const r = policyNotCollectableResponse(e);
      return c.json(r.body, r.status);
    }
    if (e instanceof BatchDateLockedError) {
      return c.json({ error: e.message, code: "BATCH_DATE_LOCKED_BY_ACCOUNT_MOVEMENTS" }, 409);
    }
    throw e;
  }
}));

const BATCH_DATE_LOCKED_MESSAGE =
  "No se puede cambiar la fecha de un cobro con movimientos de cuenta corriente o ajustes de redondeo (su fecha efectiva quedaría desincronizada). Anulá el cobro y volvé a cargarlo; las notas sí se pueden editar.";

class BatchDateLockedError extends Error {}

/** true si el lote (o algún hijo) originó movimientos de cuenta corriente, o tiene ajustes de redondeo — cualquier estado (un historial anulado tampoco debe quedar con fecha distinta a su cobro). */
async function batchHasAccountArtifacts(dbOrTx: any, batchId: number, childIds: number[]): Promise<boolean> {
  const movementConditions = [eq(insuredAccountMovements.originBatchId, batchId)];
  if (childIds.length > 0) movementConditions.push(inArray(insuredAccountMovements.originPaymentId, childIds));
  const movement = await dbOrTx.select({ id: insuredAccountMovements.id }).from(insuredAccountMovements)
    .where(or(...movementConditions)).limit(1).all();
  if (movement.length > 0) return true;
  const adjustment = await dbOrTx.select({ id: paymentAmountAdjustments.id }).from(paymentAmountAdjustments)
    .where(eq(paymentAmountAdjustments.paymentBatchId, batchId)).limit(1).all();
  return adjustment.length > 0;
}

// ─── RECEIVED CHECKS — cartera de cheques (Etapa 4B) ───────────────────────────
// Lectura de solo lectura sobre received_checks. No implementa todavía
// endpoints para entregar cheques en una rendición ni para cambiar su estado
// (Etapa 4C/4D) — hasta entonces, ningún cheque puede modificarse ni
// anularse desde acá; el único punto de escritura es POST /payment-batches.
// Migración 0028: un received_checks puede colgar de un payment_batch_splits
// ("batch", igual que antes) O de un payment_splits ("payment", pago
// individual) — nunca ambos (CHECK XOR de la migración 0028). Estos dos
// endpoints ya NO pueden usar un único INNER JOIN contra
// payment_batch_splits (eso excluiría en silencio todo cheque de pago
// individual): se resuelven ambos orígenes por separado y se devuelve
// `source` para que el frontend sepa cuál de los dos (`batch`/`payment`)
// viene poblado.
// PROBLEMA 3 del hotfix de cheques: la detección de posibles duplicados
// (findPossibleCheckDuplicates) solo debe comparar contra cheques VIGENTES.
// Un cheque cuyo batch o payment de origen fue anulado no debe bloquear ni
// advertir como duplicado un alta nueva con el mismo banco+número, aunque el
// propio received_checks.status no haya quedado sincronizado (legacy, antes
// de la migración 0028) — ver isCheckActiveForDuplicateCheck. Una sola
// consulta con LEFT JOIN a ambos orígenes posibles (batch xor payment, nunca
// ambos) cubre los tres casos: cheque anulado, batch anulado, payment
// anulado.
async function loadActiveExistingChecksForDuplicateCheck(
  dbOrTx: any,
  bankNames: string[]
): Promise<ExistingCheckForDuplicateCheck[]> {
  if (bankNames.length === 0) return [];
  const rows = await dbOrTx.select({
    id: receivedChecks.id,
    checkNumber: receivedChecks.checkNumber,
    bankName: receivedChecks.bankName,
    amountCents: receivedChecks.amountCents,
    dueDate: receivedChecks.dueDate,
    drawerName: receivedChecks.drawerName,
    checkStatus: receivedChecks.status,
    batchStatus: paymentBatches.status,
    paymentStatus: payments.status,
  }).from(receivedChecks)
    .leftJoin(paymentBatchSplits, eq(receivedChecks.batchSplitId, paymentBatchSplits.id))
    .leftJoin(paymentBatches, eq(paymentBatchSplits.batchId, paymentBatches.id))
    .leftJoin(paymentSplits, eq(receivedChecks.paymentSplitId, paymentSplits.id))
    .leftJoin(payments, eq(paymentSplits.paymentId, payments.id))
    .where(inArray(receivedChecks.bankName, bankNames))
    .all();

  return (rows as any[]).filter(isCheckActiveForDuplicateCheck);
}

async function loadBatchOriginChecks(dbOrTx: any, extraWhere?: any) {
  const conditions = [isNotNull(receivedChecks.batchSplitId)];
  if (extraWhere) conditions.push(extraWhere);
  return dbOrTx.select({
    check: receivedChecks, split: paymentBatchSplits, batch: paymentBatches,
  }).from(receivedChecks)
    .innerJoin(paymentBatchSplits, eq(receivedChecks.batchSplitId, paymentBatchSplits.id))
    .innerJoin(paymentBatches, eq(paymentBatchSplits.batchId, paymentBatches.id))
    .where(and(...conditions))
    .all();
}

async function loadPaymentOriginChecks(dbOrTx: any, extraWhere?: any) {
  const conditions = [isNotNull(receivedChecks.paymentSplitId)];
  if (extraWhere) conditions.push(extraWhere);
  return dbOrTx.select({
    check: receivedChecks, split: paymentSplits, payment: payments, policy: policies, company: companies, insured: insureds,
  }).from(receivedChecks)
    .innerJoin(paymentSplits, eq(receivedChecks.paymentSplitId, paymentSplits.id))
    .innerJoin(payments, eq(paymentSplits.paymentId, payments.id))
    .leftJoin(policies, eq(payments.policyId, policies.id))
    .leftJoin(companies, eq(policies.companyId, companies.id))
    .leftJoin(insureds, eq(policies.insuredId, insureds.id))
    .where(and(...conditions))
    .all();
}

function applyCommonCheckFilters<T extends { check: typeof receivedChecks.$inferSelect }>(
  rows: T[], filters: { status?: string; bank?: string; dueFrom?: string; dueTo?: string }
): T[] {
  let out = rows;
  if (filters.status) out = out.filter((r) => r.check.status === filters.status);
  if (filters.bank) out = out.filter((r) => r.check.bankName.toLowerCase().includes(filters.bank!.toLowerCase()));
  if (filters.dueFrom) out = out.filter((r) => r.check.dueDate >= filters.dueFrom!);
  if (filters.dueTo) out = out.filter((r) => r.check.dueDate <= filters.dueTo!);
  return out;
}

app.get("/received-checks", requireAuth(async (c: any) => {
  const { status, bank, dueFrom, dueTo, batchId, insuredId, companyId } = c.req.query();
  const commonFilters = { status, bank, dueFrom, dueTo };

  // batch.insuredId ya no es una fuente confiable (nullable, "lote
  // multi-asegurado") — no se joinea acá. La identificación real de cada
  // cheque de batch se arma más abajo desde los hijos reales del batch al
  // que pertenece (computeBatchInsuredDisplay), igual que en GET
  // /payment-batches y /payment-batches/:id.
  let batchRows = applyCommonCheckFilters(await loadBatchOriginChecks(db), commonFilters);
  if (batchId) batchRows = batchRows.filter((r) => r.batch.id === Number(batchId));

  // batchId es un filtro exclusivo de cheques de lote — un cheque de pago
  // individual nunca pertenece a ningún batch.
  let paymentRows = batchId ? [] : applyCommonCheckFilters(await loadPaymentOriginChecks(db), commonFilters);

  // Hijos (payments) de todos los batches involucrados, en una sola consulta
  // — sin N+1 aunque haya muchos cheques de muchos batches distintos. Se
  // trae también el asegurado real de cada hijo (vía su póliza) para poder
  // filtrar por insuredId y para armar el resumen de identificación.
  const batchIds = [...new Set(batchRows.map((r) => r.batch.id))];
  const childRows = batchIds.length > 0
    ? await db.select({ payment: payments, policy: policies, company: companies, insured: insureds })
      .from(payments)
      .leftJoin(policies, eq(payments.policyId, policies.id))
      .leftJoin(companies, eq(policies.companyId, companies.id))
      .leftJoin(insureds, eq(policies.insuredId, insureds.id))
      .where(inArray(payments.batchId, batchIds))
      .all()
    : [];
  const childrenByBatchId = new Map<number, typeof childRows>();
  for (const row of childRows) {
    const bId = row.payment.batchId!;
    const arr = childrenByBatchId.get(bId) ?? [];
    arr.push(row);
    childrenByBatchId.set(bId, arr);
  }

  // insuredId/companyId: para cheques de batch, "algún hijo de este batch
  // pertenece a ese asegurado/compañía" (no payment_batches.insured_id, que
  // puede ser null en un lote mixto); para cheques de pago individual, el
  // asegurado/compañía real del payment (vía su póliza).
  if (insuredId) {
    const wantedInsuredId = Number(insuredId);
    batchRows = batchRows.filter((r) => (childrenByBatchId.get(r.batch.id) ?? []).some((ch) => ch.insured?.id === wantedInsuredId));
    paymentRows = paymentRows.filter((r) => r.insured?.id === wantedInsuredId);
  }
  if (companyId) {
    const wantedCompanyId = Number(companyId);
    batchRows = batchRows.filter((r) => (childrenByBatchId.get(r.batch.id) ?? []).some((ch) => ch.company?.id === wantedCompanyId));
    paymentRows = paymentRows.filter((r) => r.company?.id === wantedCompanyId);
  }

  // Posibles duplicados: una sola consulta contra los bancos involucrados
  // (de ambos orígenes juntos, porque received_checks es una única tabla
  // compartida), no una por cheque. Solo cheques vigentes — ver
  // loadActiveExistingChecksForDuplicateCheck.
  const bankNames = [...new Set([...batchRows.map((r) => r.check.bankName), ...paymentRows.map((r) => r.check.bankName)])];
  const duplicateCandidates = await loadActiveExistingChecksForDuplicateCheck(db, bankNames);

  const batchResult = batchRows.map((r) => {
    const children = childrenByBatchId.get(r.batch.id) ?? [];
    const companiesInvolved = [...new Map(children.filter((ch) => ch.company).map((ch) => [ch.company!.id, ch.company])).values()];
    const possibleDuplicates = findPossibleCheckDuplicates(r.check, duplicateCandidates.filter((o) => o.id !== r.check.id));
    const insuredSummary = computeBatchInsuredDisplay(children.map((ch) => ({
      insuredId: ch.insured?.id ?? null, insuredName: ch.insured?.name ?? null,
      manualPayer: ch.payment.manualPayer, manualPolicyNumber: ch.payment.manualPolicyNumber,
    })));
    return {
      source: "batch" as const,
      check: r.check,
      split: r.split,
      batch: r.batch,
      payment: null,
      insuredSummary,
      installments: children.map((ch) => ({
        paymentId: ch.payment.id, installmentId: ch.payment.installmentId, amount: ch.payment.amount,
        policyId: ch.policy?.id ?? null, policyNumber: ch.policy?.policyNumber ?? null,
      })),
      companies: companiesInvolved,
      possibleDuplicates,
    };
  });

  const paymentResult = paymentRows.map((r) => {
    const possibleDuplicates = findPossibleCheckDuplicates(r.check, duplicateCandidates.filter((o) => o.id !== r.check.id));
    const insuredSummary = computeBatchInsuredDisplay([{
      insuredId: r.insured?.id ?? null, insuredName: r.insured?.name ?? null,
      manualPayer: r.payment.manualPayer, manualPolicyNumber: r.payment.manualPolicyNumber,
    }]);
    return {
      source: "payment" as const,
      check: r.check,
      split: r.split,
      batch: null,
      payment: r.payment,
      insuredSummary,
      installments: [{
        paymentId: r.payment.id, installmentId: r.payment.installmentId, amount: r.payment.amount,
        policyId: r.policy?.id ?? null, policyNumber: r.policy?.policyNumber ?? null,
      }],
      companies: r.company ? [r.company] : [],
      possibleDuplicates,
    };
  });

  const result = [...batchResult, ...paymentResult].sort((a, b) => b.check.receivedAt.getTime() - a.check.receivedAt.getTime());

  return c.json(result, 200);
}));

app.get("/received-checks/:id", requireAuth(async (c: any) => {
  const id = Number(c.req.param("id"));

  const [batchRow] = await loadBatchOriginChecks(db, eq(receivedChecks.id, id));
  const [paymentRow] = batchRow ? [] : await loadPaymentOriginChecks(db, eq(receivedChecks.id, id));
  if (!batchRow && !paymentRow) return c.json({ error: "Cheque no encontrado" }, 404);

  if (batchRow) {
    const childRows = await db.select({ payment: payments, policy: policies, company: companies, insured: insureds })
      .from(payments)
      .leftJoin(policies, eq(payments.policyId, policies.id))
      .leftJoin(companies, eq(policies.companyId, companies.id))
      .leftJoin(insureds, eq(policies.insuredId, insureds.id))
      .where(eq(payments.batchId, batchRow.batch.id))
      .all();
    const companiesInvolved = [...new Map(childRows.filter((ch) => ch.company).map((ch) => [ch.company!.id, ch.company])).values()];
    const insuredSummary = computeBatchInsuredDisplay(childRows.map((ch) => ({
      insuredId: ch.insured?.id ?? null, insuredName: ch.insured?.name ?? null,
      manualPayer: ch.payment.manualPayer, manualPolicyNumber: ch.payment.manualPolicyNumber,
    })));
    const otherChecksSameBank = (await loadActiveExistingChecksForDuplicateCheck(db, [batchRow.check.bankName]))
      .filter((o) => o.id !== id);
    const possibleDuplicates = findPossibleCheckDuplicates(batchRow.check, otherChecksSameBank);

    return c.json({
      source: "batch",
      check: batchRow.check,
      split: batchRow.split,
      batch: batchRow.batch,
      payment: null,
      insuredSummary,
      installments: childRows.map((ch) => ({
        paymentId: ch.payment.id, installmentId: ch.payment.installmentId, amount: ch.payment.amount,
        policyId: ch.policy?.id ?? null, policyNumber: ch.policy?.policyNumber ?? null,
      })),
      companies: companiesInvolved,
      possibleDuplicates,
    }, 200);
  }

  const insuredSummary = computeBatchInsuredDisplay([{
    insuredId: paymentRow.insured?.id ?? null, insuredName: paymentRow.insured?.name ?? null,
    manualPayer: paymentRow.payment.manualPayer, manualPolicyNumber: paymentRow.payment.manualPolicyNumber,
  }]);
  const otherChecksSameBank = (await loadActiveExistingChecksForDuplicateCheck(db, [paymentRow.check.bankName]))
    .filter((o) => o.id !== id);
  const possibleDuplicates = findPossibleCheckDuplicates(paymentRow.check, otherChecksSameBank);

  return c.json({
    source: "payment",
    check: paymentRow.check,
    split: paymentRow.split,
    batch: null,
    payment: paymentRow.payment,
    insuredSummary,
    installments: [{
      paymentId: paymentRow.payment.id, installmentId: paymentRow.payment.installmentId, amount: paymentRow.payment.amount,
      policyId: paymentRow.policy?.id ?? null, policyNumber: paymentRow.policy?.policyNumber ?? null,
    }],
    companies: paymentRow.company ? [paymentRow.company] : [],
    possibleDuplicates,
  }, 200);
}));

app.get("/payments/stats", requireAuth(async (c: any) => {
  const all = await db.select({ payment: payments }).from(payments).all();

  // Migración 0034: los hijos de un cobro de período de contado guardan el
  // NOMINAL completo de su propia cuota — sumarlos tal cual (payments.amount)
  // cuenta la misma plata una vez por cuota (típicamente 4x) en vez de una
  // sola vez por el importe contado real. Se excluyen acá y se cuentan aparte
  // por cashAmountCents, igual que GET /payments (misma fuente de verdad,
  // cash_period_payments, nunca un recálculo distinto).
  const batchIdsPresent = [...new Set(all.map((r) => r.payment.batchId).filter((id): id is number => id != null))];
  const cashPeriodRows = batchIdsPresent.length > 0
    ? await db.select().from(cashPeriodPayments).where(inArray(cashPeriodPayments.paymentBatchId, batchIdsPresent)).all()
    : [];
  const cashPeriodByBatchId = new Map(cashPeriodRows.map((r) => [r.paymentBatchId, r]));

  // Migración 0037: solo las cuotas del contado se reemplazan por el importe
  // de contado; las cuotas comunes de un lote mixto cuentan como cualquier
  // hijo de lote (payments.amount).
  const standalone = all.filter((r) => r.payment.cashPeriodPaymentId == null);
  const confirmed = standalone.filter((r) => r.payment.status === "confirmado");
  const confirmedCashPeriodBatches = cashPeriodRows.filter((r) => r.status === "confirmado");
  const mixedCashPeriodBatchIds = new Set<number>(
    all.filter((r) => r.payment.batchId != null && r.payment.cashPeriodPaymentId == null && cashPeriodByBatchId.has(r.payment.batchId))
      .map((r) => r.payment.batchId as number)
  );

  // paymentDate real de cada batch de contado — todos los hijos comparten el
  // mismo (ver POST /payment-batches/cash-period-payment), se toma de
  // cualquiera de ellos presente en `all`.
  const paymentDateByBatchId = new Map<number, string>();
  for (const r of all) {
    if (r.payment.batchId != null && cashPeriodByBatchId.has(r.payment.batchId) && !paymentDateByBatchId.has(r.payment.batchId)) {
      paymentDateByBatchId.set(r.payment.batchId, r.payment.paymentDate);
    }
  }

  // Total general: una sola vez por payment standalone, desde el padre — no
  // se duplica ni se recalcula desde splits (evita error de redondeo centavo
  // a centavo acumulado sobre montos en pesos) — más una sola vez por batch
  // de contado confirmado, por su importe contractual real.
  const total = confirmed.reduce((s, r) => s + r.payment.amount, 0)
    + confirmedCashPeriodBatches.reduce((s, r) => s + r.cashAmountCents / 100, 0);
  const count = confirmed.length + confirmedCashPeriodBatches.length;

  // Etapa 3B: byMethod se arma sumando payment_splits.amount_cents, NUNCA
  // payments.amount — payments.paymentMethod puede valer "combinado" (no es
  // un método real), y sumar por ahí perdería el importe de cada método real
  // dentro de un cobro combinado (ver diagnóstico de Etapa 3B, sección 4).
  const confirmedIds = confirmed.map((r) => r.payment.id);
  const byMethod: Record<string, number> = {};
  let combinadoCount = 0;
  if (confirmedIds.length > 0) {
    const splitRows = await db.select({
      paymentId: paymentSplits.paymentId, method: paymentSplits.method, amountCents: paymentSplits.amountCents,
    }).from(paymentSplits).where(inArray(paymentSplits.paymentId, confirmedIds)).all();
    const splitsCountByPayment = new Map<number, number>();
    for (const s of splitRows) {
      byMethod[s.method] = (byMethod[s.method] || 0) + s.amountCents / 100;
      splitsCountByPayment.set(s.paymentId, (splitsCountByPayment.get(s.paymentId) ?? 0) + 1);
    }
    for (const splitCount of splitsCountByPayment.values()) {
      if (splitCount > 1) combinadoCount++;
    }
  }

  // Mismo criterio para los batches de contado confirmados: SIEMPRE por
  // payment_batch_splits (medios reales), nunca por payments.paymentMethod
  // de los hijos (vale "contado", que no es un instrumento real).
  // Lote mixto: sus medios pagan también otras cuotas, que (como todo hijo
  // de lote) no suman en byMethod — no se atribuyen al contado.
  const confirmedCashPeriodBatchIds = confirmedCashPeriodBatches
    .map((r) => r.paymentBatchId)
    .filter((id) => !mixedCashPeriodBatchIds.has(id));
  if (confirmedCashPeriodBatchIds.length > 0) {
    const batchSplitRows = await db.select({
      batchId: paymentBatchSplits.batchId, method: paymentBatchSplits.method, amountCents: paymentBatchSplits.amountCents,
    }).from(paymentBatchSplits).where(inArray(paymentBatchSplits.batchId, confirmedCashPeriodBatchIds)).all();
    const splitsCountByBatch = new Map<number, number>();
    for (const s of batchSplitRows) {
      byMethod[s.method] = (byMethod[s.method] || 0) + s.amountCents / 100;
      splitsCountByBatch.set(s.batchId, (splitsCountByBatch.get(s.batchId) ?? 0) + 1);
    }
    for (const splitCount of splitsCountByBatch.values()) {
      if (splitCount > 1) combinadoCount++;
    }
  }
  // Conteo puramente visual (cuántos cobros confirmados son combinados) —
  // nunca un importe, para no confundirlo con un método real al sumar todo
  // byMethod.* como si fueran plata.
  byMethod.combinadoCount = combinadoCount;

  const byMonth: Record<string, number> = {};
  for (const r of confirmed) {
    const month = r.payment.paymentDate.substring(0, 7);
    byMonth[month] = (byMonth[month] || 0) + r.payment.amount;
  }
  for (const r of confirmedCashPeriodBatches) {
    const paymentDate = paymentDateByBatchId.get(r.paymentBatchId);
    if (!paymentDate) continue;
    const month = paymentDate.substring(0, 7);
    byMonth[month] = (byMonth[month] || 0) + r.cashAmountCents / 100;
  }

  return c.json({ total, count, byMethod, byMonth }, 200);
}));

// ─── DELIVERIES ───────────────────────────────────────────────────────────────
//
// Integración formal con Pólizas/Refacturaciones — Paso A (migración 0031):
// deliveries.rebillingId + deliveries.sentDate, validación de vínculo real,
// anti-duplicado transaccional (mismo patrón que RebillingDuplicateError/
// checkDuplicateRebilling más abajo) y flujo de 3 estados nuevo. Reglas
// completas en ../lib/deliveries/validation.ts.
//
// ── Coexistencia de PATCH /complete (legacy) con /send y /deliver (nuevos) ──
// PATCH /deliveries/:id/complete NO CAMBIA — sigue moviendo cualquier estado
// directo a "realizado" con completedDate=hoy, sin validar el estado previo,
// exactamente como antes de esta migración (el frontend actual solo conoce
// este endpoint; no se puede tocar su comportamiento sin frontend nuevo que
// lo reemplace). Las creaciones nuevas siguen arrancando en "pendiente" —
// desde ahí, un caller puede seguir usando el camino legacy de un solo paso
// (PATCH /complete → "realizado") O el flujo nuevo de dos pasos explícitos
// (PATCH /send → "enviado" → PATCH /deliver → "entregado"). Ambos caminos
// son válidos y conviven: el anti-duplicado y el "permitir reenvío" tratan
// "entregado" y "realizado" de forma idéntica (ambos fuera de
// ACTIVE_DELIVERY_STATUSES). No hay plan de unificarlos en este Paso A —
// eso requiere decidir con el frontend nuevo si el botón legacy desaparece.

// Señal de control de flujo dentro de db.transaction — nunca se expone tal
// cual al cliente (mismo patrón que RebillingDuplicateError).
class DeliveryDuplicateHttpError extends DeliveryDuplicateError {}

app.get("/deliveries", requireAuth(async (c: any) => {
  const { policyId, rebillingId, channel, status, documentType } = c.req.query();
  let results = await db
    .select({ delivery: deliveries, policy: policies, insured: insureds, company: companies, rebilling: rebillings })
    .from(deliveries)
    .leftJoin(policies, eq(deliveries.policyId, policies.id))
    .leftJoin(insureds, eq(policies.insuredId, insureds.id))
    .leftJoin(companies, eq(policies.companyId, companies.id))
    .leftJoin(rebillings, eq(deliveries.rebillingId, rebillings.id))
    .orderBy(desc(deliveries.createdAt))
    .all();
  if (policyId) results = results.filter((r) => r.delivery.policyId === Number(policyId));
  if (rebillingId) results = results.filter((r) => r.delivery.rebillingId === Number(rebillingId));
  if (channel) results = results.filter((r) => r.delivery.channel === channel);
  if (status) results = results.filter((r) => r.delivery.status === status);
  if (documentType) results = results.filter((r) => r.delivery.documentType === documentType);
  return c.json(results, 200);
}));

// Resuelve y valida policyId/rebillingId contra la DB real, aplica las
// reglas de vínculo puras (validateDeliveryLink) — compartido por POST y PUT.
// Nunca toca `c` — devuelve un resultado tipado explícito; el caller decide
// cómo responder.
type DeliveryLinkResolution =
  | { ok: true; policyId: number | null; rebillingId: number | null }
  | { ok: false; status: 400 | 404; error: string };

async function resolveAndValidateDeliveryLink(
  policyIdRaw: any, rebillingIdRaw: any, documentType: any
): Promise<DeliveryLinkResolution> {
  const policyId = policyIdRaw != null && policyIdRaw !== "" ? Number(policyIdRaw) : null;
  const rebillingId = rebillingIdRaw != null && rebillingIdRaw !== "" ? Number(rebillingIdRaw) : null;

  if (policyId != null) {
    const policy = await db.select({ id: policies.id }).from(policies).where(eq(policies.id, policyId)).get();
    if (!policy) return { ok: false, status: 404, error: "La póliza indicada no existe." };
  }

  let rebilling: { id: number; policyId: number } | undefined;
  if (rebillingId != null) {
    rebilling = await db.select({ id: rebillings.id, policyId: rebillings.policyId })
      .from(rebillings).where(eq(rebillings.id, rebillingId)).get();
    if (!rebilling) return { ok: false, status: 404, error: "La refacturación indicada no existe." };
  }

  try {
    validateDeliveryLink({ policyId, rebillingId, documentType }, rebilling ?? null);
  } catch (e: any) {
    if (e instanceof DeliveryValidationError) return { ok: false, status: 400, error: e.message };
    throw e;
  }

  return { ok: true, policyId, rebillingId };
}

async function loadActiveDeliveriesForPolicy(dbClient: any, policyId: number) {
  return dbClient.select({
    id: deliveries.id, policyId: deliveries.policyId, rebillingId: deliveries.rebillingId,
    documentType: deliveries.documentType, status: deliveries.status,
  }).from(deliveries).where(eq(deliveries.policyId, policyId)).all();
}

app.post("/deliveries", requireAuth(async (c: any) => {
  const user = c.get("user");
  const body = await c.req.json();

  if (!isValidChannel(body.channel)) {
    return c.json({ error: `channel inválido: "${body.channel}". Valores permitidos: ${DELIVERY_CHANNELS.join(", ")}.` }, 400);
  }

  const resolved = await resolveAndValidateDeliveryLink(body.policyId, body.rebillingId, body.documentType);
  if (!resolved.ok) return c.json({ error: resolved.error }, resolved.status);
  const { policyId, rebillingId } = resolved;

  try {
    const delivery = await db.transaction(async (tx) => {
      if (policyId != null) {
        const activeRows = await loadActiveDeliveriesForPolicy(tx, policyId);
        if (hasActiveDuplicateDelivery({ policyId, rebillingId, documentType: body.documentType }, activeRows)) {
          throw new DeliveryDuplicateHttpError(
            "Ya existe un seguimiento activo (pendiente o enviado) para este documento."
          );
        }
      }
      const [row] = await tx.insert(deliveries).values({
        policyId,
        rebillingId,
        manualRecipient: body.manualRecipient || null,
        manualPolicyNumber: body.manualPolicyNumber || null,
        manualCompany: body.manualCompany || null,
        documentType: body.documentType,
        channel: body.channel,
        status: "pendiente", // toda creación nueva arranca acá — status del body se ignora a propósito
        scheduledDate: body.scheduledDate || null,
        notes: body.notes || null,
        createdBy: user.id,
      }).returning();
      return row;
    });
    return c.json(delivery, 201);
  } catch (e: any) {
    if (e instanceof DeliveryDuplicateHttpError) return c.json({ error: e.message }, 409);
    throw e;
  }
}));

// Alta rápida desde "Agregar a Envíos" (poliza-detail.tsx) — acotada a
// propósito: SOLO policyId + documentType + rebillingId cuando corresponde.
// A diferencia de POST /deliveries, acá no hay modo manual (policyId
// siempre obligatorio) ni canal a elección — arranca con
// DELIVERY_CHANNEL_PENDING y status="pendiente", sin fechas, para
// completarse después desde /envios ("Completar datos"). Reutiliza sin
// cambios la misma resolución de vínculo y el mismo anti-duplicado
// transaccional que POST /deliveries — cero debilitamiento de esas reglas.
app.post("/deliveries/quick-add", requireAuth(async (c: any) => {
  const user = c.get("user");
  const body = await c.req.json();

  if (body.policyId == null || body.policyId === "") {
    return c.json({ error: "policyId es obligatorio para el alta rápida." }, 400);
  }

  const resolved = await resolveAndValidateDeliveryLink(body.policyId, body.rebillingId, body.documentType);
  if (!resolved.ok) return c.json({ error: resolved.error }, resolved.status);
  const { policyId, rebillingId } = resolved;

  try {
    const delivery = await db.transaction(async (tx) => {
      const activeRows = await loadActiveDeliveriesForPolicy(tx, policyId!);
      if (hasActiveDuplicateDelivery({ policyId, rebillingId, documentType: body.documentType }, activeRows)) {
        throw new DeliveryDuplicateHttpError(
          "Ya existe un seguimiento activo (pendiente o enviado) para este documento."
        );
      }
      const [row] = await tx.insert(deliveries).values({
        policyId,
        rebillingId,
        manualRecipient: null,
        manualPolicyNumber: null,
        manualCompany: null,
        documentType: body.documentType,
        channel: DELIVERY_CHANNEL_PENDING,
        status: "pendiente",
        scheduledDate: null,
        notes: null,
        createdBy: user.id,
      }).returning();
      return row;
    });
    return c.json(delivery, 201);
  } catch (e: any) {
    if (e instanceof DeliveryDuplicateHttpError) return c.json({ error: e.message }, 409);
    throw e;
  }
}));

// Campos editables por PUT: vínculo (policyId/rebillingId), datos
// descriptivos (documentType/channel/manual*/notes/scheduledDate). status,
// sentDate y completedDate NUNCA se aceptan acá — solo se mueven a través de
// las transiciones dedicadas (/send, /deliver, /complete legacy). Así una
// edición de canal/observaciones nunca puede pisar un vínculo o una fecha ya
// cargada por accidente.
const DELIVERY_PUT_FIELDS = [
  "policyId", "rebillingId", "manualRecipient", "manualPolicyNumber", "manualCompany",
  "documentType", "channel", "scheduledDate", "notes",
] as const;

app.put("/deliveries/:id", requireAuth(async (c: any) => {
  const id = Number(c.req.param("id"));
  const body = await c.req.json();

  const existing = await db.select().from(deliveries).where(eq(deliveries.id, id)).get();
  if (!existing) return c.json({ error: "El seguimiento ya no existe." }, 404);

  const update: any = {};
  for (const f of DELIVERY_PUT_FIELDS) {
    if (f in body) update[f] = body[f];
  }

  const nextDocumentType = "documentType" in update ? update.documentType : existing.documentType;
  const nextChannel = "channel" in update ? update.channel : existing.channel;
  if ("channel" in update && !isValidChannel(nextChannel)) {
    return c.json({ error: `channel inválido: "${nextChannel}". Valores permitidos: ${DELIVERY_CHANNELS.join(", ")}.` }, 400);
  }

  const policyIdRaw = "policyId" in update ? update.policyId : existing.policyId;
  const rebillingIdRaw = "rebillingId" in update ? update.rebillingId : existing.rebillingId;
  const resolved = await resolveAndValidateDeliveryLink(policyIdRaw, rebillingIdRaw, nextDocumentType);
  if (!resolved.ok) return c.json({ error: resolved.error }, resolved.status);
  const { policyId, rebillingId } = resolved;

  update.policyId = policyId;
  update.rebillingId = rebillingId;

  try {
    const delivery = await db.transaction(async (tx) => {
      if (policyId != null) {
        const activeRows = await loadActiveDeliveriesForPolicy(tx, policyId);
        if (hasActiveDuplicateDelivery({ policyId, rebillingId, documentType: nextDocumentType }, activeRows, id)) {
          throw new DeliveryDuplicateHttpError(
            "Ya existe un seguimiento activo (pendiente o enviado) para este documento."
          );
        }
      }
      const [row] = await tx.update(deliveries).set(update).where(eq(deliveries.id, id)).returning();
      return row;
    });
    return c.json(delivery, 200);
  } catch (e: any) {
    if (e instanceof DeliveryDuplicateHttpError) return c.json({ error: e.message }, 409);
    throw e;
  }
}));

// ── Transiciones nuevas (flujo vigente) ─────────────────────────────────────

app.patch("/deliveries/:id/send", requireAuth(async (c: any) => {
  const id = Number(c.req.param("id"));
  const existing = await db.select({ id: deliveries.id, status: deliveries.status, channel: deliveries.channel }).from(deliveries).where(eq(deliveries.id, id)).get();
  if (!existing) return c.json({ error: "El seguimiento ya no existe." }, 404);

  try {
    validateSendTransition(existing.status, existing.channel);
  } catch (e: any) {
    if (e instanceof DeliveryStatusTransitionError) return c.json({ error: e.message }, 409);
    throw e;
  }

  const today = toArgentinaCalendarDay();
  const [delivery] = await db.update(deliveries)
    .set({ status: "enviado", sentDate: today })
    .where(eq(deliveries.id, id))
    .returning();
  return c.json(delivery, 200);
}));

app.patch("/deliveries/:id/deliver", requireAuth(async (c: any) => {
  const id = Number(c.req.param("id"));
  const existing = await db.select({ id: deliveries.id, status: deliveries.status }).from(deliveries).where(eq(deliveries.id, id)).get();
  if (!existing) return c.json({ error: "El seguimiento ya no existe." }, 404);

  try {
    validateDeliverTransition(existing.status);
  } catch (e: any) {
    if (e instanceof DeliveryStatusTransitionError) return c.json({ error: e.message }, 409);
    throw e;
  }

  const today = toArgentinaCalendarDay();
  const [delivery] = await db.update(deliveries)
    .set({ status: "entregado", completedDate: today })
    .where(eq(deliveries.id, id))
    .returning();
  return c.json(delivery, 200);
}));

// ── LEGACY — sin cambios de comportamiento, ver comentario de coexistencia arriba ──
app.patch("/deliveries/:id/complete", requireAuth(async (c: any) => {
  const today = toArgentinaCalendarDay();
  const [delivery] = await db
    .update(deliveries)
    .set({ status: "realizado", completedDate: today })
    .where(eq(deliveries.id, Number(c.req.param("id"))))
    .returning();
  return c.json(delivery, 200);
}));

app.delete("/deliveries/:id", requireAuth(async (c: any) => {
  await db.delete(deliveries).where(eq(deliveries.id, Number(c.req.param("id"))));
  return c.json({ ok: true }, 200);
}));

// ─── USERS (admin only) ────────────────────────────────────────────────────────
app.get("/users", requireAuth(async (c: any) => {
  const user = c.get("user");
  if (user.role !== "admin") return c.json({ error: "Forbidden" }, 403);
  const list = await db
    .select({ id: users.id, name: users.name, email: users.email, role: users.role, active: users.active, createdAt: users.createdAt })
    .from(users)
    .all();
  return c.json(list, 200);
}));

app.post("/users", requireAuth(async (c: any) => {
  const actor = c.get("user");
  if (actor.role !== "admin") return c.json({ error: "Forbidden" }, 403);
  const body = await c.req.json();
  const hashBuffer = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(body.password));
  const hash = Array.from(new Uint8Array(hashBuffer))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  const [user] = await db
    .insert(users)
    .values({ ...body, password: hash })
    .returning({ id: users.id, name: users.name, email: users.email, role: users.role });
  return c.json(user, 201);
}));

app.put("/users/:id", requireAuth(async (c: any) => {
  const actor = c.get("user");
  if (actor.role !== "admin") return c.json({ error: "Forbidden" }, 403);
  const targetId = Number(c.req.param("id"));
  const body = await c.req.json();
  const update: any = {};
  if (body.name) update.name = body.name;
  if (body.email) update.email = body.email;
  if (body.role) update.role = body.role;
  if (typeof body.active === "number") update.active = body.active;
  if (body.password) {
    const hashBuffer = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(body.password));
    update.password = Array.from(new Uint8Array(hashBuffer))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
  }
  const [updated] = await db
    .update(users)
    .set(update)
    .where(eq(users.id, targetId))
    .returning({ id: users.id, name: users.name, email: users.email, role: users.role });
  return c.json(updated, 200);
}));

app.delete("/users/:id", requireAuth(async (c: any) => {
  const actor = c.get("user");
  if (actor.role !== "admin") return c.json({ error: "Forbidden" }, 403);
  const targetId = Number(c.req.param("id"));
  if (targetId === actor.id) return c.json({ error: "No podés eliminar tu propio usuario" }, 400);
  await db.delete(sessions).where(eq(sessions.userId, targetId));
  await db.update(policies).set({ createdBy: null }).where(eq(policies.createdBy, targetId));
  await db.update(payments).set({ createdBy: null }).where(eq(payments.createdBy, targetId));
  await db.update(deliveries).set({ createdBy: null }).where(eq(deliveries.createdBy, targetId));
  await db.update(claims).set({ createdBy: null }).where(eq(claims.createdBy, targetId));
  await db.update(rebillings).set({ createdBy: null }).where(eq(rebillings.createdBy, targetId));
  await db.update(insureds).set({ createdBy: null }).where(eq(insureds.createdBy, targetId));
  await db.delete(users).where(eq(users.id, targetId));
  return c.json({ ok: true }, 200);
}));

// ─── CLAIMS (Siniestros) ──────────────────────────────────────────────────────
const CLAIM_STATUSES = ["pendiente", "nuevo", "en_curso", "reclamo_tercero", "resuelto"];

app.get("/claims", requireAuth(async (c: any) => {
  const q = c.req.query("search") || "";
  const statusFilter = c.req.query("status") || "";
  let result = await db
    .select({ claim: claims, policy: policies, insured: insureds, company: companies })
    .from(claims)
    .leftJoin(policies, eq(claims.policyId, policies.id))
    .leftJoin(insureds, eq(policies.insuredId, insureds.id))
    .leftJoin(companies, eq(policies.companyId, companies.id))
    .orderBy(desc(claims.createdAt));
  if (statusFilter) result = result.filter((r) => r.claim.status === statusFilter);
  if (q) {
    const lq = q.toLowerCase();
    result = result.filter(
      (r) =>
        r.policy?.policyNumber?.toLowerCase().includes(lq) ||
        r.insured?.name?.toLowerCase().includes(lq) ||
        r.claim.claimNumber?.toLowerCase().includes(lq) ||
        r.claim.incidentLocation?.toLowerCase().includes(lq)
    );
  }
  return c.json(result, 200);
}));

app.get("/claims/stats", requireAuth(async (c: any) => {
  const all = await db.select({ status: claims.status }).from(claims);
  const stats = { total: all.length, pendiente: 0, nuevo: 0, en_curso: 0, reclamo_tercero: 0, resuelto: 0 };
  for (const r of all) {
    if (r.status in stats) (stats as any)[r.status]++;
  }
  return c.json(stats, 200);
}));

app.get("/claims/:id", requireAuth(async (c: any) => {
  const result = await db
    .select({ claim: claims, policy: policies, insured: insureds, company: companies })
    .from(claims)
    .leftJoin(policies, eq(claims.policyId, policies.id))
    .leftJoin(insureds, eq(policies.insuredId, insureds.id))
    .leftJoin(companies, eq(policies.companyId, companies.id))
    .where(eq(claims.id, Number(c.req.param("id"))))
    .get();
  if (!result) return c.json({ error: "No encontrado" }, 404);
  return c.json(result, 200);
}));

app.post("/claims", requireAuth(async (c: any) => {
  const user = c.get("user");
  const body = await c.req.json();
  const hasPolicyId = body.policyId != null && body.policyId !== "";
  const hasStatus = body.status != null && body.status !== "";
  if (hasStatus && !CLAIM_STATUSES.includes(body.status)) {
    return c.json({ error: "Estado de siniestro inválido." }, 400);
  }
  const status = hasStatus ? body.status : "pendiente";
  if (status === "nuevo" && !hasPolicyId) {
    return c.json({ error: "No se puede crear un siniestro definitivo sin una póliza real asociada." }, 400);
  }
  const [row] = await db
    .insert(claims)
    .values({
      policyId: hasPolicyId ? Number(body.policyId) : null,
      claimNumber: body.claimNumber || null,
      status,
      manualInsured: body.manualInsured || null,
      manualCompany: body.manualCompany || null,
      manualPolicyNumber: body.manualPolicyNumber || null,
      manualPolicyType: body.manualPolicyType || null,
      manualNotes: body.manualNotes || null,
      createdBy: user.id,
    })
    .returning();
  return c.json(row, 201);
}));

app.put("/claims/:id", requireAuth(async (c: any) => {
  const body = await c.req.json();
  const id = Number(c.req.param("id"));
  const existing = await db.select().from(claims).where(eq(claims.id, id)).get();
  if (!existing) return c.json({ error: "No encontrado" }, 404);

  const hasStatusKey = "status" in body;
  if (hasStatusKey && (body.status == null || body.status === "" || !CLAIM_STATUSES.includes(body.status))) {
    return c.json({ error: "Estado de siniestro inválido." }, 400);
  }

  const hasPolicyIdKey = "policyId" in body;
  const effectivePolicyId = hasPolicyIdKey
    ? (body.policyId != null && body.policyId !== "" ? Number(body.policyId) : null)
    : existing.policyId;
  const effectiveStatus = hasStatusKey ? body.status : existing.status;
  if (effectiveStatus === "nuevo" && !effectivePolicyId) {
    return c.json({ error: "No se puede marcar como definitivo un siniestro sin una póliza real asociada." }, 400);
  }

  const update: any = { updatedAt: new Date() };
  const fields = [
    "policyId", "claimNumber", "status", "incidentDate", "incidentTime", "incidentLocation",
    "incidentDescription", "damages",
    "thirdPartyName", "thirdPartyDni", "thirdPartyPhone", "thirdPartyVehiclePlate",
    "thirdPartyVehicleBrand", "thirdPartyVehicleModel", "thirdPartyInsurer", "thirdPartyPolicyNumber",
    "claimFiled", "claimFiledDate", "claimCompany", "claimNumberThird", "claimNotes",
    "resolved", "resolvedDate", "resolutionNotes", "resolutionAmount",
    "manualInsured", "manualCompany", "manualPolicyNumber", "manualPolicyType", "manualNotes",
  ];
  for (const f of fields) {
    if (f in body) update[f] = body[f];
  }
  const [row] = await db.update(claims).set(update).where(eq(claims.id, id)).returning();
  return c.json(row, 200);
}));

app.delete("/claims/:id", requireAuth(async (c: any) => {
  await db.delete(claims).where(eq(claims.id, Number(c.req.param("id"))));
  return c.json({ ok: true }, 200);
}));

// ─── TASK TEMPLATES ───────────────────────────────────────────────────────────
app.get("/task-templates", requireAuth(async (c: any) => {
  const user = c.get("user");
  const isAdmin = user.role === "admin";
  const all = await db
    .select()
    .from(taskTemplates)
    .where(eq(taskTemplates.active, 1))
    .orderBy(asc(taskTemplates.order), asc(taskTemplates.id));
  // Non-admins don't see admin-only templates
  const list = isAdmin ? all : all.filter(t => !t.isAdminOnly);
  return c.json(list, 200);
}));

app.post("/task-templates", requireAuth(async (c: any) => {
  const user = c.get("user");
  const body = await c.req.json();
  const all = await db.select({ order: taskTemplates.order }).from(taskTemplates).all();
  const maxOrder = all.length ? Math.max(...all.map((t) => t.order)) : 0;
  const day = body.dayOfMonth ? parseInt(body.dayOfMonth, 10) : null;
  const isAdminOnly = user.role === "admin" && !!body.isAdminOnly ? 1 : 0;
  const [row] = await db
    .insert(taskTemplates)
    .values({ title: body.title, description: body.description || null, dayOfMonth: day, order: maxOrder + 1, isAdminOnly, createdBy: user.id })
    .returning();
  return c.json(row, 201);
}));

app.put("/task-templates/:id", requireAuth(async (c: any) => {
  const body = await c.req.json();
  const update: any = {};
  if ("title" in body) update.title = body.title;
  if ("description" in body) update.description = body.description || null;
  if ("dayOfMonth" in body) update.dayOfMonth = body.dayOfMonth ? parseInt(body.dayOfMonth, 10) : null;
  if ("order" in body) update.order = body.order;
  if ("active" in body) update.active = body.active;
  if ("isAdminOnly" in body) update.isAdminOnly = body.isAdminOnly ? 1 : 0;
  const [row] = await db.update(taskTemplates).set(update).where(eq(taskTemplates.id, Number(c.req.param("id")))).returning();
  return c.json(row, 200);
}));

app.delete("/task-templates/:id", requireAuth(async (c: any) => {
  // soft-delete
  await db.update(taskTemplates).set({ active: 0 }).where(eq(taskTemplates.id, Number(c.req.param("id"))));
  return c.json({ ok: true }, 200);
}));

// ─── TASKS ────────────────────────────────────────────────────────────────────
// GET /tasks?month=2026-05  — returns all tasks for that month, auto-generates recurring ones
app.get("/tasks", requireAuth(async (c: any) => {
  const user = c.get("user");
  const isAdmin = user.role === "admin";
  // mes operativo de Argentina — new Date().toISOString().substring(0,7) daba
  // el mes UTC, que se adelanta un mes entero durante las últimas ~3h de
  // Argentina del último día del mes (ver diagnóstico de fechas locales).
  const monthYear = c.req.query("month") || toArgentinaCalendarDay().slice(0, 7);

  // Auto-generate recurring tasks from active templates if not yet created for
  // this month. "existing" incluye filas dismissed=1 a propósito: una tarea
  // recurrente que el usuario borró (dismissed=1, ver DELETE /tasks/:id más
  // abajo) sigue contando como "ya existe para este template/mes" — así deja
  // de regenerarse con un id nuevo en cada carga (bug corregido, migración
  // 0032). onConflictDoNothing() SIN target a propósito: en SQLite, un
  // target explícito (template_id, month_year) exige que exista una UNIQUE
  // constraint/índice que calce esas columnas exactamente — si 0033
  // todavía no corrió (p.ej. bloqueada en producción por duplicados
  // preexistentes, ver scripts/preflight-0033-prod.ts), el INSERT revienta
  // con "ON CONFLICT clause does not match any PRIMARY KEY or UNIQUE
  // constraint" en cada carga de GET /tasks que necesite generar una tarea
  // — un 500 nuevo, peor que el bug que 0032 vino a arreglar (confirmado
  // por reproducción directa contra @libsql/client). Sin target, SQLite
  // aprovecha automáticamente cualquier UNIQUE constraint aplicable si
  // existe (la de 0033, apenas se cree) y no falla si todavía no existe
  // ninguna — sin protección ante la carrera todavía en ese caso, pero sin
  // romper nada. Ver
  // __tests__/tasks-migration-0032-0033-sequence.test.ts para los tres
  // estados (solo 0032, 0032+0033, concurrencia).
  const allTemplates = await db.select().from(taskTemplates).where(eq(taskTemplates.active, 1)).all();
  // Only generate from templates visible to this user
  const visibleTemplates = allTemplates.filter(t => isAdmin || !t.isAdminOnly);
  for (const tpl of visibleTemplates) {
    const existing = await db
      .select()
      .from(tasks)
      .where(eq(tasks.templateId, tpl.id))
      .all();
    const existsForMonth = existing.some((t) => t.monthYear === monthYear);
    if (!existsForMonth) {
      let dueDate: string | null = null;
      if (tpl.dayOfMonth) {
        const [y, m] = monthYear.split("-").map(Number);
        const lastDay = new Date(y, m, 0).getDate();
        const day = Math.min(tpl.dayOfMonth, lastDay);
        dueDate = `${y}-${String(m).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
      }
      await db.insert(tasks).values({
        templateId: tpl.id,
        monthYear,
        title: tpl.title,
        description: tpl.description,
        dueDate,
        status: "pendiente",
        isRecurring: 1,
        isAdminOnly: tpl.isAdminOnly,
        createdBy: user.id,
      }).onConflictDoNothing();
    }
  }

  const allTasks = await db
    .select()
    .from(tasks)
    .where(and(eq(tasks.monthYear, monthYear), eq(tasks.dismissed, 0)))
    .orderBy(desc(tasks.isRecurring), asc(tasks.createdAt));

  // Filter out admin-only tasks for non-admin users
  const list = isAdmin ? allTasks : allTasks.filter(t => !t.isAdminOnly);
  return c.json(list, 200);
}));

app.post("/tasks", requireAuth(async (c: any) => {
  const user = c.get("user");
  const body = await c.req.json();
  // Only admins can create admin-only tasks
  const isAdminOnly = user.role === "admin" && !!body.isAdminOnly ? 1 : 0;
  const [row] = await db
    .insert(tasks)
    .values({
      templateId: null,
      monthYear: body.monthYear,
      title: body.title,
      description: body.description || null,
      dueDate: body.dueDate || null,
      status: "pendiente",
      isRecurring: 0,
      isAdminOnly,
      createdBy: user.id,
    })
    .returning();
  return c.json(row, 201);
}));

app.put("/tasks/:id", requireAuth(async (c: any) => {
  const body = await c.req.json();
  const update: any = {};
  if ("status" in body) {
    update.status = body.status;
    update.completedAt = body.status === "realizada" ? new Date() : null;
  }
  if ("title" in body) update.title = body.title;
  if ("description" in body) update.description = body.description || null;
  if ("dueDate" in body) update.dueDate = body.dueDate || null;
  const [row] = await db.update(tasks).set(update).where(eq(tasks.id, Number(c.req.param("id")))).returning();
  return c.json(row, 200);
}));

// DELETE /tasks/:id — borrar una tarea recurrente (isRecurring=1) corta la
// recurrencia desde ese mes en adelante, no solo omite el mes actual: (a)
// desactiva el template (active=0), lo que además impide que el
// auto-generador de GET /tasks (más arriba) vuelva a crear instancias en
// cualquier mes futuro no consultado todavía, y (b) marca dismissed=1 en
// la instancia borrada Y en cualquier instancia del mismo template con
// monthYear >= al mes borrado — esto oculta instancias futuras que ya
// existían porque esos meses habían sido consultados (y por lo tanto
// generados) antes de este borrado, algo que desactivar el template por sí
// solo no alcanza a cubrir. Las instancias con monthYear anterior al mes
// borrado quedan intactas como historial (nunca se tocan, nunca se borran
// físicamente). Ambos pasos van en una única transacción para que el
// template nunca quede desactivado sin ocultar las instancias futuras, ni
// viceversa (ver tasks.test.ts, "borrar recurrente corta la recurrencia").
// Las tareas únicas (isRecurring=0) siguen con DELETE físico sin cambios —
// no tienen template ni auto-generación que las pueda "resucitar".
app.delete("/tasks/:id", requireAuth(async (c: any) => {
  const id = Number(c.req.param("id"));
  const row = await db.select().from(tasks).where(eq(tasks.id, id)).get();
  if (!row) return c.json({ ok: true }, 200);
  if (row.isRecurring === 1 && row.templateId != null) {
    const templateId = row.templateId;
    await db.transaction(async (tx) => {
      await tx.update(taskTemplates).set({ active: 0 }).where(eq(taskTemplates.id, templateId));
      await tx.update(tasks).set({ dismissed: 1 }).where(
        and(eq(tasks.templateId, templateId), gte(tasks.monthYear, row.monthYear))
      );
    });
  } else {
    await db.delete(tasks).where(eq(tasks.id, id));
  }
  return c.json({ ok: true }, 200);
}));

// GET /backup — full DB dump, todas las tablas de negocio (admin only)
app.get("/backup", requireAuth(async (c: any) => {
  const user = c.get("user");
  if (user.role !== "admin") return c.json({ error: "Forbidden" }, 403);

  const backup = await buildFullBackup(db.$client, {
    environment: process.env.NODE_ENV ?? "production",
    databaseUrl: process.env.DATABASE_URL ?? "",
  });

  const validation = validateFullBackup(backup, EXPECTED_BUSINESS_TABLES);
  if (!validation.ok) {
    return c.json({ error: "Backup incompleto o inconsistente", details: validation.errors }, 500);
  }
  if (validation.warnings.length > 0) {
    console.warn("GET /backup — warnings:", validation.warnings);
  }

  const ts = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const filename = `organizacion-curini-full-backup-${ts}.json`;
  return new Response(JSON.stringify(backup, null, 2), {
    status: 200,
    headers: {
      "Content-Type": "application/json",
      "Content-Disposition": `attachment; filename="${filename}"`,
    },
  });
}));

app.post("/import/el-norte", requireAuth(async (c: any) => {
  const user = c.get("user");
  const body = await c.req.json();
  const parsedPolicies: any[] = body.policies || [];
  if (!parsedPolicies.length) return c.json({ error: "Sin pólizas" }, 400);

  const results = {
    imported: 0,
    rebillings: 0,
    cancelled: 0,
    skipped: 0,
    errors: [] as string[],
  };

  // Buscar o crear la compañía El Norte
  let companyId: number;
  const existingCompany = await db.select().from(companies).where(eq(companies.name, "El Norte")).get();
  if (existingCompany) {
    companyId = existingCompany.id;
  } else {
    const [nc] = await db.insert(companies).values({ name: "El Norte" }).returning({ id: companies.id });
    companyId = nc.id;
  }

  // Helper: buscar o crear asegurado
  async function resolveInsured(p: any): Promise<number> {
    let existing = null;
    if (p.insuredDni) {
      existing = await db.select().from(insureds).where(eq(insureds.dni, String(p.insuredDni))).get();
    }
    if (!existing) {
      existing = await db.select().from(insureds).where(eq(insureds.name, p.insuredName)).get();
    }
    if (existing) {
      if (p.insuredEmail && !existing.email) await db.update(insureds).set({ email: p.insuredEmail }).where(eq(insureds.id, existing.id));
      if (p.insuredPhone && !existing.phone) await db.update(insureds).set({ phone: p.insuredPhone }).where(eq(insureds.id, existing.id));
      return existing.id;
    }
    const [ni] = await db.insert(insureds).values({
      name: p.insuredName,
      dni: p.insuredDni || null,
      phone: p.insuredPhone || null,
      email: p.insuredEmail || null,
      address: p.insuredAddress || null,
      createdBy: user.id,
    }).returning({ id: insureds.id });
    return ni.id;
  }

  // Helper: insertar cuotas. rebillingId=null → cuota base; con valor → generada por esa refacturación.
  async function insertInstallments(exec: any, policyId: number, installments: any[], rebillingId: number | null = null) {
    for (const inst of installments) {
      await exec.insert(policyInstallments).values({
        policyId,
        number: inst.number,
        dueDate: inst.dueDate,
        amount: inst.amount,
        status: "pendiente",
        rebillingId,
      });
    }
  }

  // Helper: determinar tipo y status
  function resolveTypeAndStatus(p: any) {
    const vt = (p.vehicleType || "").toLowerCase();
    const brand = (p.vehicleBrand || "").toUpperCase();
    const model = (p.vehicleModel || "").toUpperCase();
    let polType: string;
    if (vt === "motovehiculo" || vt === "moto") polType = "motovehiculo";
    else if (vt.includes("accidentes_pasajeros") || vt.includes("accidente")) polType = "accidentes";
    // XR aplica solo si la marca es Honda (Peugeot 206 XR → automotor)
    else if (brand === "HONDA" && /\b(WAVE|BIZ|TITAN|XR)\b/.test(model)) polType = "motovehiculo";
    else polType = "automotor";
    const today = toArgentinaCalendarDay();
    const daysToEnd = Math.ceil((new Date(p.endDate).getTime() - new Date(today).getTime()) / (1000 * 60 * 60 * 24));
    let status = "activa";
    if (daysToEnd < 0) status = "vencida";
    else if (daysToEnd <= 30) status = "por_vencer";
    return { polType, status };
  }

  for (const p of parsedPolicies) {
    try {
      const mov = (p.movType || "").toUpperCase();

      // ── ANULACION: cancelar póliza existente ──────────────────────────────
      if (mov.includes("ANULACION")) {
        const existing = await db.select().from(policies).where(eq(policies.policyNumber, String(p.policyNumber))).get();
        if (existing) {
          await db.update(policies).set({ status: "cancelada", notes: (existing.notes ? existing.notes + " | " : "") + "Anulada por importación El Norte" }).where(eq(policies.id, existing.id));
          results.cancelled++;
        } else {
          results.skipped++;
        }
        continue;
      }

      // ── NOTA DE CREDITO: ignorar ──────────────────────────────────────────
      if (mov.includes("NOTA DE CREDITO") || mov.includes("NOTA_DE_CREDITO")) {
        results.skipped++;
        continue;
      }

      // ── PRORROGA: refacturación sobre póliza existente ────────────────────
      if (mov.includes("PRORROGA")) {
        const existing = await db.select().from(policies).where(eq(policies.policyNumber, String(p.policyNumber))).get();
        if (existing) {
          // Rebilling + cuotas en una única transacción: si falla una cuota, no queda rebilling.
          await db.transaction(async (tx) => {
            const [reb] = await tx.insert(rebillings).values({
              policyId: existing.id,
              billingStart: p.startDate,
              billingEnd: p.endDate,
              premium: p.premium || null,
              sumInsured: p.sumInsured || null,
              notes: `Importado de El Norte. Prórroga endoso ${p.endoso || ""}`,
              createdBy: user.id,
            }).returning({ id: rebillings.id });
            if (p.installments?.length > 0) await insertInstallments(tx, existing.id, p.installments, reb!.id);
            const { status } = resolveTypeAndStatus(p);
            await tx.update(policies).set({ endDate: p.endDate, status, premium: p.premium || existing.premium }).where(eq(policies.id, existing.id));
          });
          results.rebillings++;
          continue;
        }
        // Si no existe la póliza original pero hay datos base del frontend → crear base + rebilling
        if (p._baseStartDate) {
          const insuredId = await resolveInsured(p);
          const { polType } = resolveTypeAndStatus(p);
          const isMoto = polType === "motovehiculo";

          // 1. Crear póliza base con los datos provistos manualmente
          const basePolRows = await db.insert(policies).values({
            policyNumber: String(p.policyNumber),
            type: polType,
            status: "vencida",
            companyId,
            insuredId,
            premium: p._basePremium || p.premium || null,
            sumInsured: p._baseSumInsured || p.sumInsured || null,
            coverageType: p._baseCoverage || p.coverageLabel || null,
            startDate: p._baseStartDate,
            endDate: p._baseEndDate || p.startDate,
            isRebilling: 0,
            vehicleBrand: !isMoto ? (p.vehicleBrand || null) : null,
            vehicleModel: !isMoto ? (p.vehicleModel || null) : null,
            vehicleYear: !isMoto ? (p.vehicleYear || null) : null,
            vehiclePlate: !isMoto ? (p.vehiclePlate || null) : null,
            motoBrand: isMoto ? (p.vehicleBrand || null) : null,
            motoModel: isMoto ? (p.vehicleModel || null) : null,
            motoYear: isMoto ? (p.vehicleYear || null) : null,
            motoPlate: isMoto ? (p.vehiclePlate || null) : null,
            motoEngine: isMoto ? (p.engineNumber || null) : null,
            notes: p._baseNotes || "Póliza base creada manualmente al importar prórroga",
            createdBy: user.id,
          }).returning({ id: policies.id });

          // 2. Agregar la prórroga como rebilling encima de la base (rebilling + cuotas en una transacción)
          const basePolId = basePolRows[0]!.id;
          const { status } = resolveTypeAndStatus(p);
          await db.transaction(async (tx) => {
            const [reb] = await tx.insert(rebillings).values({
              policyId: basePolId,
              billingStart: p.startDate,
              billingEnd: p.endDate,
              premium: p.premium || null,
              sumInsured: p.sumInsured || null,
              notes: `Importado de El Norte. Prórroga endoso ${p.endoso || ""}`,
              createdBy: user.id,
            }).returning({ id: rebillings.id });
            // Actualizar estado de la póliza base con datos de la prórroga
            await tx.update(policies).set({ endDate: p.endDate, status, premium: p.premium || null }).where(eq(policies.id, basePolId));
            if (p.installments?.length > 0) await insertInstallments(tx, basePolId, p.installments, reb!.id);
          });
          results.rebillings++;
          continue;
        }
        // Sin datos base → caer en creación marcada como rebilling (huérfana)
      }

      // ── RENOVACION o PRORROGA sin póliza existente: crear nueva ──────────
      const existingPol = await db.select().from(policies).where(eq(policies.policyNumber, String(p.policyNumber))).get();
      if (existingPol && !mov.includes("PRORROGA")) {
        results.skipped++;
        continue;
      }

      const insuredId = await resolveInsured(p);
      const { polType, status } = resolveTypeAndStatus(p);
      const isMoto = polType === "motovehiculo";
      const isRebilling = mov.includes("PRORROGA") ? 1 : 0;

      const [newPolicy] = await db.insert(policies).values({
        policyNumber: String(p.policyNumber),
        type: polType,
        status,
        companyId,
        insuredId,
        premium: p.premium || null,
        sumInsured: p.sumInsured || null,
        coverageType: p.coverageLabel || null,
        startDate: p.startDate,
        endDate: p.endDate,
        installments: p.installments?.length || null,
        isRebilling,
        vehicleBrand: !isMoto ? (p.vehicleBrand || null) : null,
        vehicleModel: !isMoto ? (p.vehicleModel || null) : null,
        vehicleYear: !isMoto ? (p.vehicleYear || null) : null,
        vehiclePlate: !isMoto ? (p.vehiclePlate || null) : null,
        motoBrand: isMoto ? (p.vehicleBrand || null) : null,
        motoModel: isMoto ? (p.vehicleModel || null) : null,
        motoYear: isMoto ? (p.vehicleYear || null) : null,
        motoPlate: isMoto ? (p.vehicleModel || null) : null,
        motoEngine: isMoto ? (p.engineNumber || null) : null,
        notes: `Importado de El Norte. Movimiento: ${p.movType || "RENOVACION"}`,
        createdBy: user.id,
      }).returning({ id: policies.id });

      if (p.installments?.length > 0) await insertInstallments(db, newPolicy.id, p.installments, null);

      isRebilling ? results.rebillings++ : results.imported++;

    } catch (e: any) {
      results.errors.push(`Póliza ${p.policyNumber}: ${e.message}`);
      results.skipped++;
    }
  }

  return c.json(results, 200);
}));

// ── /import/rivadavia ────────────────────────────────────────────────────────
// Misma lógica de inserción que El Norte. El parsing ya viene hecho desde el frontend.
// Diferencias: nombre de compañía "Rivadavia", tipo REDUCCION → skip
app.post("/import/rivadavia", requireAuth(async (c: any) => {
  const user = c.get("user");
  const body = await c.req.json();
  const parsedPolicies: any[] = body.policies || [];
  if (!parsedPolicies.length) return c.json({ error: "Sin pólizas" }, 400);

  const results = { imported: 0, rebillings: 0, cancelled: 0, skipped: 0, errors: [] as string[] };

  // Buscar o crear la compañía Rivadavia
  let companyId: number;
  const existingCompany = await db.select().from(companies).where(eq(companies.name, "Rivadavia")).get();
  if (existingCompany) {
    companyId = existingCompany.id;
  } else {
    const [nc] = await db.insert(companies).values({ name: "Rivadavia" }).returning({ id: companies.id });
    companyId = nc.id;
  }

  async function resolveInsured(p: any): Promise<number> {
    let existing = null;
    if (p.insuredDni) existing = await db.select().from(insureds).where(eq(insureds.dni, String(p.insuredDni))).get();
    if (!existing) existing = await db.select().from(insureds).where(eq(insureds.name, p.insuredName)).get();
    if (existing) {
      if (p.insuredEmail && !existing.email) await db.update(insureds).set({ email: p.insuredEmail }).where(eq(insureds.id, existing.id));
      if (p.insuredPhone && !existing.phone) await db.update(insureds).set({ phone: p.insuredPhone }).where(eq(insureds.id, existing.id));
      return existing.id;
    }
    const [ni] = await db.insert(insureds).values({
      name: p.insuredName, dni: p.insuredDni ? String(p.insuredDni) : null,
      email: p.insuredEmail || null, phone: p.insuredPhone || null,
      address: p.insuredAddress || null, createdBy: user.id,
    }).returning({ id: insureds.id });
    return ni.id;
  }

  async function insertInstallments(exec: any, policyId: number, installments: any[], rebillingId: number | null = null) {
    for (const inst of installments) {
      await exec.insert(policyInstallments).values({
        policyId, number: inst.number, dueDate: inst.dueDate, amount: inst.amount, status: "pendiente", rebillingId,
      });
    }
  }

  function resolveTypeAndStatus(p: any) {
    const vt = (p.vehicleType || "").toLowerCase();
    let polType: string;
    if      (vt === "motovehiculo" || vt === "moto") polType = "motovehiculo";
    else if (vt === "accidentes_pasajeros")           polType = "accidentes_pasajeros";
    else if (vt === "hogar")                          polType = "hogar";
    else if (vt === "riesgos_varios")                 polType = "riesgos_varios";
    else if (vt === "integral_comercio")              polType = "integral_comercio";
    else polType = "automotor";
    const today = toArgentinaCalendarDay();
    const daysToEnd = Math.ceil((new Date(p.endDate).getTime() - new Date(today).getTime()) / (1000 * 60 * 60 * 24));
    let status = "activa";
    if (daysToEnd < 0) status = "vencida";
    else if (daysToEnd <= 30) status = "por_vencer";
    return { polType, status };
  }

  // Buscar póliza automotor 02 de un asegurado con endDate exacto (evita picks incorrectos)
  async function findParentAutoPolicyId(insuredDni: string, insuredName: string, endDate: string): Promise<number | null> {
    try {
      let ins = insuredDni
        ? await db.select().from(insureds).where(eq(insureds.dni, String(insuredDni))).get()
        : null;
      if (!ins && insuredName) ins = await db.select().from(insureds).where(eq(insureds.name, insuredName)).get();
      if (!ins) return null;
      const autoPol = await db.select().from(policies)
        .where(and(
          eq(policies.insuredId, ins.id),
          eq(policies.companyId, companyId),
          eq(policies.type, "automotor"),
          eq(policies.endDate, endDate),
        ))
        .orderBy(desc(policies.startDate))
        .limit(1)
        .get();
      return autoPol ? autoPol.id : null;
    } catch { return null; }
  }

  // ── Pasada 1: pólizas principales 02/04/05/09/20 ────────────────────────────
  // Mapa para vincular 10s del mismo batch: `${dni}|${endDate}` → policyId automotor
  const batchAutomotorMap = new Map<string, number>(); // clave: `${dni}|${startDate}|${endDate}`
  const mainPolicies = parsedPolicies.filter(p => !String(p.policyNumber).startsWith("09-10-"));
  const tenPolicies  = parsedPolicies.filter(p =>  String(p.policyNumber).startsWith("09-10-"));

  for (const p of mainPolicies) {
    try {
      const mov = (p.movType || "").toUpperCase();

      // REDUCCION → skip
      if (mov.includes("REDUCCION")) { results.skipped++; continue; }

      // ANULACION
      if (mov.includes("ANULACION")) {
        const existing = await db.select().from(policies).where(eq(policies.policyNumber, String(p.policyNumber))).get();
        if (existing) {
          await db.update(policies).set({ status: "cancelada", notes: (existing.notes ? existing.notes + " | " : "") + "Anulada por importación Rivadavia" }).where(eq(policies.id, existing.id));
          results.cancelled++;
        } else {
          results.skipped++;
        }
        continue;
      }

      // PRORROGA
      if (mov.includes("PRORROGA")) {
        let existing = await db.select().from(policies).where(eq(policies.policyNumber, String(p.policyNumber))).get();
        if (!existing && p._renovacionRef) {
          const refNum = String(p._renovacionRef).split("/").pop() || "";
          if (refNum) {
            const candidates = await db.select().from(policies).where(like(policies.policyNumber, `%${refNum}%`)).all();
            if (candidates.length > 0) existing = candidates[0];
          }
        }
        if (existing) {
          await db.transaction(async (tx) => {
            const [reb] = await tx.insert(rebillings).values({
              policyId: existing.id,
              billingStart: p.startDate, billingEnd: p.endDate,
              premium: p.premium || null, sumInsured: p.sumInsured || null,
              notes: `Importado de Rivadavia`,
              createdBy: user.id,
            }).returning({ id: rebillings.id });
            if (p.installments?.length > 0) await insertInstallments(tx, existing.id, p.installments, reb!.id);
            const { status } = resolveTypeAndStatus(p);
            await tx.update(policies).set({ endDate: p.endDate, status, premium: p.premium || existing.premium }).where(eq(policies.id, existing.id));
          });
          if (existing.type === "automotor" && p.insuredDni) {
            batchAutomotorMap.set(`${p.insuredDni}|${p.startDate}|${p.endDate}`, existing.id);
          }
          results.rebillings++;
          continue;
        }
        // Huérfana con datos base provistos
        if (p._baseStartDate) {
          const insuredId = await resolveInsured(p);
          const { polType } = resolveTypeAndStatus(p);
          const isMoto = polType === "motovehiculo";
          const basePolRows = await db.insert(policies).values({
            policyNumber: String(p.policyNumber), type: polType, status: "vencida",
            companyId, insuredId,
            premium: p._basePremium || p.premium || null,
            sumInsured: p._baseSumInsured || p.sumInsured || null,
            coverageType: p._baseCoverage || p.coverageLabel || null,
            startDate: p._baseStartDate, endDate: p._baseEndDate || p.startDate,
            isRebilling: 0,
            vehicleBrand: !isMoto ? (p.vehicleBrand || null) : null,
            vehicleModel: !isMoto ? (p.vehicleModel || null) : null,
            vehicleYear: !isMoto ? (p.vehicleYear || null) : null,
            vehiclePlate: !isMoto ? (p.vehiclePlate || null) : null,
            motoBrand: isMoto ? (p.vehicleBrand || null) : null,
            motoModel: isMoto ? (p.vehicleModel || null) : null,
            motoYear: isMoto ? (p.vehicleYear || null) : null,
            motoPlate: isMoto ? (p.vehiclePlate || null) : null,
            motoEngine: isMoto ? (p.engineNumber || null) : null,
            notes: p._baseNotes || "Póliza base creada manualmente al importar prórroga",
            createdBy: user.id,
          }).returning({ id: policies.id });
          const basePolId = basePolRows[0]!.id;
          const { status } = resolveTypeAndStatus(p);
          await db.transaction(async (tx) => {
            const [reb] = await tx.insert(rebillings).values({
              policyId: basePolId, billingStart: p.startDate, billingEnd: p.endDate,
              premium: p.premium || null, sumInsured: p.sumInsured || null,
              notes: `Importado de Rivadavia`, createdBy: user.id,
            }).returning({ id: rebillings.id });
            await tx.update(policies).set({ endDate: p.endDate, status, premium: p.premium || null }).where(eq(policies.id, basePolId));
            if (p.installments?.length > 0) await insertInstallments(tx, basePolId, p.installments, reb!.id);
          });
          if (polType === "automotor" && p.insuredDni) {
            batchAutomotorMap.set(`${p.insuredDni}|${p.startDate}|${p.endDate}`, basePolId);
          }
          results.rebillings++;
          continue;
        }
        // Sin datos base → crear como póliza nueva marcada isRebilling
      }

      // PÓLIZA NUEVA
      const existingPol = await db.select().from(policies).where(eq(policies.policyNumber, String(p.policyNumber))).get();
      if (existingPol && !mov.includes("PRORROGA")) { results.skipped++; continue; }

      const insuredId = await resolveInsured(p);
      const { polType, status } = resolveTypeAndStatus(p);
      const isMoto = polType === "motovehiculo";
      const isRebilling = mov.includes("PRORROGA") ? 1 : 0;

      const [newPolicy] = await db.insert(policies).values({
        policyNumber: String(p.policyNumber), type: polType, status,
        companyId, insuredId,
        premium: p.premium || null, sumInsured: p.sumInsured || null,
        coverageType: p.coverageLabel || null,
        startDate: p.startDate, endDate: p.endDate,
        installments: p.installments?.length || null,
        isRebilling,
        vehicleBrand: !isMoto ? (p.vehicleBrand || null) : null,
        vehicleModel: !isMoto ? (p.vehicleModel || null) : null,
        vehicleYear: !isMoto ? (p.vehicleYear || null) : null,
        vehiclePlate: !isMoto ? (p.vehiclePlate || null) : null,
        motoBrand: isMoto ? (p.vehicleBrand || null) : null,
        motoModel: isMoto ? (p.vehicleModel || null) : null,
        motoYear: isMoto ? (p.vehicleYear || null) : null,
        motoPlate: isMoto ? (p.vehiclePlate || null) : null,
        motoEngine: isMoto ? (p.engineNumber || null) : null,
        notes: `Importado de Rivadavia. Movimiento: ${p.movType || "RENOVACION"}`,
        createdBy: user.id,
      }).returning({ id: policies.id });

      if (p.installments?.length > 0) await insertInstallments(db, newPolicy.id, p.installments, null);
      if (polType === "automotor" && p.insuredDni) {
        batchAutomotorMap.set(`${p.insuredDni}|${p.startDate}|${p.endDate}`, newPolicy!.id);
      }
      isRebilling ? results.rebillings++ : results.imported++;

    } catch (e: any) {
      results.errors.push(`Póliza ${p.policyNumber}: ${e.message}`);
      results.skipped++;
    }
  }

  // ── Pasada 2: pólizas 10 (accidentes_pasajeros) ──────────────────────────────
  for (const p of tenPolicies) {
    try {
      const mov = (p.movType || "").toUpperCase();

      if (mov.includes("REDUCCION")) { results.skipped++; continue; }

      // ANULACION de 10 existente
      if (mov.includes("ANULACION")) {
        const existing = await db.select().from(policies).where(eq(policies.policyNumber, String(p.policyNumber))).get();
        if (existing) {
          await db.update(policies).set({ status: "cancelada", notes: (existing.notes ? existing.notes + " | " : "") + "Anulada por importación Rivadavia" }).where(eq(policies.id, existing.id));
          results.cancelled++;
        } else {
          results.skipped++;
        }
        continue;
      }

      // PRORROGA de 10 existente
      if (mov.includes("PRORROGA")) {
        let existing = await db.select().from(policies).where(eq(policies.policyNumber, String(p.policyNumber))).get();
        if (!existing && p._renovacionRef) {
          const refNum = String(p._renovacionRef).split("/").pop() || "";
          if (refNum) {
            const candidates = await db.select().from(policies).where(like(policies.policyNumber, `%${refNum}%`)).all();
            if (candidates.length > 0) existing = candidates[0];
          }
        }
        if (existing) {
          await db.transaction(async (tx) => {
            const [reb] = await tx.insert(rebillings).values({
              policyId: existing.id,
              billingStart: p.startDate, billingEnd: p.endDate,
              premium: p.premium || null, sumInsured: p.sumInsured || null,
              notes: `Importado de Rivadavia`,
              createdBy: user.id,
            }).returning({ id: rebillings.id });
            if (p.installments?.length > 0) await insertInstallments(tx, existing.id, p.installments, reb!.id);
            const { status } = resolveTypeAndStatus(p);
            await tx.update(policies).set({ endDate: p.endDate, status, premium: p.premium || existing.premium }).where(eq(policies.id, existing.id));
          });
          results.rebillings++;
          continue;
        }
        // Sin 10 previa → crear nueva con padre (fall through)
      }

      // Duplicado check
      const existingPol = await db.select().from(policies).where(eq(policies.policyNumber, String(p.policyNumber))).get();
      if (existingPol && !mov.includes("PRORROGA")) { results.skipped++; continue; }

      // Buscar padre 02 en batch del mismo TXT, luego en DB con endDate exacto
      const batchKey = `${p.insuredDni}|${p.startDate}|${p.endDate}`;
      let parentPolicyId = batchAutomotorMap.get(batchKey) ?? null;
      if (!parentPolicyId) {
        parentPolicyId = await findParentAutoPolicyId(p.insuredDni, p.insuredName, p.endDate);
      }
      if (!parentPolicyId) {
        results.errors.push(`Póliza ${p.policyNumber} (acc. pasajeros): sin automotor 02 para DNI ${p.insuredDni}, venc. ${p.endDate}. Revisar manualmente.`);
        results.skipped++;
        continue;
      }

      const insuredId = await resolveInsured(p);
      const { status } = resolveTypeAndStatus(p);
      const isRebilling = mov.includes("PRORROGA") ? 1 : 0;

      const [newPolicy] = await db.insert(policies).values({
        policyNumber: String(p.policyNumber), type: "accidentes_pasajeros", status,
        companyId, insuredId,
        premium: p.premium || null, sumInsured: p.sumInsured || null,
        coverageType: p.coverageLabel || null,
        startDate: p.startDate, endDate: p.endDate,
        installments: p.installments?.length || null,
        isRebilling,
        parentPolicyId,
        notes: `Importado de Rivadavia. Movimiento: ${p.movType || "RENOVACION"}`,
        createdBy: user.id,
      }).returning({ id: policies.id });

      if (p.installments?.length > 0) await insertInstallments(db, newPolicy.id, p.installments, null);
      isRebilling ? results.rebillings++ : results.imported++;

    } catch (e: any) {
      results.errors.push(`Póliza ${p.policyNumber}: ${e.message}`);
      results.skipped++;
    }
  }

  return c.json(results, 200);
}));
// ─────────────────────────────────────────────────────────────────────────────

// ── /import/cooperacion ──────────────────────────────────────────────────────
app.post("/import/cooperacion", requireAuth(async (c: any) => {
  const user = c.get("user");
  const body = await c.req.json();
  const parsedPolicies: any[] = body.policies || [];
  if (!parsedPolicies.length) return c.json({ error: "Sin pólizas" }, 400);

  const results = { imported: 0, rebillings: 0, cancelled: 0, skipped: 0, errors: [] as string[] };

  // Buscar o crear la compañía Cooperación
  let companyId: number;
  const existingCompany = await db.select().from(companies).where(eq(companies.name, "Cooperación")).get();
  if (existingCompany) {
    companyId = existingCompany.id;
  } else {
    const [nc] = await db.insert(companies).values({ name: "Cooperación" }).returning({ id: companies.id });
    companyId = nc.id;
  }

  async function resolveInsured(p: any): Promise<number> {
    let existing = null;
    if (p.insuredDni) existing = await db.select().from(insureds).where(eq(insureds.dni, String(p.insuredDni))).get();
    if (!existing) existing = await db.select().from(insureds).where(eq(insureds.name, p.insuredName)).get();
    if (existing) {
      if (p.insuredAddress && !existing.address) await db.update(insureds).set({ address: p.insuredAddress }).where(eq(insureds.id, existing.id));
      return existing.id;
    }
    const [ni] = await db.insert(insureds).values({
      name: p.insuredName, dni: p.insuredDni ? String(p.insuredDni) : null,
      address: p.insuredAddress || null, createdBy: user.id,
    }).returning({ id: insureds.id });
    return ni.id;
  }

  function resolveStatus(endDate: string): string {
    const today = toArgentinaCalendarDay();
    const days = Math.ceil((new Date(endDate).getTime() - new Date(today).getTime()) / 86400000);
    if (days < 0) return "vencida";
    if (days <= 30) return "por_vencer";
    return "activa";
  }

  // Buscar póliza principal por número (para subpólizas con _parentPolicyNumber)
  async function findParentByNumber(policyNumber: string): Promise<number | null> {
    if (!policyNumber) return null;
    const found = await db.select().from(policies)
      .where(and(eq(policies.policyNumber, policyNumber), eq(policies.companyId, companyId)))
      .get();
    return found ? found.id : null;
  }

  // Busca padre auto/moto del mismo asegurado en Cooperación.
  // Paso 1: vigencia exacta. Paso 2: superposición. Con 0 o >1 por superposición → null.
  async function findParentByDniVigencia(insuredDni: string, startDate: string, endDate: string): Promise<number | null> {
    if (!insuredDni) return null;
    const ins = await db.select().from(insureds).where(eq(insureds.dni, String(insuredDni))).get();
    if (!ins) return null;

    const exact = await db.select().from(policies)
      .where(and(
        eq(policies.insuredId, ins.id),
        eq(policies.companyId, companyId),
        inArray(policies.type, ["automotor", "motovehiculo"]),
        eq(policies.startDate, startDate),
        eq(policies.endDate, endDate),
      ))
      .limit(1).get();
    if (exact) return exact.id;

    const candidates = await db.select().from(policies)
      .where(and(
        eq(policies.insuredId, ins.id),
        eq(policies.companyId, companyId),
        inArray(policies.type, ["automotor", "motovehiculo"]),
        lte(policies.startDate, endDate),
        gte(policies.endDate, startDate),
      ))
      .all();

    return candidates.length === 1 ? candidates[0].id : null;
  }

  // Pasada 1: principales (ramo 32, 31 standalone, 46)
  // Pasada 2: hijas (ramo 41 con 14- o 1405..., ramo 31 con 12-)
  const mainPolicies = parsedPolicies.filter((p: any) => !p._parentPolicyNumber && !p._findParentByDni);
  const childPolicies = parsedPolicies.filter((p: any) =>  p._parentPolicyNumber || p._findParentByDni);

  for (const p of [...mainPolicies, ...childPolicies]) {
    try {
      const mov = (p.movType || "").toUpperCase();

      // ANULACION
      if (mov === "ANULACION") {
        const existing = await db.select().from(policies).where(and(
          eq(policies.policyNumber, String(p.policyNumber)),
          eq(policies.companyId, companyId),
        )).get();
        if (existing) {
          await db.update(policies).set({ status: "cancelada", notes: (existing.notes ? existing.notes + " | " : "") + "Anulada por importación Cooperación" }).where(eq(policies.id, existing.id));
          results.cancelled++;
        } else {
          results.skipped++;
        }
        continue;
      }

      // ENDOSO → skip por ahora
      if (mov === "ENDOSO") { results.skipped++; continue; }

      // RENOVACION / ALTA: si ya existe actualizar fechas y status, si no crear
      const existing = await db.select().from(policies).where(and(
        eq(policies.policyNumber, String(p.policyNumber)),
        eq(policies.companyId, companyId),
      )).get();

      const vt = (p.vehicleType || "").toLowerCase();
      const isMoto = vt === "motovehiculo";
      const isAccPas = vt === "accidentes_pasajeros";
      const isHogar = vt === "hogar";
      const isCascos = vt === "cascos";
      const status = resolveStatus(p.endDate);

      // Resolver parentPolicyId si es subpóliza
      let parentPolicyId: number | null = null;
      if (p._parentPolicyNumber) {
        parentPolicyId = await findParentByNumber(p._parentPolicyNumber);
      }
      if (p._findParentByDni) {
        parentPolicyId = await findParentByDniVigencia(p.insuredDni, p.startDate, p.endDate);
      }
      // Ramo 41 nueva sin padre confirmado → no importar
      if (vt === "accidentes_pasajeros" && parentPolicyId === null && !existing) {
        results.skipped++;
        results.errors.push(`Póliza ${p.policyNumber}: ramo 41 sin póliza principal asociable`);
        continue;
      }

      if (existing) {
        // Ya existe → actualizar vigencia
        await db.update(policies).set({
          startDate: p.startDate, endDate: p.endDate, status,
          sumInsured: p.sumInsured || existing.sumInsured,
          coverageType: p.coverageLabel || existing.coverageType,
          parentPolicyId: parentPolicyId ?? existing.parentPolicyId,
          updatedAt: new Date(),
        }).where(eq(policies.id, existing.id));
        results.rebillings++;
        continue;
      }

      // Crear nueva
      const insuredId = await resolveInsured(p);
      await db.insert(policies).values({
        policyNumber: String(p.policyNumber),
        type: vt || "automotor",
        status,
        companyId,
        insuredId,
        premium: p.premium || null,
        sumInsured: p.sumInsured || null,
        coverageType: p.coverageLabel || null,
        startDate: p.startDate,
        endDate: p.endDate,
        vigencyPeriod: "cuatrimestral",
        isRebilling: 0,
        vehicleBrand: (!isMoto && !isAccPas && !isHogar && !isCascos) ? (p.vehicleBrand || null) : null,
        vehicleModel: (!isMoto && !isAccPas && !isHogar && !isCascos) ? (p.vehicleModel || null) : null,
        vehiclePlate: (!isMoto && !isAccPas && !isHogar && !isCascos) ? (p.vehiclePlate || null) : null,
        motoBrand: isMoto ? (p.vehicleBrand || null) : null,
        motoModel: isMoto ? (p.vehicleModel || null) : null,
        motoPlate: isMoto ? (p.vehiclePlate || null) : null,
        parentPolicyId,
        notes: `Importado de Cooperación. Ramo: ${p.coverageCode || ""}`,
        createdBy: user.id,
      });
      results.imported++;

    } catch (e: any) {
      results.errors.push(`Póliza ${p.policyNumber}: ${e.message}`);
      results.skipped++;
    }
  }

  return c.json(results, 200);
}));
// ── /import/mercantil-andina ──────────────────────────────────────────────────
app.post("/import/mercantil-andina", requireAuth(async (c: any) => {
  const user = c.get("user");
  const body = await c.req.json();
  const parsedPolicies: any[] = body.policies || [];
  if (!parsedPolicies.length) return c.json({ error: "Sin pólizas" }, 400);

  const results = { imported: 0, rebillings: 0, cancelled: 0, skipped: 0, errors: [] as string[] };

  // Buscar o crear la compañía
  let companyId: number;
  const existingCompany = await db.select().from(companies).where(eq(companies.name, "Mercantil Andina")).get();
  if (existingCompany) {
    companyId = existingCompany.id;
  } else {
    const [nc] = await db.insert(companies).values({ name: "Mercantil Andina" }).returning({ id: companies.id });
    companyId = nc.id;
  }

  async function resolveInsured(p: any): Promise<number> {
    let existing = null;
    if (p.insuredDni) existing = await db.select().from(insureds).where(eq(insureds.dni, String(p.insuredDni))).get();
    if (!existing) existing = await db.select().from(insureds).where(eq(insureds.name, p.insuredName)).get();
    if (existing) {
      if (p.insuredAddress && !existing.address)
        await db.update(insureds).set({ address: p.insuredAddress }).where(eq(insureds.id, existing.id));
      return existing.id;
    }
    const [ni] = await db.insert(insureds).values({
      name: p.insuredName,
      dni: p.insuredDni ? String(p.insuredDni) : null,
      address: p.insuredAddress || null,
      createdBy: user.id,
    }).returning({ id: insureds.id });
    return ni.id;
  }

  function resolveStatus(endDate: string): string {
    const today = toArgentinaCalendarDay();
    const days = Math.ceil((new Date(endDate).getTime() - new Date(today).getTime()) / 86400000);
    if (days < 0) return "vencida";
    if (days <= 30) return "por_vencer";
    return "activa";
  }

  // Vigencia dinámica según duración en meses
  function resolveVigencyPeriod(startDate: string, endDate: string): string {
    if (!startDate || !endDate) return "anual";
    const start = new Date(startDate);
    const end = new Date(endDate);
    const months = (end.getFullYear() - start.getFullYear()) * 12 + (end.getMonth() - start.getMonth());
    if (months <= 1) return "mensual";
    if (months <= 4) return "cuatrimestral";
    if (months <= 6) return "semestral";
    return "anual";
  }

  // Para accidentes_pasajeros: buscar auto activo en Mercantil Andina con mismo DNI
  async function findParentByDni(dni: string): Promise<number | null> {
    if (!dni) return null;
    const insured = await db.select().from(insureds).where(eq(insureds.dni, String(dni))).get();
    if (!insured) return null;
    const found = await db.select().from(policies).where(and(
      eq(policies.insuredId, insured.id),
      eq(policies.companyId, companyId),
      eq(policies.type, "automotor"),
    )).get();
    return found ? found.id : null;
  }

  for (const p of parsedPolicies) {
    try {
      const mov = (p.movType || "").toUpperCase();
      const vt = (p.vehicleType || "").toLowerCase();
      const isAccPas = vt === "accidentes_pasajeros";
      const isMoto = vt === "motovehiculo";
      const isHogar = vt === "hogar";
      const status = resolveStatus(p.endDate);

      // ── ANULACION ──
      if (mov === "ANULACION") {
        const existing = await db.select().from(policies).where(and(
          eq(policies.policyNumber, String(p.policyNumber)),
          eq(policies.companyId, companyId),
        )).get();
        if (existing) {
          await db.update(policies).set({
            status: "cancelada",
            notes: (existing.notes ? existing.notes + " | " : "") + "Anulada por importación Mercantil Andina",
          }).where(eq(policies.id, existing.id));
          results.cancelled++;
        } else {
          results.skipped++;
        }
        continue;
      }

      // ── RENOVACION: extensión vigencia → rebilling sobre póliza existente ──
      if (mov === "RENOVACION") {
        const existing = await db.select().from(policies).where(and(
          eq(policies.policyNumber, String(p.policyNumber)),
          eq(policies.companyId, companyId),
        )).get();
        if (existing) {
          await db.insert(rebillings).values({
            policyId: existing.id,
            billingStart: p.startDate,
            billingEnd: p.endDate,
            premium: p.premium || null,
            sumInsured: p.sumInsured || null,
            notes: `Importado de Mercantil Andina. Extensión de vigencia.`,
            createdBy: user.id,
          });
          // Actualizar endDate y status de la póliza base
          await db.update(policies).set({
            endDate: p.endDate,
            status,
            premium: p.premium || existing.premium,
            updatedAt: new Date(),
          }).where(eq(policies.id, existing.id));
          results.rebillings++;
          continue;
        }
        // Si no existe la póliza aún, caer en creación (ALTA implícita)
      }

      // ── ALTA (o RENOVACION sin póliza existente): crear nueva ──
      // Resolver parentPolicyId
      let parentPolicyId: number | null = null;
      if (isAccPas && p._linkByDni && p.insuredDni) {
        parentPolicyId = await findParentByDni(String(p.insuredDni));
      }

      const insuredId = await resolveInsured(p);
      const vigencyPeriod = resolveVigencyPeriod(p.startDate, p.endDate);

      await db.insert(policies).values({
        policyNumber: String(p.policyNumber),
        type: vt || "automotor",
        status,
        companyId,
        insuredId,
        premium: p.premium || null,
        sumInsured: p.sumInsured || null,
        coverageType: p.coverageLabel || null,
        startDate: p.startDate,
        endDate: p.endDate,
        vigencyPeriod,
        isRebilling: 0,
        vehicleBrand: (!isMoto && !isAccPas && !isHogar) ? (p.vehicleBrand || null) : null,
        vehicleModel: (!isMoto && !isAccPas && !isHogar) ? (p.vehicleModel || null) : null,
        vehicleYear: (!isMoto && !isAccPas && !isHogar) ? (p.vehicleYear || null) : null,
        vehiclePlate: (!isMoto && !isAccPas && !isHogar) ? (p.vehiclePlate || null) : null,
        motoBrand: isMoto ? (p.vehicleBrand || null) : null,
        motoModel: isMoto ? (p.vehicleModel || null) : null,
        motoYear: isMoto ? (p.vehicleYear || null) : null,
        motoPlate: isMoto ? (p.vehiclePlate || null) : null,
        parentPolicyId,
        notes: `Importado de Mercantil Andina. Sec: ${p.coverageCode || ""}`,
        createdBy: user.id,
      });
      results.imported++;

    } catch (e: any) {
      results.errors.push(`Póliza ${p.policyNumber}: ${e.message}`);
      results.skipped++;
    }
  }

  return c.json(results, 200);
}));
// ─────────────────────────────────────────────────────────────────────────────

// ── Jobs en memoria — El Norte Gmail ─────────────────────────────────────────
const elNorteJobs = new Map<string, {
  status: "running" | "done" | "error";
  phase: string;
  totalMails: number;
  processed: number;
  imported: number;
  rebillings: number;
  endosos: number;
  anulaciones: number;
  duplicados: number;
  revisar: number;
  skipped: number;
  errors: string[];
  startedAt: number;
  finishedAt?: number;
}>();

// ── Helpers internos El Norte v2 ──────────────────────────────────────────────
async function enResolveInsured(p: any, userId: number): Promise<number> {
  let existing: any = null;
  if (p.insuredDni) existing = await db.select().from(insureds).where(eq(insureds.dni, String(p.insuredDni))).get();
  if (!existing) existing = await db.select().from(insureds).where(eq(insureds.name, p.insuredName)).get();
  if (existing) {
    if (p.insuredEmail && !existing.email) await db.update(insureds).set({ email: p.insuredEmail }).where(eq(insureds.id, existing.id));
    if (p.insuredPhone && !existing.phone) await db.update(insureds).set({ phone: p.insuredPhone }).where(eq(insureds.id, existing.id));
    return existing.id;
  }
  const [ni] = await db.insert(insureds).values({
    name: p.insuredName, dni: p.insuredDni || null,
    phone: p.insuredPhone || null, email: p.insuredEmail || null,
    address: p.insuredAddress || null, createdBy: userId,
  }).returning({ id: insureds.id });
  return ni.id;
}

function normalizePremiumCents(premium: number | null | undefined): number {
  return Math.round((premium ?? 0) * 100);
}

// Genérico — no específico del importador de El Norte (a pesar del nombre
// histórico de los call sites que la usaban primero): mismo criterio de
// duplicado para el importador y para POST /policies/:id/rebillings (alta
// manual) — policyId + billingStart + billingEnd + premium exactos.
async function checkDuplicateRebilling(
  policyId: number, billingStart: string, billingEnd: string, premium: number | null | undefined, dbClient: any = db
): Promise<boolean> {
  const rows = await dbClient.select({ premium: rebillings.premium })
    .from(rebillings)
    .where(and(
      eq(rebillings.policyId, policyId),
      eq(rebillings.billingStart, billingStart),
      eq(rebillings.billingEnd, billingEnd),
    ))
    .all();
  const targetCents = normalizePremiumCents(premium);
  return rows.some((r: any) => normalizePremiumCents(r.premium) === targetCents);
}

function enDeduplicateBatch(policiesArr: any[]): { deduped: any[]; inBatchDuplicates: number } {
  const seen = new Set<string>();
  const deduped: any[] = [];
  let inBatchDuplicates = 0;
  for (const p of policiesArr) {
    const key = [
      String(p.policyNumber || "").trim(),
      String(p.startDate || ""),
      String(p.endDate || ""),
      normalizePremiumCents(p.premium),
      String(p.movType || "").toUpperCase().trim(),
    ].join("|");
    if (seen.has(key)) {
      inBatchDuplicates++;
    } else {
      seen.add(key);
      deduped.push(p);
    }
  }
  return { deduped, inBatchDuplicates };
}

async function enInsertInstallments(policyId: number, insts: any[], rebillingId: number | null = null): Promise<number> {
  for (const inst of insts) {
    await db.insert(policyInstallments).values({
      policyId, number: inst.number, dueDate: inst.dueDate, amount: inst.amount, status: "pendiente", rebillingId,
    });
  }
  return insts.length;
}

function enResolveTypeAndStatus(p: any): { polType: string; status: string } {
  const policyNumber = String(p.policyNumber || "").trim().toLowerCase();
  const vt = (p.vehicleType || "").toLowerCase();
  const brand = (p.vehicleBrand || "").toUpperCase();
  const vehicleSignals = [
    p.vehicleType,
    p.vehicleBrand,
    p.vehicleModel,
    p.coverageLabel,
    p.coverageCode,
  ].filter(Boolean).join(" ").toLowerCase();
  let polType: string;
  if (policyNumber.startsWith("3-")) polType = "motovehiculo";
  else if (policyNumber.startsWith("4-")) polType = "automotor";
  else if (vt.includes("accidentes_pasajeros") || vt.includes("accidente")) polType = "accidentes";
  else if (
    vt === "motovehiculo" ||
    vt === "motovehículo" ||
    vt === "moto" ||
    vehicleSignals.includes("motoveh") ||
    vehicleSignals.includes("moto") ||
    vehicleSignals.includes("honda wave") ||
    vehicleSignals.includes("wave") ||
    vehicleSignals.includes("biz") ||
    // XR y Titan: solo si la marca es Honda (Peugeot 206 XR → automotor)
    (brand === "HONDA" && (vehicleSignals.includes("xr") || vehicleSignals.includes("titan")))
  ) polType = "motovehiculo";
  else polType = "automotor";
  const today = toArgentinaCalendarDay();
  const daysToEnd = Math.ceil((new Date(p.endDate).getTime() - new Date(today).getTime()) / 86400000);
  let status = "activa";
  if (daysToEnd < 0) status = "vencida";
  else if (daysToEnd <= 30) status = "por_vencer";
  return { polType, status };
}

type ImportCounts = {
  imported: number; rebillings: number; endosos: number;
  anulaciones: number; duplicados: number; revisar: number; skipped: number;
  installmentsCreated: number;
  errors: string[];
};

async function enImportOne(p: any, companyId: number, userId: number, counts: ImportCounts) {
  const mov = (p.movType || "").toUpperCase();

  if (mov.includes("NOTA DE CREDITO") || mov.includes("NOTA_DE_CREDITO")) {
    counts.skipped++;
    return;
  }

  if (mov.includes("ANULACION")) {
    const existing = await db.select().from(policies).where(eq(policies.policyNumber, String(p.policyNumber))).get();
    if (existing) {
      await db.update(policies).set({ status: "cancelada", notes: (existing.notes ? existing.notes + " | " : "") + "Anulada por importación El Norte" }).where(eq(policies.id, existing.id));
      counts.anulaciones++;
    } else {
      counts.skipped++;
    }
    return;
  }

  if (mov.includes("ENDOSO")) {
    const existing = await db.select().from(policies).where(eq(policies.policyNumber, String(p.policyNumber))).get();
    if (existing) {
      if (await checkDuplicateRebilling(existing.id, p.startDate, p.endDate, p.premium)) {
        counts.duplicados++;
        return;
      }
      const { status } = enResolveTypeAndStatus(p);
      const installmentValues = (p.installments || []).map((inst: any) => ({
        policyId: existing.id, number: inst.number, dueDate: inst.dueDate,
        amount: inst.amount, status: "pendiente" as const,
      }));
      await db.transaction(async (tx) => {
        const [reb] = await tx.insert(rebillings).values({
          policyId: existing.id, billingStart: p.startDate, billingEnd: p.endDate,
          premium: p.premium || null, sumInsured: p.sumInsured || null,
          notes: `Importado de El Norte v2. Endoso ${p.endoso || ""}`, createdBy: userId,
        }).returning({ id: rebillings.id });
        if (installmentValues.length > 0) {
          await tx.insert(policyInstallments).values(installmentValues.map(v => ({ ...v, rebillingId: reb!.id })));
        }
        await tx.update(policies).set({ endDate: p.endDate, status, premium: p.premium || existing.premium }).where(eq(policies.id, existing.id));
      });
      counts.endosos++;
      counts.installmentsCreated += installmentValues.length;
    } else {
      counts.revisar++;
    }
    return;
  }

  if (mov.includes("PRORROGA")) {
    const existing = await db.select().from(policies).where(eq(policies.policyNumber, String(p.policyNumber))).get();
    if (existing) {
      if (await checkDuplicateRebilling(existing.id, p.startDate, p.endDate, p.premium)) {
        counts.duplicados++;
        return;
      }
      const { status } = enResolveTypeAndStatus(p);
      const installmentValues = (p.installments || []).map((inst: any) => ({
        policyId: existing.id, number: inst.number, dueDate: inst.dueDate,
        amount: inst.amount, status: "pendiente" as const,
      }));
      await db.transaction(async (tx) => {
        const [reb] = await tx.insert(rebillings).values({
          policyId: existing.id, billingStart: p.startDate, billingEnd: p.endDate,
          premium: p.premium || null, sumInsured: p.sumInsured || null,
          notes: `Importado de El Norte v2. Prórroga endoso ${p.endoso || ""}`, createdBy: userId,
        }).returning({ id: rebillings.id });
        if (installmentValues.length > 0) {
          await tx.insert(policyInstallments).values(installmentValues.map(v => ({ ...v, rebillingId: reb!.id })));
        }
        await tx.update(policies).set({ endDate: p.endDate, status, premium: p.premium || existing.premium }).where(eq(policies.id, existing.id));
      });
      counts.rebillings++;
      counts.installmentsCreated += installmentValues.length;
      return;
    }
    if (p._baseStartDate) {
      const insuredId = await enResolveInsured(p, userId);
      const { polType, status } = enResolveTypeAndStatus(p);
      const isMoto = polType === "motovehiculo";
      const installmentsData = (p.installments || []).map((inst: any) => ({
        number: inst.number, dueDate: inst.dueDate, amount: inst.amount, status: "pendiente" as const,
      }));
      await db.transaction(async (tx) => {
        const [bp] = await tx.insert(policies).values({
          policyNumber: String(p.policyNumber), type: polType, status: "vencida", companyId, insuredId,
          premium: p._basePremium || p.premium || null, sumInsured: p._baseSumInsured || p.sumInsured || null,
          coverageType: p._baseCoverage || p.coverageLabel || null,
          startDate: p._baseStartDate, endDate: p._baseEndDate || p.startDate, isRebilling: 0,
          vehicleBrand: !isMoto ? (p.vehicleBrand || null) : null,
          vehicleModel: !isMoto ? (p.vehicleModel || null) : null,
          vehicleYear: !isMoto ? (p.vehicleYear || null) : null,
          vehiclePlate: !isMoto ? (p.vehiclePlate || null) : null,
          motoBrand: isMoto ? (p.vehicleBrand || null) : null,
          motoModel: isMoto ? (p.vehicleModel || null) : null,
          motoYear: isMoto ? (p.vehicleYear || null) : null,
          motoPlate: isMoto ? (p.vehiclePlate || null) : null,
          motoEngine: isMoto ? (p.engineNumber || null) : null,
          notes: p._baseNotes || "Póliza base creada al importar prórroga El Norte",
          createdBy: userId,
        }).returning({ id: policies.id });
        const [reb] = await tx.insert(rebillings).values({
          policyId: bp.id, billingStart: p.startDate, billingEnd: p.endDate,
          premium: p.premium || null, sumInsured: p.sumInsured || null,
          notes: `Importado de El Norte v2. Prórroga endoso ${p.endoso || ""}`, createdBy: userId,
        }).returning({ id: rebillings.id });
        await tx.update(policies).set({ endDate: p.endDate, status, premium: p.premium || null }).where(eq(policies.id, bp.id));
        if (installmentsData.length > 0) {
          await tx.insert(policyInstallments).values(installmentsData.map(inst => ({ ...inst, policyId: bp.id, rebillingId: reb!.id })));
        }
      });
      counts.rebillings++;
      counts.installmentsCreated += installmentsData.length;
      return;
    }
  }

  const existingPol = await db.select().from(policies).where(eq(policies.policyNumber, String(p.policyNumber))).get();
  if (existingPol && !mov.includes("PRORROGA")) {
    counts.duplicados++;
    return;
  }

  const insuredId = await enResolveInsured(p, userId);
  const { polType, status } = enResolveTypeAndStatus(p);
  const isMoto = polType === "motovehiculo";
  const isRebilling = mov.includes("PRORROGA") ? 1 : 0;

  const [newPol] = await db.insert(policies).values({
    policyNumber: String(p.policyNumber), type: polType, status, companyId, insuredId,
    premium: p.premium || null, sumInsured: p.sumInsured || null,
    coverageType: p.coverageLabel || null, startDate: p.startDate, endDate: p.endDate,
    installments: p.installments?.length || null, isRebilling,
    vehicleBrand: !isMoto ? (p.vehicleBrand || null) : null,
    vehicleModel: !isMoto ? (p.vehicleModel || null) : null,
    vehicleYear: !isMoto ? (p.vehicleYear || null) : null,
    vehiclePlate: !isMoto ? (p.vehiclePlate || null) : null,
    motoBrand: isMoto ? (p.vehicleBrand || null) : null,
    motoModel: isMoto ? (p.vehicleModel || null) : null,
    motoYear: isMoto ? (p.vehicleYear || null) : null,
    motoPlate: isMoto ? (p.vehiclePlate || null) : null,
    motoEngine: isMoto ? (p.engineNumber || null) : null,
    notes: `Importado de El Norte v2. Movimiento: ${p.movType || "RENOVACION"}`,
    createdBy: userId,
  }).returning({ id: policies.id });

  if (p.installments?.length > 0) await enInsertInstallments(newPol.id, p.installments);
  isRebilling ? counts.rebillings++ : counts.imported++;
}

async function enGetOrCreateCompany(): Promise<number> {
  const existing = await db.select().from(companies).where(eq(companies.name, "El Norte")).get();
  if (existing) return existing.id;
  const [nc] = await db.insert(companies).values({ name: "El Norte" }).returning({ id: companies.id });
  return nc.id;
}

async function enInsertImportLog(values: typeof importLogs.$inferInsert): Promise<number | null> {
  if (values.gmailMessageId) {
    const existing = await db
      .select({ id: importLogs.id })
      .from(importLogs)
      .where(eq(importLogs.gmailMessageId, values.gmailMessageId))
      .get();
    if (existing) return existing.id;
  }

  try {
    const [log] = await db.insert(importLogs).values(values).returning({ id: importLogs.id });
    return log?.id ?? null;
  } catch (e: any) {
    const message = String(e?.message || "");
    const isDuplicateGmailMessageId =
      !!values.gmailMessageId &&
      (message.includes("UNIQUE constraint failed: import_logs.gmail_message_id") ||
        message.includes("import_logs_gmail_message_id_unique"));
    if (!isDuplicateGmailMessageId) throw e;

    const existing = await db
      .select({ id: importLogs.id })
      .from(importLogs)
      .where(eq(importLogs.gmailMessageId, values.gmailMessageId))
      .get();
    if (existing) return existing.id;
    throw e;
  }
}

function isSqliteBusy(e: any): boolean {
  const code = String(e?.code ?? "");
  const msg  = String(e?.message ?? "");
  return code.includes("SQLITE_BUSY") || msg.includes("SQLITE_BUSY");
}

export async function withImportLogRetry(
  doInsert: () => Promise<number | null>,
  retryDelays: number[] = [100, 250, 500],
): Promise<{ logId: number | null; logWarning?: string }> {
  let lastError: any = null;

  for (let attempt = 0; attempt <= retryDelays.length; attempt++) {
    if (attempt > 0) await new Promise(r => setTimeout(r, retryDelays[attempt - 1]));
    try {
      const logId = await doInsert();
      return { logId };
    } catch (e: any) {
      lastError = e;
      if (!isSqliteBusy(e)) break; // errores no-BUSY no se reintentan
    }
  }

  // Log interno sin exponer SQL, credenciales ni stack trace
  const safeCode = String(lastError?.code ?? String(lastError?.message ?? "").split("\n")[0]).substring(0, 120);
  console.error("[importLog] No se pudo registrar el log de importación:", safeCode);

  return {
    logId: null,
    logWarning: "La importación se completó, pero no pudo registrarse el archivo como procesado.",
  };
}

// ── POST /import/el-norte/preview ─────────────────────────────────────────────
app.post("/import/el-norte/preview", requireAuth(async (c: any) => {
  const body = await c.req.json();
  const content: string = body.content || "";
  if (!content) return c.json({ error: "Sin contenido" }, 400);
  const result = parseElNorteTxtV2(content);
  return c.json(result, 200);
}));

// ── POST /import/el-norte/confirm ─────────────────────────────────────────────
app.post("/import/el-norte/confirm", requireAuth(async (c: any) => {
  const user = c.get("user");
  const body = await c.req.json();
  const rawPolicies: any[] = body.policies || [];
  if (!rawPolicies.length) return c.json({ error: "Sin pólizas" }, 400);

  // Pre-check: si este gmailMessageId ya fue procesado, omitir completamente
  if (body.gmailMessageId) {
    const alreadyLogged = await db.select({ id: importLogs.id })
      .from(importLogs)
      .where(eq(importLogs.gmailMessageId, body.gmailMessageId))
      .get();
    if (alreadyLogged) {
      return c.json({
        imported: 0, rebillings: 0, endosos: 0, anulaciones: 0,
        duplicados: 0, revisar: 0, skipped: 0, installmentsCreated: 0,
        errors: [], gmailAlreadyProcessed: true, logId: alreadyLogged.id,
      }, 200);
    }
  }

  // Deduplicar movimientos repetidos dentro del mismo array antes de tocar la DB
  const { deduped: parsedPolicies, inBatchDuplicates } = enDeduplicateBatch(rawPolicies);

  const companyId = await enGetOrCreateCompany();
  const counts: ImportCounts = {
    imported: 0, rebillings: 0, endosos: 0, anulaciones: 0,
    duplicados: inBatchDuplicates, revisar: 0, skipped: 0, installmentsCreated: 0, errors: [],
  };

  for (const p of parsedPolicies) {
    try {
      await enImportOne(p, companyId, user.id, counts);
    } catch (e: any) {
      counts.errors.push(`Póliza ${p.policyNumber}: ${e.message}`);
      counts.skipped++;
    }
  }

  const logStatus = counts.errors.length === 0 ? "ok" : counts.imported + counts.rebillings > 0 ? "partial" : "error";
  const { logId, logWarning } = await withImportLogRetry(() => enInsertImportLog({
    source: "manual",
    filename: body.filename || null,
    gmailMessageId: body.gmailMessageId || null,
    fechaArchivo: body.fechaArchivo || null,
    status: logStatus,
    registrosImportados: counts.imported,
    rebillings: counts.rebillings,
    endosos: counts.endosos,
    anulaciones: counts.anulaciones,
    duplicados: counts.duplicados,
    revisar: counts.revisar,
    skipped: counts.skipped,
    errors: JSON.stringify(counts.errors),
    createdBy: user.id,
  }));

  return c.json({ ...counts, logId, ...(logWarning ? { logWarning } : {}) }, 200);
}));

// ── POST /gmail/el-norte/latest ───────────────────────────────────────────────
app.post("/gmail/el-norte/latest", requireAuth(async (c: any) => {
  if (!gmailConfigured) return c.json({ error: "Gmail no configurado" }, 503);
  try {
    const msgs = await gmailSearch(
      'from:gestorweb@elnorte.com.ar subject:"Archivo de Emision"', 1
    );
    if (!msgs.length) return c.json({ error: "No se encontraron mails de El Norte" }, 404);
    const msg = msgs[0];
    const att = findTxtAttachment(msg);
    if (!att) return c.json({ error: "El mail no tiene adjunto TXT" }, 404);
    const content = await gmailDownloadAttachment(msg.id, att.attachmentId);
    const parsed = parseElNorteTxtV2(content);
    const subject = msg.payload?.headers?.find((h: any) => h.name === "Subject")?.value || "";
    const date = msg.payload?.headers?.find((h: any) => h.name === "Date")?.value || "";
    return c.json({ messageId: msg.id, subject, date, filename: att.filename, ...parsed }, 200);
  } catch (e: any) {
    return c.json({ error: e.message }, 500);
  }
}));

// ── GET /gmail/el-norte/job/:jobId ────────────────────────────────────────────
app.get("/gmail/el-norte/job/:jobId", requireAuth(async (c: any) => {
  const job = elNorteJobs.get(c.req.param("jobId"));
  if (!job) return c.json({ error: "Job no encontrado" }, 404);
  return c.json(job, 200);
}));

// ── GET /import/el-norte/logs ─────────────────────────────────────────────────
app.get("/import/el-norte/logs", requireAuth(async (c: any) => {
  const logs = await db.select().from(importLogs).orderBy(desc(importLogs.importedAt)).all();
  return c.json(logs, 200);
}));

// ── POST /gmail/el-norte/batch-preview ───────────────────────────────────────
app.post("/gmail/el-norte/batch-preview", requireAuth(async (c: any) => {
  if (!gmailConfigured) return c.json({ error: "Gmail no configurado" }, 503);
  try {
    const body = await c.req.json();
    const desde: string = body.desde || "";
    const hasta: string = body.hasta || "";
    if (!desde) return c.json({ error: "Se requiere campo 'desde'" }, 400);
    const q = `from:gestorweb@elnorte.com.ar subject:"Archivo de Emision" after:${desde.replace(/-/g, "/")}${hasta ? ` before:${hasta.replace(/-/g, "/")}` : ""}`;
    const msgs = await gmailSearch(q, 200);
    msgs.sort((a: any, b: any) => parseInt(a.internalDate || "0") - parseInt(b.internalDate || "0"));

    const previews: any[] = [];
    for (const msg of msgs) {
      const att = findTxtAttachment(msg);
      if (!att) continue;
      try {
        const content = await gmailDownloadAttachment(msg.id, att.attachmentId);
        const parsed = parseElNorteTxtV2(content);
        const subject = msg.payload?.headers?.find((h: any) => h.name === "Subject")?.value || "";
        const date = msg.payload?.headers?.find((h: any) => h.name === "Date")?.value || "";
        previews.push({ messageId: msg.id, subject, date, filename: att.filename, ...parsed });
      } catch (e: any) {
        previews.push({ messageId: msg.id, error: e.message });
      }
    }
    return c.json({ total: previews.length, previews }, 200);
  } catch (e: any) {
    return c.json({ error: e.message }, 500);
  }
}));

// ── POST /gmail/el-norte/batch-import ────────────────────────────────────────
app.post("/gmail/el-norte/batch-import", requireAuth(async (c: any) => {
  if (!gmailConfigured) return c.json({ error: "Gmail no configurado" }, 503);
  const user = c.get("user");
  const body = await c.req.json();
  const desde: string = body.desde || "";
  if (!desde) return c.json({ error: "Se requiere campo 'desde'" }, 400);
  const hasta: string = body.hasta || "";

  const jobId = `en_batch_${Date.now()}`;
  const job = {
    status: "running" as const, phase: "Iniciando...",
    totalMails: 0, processed: 0, imported: 0, rebillings: 0,
    endosos: 0, anulaciones: 0, duplicados: 0, revisar: 0, skipped: 0,
    gmailSkipped: 0, installmentsCreated: 0,
    errors: [] as string[], startedAt: Date.now(),
  };
  elNorteJobs.set(jobId, job);

  (async () => {
    try {
      const q = `from:gestorweb@elnorte.com.ar subject:"Archivo de Emision" after:${desde.replace(/-/g, "/")}${hasta ? ` before:${hasta.replace(/-/g, "/")}` : ""}`;
      job.phase = "Buscando mails en Gmail...";
      const msgs = await gmailSearch(q, 200);
      msgs.sort((a: any, b: any) => parseInt(a.internalDate || "0") - parseInt(b.internalDate || "0"));
      job.totalMails = msgs.length;
      if (!msgs.length) { (job as any).status = "error"; job.phase = "Sin mails en el período"; (job as any).finishedAt = Date.now(); return; }

      const companyId = await enGetOrCreateCompany();

      for (let i = 0; i < msgs.length; i++) {
        const msg = msgs[i];
        const subject = msg.payload?.headers?.find((h: any) => h.name === "Subject")?.value || "sin-asunto";
        job.phase = `Procesando ${i + 1}/${msgs.length}: ${subject.slice(0, 40)}`;
        const att = findTxtAttachment(msg);
        if (!att) { job.errors.push(`Mail "${subject}": sin adjunto TXT`); job.skipped++; continue; }

        // Pre-check gmailMessageId ANTES de descargar el adjunto
        const alreadyProcessed = await db.select({ id: importLogs.id })
          .from(importLogs)
          .where(eq(importLogs.gmailMessageId, msg.id))
          .get();
        if (alreadyProcessed) { job.gmailSkipped++; job.processed++; continue; }

        try {
          const content = await gmailDownloadAttachment(msg.id, att.attachmentId);
          const { policies: parsedRaw, errors: parseErrs } = parseElNorteTxtV2(content);
          if (parseErrs.length) parseErrs.forEach(e => job.errors.push(`[parse] ${e}`));
          const { deduped: parsed, inBatchDuplicates } = enDeduplicateBatch(parsedRaw);
          const counts: ImportCounts = { imported: 0, rebillings: 0, endosos: 0, anulaciones: 0, duplicados: inBatchDuplicates, revisar: 0, skipped: 0, installmentsCreated: 0, errors: [] };
          for (const p of parsed) {
            try { await enImportOne(p, companyId, user.id, counts); } catch (e: any) { counts.errors.push(`Póliza ${p.policyNumber}: ${e.message}`); counts.skipped++; }
          }
          job.imported += counts.imported;
          job.rebillings += counts.rebillings;
          job.endosos += counts.endosos;
          job.anulaciones += counts.anulaciones;
          job.duplicados += counts.duplicados;
          job.revisar += counts.revisar;
          job.skipped += counts.skipped;
          job.installmentsCreated += counts.installmentsCreated;
          if (counts.errors.length) counts.errors.forEach(e => job.errors.push(e));
          await enInsertImportLog({
            source: "gmail", filename: att.filename, gmailMessageId: msg.id,
            status: counts.errors.length === 0 ? "ok" : "partial",
            registrosImportados: counts.imported, rebillings: counts.rebillings,
            endosos: counts.endosos, anulaciones: counts.anulaciones,
            duplicados: counts.duplicados, revisar: counts.revisar, skipped: counts.skipped,
            errors: JSON.stringify(counts.errors), createdBy: user.id,
          });
          job.processed++;
        } catch (e: any) { job.errors.push(`Mail "${subject}": ${e.message}`); job.skipped++; }
      }
      (job as any).status = "done"; job.phase = "Completado"; (job as any).finishedAt = Date.now();
    } catch (e: any) {
      (job as any).status = "error"; job.phase = `Error: ${e.message}`; (job as any).finishedAt = Date.now();
    }
  })();

  return c.json({ jobId }, 200);
}));

// ── POST /gmail/el-norte/daily ────────────────────────────────────────────────
app.post("/gmail/el-norte/daily", requireAuth(async (c: any) => {
  if (!gmailConfigured) return c.json({ error: "Gmail no configurado" }, 503);
  const user = c.get("user");
  const hasta = toArgentinaCalendarDay();
  const desde = addCalendarDays(hasta, -1);

  const jobId = `en_daily_${Date.now()}`;
  const job = {
    status: "running" as const, phase: "Iniciando...",
    totalMails: 0, processed: 0, imported: 0, rebillings: 0,
    endosos: 0, anulaciones: 0, duplicados: 0, revisar: 0, skipped: 0,
    gmailSkipped: 0, installmentsCreated: 0,
    errors: [] as string[], startedAt: Date.now(),
  };
  elNorteJobs.set(jobId, job);

  (async () => {
    try {
      const q = `from:gestorweb@elnorte.com.ar subject:"Archivo de Emision" after:${desde.replace(/-/g, "/")} before:${hasta.replace(/-/g, "/")}`;
      job.phase = "Buscando mails del día anterior...";
      const msgs = await gmailSearch(q, 20);
      job.totalMails = msgs.length;
      if (!msgs.length) { (job as any).status = "done"; job.phase = "Sin mails nuevos"; (job as any).finishedAt = Date.now(); return; }

      const companyId = await enGetOrCreateCompany();

      for (const msg of msgs) {
        const subject = msg.payload?.headers?.find((h: any) => h.name === "Subject")?.value || "sin-asunto";
        const att = findTxtAttachment(msg);
        if (!att) { job.skipped++; continue; }

        // Pre-check gmailMessageId ANTES de descargar el adjunto
        const alreadyProcessed = await db.select({ id: importLogs.id })
          .from(importLogs)
          .where(eq(importLogs.gmailMessageId, msg.id))
          .get();
        if (alreadyProcessed) { job.gmailSkipped++; job.processed++; continue; }

        try {
          const content = await gmailDownloadAttachment(msg.id, att.attachmentId);
          const { policies: parsedRaw, errors: parseErrs } = parseElNorteTxtV2(content);
          if (parseErrs.length) parseErrs.forEach(e => job.errors.push(`[parse] ${e}`));
          const { deduped: parsed, inBatchDuplicates } = enDeduplicateBatch(parsedRaw);
          const counts: ImportCounts = { imported: 0, rebillings: 0, endosos: 0, anulaciones: 0, duplicados: inBatchDuplicates, revisar: 0, skipped: 0, installmentsCreated: 0, errors: [] };
          for (const p of parsed) {
            try { await enImportOne(p, companyId, user.id, counts); } catch (e: any) { counts.errors.push(`Póliza ${p.policyNumber}: ${e.message}`); counts.skipped++; }
          }
          job.imported += counts.imported;
          job.rebillings += counts.rebillings;
          job.endosos += counts.endosos;
          job.anulaciones += counts.anulaciones;
          job.duplicados += counts.duplicados;
          job.revisar += counts.revisar;
          job.skipped += counts.skipped;
          job.installmentsCreated += counts.installmentsCreated;
          if (counts.errors.length) counts.errors.forEach(e => job.errors.push(e));
          await enInsertImportLog({
            source: "gmail", filename: att.filename, gmailMessageId: msg.id,
            fechaArchivo: desde, status: counts.errors.length === 0 ? "ok" : "partial",
            registrosImportados: counts.imported, rebillings: counts.rebillings,
            endosos: counts.endosos, anulaciones: counts.anulaciones,
            duplicados: counts.duplicados, revisar: counts.revisar, skipped: counts.skipped,
            errors: JSON.stringify(counts.errors), createdBy: user.id,
          });
          job.processed++;
        } catch (e: any) { job.errors.push(`Mail "${subject}": ${e.message}`); job.skipped++; }
      }
      (job as any).status = "done"; job.phase = "Completado"; (job as any).finishedAt = Date.now();
    } catch (e: any) {
      (job as any).status = "error"; job.phase = `Error: ${e.message}`; (job as any).finishedAt = Date.now();
    }
  })();

  return c.json({ jobId, desde, hasta }, 200);
}));

// ── Cron diario El Norte — DESACTIVADO
// El procesamiento diario queda disponible solo como disparo manual:
// POST /gmail/el-norte/daily

// ── /admin/audit/coop-orphans ─────────────────────────────────────────────────
app.get("/admin/audit/coop-orphans", requireAuth(async (c: any) => {
  const coop = await db.select().from(companies).where(eq(companies.name, "Cooperación")).get();
  if (!coop) return c.json({ error: "Compañía Cooperación no encontrada" }, 404);

  const orphans = await db.select().from(policies)
    .where(and(
      eq(policies.companyId, coop.id),
      eq(policies.type, "accidentes_pasajeros"),
      isNull(policies.parentPolicyId),
      ne(policies.status, "cancelada"),
    ))
    .all();

  const report = await Promise.all(orphans.map(async (orphan) => {
    const insured = await db.select().from(insureds).where(eq(insureds.id, orphan.insuredId)).get();

    let candidates: { id: number; policyNumber: string; startDate: string; endDate: string }[] = [];
    if (insured) {
      candidates = await db.select({
        id: policies.id,
        policyNumber: policies.policyNumber,
        startDate: policies.startDate,
        endDate: policies.endDate,
      }).from(policies)
        .where(and(
          eq(policies.insuredId, insured.id),
          eq(policies.companyId, coop.id),
          inArray(policies.type, ["automotor", "motovehiculo"]),
          lte(policies.startDate, orphan.endDate),
          gte(policies.endDate, orphan.startDate),
        ))
        .all();
    }

    const action =
      candidates.length === 1 ? "link" :
      candidates.length  > 1  ? "ambiguous" :
                                 "no_parent";

    return {
      policyId:     orphan.id,
      policyNumber: orphan.policyNumber,
      insuredName:  insured?.name ?? "(sin asegurado)",
      insuredDni:   insured?.dni  ?? null,
      startDate:    orphan.startDate,
      endDate:      orphan.endDate,
      status:       orphan.status,
      candidates,
      action,
    };
  }));

  return c.json({
    total:     report.length,
    link:      report.filter(r => r.action === "link").length,
    ambiguous: report.filter(r => r.action === "ambiguous").length,
    no_parent: report.filter(r => r.action === "no_parent").length,
    policies:  report,
  }, 200);
}));

// ── /admin/preview/coop-orphans ──────────────────────────────────────────────
app.get("/admin/preview/coop-orphans", requireAuth(async (c: any) => {
  const coop = await db.select().from(companies)
    .where(eq(companies.name, "Cooperación")).get();
  if (!coop) return c.json({ error: "Compañía Cooperación no encontrada" }, 404);

  const orphans = await db.select().from(policies)
    .where(and(
      eq(policies.companyId, coop.id),
      eq(policies.type, "accidentes_pasajeros"),
      isNull(policies.parentPolicyId),
      ne(policies.status, "cancelada"),
    ))
    .all();

  const detail = await Promise.all(orphans.map(async (orphan) => {
    const candidates = await db.select({
      id:           policies.id,
      policyNumber: policies.policyNumber,
    }).from(policies)
      .where(and(
        eq(policies.insuredId, orphan.insuredId),
        eq(policies.companyId, coop.id),
        inArray(policies.type, ["automotor", "motovehiculo"]),
        lte(policies.startDate, orphan.endDate),
        gte(policies.endDate, orphan.startDate),
      ))
      .all();

    return {
      id:                 orphan.id,
      policyNumber:       orphan.policyNumber,
      insuredId:          orphan.insuredId,
      startDate:          orphan.startDate,
      endDate:            orphan.endDate,
      cantidadCandidatos: candidates.length,
      candidatos:         candidates,
    };
  }));

  return c.json({
    total:          detail.length,
    conUnCandidato: detail.filter(d => d.cantidadCandidatos === 1).length,
    sinCandidatos:  detail.filter(d => d.cantidadCandidatos === 0).length,
    ambiguos:       detail.filter(d => d.cantidadCandidatos  > 1).length,
    policies:       detail,
  }, 200);
}));

// ── /admin/fix/coop-orphans ───────────────────────────────────────────────────
// Vincula huérfanas con candidato único. Omite las de 0 y >1 candidatos.
// La guardia AND parentPolicyId IS NULL impide pisar datos ya corregidos.
app.post("/admin/fix/coop-orphans", requireAuth(async (c: any) => {
  const coop = await db.select().from(companies)
    .where(eq(companies.name, "Cooperación")).get();
  if (!coop) return c.json({ error: "Compañía Cooperación no encontrada" }, 404);

  const orphans = await db.select().from(policies)
    .where(and(
      eq(policies.companyId, coop.id),
      eq(policies.type, "accidentes_pasajeros"),
      isNull(policies.parentPolicyId),
      ne(policies.status, "cancelada"),
    ))
    .all();

  let fixed = 0, skipped = 0;
  const errors: string[] = [];

  for (const orphan of orphans) {
    // Paso 1: exact match por fechas
    const exact = await db.select({
      id:           policies.id,
      policyNumber: policies.policyNumber,
    }).from(policies)
      .where(and(
        eq(policies.insuredId, orphan.insuredId),
        eq(policies.companyId, coop.id),
        inArray(policies.type, ["automotor", "motovehiculo"]),
        eq(policies.startDate, orphan.startDate),
        eq(policies.endDate, orphan.endDate),
      ))
      .all();

    let chosen: { id: number; policyNumber: string } | null = null;

    if (exact.length === 1) {
      chosen = exact[0];
    } else if (exact.length === 0) {
      // Paso 2: fallback overlap
      const overlap = await db.select({
        id:           policies.id,
        policyNumber: policies.policyNumber,
      }).from(policies)
        .where(and(
          eq(policies.insuredId, orphan.insuredId),
          eq(policies.companyId, coop.id),
          inArray(policies.type, ["automotor", "motovehiculo"]),
          lte(policies.startDate, orphan.endDate),
          gte(policies.endDate, orphan.startDate),
        ))
        .all();

      if (overlap.length === 1) chosen = overlap[0];
    }

    if (!chosen) {
      errors.push(`Póliza ${orphan.policyNumber}: exact=${exact.length} — omitida`);
      skipped++;
      continue;
    }

    await db.update(policies)
      .set({ parentPolicyId: chosen.id })
      .where(and(
        eq(policies.id, orphan.id),
        isNull(policies.parentPolicyId),
      ));
    fixed++;
  }

  return c.json({ fixed, skipped, errors }, 200);
}));

// ─────────────────────────────────────────────────────────────────────────────

// ── POST /import/ssn-gde ──────────────────────────────────────────────────────
// SSN-GDE CSV (formato Rivadavia vía plataforma SSN).
// El parsing viene hecho desde el frontend (parseSsnGdeCsv en importar.tsx).
app.post("/import/ssn-gde", requireAuth(async (c: any) => {
  const user = c.get("user");
  const body = await c.req.json();
  const parsedPolicies: any[] = body.policies || [];
  if (!parsedPolicies.length) return c.json({ error: "Sin pólizas" }, 400);

  const counts = {
    imported: 0, rebillings: 0, anulaciones: 0, rehabilitadas: 0,
    duplicados: 0, revisar: 0, skipped: 0, errors: [] as string[],
  };

  // Reusar la compañía Rivadavia existente (misma que el importador TXT)
  let companyId: number;
  const existingCo = await db.select().from(companies).where(eq(companies.name, "Rivadavia")).get();
  if (existingCo) {
    companyId = existingCo.id;
  } else {
    const [nc] = await db.insert(companies).values({ name: "Rivadavia" }).returning({ id: companies.id });
    companyId = nc!.id;
  }

  async function ssnResolveInsured(p: any): Promise<number> {
    let existing = null;
    if (p.insuredDni) existing = await db.select().from(insureds).where(eq(insureds.dni, String(p.insuredDni))).get();
    if (!existing) existing = await db.select().from(insureds).where(eq(insureds.name, p.insuredName)).get();
    if (existing) return existing.id;
    const [ni] = await db.insert(insureds).values({
      name: p.insuredName, dni: p.insuredDni ? String(p.insuredDni) : null,
      email: null, phone: null, address: p.insuredAddress || null, createdBy: user.id,
    }).returning({ id: insureds.id });
    return ni!.id;
  }

  function ssnResolveTypeAndStatus(p: any): { polType: string; status: string } {
    const vt = (p.vehicleType || "").toLowerCase();
    let polType: string;
    if      (vt === "motovehiculo")      polType = "motovehiculo";
    else if (vt === "hogar")             polType = "hogar";
    else if (vt === "riesgos_varios")    polType = "riesgos_varios";
    else if (vt === "integral_comercio") polType = "integral_comercio";
    else                                 polType = "automotor";
    const today = toArgentinaCalendarDay();
    const daysToEnd = Math.ceil((new Date(p.endDate as string).getTime() - new Date(today).getTime()) / 86400000);
    let status = "activa";
    if (daysToEnd < 0) status = "vencida";
    else if (daysToEnd <= 30) status = "por_vencer";
    return { polType, status };
  }

  async function ssnInsertPolicy(p: any, noteStr: string): Promise<void> {
    const insuredId = await ssnResolveInsured(p);
    const { polType, status } = ssnResolveTypeAndStatus(p);
    const isMoto = polType === "motovehiculo";
    await db.insert(policies).values({
      policyNumber: String(p.policyNumber), type: polType, status, companyId, insuredId,
      premium: null, sumInsured: p.sumInsured || null,
      coverageType: p.coverageLabel || null,
      startDate: p.startDate, endDate: p.endDate,
      isRebilling: 0,
      vehicleBrand: !isMoto ? (p.vehicleBrand || null) : null,
      vehicleModel: !isMoto ? (p.vehicleModel || null) : null,
      vehicleYear:  !isMoto ? (p.vehicleYear  || null) : null,
      vehiclePlate: !isMoto ? (p.vehiclePlate || null) : null,
      motoBrand: isMoto ? (p.vehicleBrand || null) : null,
      motoModel: isMoto ? (p.vehicleModel || null) : null,
      motoYear:  isMoto ? (p.vehicleYear  || null) : null,
      motoPlate: isMoto ? (p.vehiclePlate || null) : null,
      notes: noteStr,
      createdBy: user.id,
    });
  }

  // Pasada 1: crear/encontrar pólizas base (ALTA, RENOVACION, REFACTURACION)
  const creatables = parsedPolicies.filter(
    p => ["ALTA", "RENOVACION", "REFACTURACION"].includes((p.movType || "").toUpperCase())
  );
  for (const p of creatables) {
    try {
      const mov = (p.movType || "").toUpperCase();
      const polNum = String(p.policyNumber);
      const mes = p._ssnMes || body.fechaArchivo || "";
      const orden = p._ssnOrden ?? 0;

      // ── ALTA / RENOVACION ──────────────────────────────────────────────────
      if (mov === "ALTA" || mov === "RENOVACION") {
        const exists = await db.select({ id: policies.id })
          .from(policies).where(eq(policies.policyNumber, polNum)).get();
        if (exists) { counts.duplicados++; continue; }
        await ssnInsertPolicy(p, `Importado SSN-GDE ${mes}. Mov: ${mov}`);
        counts.imported++;
        continue;
      }

      // ── REFACTURACION ──────────────────────────────────────────────────────
      if (mov === "REFACTURACION") {
        const existing = await db.select().from(policies).where(eq(policies.policyNumber, polNum)).get();
        if (!existing) {
          // Base no encontrada: crear como póliza nueva con nota
          await ssnInsertPolicy(p, `Importado SSN-GDE ${mes}. REFACTURACION Orden ${orden} (base no encontrada)`);
          counts.imported++;
          continue;
        }
        // Período idéntico al de la póliza base → es la vigencia original, no un rebilling
        if (existing.startDate === p.startDate && existing.endDate === p.endDate) {
          counts.duplicados++;
          continue;
        }
        // Dedup: no insertar rebilling si ya existe el mismo período
        const dupRebilling = await db.select({ id: rebillings.id })
          .from(rebillings)
          .where(and(
            eq(rebillings.policyId, existing.id),
            eq(rebillings.billingStart, p.startDate),
            eq(rebillings.billingEnd, p.endDate),
          )).get();
        if (dupRebilling) { counts.duplicados++; continue; }
        await db.insert(rebillings).values({
          policyId: existing.id,
          billingStart: p.startDate, billingEnd: p.endDate,
          premium: null, sumInsured: p.sumInsured || null,
          notes: `SSN-GDE ${mes}. Orden ${orden}`,
          createdBy: user.id,
        });
        const { status } = ssnResolveTypeAndStatus(p);
        await db.update(policies)
          .set({ endDate: p.endDate, status })
          .where(eq(policies.id, existing.id));
        counts.rebillings++;
      }

    } catch (e: any) {
      counts.errors.push(`Póliza ${p.policyNumber}: ${e.message}`);
      counts.skipped++;
    }
  }

  // Pasada 2: actuar sobre pólizas ya creadas/encontradas (ANULACION, REHABILITACION)
  const actables = parsedPolicies.filter(
    p => ["ANULACION", "REHABILITACION"].includes((p.movType || "").toUpperCase())
  );
  for (const p of actables) {
    try {
      const mov = (p.movType || "").toUpperCase();
      const polNum = String(p.policyNumber);
      const mes = p._ssnMes || body.fechaArchivo || "";
      const suplemento = p._ssnSuplemento ?? 0;

      // ── ANULACION ──────────────────────────────────────────────────────────
      if (mov === "ANULACION") {
        const existing = await db.select().from(policies).where(eq(policies.policyNumber, polNum)).get();
        if (!existing) { counts.skipped++; continue; }
        await db.update(policies).set({
          status: "cancelada",
          notes: (existing.notes ? existing.notes + " | " : "") +
            `Anulada SSN-GDE ${mes}. Supl: ${suplemento}`,
        }).where(eq(policies.id, existing.id));
        counts.anulaciones++;
        continue;
      }

      // ── REHABILITACION ─────────────────────────────────────────────────────
      if (mov === "REHABILITACION") {
        const existing = await db.select().from(policies).where(eq(policies.policyNumber, polNum)).get();
        if (!existing) {
          counts.revisar++;
          counts.errors.push(`REHABILITACION: póliza ${polNum} no encontrada`);
          continue;
        }
        const { status } = ssnResolveTypeAndStatus(p);
        await db.update(policies).set({
          status, endDate: p.endDate,
          notes: (existing.notes ? existing.notes + " | " : "") +
            `Rehabilitada SSN-GDE ${mes}. Supl: ${suplemento}`,
        }).where(eq(policies.id, existing.id));
        counts.rehabilitadas++;
        continue;
      }

      // Movimiento no reconocido en pasada 2
      counts.errors.push(`Póliza ${polNum}: movType desconocido "${p.movType}"`);
      counts.skipped++;

    } catch (e: any) {
      counts.errors.push(`Póliza ${p.policyNumber}: ${e.message}`);
      counts.skipped++;
    }
  }

  const logStatus = counts.errors.length === 0 ? "ok"
    : counts.imported + counts.rebillings > 0 ? "partial" : "error";

  let logId: number | null = null;
  let logWarning: string | undefined;
  try {
    logId = await enInsertImportLog({
      source: "manual",
      filename: body.filename || null,
      gmailMessageId: null,
      fechaArchivo: body.fechaArchivo || null,
      status: logStatus,
      registrosImportados: counts.imported,
      rebillings: counts.rebillings,
      endosos: 0,
      anulaciones: counts.anulaciones,
      duplicados: counts.duplicados,
      revisar: counts.revisar + counts.rehabilitadas,
      skipped: counts.skipped,
      errors: JSON.stringify(counts.errors),
      createdBy: user.id,
    });
  } catch {
    logWarning = "Import registrado pero log no pudo guardarse";
  }

  return c.json({ ...counts, logId, ...(logWarning ? { logWarning } : {}) }, 200);
}));

// ─── REPORTES ─────────────────────────────────────────────────────────────────

const REPORT_MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const REPORT_VALID_TYPES = new Set([
  "automotor","motovehiculo","hogar","accidentes_pasajeros","riesgos_varios",
  "integral_comercio","accidentes","art","ecomovilidad","comercial",
  "responsabilidad_civil","cascos","incendio",
]);
const REPORT_VALID_MOVEMENT_TYPES = new Set([
  "rebilling","renovation_confirmed","renovation_imported","new_policy","pending_installment",
]);
const REPORT_VALID_REBILLING_TYPES = new Set([
  "prorroga","endoso","extension_vigencia","renovacion","rehabilitacion","otro",
]);

function reportRebillingType(notes: string | null): string {
  const n = (notes ?? "").toLowerCase();
  if (n.includes("endoso")) return "endoso";
  if (n.includes("extensión de vigencia") || n.includes("extension de vigencia")) return "extension_vigencia";
  if (n.includes("prórroga") || n.includes("prorroga")) return "prorroga";
  if (n.includes("importado de rivadavia")) return "prorroga";
  if (n.includes("ssn-gde")) return "prorroga";
  return "otro";
}

function reportSourceImporter(notes: string | null): string {
  const n = (notes ?? "").toLowerCase();
  if (n.includes("el norte v2")) return "el_norte_v2";
  if (n.includes("ssn-gde")) return "rivadavia_ssn_gde";
  if (n.includes("rivadavia")) return "rivadavia";
  if (n.includes("el norte")) return "el_norte_v1";
  if (n.includes("mercantil andina")) return "mercantil_andina";
  return "manual";
}

function reportClassificationReason(notes: string | null, importer: string): string {
  const n = (notes ?? "").toLowerCase();
  if (n.includes("refacturacion") && (n.includes("sin base") || n.includes("base no encontrada"))) {
    return "refacturacion_sin_base";
  }
  if (importer === "mercantil_andina") return "sin_antecedente_de_poliza";
  return "alta_directa";
}

function reportIsRenovationImported(notes: string | null): boolean {
  const n = (notes ?? "").toLowerCase();
  return n.includes("movimiento: renovacion") || n.includes("mov: renovacion");
}

// Bien asegurado: mismo detalle descriptivo que polizas.tsx/poliza-detail.tsx usan por tipo.
// No sustituye por el ramo — si el tipo no tiene campos propios, devuelve null (el frontend muestra "—").
interface ReportAssetFields {
  type: string;
  isFleet: number | boolean | null;
  vehicleBrand: string | null;
  vehicleModel: string | null;
  vehicleYear: number | null;
  vehiclePlate: string | null;
  motoBrand: string | null;
  motoModel: string | null;
  motoYear: number | null;
  motoPlate: string | null;
  propertyAddress: string | null;
  businessName: string | null;
  businessActivity: string | null;
}

function reportInsuredAsset(row: ReportAssetFields, policyId: number, fleetCounts: Map<number, number>): string | null {
  if (row.type === "automotor") {
    if (row.isFleet) {
      const count = fleetCounts.get(policyId) ?? 0;
      return count > 0 ? `Flota: ${count} vehículo${count !== 1 ? "s" : ""}` : "Flota";
    }
    const desc = [row.vehicleBrand, row.vehicleModel, row.vehicleYear ? String(row.vehicleYear) : null]
      .filter(Boolean).join(" ");
    const plate = row.vehiclePlate ? `${desc ? " · " : ""}${row.vehiclePlate}` : "";
    return (desc + plate) || null;
  }
  if (row.type === "motovehiculo") {
    const desc = [row.motoBrand, row.motoModel, row.motoYear ? String(row.motoYear) : null]
      .filter(Boolean).join(" ");
    const plate = row.motoPlate ? `${desc ? " · " : ""}${row.motoPlate}` : "";
    return (desc + plate) || null;
  }
  if (row.type === "hogar") {
    return row.propertyAddress || null;
  }
  if (row.type === "comercial") {
    if (row.businessName && row.businessActivity) return `${row.businessName} (${row.businessActivity})`;
    return row.businessName || row.businessActivity || null;
  }
  return null;
}

app.get("/reports/renewals-rebillings", requireAuth(async (c: any) => {
  const {
    month,
    companyId: companyIdStr,
    type,
    movementType,
    rebillingType,
    q,
    sortBy,
    sortOrder,
  } = c.req.query();

  if (!month || !REPORT_MONTH_RE.test(month)) {
    return c.json({ error: "Parámetro month requerido (formato YYYY-MM)" }, 400);
  }

  const companyId =
    companyIdStr && /^\d+$/.test(companyIdStr) && Number(companyIdStr) > 0
      ? Number(companyIdStr)
      : null;
  const validType = REPORT_VALID_TYPES.has(type) ? type : null;
  const validMovementType = REPORT_VALID_MOVEMENT_TYPES.has(movementType) ? movementType : null;
  const validRebillingType = REPORT_VALID_REBILLING_TYPES.has(rebillingType) ? rebillingType : null;
  const validSortOrder: "asc" | "desc" = sortOrder === "desc" ? "desc" : "asc";
  const qLower = q ? String(q).toLowerCase() : null;

  const [yearStr, monthStr] = month.split("-");
  const year = Number(yearStr);
  const mon = Number(monthStr);
  const startDate = `${month}-01`;
  const nextYear = mon === 12 ? year + 1 : year;
  const nextMon = mon === 12 ? 1 : mon + 1;
  const endDateExclusive = `${nextYear}-${String(nextMon).padStart(2, "0")}-01`;

  // ── 1. Rebillings — dedup by (policyId, billingStart, billingEnd, premiumCents) ──
  // Migración 0035: excluye refacturaciones 'duplicada' — con el histórico ya
  // saneado, extraDuplicateRows (más abajo) vuelve a reflejar duplicados
  // reales sin sanear, no registros de auditoría ya invalidados.
  const rebConditions: any[] = [
    gte(rebillings.billingStart, startDate),
    lt(rebillings.billingStart, endDateExclusive),
    excludeDuplicateRebillings(),
  ];
  if (companyId) rebConditions.push(eq(policies.companyId, companyId));
  if (validType) rebConditions.push(eq(policies.type, validType));

  const rebRaw = await db
    .select({
      rebillingId: sql<number>`MIN(${rebillings.id})`,
      policyId: rebillings.policyId,
      billingStart: rebillings.billingStart,
      billingEnd: rebillings.billingEnd,
      premium: rebillings.premium,
      monthlyFee: rebillings.monthlyFee,
      // Suma asegurada HISTÓRICA de esta refacturación puntual — no la de la
      // póliza (que puede haber cambiado desde entonces). Sin fallback: si es
      // null, el reporte debe mostrarlo vacío, nunca inventar el valor actual.
      sumInsured: rebillings.sumInsured,
      // Cobertura NO tiene versión histórica por refacturación en el modelo —
      // única fuente posible es la póliza (puede no ser exacta al período si
      // la cobertura cambió sin una refacturación de por medio).
      coverageType: policies.coverageType,
      notes: rebillings.notes,
      duplicateCount: sql<number>`COUNT(*)`,
      policyNumber: policies.policyNumber,
      policyOriginalStart: policies.startDate,
      billingCycle: policies.billingCycle,
      policyType: policies.type,
      policyCompanyId: policies.companyId,
      insuredName: insureds.name,
      companyName: companies.name,
      isFleet: policies.isFleet,
      vehicleBrand: policies.vehicleBrand,
      vehicleModel: policies.vehicleModel,
      vehicleYear: policies.vehicleYear,
      vehiclePlate: policies.vehiclePlate,
      motoBrand: policies.motoBrand,
      motoModel: policies.motoModel,
      motoYear: policies.motoYear,
      motoPlate: policies.motoPlate,
      propertyAddress: policies.propertyAddress,
      businessName: policies.businessName,
      businessActivity: policies.businessActivity,
    })
    .from(rebillings)
    .innerJoin(policies, eq(rebillings.policyId, policies.id))
    .innerJoin(insureds, eq(policies.insuredId, insureds.id))
    .innerJoin(companies, eq(policies.companyId, companies.id))
    .where(and(...rebConditions))
    .groupBy(
      rebillings.policyId,
      rebillings.billingStart,
      rebillings.billingEnd,
      sql`ROUND(COALESCE(${rebillings.premium}, 0) * 100)`,
    )
    .orderBy(asc(rebillings.billingStart), sql`MIN(${rebillings.id})`)
    .all();

  // Columnas compartidas por toda consulta que arme filas "de póliza" —
  // reales (altas/renovaciones del mes) o proyectadas (vigentes cuya
  // renovación/refacturación se espera en un mes futuro, ver más abajo).
  const POLICY_REPORT_COLUMNS = {
    policyId: policies.id,
    policyNumber: policies.policyNumber,
    type: policies.type,
    startDate: policies.startDate,
    endDate: policies.endDate,
    premium: policies.premium,
    monthlyFee: policies.monthlyFee,
    sumInsured: policies.sumInsured,
    coverageType: policies.coverageType,
    nextRebillingDate: policies.nextRebillingDate,
    billingCycle: policies.billingCycle,
    notes: policies.notes,
    renewedFromId: policies.renewedFromId,
    parentPolicyId: policies.parentPolicyId,
    insuredId: policies.insuredId,
    companyId: policies.companyId,
    insuredName: insureds.name,
    companyName: companies.name,
    isFleet: policies.isFleet,
    vehicleBrand: policies.vehicleBrand,
    vehicleModel: policies.vehicleModel,
    vehicleYear: policies.vehicleYear,
    vehiclePlate: policies.vehiclePlate,
    motoBrand: policies.motoBrand,
    motoModel: policies.motoModel,
    motoYear: policies.motoYear,
    motoPlate: policies.motoPlate,
    propertyAddress: policies.propertyAddress,
    businessName: policies.businessName,
    businessActivity: policies.businessActivity,
  };

  // ── 2. Policies starting in month ──
  const polConditions: any[] = [
    gte(policies.startDate, startDate),
    lt(policies.startDate, endDateExclusive),
  ];
  if (companyId) polConditions.push(eq(policies.companyId, companyId));
  if (validType) polConditions.push(eq(policies.type, validType));

  const polRaw = await db
    .select(POLICY_REPORT_COLUMNS)
    .from(policies)
    .innerJoin(insureds, eq(policies.insuredId, insureds.id))
    .innerJoin(companies, eq(policies.companyId, companies.id))
    .where(and(...polConditions))
    .orderBy(asc(policies.startDate))
    .all();

  // ── 3. Cuotas pendientes con vencimiento en el mes (proyección de cartera) ──
  // A diferencia de 1 y 2 (que muestran eventos YA registrados: refacturaciones
  // creadas, pólizas dadas de alta), esta sección proyecta hacia adelante por
  // policyInstallments.dueDate — por eso puede mostrar meses futuros aunque no
  // exista todavía ninguna rebilling ni póliza nueva cargada para ese mes.
  // No depende de payments/cash_entries (Caja es un concepto aparte, ver
  // GET /cash/summary): una cuota "pendiente"/"vencida" se muestra exista o no
  // un pago asociado.
  const instConditions: any[] = [
    gte(policyInstallments.dueDate, startDate),
    lt(policyInstallments.dueDate, endDateExclusive),
    inArray(policyInstallments.status, ["pendiente", "vencida"]),
    eq(policyInstallments.rendered, 0),
  ];
  if (companyId) instConditions.push(eq(policies.companyId, companyId));
  if (validType) instConditions.push(eq(policies.type, validType));

  const instRaw = await db
    .select({
      installmentId: policyInstallments.id,
      installmentNumber: policyInstallments.number,
      policyId: policies.id,
      policyNumber: policies.policyNumber,
      dueDate: policyInstallments.dueDate,
      amount: policyInstallments.amount,
      status: policyInstallments.status,
      type: policies.type,
      sumInsured: policies.sumInsured,
      coverageType: policies.coverageType,
      companyId: policies.companyId,
      insuredName: insureds.name,
      companyName: companies.name,
      isFleet: policies.isFleet,
      vehicleBrand: policies.vehicleBrand,
      vehicleModel: policies.vehicleModel,
      vehicleYear: policies.vehicleYear,
      vehiclePlate: policies.vehiclePlate,
      motoBrand: policies.motoBrand,
      motoModel: policies.motoModel,
      motoYear: policies.motoYear,
      motoPlate: policies.motoPlate,
      propertyAddress: policies.propertyAddress,
      businessName: policies.businessName,
      businessActivity: policies.businessActivity,
    })
    .from(policyInstallments)
    .innerJoin(policies, eq(policyInstallments.policyId, policies.id))
    .innerJoin(insureds, eq(policies.insuredId, insureds.id))
    .innerJoin(companies, eq(policies.companyId, companies.id))
    .where(and(...instConditions))
    .orderBy(asc(policyInstallments.dueDate))
    .all();

  // ── 4. Proyección de renovaciones/refacturaciones futuras ──────────────────
  // Solo para meses POSTERIORES al mes actual de Argentina (mes actual y
  // pasados preservan el comportamiento de siempre: nada se proyecta, solo se
  // muestran eventos reales ya registrados). "Vigente" = estado EFECTIVO
  // activa/por_vencer (lib/policies/effective-status.ts): el status guardado
  // recalculado por fecha final con el día de Argentina, misma regla que el
  // alta/edición; cancelada y renovada nunca cuentan como vigentes.
  //
  // Accesorias (policies.parentPolicyId): con vínculo válido
  // (lib/policies/accessory-link.ts) siguen a su principal en proyecciones y
  // colas — sin fila propia; con vínculo inválido van a "Vínculos a revisar".
  // Los filtros de compañía van en SQL (un vínculo válido exige la misma
  // compañía); el de ramo se aplica DESPUÉS de agrupar, sobre la fila
  // resultante (la de la principal para un grupo). Movimientos reales,
  // altas y cuotas pendientes (secciones 1–3) no se tocan.
  const currentArgentinaMonth = shiftArgentinaMonth(0);
  const isFutureMonth = month > currentArgentinaMonth;
  const reportToday = toArgentinaCalendarDay();
  const matchesTypeFilter = (r: { type: string | null }) => !validType || r.type === validType;

  // Principales referenciadas por accesorias, sin filtros (la principal puede
  // no cumplir el filtro de compañía/ramo, ni estar vigente).
  const parentsById = new Map<number, AccessoryLinkPolicy & { policyNumber: string }>();
  const loadParents = async (rows: { parentPolicyId: number | null }[]) => {
    const missing = [...new Set(rows.map((r) => r.parentPolicyId).filter((id): id is number => id != null && !parentsById.has(id)))];
    if (missing.length === 0) return;
    const found = await db.select({
      id: policies.id, parentPolicyId: policies.parentPolicyId, companyId: policies.companyId,
      insuredId: policies.insuredId, status: policies.status, endDate: policies.endDate, policyNumber: policies.policyNumber,
    }).from(policies).where(inArray(policies.id, missing)).all();
    for (const p of found) parentsById.set(p.id, p);
  };
  const asLinkPolicy = (p: { policyId: number; parentPolicyId: number | null; companyId: number | null; insuredId: number | null; status: string | null; endDate: string | null }): AccessoryLinkPolicy =>
    ({ id: p.policyId, parentPolicyId: p.parentPolicyId, companyId: p.companyId, insuredId: p.insuredId, status: p.status, endDate: p.endDate });

  type VigenteReportRow = (typeof polRaw)[number] & { status: string | null };
  type GroupedRenewalRow = GroupedRow<VigenteReportRow & { id: number }>;
  let projRenewalRaw: GroupedRenewalRow[] = [];
  type ResolvedPolicyRow = (typeof polRaw)[number] & { resolution: ReturnType<typeof resolveNextRebilling>; accessoryCount: number };
  const projRebillingRaw: ResolvedPolicyRow[] = [];
  const rebillingReviewRaw: ResolvedPolicyRow[] = [];
  type LinkReviewRow = (typeof polRaw)[number] & { linkReason: AccessoryLinkReason; parentPolicyNumber: string | null };
  const linkReviewRaw: LinkReviewRow[] = [];

  if (isFutureMonth) {
    // Renovación proyectada: pólizas vigentes cuyo endDate cae en el mes
    // seleccionado — esa fecha ES la "fecha prevista de renovación" pedida.
    const projRenewalConditions: any[] = [
      inArray(policies.status, [...RECALCULABLE_POLICY_STATUSES]),
      gte(policies.endDate, startDate),
      lt(policies.endDate, endDateExclusive),
    ];
    if (companyId) projRenewalConditions.push(eq(policies.companyId, companyId));

    const renewalCandidates = (await db
      .select({ ...POLICY_REPORT_COLUMNS, status: policies.status })
      .from(policies)
      .innerJoin(insureds, eq(policies.insuredId, insureds.id))
      .innerJoin(companies, eq(policies.companyId, companies.id))
      .where(and(...projRenewalConditions))
      .all()).filter((r) => isEffectivelyVigente(r.status, r.endDate, reportToday));

    // Dedupe con dato real: si otra póliza YA la renovó (relación real
    // policies.renewedFromId), el evento ya ocurrió — no proyectar encima.
    // (Defensa en profundidad: el propio flujo de renovación ya pasa la
    // póliza vieja a status "renovada" al crear la nueva — ver POST
    // /policies — por lo que en el camino normal el filtro de vigencia de
    // arriba ya la excluye solo. Esta consulta cubre el caso de datos
    // importados/editados donde ese status no se haya actualizado.)
    let alreadyRenewedIds = new Set<number>();
    if (renewalCandidates.length > 0) {
      const childRows = await db
        .select({ renewedFromId: policies.renewedFromId })
        .from(policies)
        .where(inArray(policies.renewedFromId, renewalCandidates.map((r) => r.policyId)))
        .all();
      alreadyRenewedIds = new Set(
        childRows.map((r) => r.renewedFromId).filter((x): x is number => x != null)
      );
    }
    const notRenewed = renewalCandidates.filter((r) => !alreadyRenewedIds.has(r.policyId));
    // Accesorias válidas → fila de su principal (un movimiento, prima
    // principal + accesorias una sola vez); luego el filtro de ramo.
    await loadParents(notRenewed);
    const links = classifyAccessoryLinks(notRenewed.map(asLinkPolicy), parentsById, reportToday);
    projRenewalRaw = groupAccessoriesUnderPrincipals(notRenewed.map((r) => ({ ...r, id: r.policyId })), links)
      .filter(matchesTypeFilter);
  }

  // Próxima refacturación de cada póliza vigente — regla central
  // (lib/policies/next-rebilling.ts): next_rebilling_date explícita contrastada
  // con el último período activo no duplicado (interpretado por su forma
  // matemática, nunca por las notas), billing_cycle y la vigencia. En meses
  // futuros, las fechas seguras del mes se proyectan. Las que no tienen fecha
  // segura forman la cola global "A revisar": no depende del mes, así que se
  // entrega una sola vez (con el mes actual) y los meses futuros solo informan
  // cuántas hay — ninguna póliza vigente queda omitida en silencio.
  //
  // Cola combinada sin doble clasificación: cada póliza vigente cae en a lo
  // sumo UNA de las dos colas. Accesoria con vínculo válido → ninguna (la
  // representa su principal, que informa cuántas accesorias sigue); con
  // vínculo inválido → solo "Vínculos a revisar" (si además tiene fecha
  // segura, se proyecta igual: no se oculta un evento real).
  const isCurrentMonth = month === currentArgentinaMonth;
  let rebillingReviewQueueCount = 0;
  let linkReviewQueueCount = 0;
  if (month >= currentArgentinaMonth) {
    const resolutionConditions: any[] = [inArray(policies.status, [...RECALCULABLE_POLICY_STATUSES])];
    if (companyId) resolutionConditions.push(eq(policies.companyId, companyId));

    const vigentePolicies = (await db
      .select({ ...POLICY_REPORT_COLUMNS, status: policies.status })
      .from(policies)
      .innerJoin(insureds, eq(policies.insuredId, insureds.id))
      .innerJoin(companies, eq(policies.companyId, companies.id))
      .where(and(...resolutionConditions))
      .all()).filter((r) => isEffectivelyVigente(r.status, r.endDate, reportToday));
    const vigenteRebillings = await db
      .select({
        policyId: rebillings.policyId,
        id: rebillings.id,
        billingStart: rebillings.billingStart,
        billingEnd: rebillings.billingEnd,
        status: rebillings.status,
      })
      .from(rebillings)
      .innerJoin(policies, eq(rebillings.policyId, policies.id))
      .where(and(...resolutionConditions))
      .all();
    const rebillingsByPolicy = new Map<number, NextRebillingRebillingInput[]>();
    for (const r of vigenteRebillings) {
      const list = rebillingsByPolicy.get(Number(r.policyId)) ?? [];
      list.push(r);
      rebillingsByPolicy.set(Number(r.policyId), list);
    }

    // Dedupe con dato real: si ya existe una refacturación real de esta
    // póliza en este mismo mes (rebRaw, ya consultado arriba), el dato real
    // manda — no duplicar con una proyección.
    const realRebillingPolicyIds = new Set(rebRaw.map((r) => Number(r.policyId)));
    await loadParents(vigentePolicies);
    const links = classifyAccessoryLinks(vigentePolicies.map(asLinkPolicy), parentsById, reportToday);
    const accessoryCountByParent = new Map<number, number>();
    for (const p of vigentePolicies) {
      if (p.parentPolicyId != null && links.get(p.policyId)?.valid) {
        accessoryCountByParent.set(p.parentPolicyId, (accessoryCountByParent.get(p.parentPolicyId) ?? 0) + 1);
      }
    }
    for (const { status: _status, ...p } of vigentePolicies) {
      const link = p.parentPolicyId != null ? links.get(p.policyId) : undefined;
      if (link?.valid) continue;
      const resolution = resolveNextRebilling(
        { ...p, status: effectivePolicyStatus(_status, p.endDate, reportToday) },
        rebillingsByPolicy.get(p.policyId) ?? [], reportToday,
      );
      const accessoryCount = accessoryCountByParent.get(p.policyId) ?? 0;
      if (resolution.kind === "safe") {
        if (isFutureMonth && resolution.date!.slice(0, 7) === month && !realRebillingPolicyIds.has(p.policyId)) {
          projRebillingRaw.push({ ...p, resolution, accessoryCount });
        }
      }
      if (link && !link.valid) {
        linkReviewRaw.push({ ...p, linkReason: link.reason, parentPolicyNumber: parentsById.get(p.parentPolicyId!)?.policyNumber ?? null });
      } else if (resolution.kind === "review") {
        rebillingReviewRaw.push({ ...p, resolution, accessoryCount });
      }
    }
  }
  // Filtro de ramo sobre la fila resultante (principal para un grupo).
  const projRebillingTyped = projRebillingRaw.filter(matchesTypeFilter);
  const rebillingReviewTyped = rebillingReviewRaw.filter(matchesTypeFilter);
  const linkReviewTyped = linkReviewRaw.filter(matchesTypeFilter);

  // ── Bien asegurado: conteo de flota en un solo query batched (sin N+1) ──
  const fleetPolicyIds = [
    ...rebRaw.filter((r) => r.isFleet).map((r) => Number(r.policyId)),
    ...projRenewalRaw.filter((r) => r.isFleet).map((r) => Number(r.policyId)),
    ...projRebillingTyped.filter((r) => r.isFleet).map((r) => Number(r.policyId)),
    ...polRaw.filter((r) => r.isFleet).map((r) => Number(r.policyId)),
    ...instRaw.filter((r) => r.isFleet).map((r) => Number(r.policyId)),
  ];
  const fleetCounts = new Map<number, number>();
  if (fleetPolicyIds.length > 0) {
    const fleetRows = await db
      .select({ policyId: policyFleetVehicles.policyId, count: sql<number>`COUNT(*)` })
      .from(policyFleetVehicles)
      .where(inArray(policyFleetVehicles.policyId, fleetPolicyIds))
      .groupBy(policyFleetVehicles.policyId)
      .all();
    for (const fr of fleetRows) fleetCounts.set(Number(fr.policyId), Number(fr.count));
  }

  let rebillingRows: any[] = rebRaw.map((r) => ({
    rebillingId: Number(r.rebillingId),
    policyId: Number(r.policyId),
    policyNumber: String(r.policyNumber),
    insuredName: String(r.insuredName),
    companyName: String(r.companyName),
    type: String(r.policyType),
    billingStart: String(r.billingStart),
    billingEnd: String(r.billingEnd),
    premium: r.premium != null ? Number(r.premium) : null,
    monthlyFee: r.monthlyFee != null ? Number(r.monthlyFee) : null,
    policyOriginalStart: String(r.policyOriginalStart),
    billingCycle: r.billingCycle ? String(r.billingCycle) : null,
    rebillingType: reportRebillingType(r.notes as string | null),
    duplicateCount: Number(r.duplicateCount),
    extraDuplicateRows: Number(r.duplicateCount) - 1,
    insuredAsset: reportInsuredAsset(
      { ...r, type: String(r.policyType) } as ReportAssetFields,
      Number(r.policyId),
      fleetCounts,
    ),
    // Suma asegurada: histórica de ESTA refacturación (rebillings.sumInsured),
    // sin fallback a la de la póliza — ver comentario en el SELECT de rebRaw.
    coverageType: r.coverageType ? String(r.coverageType) : null,
    sumInsured: r.sumInsured != null ? Number(r.sumInsured) : null,
    projected: false as const,
  }));

  // Refacturaciones proyectadas: misma póliza vigente, sin refacturación real
  // todavía — usamos sus valores ACTUALES de referencia (premio, cuota,
  // cobertura, suma asegurada), nunca inventados. rebillingId negativo:
  // nunca colisiona con un id real (autoincrement, siempre positivo).
  // accessoryCount: accesorias válidas que siguen a esta principal (solo
  // informativo; una accesoria no se refactura, su prima no se suma acá).
  const projectedRebillingRows = projRebillingTyped.map((p) => ({
    rebillingId: -Number(p.policyId),
    policyId: Number(p.policyId),
    policyNumber: String(p.policyNumber),
    insuredName: String(p.insuredName),
    companyName: String(p.companyName),
    type: String(p.type),
    // Fecha segura de la regla central (explícita vigente o derivada del historial).
    billingStart: p.resolution.date!,
    // Fin de período todavía no existe (no hay refacturación real) — no se inventa.
    billingEnd: null,
    premium: p.premium != null ? Number(p.premium) : null,
    monthlyFee: p.monthlyFee != null ? Number(p.monthlyFee) : null,
    policyOriginalStart: String(p.startDate),
    billingCycle: p.billingCycle ? String(p.billingCycle) : null,
    // Todavía no hay refacturación real que clasificar (prórroga/endoso/...).
    rebillingType: null,
    duplicateCount: 1,
    extraDuplicateRows: 0,
    insuredAsset: reportInsuredAsset(p as ReportAssetFields, Number(p.policyId), fleetCounts),
    coverageType: p.coverageType ? String(p.coverageType) : null,
    sumInsured: p.sumInsured != null ? Number(p.sumInsured) : null,
    projected: true as const,
    accessoryCount: p.accessoryCount,
  }));
  rebillingRows = [...rebillingRows, ...projectedRebillingRows];

  // "A revisar": pólizas vigentes sin fecha segura para la próxima
  // refacturación, con el motivo (mismo texto en pantalla, Excel y CSV).
  // accessoryCount = accesorias válidas que se revisan junto con la principal.
  const rebillingReviewRows = rebillingReviewTyped
    .map((p) => ({
      policyId: Number(p.policyId),
      policyNumber: String(p.policyNumber),
      insuredName: String(p.insuredName),
      companyName: String(p.companyName),
      type: String(p.type),
      billingCycle: p.billingCycle ? String(p.billingCycle) : null,
      endDate: p.endDate ? String(p.endDate) : null,
      nextRebillingDate: p.nextRebillingDate ? String(p.nextRebillingDate) : null,
      reviewState: p.resolution.state,
      reviewReason: p.resolution.reason,
      reviewReasonLabel: nextRebillingReviewLabel(p.resolution),
      accessoryCount: p.accessoryCount,
    }))
    .sort((a, b) => a.policyNumber.localeCompare(b.policyNumber) || a.policyId - b.policyId);

  // "Vínculos a revisar": accesorias vigentes cuyo vínculo con la principal
  // no es válido (lib/policies/accessory-link.ts). Cola global como "A
  // revisar": no es un movimiento del mes ni entra en totals.
  const linkReviewRows = linkReviewTyped
    .map((p) => ({
      policyId: Number(p.policyId),
      policyNumber: String(p.policyNumber),
      insuredName: String(p.insuredName),
      companyName: String(p.companyName),
      type: String(p.type),
      startDate: p.startDate ? String(p.startDate) : null,
      endDate: p.endDate ? String(p.endDate) : null,
      parentPolicyNumber: p.parentPolicyNumber,
      linkReason: p.linkReason,
      linkReasonLabel: accessoryLinkReasonLabel(p.linkReason),
    }))
    .sort((a, b) => a.policyNumber.localeCompare(b.policyNumber) || a.policyId - b.policyId);

  let pendingInstallmentRows = instRaw.map((r) => ({
    installmentId: Number(r.installmentId),
    installmentNumber: Number(r.installmentNumber),
    policyId: Number(r.policyId),
    policyNumber: String(r.policyNumber),
    insuredName: String(r.insuredName),
    companyName: String(r.companyName),
    type: String(r.type),
    dueDate: String(r.dueDate),
    amount: Number(r.amount),
    status: String(r.status),
    insuredAsset: reportInsuredAsset(
      { ...r, type: String(r.type) } as ReportAssetFields,
      Number(r.policyId),
      fleetCounts,
    ),
    coverageType: r.coverageType ? String(r.coverageType) : null,
    sumInsured: r.sumInsured != null ? Number(r.sumInsured) : null,
  }));

  // Lookup old policies for renewedFromId
  const renewedFromIds = polRaw
    .filter((r) => r.renewedFromId != null)
    .map((r) => r.renewedFromId as number);
  const oldPoliciesMap = new Map<number, { policyNumber: string; endDate: string }>();
  if (renewedFromIds.length > 0) {
    const oldPols = await db
      .select({ id: policies.id, policyNumber: policies.policyNumber, endDate: policies.endDate })
      .from(policies)
      .where(inArray(policies.id, renewedFromIds))
      .all();
    for (const op of oldPols) {
      oldPoliciesMap.set(op.id, { policyNumber: op.policyNumber, endDate: op.endDate });
    }
  }

  // Classify policies into sections
  const renovationsConfirmed: any[] = [];
  const renovationsImported: any[] = [];
  const newPolicies: any[] = [];

  for (const p of polRaw) {
    const notes = p.notes as string | null;
    const renewedFromId = p.renewedFromId as number | null;
    if (renewedFromId != null) {
      const old = oldPoliciesMap.get(renewedFromId);
      renovationsConfirmed.push({
        policyId: p.policyId,
        policyNumber: p.policyNumber,
        insuredName: p.insuredName,
        companyName: p.companyName,
        type: p.type,
        startDate: p.startDate,
        endDate: p.endDate,
        premium: p.premium != null ? Number(p.premium) : null,
        monthlyFee: p.monthlyFee != null ? Number(p.monthlyFee) : null,
        renewedFromPolicyNumber: old?.policyNumber ?? null,
        renewedFromEndDate: old?.endDate ?? null,
        insuredAsset: reportInsuredAsset(p as ReportAssetFields, Number(p.policyId), fleetCounts),
        coverageType: p.coverageType ? String(p.coverageType) : null,
        sumInsured: p.sumInsured != null ? Number(p.sumInsured) : null,
        projected: false as const,
      });
    } else if (reportIsRenovationImported(notes)) {
      renovationsImported.push({
        policyId: p.policyId,
        policyNumber: p.policyNumber,
        insuredName: p.insuredName,
        companyName: p.companyName,
        type: p.type,
        startDate: p.startDate,
        endDate: p.endDate,
        premium: p.premium != null ? Number(p.premium) : null,
        monthlyFee: p.monthlyFee != null ? Number(p.monthlyFee) : null,
        sourceImporter: reportSourceImporter(notes),
        insuredAsset: reportInsuredAsset(p as ReportAssetFields, Number(p.policyId), fleetCounts),
        coverageType: p.coverageType ? String(p.coverageType) : null,
        sumInsured: p.sumInsured != null ? Number(p.sumInsured) : null,
      });
    } else {
      const importer = reportSourceImporter(notes);
      newPolicies.push({
        policyId: p.policyId,
        policyNumber: p.policyNumber,
        insuredName: p.insuredName,
        companyName: p.companyName,
        type: p.type,
        startDate: p.startDate,
        endDate: p.endDate,
        premium: p.premium != null ? Number(p.premium) : null,
        monthlyFee: p.monthlyFee != null ? Number(p.monthlyFee) : null,
        movementType: "new_policy" as const,
        sourceImporter: importer,
        classificationReason: reportClassificationReason(notes, importer),
        insuredAsset: reportInsuredAsset(p as ReportAssetFields, Number(p.policyId), fleetCounts),
        coverageType: p.coverageType ? String(p.coverageType) : null,
        sumInsured: p.sumInsured != null ? Number(p.sumInsured) : null,
      });
    }
  }

  // Renovaciones proyectadas: la póliza vigente TODAVÍA no tiene sucesora
  // real (ver dedupe al construir projRenewalRaw) — se muestra ella misma
  // como referencia, con su propia fecha de fin de vigencia como "fecha
  // prevista de renovación". startDate/renewedFrom* quedan null a propósito:
  // la póliza nueva (real) todavía no existe, no hay fecha de inicio ni
  // predecesor que inventar.
  // Con accesorias válidas agrupadas: UN movimiento, premium = principal +
  // accesorias (cada una una vez, groupPremium); accessoryCount informa
  // cuántas incluye.
  for (const p of projRenewalRaw) {
    renovationsConfirmed.push({
      policyId: p.policyId,
      policyNumber: p.policyNumber,
      insuredName: p.insuredName,
      companyName: p.companyName,
      type: p.type,
      startDate: null,
      endDate: p.endDate,
      premium: p.groupPremium,
      monthlyFee: p.monthlyFee != null ? Number(p.monthlyFee) : null,
      renewedFromPolicyNumber: null,
      renewedFromEndDate: null,
      insuredAsset: reportInsuredAsset(p as ReportAssetFields, Number(p.policyId), fleetCounts),
      coverageType: p.coverageType ? String(p.coverageType) : null,
      sumInsured: p.sumInsured != null ? Number(p.sumInsured) : null,
      projected: true as const,
      accessoryCount: p.accessoryCount,
    });
  }

  // ── 3. Apply filters ──
  const matchesQ = (r: { policyNumber: string; insuredName: string }) =>
    !qLower ||
    r.policyNumber.toLowerCase().includes(qLower) ||
    r.insuredName.toLowerCase().includes(qLower);

  if (validRebillingType) {
    rebillingRows = rebillingRows.filter((r) => r.rebillingType === validRebillingType);
  }

  let filteredRebillings    = validMovementType && validMovementType !== "rebilling"            ? [] : rebillingRows.filter(matchesQ);
  let filteredConfirmed     = validMovementType && validMovementType !== "renovation_confirmed"  ? [] : renovationsConfirmed.filter(matchesQ);
  let filteredImported      = validMovementType && validMovementType !== "renovation_imported"   ? [] : renovationsImported.filter(matchesQ);
  let filteredNew           = validMovementType && validMovementType !== "new_policy"            ? [] : newPolicies.filter(matchesQ);
  // "A revisar" pertenece a refacturaciones: mismo filtro de movimiento, y
  // como sus filas no tienen subtipo, un filtro de subtipo las excluye (igual
  // que a las proyectadas).
  const matchingRebillingReview =
    (validMovementType && validMovementType !== "rebilling") || validRebillingType ? [] : rebillingReviewRows.filter(matchesQ);
  rebillingReviewQueueCount = matchingRebillingReview.length;
  const filteredRebillingReview = isCurrentMonth ? matchingRebillingReview : [];
  // "Vínculos a revisar" no es un tipo de movimiento: cualquier filtro de
  // movimiento o subtipo la excluye; búsqueda, compañía y ramo sí aplican.
  const matchingLinkReview = validMovementType || validRebillingType ? [] : linkReviewRows.filter(matchesQ);
  linkReviewQueueCount = matchingLinkReview.length;
  const filteredLinkReview = isCurrentMonth ? matchingLinkReview : [];
  let filteredPending      = validMovementType && validMovementType !== "pending_installment"    ? [] : pendingInstallmentRows.filter(matchesQ);

  // ── 4. Sort ──
  const VALID_SORT_KEYS_REBILLING   = new Set(["billingStart","billingEnd","policyNumber","insuredName","companyName","premium","type","rebillingType"]);
  const VALID_SORT_KEYS_POLICY      = new Set(["startDate","endDate","policyNumber","insuredName","companyName","premium","type"]);
  const VALID_SORT_KEYS_INSTALLMENT = new Set(["dueDate","policyNumber","insuredName","companyName","amount","status"]);

  function applySortRebilling(arr: typeof filteredRebillings): typeof filteredRebillings {
    if (!sortBy || !VALID_SORT_KEYS_REBILLING.has(sortBy)) return arr;
    return [...arr].sort((a, b) => {
      const va = (a as any)[sortBy] ?? "";
      const vb = (b as any)[sortBy] ?? "";
      const cmp = typeof va === "number" ? va - vb : String(va).localeCompare(String(vb));
      return validSortOrder === "desc" ? -cmp : cmp;
    });
  }
  function applySortPolicy(arr: any[]): any[] {
    if (!sortBy || !VALID_SORT_KEYS_POLICY.has(sortBy)) return arr;
    return [...arr].sort((a, b) => {
      const va = a[sortBy] ?? "";
      const vb = b[sortBy] ?? "";
      const cmp = typeof va === "number" ? va - vb : String(va).localeCompare(String(vb));
      return validSortOrder === "desc" ? -cmp : cmp;
    });
  }
  function applySortInstallment(arr: typeof filteredPending): typeof filteredPending {
    if (!sortBy || !VALID_SORT_KEYS_INSTALLMENT.has(sortBy)) return arr;
    return [...arr].sort((a, b) => {
      const va = (a as any)[sortBy] ?? "";
      const vb = (b as any)[sortBy] ?? "";
      const cmp = typeof va === "number" ? va - vb : String(va).localeCompare(String(vb));
      return validSortOrder === "desc" ? -cmp : cmp;
    });
  }

  filteredRebillings = applySortRebilling(filteredRebillings);
  filteredConfirmed  = applySortPolicy(filteredConfirmed);
  filteredImported   = applySortPolicy(filteredImported);
  filteredNew        = applySortPolicy(filteredNew);
  filteredPending    = applySortInstallment(filteredPending);

  // ── 5. Totals ──
  const rebillingsDuplicateGroups = filteredRebillings.filter((r) => r.duplicateCount > 1).length;
  const rebillingsExtraRows       = filteredRebillings.reduce((s, r) => s + r.extraDuplicateRows, 0);
  const totalPremiumRebillings    = filteredRebillings.reduce((s, r) => s + (r.premium ?? 0), 0);
  const totalPremiumRenovations   =
    [...filteredConfirmed, ...filteredImported].reduce((s, r) => s + (r.premium ?? 0), 0);
  const pendingInstallmentsOverdueCount = filteredPending.filter((r) => r.status === "vencida").length;
  const totalPendingInstallmentsAmount  = filteredPending.reduce((s, r) => s + (r.amount ?? 0), 0);

  return c.json({
    month,
    // El frontend usa esto para el aviso de proyección y no tiene que
    // recalcular "mes actual de Argentina" por su cuenta con otra lógica.
    isFutureMonth,
    rebillings:            filteredRebillings,
    renovationsConfirmed:  filteredConfirmed,
    renovationsImported:   filteredImported,
    newPolicies:           filteredNew,
    // Proyección de cartera — no se suma a totalMovements (concepto distinto:
    // cuotas por vencer, no eventos de póliza ya registrados).
    pendingInstallments:   filteredPending,
    // Cola global "A revisar": pólizas vigentes sin fecha segura para la
    // próxima refacturación. No es un movimiento del mes: solo viaja con el
    // mes actual y queda fuera de `totals`. rebillingReviewQueueCount = su
    // tamaño (mismos filtros) en el mes actual y los futuros; 0 en pasados.
    rebillingReview:       filteredRebillingReview,
    rebillingReviewQueueCount,
    // Cola global "Vínculos a revisar" (accesorias vigentes con vínculo
    // inválido a su principal): mismas reglas de viaje que rebillingReview.
    linkReview:            filteredLinkReview,
    linkReviewQueueCount,
    totals: {
      rebillingsCount:           filteredRebillings.length,
      rebillingsDuplicateGroups,
      rebillingsExtraRows,
      totalPremiumRebillings:    Math.round(totalPremiumRebillings * 100) / 100,
      renovationsConfirmedCount: filteredConfirmed.length,
      renovationsImportedCount:  filteredImported.length,
      totalPremiumRenovations:   Math.round(totalPremiumRenovations * 100) / 100,
      newPoliciesCount:          filteredNew.length,
      totalMovements:
        filteredRebillings.length + filteredConfirmed.length +
        filteredImported.length + filteredNew.length,
      pendingInstallmentsCount:        filteredPending.length,
      pendingInstallmentsOverdueCount,
      totalPendingInstallmentsAmount:  Math.round(totalPendingInstallmentsAmount * 100) / 100,
    },
  }, 200);
}));

// ─── CAJA ─────────────────────────────────────────────────────────────────────

// Validadores compartidos por todos los handlers de Caja
const CAJA_MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const CAJA_DATE_RE  = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;

function cajaIsRealDate(s: string): boolean {
  const [y, m, d] = s.split("-").map(Number) as [number, number, number];
  const dt = new Date(y, m - 1, d);
  return dt.getFullYear() === y && dt.getMonth() === m - 1 && dt.getDate() === d;
}

function requireAdmin(handler: any) {
  return requireAuth(async (c: any) => {
    const user = c.get ? c.get("user") : null;
    // get user from session
    const sessionId = c.req.header("x-session-id");
    if (!sessionId) return c.json({ error: "No autenticado" }, 401);
    const session = await db.select().from(sessions).where(eq(sessions.id, sessionId)).get();
    if (!session) return c.json({ error: "Sesión inválida" }, 401);
    const usr = await db.select().from(users).where(eq(users.id, session.userId)).get();
    if (!usr || usr.role !== "admin") return c.json({ error: "No tenés permisos para acceder a Caja." }, 403);
    c.set("cajaUser", usr);
    return handler(c);
  });
}

// ─── CARTERA FÍSICA DE CHEQUES (Etapa 2 — Migración 0038) ──────────────────
//
// Tres grupos: En cartera (recibido después de 0038, o histórico ya
// verificado), A verificar (histórico que figuraba en cartera y nadie
// confirmó todavía que esté físicamente) y Utilizados (entregado a una
// compañía en una rendición — check_deliveries — o cobrado/rechazado). Los
// anulados no se listan. Ver classifyCheckCustody en
// lib/payments/check-custody.ts. Las rendiciones viejas donde figura un
// cheque se informan como dato (historicalRemittances) pero NUNCA lo mueven
// a Utilizados: solo una entrega registrada al confirmar una rendición.

async function loadCheckPortfolioRows(dbOrTx: any, only?: number | number[]) {
  const extra = only == null ? undefined : Array.isArray(only) ? inArray(receivedChecks.id, only) : eq(receivedChecks.id, only);
  const batchRows = await loadBatchOriginChecks(dbOrTx, extra);
  const paymentRows = await loadPaymentOriginChecks(dbOrTx, extra);

  const batchIds = [...new Set(batchRows.map((r: any) => r.batch.id as number))];
  const childRows = batchIds.length > 0
    ? await dbOrTx.select({ payment: payments, insured: insureds })
      .from(payments)
      .leftJoin(policies, eq(payments.policyId, policies.id))
      .leftJoin(insureds, eq(policies.insuredId, insureds.id))
      .where(inArray(payments.batchId, batchIds))
      .all()
    : [];
  const childrenByBatchId = new Map<number, any[]>();
  for (const row of childRows as any[]) {
    const arr = childrenByBatchId.get(row.payment.batchId) ?? [];
    arr.push(row);
    childrenByBatchId.set(row.payment.batchId, arr);
  }

  const checkIds = [...batchRows.map((r: any) => r.check.id as number), ...paymentRows.map((r: any) => r.check.id as number)];
  const allocationRows = checkIds.length > 0
    ? await dbOrTx.select({
      receivedCheckId: remittanceAllocations.receivedCheckId, remittanceId: remittances.id,
      date: remittances.date, status: remittances.status,
    }).from(remittanceAllocations)
      .innerJoin(remittances, eq(remittanceAllocations.remittanceId, remittances.id))
      .where(inArray(remittanceAllocations.receivedCheckId, checkIds))
      .all()
    : [];
  const remittancesByCheckId = new Map<number, Array<{ remittanceId: number; date: string; status: string }>>();
  for (const a of allocationRows as any[]) {
    const arr = remittancesByCheckId.get(a.receivedCheckId) ?? [];
    arr.push({ remittanceId: a.remittanceId, date: a.date, status: a.status });
    remittancesByCheckId.set(a.receivedCheckId, arr);
  }

  // Última entrega registrada de cada cheque (la activa, si la hay).
  const deliveryRows = checkIds.length > 0
    ? await dbOrTx.select().from(checkDeliveries).where(inArray(checkDeliveries.receivedCheckId, checkIds)).all()
    : [];
  const lastDeliveryByCheckId = new Map<number, any>();
  for (const d of deliveryRows as any[]) {
    const prev = lastDeliveryByCheckId.get(d.receivedCheckId);
    if (!prev || d.id > prev.id) lastDeliveryByCheckId.set(d.receivedCheckId, d);
  }

  const verifierIds = [...new Set([...batchRows, ...paymentRows]
    .flatMap((r: any) => [r.check.custodyVerifiedBy, r.check.outOfPortfolioBy]).filter((v: any) => v != null))] as number[];
  const verifierRows = verifierIds.length > 0
    ? await dbOrTx.select({ id: users.id, name: users.name }).from(users).where(inArray(users.id, verifierIds)).all()
    : [];
  const verifierName = new Map<number, string>((verifierRows as any[]).map((u) => [u.id, u.name]));

  const toItem = (r: any, origin: { type: "batch" | "payment"; id: number; status: string; date: string | null }, insuredDisplay: string) => {
    const chk = r.check;
    const custodyInput = {
      status: chk.status, custodyVerification: chk.custodyVerification, originStatus: origin.status, outOfPortfolioAt: chk.outOfPortfolioAt,
    };
    const classification = classifyCheckCustody(custodyInput);
    return {
      group: classification.group,
      item: {
        id: chk.id as number,
        checkNumber: chk.checkNumber as string,
        bankName: chk.bankName as string,
        drawerName: chk.drawerName as string | null,
        dueDate: chk.dueDate as string,
        amountCents: chk.amountCents as number,
        status: chk.status as string,
        receivedAt: chk.receivedAt as Date,
        deliveredAt: chk.deliveredAt as Date | null,
        custodyVerification: chk.custodyVerification as string | null,
        custodyVerifiedAt: chk.custodyVerifiedAt as Date | null,
        custodyVerifiedByName: chk.custodyVerifiedBy != null ? verifierName.get(chk.custodyVerifiedBy) ?? null : null,
        outOfPortfolioAt: chk.outOfPortfolioAt as Date | null,
        outOfPortfolioByName: chk.outOfPortfolioBy != null ? verifierName.get(chk.outOfPortfolioBy) ?? null : null,
        origin,
        insuredDisplay,
        originCancelled: classification.originCancelled,
        canConfirmCustody: classification.canConfirmCustody,
        canMarkOutOfPortfolio: classification.canMarkOutOfPortfolio,
        historicalRemittances: remittancesByCheckId.get(chk.id) ?? [],
        delivery: (() => {
          const d = lastDeliveryByCheckId.get(chk.id);
          if (!d) return null;
          return {
            id: d.id as number, status: d.status as string, remittanceId: d.remittanceId as number | null,
            remittanceNumber: d.remittanceNumber as number, companyName: d.companyName as string, deliveredOn: d.deliveredOn as string,
            remittanceCancelledAt: d.remittanceCancelledAt as Date | null, returnedAt: d.returnedAt as Date | null,
          };
        })(),
        canConfirmReturn: chk.status === "entregado_compania" && lastDeliveryByCheckId.get(chk.id)?.status === "devolucion_pendiente",
        selectableForRemittance: isCheckSelectableForRemittance(custodyInput),
      },
    };
  };

  return [
    ...batchRows.map((r: any) => toItem(
      r, { type: "batch", id: r.batch.id, status: r.batch.status, date: r.batch.paymentDate ?? null },
      computeBatchInsuredDisplay((childrenByBatchId.get(r.batch.id) ?? []).map((ch: any) => ({
        insuredId: ch.insured?.id ?? null, insuredName: ch.insured?.name ?? null,
        manualPayer: ch.payment.manualPayer, manualPolicyNumber: ch.payment.manualPolicyNumber,
      }))).insuredDisplay,
    )),
    ...paymentRows.map((r: any) => toItem(
      r, { type: "payment", id: r.payment.id, status: r.payment.status, date: r.payment.paymentDate ?? null },
      computeBatchInsuredDisplay([{
        insuredId: r.insured?.id ?? null, insuredName: r.insured?.name ?? null,
        manualPayer: r.payment.manualPayer, manualPolicyNumber: r.payment.manualPolicyNumber,
      }]).insuredDisplay,
    )),
  ];
}

type CheckPortfolioItem = Awaited<ReturnType<typeof loadCheckPortfolioRows>>[number]["item"];

// GET /api/cash/check-portfolio — cartera física de cheques en tres grupos.
app.get("/cash/check-portfolio", requireAdmin(async (c: any) => {
  const rows = await loadCheckPortfolioRows(db);
  const groups: Record<CheckCustodyGroup, CheckPortfolioItem[]> = { en_cartera: [], a_verificar: [], utilizado: [], fuera_de_cartera: [] };
  for (const r of rows) if (r.group) groups[r.group].push(r.item);
  const byDue = (a: CheckPortfolioItem, b: CheckPortfolioItem) => a.dueDate.localeCompare(b.dueDate) || a.id - b.id;
  groups.en_cartera.sort(byDue);
  groups.a_verificar.sort(byDue);
  groups.fuera_de_cartera.sort(byDue);
  // Utilizados: los más recientes primero (fecha de entrega).
  groups.utilizado.sort((a, b) => (b.delivery?.deliveredOn ?? "").localeCompare(a.delivery?.deliveredOn ?? "") || b.id - a.id);
  return c.json({
    enCartera: groups.en_cartera,
    aVerificar: groups.a_verificar,
    utilizados: groups.utilizado,
    fueraDeCartera: groups.fuera_de_cartera,
    totals: {
      enCartera: sumCustodyGroup(groups.en_cartera),
      aVerificar: sumCustodyGroup(groups.a_verificar),
      utilizados: sumCustodyGroup(groups.utilizado),
      fueraDeCartera: sumCustodyGroup(groups.fuera_de_cartera),
    },
  }, 200);
}));

// POST /api/cash/check-portfolio/:id/confirm-return — confirma que la
// compañía devolvió físicamente un cheque cuya rendición se anuló. Recién
// acá el cheque vuelve a En cartera (transición entregado_compania ->
// en_cartera, contexto remittance_reversal) y la entrega queda 'devuelto'.
app.post("/cash/check-portfolio/:id/confirm-return", requireAdmin(async (c: any) => {
  const id = Number(c.req.param("id"));
  if (!Number.isInteger(id) || id <= 0) return c.json({ error: "Cheque inválido." }, 400);
  const user = c.get("cajaUser");
  try {
    await withCheckWriteLock(() => db.transaction(async (tx) => {
      const chk = await tx.select().from(receivedChecks).where(eq(receivedChecks.id, id)).get();
      if (!chk) throw new CheckPortfolioActionError(404, "Cheque no encontrado.", "CHECK_NOT_FOUND");
      const delivery = await tx.select().from(checkDeliveries)
        .where(and(eq(checkDeliveries.receivedCheckId, id), eq(checkDeliveries.status, "devolucion_pendiente"))).get();
      if (!delivery || chk.status !== "entregado_compania") {
        throw new CheckPortfolioActionError(409, "Este cheque no tiene una devolución pendiente.", "CHECK_NOT_PENDING_RETURN");
      }
      validateCheckStatusTransition("entregado_compania", "en_cartera", { reason: "remittance_reversal" });
      const now = new Date();
      const d = await tx.update(checkDeliveries).set({ status: "devuelto", returnedAt: now, returnedBy: user.id })
        .where(and(eq(checkDeliveries.id, delivery.id), eq(checkDeliveries.status, "devolucion_pendiente")))
        .returning({ id: checkDeliveries.id });
      const r = await tx.update(receivedChecks).set({ status: "en_cartera", deliveredAt: null, updatedAt: now })
        .where(and(eq(receivedChecks.id, id), eq(receivedChecks.status, "entregado_compania")))
        .returning({ id: receivedChecks.id });
      if (d.length !== 1 || r.length !== 1) {
        throw new CheckPortfolioActionError(409, "Este cheque no tiene una devolución pendiente.", "CHECK_NOT_PENDING_RETURN");
      }
    }));
  } catch (e: any) {
    if (e instanceof CheckPortfolioActionError) return c.json({ error: e.message, code: e.code }, e.status as any);
    throw e;
  }
  const [after] = await loadCheckPortfolioRows(db, id);
  return c.json({ group: after!.group, check: after!.item }, 200);
}));

// GET /api/remittances/available-checks — cheques que se pueden entregar en
// una rendición: En cartera (nuevos o históricos ya verificados), de
// cualquier cobro individual o lote. No se filtra por póliza, cuota ni cobro:
// el cheque puede rendir otras cuotas.
app.get("/remittances/available-checks", requireAuth(async (c: any) => {
  const rows = await loadCheckPortfolioRows(db);
  const available = rows
    .filter((r) => r.item.selectableForRemittance)
    .map((r) => ({
      id: r.item.id, checkNumber: r.item.checkNumber, bankName: r.item.bankName, drawerName: r.item.drawerName,
      dueDate: r.item.dueDate, amountCents: r.item.amountCents, origin: r.item.origin, insuredDisplay: r.item.insuredDisplay,
    }))
    .sort((a, b) => a.dueDate.localeCompare(b.dueDate) || a.id - b.id);
  return c.json(available, 200);
}));

// POST /api/cash/check-portfolio/:id/confirm-custody — confirma que un
// cheque histórico "A verificar" está físicamente en la oficina. No cambia
// status ni importes: solo custody_verification/verified_at/verified_by.
app.post("/cash/check-portfolio/:id/confirm-custody", requireAdmin(async (c: any) => {
  const id = Number(c.req.param("id"));
  if (!Number.isInteger(id) || id <= 0) return c.json({ error: "Cheque inválido." }, 400);
  const user = c.get("cajaUser");

  const [row] = await loadCheckPortfolioRows(db, id);
  if (!row) return c.json({ error: "Cheque no encontrado." }, 404);
  if (row.item.originCancelled) {
    return c.json({
      error: "La operación que originó este cheque está anulada. No se puede confirmar en cartera desde acá: revisalo primero.",
      code: "CHECK_ORIGIN_CANCELLED",
    }, 409);
  }
  if (!row.item.canConfirmCustody) {
    return c.json({ error: "Este cheque no está pendiente de verificación.", code: "CHECK_NOT_PENDING_VERIFICATION" }, 409);
  }

  const now = new Date();
  // Condicional: si otro usuario lo confirmó, o el cheque dejó de estar en
  // cartera (p. ej. se anuló su cobro) entre la lectura y acá, no se toca.
  const updated = await db.update(receivedChecks)
    .set({ custodyVerification: "verificado", custodyVerifiedAt: now, custodyVerifiedBy: user.id, updatedAt: now })
    .where(and(
      eq(receivedChecks.id, id),
      eq(receivedChecks.custodyVerification, "pendiente"),
      eq(receivedChecks.status, "en_cartera"),
      // Un cheque marcado fuera de cartera (0039) ya no se confirma desde acá.
      isNull(receivedChecks.outOfPortfolioAt),
    ))
    .returning({ id: receivedChecks.id });
  if (updated.length !== 1) {
    return c.json({ error: "Este cheque no está pendiente de verificación.", code: "CHECK_NOT_PENDING_VERIFICATION" }, 409);
  }

  const [after] = await loadCheckPortfolioRows(db, id);
  return c.json({ group: after!.group, check: after!.item }, 200);
}));

// POST /api/cash/check-portfolio/mark-out-of-portfolio — acción masiva de
// un administrador sobre cheques HISTÓRICOS que siguen "A verificar": los
// marca "Fuera de cartera (histórico)" (migración 0039). Body:
// { checkIds: number[], expectedCount: number } — expectedCount es la
// cantidad que el usuario vio en la confirmación.
//
// Todo o nada: dentro de una transacción (y de la cola de escrituras de
// cheques) se vuelve a leer cada cheque; si alguno ya no está pendiente
// (alguien lo confirmó, se anuló su cobro, se usó, ya estaba marcado o no
// es histórico) se rechaza la operación completa con 409 y no se escribe
// nada. No cambia status ni custody_verification, no crea entregas
// (check_deliveries) ni movimientos de Caja: solo out_of_portfolio_at/by.
const MARK_OUT_OF_PORTFOLIO_MAX = 1000;
app.post("/cash/check-portfolio/mark-out-of-portfolio", requireAdmin(async (c: any) => {
  const body = await c.req.json().catch(() => null);
  const raw = body?.checkIds;
  if (!Array.isArray(raw) || raw.length === 0) {
    return c.json({ error: "Elegí al menos un cheque.", code: "CHECKS_REQUIRED" }, 400);
  }
  const ids = raw.map((v: unknown) => Number(v));
  if (ids.some((id: number) => !Number.isInteger(id) || id <= 0)) {
    return c.json({ error: "Hay un cheque elegido inválido.", code: "CHECK_ID_INVALID" }, 400);
  }
  if (new Set(ids).size !== ids.length) {
    return c.json({ error: "El mismo cheque está elegido dos veces.", code: "CHECK_ID_DUPLICATED" }, 400);
  }
  if (ids.length > MARK_OUT_OF_PORTFOLIO_MAX) {
    return c.json({ error: `Se pueden marcar hasta ${MARK_OUT_OF_PORTFOLIO_MAX} cheques por vez.`, code: "TOO_MANY_CHECKS" }, 400);
  }
  if (body?.expectedCount !== ids.length) {
    return c.json({ error: "La cantidad confirmada no coincide con los cheques elegidos. Volvé a intentar.", code: "COUNT_MISMATCH" }, 400);
  }
  const user = c.get("cajaUser");

  try {
    const moved = await withCheckWriteLock(() => db.transaction(async (tx) => {
      // Relectura dentro de la transacción: misma clasificación que el listado.
      const rows = await loadCheckPortfolioRows(tx, ids);
      const byId = new Map(rows.map((r) => [r.item.id, r.item]));
      const changed = ids.filter((id: number) => !byId.get(id)?.canMarkOutOfPortfolio);
      if (changed.length > 0) {
        throw new CheckPortfolioMarkError(changed);
      }
      const now = new Date();
      // UPDATE condicional (segunda barrera): solo filas que SIGUEN históricas pendientes y sin marcar.
      const updated = await tx.update(receivedChecks)
        .set({ outOfPortfolioAt: now, outOfPortfolioBy: user.id, updatedAt: now })
        .where(and(
          inArray(receivedChecks.id, ids),
          eq(receivedChecks.status, "en_cartera"),
          eq(receivedChecks.custodyVerification, "pendiente"),
          isNull(receivedChecks.outOfPortfolioAt),
        ))
        .returning({ id: receivedChecks.id });
      if (updated.length !== ids.length) {
        const done = new Set(updated.map((u: { id: number }) => u.id));
        throw new CheckPortfolioMarkError(ids.filter((id: number) => !done.has(id)));
      }
      return updated.length;
    }));
    return c.json({ moved }, 200);
  } catch (e: any) {
    if (e instanceof CheckPortfolioMarkError) {
      return c.json({
        error: `${e.changedIds.length} de los ${ids.length} cheques elegidos ya no están pendientes de verificación. No se marcó ninguno: actualizá la lista y volvé a intentar.`,
        code: "CHECKS_NO_LONGER_PENDING",
        changedIds: e.changedIds,
      }, 409);
    }
    throw e;
  }
}));

// GET /api/cash/entries — listar cobros manuales
app.get("/cash/entries", requireAdmin(async (c: any) => {
  const entries = await db.select().from(cashEntries).orderBy(desc(cashEntries.createdAt)).all();
  return c.json(entries);
}));

// POST /api/cash/entries — crear cobro manual
app.post("/cash/entries", requireAdmin(async (c: any) => {
  const body = await c.req.json();
  const sessionId = c.req.header("x-session-id");
  const session = await db.select().from(sessions).where(eq(sessions.id, sessionId)).get();
  const result = await db.insert(cashEntries).values({
    clientName: body.clientName,
    policyNumber: body.policyNumber || null,
    companyName: body.companyName || null,
    amount: Number(body.amount),
    paymentMethod: body.paymentMethod,
    paymentDate: body.paymentDate,
    dueDate: body.dueDate || null,
    notes: body.notes || null,
    rendered: 0,
    createdBy: session?.userId || null,
    createdAt: new Date(),
  }).returning().get();
  return c.json(result, 201);
}));

// PUT /api/cash/entries/:id — editar cobro manual
app.put("/cash/entries/:id", requireAdmin(async (c: any) => {
  const id = Number(c.req.param("id"));
  const body = await c.req.json();
  const result = await db.update(cashEntries).set({
    clientName: body.clientName,
    policyNumber: body.policyNumber || null,
    companyName: body.companyName || null,
    amount: Number(body.amount),
    paymentMethod: body.paymentMethod,
    paymentDate: body.paymentDate,
    dueDate: body.dueDate || null,
    notes: body.notes || null,
  }).where(eq(cashEntries.id, id)).returning().get();
  if (!result) return c.json({ error: "No encontrado" }, 404);
  return c.json(result);
}));

// DELETE /api/cash/entries/:id
app.delete("/cash/entries/:id", requireAdmin(async (c: any) => {
  const id = Number(c.req.param("id"));
  await db.delete(cashEntries).where(eq(cashEntries.id, id));
  return c.json({ ok: true });
}));

// PATCH /api/cash/entries/:id/render — marcar rendido / no rendido
app.patch("/cash/entries/:id/render", requireAdmin(async (c: any) => {
  const id = Number(c.req.param("id"));
  const body = await c.req.json();
  const rendered = body.rendered ? 1 : 0;
  const result = await db.update(cashEntries).set({
    rendered,
    renderedAt: rendered ? new Date() : null,
  }).where(eq(cashEntries.id, id)).returning().get();
  if (!result) return c.json({ error: "No encontrado" }, 404);
  return c.json(result);
}));

// PATCH /api/cash/payments/:id/render — marcar rendido en payment de Cobranzas
app.patch("/cash/payments/:id/render", requireAdmin(async (c: any) => {
  const id = Number(c.req.param("id"));
  const body = await c.req.json();
  const rendered = body.rendered ? 1 : 0;
  // Migración 0034: un hijo de un cobro de contado solo cambia de estado de
  // rendición junto con todo su período, vía POST/DELETE /remittances
  // (source="payment_batch"). Marcarlo suelto dejaría el contado rendido a
  // medias y desincronizado de cash_period_payments.rendered.
  // Migración 0037: solo las cuotas del contado (cash_period_payment_id) —
  // una cuota común de un lote mixto se rinde como cualquier hijo de lote.
  const target = await db.select({ batchId: payments.batchId, cashPeriodPaymentId: payments.cashPeriodPaymentId })
    .from(payments).where(eq(payments.id, id)).get();
  if (!target) return c.json({ error: "No encontrado" }, 404);
  if (target.cashPeriodPaymentId != null) {
    return c.json({
      error: "Este pago es una cuota de un pago de contado: se rinde junto con todo el período desde Rendiciones, nunca por separado.",
      code: "CASH_PERIOD_CHILD_RENDER_FORBIDDEN",
    }, 409);
  }
  const result = await db.update(payments).set({
    rendered,
    renderedAt: rendered ? new Date() : null,
  }).where(eq(payments.id, id)).returning().get();
  if (!result) return c.json({ error: "No encontrado" }, 404);
  return c.json(result);
}));

// GET /api/cash/payments/transferencias — cobros por transferencia_compania con estado de rendición
app.get("/cash/payments/transferencias", requireAdmin(async (c: any) => {
  // Etapa 3B: incluye un payment si tiene AL MENOS un split transferencia_compania
  // (no solo si payments.paymentMethod === "transferencia_compania", que deja
  // afuera a un combinado direct_company, ej. transferencia_compania + link_pago).
  const splitRows = await db.select({
    paymentId: paymentSplits.paymentId, amountCents: paymentSplits.amountCents,
  }).from(paymentSplits).where(eq(paymentSplits.method, "transferencia_compania")).all();
  if (splitRows.length === 0) return c.json([]);

  const portionCentsByPaymentId = new Map<number, number>();
  for (const s of splitRows) {
    portionCentsByPaymentId.set(s.paymentId, (portionCentsByPaymentId.get(s.paymentId) ?? 0) + s.amountCents);
  }
  const paymentIds = [...portionCentsByPaymentId.keys()];

  const rows = await db
    .select({
      id: payments.id,
      policyId: payments.policyId,
      manualPayer: payments.manualPayer,
      manualPolicyNumber: payments.manualPolicyNumber,
      manualCompany: payments.manualCompany,
      amount: payments.amount,
      paymentMethod: payments.paymentMethod,
      paymentDate: payments.paymentDate,
      periodMonth: payments.periodMonth,
      notes: payments.notes,
      status: payments.status,
      rendered: payments.rendered,
      renderedAt: payments.renderedAt,
      insuredName: insureds.name,
      policyNumber: policies.policyNumber,
      companyName: companies.name,
    })
    .from(payments)
    .leftJoin(policies, eq(payments.policyId, policies.id))
    .leftJoin(insureds, eq(policies.insuredId, insureds.id))
    .leftJoin(companies, eq(policies.companyId, companies.id))
    .where(inArray(payments.id, paymentIds))
    .orderBy(desc(payments.paymentDate))
    .all();

  // Ampliación aditiva: `amount` sigue siendo el total del payment
  // (compatibilidad con consumidores existentes, y coincide con la porción
  // en el caso de un solo split); `transferenciaCompaniaAmount` es la
  // porción real de ESTE método — nunca se presenta el total completo del
  // payment como si fuera todo transferencia_compania.
  return c.json(rows.map((r) => ({
    ...r,
    transferenciaCompaniaAmount: (portionCentsByPaymentId.get(r.id) ?? 0) / 100,
  })));
}));

// GET /api/cash/debts — listar adeudados
app.get("/cash/debts", requireAdmin(async (c: any) => {
  const debts = await db.select().from(cashDebts).orderBy(desc(cashDebts.createdAt)).all();
  return c.json(debts);
}));

// POST /api/cash/debts — crear adeudado
app.post("/cash/debts", requireAdmin(async (c: any) => {
  const body = await c.req.json();
  const sessionId = c.req.header("x-session-id");
  const session = await db.select().from(sessions).where(eq(sessions.id, sessionId)).get();
  const result = await db.insert(cashDebts).values({
    clientName: body.clientName,
    policyNumber: body.policyNumber || null,
    companyName: body.companyName || null,
    amount: Number(body.amount),
    dueDate: body.dueDate || null,
    notes: body.notes || null,
    status: "pendiente",
    createdBy: session?.userId || null,
    createdAt: new Date(),
  }).returning().get();
  return c.json(result, 201);
}));

// PUT /api/cash/debts/:id
app.put("/cash/debts/:id", requireAdmin(async (c: any) => {
  const id = Number(c.req.param("id"));
  const body = await c.req.json();
  const result = await db.update(cashDebts).set({
    clientName: body.clientName,
    policyNumber: body.policyNumber || null,
    companyName: body.companyName || null,
    amount: Number(body.amount),
    dueDate: body.dueDate || null,
    notes: body.notes || null,
    status: body.status || "pendiente",
  }).where(eq(cashDebts.id, id)).returning().get();
  if (!result) return c.json({ error: "No encontrado" }, 404);
  return c.json(result);
}));

// DELETE /api/cash/debts/:id
app.delete("/cash/debts/:id", requireAdmin(async (c: any) => {
  const id = Number(c.req.param("id"));
  await db.delete(cashDebts).where(eq(cashDebts.id, id));
  return c.json({ ok: true });
}));

// PATCH /api/cash/debts/:id/status — marcar cobrado
app.patch("/cash/debts/:id/status", requireAdmin(async (c: any) => {
  const id = Number(c.req.param("id"));
  const body = await c.req.json();
  const result = await db.update(cashDebts).set({
    status: body.status,
  }).where(eq(cashDebts.id, id)).returning().get();
  if (!result) return c.json({ error: "No encontrado" }, 404);
  return c.json(result);
}));

// ─── CAJA PROPIA: movimientos propios ────────────────────────────────────────

// GET /api/cash/own-movements
app.get("/cash/own-movements", requireAdmin(async (c: any) => {
  const rows = await db.select().from(ownMoneyMovements)
    .orderBy(desc(ownMoneyMovements.date)).all();
  return c.json(rows);
}));

// POST /api/cash/own-movements
app.post("/cash/own-movements", requireAdmin(async (c: any) => {
  const cajaUser = c.get("cajaUser");
  const body = await c.req.json();

  if (!body.date || !CAJA_DATE_RE.test(body.date) || !cajaIsRealDate(body.date))
    return c.json({ error: "Fecha inválida. Formato esperado: YYYY-MM-DD" }, 400);

  const amount = Number(body.amount);
  if (isNaN(amount) || amount <= 0)
    return c.json({ error: "El monto debe ser mayor a cero" }, 400);

  const type = body.type;
  if (!["aporte", "reintegro"].includes(type))
    return c.json({ error: "type inválido. Valores: aporte | reintegro" }, 400);

  const paymentMethod = body.paymentMethod ?? "efectivo";
  if (!["efectivo", "transferencia"].includes(paymentMethod))
    return c.json({ error: "paymentMethod inválido. Valores: efectivo | transferencia" }, 400);

  const status = body.status ?? "registrado";
  if (!["registrado", "anulado"].includes(status))
    return c.json({ error: "status inválido. Valores: registrado | anulado" }, 400);

  if (type === "reintegro" && status === "registrado") {
    const activos = await db.select().from(ownMoneyMovements)
      .where(eq(ownMoneyMovements.status, "registrado")).all();
    const totalAportes    = activos.filter((m: any) => m.type === "aporte").reduce((s: number, m: any) => s + m.amount, 0);
    const totalReintegros = activos.filter((m: any) => m.type === "reintegro").reduce((s: number, m: any) => s + m.amount, 0);
    if (totalAportes < totalReintegros + amount)
      return c.json({ error: `Saldo insuficiente. Aportes: ${totalAportes.toFixed(2)}, ya reintegrado: ${totalReintegros.toFixed(2)}, disponible: ${(totalAportes - totalReintegros).toFixed(2)}` }, 400);
  }

  const result = await db.insert(ownMoneyMovements).values({
    type,
    date: body.date,
    amount,
    paymentMethod,
    status,
    notes: body.notes || null,
    createdBy: cajaUser?.id ?? null,
  }).returning().get();
  return c.json(result, 201);
}));

// PUT /api/cash/own-movements/:id
app.put("/cash/own-movements/:id", requireAdmin(async (c: any) => {
  const id = Number(c.req.param("id"));
  const body = await c.req.json();

  const existing = await db.select().from(ownMoneyMovements).where(eq(ownMoneyMovements.id, id)).get();
  if (!existing) return c.json({ error: "No encontrado" }, 404);
  if (existing.status === "anulado") return c.json({ error: "No se puede editar un movimiento anulado" }, 400);

  if (!body.date || !CAJA_DATE_RE.test(body.date) || !cajaIsRealDate(body.date))
    return c.json({ error: "Fecha inválida. Formato esperado: YYYY-MM-DD" }, 400);

  const amount = Number(body.amount);
  if (isNaN(amount) || amount <= 0)
    return c.json({ error: "El monto debe ser mayor a cero" }, 400);

  const type = body.type ?? existing.type;
  if (!["aporte", "reintegro"].includes(type))
    return c.json({ error: "type inválido. Valores: aporte | reintegro" }, 400);

  const paymentMethod = body.paymentMethod ?? existing.paymentMethod ?? "efectivo";
  if (!["efectivo", "transferencia"].includes(paymentMethod))
    return c.json({ error: "paymentMethod inválido. Valores: efectivo | transferencia" }, 400);

  const status = body.status ?? existing.status ?? "registrado";
  if (!["registrado", "anulado"].includes(status))
    return c.json({ error: "status inválido. Valores: registrado | anulado" }, 400);

  if (type === "reintegro" && status === "registrado") {
    const activos = await db.select().from(ownMoneyMovements)
      .where(and(eq(ownMoneyMovements.status, "registrado"), ne(ownMoneyMovements.id, id))).all();
    const totalAportes    = activos.filter((m: any) => m.type === "aporte").reduce((s: number, m: any) => s + m.amount, 0);
    const totalReintegros = activos.filter((m: any) => m.type === "reintegro").reduce((s: number, m: any) => s + m.amount, 0);
    if (totalAportes < totalReintegros + amount)
      return c.json({ error: `Saldo insuficiente. Aportes: ${totalAportes.toFixed(2)}, ya reintegrado: ${totalReintegros.toFixed(2)}, disponible: ${(totalAportes - totalReintegros).toFixed(2)}` }, 400);
  }

  const result = await db.update(ownMoneyMovements).set({
    type,
    date: body.date,
    amount,
    paymentMethod,
    status,
    notes: body.notes !== undefined ? (body.notes || null) : existing.notes,
  }).where(eq(ownMoneyMovements.id, id)).returning().get();
  return c.json(result);
}));

// DELETE /api/cash/own-movements/:id — soft-delete
app.delete("/cash/own-movements/:id", requireAdmin(async (c: any) => {
  const id = Number(c.req.param("id"));
  const existing = await db.select().from(ownMoneyMovements).where(eq(ownMoneyMovements.id, id)).get();
  if (!existing) return c.json({ error: "No encontrado" }, 404);
  if (existing.status === "anulado") return c.json({ error: "El movimiento ya está anulado" }, 400);
  await db.update(ownMoneyMovements).set({ status: "anulado" }).where(eq(ownMoneyMovements.id, id));
  return c.json({ ok: true, anulado: true });
}));

// GET /api/cash/summary — resumen completo de caja
// Parámetros opcionales: ?month=YYYY-MM  |  ?from=YYYY-MM-DD&to=YYYY-MM-DD
app.get("/cash/summary", requireAdmin(async (c: any) => {
  // ── Validación de parámetros de período ───────────────────────────────────
  const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
  const DATE_RE  = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;

  // Devuelve true solo si la fecha existe en el calendario (ej. rechaza 2026-02-31)
  function isRealDate(s: string): boolean {
    const [y, m, d] = s.split("-").map(Number) as [number, number, number];
    const dt = new Date(y, m - 1, d);
    return dt.getFullYear() === y && dt.getMonth() === m - 1 && dt.getDate() === d;
  }

  const rawMonth = c.req.query("month");
  const rawFrom  = c.req.query("from");
  const rawTo    = c.req.query("to");

  let periodFrom: string | null = null;
  let periodTo:   string | null = null;

  if (rawMonth) {
    if (!MONTH_RE.test(rawMonth)) {
      return c.json({ error: "Parámetro 'month' inválido. Formato esperado: YYYY-MM (ej. 2025-06)" }, 400);
    }
    const [y, m] = rawMonth.split("-");
    const lastDay = new Date(Number(y), Number(m), 0).getDate();
    periodFrom = `${y}-${m}-01`;
    periodTo   = `${y}-${m}-${String(lastDay).padStart(2, "0")}`;
  } else if (rawFrom || rawTo) {
    if (!rawFrom || !rawTo) {
      return c.json({ error: "Se requieren ambos parámetros 'from' y 'to'" }, 400);
    }
    if (!DATE_RE.test(rawFrom) || !DATE_RE.test(rawTo)) {
      return c.json({ error: "Formato de fecha inválido. Esperado: YYYY-MM-DD (ej. 2025-06-01)" }, 400);
    }
    if (!isRealDate(rawFrom)) {
      return c.json({ error: `La fecha 'from' (${rawFrom}) no existe en el calendario` }, 400);
    }
    if (!isRealDate(rawTo)) {
      return c.json({ error: `La fecha 'to' (${rawTo}) no existe en el calendario` }, 400);
    }
    if (rawFrom > rawTo) {
      return c.json({ error: "'from' debe ser anterior o igual a 'to'" }, 400);
    }
    periodFrom = rawFrom;
    periodTo   = rawTo;
  }

  // ── Consultas principales ─────────────────────────────────────────────────
  // Cobros manuales en cartera (no rendidos)
  const manualInCartera = await db.select().from(cashEntries)
    .where(eq(cashEntries.rendered, 0)).all();

  // Cobros manuales rendidos
  const manualRendered = await db.select().from(cashEntries)
    .where(eq(cashEntries.rendered, 1)).all();

  // Payments de Cobranzas: todos confirmados (no anulados)
  const allPayments = await db.select().from(payments)
    .where(eq(payments.status, "confirmado")).all();

  const paymentsInCartera = allPayments.filter((p: any) => !p.rendered);
  const paymentsRendered = allPayments.filter((p: any) => p.rendered);

  // Etapa 3B: los buckets por método real (efectivo/transferencia/cheque/
  // transferencia_compania/link_pago) deben armarse sumando payment_splits,
  // nunca payments.paymentMethod — que puede valer "combinado" y no
  // representa ningún método real. También se usa para clasificar el grupo
  // (own/direct_company) de cada payment por sus splits reales, en vez de
  // comparar payments.paymentMethod contra la lista de métodos directos.
  const allPaymentIdsForSplits = allPayments.map((p: any) => p.id as number);
  const splitsByPaymentId = new Map<number, { method: string; amountCents: number }[]>();
  if (allPaymentIdsForSplits.length > 0) {
    const splitRowsForCash = await db.select({
      paymentId: paymentSplits.paymentId, method: paymentSplits.method, amountCents: paymentSplits.amountCents,
    }).from(paymentSplits).where(inArray(paymentSplits.paymentId, allPaymentIdsForSplits)).all();
    for (const s of splitRowsForCash) {
      const arr = splitsByPaymentId.get(s.paymentId) ?? [];
      arr.push({ method: s.method, amountCents: s.amountCents });
      splitsByPaymentId.set(s.paymentId, arr);
    }
  }
  const paymentGroupById = new Map<number, SplitGroup>();
  for (const [pid, splits] of splitsByPaymentId) {
    paymentGroupById.set(pid, classifySplitGroup(splits));
  }

  // Adeudados de rendiciones (cuotas rendidas pero asegurado aún no pagó).
  // Mismas columnas que consume buildAdeudadosDetalle (src/lib/payments/
  // caja-summary.ts) — una sola query, sin duplicar la lógica de totalAdeudado.
  const remittanceDebtItems = await db.select({
    id: remittanceItems.id,
    amount: remittanceItems.amount,
    paidAt: remittanceItems.paidAt,
    source: remittanceItems.source,
    sourceId: remittanceItems.sourceId,
    policyNumber: remittanceItems.policyNumber,
    debtorName: remittanceItems.clientName,
    companyName: remittanceItems.companyName,
    debtorStatus: remittanceItems.debtorStatus,
    remittanceDate: remittances.date,
  }).from(remittanceItems)
    .innerJoin(remittances, eq(remittanceItems.remittanceId, remittances.id))
    .where(eq(remittanceItems.debtorStatus, "adeudado"))
    .all();
  const unpaidDebtItems = remittanceDebtItems.filter((i: any) => !i.paidAt);

  // Rendiciones confirmadas — para calcular lo ya rendido por método
  const confirmedRemittances = await db.select().from(remittances)
    .where(eq(remittances.status, "confirmada")).all();

  // Adeudados clásicos (módulo antiguo — por compatibilidad)
  const debtsLegacy = await db.select().from(cashDebts)
    .where(eq(cashDebts.status, "pendiente")).all();

  // ── Adelantos/recuperos de cuotas reales rendidas como adeudadas ──────────
  // Fuente única: remittance_items con source='installment' de rendiciones
  // confirmadas. El ADELANTO (salida de Caja) es CUALQUIER ítem así, sin
  // importar su debtorStatus actual — es un hecho histórico fechado por
  // remittances.date que no se borra cuando la deuda se cobra después (regla
  // de negocio: el adelanto queda visible aunque se recupere). El RECUPERO
  // (ingreso) es el subconjunto ya cerrado (debtorStatus='pagado' con paidAt
  // seteado, ver POST /remittances/items/:id/collect) — su importe YA está
  // contado en totalCobrado/cobradoPeriodo a través del payment real que
  // collect crea (payments.status='confirmado' entra en allPayments/
  // periodPayments sin importar payments.rendered), así que acá es solo un
  // SUBTOTAL informativo: nunca se vuelve a sumar a cajaNeta/totalCobrado/
  // diferencia/cobradoPeriodo.
  const installmentDebtItems = await db.select({
    id: remittanceItems.id,
    amount: remittanceItems.amount,
    debtorStatus: remittanceItems.debtorStatus,
    paidAt: remittanceItems.paidAt,
    sourceId: remittanceItems.sourceId,
    remittanceDate: remittances.date,
  }).from(remittanceItems)
    .innerJoin(remittances, eq(remittanceItems.remittanceId, remittances.id))
    .where(and(eq(remittanceItems.source, "installment"), eq(remittances.status, "confirmada")))
    .all();

  const adelantosAdeudados = installmentDebtItems.reduce((s: number, i: any) => s + i.amount, 0);
  const recuperoItems = installmentDebtItems.filter((i: any) => i.debtorStatus === "pagado" && i.paidAt != null);
  const recuperosAdeudados = recuperoItems.reduce((s: number, i: any) => s + i.amount, 0);

  // ── Cartera pendiente — instrumentos reales (src/lib/payments/caja-summary.ts) ──
  // recargosProntoPago es una categoría separada — el recargo fijo (SURCHARGE_AMOUNT)
  // no es plata cobrada en efectivo/transferencia/cheque, es un cargo
  // administrativo aparte. Nunca se le atribuye a un método.
  const carteraBucket = emptyMoneyBucket();
  const directoCompaniaBucket = emptyDirectCompanyBucket();
  const carteraInconsistencias: CarteraInconsistency[] = [];

  // A. Pagos standalone confirmados y rendered=0 — sus payment_splits reales
  // (nunca payments.paymentMethod, que puede valer "combinado").
  for (const p of paymentsInCartera) {
    if (p.batchId != null) continue; // hijos de batch: se procesan agrupados más abajo
    const splits = splitsByPaymentId.get(p.id) ?? [];
    applyStandalonePaymentToCartera(
      { paymentId: p.id, amountCents: Math.round(p.amount * 100), splits },
      carteraBucket, directoCompaniaBucket, carteraInconsistencias,
    );
  }

  // B/C. Cobros múltiples (payment_batches) — agrupados una sola vez por
  // batch, con sus splits y (si corresponde) received_checks reales.
  const batchIdsInCartera = new Set<number>();
  for (const p of allPayments) if (p.batchId != null) batchIdsInCartera.add(p.batchId);
  // Dinero real recibido + grupo de medios de CADA batch referenciado por
  // algún payment confirmado (rendido o no) — se llena reutilizando
  // batchRows/splitsByBatchId de acá abajo (sin queries extra), para que
  // cobradoPeriodo (Totales del período) nunca sume el importe NOMINAL de
  // los hijos de un batch. Ver sumOwnBatchReceivedCentsForPeriod.
  const batchInfoForPeriodById = new Map<number, { receivedCents: number; splitGroup: SplitGroup }>();
  // Porción REAL capeada (min(real, aplicado)) de CADA batch que ya está
  // rendida — usado por totalCobrado para que rendir (o anular la
  // rendición de) un batch con diferencia (sobrante/faltante/redondeo, o el
  // descuento de un pago de contado) nunca cambie el total histórico: es el
  // mismo cappedTotalCents que ya usa applyBatchToCartera para cartera
  // pendiente, nunca la suma nominal de payments.amount de los hijos
  // rendidos (que para un pago de contado es el nominal completo de cada
  // cuota, mayor al importe contado real). Ver applyBatchToCartera/
  // BatchCarteraResult.
  const batchRenderedRealCentsById = new Map<number, number>();
  if (batchIdsInCartera.size > 0) {
    const batchIdsArr = [...batchIdsInCartera];
    const batchRows = await db.select().from(paymentBatches).where(inArray(paymentBatches.id, batchIdsArr)).all();
    const childRows = await db.select({
      id: payments.id, batchId: payments.batchId, status: payments.status, rendered: payments.rendered, amount: payments.amount,
      cashPeriodPaymentId: payments.cashPeriodPaymentId,
    }).from(payments).where(inArray(payments.batchId, batchIdsArr)).all();
    // Migración 0037: el peso de cada cuota del contado en el prorrateo de
    // lo pendiente es su parte del importe de CONTADO (no su nominal) — si
    // no, rendir primero las cuotas comunes de un lote mixto dejaría en
    // cartera una porción equivocada. Mismo reparto que POST /remittances.
    const cashPeriodWeightByPaymentId = await loadCashPeriodChildCents(
      (childRows as any[]).filter((c) => c.cashPeriodPaymentId != null)
        .map((c) => ({ paymentId: c.id, cashPeriodPaymentId: c.cashPeriodPaymentId, amount: c.amount })),
    );
    const batchSplitRows = await db.select().from(paymentBatchSplits).where(inArray(paymentBatchSplits.batchId, batchIdsArr)).all();
    const batchSplitIdsArr = batchSplitRows.map((s: any) => s.id);
    const batchCheckRows = batchSplitIdsArr.length
      ? await db.select().from(receivedChecks).where(inArray(receivedChecks.batchSplitId, batchSplitIdsArr)).all()
      : [];
    const checksBySplitId = new Map<number, { id: number; amountCents: number }[]>();
    for (const chk of batchCheckRows as any[]) {
      const arr = checksBySplitId.get(chk.batchSplitId) ?? [];
      arr.push({ id: chk.id, amountCents: chk.amountCents });
      checksBySplitId.set(chk.batchSplitId, arr);
    }
    const splitsByBatchId = new Map<number, { method: string; amountCents: number; checks: { id: number; amountCents: number }[] }[]>();
    for (const s of batchSplitRows as any[]) {
      const arr = splitsByBatchId.get(s.batchId) ?? [];
      arr.push({ method: s.method, amountCents: s.amountCents, checks: checksBySplitId.get(s.id) ?? [] });
      splitsByBatchId.set(s.batchId, arr);
    }
    const childrenByBatchId = new Map<number, { paymentId: number; status: string; rendered: number; amountCents: number }[]>();
    for (const c of childRows as any[]) {
      const arr = childrenByBatchId.get(c.batchId) ?? [];
      arr.push({
        paymentId: c.id, status: c.status, rendered: c.rendered,
        amountCents: cashPeriodWeightByPaymentId.get(c.id) ?? Math.round(c.amount * 100),
      });
      childrenByBatchId.set(c.batchId, arr);
    }
    for (const b of batchRows as any[]) {
      const batchForCartera: BatchForCartera = {
        batchId: b.id, status: b.status,
        splits: splitsByBatchId.get(b.id) ?? [],
        children: childrenByBatchId.get(b.id) ?? [],
        // Fase 2C: dinero APLICADO del batch — si difiere de SUM(splits) por
        // un sobrante/faltante resuelto (Fase 2B), applyBatchToCartera nunca
        // cuenta acá más que esto (el sobrante vive en creditoActivoEnCajaCents).
        appliedAmountCents: b.totalReceivedCents,
      };
      const carteraResult = applyBatchToCartera(batchForCartera, carteraBucket, directoCompaniaBucket, carteraInconsistencias);
      batchRenderedRealCentsById.set(b.id, carteraResult.renderedRealCents);

      batchInfoForPeriodById.set(b.id, {
        // receivedAmountCents es NULL solo en filas nunca tocadas por el
        // backfill de la Migración 0030 (no debería ocurrir hoy) — cae a
        // totalReceivedCents, idéntico por invariante histórico.
        receivedCents: b.receivedAmountCents ?? b.totalReceivedCents,
        splitGroup: classifySplitGroup(splitsByBatchId.get(b.id) ?? []),
      });
    }
  }

  // D/E/G. cash_entries: recargo Pronto Pago standalone (nunca el de un hijo
  // de batch, ya incluido en su payment_batch_splits) e ingresos manuales
  // normales por su método real.
  const surchargePaymentIds = manualInCartera
    .filter((e: any) => e.entryType === "pronto_pago_surcharge" && e.paymentId != null)
    .map((e: any) => e.paymentId as number);
  const surchargeParentPayments = surchargePaymentIds.length
    ? await db.select({ id: payments.id, batchId: payments.batchId }).from(payments).where(inArray(payments.id, surchargePaymentIds)).all()
    : [];
  const surchargeParentBatchIdByPaymentId = new Map<number, number | null>(surchargeParentPayments.map((p: any) => [p.id, p.batchId]));

  for (const e of manualInCartera) {
    if (e.entryType === "pronto_pago_surcharge") {
      const parentBatchId = e.paymentId != null ? surchargeParentBatchIdByPaymentId.get(e.paymentId) : null;
      if (parentBatchId != null) continue; // ya incluido en el split del batch — no contar aparte
      applyStandaloneSurchargeToCartera(Math.round(e.amount * 100), carteraBucket);
      continue;
    }
    applyManualCashEntryToCartera(e.paymentMethod as string, Math.round(e.amount * 100), carteraBucket, directoCompaniaBucket);
  }

  const cartera = {
    efectivo: centsToPesos(carteraBucket.efectivoCents),
    transferencia: centsToPesos(carteraBucket.transferenciaCents),
    cheque: centsToPesos(carteraBucket.chequeCents),
    recargosProntoPago: centsToPesos(carteraBucket.recargosProntoPagoCents),
    total: centsToPesos(carteraBucket.totalCents),
  };
  const directoCompania = {
    transferencia_compania: centsToPesos(directoCompaniaBucket.transferenciaCompaniaCents),
    link_pago: centsToPesos(directoCompaniaBucket.linkPagoCents),
    total: centsToPesos(directoCompaniaBucket.totalCents),
  };

  // ── Rendido por método — remittance_allocations con fallback legacy ────────
  // Cada rendición usa una única fuente (nunca paymentBreakdown + allocations
  // + totalPaid al mismo tiempo): allocations si existen (exactas, contra
  // instrumentos reales), paymentBreakdown legacy si no hay ninguna
  // allocation pero la rendición sí tuvo dinero real, o cero si la rendición
  // es nueva y solo tiene deuda/cuotas no cobradas.
  const confirmedRemittanceIds = confirmedRemittances.map((r: any) => r.id as number);

  const remittanceItemsForRendido = confirmedRemittanceIds.length
    ? await db.select({ remittanceId: remittanceItems.remittanceId, source: remittanceItems.source })
        .from(remittanceItems).where(inArray(remittanceItems.remittanceId, confirmedRemittanceIds)).all()
    : [];
  const hasRealMoneyItemsByRemittanceId = new Map<number, boolean>();
  for (const it of remittanceItemsForRendido as any[]) {
    if (it.source === "payment" || it.source === "cash_entry") hasRealMoneyItemsByRemittanceId.set(it.remittanceId, true);
  }

  const allocationsForRendido = confirmedRemittanceIds.length
    ? await db.select().from(remittanceAllocations).where(inArray(remittanceAllocations.remittanceId, confirmedRemittanceIds)).all()
    : [];
  const allocationsByRemittanceId = new Map<number, typeof allocationsForRendido>();
  for (const a of allocationsForRendido as any[]) {
    const arr = allocationsByRemittanceId.get(a.remittanceId) ?? [];
    arr.push(a);
    allocationsByRemittanceId.set(a.remittanceId, arr);
  }

  // Instrumentos reales referenciados por TODAS las allocations, resueltos
  // una sola vez (dedupeados) para todas las rendiciones — nunca resumando
  // las mismas allocations (ver calculateExpectedCollectedCents).
  const distinctAllForRendido = collectDistinctExpectedSources(allocationsForRendido as any[]);
  const expectedPaymentRows = distinctAllForRendido.standalonePaymentIds.length
    ? await db.select({ id: payments.id, amount: payments.amount, cashPeriodPaymentId: payments.cashPeriodPaymentId })
      .from(payments).where(inArray(payments.id, distinctAllForRendido.standalonePaymentIds)).all()
    : [];
  // Migración 0037: una cuota del contado de un lote mixto se rinde por su
  // parte del importe de contado (no por su nominal) — mismo reparto que
  // usó POST /remittances al crear la allocation.
  const expectedCashPeriodCentsById = await loadCashPeriodChildCents(
    (expectedPaymentRows as any[]).filter((p) => p.cashPeriodPaymentId != null)
      .map((p) => ({ paymentId: p.id, cashPeriodPaymentId: p.cashPeriodPaymentId, amount: p.amount })),
  );
  const expectedPaymentAmountCentsById = new Map<number, number>(expectedPaymentRows.map((p: any) => [
    p.id, expectedCashPeriodCentsById.get(p.id) ?? Math.round(p.amount * 100),
  ]));

  // Un lote rendido completo (hoy solo el cobro de contado, source=
  // "payment_batch") se rinde con sus instrumentos REALES
  // (payment_batch_splits/received_checks), así que lo esperado es el dinero
  // real recibido — el mismo criterio que usa POST /remittances al crear la
  // rendición. total_received_cents (aplicado) queda solo como fallback para
  // filas sin received_amount_cents; `??` y no `||`, porque 0 es un valor.
  // Sin esto, un contado con ajuste de redondeo quedaba "inconsistent".
  const expectedBatchRows = distinctAllForRendido.batchIds.length
    ? await db.select({
      id: paymentBatches.id, totalReceivedCents: paymentBatches.totalReceivedCents, receivedAmountCents: paymentBatches.receivedAmountCents,
    }).from(paymentBatches).where(inArray(paymentBatches.id, distinctAllForRendido.batchIds)).all()
    : [];
  const expectedBatchTotalCentsById = new Map<number, number>(
    expectedBatchRows.map((b: any) => [b.id, b.receivedAmountCents ?? b.totalReceivedCents])
  );

  const expectedCashEntryRows = distinctAllForRendido.cashEntryIds.length
    ? await db.select({ id: cashEntries.id, amount: cashEntries.amount, entryType: cashEntries.entryType }).from(cashEntries).where(inArray(cashEntries.id, distinctAllForRendido.cashEntryIds)).all()
    : [];
  const expectedCashEntryAmountCentsById = new Map<number, number>(expectedCashEntryRows.map((e: any) => [e.id, Math.round(e.amount * 100)]));
  const isProntoPagoSurchargeByCashEntryId = new Map<number, boolean>(expectedCashEntryRows.map((e: any) => [e.id, e.entryType === "pronto_pago_surcharge"]));

  const rendidoAcc = emptyRendidoAccumulator();
  const remittanceContributionById = new Map<number, { ownCents: number; directCents: number }>();

  // Rendido por medio de pago (dinero propio): cheques de cartera entregados
  // por rendición, para verificar lo declarado en cheque en el desglose.
  const medioDePagoAcc = emptyMedioDePagoAccumulator();
  const deliveredChequeCentsByRemittanceId = new Map<number, number>();
  if (confirmedRemittanceIds.length) {
    const deliveryRows = await db.select({ remittanceId: checkDeliveries.remittanceId, amountCents: checkDeliveries.amountCents })
      .from(checkDeliveries).where(inArray(checkDeliveries.remittanceId, confirmedRemittanceIds)).all();
    for (const d of deliveryRows as any[]) {
      deliveredChequeCentsByRemittanceId.set(d.remittanceId, (deliveredChequeCentsByRemittanceId.get(d.remittanceId) ?? 0) + d.amountCents);
    }
  }

  for (const r of confirmedRemittances) {
    const allocationsRaw = (allocationsByRemittanceId.get(r.id) ?? []) as any[];
    const allocationsForClassify = allocationsRaw.map((a) => ({
      method: a.method, amountCents: a.amountCents,
      isProntoPagoSurcharge: a.cashEntryId != null ? (isProntoPagoSurchargeByCashEntryId.get(a.cashEntryId) ?? false) : false,
    }));

    let expectedCollectedCents = 0;
    if (allocationsRaw.length > 0) {
      const distinct = collectDistinctExpectedSources(allocationsRaw);
      const sources: CollectedAmountSource[] = [
        ...distinct.standalonePaymentIds.map((id) => ({ kind: "standalone_payment" as const, amountCents: expectedPaymentAmountCentsById.get(id) ?? 0 })),
        ...distinct.batchIds.map((id) => ({ kind: "batch" as const, amountCents: expectedBatchTotalCentsById.get(id) ?? 0 })),
        ...distinct.cashEntryIds.map((id) => ({ kind: "cash_entry" as const, amountCents: expectedCashEntryAmountCentsById.get(id) ?? 0 })),
      ];
      expectedCollectedCents = calculateExpectedCollectedCents(sources);
    }

    const contribution = classifyRemittanceForRendido({
      remittanceId: r.id, date: r.date, allocations: allocationsForClassify,
      expectedCollectedCents, hasRealMoneyItems: hasRealMoneyItemsByRemittanceId.get(r.id) ?? false,
      legacyPaymentBreakdownRaw: r.paymentBreakdown || "{}",
    });
    accumulateRemittanceContribution(contribution, rendidoAcc);
    accumulateMedioDePago(classifyRemittanceMedioDePago({
      contribution, paymentBreakdownRaw: r.paymentBreakdown || "{}",
      deliveredChequeCents: deliveredChequeCentsByRemittanceId.get(r.id) ?? 0,
    }), medioDePagoAcc);
    remittanceContributionById.set(r.id, {
      ownCents: contribution.contributionOwnCents, directCents: contribution.contributionDirectCompaniaCents,
    });
  }

  const rendidoPorMetodo = {
    efectivo: centsToPesos(rendidoAcc.cartera.efectivoCents),
    transferencia: centsToPesos(rendidoAcc.cartera.transferenciaCents),
    cheque: centsToPesos(rendidoAcc.cartera.chequeCents),
    pronto_pago: centsToPesos(rendidoAcc.cartera.recargosProntoPagoCents),
    otros: centsToPesos(rendidoAcc.otrosLegacyCents),
    total: centsToPesos(rendidoAcc.cartera.totalCents + rendidoAcc.otrosLegacyCents),
  };
  // Mismo dinero propio que rendidoPorMetodo.total, repartido según cómo se le
  // pagó a la compañía (ver classifyRemittanceMedioDePago). El recargo Pronto
  // Pago ya está dentro de estos importes: deLosCualesRecargo es informativo.
  const rendidoPorMedioDePago = {
    efectivo: centsToPesos(medioDePagoAcc.byMedioCents.efectivo),
    transferencia: centsToPesos(medioDePagoAcc.byMedioCents.transferencia),
    cheque: centsToPesos(medioDePagoAcc.byMedioCents.cheque),
    sinMedioVerificable: {
      importe: centsToPesos(medioDePagoAcc.sinMedioVerificableCents),
      rendiciones: medioDePagoAcc.sinMedioVerificableCount,
      porMotivo: medioDePagoAcc.sinMedioVerificableByReason,
    },
    deLosCualesRecargo: centsToPesos(medioDePagoAcc.recargoCents),
    total: centsToPesos(medioDePagoAcc.totalCents),
  };
  const rendidoDirectoCompania = {
    transferencia_compania: centsToPesos(rendidoAcc.directoCompania.transferenciaCompaniaCents),
    link_pago: centsToPesos(rendidoAcc.directoCompania.linkPagoCents),
    total: centsToPesos(rendidoAcc.directoCompania.totalCents),
  };
  const allocationsModel = {
    remittancesLegacyCount: rendidoAcc.remittancesLegacyCount,
    remittancesCompleteCount: rendidoAcc.remittancesCompleteCount,
    remittancesZeroCollectedCount: rendidoAcc.remittancesZeroCollectedCount,
    inconsistencias: rendidoAcc.inconsistencias,
    legacyUnknownMethods: rendidoAcc.legacyUnknownMethods,
  };

  // Total cobrado histórico (en cartera pendiente + ya rendido, propio y
  // directo compañía). ANTES sumaba manualRendered/paymentsRendered en
  // crudo (payments.amount, cash_entries.amount) para TODO pago
  // rendered=1 — asume que el importe guardado en la fila siempre es dinero
  // real, lo cual es cierto para un cash_entry, un pago standalone (un solo
  // split, validado exacto) o un pago nacido rendido de POST
  // /remittances/items/:id/collect (importe = el de la cuota real que
  // cierra), pero FALSO para un hijo de payment_batches: guarda el importe
  // NOMINAL de su cuota (trazabilidad hacia la compañía), nunca la porción
  // real de dinero del batch — diverge en un pago de contado por período
  // (descuento comercial, Migración 0034), un sobrante/faltante resuelto, o
  // un ajuste por redondeo. Con la fórmula vieja, un pago de contado de
  // $380.000 que cancela $400.000 nominales pasaba de mostrar $380.000
  // (mientras está en cartera, capeado correctamente) a $400.000 en cuanto
  // se rendía (paymentsRendered sumaba el nominal de sus 4 hijos) — mismo
  // problema para cualquier lote normal con faltante rendido por cuota
  // (rinde el nominal de la cuota, más que lo realmente capeado en cartera
  // mientras estuvo pendiente).
  //
  // No se puede resolver sumando rendidoPorMetodo/rendidoDirectoCompania en
  // vez de paymentsRendered: esas cifras vienen de remittance_allocations
  // (instrumentos reales de UNA rendición), y un pago nacido de /collect
  // NUNCA tiene sus propias allocations (cierra una deuda ya rendida antes,
  // sin crear una rendición nueva) — sumarlas en vez de paymentsRendered
  // dejaría afuera exactamente esa plata (ver test "recupero" de
  // adeudadas). La solución correcta separa standalone (paymentsRendered
  // sin batchId, dinero real por construcción, se suma tal cual) de hijos
  // de batch (nunca su nominal — la porción REAL ya capeada de ESE batch,
  // batchRenderedRealCentsById, contada UNA sola vez por batch aunque tenga
  // varios hijos rendidos — mismo cappedTotalCents que ya usa
  // applyBatchToCartera para cartera pendiente, así que rendir o anular la
  // rendición de un batch nunca mueve el total, solo lo traslada de cartera
  // a rendido).
  const standaloneRenderedCents = (paymentsRendered as any[])
    .filter((p) => p.batchId == null)
    .reduce((s, p) => s + Math.round((p.amount || 0) * 100), 0);
  const renderedBatchIds = new Set(
    (paymentsRendered as any[]).filter((p) => p.batchId != null).map((p) => p.batchId as number)
  );
  let batchRenderedCentsForTotal = 0;
  for (const batchId of renderedBatchIds) {
    batchRenderedCentsForTotal += batchRenderedRealCentsById.get(batchId) ?? 0;
  }
  // El recargo Pronto Pago de un hijo de lote, una vez rendido (canal
  // pronto_pago), queda como cash_entry rendered=1 — pero ya está dentro de
  // batchRenderedRealCentsById (dinero real del lote = base + recargo):
  // sumarlo de nuevo acá lo contaba dos veces. Ver filterCashEntriesForCobrado.
  const renderedSurchargePaymentIds = [...new Set((manualRendered as any[])
    .filter((e) => e.entryType === "pronto_pago_surcharge" && e.paymentId != null)
    .map((e) => e.paymentId as number))];
  const renderedSurchargeParents = renderedSurchargePaymentIds.length
    ? await db.select({ id: payments.id, batchId: payments.batchId }).from(payments).where(inArray(payments.id, renderedSurchargePaymentIds)).all()
    : [];
  const manualRenderedForCobrado = filterCashEntriesForCobrado(
    manualRendered as any[],
    new Map<number, number | null>(renderedSurchargeParents.map((p: any) => [p.id, p.batchId])),
  );
  const totalCobrado = cartera.total + directoCompania.total +
    manualRenderedForCobrado.reduce((s: number, e: any) => s + e.amount, 0) +
    centsToPesos(standaloneRenderedCents + batchRenderedCentsForTotal);

  // Total adeudado = adeudados de rendiciones sin pagar + legacy
  const totalAdeudadoRendiciones = unpaidDebtItems.reduce((s: number, i: any) => s + i.amount, 0);
  const totalAdeudadoLegacy = debtsLegacy.reduce((s: number, d: any) => s + d.amount, 0);
  const totalAdeudado = totalAdeudadoRendiciones + totalAdeudadoLegacy;

  // Detalle fila por fila de esos mismos adeudados (mismas filas de arriba,
  // sin re-consultar ni recalcular el total — ver buildAdeudadosDetalle).
  const adeudadosDetalle = buildAdeudadosDetalle(unpaidDebtItems, debtsLegacy);
  try {
    assertAdeudadosDetalleMatchesTotal(adeudadosDetalle, totalAdeudado);
  } catch (e) {
    if (e instanceof AdeudadosSumMismatchError) {
      return c.json({ error: e.message }, 500);
    }
    throw e;
  }

  // Gastos registrados (excluye anulados)
  const allExpenses = await db.select().from(cashExpenses).all();
  const totalGastos = allExpenses.filter((e: any) => e.status !== "anulado").reduce((s: number, e: any) => s + e.amount, 0);

  // Movimientos propios registrados (aportes y reintegros)
  const ownMovements = await db.select().from(ownMoneyMovements)
    .where(eq(ownMoneyMovements.status, "registrado")).all();

  // Mes y año actuales
  const now = new Date();
  const currentMonth = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
  const currentYear = String(now.getFullYear());

  // Comisiones
  const allCommissions = await db
    .select({ id: commissionEntries.id, date: commissionEntries.date, amount: commissionEntries.amount, companyId: commissionEntries.companyId, companyName: companies.name, notes: commissionEntries.notes, status: commissionEntries.status, createdAt: commissionEntries.createdAt })
    .from(commissionEntries)
    .leftJoin(companies, eq(commissionEntries.companyId, companies.id))
    .orderBy(desc(commissionEntries.date))
    .all();
  const comisionesMes = allCommissions
    .filter((c: any) => c.status !== "anulado" && c.date && c.date.startsWith(currentMonth))
    .reduce((s: number, c: any) => s + c.amount, 0);
  const comisionesAnio = allCommissions
    .filter((c: any) => c.status !== "anulado" && c.date && c.date.startsWith(currentYear))
    .reduce((s: number, c: any) => s + c.amount, 0);

  // IVA
  const allIva = await db
    .select({ id: ivaEntries.id, date: ivaEntries.date, amount: ivaEntries.amount, companyId: ivaEntries.companyId, companyName: companies.name, notes: ivaEntries.notes, createdAt: ivaEntries.createdAt })
    .from(ivaEntries)
    .leftJoin(companies, eq(ivaEntries.companyId, companies.id))
    .orderBy(desc(ivaEntries.date))
    .all();
  const ivaMes = allIva
    .filter((i: any) => i.date && i.date.startsWith(currentMonth))
    .reduce((s: number, i: any) => s + i.amount, 0);
  const ivaAnio = allIva
    .filter((i: any) => i.date && i.date.startsWith(currentYear))
    .reduce((s: number, i: any) => s + i.amount, 0);

  // Gastos del mes (excluye anulados)
  const gastosMes = allExpenses
    .filter((e: any) => e.status !== "anulado" && e.date && e.date.startsWith(currentMonth))
    .reduce((s: number, e: any) => s + e.amount, 0);

  // Ganancia neta del mes = comisiones del mes - gastos del mes
  const gananciaNeta = comisionesMes - gastosMes;

  // ── Fase 2C: cuenta corriente de asegurados (sobrantes/faltantes) ─────────
  // Fuente única: insured_account_movements (Migración 0030) — nunca se
  // mezcla con cash_debts/Adeudados/remittance_items (Regla 6 del pedido).
  const accountMovementRows = await db.select({
    id: insuredAccountMovements.id,
    insuredId: insuredAccountMovements.insuredId,
    type: insuredAccountMovements.type,
    signedAmountCents: insuredAccountMovements.signedAmountCents,
    status: insuredAccountMovements.status,
    relatedPaymentId: insuredAccountMovements.relatedPaymentId,
    originBatchId: insuredAccountMovements.originBatchId,
  }).from(insuredAccountMovements).all();

  // ── Ajustes por redondeo (payment_amount_adjustments) ───────────────────
  // Deliberadamente AJENA a cuentaCorriente de abajo — esta tabla no tiene
  // insuredId. Solo soporta origen por lote hoy (paymentBatchId — ningún
  // endpoint escribe todavía con paymentId, ver POST /payments standalone).
  const roundingAdjustmentRowsRaw = await db.select({
    id: paymentAmountAdjustments.id,
    paymentBatchId: paymentAmountAdjustments.paymentBatchId,
    amountCents: paymentAmountAdjustments.amountCents,
  }).from(paymentAmountAdjustments).where(isNotNull(paymentAmountAdjustments.paymentBatchId)).all();

  // Etapa 1B-3-D: partición legacy/titular + los 6 totales de Caja que
  // dependen de insured_account_movements/payment_amount_adjustments, en UNA
  // sola función testeada de punta a punta (account-holder-funding-caja-
  // loader.ts) — un batch con accountHolderInsuredId != null usa los MISMOS
  // types (aplicacion_saldo_favor/saldo_deudor/saldo_a_favor) que el modelo
  // legacy "sobrantes/faltantes" pero con semántica distinta (un movimiento
  // puede financiar varios destinos que se rinden en momentos distintos,
  // nunca 1:1 con relatedPaymentId; el redondeo titular es SIEMPRE un gasto
  // absorbido por la oficina, nunca un sobrante real) — sin esta partición,
  // sumar ambos modelos con la misma fórmula sería doble conteo. Cuando no
  // hay ningún batch titular, produce EXACTAMENTE los mismos 4 números que
  // el cálculo legacy anterior (Caja legacy no cambia).
  const cajaMovementTotals = await loadAccountMovementCajaTotals(db, {
    movements: accountMovementRows as any,
    adjustments: roundingAdjustmentRowsRaw as any,
  });
  const { creditoActivoEnCajaCents, creditoRegularizadoCents, cobrosSaldoDeudorCents, roundingAdjustmentCreditCents } = cajaMovementTotals;

  // cuentaCorriente (informativo, panel de saldos del asegurado) sigue
  // siendo GLOBAL — un único ledger por asegurado, mezcla legacy y titular a
  // propósito (no es una cifra de Caja, ver comentario de
  // account-holder-funding-caja-loader.ts). Solo las 3 cifras DE CAJA de
  // abajo (creditoActivoEnCaja/creditoRegularizado/cobrosSaldoDeudor)
  // necesitan la partición, ya resuelta arriba.
  const insuredBalances = summarizeInsuredAccountBalances(accountMovementRows as any);

  const cuentaCorriente = {
    saldosAFavorPendientes: centsToPesos(insuredBalances.saldosAFavorPendientesCents),
    saldosDeudoresPendientes: centsToPesos(insuredBalances.saldosDeudoresPendientesCents),
    creditoActivoEnCaja: centsToPesos(creditoActivoEnCajaCents),
    creditoRegularizado: centsToPesos(creditoRegularizadoCents),
    cobrosSaldoDeudor: centsToPesos(cobrosSaldoDeudorCents),
    byInsured: insuredBalances.byInsured.map((b) => ({ insuredId: b.insuredId, balance: centsToPesos(b.balanceCents) })),
  };

  // ── Caja propia — histórico ───────────────────────────────────────────────
  const cpComisiones  = allCommissions.filter((c: any) => c.status !== "anulado").reduce((s: number, c: any) => s + c.amount, 0);
  const cpAportes     = ownMovements.filter((m: any) => m.type === "aporte").reduce((s: number, m: any) => s + m.amount, 0);
  const cpReintegros  = ownMovements.filter((m: any) => m.type === "reintegro").reduce((s: number, m: any) => s + m.amount, 0);
  const cpGastosOp    = allExpenses.filter((e: any) => e.type === "gasto_operativo" && e.status !== "anulado").reduce((s: number, e: any) => s + e.amount, 0);
  const cpSueldos     = allExpenses.filter((e: any) => e.type === "sueldo" && e.status !== "anulado").reduce((s: number, e: any) => s + e.amount, 0);
  const cpResultadoOp = cpComisiones - cpGastosOp - cpSueldos;
  const cpSaldoPropio = cpComisiones + cpAportes - cpGastosOp - cpSueldos - cpReintegros;
  const cpAportesPend = cpAportes - cpReintegros;

  // Pendiente de rendir actual: lo cobrado en cuentas propias que aún no fue rendido.
  // cajaNeta = cartera.total (ítems no rendidos, métodos propios) + cuenta
  // corriente de asegurados (Fase 2C — ver calculateCajaNetaTotalCents):
  // sobrante todavía activo/no consumido, su reclasificación por ajuste
  // manual (se cancelan entre sí, nunca mueven el total) y cobros reales de
  // saldo deudor. Nunca se resta cuentaCorriente.saldosAFavorPendientes ni se
  // suma saldosDeudoresPendientes acá — son puramente informativos.
  // No se resta rendidoPorMetodo porque cartera ya excluye ítems rendidos (rendered=0).
  const cajaEfectivo = cartera.efectivo;
  const cajaTransferencia = cartera.transferencia;
  const cajaCheque = cartera.cheque;
  const cajaRecargosProntoPago = cartera.recargosProntoPago;
  // Etapa 1B-3-D: saldo deudor/redondeo titulares SOLO impactan Caja cuando
  // su destino ya se rindió (gasto real reconocido en ese momento, ver
  // account-holder-funding-caja.ts) — nunca mientras están pendientes. A
  // diferencia de creditoActivoEnCajaCents (que ya absorbió su porción
  // titular arriba, mismo signo que el resto de esa fórmula),
  // debtRenderedExpenseCents/roundingRenderedExpenseCents son SIEMPRE una
  // salida de Caja — se restan directo, en centavos, antes de convertir a
  // pesos (calculateCajaNetaTotalCents no los conoce; ningún otro término de
  // esa fórmula tiene esta polaridad "siempre resta").
  const cajaNeta = centsToPesos(
    calculateCajaNetaTotalCents({
      carteraTotalCents: carteraBucket.totalCents,
      creditoActivoEnCajaCents,
      creditoRegularizadoCents,
      cobrosSaldoDeudorCents,
      roundingAdjustmentCreditCents,
    }) - cajaMovementTotals.titularDebtExpenseCents - cajaMovementTotals.titularRoundingExpenseCents
  ); // Pendiente de rendir actual + cuenta corriente de asegurados + ajustes de redondeo + financiación con titular (créditos ya netos arriba, deuda/redondeo titulares restados acá)

  // Diferencia de caja/cartera = pendiente total de rendir (cajaNeta) menos
  // adeudados. Los gastos NO se restan acá — son un movimiento de Caja
  // propia (ver cpResultadoOp/cpSaldoPropio más abajo), no parte de la
  // cartera pendiente de rendir del asegurado (hotfix: restarlos generaba
  // una diferencia negativa incorrecta que no reflejaba ningún faltante
  // real de cartera).
  const diferencia = cajaNeta - totalAdeudado;

  // ── Totales del período (solo si se recibieron parámetros válidos) ─────────
  let cobradoPeriodo = 0;
  let rendidoPeriodo = 0;
  let gastosPeriodo  = 0;
  let adelantosAdeudadosPeriodo = 0;
  let recuperosAdeudadosPeriodo = 0;
  let cpPComisiones  = 0;
  let cpPAportes     = 0;
  let cpPReintegros  = 0;
  let cpPGastosOp    = 0;
  let cpPSueldos     = 0;

  if (periodFrom && periodTo) {
    const DIRECTO_COMPANIA_LOCAL = ["transferencia_compania", "link_pago"];

    // Payments standalone (batchId null) confirmados, grupo propio, dentro
    // del período. Se clasifica por los splits reales (paymentGroupById), no
    // por payments.paymentMethod — un combinado "combinado" con splits
    // direct_company no matchea contra DIRECTO_COMPANIA_LOCAL por string y
    // quedaría mal incluido acá si se comparara el paymentMethod crudo.
    // payments.amount de un standalone SIEMPRE es dinero real (un solo split,
    // validado exacto en POST /payments) — a diferencia de un hijo de batch,
    // ver comentario de periodBatchesForCobrado más abajo.
    const periodStandalonePayments = allPayments.filter((p: any) =>
      p.status === "confirmado" && p.batchId == null &&
      paymentGroupById.get(p.id) !== "direct_company" &&
      p.paymentDate >= periodFrom! && p.paymentDate <= periodTo!
    );

    // Hijos de batch dentro del período, agrupados por batch UNA sola vez —
    // nunca sumando payments.amount de cada hijo (el importe NOMINAL de su
    // cuota, no el dinero real recibido por el batch: difiere en un pago de
    // contado por período, un sobrante/faltante resuelto, o un ajuste por
    // redondeo). Ver sumOwnBatchReceivedCentsForPeriod/batchInfoForPeriodById.
    const periodBatchIds = new Set<number>();
    for (const p of allPayments as any[]) {
      if (p.status === "confirmado" && p.batchId != null &&
          p.paymentDate >= periodFrom! && p.paymentDate <= periodTo!) {
        periodBatchIds.add(p.batchId);
      }
    }
    const periodBatchesForCobrado: PeriodBatchForCobrado[] = [];
    for (const batchId of periodBatchIds) {
      const info = batchInfoForPeriodById.get(batchId);
      if (info) periodBatchesForCobrado.push({ batchId, receivedCents: info.receivedCents, splitGroup: info.splitGroup });
    }

    // Cash entries (rendidos + no rendidos), métodos propios, dentro del período.
    // Sin las anuladas ni el recargo Pronto Pago de un hijo de lote (ya está
    // dentro del dinero real del lote) — ver filterCashEntriesForCobrado.
    const allManual = [...manualInCartera, ...manualRendered];
    const periodEntriesRaw = allManual.filter((e: any) =>
      !DIRECTO_COMPANIA_LOCAL.includes(e.paymentMethod as string) &&
      e.paymentDate >= periodFrom! && e.paymentDate <= periodTo!
    );
    const periodSurchargePaymentIds = [...new Set(periodEntriesRaw
      .filter((e: any) => e.entryType === "pronto_pago_surcharge" && e.paymentId != null)
      .map((e: any) => e.paymentId as number))];
    const periodSurchargeParents = periodSurchargePaymentIds.length
      ? await db.select({ id: payments.id, batchId: payments.batchId }).from(payments).where(inArray(payments.id, periodSurchargePaymentIds)).all()
      : [];
    const periodEntries = filterCashEntriesForCobrado(
      periodEntriesRaw as any[],
      new Map<number, number | null>(periodSurchargeParents.map((p: any) => [p.id, p.batchId])),
    );

    cobradoPeriodo =
      periodStandalonePayments.reduce((s: number, p: any) => s + (p.amount || 0), 0) +
      centsToPesos(sumOwnBatchReceivedCentsForPeriod(periodBatchesForCobrado)) +
      periodEntries.reduce((s: number, e: any) => s + (e.amount || 0), 0);

    // Rendiciones confirmadas cuya fecha cae en el período — misma fuente
    // única por rendición que rendidoPorMetodo (nunca totalPaid).
    rendidoPeriodo = confirmedRemittances
      .filter((r: any) => r.date >= periodFrom! && r.date <= periodTo!)
      .reduce((s: number, r: any) => {
        const c = remittanceContributionById.get(r.id);
        return s + (c ? centsToPesos(c.ownCents + c.directCents) : 0);
      }, 0);

    // Gastos del período (sin anulados, igual que totalGastos/gastosMes)
    gastosPeriodo = allExpenses
      .filter((e: any) => isExpenseCountedInPeriod(e) && e.date >= periodFrom! && e.date <= periodTo!)
      .reduce((s: number, e: any) => s + (e.amount || 0), 0);

    // Adelanto del período: fechado por remittances.date (cuándo Curini puso
    // la plata), nunca por remittance_items.paidAt (eso es la fecha en la
    // que la deuda se cerró, no en la que salió el adelanto).
    adelantosAdeudadosPeriodo = installmentDebtItems
      .filter((i: any) => i.remittanceDate >= periodFrom! && i.remittanceDate <= periodTo!)
      .reduce((s: number, i: any) => s + i.amount, 0);

    // Recupero del período: fechado por payments.paymentDate (el cobro real
    // posterior a través de POST /remittances/items/:id/collect), nunca por
    // remittance_items.paidAt — paidAt solo cierra la deuda, no es una fecha
    // de movimiento de Caja (regla de negocio explícita: "si paidAt se usa
    // solo para cerrar deuda, no usarlo para sumar ingreso si ya existe
    // paymentDate"). Este importe YA está adentro de cobradoPeriodo (allPayments
    // no filtra por rendered) — acá se recalcula aparte solo para exponerlo
    // como subtotal informativo, JAMÁS se suma de nuevo a cobradoPeriodo/flujoNeto.
    const recuperoInstallmentIds = recuperoItems
      .map((i: any) => i.sourceId)
      .filter((sid: any): sid is number => sid != null);
    if (recuperoInstallmentIds.length > 0) {
      const recoveryPaymentRows = await db.select({
        installmentId: payments.installmentId, amount: payments.amount, paymentDate: payments.paymentDate,
      }).from(payments)
        .where(and(inArray(payments.installmentId, recuperoInstallmentIds), eq(payments.status, "confirmado")))
        .all();
      recuperosAdeudadosPeriodo = recoveryPaymentRows
        .filter((p: any) => (p.paymentDate as string) >= periodFrom! && (p.paymentDate as string) <= periodTo!)
        .reduce((s: number, p: any) => s + p.amount, 0);
    }

    // Caja propia del período
    cpPComisiones = allCommissions.filter((c: any) => c.status !== "anulado" && c.date >= periodFrom! && c.date <= periodTo!).reduce((s: number, c: any) => s + c.amount, 0);
    cpPAportes    = ownMovements.filter((m: any) => m.type === "aporte" && m.date >= periodFrom! && m.date <= periodTo!).reduce((s: number, m: any) => s + m.amount, 0);
    cpPReintegros = ownMovements.filter((m: any) => m.type === "reintegro" && m.date >= periodFrom! && m.date <= periodTo!).reduce((s: number, m: any) => s + m.amount, 0);
    cpPGastosOp   = allExpenses.filter((e: any) => e.type === "gasto_operativo" && e.status !== "anulado" && e.date >= periodFrom! && e.date <= periodTo!).reduce((s: number, e: any) => s + e.amount, 0);
    cpPSueldos    = allExpenses.filter((e: any) => e.type === "sueldo" && e.status !== "anulado" && e.date >= periodFrom! && e.date <= periodTo!).reduce((s: number, e: any) => s + e.amount, 0);
  }

  return c.json({
    cartera,
    directoCompania,
    // Neto en caja después de rendiciones
    cajaNeta: {
      efectivo: Math.max(0, cajaEfectivo),
      transferencia: Math.max(0, cajaTransferencia),
      cheque: Math.max(0, cajaCheque),
      recargosProntoPago: Math.max(0, cajaRecargosProntoPago),
      total: cajaNeta,
    },
    rendidoPorMetodo,
    rendidoPorMedioDePago,
    rendidoDirectoCompania,
    allocationsModel,
    carteraInconsistencias,
    totalRendiciones: confirmedRemittances.length,
    totalCobrado,
    totalRendido: rendidoPorMetodo.total + rendidoDirectoCompania.total,
    totalAdeudado,
    totalAdeudadoRendiciones,
    totalAdeudadoLegacy,
    // Histórico completo (todas las rendiciones confirmadas) de cuotas
    // reales rendidas como adeudadas — ver query de installmentDebtItems más
    // arriba. adelantosAdeudados NUNCA baja cuando una deuda se cobra (queda
    // como hecho histórico); recuperosAdeudados es un subtotal informativo ya
    // incluido en totalCobrado, no se resta de cajaNeta/diferencia acá.
    adelantosAdeudados,
    recuperosAdeudados,
    adeudadosDetalle,
    totalGastos,
    gastosMes,
    diferencia,
    // Fase 2C: cuenta corriente de asegurados (sobrantes/faltantes) — nunca
    // se mezcla con adeudadosDetalle/totalAdeudado (Regla 6 del pedido).
    cuentaCorriente,
    comisiones: {
      totalMes: comisionesMes,
      totalAnio: comisionesAnio,
    },
    iva: {
      totalMes: ivaMes,
      totalAnio: ivaAnio,
    },
    gananciaNeta,
    counts: {
      manualInCartera: manualInCartera.length,
      manualRendered: manualRendered.length,
      paymentsInCartera: paymentsInCartera.length,
      paymentsRendered: paymentsRendered.length,
      debts: debtsLegacy.length,
      adeudadosRendiciones: unpaidDebtItems.length,
      gastos: allExpenses.length,
      comisiones: allCommissions.length,
      iva: allIva.length,
    },
    // Totales del período solicitado (null si no se pasaron parámetros).
    // adelantosAdeudados: salida real de Caja del período (fechada por
    // remittances.date) — se resta en flujoNeto porque es plata que salió y
    // ningún otro campo del período la contaba hasta ahora. recuperosAdeudados
    // es informativo: ya está adentro de `cobrado` (payments.rendered no
    // filtra ahí), así que NO se suma de nuevo en flujoNeto — solo se expone
    // para poder mostrar cuánto de `cobrado` es recuperación de adeudadas.
    periodo: periodFrom && periodTo ? {
      from:       periodFrom,
      to:         periodTo,
      cobrado:    cobradoPeriodo,
      rendido:    rendidoPeriodo,
      gastos:     gastosPeriodo,
      adelantosAdeudados: adelantosAdeudadosPeriodo,
      recuperosAdeudados: recuperosAdeudadosPeriodo,
      flujoNeto:  cobradoPeriodo - rendidoPeriodo - gastosPeriodo - adelantosAdeudadosPeriodo,
    } : null,
    cajaPropia: {
      historico: {
        comisiones:        cpComisiones,
        aportes:           cpAportes,
        reintegros:        cpReintegros,
        gastosOperativos:  cpGastosOp,
        sueldos:           cpSueldos,
        resultadoOperativo: cpResultadoOp,
        saldoPropio:       cpSaldoPropio,
        aportesPendientes: cpAportesPend,
      },
      periodo: periodFrom && periodTo ? {
        from:               periodFrom,
        to:                 periodTo,
        comisiones:         cpPComisiones,
        aportes:            cpPAportes,
        reintegros:         cpPReintegros,
        gastosOperativos:   cpPGastosOp,
        sueldos:            cpPSueldos,
        resultadoOperativo: cpPComisiones - cpPGastosOp - cpPSueldos,
        flujoPropio:        cpPComisiones + cpPAportes - cpPGastosOp - cpPSueldos - cpPReintegros,
      } : null,
    },
  });
}));

// GET /api/cash/payments — payments de Cobranzas para Caja (con datos enriquecidos)
app.get("/cash/payments", requireAdmin(async (c: any) => {
  const allPayments = await db
    .select({
      id: payments.id,
      policyId: payments.policyId,
      // Para que Caja oculte los hijos de un contado (Migración 0034) y lo
      // muestre como una sola fila, igual que GET /remittances/pending.
      batchId: payments.batchId,
      manualPayer: payments.manualPayer,
      manualPolicyNumber: payments.manualPolicyNumber,
      manualCompany: payments.manualCompany,
      amount: payments.amount,
      paymentMethod: payments.paymentMethod,
      paymentDate: payments.paymentDate,
      periodMonth: payments.periodMonth,
      notes: payments.notes,
      status: payments.status,
      rendered: payments.rendered,
      renderedAt: payments.renderedAt,
      createdAt: payments.createdAt,
      insuredName: insureds.name,
      policyNumber: policies.policyNumber,
      companyName: companies.name,
    })
    .from(payments)
    .leftJoin(policies, eq(payments.policyId, policies.id))
    .leftJoin(insureds, eq(policies.insuredId, insureds.id))
    .leftJoin(companies, eq(policies.companyId, companies.id))
    .where(eq(payments.status, "confirmado"))
    .orderBy(desc(payments.createdAt))
    .all();
  return c.json(allPayments);
}));

// GET /api/cash/stats — estadísticas históricas por mes
app.get("/cash/stats", requireAdmin(async (c: any) => {
  // Todos los cobros manuales
  const allEntries = await db.select().from(cashEntries).all();
  // Todos los payments confirmados
  const allPays = await db.select().from(payments).where(eq(payments.status, "confirmado")).all();

  // Agrupar por mes "YYYY-MM"
  const monthMap: Record<string, { cobrado: number; rendido: number }> = {};

  // Agrupa por mes calendario Argentina — paymentDate (texto "YYYY-MM-DD")
  // o, si falta, createdAt (timestamp real) vía resolveArgentinaMonthKey.
  // Antes usaba getFullYear()/getMonth() sobre new Date(...) (hora local
  // del proceso, no de Argentina) — mismo patrón de bug que la rendición
  // #115, aplicado a mes en vez de día. Ver lib/dates/argentina-date.ts.
  for (const e of allEntries) {
    const m = resolveArgentinaMonthKey(e.paymentDate || e.createdAt);
    if (!m) continue;
    if (!monthMap[m]) monthMap[m] = { cobrado: 0, rendido: 0 };
    monthMap[m].cobrado += e.amount;
    if (e.rendered) monthMap[m].rendido += e.amount;
  }

  for (const p of allPays) {
    const m = resolveArgentinaMonthKey(p.paymentDate || p.createdAt);
    if (!m) continue;
    if (!monthMap[m]) monthMap[m] = { cobrado: 0, rendido: 0 };
    monthMap[m].cobrado += p.amount;
    if ((p as any).rendered) monthMap[m].rendido += p.amount;
  }

  // Ordenar por mes y calcular acumulado
  const sorted = Object.entries(monthMap)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([mes, v]) => ({ mes, ...v }));

  let acumuladoCobrado = 0;
  let acumuladoRendido = 0;
  const result = sorted.map((row) => {
    acumuladoCobrado += row.cobrado;
    acumuladoRendido += row.rendido;
    return { ...row, acumuladoCobrado, acumuladoRendido };
  });

  return c.json(result);
}));

// ─── RENDICIONES ─────────────────────────────────────────────────────────────

// GET /api/remittances — listar rendiciones con totales
app.get("/remittances", requireAuth(async (c: any) => {
  const all = await db.select().from(remittances).orderBy(desc(remittances.date)).all();
  // Cheques de cartera entregados en cada rendición (Etapa 2, bloque 2).
  const deliveredRows = all.length > 0
    ? await db.select({ delivery: checkDeliveries, check: receivedChecks }).from(checkDeliveries)
      .innerJoin(receivedChecks, eq(checkDeliveries.receivedCheckId, receivedChecks.id))
      .where(inArray(checkDeliveries.remittanceId, all.map((r: any) => r.id))).all()
    : [];
  const deliveredByRemittanceId = new Map<number, any[]>();
  for (const row of deliveredRows as any[]) {
    const arr = deliveredByRemittanceId.get(row.delivery.remittanceId) ?? [];
    arr.push({
      checkId: row.check.id, bankName: row.check.bankName, checkNumber: row.check.checkNumber,
      amountCents: row.delivery.amountCents, companyName: row.delivery.companyName, deliveredOn: row.delivery.deliveredOn,
    });
    deliveredByRemittanceId.set(row.delivery.remittanceId, arr);
  }
  // Para cada rendición traer cantidad de items
  const result = await Promise.all(all.map(async (r: any) => {
    const items = await db.select().from(remittanceItems)
      .where(eq(remittanceItems.remittanceId, r.id)).all();
    const adeudados = items.filter((i: any) => i.debtorStatus === "adeudado" && !i.paidAt);
    return {
      ...r,
      paymentBreakdown: JSON.parse(r.paymentBreakdown || "{}"),
      itemCount: items.length,
      adeudadoCount: adeudados.length,
      adeudadoTotal: adeudados.reduce((s: number, i: any) => s + i.amount, 0),
      deliveredChecks: deliveredByRemittanceId.get(r.id) ?? [],
    };
  }));
  return c.json(result);
}));

// GET /api/remittances/:id/items — detalle de items de una rendición.
// Migración 0034 (Regla 8/12 — comprobante): cada item source='payment_batch'
// se enriquece con su cash_period_payments (nominal/contado/descuento) + las
// cuotas canceladas, para que el comprobante muestre "Pago contado", período,
// total nominal, descuento e importe efectivamente cobrado sin que el
// frontend tenga que resolverlo aparte.
app.get("/remittances/:id/items", requireAuth(async (c: any) => {
  const id = Number(c.req.param("id"));
  const items = await db.select().from(remittanceItems)
    .where(eq(remittanceItems.remittanceId, id)).all();

  const cashPeriodBatchIds = items.filter((i: any) => i.source === "payment_batch").map((i: any) => i.sourceId as number);
  if (cashPeriodBatchIds.length === 0) return c.json(items);

  const cashPeriodRows = await db.select().from(cashPeriodPayments)
    .where(inArray(cashPeriodPayments.paymentBatchId, cashPeriodBatchIds)).all();
  const childRows = await db.select({
    batchId: payments.batchId, id: payments.id, amount: payments.amount,
    number: policyInstallments.number, dueDate: policyInstallments.dueDate,
  }).from(payments)
    .leftJoin(policyInstallments, eq(payments.installmentId, policyInstallments.id))
    // Solo cuotas DEL contado (Migración 0037), nunca las comunes de un lote mixto.
    .where(and(inArray(payments.batchId, cashPeriodBatchIds), isNotNull(payments.cashPeriodPaymentId))).all();
  const childrenByBatchId = new Map<number, any[]>();
  for (const r of childRows as any[]) {
    const arr = childrenByBatchId.get(r.batchId) ?? [];
    arr.push({ id: r.id, amount: r.amount, number: r.number, dueDate: r.dueDate });
    childrenByBatchId.set(r.batchId, arr);
  }
  const cashPeriodByBatchId = new Map(cashPeriodRows.map((r: any) => [r.paymentBatchId, r]));

  const result = items.map((item: any) => {
    if (item.source !== "payment_batch") return item;
    const cpp = cashPeriodByBatchId.get(item.sourceId);
    if (!cpp) return item;
    return {
      ...item,
      cashPeriodPayment: {
        ...cpp,
        commissionBaseAmountCents: getCommissionBaseAmountCents(cpp),
        cancelledInstallments: (childrenByBatchId.get(item.sourceId) ?? []).sort((a: any, b: any) => (a.number ?? 0) - (b.number ?? 0)),
      },
    };
  });
  return c.json(result);
}));

// POST /api/remittances — crear nueva rendición
app.post("/remittances", requireAuth(async (c: any) => {
  const body = await c.req.json();
  // body: { date, canal, notes, paymentBreakdown, prontoPagoSurcharge, items: [{source, sourceId, amount, debtorStatus, clientName, policyNumber, companyName, paymentMethod}] }
  const user = c.get("user");
  try {
    const items: any[] = body.items || [];
    const breakdown = body.paymentBreakdown || {};
    const totalBase: number = items.reduce((s: number, i: any) => s + (i.amount || 0), 0);
    const totalPaid: number = Object.values(breakdown).reduce((s: number, v: any) => s + (Number(v) || 0), 0);

    // GUARD — un cobro confirmado (source='payment') nunca puede rendirse
    // como adeudado: representa dinero ya recibido (standalone con o sin
    // installmentId, o hijo de un payment_batch con o sin installmentId).
    // Las deudas solo pueden originarse en source='installment' (cuota no
    // cobrada) o source='manual_debt' (deuda cargada a mano, sin FK real) —
    // nunca en un payment ya confirmado. No confiar únicamente en que la UI
    // no ofrezca el checkbox: se rechaza acá, antes de cualquier escritura,
    // incluso si el body llega armado a mano o desde un cliente viejo.
    const invalidDebtorPaymentItems = items.filter(
      (i: any) => i.source === "payment" && i.debtorStatus != null && i.debtorStatus !== "pagado"
    );
    if (invalidDebtorPaymentItems.length > 0) {
      return c.json({ error: "Un cobro confirmado no puede registrarse como adeudado." }, 400);
    }
    // Mismo criterio para un cobro de contado (source='payment_batch'): es
    // dinero ya recibido por el período completo, siempre se rinde pagado.
    const invalidDebtorCashPeriodItems = items.filter(
      (i: any) => i.source === "payment_batch" && i.debtorStatus != null && i.debtorStatus !== "pagado"
    );
    if (invalidDebtorCashPeriodItems.length > 0) {
      return c.json({
        error: "Un pago de contado ya cobrado no puede registrarse como adeudado.",
        code: "CASH_PERIOD_PAYMENT_CANNOT_BE_DEBT",
      }, 400);
    }

    // GUARD: reject any item that is a surcharge cash_entry (must be auto-included by backend only)
    const cashEntryIds = items
      .filter((i: any) => i.source === "cash_entry" && i.sourceId != null)
      .map((i: any) => i.sourceId as number);
    if (cashEntryIds.length > 0) {
      const surchargeCheck = await db.select({ id: cashEntries.id }).from(cashEntries)
        .where(and(inArray(cashEntries.id, cashEntryIds), eq(cashEntries.entryType, "pronto_pago_surcharge")))
        .all();
      if (surchargeCheck.length > 0) {
        return c.json({ error: "No se puede incluir manualmente un recargo Pronto Pago. El backend lo agrega automáticamente por paymentId." }, 400);
      }
    }

    // PRE-VALIDATION: batch-lookup surcharge entries for pronto_pago rendiciones (before transaction)
    let surchargeExtra = 0;
    const surchargeMap = new Map<number, any>(); // paymentId → cash_entry row
    if (body.canal === "pronto_pago") {
      const paymentSourceIds = items
        .filter((i: any) => i.source === "payment" && i.sourceId != null)
        .map((i: any) => i.sourceId as number);
      if (paymentSourceIds.length > 0) {
        const sRows = await db.select().from(cashEntries)
          .where(and(
            inArray(cashEntries.paymentId, paymentSourceIds),
            eq(cashEntries.entryType, "pronto_pago_surcharge"),
            eq(cashEntries.rendered, 0),
          )).all();
        // Defensa (hotfix Pronto Pago Rivadavia): un cash_entry de recargo
        // puede haber quedado huérfano si el pago que lo originó fue editado
        // después a otra compañía sin pasar por applyProntoPagoSurcharge
        // (ver PUT /payments) — nunca confiar en la sola existencia del
        // cash_entry, siempre re-validar contra la compañía ACTUAL del pago
        // antes de sumarlo al total a cobrar.
        const surchargePaymentIds = sRows.map((s: any) => s.paymentId).filter((id: any) => id != null);
        const currentCompanyByPaymentId = new Map<number, string>();
        if (surchargePaymentIds.length > 0) {
          const currentCompanyRows = await db.select({
            id: payments.id, manualCompany: payments.manualCompany, companyName: companies.name,
          }).from(payments)
            .leftJoin(policies, eq(payments.policyId, policies.id))
            .leftJoin(companies, eq(policies.companyId, companies.id))
            .where(inArray(payments.id, surchargePaymentIds)).all();
          for (const r of currentCompanyRows) {
            currentCompanyByPaymentId.set(r.id, (r.companyName ?? r.manualCompany ?? "") as string);
          }
        }
        for (const s of sRows) {
          if (s.paymentId == null) continue;
          const currentCompany = currentCompanyByPaymentId.get(s.paymentId) ?? "";
          if (!currentCompany.toLowerCase().includes("rivadavia")) continue;
          surchargeMap.set(s.paymentId, s);
          surchargeExtra += s.amount;
        }
      }
      // Recargo por manual_debt de Rivadavia (sin cash_entry previo — se suma al total de la rendición)
      const manualDebtRivadaviaCount = items.filter((item: any) =>
        item.source === "manual_debt" &&
        String(item.companyName ?? "").trim().toLowerCase().includes("rivadavia")
      ).length;
      surchargeExtra += manualDebtRivadaviaCount * SURCHARGE_AMOUNT;
    }

    const finalTotalAmount = totalBase + surchargeExtra;

    // Etapa 2, bloque 2 — medio Cheque = cheques físicos elegidos de la
    // cartera (deliveredCheckIds), cada uno por su importe completo, entregados
    // a la compañía deliveryCompanyId. La forma se valida acá; importes,
    // disponibilidad y destino, dentro de la transacción.
    let deliveredCheckIds: number[];
    try {
      deliveredCheckIds = normalizeDeliveredCheckIds(body.deliveredCheckIds);
    } catch (e: any) {
      if (e instanceof RemittanceCheckSelectionError) return c.json({ error: e.message, code: "REMITTANCE_CHECKS_INVALID" }, 400);
      throw e;
    }
    const chequeCents = toCents(breakdown.cheque);
    const breakdownTotalCents = Object.values(breakdown).reduce((s: number, v: any) => s + toCents(v), 0);
    const totalCents = toCents(finalTotalAmount);
    if (deliveredCheckIds.length === 0) {
      const meansError = validateRemittanceMeansWithChecks({ chequeCents, breakdownTotalCents, totalCents, selectedCheckAmountsCents: [] });
      if (meansError) return c.json({ error: meansError, code: "REMITTANCE_CHECKS_REQUIRED" }, 400);
    }
    const deliveryCompanyId = deliveredCheckIds.length > 0 ? Number(body.deliveryCompanyId) : null;
    if (deliveryCompanyId != null && (!Number.isInteger(deliveryCompanyId) || deliveryCompanyId <= 0)) {
      return c.json({ error: "Elegí la compañía que recibe los cheques.", code: "REMITTANCE_CHECKS_COMPANY_REQUIRED" }, 400);
    }

    // Con pagos de contado (source="payment_batch") este chequeo se hace dentro
    // de la transacción: ahí se conoce el excedente por redondeo positivo
    // autorizado de cada contado, que se entrega a la compañía. Para el resto
    // de las rendiciones, sin cambios.
    const hasCashPeriodItems = items.some((i: any) => i.source === "payment_batch");
    const totalMismatchMessage = `El desglose declarado ($${Math.round(totalPaid)}) no coincide con el total a rendir ($${Math.round(finalTotalAmount)}).`;
    if (!hasCashPeriodItems && Math.abs(totalPaid - finalTotalAmount) > 1) {
      return c.json({ error: totalMismatchMessage }, 400);
    }

    const remId = await withCheckWriteLock(() => db.transaction(async (tx) => {
      // ── 1. Reconsultar orígenes reales dentro de la transacción — rechazar
      // rendered=1, status distinto de confirmado, o cuota no_exigible ──
      const paymentSourceItems = items.filter((i: any) => i.source === "payment");
      const cashEntrySourceItems = items.filter((i: any) => i.source === "cash_entry");
      const installmentSourceItems = items.filter((i: any) => i.source === "installment");
      // Migración 0034: un cobro de período de contado se rinde como UN SOLO
      // instrumento por TODO el batch (sourceId = payment_batches.id) —
      // nunca por cuota individual, a diferencia de source="payment" (Regla
      // 8: "representar el período como un único instrumento real aunque
      // cancele varias cuotas"). Reactiva resolveBatchInstruments (Migración
      // 0024), en desuso para el resto del sistema desde la Migración 0029
      // (rendición por cuota) — acá es exactamente lo que corresponde,
      // porque un cobro de contado nunca se rinde parcialmente por cuota.
      const paymentBatchSourceItems = items.filter((i: any) => i.source === "payment_batch");
      // Nunca el mismo payment_batches dos veces en el mismo request — cada
      // ocurrencia extra generaría un segundo remittance_item con las MISMAS
      // allocations reales (mismos payment_batch_splits/received_checks),
      // duplicando el instrumento dentro de esta misma rendición.
      {
        const seenBatchIds = new Set<number>();
        for (const item of paymentBatchSourceItems) {
          if (seenBatchIds.has(item.sourceId)) {
            throw new RemittanceAllocationValidationError(`El cobro ${item.sourceId} está repetido en la misma rendición.`);
          }
          seenBatchIds.add(item.sourceId);
        }
      }
      const cashPeriodBatchIds = paymentBatchSourceItems.map((i: any) => i.sourceId);
      const cashPeriodBatchRows = cashPeriodBatchIds.length
        ? await tx.select({ batch: paymentBatches, cashPeriodPayment: cashPeriodPayments })
          .from(paymentBatches)
          .innerJoin(cashPeriodPayments, eq(cashPeriodPayments.paymentBatchId, paymentBatches.id))
          .where(inArray(paymentBatches.id, cashPeriodBatchIds)).all()
        : [];
      const cashPeriodBatchRowsById = new Map(cashPeriodBatchRows.map((r: any) => [r.batch.id, r]));
      // Migración 0037: hijos de cada lote con contado, separados en cuotas
      // del contado (cash_period_payment_id) y el resto. Si hay "resto", el
      // lote es mixto: el contado se rinde como una partida por su importe de
      // contado, con el medio de rendición elegido — nunca con los medios del
      // lote (que pagan también las otras cuotas).
      const cashPeriodChildRowsTx = cashPeriodBatchIds.length
        ? await tx.select({
          id: payments.id, batchId: payments.batchId, amount: payments.amount, status: payments.status,
          rendered: payments.rendered, cashPeriodPaymentId: payments.cashPeriodPaymentId,
        }).from(payments).where(inArray(payments.batchId, cashPeriodBatchIds)).all()
        : [];
      const cashPeriodChildrenByBatchId = new Map<number, any[]>();
      const mixedCashPeriodBatchIds = new Set<number>();
      for (const ch of cashPeriodChildRowsTx as any[]) {
        if (ch.cashPeriodPaymentId == null) { mixedCashPeriodBatchIds.add(ch.batchId); continue; }
        const arr = cashPeriodChildrenByBatchId.get(ch.batchId) ?? [];
        arr.push(ch);
        cashPeriodChildrenByBatchId.set(ch.batchId, arr);
      }
      for (const item of paymentBatchSourceItems) {
        const r = cashPeriodBatchRowsById.get(item.sourceId);
        // El JOIN con cash_period_payments arriba ya excluye por construcción
        // cualquier payment_batches "normal" (sin fila propia en esa tabla) —
        // r es undefined tanto si el batch no existe como si existe pero
        // nunca fue un pago de contado por período (nunca se puede rendir un
        // lote común como si fuera un único instrumento de período).
        if (!r) throw new RemittanceAllocationValidationError(`El cobro ${item.sourceId} no existe o no es un pago de contado por período.`);
        if (r.batch.status !== "confirmado") throw new RemittanceAllocationValidationError(`El cobro ${item.sourceId} no está confirmado.`);
        if (r.cashPeriodPayment.status !== "confirmado") throw new RemittanceAllocationValidationError(`El cobro ${item.sourceId} está anulado.`);
        if (r.cashPeriodPayment.rendered === 1) throw new RemittanceAllocationValidationError(`El cobro ${item.sourceId} ya fue rendido.`);
        // El importe declarado del ítem nunca puede ser el nominal de las
        // cuotas (r.cashPeriodPayment.nominalAmountCents) ni ningún otro
        // valor — debe ser exactamente el importe contado real cobrado
        // (r.batch.totalReceivedCents, que para un pago de contado por
        // período siempre es igual a cashAmountCents, ver POST
        // /payment-batches/cash-period-payment). remittance_items.amount se
        // guarda tal como llega acá — sin este chequeo, un caller podría
        // dejar asentado el importe nominal aunque las allocations reales
        // (validadas más abajo contra instrumentos reales) sigan siendo
        // exactas por el importe contado.
        const declaredCents = Math.round((item.amount || 0) * 100);
        if (mixedCashPeriodBatchIds.has(item.sourceId)) {
          // Lote mixto: importe = exactamente el contado; medio de rendición
          // obligatorio y real (igual que un hijo de lote, Migración 0029);
          // las cuotas del contado, todas confirmadas y sin rendir.
          if (declaredCents !== r.cashPeriodPayment.cashAmountCents) {
            throw new RemittanceAllocationValidationError(
              `El importe declarado para el contado del cobro ${item.sourceId} ($${(declaredCents / 100).toFixed(2)}) debe ser ` +
              `exactamente el importe de contado ($${(r.cashPeriodPayment.cashAmountCents / 100).toFixed(2)}), nunca el nominal ` +
              `de las cuotas ni el total del lote.`
            );
          }
          if (!item.paymentMethod || !isContableMethod(item.paymentMethod)) {
            throw new RemittanceAllocationValidationError(
              `El contado del cobro ${item.sourceId} pertenece a un lote con otras cuotas: necesita un método de rendición real ` +
              `(efectivo, transferencia, cheque, link_pago o transferencia_compania).`
            );
          }
          const cppChildren = cashPeriodChildrenByBatchId.get(item.sourceId) ?? [];
          if (cppChildren.length === 0) throw new RemittanceAllocationValidationError(`El contado del cobro ${item.sourceId} no tiene cuotas cobradas asociadas.`);
          if (cppChildren.some((ch: any) => ch.status !== "confirmado")) {
            throw new RemittanceAllocationValidationError(`Alguna cuota del contado del cobro ${item.sourceId} no está confirmada.`);
          }
          if (cppChildren.some((ch: any) => ch.rendered !== 0)) {
            throw new RemittanceAllocationValidationError(`Alguna cuota del contado del cobro ${item.sourceId} ya figura rendida.`);
          }
          continue;
        }
        if (declaredCents !== r.batch.totalReceivedCents) {
          throw new RemittanceAllocationValidationError(
            `El importe declarado para el cobro ${item.sourceId} ($${(declaredCents / 100).toFixed(2)}) debe ser exactamente ` +
            `el importe contado real cobrado ($${(r.batch.totalReceivedCents / 100).toFixed(2)}), nunca el nominal de las cuotas.`
          );
        }
      }

      // ── 1a. Excedente por redondeo positivo autorizado (contado puro) ──
      // Regla comercial: el redondeo positivo registrado y autorizado al
      // cobrar el contado se entrega íntegro a la compañía; no genera saldo a
      // favor ni ajustes nuevos. Se recalcula acá, dentro de la transacción,
      // desde payment_amount_adjustments y el cobro (nunca desde el body):
      // un solo ajuste, positivo, igual a recibido − aplicado, dentro del
      // tope de 500 centavos. El importe contractual del ítem no cambia.
      const pureCashPeriodBatchIds = paymentBatchSourceItems
        .map((i: any) => i.sourceId as number)
        .filter((id: number) => !mixedCashPeriodBatchIds.has(id));
      const roundingAdjustmentRows = pureCashPeriodBatchIds.length
        ? await tx.select({ paymentBatchId: paymentAmountAdjustments.paymentBatchId, amountCents: paymentAmountAdjustments.amountCents })
          .from(paymentAmountAdjustments).where(inArray(paymentAmountAdjustments.paymentBatchId, pureCashPeriodBatchIds)).all()
        : [];
      const authorizedExcessByBatchId = new Map<number, number>();
      for (const batchId of pureCashPeriodBatchIds) {
        const r = cashPeriodBatchRowsById.get(batchId)!;
        const excess = resolveAuthorizedRoundingExcessCents({
          mixedBatch: false,
          batchStatus: r.batch.status,
          cashPeriodStatus: r.cashPeriodPayment.status,
          cashPeriodRendered: r.cashPeriodPayment.rendered,
          totalReceivedCents: r.batch.totalReceivedCents,
          receivedAmountCents: r.batch.receivedAmountCents,
          cashAmountCents: r.cashPeriodPayment.cashAmountCents,
          adjustments: (roundingAdjustmentRows as any[]).filter((a) => a.paymentBatchId === batchId),
        });
        if (excess > 0) authorizedExcessByBatchId.set(batchId, excess);
      }
      const authorizedExcessCents = [...authorizedExcessByBatchId.values()].reduce((s, v) => s + v, 0);
      // Regla definitiva: con excedente autorizado, los medios deben ser
      // exactamente contractual + excedente, con o sin cheques (sin la
      // tolerancia general de $1). Sin excedente, igual que siempre.
      const deliveredTotalCents = resolveRemittanceDeliveredTotalCents({ totalCents, authorizedExcessCents });
      const excessDelivered = authorizedExcessCents > 0;
      if (excessDelivered && isRemittanceBreakdownMismatch({ breakdownTotalCents, totalCents, authorizedExcessCents, hasChecks: deliveredCheckIds.length > 0 })) {
        throw new RemittanceTotalMismatchError(authorizedExcessMismatchMessage({ breakdownTotalCents, totalCents, authorizedExcessCents }));
      }
      if (hasCashPeriodItems && !excessDelivered && Math.abs(breakdownTotalCents - totalCents) > 100) {
        throw new RemittanceTotalMismatchError(totalMismatchMessage);
      }

      const paymentIds = paymentSourceItems.map((i: any) => i.sourceId);
      const paymentRows = paymentIds.length
        ? await tx.select().from(payments).where(inArray(payments.id, paymentIds)).all()
        : [];
      const paymentsById = new Map(paymentRows.map((p: any) => [p.id, p]));
      for (const item of paymentSourceItems) {
        const p = paymentsById.get(item.sourceId);
        if (!p) throw new RemittanceAllocationValidationError(`El pago ${item.sourceId} no existe.`);
        if (p.rendered) throw new RemittanceAllocationValidationError(`El pago ${item.sourceId} ya fue rendido.`);
        if (p.status !== "confirmado") throw new RemittanceAllocationValidationError(`El pago ${item.sourceId} no está confirmado (status=${p.status}).`);
      }

      // Migración 0034 — Regla 8: ningún hijo de un batch de pago de contado
      // por período puede rendirse individualmente como source="payment"
      // (nominal por cuota), ni siquiera si el período todavía no fue
      // rendido como instrumento único — el período SOLO se rinde entero,
      // vía source="payment_batch" (chequeado arriba). Sin este guard, un
      // caller podría rendir cada cuota nominal por separado (sumando el
      // NOMINAL completo, ignorando el descuento) y/o duplicar el mismo
      // dinero: una vez como source="payment_batch" (importe contado real) y
      // otra vez como source="payment" por cada hijo (importe nominal).
      // Migración 0037: solo las cuotas DEL contado (cash_period_payment_id);
      // una cuota común de un lote mixto se rinde como cualquier hijo de lote.
      for (const item of paymentSourceItems) {
        const p = paymentsById.get(item.sourceId);
        if (p?.cashPeriodPaymentId != null) {
          throw new RemittanceAllocationValidationError(
            `El pago ${item.sourceId} pertenece a un cobro de período de contado (cobro ${p.batchId}) — ese período se ` +
            `rinde como un único instrumento (source="payment_batch"), nunca por cuota individual.`
          );
        }
      }

      const cashEntryIds2 = cashEntrySourceItems.map((i: any) => i.sourceId);
      const cashEntryRows = cashEntryIds2.length
        ? await tx.select().from(cashEntries).where(inArray(cashEntries.id, cashEntryIds2)).all()
        : [];
      for (const item of cashEntrySourceItems) {
        const e = cashEntryRows.find((r: any) => r.id === item.sourceId);
        if (!e) throw new RemittanceAllocationValidationError(`El cobro manual ${item.sourceId} no existe.`);
        if (e.rendered) throw new RemittanceAllocationValidationError(`El cobro manual ${item.sourceId} ya fue rendido.`);
      }

      const installmentIds2 = installmentSourceItems.map((i: any) => i.sourceId);
      const installmentRows = installmentIds2.length
        ? await tx.select().from(policyInstallments).where(inArray(policyInstallments.id, installmentIds2)).all()
        : [];
      // Una cuota con un cobro registrado (pagada, p.ej. por un pago con saldo
      // deudor autorizado) se rinde desde su pago — nunca como cuota sin
      // cobrar/adeudada: la misma cuota no puede quedar a la vez adeudada y
      // con un saldo deudor originado en un pago. /remittances/uncollected ya
      // las excluye; esto cierra el mismo caso para un request armado a mano.
      const installmentIdsWithConfirmedPayment = new Set<number>(installmentIds2.length
        ? (await tx.select({ installmentId: payments.installmentId }).from(payments)
          .where(and(inArray(payments.installmentId, installmentIds2), eq(payments.status, "confirmado"))).all())
          .map((p: any) => p.installmentId as number)
        : []);
      for (const item of installmentSourceItems) {
        const inst = installmentRows.find((r: any) => r.id === item.sourceId);
        if (!inst) throw new RemittanceAllocationValidationError(`La cuota ${item.sourceId} no existe.`);
        if (inst.rendered) throw new RemittanceAllocationValidationError(`La cuota ${item.sourceId} ya fue rendida.`);
        if (inst.status === "pagada" || installmentIdsWithConfirmedPayment.has(inst.id)) {
          throw new RemittanceAllocationValidationError(`La cuota ${item.sourceId} ya tiene un cobro registrado: se rinde desde su pago, no como cuota sin cobrar.`);
        }
        if (inst.status === "no_exigible") throw new RemittanceAllocationValidationError(`La cuota ${item.sourceId} no es exigible y no puede rendirse.`);
        // Migración 0035: una cuota duplicada no puede declararse adeudada ni
        // rendirse por ninguna vía.
        if (isInstallmentDuplicate(inst.status)) throw new RemittanceAllocationValidationError(`La cuota ${item.sourceId} es un duplicado invalidado y no puede rendirse.`);
      }

      // Recargos pronto_pago auto-incluidos: reconsultar dentro de la tx.
      const surchargeIds = [...surchargeMap.values()].map((s: any) => s.id);
      const surchargeRowsTx = surchargeIds.length
        ? await tx.select().from(cashEntries).where(inArray(cashEntries.id, surchargeIds)).all()
        : [];
      for (const s of surchargeRowsTx as any[]) {
        if (s.rendered) throw new RemittanceAllocationValidationError(`El recargo Pronto Pago ${s.id} ya fue rendido.`);
      }
      const allCashEntryRowsById = new Map<number, any>([...cashEntryRows, ...surchargeRowsTx].map((e: any) => [e.id, e]));

      // ── 1b. Cheques de cartera elegidos (Etapa 2, bloque 2) ──
      // Se releen dentro de la transacción: solo cheques En cartera (no A
      // verificar, no usados, origen vigente). Su suma completa debe ser el
      // medio Cheque, la suma de los medios debe ser el total, y no pueden
      // superar lo que se rinde a la compañía de destino.
      let deliveryPlan: { company: { id: number; name: string }; checks: Array<{ id: number; amountCents: number }> } | null = null;
      if (deliveredCheckIds.length > 0) {
        const company = await tx.select({ id: companies.id, name: companies.name }).from(companies)
          .where(eq(companies.id, deliveryCompanyId!)).get();
        if (!company) throw new RemittanceCheckSelectionError("La compañía elegida para los cheques no existe.");
        const checkRows = await loadCheckPortfolioRows(tx, deliveredCheckIds);
        const byId = new Map(checkRows.map((r) => [r.item.id, r.item]));
        const selected = deliveredCheckIds.map((cid) => {
          const it = byId.get(cid);
          if (!it) throw new RemittanceAllocationValidationError(`El cheque ${cid} no existe.`);
          if (!it.selectableForRemittance) {
            const why = it.status !== "en_cartera" ? "ya fue utilizado o anulado"
              : it.outOfPortfolioAt != null ? "está marcado fuera de cartera (histórico)"
              : it.originCancelled ? "su cobro está anulado"
              : it.custodyVerification === "pendiente" ? "falta verificar que esté físicamente en la oficina"
              : "no está en cartera";
            throw new RemittanceAllocationValidationError(`El cheque ${it.bankName} N° ${it.checkNumber} no está disponible: ${why}.`);
          }
          return { id: it.id, amountCents: it.amountCents };
        });
        const meansError = validateRemittanceMeansWithChecks({
          chequeCents, breakdownTotalCents, totalCents: deliveredTotalCents, selectedCheckAmountsCents: selected.map((s) => s.amountCents),
        });
        if (meansError) throw new RemittanceCheckSelectionError(meansError);

        // Importe que se rinde a la compañía de destino, con la compañía real
        // de cada partida (no la que manda el body, salvo deudas manuales,
        // que no tienen otra fuente).
        const policyIds = new Set<number>();
        for (const p of paymentsById.values() as any) if (p.policyId != null) policyIds.add(p.policyId);
        for (const r of cashPeriodBatchRowsById.values() as any) policyIds.add(r.cashPeriodPayment.policyId);
        for (const inst of installmentRows as any[]) policyIds.add(inst.policyId);
        const companyNameByPolicyId = new Map<number, string>();
        if (policyIds.size > 0) {
          const rows = await tx.select({ policyId: policies.id, name: companies.name }).from(policies)
            .leftJoin(companies, eq(policies.companyId, companies.id))
            .where(inArray(policies.id, [...policyIds])).all();
          for (const r of rows as any[]) if (r.name) companyNameByPolicyId.set(r.policyId, r.name);
        }
        const paymentCompanyName = (p: any) => (p?.policyId != null ? companyNameByPolicyId.get(p.policyId) : null) ?? p?.manualCompany ?? null;
        const itemCompanyName = (item: any): string | null => {
          if (item.source === "payment") return paymentCompanyName(paymentsById.get(item.sourceId));
          if (item.source === "payment_batch") return companyNameByPolicyId.get(cashPeriodBatchRowsById.get(item.sourceId)?.cashPeriodPayment.policyId) ?? null;
          if (item.source === "installment") {
            const inst = (installmentRows as any[]).find((r) => r.id === item.sourceId);
            return inst ? companyNameByPolicyId.get(inst.policyId) ?? null : null;
          }
          if (item.source === "cash_entry") return allCashEntryRowsById.get(item.sourceId)?.companyName ?? null;
          return item.companyName ?? null; // manual_debt
        };
        const target = normalizeCompanyName(company.name);
        let destinationCents = 0;
        for (const item of items) if (normalizeCompanyName(itemCompanyName(item)) === target) destinationCents += toCents(item.amount);
        for (const s of surchargeRowsTx as any[]) {
          const owner = s.paymentId != null ? paymentCompanyName(paymentsById.get(s.paymentId)) : s.companyName;
          if (normalizeCompanyName(owner) === target) destinationCents += toCents(s.amount);
        }
        // Excedente autorizado (siempre se entrega): solo el de los contados
        // de ESTA compañía amplía su tope (nunca compensa lo de otra).
        if (excessDelivered) {
          destinationCents += authorizedExcessForCompany(
            paymentBatchSourceItems.map((item: any) => ({
              companyName: itemCompanyName(item), authorizedExcessCents: authorizedExcessByBatchId.get(item.sourceId) ?? 0,
            })),
            company.name,
          );
        }
        const destError = validateChecksWithinDestination(selected.reduce((sum, s) => sum + s.amountCents, 0), destinationCents, company.name);
        if (destError) throw new RemittanceCheckSelectionError(destError);
        deliveryPlan = { company, checks: selected };
      }

      // ── 2. Hijos de batch — rendición por cuota, NO por lote ──
      // Cobrar por lote (payment_batches) agrupa cuotas solo para cobrarlas
      // más rápido; NO define cómo se rinden después. Cada payment hijo se
      // rinde de forma independiente de sus hermanos — ver GUARD de arriba
      // (rendered/status) para la protección real contra doble rendición.
      // No se arrastra el instrumento de COBRANZA del batch (payment_batch_
      // splits/received_checks son cómo entró la plata, no cómo se rinde) —
      // ver resolveBatchChildPaymentInstrument en remittance-allocations.ts
      // (Migración 0029) y el paso 5 más abajo, donde se arma el instrumento
      // de SALIDA propio de cada item.

      // ── 3. Crear remittance ──
      const [rem] = await tx.insert(remittances).values({
        date: body.date,
        canal: body.canal || "directo",
        notes: body.notes || null,
        paymentBreakdown: JSON.stringify(breakdown),
        prontoPagoSurcharge: body.prontoPagoSurcharge || 0,
        totalAmount: finalTotalAmount,
        totalPaid: totalPaid as number,
        status: "confirmada",
        createdBy: user?.id || null,
        createdAt: new Date(),
      }).returning();

      // ── 3b. Entregar los cheques elegidos (misma transacción) ──
      // UPDATE condicional: solo pasa si el cheque SIGUE en cartera y sin
      // verificación pendiente. Si otra rendición lo tomó entre la lectura y
      // acá, no se actualiza ninguna fila y se aborta toda la rendición. El
      // índice único ux_check_deliveries_active_check es la segunda barrera.
      if (deliveryPlan) {
        const now = new Date();
        for (const chk of deliveryPlan.checks) {
          const upd = await tx.update(receivedChecks)
            .set({ status: "entregado_compania", deliveredAt: now, updatedAt: now })
            .where(and(
              eq(receivedChecks.id, chk.id),
              eq(receivedChecks.status, "en_cartera"),
              or(isNull(receivedChecks.custodyVerification), eq(receivedChecks.custodyVerification, "verificado")),
              isNull(receivedChecks.outOfPortfolioAt),
            ))
            .returning({ id: receivedChecks.id });
          if (upd.length !== 1) {
            throw new RemittanceAllocationValidationError(
              `El cheque ${chk.id} ya no está disponible: lo usó otra rendición. No se guardó nada; revisá la cartera y volvé a intentar.`
            );
          }
          await tx.insert(checkDeliveries).values({
            receivedCheckId: chk.id, remittanceId: rem!.id, remittanceNumber: rem!.id,
            companyId: deliveryPlan.company.id, companyName: deliveryPlan.company.name,
            deliveredOn: body.date, amountCents: chk.amountCents, status: "entregado",
            createdBy: user?.id || null, createdAt: now,
          });
        }
      }

      // ── 4. Crear remittance_items (los del body + recargos pronto_pago auto-incluidos) ──
      const effectiveItems = [
        ...items,
        ...(surchargeRowsTx as any[]).map((s) => ({
          source: "cash_entry", sourceId: s.id, amount: s.amount, debtorStatus: "pagado",
          clientName: s.clientName, policyNumber: s.policyNumber, companyName: s.companyName, paymentMethod: s.paymentMethod,
        })),
      ];

      const insertedItems: { item: any; row: any }[] = [];
      for (const item of effectiveItems) {
        const [row] = await tx.insert(remittanceItems).values({
          remittanceId: rem!.id,
          source: item.source,
          sourceId: item.sourceId,
          amount: item.amount,
          debtorStatus: item.debtorStatus || "pagado",
          clientName: item.clientName || null,
          policyNumber: item.policyNumber || null,
          companyName: item.companyName || null,
          paymentMethod: item.paymentMethod || null,
          createdAt: new Date(),
        }).returning();
        insertedItems.push({ item, row: row! });
      }

      // ── 5. Construir allocations + expectedCollectedCents desde instrumentos reales ──
      const allInstruments: ResolvedInstrument[] = [];
      const collectedSources: CollectedAmountSource[] = [];

      for (const { item, row } of insertedItems) {
        if (item.source === "payment") {
          const p = paymentsById.get(item.sourceId);
          if (p.batchId != null) {
            // Rendición por cuota (Migración 0029): este payment hijo de
            // batch se rinde por su cuenta, con su propio instrumento de
            // SALIDA — nunca el instrumento de cobranza del batch entero (ver
            // comentario del paso 2). method es obligatorio acá porque deja
            // de poder inferirse de payment_batch_splits: representa cómo
            // Curini le paga a la compañía esta cuota puntual, no cómo cobró
            // originalmente al cliente.
            const method = item.paymentMethod;
            if (!method || !isContableMethod(method)) {
              throw new RemittanceAllocationValidationError(
                `El pago ${item.sourceId} (hijo de un cobro por lote) necesita un método de rendición real (efectivo, transferencia, cheque, link_pago o transferencia_compania) para poder rendirse por separado del resto del lote.`
              );
            }
            const amountCents = Math.round(p.amount * 100);
            const instrument = resolveBatchChildPaymentInstrument({
              remittanceItemId: row.id, paymentId: p.id, paymentBatchId: p.batchId, method, amountCents,
            });
            allInstruments.push(instrument);
            collectedSources.push({ kind: "batch_child_payment", amountCents });
          } else {
            const splitsRows = await tx.select().from(paymentSplits).where(eq(paymentSplits.paymentId, item.sourceId)).all();
            // Migración 0028: un split method='cheque' de este pago standalone
            // puede tener received_checks reales (payment_split_id) — se
            // resuelven acá, en la misma tx, igual que ya se hace para
            // splits de batch (batchInstrumentsByBatchId más arriba).
            const splitIdsForPayment = (splitsRows as any[]).map((s) => s.id);
            const checksBySplitIdForPayment = new Map<number, any[]>();
            if (splitIdsForPayment.length > 0) {
              const checkRowsForPayment = await tx.select().from(receivedChecks)
                .where(inArray(receivedChecks.paymentSplitId, splitIdsForPayment)).all();
              for (const chk of checkRowsForPayment as any[]) {
                const arr = checksBySplitIdForPayment.get(chk.paymentSplitId!) ?? [];
                arr.push(chk);
                checksBySplitIdForPayment.set(chk.paymentSplitId!, arr);
              }
            }
            const instruments = resolveStandalonePaymentInstruments({
              remittanceItemId: row.id,
              paymentId: item.sourceId,
              splits: (splitsRows as any[]).map((s) => ({
                id: s.id, method: s.method, amountCents: s.amountCents,
                checks: (checksBySplitIdForPayment.get(s.id) ?? []).map((chk: any) => ({ id: chk.id, amountCents: chk.amountCents })),
              })),
            });
            validateAllocationOwnership(instruments, { paymentId: item.sourceId });
            allInstruments.push(...instruments);
            collectedSources.push({ kind: "standalone_payment", amountCents: Math.round(p.amount * 100) });
          }
        } else if (item.source === "cash_entry") {
          // Rendición por cuota (Migración 0029): un recargo Pronto Pago de
          // un hijo de batch YA NO comparte instrumento con ningún split del
          // batch (el batch entero dejó de arrastrarse) — necesita su propia
          // allocation, exactamente igual que el recargo de un pago
          // standalone. Antes de esta migración se omitía a propósito
          // (`isBatchSurcharge`) porque ese dinero ya estaba una sola vez en
          // la allocation del payment_batch_split del batch; ese camino ya
          // no existe.
          const e = allCashEntryRowsById.get(item.sourceId);
          let method = e.paymentMethod;
          if (e.entryType === "pronto_pago_surcharge" && e.paymentId != null) {
            const linkedPayment = paymentsById.get(e.paymentId);
            if (linkedPayment?.batchId != null) {
              // cash_entries.paymentMethod de un recargo de batch es "lote"
              // (heredado del padre al crearlo, nunca un método real — ver
              // POST /payment-batches) — se usa el método de rendición
              // elegido para la cuota que lo generó, en esta misma request
              // (ya validado como método contable real más arriba).
              const parentItem = paymentSourceItems.find((it: any) => it.sourceId === e.paymentId);
              method = parentItem?.paymentMethod ?? method;
            }
          }
          const instrument = resolveCashEntryInstrument({
            remittanceItemId: row.id, cashEntryId: item.sourceId, method, amountCents: Math.round(e.amount * 100),
          });
          allInstruments.push(instrument);
          collectedSources.push({ kind: "cash_entry", amountCents: Math.round(e.amount * 100) });
        } else if (item.source === "payment_batch" && mixedCashPeriodBatchIds.has(item.sourceId)) {
          // Migración 0037 — contado de un lote mixto: se rinde como las
          // cuotas de un lote (Migración 0029), con el medio de rendición
          // elegido y SIN consumir los medios del lote (que pagan también las
          // cuotas comunes). El importe de contado se reparte entre sus cuotas
          // con apportionCashPeriodChildrenCents — el mismo reparto que usa
          // Caja para el esperado y la cartera, así nunca se descuadran.
          const r = cashPeriodBatchRowsById.get(item.sourceId)!;
          const cppChildren = cashPeriodChildrenByBatchId.get(item.sourceId) ?? [];
          const centsByPaymentId = apportionCashPeriodChildrenCents(
            r.cashPeriodPayment.cashAmountCents,
            cppChildren.map((ch: any) => ({ paymentId: ch.id, nominalCents: Math.round(ch.amount * 100) })),
          );
          for (const ch of cppChildren) {
            const amountCents = centsByPaymentId.get(ch.id)!;
            if (amountCents <= 0) continue; // allocation exige amount_cents > 0
            allInstruments.push(resolveBatchChildPaymentInstrument({
              remittanceItemId: row.id, paymentId: ch.id, paymentBatchId: item.sourceId, method: item.paymentMethod, amountCents,
            }));
            collectedSources.push({ kind: "batch_child_payment", amountCents });
          }
        } else if (item.source === "payment_batch") {
          // Migración 0034 — Regla 8: el instrumento de cobranza REAL del
          // batch entero (payment_batch_splits/received_checks, el importe
          // contado tal como se cobró), nunca por cuota — remittanceItemId
          // queda null (mismo criterio que un batch_split común, ver
          // resolveBatchInstruments/buildRemittanceAllocations).
          const r = cashPeriodBatchRowsById.get(item.sourceId)!;
          const splitsRows = await tx.select().from(paymentBatchSplits).where(eq(paymentBatchSplits.batchId, item.sourceId)).all();
          const splitIds = (splitsRows as any[]).map((s) => s.id);
          const checksBySplitId = new Map<number, any[]>();
          if (splitIds.length > 0) {
            const checkRows = await tx.select().from(receivedChecks).where(inArray(receivedChecks.batchSplitId, splitIds)).all();
            for (const chk of checkRows as any[]) {
              const arr = checksBySplitId.get(chk.batchSplitId!) ?? [];
              arr.push(chk);
              checksBySplitId.set(chk.batchSplitId!, arr);
            }
          }
          const instruments = resolveBatchInstruments({
            paymentBatchId: item.sourceId,
            splits: (splitsRows as any[]).map((s) => ({
              id: s.id, method: s.method, amountCents: s.amountCents,
              checks: (checksBySplitId.get(s.id) ?? []).map((chk: any) => ({ id: chk.id, amountCents: chk.amountCents })),
            })),
          });
          validateAllocationOwnership(instruments, { paymentBatchId: item.sourceId });
          allInstruments.push(...instruments);
          // Ronda 2 (tolerancia de redondeo): las allocations siempre
          // reflejan el INSTRUMENTO REAL (resolveBatchInstruments arma sus
          // amountCents desde payment_batch_splits/received_checks reales,
          // nunca el contado contractual) — por eso lo "esperado" acá debe
          // ser receivedAmountCents (dinero real, puede diferir del contado
          // hasta $5 con ajuste de redondeo aceptado), nunca
          // totalReceivedCents (aplicado/contractual, siempre = cashAmountCents
          // — ver POST /payment-batches/cash-period-payment). El importe
          // CONTRACTUAL que se comunica a la compañía sigue siendo
          // cash_period_payments.cashAmountCents, sin cambios — nunca se lee
          // de acá. Fallback a totalReceivedCents solo por si alguna fila
          // vieja quedó sin receivedAmountCents (nunca debería pasar, ver
          // migración 0030).
          collectedSources.push({ kind: "batch", amountCents: r.batch.receivedAmountCents ?? r.batch.totalReceivedCents });
        }
        // installment / manual_debt: sin instrumento real, cero allocations.
      }

      const allocationDrafts = buildRemittanceAllocations(allInstruments);
      const expectedCollectedCents = calculateExpectedCollectedCents(collectedSources);

      // ── 6. Validar suma exacta contra instrumentos reales (nunca contra totalPaid) ──
      const totalCheck = validateAllocationTotals(allocationDrafts, expectedCollectedCents);
      if (!totalCheck.valid) {
        throw new RemittanceAllocationValidationError(totalCheck.errorMessage!);
      }
      const state = classifyRemittanceAllocationState({
        allocationCount: allocationDrafts.length,
        allocationSumCents: allocationDrafts.reduce((s, a) => s + a.amountCents, 0),
        expectedCollectedCents,
        createdUnderAllocationsModel: true,
      });
      if (state === "inconsistent") {
        throw new RemittanceAllocationValidationError(
          "Las allocations construidas no son consistentes con el dinero real esperado de esta rendición — abortando antes de insertar nada."
        );
      }

      // ── 7. Insertar allocations ──
      if (allocationDrafts.length > 0) {
        await tx.insert(remittanceAllocations).values(allocationDrafts.map((d) => ({
          remittanceId: rem!.id,
          remittanceItemId: d.remittanceItemId,
          paymentId: d.paymentId,
          paymentSplitId: d.paymentSplitId,
          paymentBatchId: d.paymentBatchId,
          paymentBatchSplitId: d.paymentBatchSplitId,
          receivedCheckId: d.receivedCheckId,
          cashEntryId: d.cashEntryId,
          method: d.method,
          amountCents: d.amountCents,
          createdAt: new Date(),
        })));
      }

      // ── 8. Marcar orígenes como rendered ──
      for (const { item } of insertedItems) {
        if (item.source === "payment") {
          await tx.update(payments).set({ rendered: 1, renderedAt: new Date() }).where(eq(payments.id, item.sourceId));
        } else if (item.source === "cash_entry") {
          await tx.update(cashEntries).set({ rendered: 1, renderedAt: new Date() }).where(eq(cashEntries.id, item.sourceId));
        } else if (item.source === "installment") {
          await tx.update(policyInstallments).set({ rendered: 1, renderedAt: new Date() }).where(eq(policyInstallments.id, item.sourceId));
        } else if (item.source === "payment_batch") {
          // Migración 0034: el período se rinde entero — marca rendered=1
          // tanto en cash_period_payments (estado propio del período, ver
          // migración) como en TODOS sus payments hijos (mismo campo que
          // applyBatchToCartera lee para excluir de "cartera pendiente" en
          // Caja — sin esto, Caja seguiría mostrando el período como
          // pendiente de rendir después de rendido).
          // Migración 0037: solo las cuotas DEL contado — en un lote mixto las
          // cuotas comunes conservan su propio estado de rendición.
          const now = new Date();
          const cpp = cashPeriodBatchRowsById.get(item.sourceId)!.cashPeriodPayment;
          await tx.update(cashPeriodPayments).set({ rendered: 1, renderedAt: now })
            .where(eq(cashPeriodPayments.id, cpp.id));
          await tx.update(payments).set({ rendered: 1, renderedAt: now }).where(eq(payments.cashPeriodPaymentId, cpp.id));
        }
      }

      return rem!.id;
    }));

    return c.json({ ok: true, id: remId });
  } catch (e: any) {
    if (e instanceof RemittanceAllocationValidationError) {
      return c.json({ error: e.message }, 409);
    }
    if (e instanceof RemittanceCheckSelectionError) {
      return c.json({ error: e.message, code: "REMITTANCE_CHECKS_INVALID" }, 400);
    }
    if (e instanceof RemittanceTotalMismatchError) {
      return c.json({ error: e.message }, 400);
    }
    // Dos rendiciones con el mismo cheque al mismo tiempo: la segunda choca
    // con el índice único de entregas o con el lock de escritura de la otra.
    // La transacción se revirtió entera: no quedó nada escrito.
    const msg = String(e?.message ?? "") + " " + String(e?.cause?.message ?? "") + " " + String(e?.code ?? "");
    if (/ux_check_deliveries_active_check|check_deliveries\.received_check_id|SQLITE_BUSY|database is locked/i.test(msg)) {
      return c.json({
        error: "Otro usuario estaba guardando una rendición con el mismo cheque. No se guardó nada; revisá la cartera y volvé a intentar.",
        code: "REMITTANCE_CHECK_CONFLICT",
      }, 409);
    }
    console.error("[POST /remittances]", e?.message, e);
    return c.json({ error: "No se pudo guardar la rendición" }, 500);
  }
}));

// DELETE /api/remittances/:id — eliminar rendición (des-rinde las cuotas,
// revierte allocations) — transaccional completo (antes no lo era).
app.delete("/remittances/:id", requireAdmin(async (c: any) => {
  const id = Number(c.req.param("id"));
  let checksPendingReturn = 0;
  try {
    await withCheckWriteLock(() => db.transaction(async (tx) => {
      const rem = await tx.select().from(remittances).where(eq(remittances.id, id)).get();
      if (!rem) throw new RemittanceAllocationValidationError(`La rendición ${id} no existe.`);

      const items = await tx.select().from(remittanceItems).where(eq(remittanceItems.remittanceId, id)).all();
      const allocations = await tx.select().from(remittanceAllocations).where(eq(remittanceAllocations.remittanceId, id)).all();

      // Des-rendir fuentes. Para hijos de batch: cada remittance_item sigue
      // representando un payment hijo puntual — se revierte ese payment como
      // cualquier otro, sin tocar payment_batch_splits ni received_checks (el
      // batch y sus instrumentos reales no se alteran, solo se borran las
      // allocations que los vinculaban a esta rendición).
      for (const item of items as any[]) {
        if (item.source === "payment") {
          await tx.update(payments).set({ rendered: 0, renderedAt: null }).where(eq(payments.id, item.sourceId));
        } else if (item.source === "cash_entry") {
          await tx.update(cashEntries).set({ rendered: 0, renderedAt: null }).where(eq(cashEntries.id, item.sourceId));
        } else if (item.source === "installment") {
          await tx.update(policyInstallments).set({ rendered: 0, renderedAt: null }).where(eq(policyInstallments.id, item.sourceId));
        } else if (item.source === "payment_batch") {
          // Migración 0034: revierte exactamente lo que hizo el paso 8 de
          // POST /remittances — cash_period_payments y TODOS sus hijos
          // vuelven a rendered=0 (Caja vuelve a mostrar el período como
          // pendiente de rendir). payment_batch_splits/received_checks no se
          // tocan (mismo criterio que un batch_split común).
          // Migración 0037: solo las cuotas DEL contado — revertir el contado
          // de un lote mixto nunca toca las cuotas comunes de ese lote.
          const cpp = await tx.select({ id: cashPeriodPayments.id }).from(cashPeriodPayments)
            .where(eq(cashPeriodPayments.paymentBatchId, item.sourceId)).get();
          if (cpp) {
            await tx.update(cashPeriodPayments).set({ rendered: 0, renderedAt: null }).where(eq(cashPeriodPayments.id, cpp.id));
            await tx.update(payments).set({ rendered: 0, renderedAt: null }).where(eq(payments.cashPeriodPaymentId, cpp.id));
          }
        }
      }

      if (allocations.length > 0) {
        await tx.delete(remittanceAllocations).where(eq(remittanceAllocations.remittanceId, id));
      }
      // Etapa 2, bloque 2: los cheques de cartera entregados en esta
      // rendición NO vuelven solos a cartera — siguen fuera (status
      // entregado_compania) con la entrega en 'devolucion_pendiente' hasta que
      // se confirme su devolución física (POST /cash/check-portfolio/:id/
      // confirm-return). La entrega conserva compañía, número y fecha.
      const pendingReturn = await tx.update(checkDeliveries)
        .set({ status: "devolucion_pendiente", remittanceId: null, remittanceCancelledAt: new Date() })
        .where(and(eq(checkDeliveries.remittanceId, id), eq(checkDeliveries.status, "entregado")))
        .returning({ id: checkDeliveries.id });
      checksPendingReturn = pendingReturn.length;
      await tx.delete(remittanceItems).where(eq(remittanceItems.remittanceId, id));
      await tx.delete(remittances).where(eq(remittances.id, id));
    }));
    return c.json({ ok: true, checksPendingReturn });
  } catch (e: any) {
    if (e instanceof RemittanceAllocationValidationError) {
      return c.json({ error: e.message }, 404);
    }
    console.error("[DELETE /remittances/:id]", e?.message, e);
    return c.json({ error: "No se pudo eliminar la rendición" }, 500);
  }
}));

// PATCH /api/remittances/items/:id/paid — marcar adeudado como cobrado. Solo
// para manual_debt (deuda de mostrador, sin cuota real detrás) — un
// source="installment" tiene una policy_installment real esperando quedar
// "pagada" y un cobro real que registrar, así que debe pasar siempre por
// POST /remittances/items/:id/collect (ver más abajo), nunca por acá. Sin
// esta guarda, este toggle podía "cerrar" una deuda real sin dejar rastro
// del cobro ni actualizar policy_installments — exactamente la inconsistencia
// que collect existe para evitar.
app.patch("/remittances/items/:id/paid", requireAuth(async (c: any) => {
  const id = Number(c.req.param("id"));
  const item = await db.select({ source: remittanceItems.source }).from(remittanceItems)
    .where(eq(remittanceItems.id, id)).get();
  if (item?.source === "installment") {
    return c.json({
      error: "Esta adeudada corresponde a una cuota real — registrá el cobro con POST /remittances/items/:id/collect, no con este endpoint.",
    }, 409);
  }
  await db.update(remittanceItems).set({ debtorStatus: "pagado", paidAt: new Date() })
    .where(eq(remittanceItems.id, id));
  return c.json({ ok: true });
}));

// POST /api/remittances/items/:id/collect — cobro real posterior de una
// cuota que se rindió como adeudada (source="installment"): el asegurado le
// paga a Curini el importe que la agencia ya había adelantado a la compañía
// al rendirla (ver GUARD de POST /remittances más abajo, sección "installment
// / manual_debt: sin instrumento real"). Cierra la deuda con un payment real
// que nace YA rendido (rendered=1) — esa plata NUNCA vuelve a rendirse a la
// compañía, porque ya fue reportada como adeudada en su momento. No crea
// remittance_allocations (no hay instrumento de rendición nuevo que
// reconciliar: esto no es una rendición, es el cierre de una deuda) ni toca
// la rendición original salvo el estado de este ítem puntual.
app.post("/remittances/items/:id/collect", requireAuth(async (c: any) => {
  const id = Number(c.req.param("id"));
  const user = c.get("user");
  const body = await c.req.json().catch(() => ({}));

  if (body.paymentDate && !/^\d{4}-\d{2}-\d{2}$/.test(body.paymentDate)) {
    return c.json({ error: "Formato de fecha de pago inválido. Use YYYY-MM-DD." }, 400);
  }

  try {
    const payment = await db.transaction(async (tx) => {
      // Reconsultar dentro de la tx (mismo criterio que POST /remittances):
      // nunca confiar en un estado leído antes de tomar el lock de escritura.
      const item = await tx.select().from(remittanceItems).where(eq(remittanceItems.id, id)).get();
      if (!item) throw new RemittanceAllocationValidationError(`El ítem de rendición ${id} no existe.`);
      if (item.source !== "installment") {
        throw new RemittanceAllocationValidationError(
          `El ítem ${id} no corresponde a una cuota real (source="${item.source}") — solo cuotas reales pueden cobrarse por esta vía.`
        );
      }
      if (item.debtorStatus !== "adeudado") {
        throw new RemittanceAllocationValidationError(
          `El ítem ${id} no está adeudado (debtorStatus="${item.debtorStatus}") — ya fue cobrado o nunca fue una deuda.`
        );
      }
      if (item.sourceId == null) {
        throw new RemittanceAllocationValidationError(`El ítem ${id} no tiene una cuota real vinculada (sourceId nulo).`);
      }

      const installmentRow = await tx.select({
        id: policyInstallments.id, amount: policyInstallments.amount,
        policyId: policyInstallments.policyId, status: policyInstallments.status,
      }).from(policyInstallments).where(eq(policyInstallments.id, item.sourceId)).get();
      if (!installmentRow) throw new RemittanceAllocationValidationError(`La cuota ${item.sourceId} no existe.`);
      // Mismo criterio que POST /payments: nunca un segundo pago confirmado
      // sobre una cuota ya pagada — acá además es la señal de que este mismo
      // collect ya se ejecutó antes (double-submit), incluso si por alguna
      // corrupción de datos debtorStatus no se llegó a actualizar.
      if (installmentRow.status === "pagada") {
        throw new RemittanceAllocationValidationError(`La cuota ${item.sourceId} ya está pagada.`);
      }
      // Migración 0035: defensa en profundidad — con /remittances/uncollected
      // ya excluyendo duplicadas, este ítem nunca debería tener
      // debtorStatus="adeudado" apuntando a una cuota duplicada, pero se
      // valida igual antes de crear el payment real.
      if (isInstallmentDuplicate(installmentRow.status)) {
        throw new RemittanceAllocationValidationError(`La cuota ${item.sourceId} es un duplicado invalidado y no puede cobrarse por esta vía.`);
      }

      // Nunca pagos parciales (mismo invariante que POST /payments): el
      // importe del cobro es siempre el de la cuota real, nunca lo que
      // mande el body — solo su desglose de medios puede variar.
      const rawSplits = Array.isArray(body.splits) && body.splits.length > 0
        ? body.splits
        : [{ method: body.paymentMethod, amount: installmentRow.amount, notes: null }];

      let normalizedSplits;
      try {
        normalizedSplits = validateAndNormalizeSplits({ paymentAmount: installmentRow.amount, splits: rawSplits });
      } catch (e: any) {
        if (e instanceof SplitValidationError) throw new RemittanceAllocationValidationError(e.message);
        throw e;
      }

      const splitGroup = classifySplitGroup(normalizedSplits.splits);
      if (splitGroup === "mixed") {
        throw new RemittanceAllocationValidationError(
          "No se pueden combinar medios propios con pagos directos a la compañía en el cobro de una adeudada."
        );
      }

      let splitsWithChecks: { method: string; amountCents: number; notes: string | null; checks: NormalizedReceivedCheck[] }[];
      try {
        splitsWithChecks = normalizedSplits.splits.map((split, i) => {
          const rawChecks = rawSplits[i]?.checks;
          if (split.method === "cheque") {
            if (!Array.isArray(rawChecks) || rawChecks.length === 0) {
              throw new ReceivedCheckValidationError(`El medio de pago cheque (ítem ${i + 1}) debe incluir al menos un cheque.`);
            }
            const checks = rawChecks.map((raw: any, j: number) => normalizeReceivedCheck(raw, `cheque ${j + 1} del ítem ${i + 1}`));
            const totalsCheck = validateChecksMatchSplit(checks, split.amountCents);
            if (!totalsCheck.valid) throw new ReceivedCheckValidationError(totalsCheck.errorMessage!);
            return { ...split, checks };
          }
          if (Array.isArray(rawChecks) && rawChecks.length > 0) {
            throw new ReceivedCheckValidationError(`El ítem ${i + 1} (${split.method}) no puede incluir cheques.`);
          }
          return { ...split, checks: [] };
        });
      } catch (e: any) {
        if (e instanceof ReceivedCheckValidationError) throw new RemittanceAllocationValidationError(e.message);
        throw e;
      }

      const resolvedPaymentMethod = normalizedSplits.splits.length === 1
        ? normalizedSplits.splits[0]!.method
        : "combinado";

      const [p] = await tx.insert(payments).values({
        policyId: installmentRow.policyId,
        installmentId: installmentRow.id,
        amount: installmentRow.amount,
        paymentMethod: resolvedPaymentMethod,
        paymentDate: body.paymentDate || toArgentinaCalendarDay(),
        notes: body.notes || null,
        status: "confirmado",
        // Nace YA rendido — ver comentario del endpoint. Nunca debe
        // ofrecerse en /remittances/pending ni en los selectores de cobro
        // (que ya excluyen policy_installments.rendered=1, no payments.
        // rendered, así que esto es lo único que lo saca de circulación).
        rendered: 1,
        renderedAt: new Date(),
        createdBy: user?.id || null,
      }).returning();

      for (const s of splitsWithChecks) {
        const [insertedSplit] = await tx.insert(paymentSplits).values({
          paymentId: p!.id, method: s.method, amountCents: s.amountCents, notes: s.notes,
        }).returning();
        if (s.checks.length > 0) {
          await tx.insert(receivedChecks).values(s.checks.map((chk) => ({
            paymentSplitId: insertedSplit!.id,
            checkNumber: chk.checkNumber,
            bankName: chk.bankName,
            bankCode: chk.bankCode,
            drawerName: chk.drawerName,
            drawerDocument: chk.drawerDocument,
            issueDate: chk.issueDate,
            dueDate: chk.dueDate,
            amountCents: chk.amountCents,
            currency: chk.currency,
            status: "en_cartera",
            notes: chk.notes,
            receivedAt: new Date(),
            createdBy: user.id,
            createdAt: new Date(),
            updatedAt: new Date(),
          })));
        }
      }

      // Cierre atómico: la cuota real queda pagada y el ítem de rendición
      // deja de estar adeudado — nunca se toca remittances (la rendición
      // original) ni se crea una allocation nueva (sección "NO" del pedido).
      await tx.update(policyInstallments).set({ status: "pagada" }).where(eq(policyInstallments.id, installmentRow.id));
      await tx.update(remittanceItems).set({ debtorStatus: "pagado", paidAt: new Date() }).where(eq(remittanceItems.id, id));

      return p!;
    });

    const splitsRows = await db.select().from(paymentSplits).where(eq(paymentSplits.paymentId, payment.id)).all();
    return c.json({ ok: true, payment: { ...payment, splits: splitsRows } }, 201);
  } catch (e: any) {
    if (e instanceof RemittanceAllocationValidationError) {
      return c.json({ error: e.message }, 409);
    }
    console.error("[POST /remittances/items/:id/collect]", e?.message, e);
    return c.json({ error: "No se pudo registrar el cobro" }, 500);
  }
}));

// GET /api/remittances/uncollected — cuotas no cobradas y no rendidas (para rendir sin cobro previo)
// Filtros opcionales: ?insured=&policy=&company=&month=YYYY-MM
app.get("/remittances/uncollected", requireAuth(async (c: any) => {
  const { insured: insuredQ, policy: policyQ, company: companyQ, month } = c.req.query();

  let rows = await db
    .select({
      id: policyInstallments.id,
      policyId: policyInstallments.policyId,
      number: policyInstallments.number,
      dueDate: policyInstallments.dueDate,
      amount: policyInstallments.amount,
      status: policyInstallments.status,
      insuredName: insureds.name,
      policyNumber: policies.policyNumber,
      companyName: companies.name,
    })
    .from(policyInstallments)
    .innerJoin(policies, eq(policyInstallments.policyId, policies.id))
    .innerJoin(insureds, eq(policies.insuredId, insureds.id))
    .innerJoin(companies, eq(policies.companyId, companies.id))
    .where(and(
      ne(policyInstallments.status, "pagada"),
      ne(policyInstallments.status, "no_exigible"),
      // Migración 0035: una cuota duplicada no es una deuda real — nunca debe
      // ofrecerse para declararse "adeudada" en una rendición nueva.
      excludeDuplicateInstallments(),
      eq(policyInstallments.rendered, 0),
      ne(policies.status, "cancelada"),
    ))
    .orderBy(asc(policyInstallments.dueDate))
    .all();

  if (insuredQ) rows = rows.filter((r: any) => r.insuredName?.toLowerCase().includes(insuredQ.toLowerCase()));
  if (policyQ) rows = rows.filter((r: any) => r.policyNumber?.toLowerCase().includes(policyQ.toLowerCase()));
  if (companyQ) rows = rows.filter((r: any) => r.companyName?.toLowerCase().includes(companyQ.toLowerCase()));
  if (month) rows = rows.filter((r: any) => r.dueDate?.startsWith(month));

  return c.json(rows);
}));

// Migración 0037 — parte del importe de contado que le toca a cada cuota del
// contado (payments con cash_period_payment_id), para los payments pedidos.
// El reparto (apportionCashPeriodChildrenCents) se hace siempre sobre TODAS
// las cuotas de cada contado, aunque se pidan solo algunas: así el resultado
// por cuota es idéntico en POST /remittances y en Caja.
async function loadCashPeriodChildCents(
  requested: ReadonlyArray<{ paymentId: number; cashPeriodPaymentId: number }>,
): Promise<Map<number, number>> {
  const result = new Map<number, number>();
  const cppIds = [...new Set(requested.map((r) => r.cashPeriodPaymentId))];
  if (cppIds.length === 0) return result;
  const [cppRows, allChildren] = await Promise.all([
    db.select({ id: cashPeriodPayments.id, cashAmountCents: cashPeriodPayments.cashAmountCents })
      .from(cashPeriodPayments).where(inArray(cashPeriodPayments.id, cppIds)).all(),
    db.select({ id: payments.id, amount: payments.amount, cashPeriodPaymentId: payments.cashPeriodPaymentId })
      .from(payments).where(inArray(payments.cashPeriodPaymentId, cppIds)).all(),
  ]);
  for (const cpp of cppRows) {
    const children = allChildren
      .filter((ch) => ch.cashPeriodPaymentId === cpp.id)
      .map((ch) => ({ paymentId: ch.id, nominalCents: Math.round(ch.amount * 100) }));
    for (const [paymentId, cents] of apportionCashPeriodChildrenCents(cpp.cashAmountCents, children)) result.set(paymentId, cents);
  }
  return result;
}

// Cobros de contado por período (Migración 0034) que GET /remittances/pending
// debe considerar: todos los que tengan algún payment hijo pendiente en la
// lista (para ocultar esos hijos, sea cual sea el estado del contado) más
// todos los confirmados sin rendir (para ofrecerlos, o mostrarlos bloqueados
// si sus hijos no acompañan — ver decideCashPeriodPending).
async function loadCashPeriodPendingSources(pendingBatchIds: number[]): Promise<CashPeriodPendingSource[]> {
  const unrenderedConfirmed = and(eq(cashPeriodPayments.status, "confirmado"), eq(cashPeriodPayments.rendered, 0));
  const cppRows = await db.select().from(cashPeriodPayments)
    .where(pendingBatchIds.length > 0 ? or(inArray(cashPeriodPayments.paymentBatchId, pendingBatchIds), unrenderedConfirmed) : unrenderedConfirmed)
    .all();
  if (cppRows.length === 0) return [];

  const batchIds = cppRows.map((r) => r.paymentBatchId);
  const policyIds = [...new Set(cppRows.map((r) => r.policyId))];
  const rebillingIds = [...new Set(cppRows.map((r) => r.rebillingId).filter((id): id is number => id != null))];

  const [batchRows, splitRows, childRows, policyRows, rebillingRows, adjustmentRows] = await Promise.all([
    db.select().from(paymentBatches).where(inArray(paymentBatches.id, batchIds)).all(),
    db.select().from(paymentBatchSplits).where(inArray(paymentBatchSplits.batchId, batchIds)).orderBy(asc(paymentBatchSplits.id)).all(),
    db.select({
      id: payments.id, batchId: payments.batchId, status: payments.status, rendered: payments.rendered,
      cashPeriodPaymentId: payments.cashPeriodPaymentId,
    }).from(payments).where(inArray(payments.batchId, batchIds)).all(),
    db.select({
      id: policies.id, policyNumber: policies.policyNumber, startDate: policies.startDate, endDate: policies.endDate,
      insuredName: insureds.name, companyName: companies.name,
    }).from(policies)
      .leftJoin(insureds, eq(policies.insuredId, insureds.id))
      .leftJoin(companies, eq(policies.companyId, companies.id))
      .where(inArray(policies.id, policyIds)).all(),
    rebillingIds.length > 0
      ? db.select({ id: rebillings.id, billingStart: rebillings.billingStart, billingEnd: rebillings.billingEnd })
        .from(rebillings).where(inArray(rebillings.id, rebillingIds)).all()
      : Promise.resolve([] as { id: number; billingStart: string; billingEnd: string }[]),
    // Ajustes por redondeo del cobro: solo para informar el excedente positivo
    // autorizado (POST /remittances lo recalcula dentro de su transacción).
    db.select({ paymentBatchId: paymentAmountAdjustments.paymentBatchId, amountCents: paymentAmountAdjustments.amountCents })
      .from(paymentAmountAdjustments).where(inArray(paymentAmountAdjustments.paymentBatchId, batchIds)).all(),
  ]);
  const adjustmentsByBatchId = new Map<number, { amountCents: number }[]>();
  for (const a of adjustmentRows) {
    if (a.paymentBatchId == null) continue;
    const arr = adjustmentsByBatchId.get(a.paymentBatchId) ?? [];
    arr.push({ amountCents: a.amountCents });
    adjustmentsByBatchId.set(a.paymentBatchId, arr);
  }

  const splitIds = splitRows.map((s) => s.id);
  const checkRows = splitIds.length > 0
    ? await db.select({ batchSplitId: receivedChecks.batchSplitId, amountCents: receivedChecks.amountCents })
      .from(receivedChecks).where(inArray(receivedChecks.batchSplitId, splitIds)).all()
    : [];
  const checksBySplitId = new Map<number, { amountCents: number }[]>();
  for (const chk of checkRows) {
    if (chk.batchSplitId == null) continue;
    const arr = checksBySplitId.get(chk.batchSplitId) ?? [];
    arr.push({ amountCents: chk.amountCents });
    checksBySplitId.set(chk.batchSplitId, arr);
  }
  const splitsByBatchId = new Map<number, CashPeriodPendingSource["splits"][number][]>();
  for (const s of splitRows) {
    const arr = splitsByBatchId.get(s.batchId) ?? [];
    arr.push({ method: s.method, amountCents: s.amountCents, notes: s.notes, checks: checksBySplitId.get(s.id) ?? [] });
    splitsByBatchId.set(s.batchId, arr);
  }
  // Migración 0037: hijos del contado = cash_period_payment_id; cualquier
  // otro hijo del mismo lote (cuota común) vuelve el lote "mixto".
  const childrenByCashPeriodId = new Map<number, CashPeriodPendingSource["children"][number][]>();
  const mixedBatchIds = new Set<number>();
  for (const ch of childRows) {
    if (ch.batchId == null) continue;
    if (ch.cashPeriodPaymentId == null) { mixedBatchIds.add(ch.batchId); continue; }
    const arr = childrenByCashPeriodId.get(ch.cashPeriodPaymentId) ?? [];
    arr.push({ paymentId: ch.id, status: ch.status, rendered: ch.rendered });
    childrenByCashPeriodId.set(ch.cashPeriodPaymentId, arr);
  }
  const batchById = new Map(batchRows.map((b) => [b.id, b]));
  const policyById = new Map(policyRows.map((p) => [p.id, p]));
  const rebillingById = new Map(rebillingRows.map((r) => [r.id, r]));

  return cppRows.map((cpp) => {
    const batch = batchById.get(cpp.paymentBatchId);
    const policy = policyById.get(cpp.policyId);
    const rebilling = cpp.rebillingId != null ? rebillingById.get(cpp.rebillingId) : undefined;
    return {
      paymentBatchId: cpp.paymentBatchId,
      cashPeriodPaymentId: cpp.id,
      status: cpp.status,
      rendered: cpp.rendered,
      policyId: cpp.policyId,
      rebillingId: cpp.rebillingId,
      nominalAmountCents: cpp.nominalAmountCents,
      cashAmountCents: cpp.cashAmountCents,
      discountAmountCents: cpp.discountAmountCents,
      batch: batch
        ? {
          status: batch.status, paymentDate: batch.paymentDate, totalReceivedCents: batch.totalReceivedCents,
          receivedAmountCents: batch.receivedAmountCents, notes: batch.notes,
        }
        : null,
      splits: splitsByBatchId.get(cpp.paymentBatchId) ?? [],
      children: childrenByCashPeriodId.get(cpp.id) ?? [],
      mixedBatch: mixedBatchIds.has(cpp.paymentBatchId),
      roundingAdjustments: adjustmentsByBatchId.get(cpp.paymentBatchId) ?? [],
      policyNumber: policy?.policyNumber ?? null,
      insuredName: policy?.insuredName ?? null,
      companyName: policy?.companyName ?? null,
      // Período del contado: la refacturación cobrada, o la vigencia de la
      // póliza para el período de emisión (rebillingId null).
      periodStart: cpp.rebillingId != null ? rebilling?.billingStart ?? null : policy?.startDate ?? null,
      periodEnd: cpp.rebillingId != null ? rebilling?.billingEnd ?? null : policy?.endDate ?? null,
    };
  });
}

// GET /api/remittances/pending — cobros aún no rendidos (para seleccionar al crear rendición)
app.get("/remittances/pending", requireAuth(async (c: any) => {
  // payments no rendidos y confirmados
  const pendingPaymentsRaw = await db
    .select({
      id: payments.id,
      amount: payments.amount,
      paymentMethod: payments.paymentMethod,
      paymentDate: payments.paymentDate,
      policyId: payments.policyId,
      batchId: payments.batchId,
      cashPeriodPaymentId: payments.cashPeriodPaymentId,
      manualPayer: payments.manualPayer,
      manualPolicyNumber: payments.manualPolicyNumber,
      manualCompany: payments.manualCompany,
      notes: payments.notes,
      insuredName: insureds.name,
      policyNumber: policies.policyNumber,
      companyName: companies.name,
      installmentDueDate: policyInstallments.dueDate,
      paymentDueDate: payments.dueDate,
    })
    .from(payments)
    .leftJoin(policies, eq(payments.policyId, policies.id))
    .leftJoin(insureds, eq(policies.insuredId, insureds.id))
    .leftJoin(companies, eq(policies.companyId, companies.id))
    .leftJoin(policyInstallments, eq(payments.installmentId, policyInstallments.id))
    .where(and(eq(payments.rendered, 0), eq(payments.status, "confirmado")))
    .orderBy(desc(payments.paymentDate))
    .all();

  // Migración 0034: un cobro de contado se rinde entero, como UN ítem
  // source="payment_batch" — sus payments hijos (nominal por cuota, sin
  // splits propios) nunca se listan sueltos. Lotes normales y pagos
  // standalone siguen igual que antes.
  const pendingBatchIds = [...new Set(pendingPaymentsRaw.map((p) => p.batchId).filter((id): id is number => id != null))];
  const cashPeriodSources = await loadCashPeriodPendingSources(pendingBatchIds);
  // Solo se ocultan las cuotas del contado; las cuotas comunes de un lote
  // mixto se listan y rinden como cualquier hijo de lote.
  const pendingPayments = excludeCashPeriodChildren(pendingPaymentsRaw);
  const cashPeriodItems = cashPeriodSources
    .map(buildCashPeriodPendingItem)
    .filter((item): item is NonNullable<typeof item> => item !== null);

  // cashEntries no rendidas — nunca una anulada (ej. el recargo Pronto Pago
  // de un payment_batches cancelado, ver POST /payment-batches/:id/cancel).
  // Defensa adicional: POST /remittances ya rechaza igual cualquier
  // cash_entry de tipo pronto_pago_surcharge enviado a mano, pero no tiene
  // sentido seguir ofreciéndola acá para elegir.
  const pendingEntries = await db.select().from(cashEntries)
    .where(and(eq(cashEntries.rendered, 0), eq(cashEntries.status, "activo")))
    .orderBy(desc(cashEntries.paymentDate))
    .all();

  const pendingPaymentIds = pendingPayments.map((p: any) => p.id as number);
  // paymentId → importe GUARDADO del recargo (cash_entries.amount): un recargo
  // histórico conserva su monto aunque SURCHARGE_AMOUNT haya cambiado después.
  const surchargeAmountByPaymentId = new Map<number, number>();
  // Etapa 3B: se expone el desglose de splits y su grupo (own/direct_company)
  // de forma aditiva — paymentMethod puede seguir siendo "combinado" (útil
  // para listados legacy), pero el modal de rendición necesita esto para
  // clasificar correctamente propios vs. directo a compañía sin adivinar a
  // partir de un string resumen que no representa ningún método real.
  const splitsByPaymentId = new Map<number, { method: string; amountCents: number; notes: string | null }[]>();
  if (pendingPaymentIds.length > 0) {
    const sRows = await db.select({ paymentId: cashEntries.paymentId, amount: cashEntries.amount })
      .from(cashEntries)
      .where(and(inArray(cashEntries.paymentId, pendingPaymentIds), eq(cashEntries.entryType, "pronto_pago_surcharge"), eq(cashEntries.rendered, 0)))
      .all();
    for (const s of sRows) { if (s.paymentId != null) surchargeAmountByPaymentId.set(s.paymentId, s.amount); }

    const splitRows = await db.select({
      paymentId: paymentSplits.paymentId, method: paymentSplits.method,
      amountCents: paymentSplits.amountCents, notes: paymentSplits.notes,
    }).from(paymentSplits).where(inArray(paymentSplits.paymentId, pendingPaymentIds))
      .orderBy(asc(paymentSplits.id)).all();
    for (const s of splitRows) {
      const arr = splitsByPaymentId.get(s.paymentId) ?? [];
      arr.push({ method: s.method, amountCents: s.amountCents, notes: s.notes });
      splitsByPaymentId.set(s.paymentId, arr);
    }
  }

  const result = [
    ...pendingPayments.map((p: any) => {
      const splits = splitsByPaymentId.get(p.id) ?? [];
      const paymentGroup: SplitGroup | null = splits.length > 0 ? classifySplitGroup(splits) : null;
      const hasSurcharge = surchargeAmountByPaymentId.has(p.id) && String(p.companyName ?? p.manualCompany ?? "").toLowerCase().includes("rivadavia");
      return {
        source: "payment" as const,
        sourceId: p.id,
        amount: p.amount,
        paymentMethod: p.paymentMethod,
        // Rendición por cuota (Migración 0029): el frontend necesita saber
        // si este payment es hijo de un cobro por lote (batchId != null) para
        // saber si el "medio de rendición" que el usuario elija en el modal
        // realmente reemplaza el instrumento contable (hijo de lote, sí) o
        // es solo informativo (standalone, pendiente de backend — ver
        // resolveStandalonePaymentInstruments, que sigue atado a los
        // payment_splits reales).
        batchId: p.batchId,
        paymentDate: p.paymentDate,
        dueDate: (p.installmentDueDate as string | null) ?? (p.paymentDueDate as string | null) ?? null,
        clientName: p.insuredName || p.manualPayer || "—",
        policyNumber: p.policyNumber || p.manualPolicyNumber || "—",
        companyName: p.companyName || p.manualCompany || "—",
        notes: p.notes,
        // Defensa (hotfix Pronto Pago Rivadavia): igual que en POST
        // /remittances, la sola presencia del cash_entry no alcanza — si el
        // pago fue editado después a otra compañía sin pasar por
        // applyProntoPagoSurcharge, el cash_entry puede haber quedado
        // huérfano. Re-validar contra la compañía ACTUAL evita que el
        // preview del modal muestre un recargo que el backend no va a
        // cobrar (y viceversa).
        hasSurcharge,
        // Importe guardado del recargo (null si no aplica) — el preview del
        // modal suma ESTE valor, igual que POST /remittances (s.amount).
        surchargeAmount: hasSurcharge ? surchargeAmountByPaymentId.get(p.id)! : null,
        splits,
        paymentGroup,
      };
    }),
    ...pendingEntries.map((e: any) => ({
      source: "cash_entry" as const,
      sourceId: e.id,
      amount: e.amount,
      paymentMethod: e.paymentMethod,
      paymentDate: e.paymentDate,
      dueDate: (e.dueDate as string | null) ?? null,
      clientName: e.clientName,
      policyNumber: e.policyNumber || "—",
      companyName: e.companyName || "—",
      notes: e.notes,
      entryType: e.entryType,
      splits: null as null,
      paymentGroup: (isDirectCompanyPaymentMethod(e.paymentMethod as string) ? "direct_company" : "own") as SplitGroup,
    })),
    ...cashPeriodItems,
  ].sort((a, b) => (b.paymentDate ?? "").localeCompare(a.paymentDate ?? ""));

  return c.json(result);
}));

// GET /api/remittances/adeudados — items adeudados no cobrados aún
app.get("/remittances/adeudados", requireAuth(async (c: any) => {
  const items = await db.select({
    id: remittanceItems.id,
    remittanceId: remittanceItems.remittanceId,
    source: remittanceItems.source,
    sourceId: remittanceItems.sourceId,
    amount: remittanceItems.amount,
    clientName: remittanceItems.clientName,
    policyNumber: remittanceItems.policyNumber,
    companyName: remittanceItems.companyName,
    paymentMethod: remittanceItems.paymentMethod,
    createdAt: remittanceItems.createdAt,
    paidAt: remittanceItems.paidAt,
    remittanceDate: remittances.date,
    remittanceCanal: remittances.canal,
  })
    .from(remittanceItems)
    .innerJoin(remittances, eq(remittanceItems.remittanceId, remittances.id))
    .where(eq(remittanceItems.debtorStatus, "adeudado"))
    .orderBy(desc(remittances.date))
    .all();

  // Solo los no pagados (paidAt null)
  const unpaid = items.filter((i: any) => !i.paidAt);
  return c.json(unpaid);
}));

// ─────────────────────────────────────────────────────────────────────────────
// GASTOS (cash expenses)
// ─────────────────────────────────────────────────────────────────────────────

// GET /api/cash/expenses
// ?month=YYYY-MM → solo los gastos con `date` en [1.º del mes, 1.º del mes
// siguiente) — listado de Cobranzas → Gastos. Sin parámetro o ?month=all →
// histórico completo (lo que lee Caja; sus totales salen de /cash/summary,
// que no pasa por acá). Cualquier otro valor → 400.
app.get("/cash/expenses", requireAuth(async (c: any) => {
  const user = c.get("user");
  const isAdmin = user?.role === "admin";
  const monthQuery = parseExpensesMonthQuery(c.req.query("month"));
  if (!monthQuery.ok)
    return c.json({ error: "month inválido. Formato esperado: YYYY-MM o all" }, 400);
  const conditions = [ne(cashExpenses.status, "anulado")];
  if (!isAdmin) conditions.push(eq(cashExpenses.type, "gasto_operativo"));
  if (monthQuery.month) {
    const { from, toExclusive } = expensesMonthRange(monthQuery.month);
    conditions.push(gte(cashExpenses.date, from), lt(cashExpenses.date, toExclusive));
  }
  const rows = await db.select().from(cashExpenses).where(and(...conditions)).orderBy(desc(cashExpenses.date)).all();
  return c.json(rows);
}));

// POST /api/cash/expenses
app.post("/cash/expenses", requireAuth(async (c: any) => {
  const user = c.get("user");
  const isAdmin = user?.role === "admin";
  const body = await c.req.json();

  if (!body.date || !CAJA_DATE_RE.test(body.date) || !cajaIsRealDate(body.date))
    return c.json({ error: "Fecha inválida. Formato esperado: YYYY-MM-DD" }, 400);

  const amount = Number(body.amount);
  if (isNaN(amount) || amount <= 0)
    return c.json({ error: "El monto debe ser mayor a cero" }, 400);

  const type = body.type ?? "gasto_operativo";
  if (!["gasto_operativo", "sueldo"].includes(type))
    return c.json({ error: "type inválido. Valores: gasto_operativo | sueldo" }, 400);
  if (type === "sueldo" && !isAdmin)
    return c.json({ error: "Solo administradores pueden registrar sueldos" }, 403);

  const paymentMethod = body.paymentMethod ?? "efectivo";
  if (!["efectivo", "transferencia"].includes(paymentMethod))
    return c.json({ error: "paymentMethod inválido. Valores: efectivo | transferencia" }, 400);

  const status = body.status ?? "registrado";
  if (!["registrado", "conciliado", "anulado"].includes(status))
    return c.json({ error: "status inválido. Valores: registrado | conciliado | anulado" }, 400);
  if (status === "conciliado" && !isAdmin)
    return c.json({ error: "Solo administradores pueden marcar gastos como conciliados" }, 403);

  const payeeName = body.payeeName || null;
  const salaryPeriod = body.salaryPeriod || null;

  if (type === "sueldo") {
    if (!payeeName)
      return c.json({ error: "Para sueldos, payeeName es obligatorio" }, 400);
    if (!salaryPeriod || !CAJA_MONTH_RE.test(salaryPeriod))
      return c.json({ error: "Para sueldos, salaryPeriod es obligatorio y debe tener formato YYYY-MM" }, 400);
  }
  if (salaryPeriod && !CAJA_MONTH_RE.test(salaryPeriod))
    return c.json({ error: "salaryPeriod inválido. Formato esperado: YYYY-MM" }, 400);

  const reconciledAt = status === "conciliado" ? new Date() : null;

  const result = await db.insert(cashExpenses).values({
    date: body.date,
    description: body.description,
    amount,
    category: body.category || null,
    notes: body.notes || null,
    type,
    paymentMethod,
    payeeName,
    salaryPeriod,
    status,
    reconciledAt,
    createdBy: user.id,
  }).returning().get();
  return c.json(result, 201);
}));

// PUT /api/cash/expenses/:id
app.put("/cash/expenses/:id", requireAuth(async (c: any) => {
  const user = c.get("user");
  const isAdmin = user?.role === "admin";
  const id = Number(c.req.param("id"));
  const body = await c.req.json();

  const existing = await db.select().from(cashExpenses).where(eq(cashExpenses.id, id)).get();
  if (!existing) return c.json({ error: "No encontrado" }, 404);
  if (existing.type === "sueldo" && !isAdmin)
    return c.json({ error: "Solo administradores pueden modificar sueldos" }, 403);

  if (!body.date || !CAJA_DATE_RE.test(body.date) || !cajaIsRealDate(body.date))
    return c.json({ error: "Fecha inválida. Formato esperado: YYYY-MM-DD" }, 400);

  const amount = Number(body.amount);
  if (isNaN(amount) || amount <= 0)
    return c.json({ error: "El monto debe ser mayor a cero" }, 400);

  const type = body.type ?? existing.type ?? "gasto_operativo";
  if (!["gasto_operativo", "sueldo"].includes(type))
    return c.json({ error: "type inválido. Valores: gasto_operativo | sueldo" }, 400);
  if (type === "sueldo" && !isAdmin)
    return c.json({ error: "Solo administradores pueden registrar sueldos" }, 403);

  const paymentMethod = body.paymentMethod ?? existing.paymentMethod ?? "efectivo";
  if (!["efectivo", "transferencia"].includes(paymentMethod))
    return c.json({ error: "paymentMethod inválido. Valores: efectivo | transferencia" }, 400);

  const status = body.status ?? existing.status ?? "registrado";
  if (!["registrado", "conciliado", "anulado"].includes(status))
    return c.json({ error: "status inválido. Valores: registrado | conciliado | anulado" }, 400);
  if (status === "conciliado" && !isAdmin)
    return c.json({ error: "Solo administradores pueden marcar gastos como conciliados" }, 403);

  const payeeName = body.payeeName !== undefined ? (body.payeeName || null) : existing.payeeName;
  const salaryPeriod = body.salaryPeriod !== undefined ? (body.salaryPeriod || null) : existing.salaryPeriod;

  if (type === "sueldo") {
    if (!payeeName)
      return c.json({ error: "Para sueldos, payeeName es obligatorio" }, 400);
    if (!salaryPeriod || !CAJA_MONTH_RE.test(salaryPeriod))
      return c.json({ error: "Para sueldos, salaryPeriod es obligatorio y debe tener formato YYYY-MM" }, 400);
  }
  if (salaryPeriod && !CAJA_MONTH_RE.test(salaryPeriod))
    return c.json({ error: "salaryPeriod inválido. Formato esperado: YYYY-MM" }, 400);

  let reconciledAt: Date | null = existing.reconciledAt ?? null;
  if (status === "conciliado" && !reconciledAt) reconciledAt = new Date();
  if (status !== "conciliado") reconciledAt = null;

  const result = await db.update(cashExpenses).set({
    date: body.date,
    description: body.description,
    amount,
    category: body.category !== undefined ? (body.category || null) : existing.category,
    notes: body.notes !== undefined ? (body.notes || null) : existing.notes,
    type,
    paymentMethod,
    payeeName,
    salaryPeriod,
    status,
    reconciledAt,
  }).where(eq(cashExpenses.id, id)).returning().get();
  return c.json(result);
}));

// DELETE /api/cash/expenses/:id — soft-delete: marca status = 'anulado'.
app.delete("/cash/expenses/:id", requireAuth(async (c: any) => {
  const user = c.get("user");
  const isAdmin = user?.role === "admin";
  const id = Number(c.req.param("id"));
  const existing = await db.select().from(cashExpenses).where(eq(cashExpenses.id, id)).get();
  if (!existing) return c.json({ error: "No encontrado" }, 404);
  if (existing.type === "sueldo" && !isAdmin)
    return c.json({ error: "Solo administradores pueden anular sueldos" }, 403);
  await db.update(cashExpenses).set({ status: "anulado" }).where(eq(cashExpenses.id, id));
  return c.json({ ok: true, anulado: true });
}));

// ─── COMISIONES ──────────────────────────────────────────────────────────────

// GET /api/cash/commissions
app.get("/cash/commissions", requireAdmin(async (c: any) => {
  const rows = await db
    .select({
      id: commissionEntries.id,
      date: commissionEntries.date,
      amount: commissionEntries.amount,
      companyId: commissionEntries.companyId,
      companyName: companies.name,
      notes: commissionEntries.notes,
      paymentMethod: commissionEntries.paymentMethod,
      periodMonth: commissionEntries.periodMonth,
      status: commissionEntries.status,
      createdBy: commissionEntries.createdBy,
      createdAt: commissionEntries.createdAt,
    })
    .from(commissionEntries)
    .leftJoin(companies, eq(commissionEntries.companyId, companies.id))
    .orderBy(desc(commissionEntries.date))
    .all();
  return c.json(rows);
}));

// POST /api/cash/commissions
app.post("/cash/commissions", requireAdmin(async (c: any) => {
  const user = c.get("cajaUser") || c.get("user");
  const body = await c.req.json();

  if (!body.date || !CAJA_DATE_RE.test(body.date) || !cajaIsRealDate(body.date))
    return c.json({ error: "Fecha inválida. Formato esperado: YYYY-MM-DD" }, 400);

  const amount = Number(body.amount);
  if (isNaN(amount) || amount <= 0)
    return c.json({ error: "El monto debe ser mayor a cero" }, 400);

  const paymentMethod = body.paymentMethod ?? "transferencia";
  if (!["efectivo", "transferencia"].includes(paymentMethod))
    return c.json({ error: "paymentMethod inválido. Valores: efectivo | transferencia" }, 400);

  const periodMonth = body.periodMonth ?? null;
  if (periodMonth !== null && !CAJA_MONTH_RE.test(periodMonth))
    return c.json({ error: "periodMonth inválido. Formato esperado: YYYY-MM (ej. 2025-06)" }, 400);

  const status = body.status ?? "registrado";
  if (!["registrado", "anulado"].includes(status))
    return c.json({ error: "status inválido. Valores: registrado | anulado" }, 400);

  const result = await db.insert(commissionEntries).values({
    companyId: body.companyId ? Number(body.companyId) : null,
    date: body.date,
    amount,
    notes: body.notes || null,
    paymentMethod,
    periodMonth,
    status,
    createdBy: user?.id ?? null,
  }).returning().get();
  return c.json(result, 201);
}));

// PUT /api/cash/commissions/:id
app.put("/cash/commissions/:id", requireAdmin(async (c: any) => {
  const id = Number(c.req.param("id"));
  const body = await c.req.json();

  if (!body.date || !CAJA_DATE_RE.test(body.date) || !cajaIsRealDate(body.date))
    return c.json({ error: "Fecha inválida. Formato esperado: YYYY-MM-DD" }, 400);

  const amount = Number(body.amount);
  if (isNaN(amount) || amount <= 0)
    return c.json({ error: "El monto debe ser mayor a cero" }, 400);

  const paymentMethod = body.paymentMethod ?? "transferencia";
  if (!["efectivo", "transferencia"].includes(paymentMethod))
    return c.json({ error: "paymentMethod inválido. Valores: efectivo | transferencia" }, 400);

  const periodMonth = body.periodMonth ?? null;
  if (periodMonth !== null && !CAJA_MONTH_RE.test(periodMonth))
    return c.json({ error: "periodMonth inválido. Formato esperado: YYYY-MM" }, 400);

  const status = body.status ?? "registrado";
  if (!["registrado", "anulado"].includes(status))
    return c.json({ error: "status inválido. Valores: registrado | anulado" }, 400);

  const result = await db.update(commissionEntries).set({
    companyId: body.companyId ? Number(body.companyId) : null,
    date: body.date,
    amount,
    notes: body.notes || null,
    paymentMethod,
    periodMonth,
    status,
  }).where(eq(commissionEntries.id, id)).returning().get();
  if (!result) return c.json({ error: "No encontrado" }, 404);
  return c.json(result);
}));

// DELETE /api/cash/commissions/:id — soft-delete: marca status = 'anulado'.
// Se preserva el historial ahora que existe el campo status; el DELETE físico
// quedaría sin audit trail y rompería cálculos retrospectivos.
app.delete("/cash/commissions/:id", requireAdmin(async (c: any) => {
  const id = Number(c.req.param("id"));
  const result = await db.update(commissionEntries)
    .set({ status: "anulado" })
    .where(eq(commissionEntries.id, id))
    .returning().get();
  if (!result) return c.json({ error: "No encontrado" }, 404);
  return c.json({ ok: true, anulado: true });
}));

// ─── IVA ─────────────────────────────────────────────────────────────────────

// GET /api/cash/iva
app.get("/cash/iva", requireAdmin(async (c: any) => {
  const rows = await db
    .select({ id: ivaEntries.id, date: ivaEntries.date, amount: ivaEntries.amount, companyId: ivaEntries.companyId, companyName: companies.name, notes: ivaEntries.notes, createdAt: ivaEntries.createdAt })
    .from(ivaEntries)
    .leftJoin(companies, eq(ivaEntries.companyId, companies.id))
    .orderBy(desc(ivaEntries.date))
    .all();
  return c.json(rows);
}));

// POST /api/cash/iva
app.post("/cash/iva", requireAdmin(async (c: any) => {
  const body = await c.req.json();
  const result = await db.insert(ivaEntries).values({
    companyId: body.companyId ? Number(body.companyId) : null,
    date: body.date,
    amount: Number(body.amount),
    notes: body.notes || null,
  }).returning().get();
  return c.json(result, 201);
}));

// PUT /api/cash/iva/:id
app.put("/cash/iva/:id", requireAdmin(async (c: any) => {
  const id = Number(c.req.param("id"));
  const body = await c.req.json();
  const result = await db.update(ivaEntries).set({
    companyId: body.companyId ? Number(body.companyId) : null,
    date: body.date,
    amount: Number(body.amount),
    notes: body.notes || null,
  }).where(eq(ivaEntries.id, id)).returning().get();
  if (!result) return c.json({ error: "No encontrado" }, 404);
  return c.json(result);
}));

// DELETE /api/cash/iva/:id
app.delete("/cash/iva/:id", requireAdmin(async (c: any) => {
  const id = Number(c.req.param("id"));
  await db.delete(ivaEntries).where(eq(ivaEntries.id, id));
  return c.json({ ok: true });
}));

// ─────────────────────────────────────────────────────────────────────────────

export default app;
export type AppType = typeof app;

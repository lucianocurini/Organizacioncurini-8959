import React, { useState, useEffect, useRef } from "react";
import { AppLayout } from "@/components/layout/AppLayout";
import { api } from "@/lib/api";
import { useAuth } from "../lib/auth";
import { toast } from "sonner";
import {
  DollarSign, Plus, Search, TrendingUp, CreditCard,
  Banknote, ArrowRightLeft, Trash2, Edit2, X, ChevronDown, Link, CheckSquare,
  ClipboardList, AlertCircle, ChevronRight, ReceiptText, Building2, Check, ShoppingCart, Save, Layers, Ban, Info,
  ChevronLeft,
} from "lucide-react";
import { useLocation, useSearch } from "wouter";
import {
  EXPENSES_ALL_MONTHS, formatExpensesMonthLabel, isValidExpensesMonth, shiftExpensesMonth,
  type ExpensesMonthSelection,
} from "../../lib/expenses-month";
import {
  buildExpensesListUrl, buildGastosPath, describeSavedOutsideSelection, expensesEmptyLabel,
  expensesTotalLabel, isGastosTabInSearch, resolveGastosMonthFromSearch, sumExpensesCents,
} from "@/lib/gastos-month-filter";
import { PendingInstallmentsBatchTab } from "@/components/payments/PendingInstallmentsBatchTab";
import { cn, formatCurrency as _fc, formatCurrencyCents } from "@/lib/utils";
import { toArgentinaCalendarDay, shiftArgentinaMonth } from "../../lib/dates/argentina-date";
import {
  splitsFromPayment, computeSplitTotals, groupSplitsByMethod,
  SINGLE_SPLIT_MISMATCH_MESSAGE, isImputarButtonDisabled,
} from "@/lib/payment-splits-form";
import {
  type BatchSplitFormRow, type CheckFormRow,
  createBatchSplitRow, addBatchSplitRow, removeBatchSplitRow, updateBatchSplitRow,
  syncSingleBatchSplitAmount, addCheckToSplit, removeCheckFromSplit, updateCheckInSplit,
  validateBatchSplitsForm, updateSplitMethodPreservingChecks, splitsToPaymentSplitsPayload,
} from "@/lib/payment-batch-form";
import { CheckSubForm } from "@/components/payments/CheckSubForm";
import {
  getPendingItemPaymentGroup, isBatchChildPendingPayment,
  computeDefaultRendicionMethod, attachRendicionMethod, CONTABLE_METHODS,
  RENDICION_METHOD_LABELS, getRendicionItemMethodLabel,
  isCashPeriodPendingItem, isMixedCashPeriodPendingItem, isPendingItemSelectable, canMarkPendingItemAsDebtor, resolveRendicionItemDebtorStatus,
  describeCashPeriodPendingItem, formatCuotasCount, countRendicionCuotas,
} from "@/lib/rendicion-pending";
import { computeRendicionSurcharge } from "@/lib/rendicion-surcharge";
import { RendicionChequesPicker } from "@/components/payments/RendicionChequesPicker";
import {
  type AvailableCheck, chequeSelectionError, defaultDeliveryCompanyId, destinationAmountCents, sumCheckCents,
} from "@/lib/rendicion-checks";
import { computeRendicionAmounts, itemAuthorizedExcessCents } from "@/lib/rendicion-rounding";
import { SURCHARGE_AMOUNT } from "../../lib/payments/batches";
import {
  type CashPeriodGroup, type CashPeriodSearchRow,
  resolveCashPeriodModalityAvailability, resolveSelectedCashPeriodCandidate,
  buildCashPeriodGroupFromCandidate, cashPeriodCandidateKey, cashPeriodCandidateLabel, buildCashPeriodSearchQuery,
} from "@/lib/cash-period-payment-form";
import { CashPeriodPaymentModal } from "@/components/policies/CashPeriodPaymentModal";
import {
  buildPendingForPaymentQuery, toInstallmentOptions, isSelectedInstallmentStillCollectable, looksLikeIsoDate,
  detachUnavailableInstallment, INSTALLMENT_NO_LONGER_AVAILABLE_MESSAGE,
} from "@/lib/collectable-installments";
import {
  type PolicySelectorState,
  buildCollectablePoliciesQuery, parseCollectablePoliciesResponse, policySelectorKey, isPolicySelectorReady,
  groupPolicySelectorOptions, isSelectedPolicyStillSelectable, detachUnavailablePolicy,
  POLICY_NO_LONGER_AVAILABLE_MESSAGE, POLICY_SELECTOR_ERROR_MESSAGE,
  resolveInstallmentSourcePolicies, installmentSourcesKey, upcomingPolicyLabel, formatCalendarDateAr,
} from "@/lib/payment-policy-selector";
import {
  type IndividualFundingFormState, type IndividualAccountFundingRowData,
  emptyIndividualFundingState, resetFundingForPolicyChange, resetFundingForInstallmentChange, invalidateFundingKey,
  setFundingDebtAuthorized, isIndividualFundingEligible, individualFundingSurchargeCents, individualFundingTargetCents,
  validateIndividualFundingSplits, removeFundingSplitRow, realSplitsTotalCents, parseIndividualFundingAmounts, validateIndividualFundingFields,
  computeIndividualFundingPreview, shortfallAfterAllCreditCents, buildIndividualFundingSummary,
  effectiveFundingSplits, maxApplicableCreditCents, shouldRebalanceSingleFundingSplit, rebalanceSingleSplitForCredit,
  buildAccountFundedPaymentPayload, computeIndividualFundingFingerprint, resolveIdempotencyKey,
  describeIndividualAccountFundingRow, INDIVIDUAL_FUNDED_CANCEL_CONFIRM, MAX_ROUNDING_ADJUSTMENT_CENTS,
} from "@/lib/individual-account-funding-form";
import { generateIdempotencyKey, isRebalanceableSingleSplit, type AccountHolderBalance } from "@/lib/payment-batch-titular-form";

/** Póliza + fecha de pago para las que se cargaron los candidatos de contado. */
function cashPeriodSearchKeyFor(policyId: string, paymentDate: string): string {
  return `${policyId}|${paymentDate}`;
}

function formatCurrency(v: number, short = false) {
  if (short) {
    if (v >= 1_000_000) return `$${(v / 1_000_000).toFixed(1)}M`;
    if (v >= 1_000) return `$${(v / 1_000).toFixed(0)}k`;
    return `$${v}`;
  }
  return _fc(v);
}

const METHOD_LABELS: Record<string, string> = {
  efectivo: "Efectivo",
  transferencia: "Transf. cuenta propia",
  cheque: "Cheque",
  link_pago: "Link de Pago",
  transferencia_compania: "Transf. a Compañía",
  // payments.paymentMethod="lote" es el valor que POST /payment-batches le
  // pone a todo hijo de un cobro por lote — nunca un medio de cobro real
  // (ver isBatchChildPendingPayment). Se etiqueta distinto para que se note
  // en el paso 1 del modal que ese ítem no tiene un medio de cobro propio.
  lote: "Cobro por lote",
  // Solo presentación de un pago individual cubierto 100% con saldo a favor
  // (GET /payments, accountFunding) — nunca un medio de cobro seleccionable.
  saldo_a_favor: "Saldo a favor",
};

// RENDICION_METHOD_LABELS (medios de rendición seleccionables, mismo set que
// CONTABLE_METHODS de la migración 0029) vive en rendicion-pending.ts —
// deliberadamente separado de METHOD_LABELS de arriba: "transferencia" en
// contexto de rendición es "Transferencia", nunca "Transf. cuenta propia"
// (esa distinción es propia del medio de COBRO, ver comentario en
// rendicion-pending.ts).

const BREAKDOWN_LABELS: Record<string, string> = {
  efectivo: "Efectivo",
  transferencia: "Transferencia",
  cheque: "Cheque",
  pronto_pago: "Pronto Pago",
};

const METHOD_COLORS: Record<string, string> = {
  efectivo: "bg-green-500/20 text-green-400 border-green-500/30",
  transferencia: "bg-blue-500/20 text-blue-400 border-blue-500/30",
  cheque: "bg-yellow-500/20 text-yellow-400 border-yellow-500/30",
  link_pago: "bg-purple-500/20 text-purple-400 border-purple-500/30",
  transferencia_compania: "bg-orange-500/20 text-orange-400 border-orange-500/30",
  lote: "bg-indigo-500/20 text-indigo-300 border-indigo-500/30",
  saldo_a_favor: "bg-emerald-500/20 text-emerald-300 border-emerald-500/30",
};

// Métodos que van directo a la compañía
const DIRECTO_COMPANIA_METHODS = ["transferencia_compania", "link_pago"];

const STATUS_COLORS: Record<string, string> = {
  confirmado: "bg-green-500/20 text-green-400 border-green-500/30",
  pendiente: "bg-yellow-500/20 text-yellow-400 border-yellow-500/30",
  anulado: "bg-red-500/20 text-red-400 border-red-500/30",
};

interface PaymentRow {
  payment: {
    // null en filas sintéticas de "Pago de contado" (rediseño): un cobro de
    // período colapsa sus 4 hijos reales en UNA fila que no es ningún
    // payments.id real — ver GET /payments en el backend. batchId siempre
    // presente en ese caso, para la acción "Anular lote".
    id: number | null;
    batchId?: number | null;
    policyId: number | null;
    installmentId: number | null;
    manualPayer: string | null;
    manualPolicyNumber: string | null;
    manualCompany: string | null;
    amount: number;
    paymentMethod: string;
    paymentDate: string;
    periodMonth: string | null;
    notes: string | null;
    status: string;
    rendered: number;
    hasSurcharge: boolean;
    /** Importe guardado del recargo (cash_entries.amount); null si no tiene. */
    surchargeAmount?: number | null;
    hasChecks: boolean;
    dueDate: string | null;
    splits: { method: string; amountCents: number; notes: string | null }[];
    // Presentes solo en la fila colapsada de un cobro de período de contado.
    isCashPeriodPayment?: boolean;
    concept?: string;
    cashPeriodPayment?: {
      rebillingId: number | null;
      nominalAmountCents: number;
      cashAmountCents: number;
      discountAmountCents: number;
    } | null;
    // Presente solo en un pago individual con saldo (POST /payments/account-funded):
    // hijo único de un lote con titular — se corrige anulando el cobro.
    accountFunding?: IndividualAccountFundingRowData;
  };
  policy: { id: number; policyNumber: string } | null;
  insured: { id: number; name: string } | null;
  company: { id: number; name: string } | null;
}

// Clave estable para key de React / Set<number> de expandedIds — un pago
// standalone usa su payments.id real; una fila colapsada de contado (id:
// null) usa -batchId, un espacio de números que nunca colisiona con un
// payments.id real (siempre positivo).
function paymentRowKey(r: PaymentRow): number {
  return r.payment.id ?? -(r.payment.batchId ?? 0);
}

interface Stats {
  total: number;
  count: number;
  byMethod: Record<string, number>;
  byMonth: Record<string, number>;
}

export function PaymentModal({ open, onClose, onSaved, editing }: {
  open: boolean; onClose: () => void; onSaved: () => void; editing: PaymentRow | null;
}) {
  // Pólizas elegibles: SOLO las que están en posición cobrable para la fecha
  // de pago (GET /policies/collectable-for-payment — misma regla de posición
  // que las cuotas y que revalida el backend). Se piden de nuevo al cambiar
  // la fecha. Fail closed: con error o respuesta inválida no se muestra
  // ninguna (nunca se vuelve a la lista completa de pólizas).
  const [policySelector, setPolicySelector] = useState<PolicySelectorState | null>(null);
  const [policySelectorRetry, setPolicySelectorRetry] = useState(0);
  // Aviso cuando la póliza elegida deja de estar disponible al cambiar la fecha.
  const [policyNoLongerAvailable, setPolicyNoLongerAvailable] = useState(false);
  const policies = policySelector?.options ?? [];
  const [policySearch, setPolicySearch] = useState("");
  const [policyOpen, setPolicyOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [manualMode, setManualMode] = useState(false);
  const [installments, setInstallments] = useState<any[]>([]);
  const [applyProntoPagoSurcharge, setApplyProntoPagoSurcharge] = useState(true);

  // Modalidad de pago (contado vs. cuota) — ÚNICO lugar de Cobranzas donde se
  // elige (ver comentario de archivo de cash-period-payment-form.ts). Solo
  // aplica a pagos NUEVOS vinculados a póliza (nunca en edición ni en
  // imputación manual) — ver resolveCashPeriodModalityAvailability.
  const [cashPeriodCandidates, setCashPeriodCandidates] = useState<CashPeriodSearchRow[]>([]);
  const [paymentModality, setPaymentModality] = useState<"cuota" | "contado">("cuota");
  const [selectedCashPeriodKey, setSelectedCashPeriodKey] = useState("");
  // Al confirmar un período, se delega TODO el flujo (medios, confirmación,
  // comprobante) al mismo componente que ya usa el resto del sistema — nunca
  // se reimplementa un segundo editor de medios para contado acá (Regla:
  // "única lógica de negocio y un único resultado").
  const [cashPeriodTarget, setCashPeriodTarget] = useState<CashPeriodGroup | null>(null);
  const [cashPeriodSearchKey, setCashPeriodSearchKey] = useState<string | null>(null);
  const [cashPeriodSearchLoading, setCashPeriodSearchLoading] = useState(false);

  const [form, setForm] = useState({
    policyId: "",
    installmentId: "",
    manualPayer: "",
    manualPolicyNumber: "",
    manualCompany: "",
    amount: "",
    splits: [createBatchSplitRow("efectivo")] as BatchSplitFormRow[],
    paymentDate: toArgentinaCalendarDay(),
    dueDate: "",
    periodMonth: "",
    notes: "",
    status: "confirmado",
  });

  // Aviso cuando la cuota elegida deja de ser cobrable al cambiar la fecha de
  // pago (se limpian cuota, vencimiento e importe; el backend igual la
  // rechazaría con 400). Mientras esté activo, "Imputar pago" queda bloqueado:
  // se desactiva al elegir otra cuota o al volver a escribir un importe
  // (pago consciente sin cuota), o al cambiar de póliza.
  const [installmentNoLongerAvailable, setInstallmentNoLongerAvailable] = useState(false);
  // Última respuesta OK de pending-for-payment, atada a la póliza y fecha con
  // que se pidió: la desvinculación solo se decide con la lista de la póliza
  // y fecha actuales (nunca con una de otra fecha, ni tras un error de red).
  const [collectableOptions, setCollectableOptions] = useState<{ sourcesKey: string; paymentDate: string; options: { id: number }[] } | null>(null);

  // Cuenta corriente del asegurado (pago individual con saldo / deuda /
  // sobrante) — ver individual-account-funding-form.ts. Desactivada, el
  // modal funciona exactamente como siempre (POST /payments).
  const [funding, setFunding] = useState<IndividualFundingFormState>(emptyIndividualFundingState());
  const [fundingBalance, setFundingBalance] = useState<AccountHolderBalance | null>(null);
  const [fundingBalanceLoading, setFundingBalanceLoading] = useState(false);
  const [fundingBalanceError, setFundingBalanceError] = useState(false);
  const [fundingBalanceNonce, setFundingBalanceNonce] = useState(0);
  const [fundingDuplicateWarning, setFundingDuplicateWarning] = useState(false);
  // Guard sincrónico contra doble clic (el estado `saving` llega un render tarde).
  const submitLockRef = useRef(false);

  useEffect(() => {
    if (!open) return;
    setFunding(emptyIndividualFundingState());
    setFundingBalance(null);
    setFundingDuplicateWarning(false);
    // Las pólizas se piden en el efecto del selector (atado a la fecha de pago).
    setPolicySelector(null);
    setPolicyNoLongerAvailable(false);
    setInstallmentNoLongerAvailable(false);
    setCollectableOptions(null);
    // Reset de modalidad: cada apertura del modal arranca en "cuota" — nunca
    // se arrastra una elección de contado de una sesión anterior del modal.
    setPaymentModality("cuota");
    setSelectedCashPeriodKey("");
    setCashPeriodTarget(null);
    setCashPeriodCandidates([]);
    if (editing) {
      const noPolicy = editing.payment.policyId == null;
      setManualMode(noPolicy);
      const pId = editing.payment.policyId ? String(editing.payment.policyId) : "";
      setForm({
        policyId: pId,
        installmentId: editing.payment.installmentId ? String(editing.payment.installmentId) : "",
        manualPayer: editing.payment.manualPayer || "",
        manualPolicyNumber: editing.payment.manualPolicyNumber || "",
        manualCompany: editing.payment.manualCompany || "",
        amount: String(editing.payment.amount),
        // Etapa 3B-2: un combinado SIEMPRE se precarga desde payment.splits
        // (nunca desde paymentMethod, que puede valer "combinado" y no es un
        // método real seleccionable en ninguna fila).
        // syncSingleBatchSplitAmount es no-op con 2+ splits — solo garantiza
        // que, si el pago tiene un único medio, su importe quede igual al
        // total (defensivo: cubre cualquier dato legacy con el split vacío).
        // Migración 0028: los cheques existentes de un split ya cargado NO se
        // reconstruyen acá (checks: []) — el backend bloquea con 409 editar
        // los splits de un pago que ya tiene cheques reales (ver PUT
        // /payments/:id), así que este formulario solo necesita `checks`
        // poblado para un split cheque NUEVO que el usuario está cargando.
        splits: syncSingleBatchSplitAmount(
          splitsFromPayment(editing.payment).map((s) => ({ ...s, checks: [] as CheckFormRow[] })),
          String(editing.payment.amount)
        ),
        paymentDate: editing.payment.paymentDate,
        dueDate: editing.payment.dueDate || "",
        periodMonth: editing.payment.periodMonth || "",
        notes: editing.payment.notes || "",
        status: editing.payment.status,
      });
      setApplyProntoPagoSurcharge(editing.payment.hasSurcharge);
      if (pId) api.get(`/api/policies/${pId}/installments`).then(setInstallments).catch(() => setInstallments([]));
    } else {
      setManualMode(false);
      setInstallments([]);
      setApplyProntoPagoSurcharge(true);
      setForm({
        policyId: "", installmentId: "", manualPayer: "", manualPolicyNumber: "", manualCompany: "",
        amount: "", splits: [createBatchSplitRow("efectivo")],
        paymentDate: toArgentinaCalendarDay(),
        dueDate: "", periodMonth: "", notes: "", status: "confirmado",
      });
    }
  }, [open, editing]);

  // Selector de pólizas atado a la fecha de pago. En edición se incluye
  // siempre la póliza del pago (aunque ya no esté en posición cobrable, para
  // no perder compañía/asegurado); nunca se desvincula en edición.
  const includePolicyIdForSelector = editing?.payment.policyId ?? null;
  const policySelectorCurrentKey = policySelectorKey(form.paymentDate, includePolicyIdForSelector);
  useEffect(() => {
    if (!open) return;
    const paymentDate = form.paymentDate;
    const key = policySelectorKey(paymentDate, includePolicyIdForSelector);
    if (!looksLikeIsoDate(paymentDate)) { setPolicySelector({ status: "invalid_date", key, options: [] }); return; }
    // cancelled: la respuesta de una fecha anterior nunca pisa la actual.
    let cancelled = false;
    setPolicySelector((prev) => ({ status: "loading", key, options: prev?.options ?? [] }));
    api.get(buildCollectablePoliciesQuery({ paymentDate, includePolicyId: includePolicyIdForSelector }))
      .then((data: unknown) => {
        if (cancelled) return;
        const options = parseCollectablePoliciesResponse(data);
        setPolicySelector(options ? { status: "ok", key, options } : { status: "error", key, options: [] });
      })
      .catch(() => { if (!cancelled) setPolicySelector({ status: "error", key, options: [] }); });
    return () => { cancelled = true; };
  }, [open, form.paymentDate, includePolicyIdForSelector, policySelectorRetry]);

  // Desvinculación de la póliza elegida si dejó de estar en posición cobrable
  // con la fecha nueva (solo pago nuevo vinculado a póliza; solo con una
  // lista OK de la fecha actual — nunca tras un error de red).
  useEffect(() => {
    if (editing || manualMode || !form.policyId) return;
    if (!isPolicySelectorReady(policySelector, policySelectorCurrentKey)) return;
    if (isSelectedPolicyStillSelectable(form.policyId, policySelector!.options)) return;
    setPolicyNoLongerAvailable(true);
    setInstallmentNoLongerAvailable(false);
    setForm((f) => ({ ...detachUnavailablePolicy(f), splits: syncSingleBatchSplitAmount(f.splits, "") }));
  }, [policySelector, policySelectorCurrentKey, form.policyId, editing, manualMode]);

  // Pólizas cuyas cuotas se ofrecen (pago NUEVO): la elegida y, si ya está
  // cargada, su próxima inmediata aunque todavía no haya iniciado — solo si
  // el selector (regla de posición del backend) la devuelve como cobrable.
  // Elegir una cuota de la próxima pasa el pago a esa póliza; el conjunto
  // es simétrico, así que la lista no cambia. Nunca se toca el estado de la
  // póliza: solo se muestra y se imputa.
  const installmentSources = editing ? [] : resolveInstallmentSourcePolicies(form.policyId, policies);
  const installmentSourcesKeyValue = installmentSourcesKey(installmentSources);

  // Cuotas de la póliza elegida (y de su próxima inmediata). Pago NUEVO:
  // solo las cobrables según la regla única, para la fecha de pago elegida
  // (misma fuente que "Cobrar en lote": GET /installments/pending-for-payment,
  // una consulta por póliza) — se vuelve a pedir al cambiar la fecha, y si
  // la cuota ya elegida dejó de ser cobrable se desvincula.
  useEffect(() => {
    if (editing) return;
    if (!form.policyId || !installmentSourcesKeyValue) { setInstallments([]); return; }
    if (!looksLikeIsoDate(form.paymentDate)) return;
    let cancelled = false;
    const sourcesKey = installmentSourcesKeyValue;
    const paymentDate = form.paymentDate;
    Promise.all(sourcesKey.split(",").map((policyId) => api.get(buildPendingForPaymentQuery({ policyId, paymentDate }))))
      .then((responses: any[][]) => {
        if (cancelled) return;
        const options = toInstallmentOptions(responses.flat());
        setInstallments(options);
        setCollectableOptions({ sourcesKey, paymentDate, options });
      })
      .catch(() => { if (!cancelled) setInstallments([]); });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [installmentSourcesKeyValue, form.paymentDate, editing]);

  // Edición de un pago existente: sin cambios (su cuota actual ya está
  // pagada por este mismo pago; PUT revalida si se mueve a otra).
  useEffect(() => {
    if (!editing) return;
    if (!form.policyId) { setInstallments([]); return; }
    api.get(`/api/policies/${form.policyId}/installments`).then(setInstallments).catch(() => setInstallments([]));
  }, [form.policyId, editing]);

  // Desvinculación de la cuota elegida si dejó de ser cobrable. Se decide con
  // el formulario ya confirmado (no dentro de un updater de setForm) y las
  // dos actualizaciones corren por separado. Sin bucle: tras desvincular,
  // installmentId queda "" y la condición ya no se cumple.
  useEffect(() => {
    if (editing || !collectableOptions) return;
    if (collectableOptions.sourcesKey !== installmentSourcesKeyValue || collectableOptions.paymentDate !== form.paymentDate) return;
    if (isSelectedInstallmentStillCollectable(form.installmentId, collectableOptions.options)) return;
    setInstallmentNoLongerAvailable(true);
    setForm((f) => {
      const detached = detachUnavailableInstallment(f);
      return { ...detached, splits: syncSingleBatchSplitAmount(f.splits, detached.amount) };
    });
  }, [collectableOptions, form.policyId, form.paymentDate, form.installmentId, editing]);

  // Modalidad de pago: solo para pagos NUEVOS vinculados a póliza (editar un
  // pago existente, o imputación manual, nunca ofrecen contado). Cambiar de
  // póliza siempre vuelve a "cuota": la elección de un período no puede
  // sobrevivir a un cambio de póliza.
  useEffect(() => {
    setPaymentModality("cuota");
    setSelectedCashPeriodKey("");
    setCashPeriodCandidates([]);
    setCashPeriodSearchKey(null);
  }, [form.policyId, editing]);

  // Candidatos de contado evaluados con la fecha de pago elegida (regla única
  // de cobrabilidad) — se vuelven a pedir al cambiar la fecha. Esa misma
  // fecha es la que CashPeriodPaymentModal manda en el POST, así búsqueda y
  // cobro evalúan exactamente el mismo día. cashPeriodSearchKey marca para
  // qué póliza+fecha son los candidatos cargados: mientras no coincida con la
  // actual (consulta en curso, fecha inválida), "Continuar" queda bloqueado.
  // cancelled: la respuesta de una fecha anterior nunca pisa la actual.
  useEffect(() => {
    if (!form.policyId || editing) { setCashPeriodSearchLoading(false); return; }
    if (!looksLikeIsoDate(form.paymentDate)) { setCashPeriodSearchLoading(false); return; }
    const key = cashPeriodSearchKeyFor(form.policyId, form.paymentDate);
    let cancelled = false;
    setCashPeriodSearchLoading(true);
    api.get(buildCashPeriodSearchQuery({ policyId: form.policyId, paymentDate: form.paymentDate }))
      .then((rows: unknown) => {
        if (cancelled) return;
        setCashPeriodCandidates(Array.isArray(rows) ? (rows as CashPeriodSearchRow[]) : []);
        setCashPeriodSearchKey(key);
      })
      .catch(() => {
        if (cancelled) return;
        setCashPeriodCandidates([]);
        setCashPeriodSearchKey(key);
      })
      .finally(() => { if (!cancelled) setCashPeriodSearchLoading(false); });
    return () => { cancelled = true; };
  }, [form.policyId, form.paymentDate, editing]);

  const policySelectorReady = isPolicySelectorReady(policySelector, policySelectorCurrentKey);
  const policyEntries = policySelectorReady ? groupPolicySelectorOptions(policies, policySearch) : [];
  const selectedPolicy = policies.find(p => String(p.policy.id) === form.policyId);
  // Fail closed: sin la lista de la fecha actual no se imputa contra una
  // póliza. Excepción: editar un pago existente sin cambiar su póliza (notas
  // u otros datos nunca se bloquean por el selector).
  const editingKeepsPolicy = !!editing && form.policyId === (editing.payment.policyId != null ? String(editing.payment.policyId) : "");
  const blockedByPolicySelector = !manualMode && !policySelectorReady && !editingKeepsPolicy;
  const pendingInstallments = installments.filter((i: any) => i.status !== "pagada" && i.status !== "no_exigible" && !i.rendered);
  const selectedInstallment = installments.find((i: any) => String(i.id) === form.installmentId);
  // Con la próxima póliza en la lista, las cuotas se agrupan por póliza (null = lista simple, como siempre).
  const installmentGroups = installmentSources.some((s) => s.upcoming)
    ? installmentSources
        .map((source) => ({ source, items: pendingInstallments.filter((i: any) => i.policyId === source.policyId) }))
        .filter((g) => g.items.length > 0)
    : null;
  const selectedInstallmentSource = selectedInstallment
    ? installmentSources.find((s) => s.policyId === selectedInstallment.policyId) ?? null
    : null;

  const cashPeriodAvailability = resolveCashPeriodModalityAvailability(cashPeriodCandidates);
  const showCashPeriodModality = !manualMode && !editing && cashPeriodAvailability.kind === "available";
  const selectedCashPeriodCandidate = cashPeriodAvailability.kind === "available"
    ? resolveSelectedCashPeriodCandidate(cashPeriodAvailability.eligibleCandidates, selectedCashPeriodKey)
    : undefined;
  // Los candidatos cargados corresponden a la póliza y fecha actuales.
  const cashPeriodSearchIsCurrent = !cashPeriodSearchLoading
    && cashPeriodSearchKey === cashPeriodSearchKeyFor(form.policyId, form.paymentDate);
  // Si con la fecha nueva ya no hay período elegible, vuelve a "cuota" (si
  // no, el formulario quedaría sin campos visibles).
  useEffect(() => {
    if (paymentModality === "contado" && cashPeriodSearchIsCurrent && cashPeriodAvailability.kind !== "available") {
      setPaymentModality("cuota");
    }
  }, [paymentModality, cashPeriodSearchIsCurrent, cashPeriodAvailability.kind]);
  const showCuotaFields = manualMode || paymentModality === "cuota";

  // Etapa 3B-2: validación completa de la sección de splits — se usa tanto
  // para el disabled del botón Guardar como (repetida) adentro de handleSave,
  // para no depender exclusivamente del disabled ante un estado stale.
  // Migración 0028: validateBatchSplitsForm agrega la validación de los
  // cheques de cada split method="cheque" (número/banco/vencimiento
  // obligatorios, suma de cheques = importe del split) sobre la misma
  // validación de siempre (método/suma total/grupo propio-vs-directo) — es
  // la misma función que ya usa "Cobrar en lote", ninguna lógica nueva.
  const targetAmountCents = Math.round(Number(form.amount) * 100);
  const splitsValidation = validateBatchSplitsForm(targetAmountCents, form.splits);
  const splitTotals = computeSplitTotals(form.amount, form.splits);
  const blockedByUnavailableInstallment = !editing && !manualMode && installmentNoLongerAvailable;

  // ─── Cuenta corriente del asegurado (pago individual con saldo) ─────────
  const policyInsuredId = selectedPolicy?.insured?.id ?? null;
  const fundingEligible = isIndividualFundingEligible({
    editing: !!editing, manualMode, showCuotaFields, installmentId: form.installmentId, status: form.status, policyInsuredId,
  });
  const fundingActive = fundingEligible && funding.enabled;
  const fundingIsRivadavia = selectedPolicy?.company?.name?.toLowerCase().includes("rivadavia") ?? false;
  const installmentAmountCents = selectedInstallment ? Math.round(Number(selectedInstallment.amount) * 100) : 0;
  // El único medio rebalanceado a $0 (el saldo cubre todo) cuenta como "sin medios reales".
  const fundingSplits = effectiveFundingSplits(form.splits);
  const fundingSurchargeCents = individualFundingSurchargeCents({
    isRivadavia: fundingIsRivadavia, applyProntoPagoSurcharge, splits: fundingSplits,
  });
  const fundingTargetCents = individualFundingTargetCents(installmentAmountCents, fundingSurchargeCents);
  const fundingAmounts = parseIndividualFundingAmounts(funding) ?? { creditAppliedCents: 0, roundingCoverageCents: 0 };
  const fundingRealCents = realSplitsTotalCents(fundingSplits);
  const fundingAvailableCreditCents = fundingBalance?.availableCreditCents ?? 0;
  const fundingMaxCreditCents = maxApplicableCreditCents({
    availableCreditCents: fundingAvailableCreditCents, targetCents: fundingTargetCents, splits: form.splits,
  });
  const fundingSplitsValidation = validateIndividualFundingSplits(fundingTargetCents, fundingSplits, fundingAmounts.creditAppliedCents);
  const fundingFieldsValidation = validateIndividualFundingFields(funding, fundingAvailableCreditCents);
  const fundingPreview = fundingActive && fundingBalance
    ? computeIndividualFundingPreview({
        targetCents: fundingTargetCents, splits: fundingSplits,
        creditAppliedCents: fundingAmounts.creditAppliedCents, roundingCoverageCents: fundingAmounts.roundingCoverageCents,
        availableCreditCents: fundingAvailableCreditCents, debtAuthorized: funding.debtAuthorized,
      })
    : null;
  const fundingShortfallAfterCredit = shortfallAfterAllCreditCents({
    targetCents: fundingTargetCents, realCents: fundingRealCents,
    availableCreditCents: fundingAvailableCreditCents, roundingCoverageCents: fundingAmounts.roundingCoverageCents,
  });
  const showFundingDebtOption = fundingActive && fundingBalance != null && (fundingShortfallAfterCredit > 0 || funding.debtAuthorized);
  // Validación de medios efectiva: con cuenta corriente, los medios pueden
  // diferir del total (y ser cero con saldo); sin ella, regla de siempre.
  const effectiveSplitsValidation = fundingActive ? fundingSplitsValidation : splitsValidation;
  const fundingReady = !fundingActive || (
    fundingBalance != null && fundingSplitsValidation.valid && fundingFieldsValidation.valid && fundingPreview?.ok === true
  );

  // Fuera de alcance (edición, manual, sin cuota, contado, no confirmado,
  // póliza sin asegurado) la cuenta corriente se apaga y se limpia.
  useEffect(() => {
    if (!fundingEligible && funding.enabled) setFunding(emptyIndividualFundingState());
  }, [fundingEligible, funding.enabled]);

  // Con un único medio real, el saldo aplicado reemplaza parte de ese medio:
  // al activar la cuenta corriente, al cambiar el saldo (a mano o con
  // "Aplicar saldo máximo") o el total (recargo), el medio pasa a ser
  // total − saldo. Editar el importe del medio a mano no dispara esto.
  useEffect(() => {
    if (!fundingActive || !shouldRebalanceSingleFundingSplit(funding, form.splits)) return;
    setForm((f) => {
      const splits = rebalanceSingleSplitForCredit(f.splits, fundingTargetCents, fundingAmounts.creditAppliedCents);
      return splits === f.splits ? f : { ...f, splits };
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fundingActive, fundingTargetCents, fundingAmounts.creditAppliedCents]);

  // Al desactivar la cuenta corriente, el único medio vuelve a cubrir el
  // importe del pago tradicional (sin saldo aplicado). Un cheque no se toca:
  // su importe lo fijan los cheques cargados.
  const fundingWasActiveRef = useRef(false);
  useEffect(() => {
    if (fundingWasActiveRef.current && !fundingActive) {
      setForm((f) => (isRebalanceableSingleSplit(f.splits) ? { ...f, splits: syncSingleBatchSplitAmount(f.splits, f.amount) } : f));
    }
    fundingWasActiveRef.current = fundingActive;
  }, [fundingActive]);

  // Sin cuenta corriente el pago tradicional exige al menos un medio real:
  // si se habían quitado todos (cobro 100% con saldo), se restaura uno.
  useEffect(() => {
    if (!fundingActive && form.splits.length === 0) {
      setForm((f) => ({ ...f, splits: syncSingleBatchSplitAmount([createBatchSplitRow("efectivo")], f.amount) }));
    }
  }, [fundingActive, form.splits.length]);

  // Cambiar póliza reinicia toda la financiación (otro titular).
  useEffect(() => {
    setFunding(resetFundingForPolicyChange());
    setFundingBalance(null);
    setFundingDuplicateWarning(false);
  }, [form.policyId]);

  // Cambiar cuota (o el importe, que la sigue) reinicia saldo, redondeo, deuda y clave.
  useEffect(() => {
    setFunding((f) => resetFundingForInstallmentChange(f));
    setFundingDuplicateWarning(false);
  }, [form.installmentId, form.amount]);

  // Cambiar la fecha invalida la clave (la cobrabilidad se revalida en el efecto de cuotas).
  useEffect(() => {
    setFunding((f) => invalidateFundingKey(f));
  }, [form.paymentDate]);

  // Saldo del asegurado de la póliza — se relee al activar, al cambiar de
  // asegurado y después de un rechazo del backend (el saldo pudo cambiar).
  useEffect(() => {
    if (!fundingActive || policyInsuredId == null) { setFundingBalanceError(false); return; }
    let cancelled = false;
    setFundingBalanceLoading(true);
    setFundingBalanceError(false);
    api.get(`/api/insureds/${policyInsuredId}/account-holder-balance`)
      .then((data: AccountHolderBalance) => { if (!cancelled) setFundingBalance(data); })
      .catch(() => { if (!cancelled) { setFundingBalance(null); setFundingBalanceError(true); } })
      .finally(() => { if (!cancelled) setFundingBalanceLoading(false); });
    return () => { cancelled = true; };
  }, [fundingActive, policyInsuredId, fundingBalanceNonce]);

  // Si el grupo deja de ser "own" (ej. el usuario cambia todas las filas a
  // directo a compañía), el recargo Pronto Pago no puede seguir marcado.
  useEffect(() => {
    // Con cuenta corriente y cero medios el grupo es "own" (sin medio real que lo cambie).
    if (effectiveSplitsValidation.group !== "own" && applyProntoPagoSurcharge) {
      setApplyProntoPagoSurcharge(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [effectiveSplitsValidation.group]);

  async function handleSave() {
    if (submitLockRef.current || saving) return;
    submitLockRef.current = true;
    try {
      if (fundingActive) await handleFundedSave();
      else await handleTraditionalSave();
    } finally {
      submitLockRef.current = false;
    }
  }

  // Pago individual con cuenta corriente — POST /api/payments/account-funded.
  // La clave de idempotencia se reutiliza mientras el request no cambie
  // (reintento de red, doble clic, confirmación de cheque duplicado).
  async function handleFundedSave() {
    if (blockedByUnavailableInstallment) { toast.error(INSTALLMENT_NO_LONGER_AVAILABLE_MESSAGE); return; }
    if (blockedByPolicySelector) { toast.error(POLICY_SELECTOR_ERROR_MESSAGE); return; }
    if (!form.policyId || !form.installmentId) { toast.error("Elegí la póliza y la cuota a cancelar."); return; }
    if (!form.paymentDate) { toast.error("Completá la fecha de pago."); return; }
    if (!fundingBalance) { toast.error("Todavía no se pudo leer el saldo del asegurado."); return; }
    if (!fundingFieldsValidation.valid) { toast.error(fundingFieldsValidation.errorMessage ?? "Revisá saldo, redondeo y deuda."); return; }
    if (!fundingSplitsValidation.valid) { toast.error(fundingSplitsValidation.errorMessage ?? "Revisá los medios de pago."); return; }
    if (!fundingPreview?.ok) { toast.error(fundingPreview?.errorMessage ?? "El cobro no cierra con los importes cargados."); return; }

    const payloadBase = buildAccountFundedPaymentPayload({
      policyId: Number(form.policyId),
      installmentId: Number(form.installmentId),
      paymentDate: form.paymentDate,
      splits: fundingSplits,
      notes: form.notes || null,
      applyProntoPagoSurcharge: fundingIsRivadavia ? applyProntoPagoSurcharge : true,
      creditAppliedCents: fundingAmounts.creditAppliedCents,
      roundingCoverageCents: fundingAmounts.roundingCoverageCents,
      debtAuthorized: funding.debtAuthorized,
      debtReason: funding.debtReason,
      idempotencyKey: "pending",
    });
    const { key, state: nextFunding } = resolveIdempotencyKey(funding, computeIndividualFundingFingerprint(payloadBase), generateIdempotencyKey);
    setFunding(nextFunding);
    const payload = { ...payloadBase, idempotencyKey: key, ...(fundingDuplicateWarning ? { confirmPossibleDuplicates: true } : {}) };

    setSaving(true);
    try {
      await api.post("/api/payments/account-funded", payload);
      toast.success("Pago imputado con cuenta corriente");
      setFunding(emptyIndividualFundingState());
      setFundingDuplicateWarning(false);
      onSaved(); onClose();
    } catch (err: any) {
      const msg = err?.message || "";
      const status = err?.status;
      if (err?.body?.code === "CHECK_POSSIBLE_DUPLICATE") {
        setFundingDuplicateWarning(true);
        toast.error("Se detectaron posibles cheques duplicados. Verificá y confirmá de nuevo para continuar.");
      } else if (msg && status && status < 500) {
        toast.error(msg);
        // El saldo pudo cambiar entre la carga y la confirmación — se relee.
        setFundingBalanceNonce((n) => n + 1);
      } else {
        toast.error("Error al guardar el pago (podés reintentar: no se duplica)");
      }
    }
    setSaving(false);
  }

  async function handleTraditionalSave() {
    if (blockedByPolicySelector) {
      toast.error(POLICY_SELECTOR_ERROR_MESSAGE);
      return;
    }
    if (!manualMode && !form.policyId) {
      toast.error(policyNoLongerAvailable ? POLICY_NO_LONGER_AVAILABLE_MESSAGE : "Seleccioná una póliza o usá imputación manual");
      return;
    }
    if (manualMode && !form.manualPayer && !form.manualPolicyNumber) {
      toast.error("Completá al menos el pagador o N° de póliza manual");
      return;
    }
    if (blockedByUnavailableInstallment) {
      toast.error(INSTALLMENT_NO_LONGER_AVAILABLE_MESSAGE);
      return;
    }
    if (!form.amount || !form.paymentDate) {
      toast.error("Completá importe y fecha");
      return;
    }
    // Re-validar acá, no confiar solo en el disabled del botón.
    const validation = validateBatchSplitsForm(Math.round(Number(form.amount) * 100), form.splits);
    if (!validation.valid) {
      toast.error(validation.errorMessage || "Revisá el desglose de medios de pago.");
      return;
    }
    setSaving(true);
    const body: any = {
      amount: Number(form.amount),
      // El backend decide resolvedPaymentMethod a partir de splits — nunca
      // se envía paymentMethod="combinado" ni un método suelto acá.
      splits: splitsToPaymentSplitsPayload(form.splits),
      paymentDate: form.paymentDate,
      dueDate: form.dueDate || null,
      periodMonth: form.periodMonth || null,
      notes: form.notes || null,
      status: form.status,
    };
    if (manualMode) {
      body.policyId = null;
      body.installmentId = null;
      body.manualPayer = form.manualPayer || null;
      body.manualPolicyNumber = form.manualPolicyNumber || null;
      body.manualCompany = form.manualCompany || null;
    } else {
      body.policyId = Number(form.policyId);
      body.installmentId = form.installmentId ? Number(form.installmentId) : null;
      body.manualPayer = null;
      body.manualPolicyNumber = null;
      body.manualCompany = null;
    }
    const isRivadaviaBody = manualMode
      ? form.manualCompany.toLowerCase().includes("rivadavia")
      : (selectedPolicy?.company?.name?.toLowerCase().includes("rivadavia") ?? false);
    if (isRivadaviaBody && validation.group === "own") {
      body.applyProntoPagoSurcharge = applyProntoPagoSurcharge;
    }
    try {
      if (editing) await api.put(`/api/payments/${editing.payment.id}`, body);
      else await api.post("/api/payments", body);
      toast.success(editing ? "Pago actualizado" : "Pago imputado");
      onSaved(); onClose();
    } catch (err: any) {
      const msg = err?.message || "";
      const status = err?.status;
      // Los errores 400/409 del backend ya traen un mensaje específico y
      // útil (mixed, suma inválida, combinado sin splits, rendido, cuota ya
      // pagada, recargo ya rendido) — se muestra tal cual. El genérico queda
      // solo para fallos inesperados (5xx, red, sin mensaje).
      if (msg && status && status < 500) toast.error(msg);
      else toast.error("Error al guardar pago");
    }
    setSaving(false);
  }

  const isRendered = !!(editing && editing.payment.rendered === 1);
  const isRivadaviaSrc = manualMode
    ? form.manualCompany.toLowerCase().includes("rivadavia")
    : (selectedPolicy?.company?.name?.toLowerCase().includes("rivadavia") ?? false);
  // Etapa 3B-2: el grupo se decide por los splits reales, no por un único
  // form.paymentMethod (que ya no existe en el estado). Con grupo "mixed" el
  // checkbox tampoco se muestra — nunca puede considerarse válido.
  const showSurchargeCheckbox = isRivadaviaSrc && effectiveSplitsValidation.group === "own";

  if (!open) return null;

  // Modalidad "contado", período confirmado: se delega TODO el resto del
  // flujo (medios de pago, confirmación con advertencia de vencido,
  // comprobante) al mismo componente ya usado/probado — PaymentModal deja de
  // renderizar su propio cuerpo mientras esto está activo. "Volver" cierra
  // solo el sub-flujo (onClose de CashPeriodPaymentModal) y devuelve al
  // usuario a la elección de modalidad, no a "Imputar pago" desde cero.
  if (cashPeriodTarget) {
    return (
      <CashPeriodPaymentModal
        policyNumber={selectedPolicy?.policy.policyNumber ?? ""}
        group={cashPeriodTarget}
        paymentDate={form.paymentDate}
        onClose={() => setCashPeriodTarget(null)}
        onSaved={() => { onSaved(); onClose(); }}
      />
    );
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
      <div className="absolute inset-0 bg-black/70" onClick={onClose} />
      <div className="relative w-full max-w-lg bg-[#0d1424] border border-[#1f2937] rounded-2xl shadow-2xl z-10 overflow-hidden max-h-[90vh] overflow-y-auto">
        <div className="flex items-center justify-between px-6 py-4 border-b border-[#1f2937]">
          <h2 className="text-white font-semibold text-lg">{editing ? "Editar pago" : "Imputar pago"}</h2>
          <button onClick={onClose} className="text-gray-400 hover:text-white transition-colors"><X className="w-5 h-5" /></button>
        </div>
        <div className="p-6 space-y-4 max-h-[80vh] overflow-y-auto">
          {isRendered && (
            <div className="p-3 bg-amber-900/20 border border-amber-500/20 rounded-lg">
              <p className="text-xs text-amber-400">Este pago ya fue rendido. Solo podés editar las notas.</p>
            </div>
          )}

          {/* Toggle manual/póliza */}
          <div className="flex rounded-lg border border-[#2d3748] overflow-hidden text-sm">
            <button type="button" onClick={() => setManualMode(false)}
              className={cn("flex-1 py-2 text-center transition-colors",
                !manualMode ? "bg-blue-600 text-white" : "text-gray-400 hover:text-white hover:bg-[#1a2540]")}>
              Vincular a póliza
            </button>
            <button type="button" onClick={() => setManualMode(true)}
              className={cn("flex-1 py-2 text-center transition-colors",
                manualMode ? "bg-blue-600 text-white" : "text-gray-400 hover:text-white hover:bg-[#1a2540]")}>
              Imputación manual
            </button>
          </div>

          {!manualMode ? (
            /* Póliza selector + cuota */
            <div className="space-y-3">
              <div>
                <label className="block text-xs text-gray-400 mb-1">Póliza</label>
                <div className="relative">
                  <button type="button" onClick={() => setPolicyOpen(!policyOpen)}
                    className="w-full flex items-center justify-between px-3 py-2 bg-[#0a0f1e] border border-[#2d3748] rounded-lg text-sm text-left">
                    <span className={selectedPolicy ? "text-white" : "text-gray-500"}>
                      {selectedPolicy ? `${selectedPolicy.policy.policyNumber} — ${selectedPolicy.insured?.name}` : "Seleccionar póliza..."}
                      {selectedPolicy?.collectable && selectedPolicy.via === "proxima_inmediata" && (
                        <span className="text-amber-300 text-xs ml-2">{upcomingPolicyLabel(selectedPolicy.policy.startDate)}</span>
                      )}
                    </span>
                    <ChevronDown className="w-4 h-4 text-gray-500" />
                  </button>
                  {policyOpen && (
                    <div className="absolute z-20 w-full mt-1 bg-[#0d1424] border border-[#2d3748] rounded-lg shadow-xl max-h-52 overflow-y-auto">
                      <div className="p-2 border-b border-[#1f2937]">
                        <input type="text" placeholder="Buscar..." value={policySearch}
                          onChange={e => setPolicySearch(e.target.value)} autoFocus
                          className="w-full bg-[#0a0f1e] border border-[#2d3748] rounded px-3 py-1.5 text-sm text-white placeholder-gray-500 outline-none" />
                      </div>
                      {policySelectorReady && policyEntries.map(({ option: p, kind, accessoryLabel, badges }) => (
                        <button key={p.policy.id} type="button" data-testid={`policy-option-${p.policy.id}`}
                          onClick={() => { setForm(f => ({ ...f, policyId: String(p.policy.id), installmentId: "" })); setInstallmentNoLongerAvailable(false); setPolicyNoLongerAvailable(false); setPolicyOpen(false); setPolicySearch(""); }}
                          className={cn("w-full text-left px-3 py-2 text-sm hover:bg-[#1a2540] transition-colors", kind === "accessory" && "pl-7")}>
                          <span className="text-white">{p.policy.policyNumber}</span>
                          <span className="text-gray-400 ml-2">— {p.insured?.name}</span>
                          {accessoryLabel && (
                            <span className={cn("block text-[11px]", kind === "accessory_to_review" ? "text-amber-400" : "text-gray-500")}>{accessoryLabel}</span>
                          )}
                          {badges.length > 0 && <span className="block text-[11px] text-gray-500">{badges.join(" · ")}</span>}
                        </button>
                      ))}
                      {policySelectorReady && policyEntries.length === 0 && <p className="text-gray-500 text-sm px-3 py-2">Sin resultados</p>}
                      {!policySelectorReady && policySelector?.status !== "error" && policySelector?.status !== "invalid_date" && (
                        <p className="text-gray-500 text-sm px-3 py-2">Cargando pólizas para esta fecha…</p>
                      )}
                      {!policySelectorReady && policySelector?.status === "invalid_date" && (
                        <p className="text-amber-400 text-sm px-3 py-2">Ingresá una fecha de pago válida para ver las pólizas disponibles.</p>
                      )}
                    </div>
                  )}
                </div>
                {!manualMode && policySelector?.status === "error" && policySelector.key === policySelectorCurrentKey && (
                  <p className="text-xs text-red-400 mt-1" data-testid="policy-selector-error">
                    {POLICY_SELECTOR_ERROR_MESSAGE}{" "}
                    <button type="button" onClick={() => setPolicySelectorRetry((n) => n + 1)} className="underline hover:text-red-300">Reintentar</button>
                  </p>
                )}
                {!editing && policyNoLongerAvailable && !form.policyId && (
                  <p className="text-xs text-amber-400 mt-1 flex items-start gap-1.5" data-testid="policy-no-longer-available">
                    <AlertCircle className="w-3.5 h-3.5 flex-shrink-0 mt-0.5" />
                    <span>{POLICY_NO_LONGER_AVAILABLE_MESSAGE}</span>
                  </p>
                )}
              </div>

              {/* Contado configurado pero no disponible (actividad, o sin
                  cuotas) — se informa el motivo, nunca se ofrece una
                  alternativa falsa (Regla del usuario). */}
              {form.policyId && cashPeriodAvailability.kind === "unavailable" && (
                <p className="text-xs text-gray-500 flex items-start gap-1.5">
                  <Info className="w-3.5 h-3.5 flex-shrink-0 mt-0.5" />
                  <span>
                    Esta póliza tiene un importe de contado configurado
                    ({formatCurrency(cashPeriodAvailability.cashPaymentAmountCents / 100)}) pero no está disponible:{" "}
                    {cashPeriodAvailability.firstReason}
                  </span>
                </p>
              )}

              {/* Modalidad de pago — ÚNICO lugar de Cobranzas donde se elige
                  contado vs. cuota (ver cash-period-payment-form.ts). Dos
                  opciones EXCLUYENTES: elegir contado oculta por completo el
                  resto del formulario de cuota (showCuotaFields). */}
              {showCashPeriodModality && cashPeriodAvailability.kind === "available" && (
                <div className="space-y-2">
                  <label className="block text-xs text-gray-400 mb-1">Modalidad de pago</label>
                  <div className="flex rounded-lg border border-[#2d3748] overflow-hidden text-sm">
                    <button type="button" onClick={() => setPaymentModality("cuota")}
                      className={cn("flex-1 py-2 text-center transition-colors",
                        paymentModality === "cuota" ? "bg-blue-600 text-white" : "text-gray-400 hover:text-white hover:bg-[#1a2540]")}>
                      Pago de cuota
                    </button>
                    <button type="button" onClick={() => setPaymentModality("contado")}
                      className={cn("flex-1 py-2 text-center transition-colors",
                        paymentModality === "contado" ? "bg-emerald-600 text-white" : "text-gray-400 hover:text-white hover:bg-[#1a2540]")}>
                      Pago de contado del período
                      {cashPeriodAvailability.eligibleCandidates.length === 1 &&
                        ` — ${formatCurrency((cashPeriodAvailability.eligibleCandidates[0]!.cashPaymentAmountCents ?? 0) / 100)}`}
                    </button>
                  </div>

                  {paymentModality === "contado" && (
                    <div className="space-y-3 p-3 bg-emerald-500/5 border border-emerald-500/20 rounded-lg">
                      {/* Misma fecha de pago del formulario: con ella se
                          evalúa el período y con ella se registra el cobro. */}
                      <div>
                        <label className="block text-xs text-gray-400 mb-1">Fecha de pago *</label>
                        <input type="date" value={form.paymentDate} onChange={e => setForm(f => ({ ...f, paymentDate: e.target.value }))}
                          className="w-full px-3 py-2 bg-[#0a0f1e] border border-[#2d3748] rounded-lg text-sm text-white outline-none focus:border-blue-500" />
                        {!cashPeriodSearchIsCurrent && (
                          <p className="text-xs text-gray-500 mt-1">
                            {looksLikeIsoDate(form.paymentDate) ? "Validando el período para esta fecha…" : "Ingresá una fecha de pago válida."}
                          </p>
                        )}
                      </div>
                      {cashPeriodAvailability.eligibleCandidates.length > 1 && (
                        <div>
                          <label className="block text-xs text-gray-400 mb-1">Período / refacturación</label>
                          <select value={selectedCashPeriodKey} onChange={e => setSelectedCashPeriodKey(e.target.value)}
                            className="w-full px-3 py-2 bg-[#0a0f1e] border border-[#2d3748] rounded-lg text-sm text-white outline-none focus:border-blue-500">
                            <option value="">Seleccionar período...</option>
                            {cashPeriodAvailability.eligibleCandidates.map(c => (
                              <option key={cashPeriodCandidateKey(c)} value={cashPeriodCandidateKey(c)}>
                                {cashPeriodCandidateLabel(c)} — {formatCurrency((c.cashPaymentAmountCents ?? 0) / 100)}
                              </option>
                            ))}
                          </select>
                        </div>
                      )}

                      {!selectedCashPeriodCandidate ? (
                        <p className="text-xs text-gray-500">Elegí un período para continuar.</p>
                      ) : (
                        <>
                          <div className="text-xs space-y-1">
                            <div className="flex justify-between text-gray-400">
                              <span>Período</span>
                              <span className="text-white">{cashPeriodCandidateLabel(selectedCashPeriodCandidate)}</span>
                            </div>
                            <div className="flex justify-between text-gray-400">
                              <span>Nominal</span>
                              <span className="text-white">{formatCurrency(selectedCashPeriodCandidate.nominalAmountCents / 100)}</span>
                            </div>
                            <div className="flex justify-between text-gray-400">
                              <span>Descuento</span>
                              <span className="text-emerald-400">-{formatCurrency((selectedCashPeriodCandidate.discountAmountCents ?? 0) / 100)}</span>
                            </div>
                            <div className="flex justify-between text-gray-300 font-medium border-t border-emerald-500/20 pt-1">
                              <span>Importe de contado</span>
                              <span className="text-white">{formatCurrency((selectedCashPeriodCandidate.cashPaymentAmountCents ?? 0) / 100)}</span>
                            </div>
                            <div className="flex justify-between text-gray-400">
                              <span>Fecha límite</span>
                              <span className={selectedCashPeriodCandidate.deadlineStatus === "vigente" ? "text-emerald-400" : "text-amber-400"}>
                                {new Date(selectedCashPeriodCandidate.deadline + "T12:00:00").toLocaleDateString("es-AR")}
                                {" "}({selectedCashPeriodCandidate.deadlineStatus === "vigente" ? "Vigente" : "Vencido"})
                              </span>
                            </div>
                          </div>
                          <button type="button"
                            disabled={!cashPeriodSearchIsCurrent}
                            onClick={() => setCashPeriodTarget(buildCashPeriodGroupFromCandidate(selectedCashPeriodCandidate))}
                            className="w-full py-2 px-4 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-sm font-medium transition-all disabled:opacity-50">
                            Continuar con pago de contado
                          </button>
                        </>
                      )}
                    </div>
                  )}
                </div>
              )}

              {/* Installment selector */}
              {showCuotaFields && pendingInstallments.length > 0 && (
                <div>
                  <label className="block text-xs text-gray-400 mb-1">Cuota (opcional)</label>
                  <select
                    value={form.installmentId}
                    onChange={e => {
                      const id = e.target.value;
                      const inst = installments.find((i: any) => String(i.id) === id);
                      setInstallmentNoLongerAvailable(false);
                      setForm(f => {
                        const amount = inst ? String(inst.amount) : f.amount;
                        return {
                          ...f,
                          // Pago nuevo: una cuota de la próxima póliza se imputa a esa póliza.
                          policyId: !editing && inst?.policyId != null ? String(inst.policyId) : f.policyId,
                          installmentId: id,
                          amount,
                          dueDate: id ? (inst?.dueDate ?? "") : "",
                          // Con un único medio de pago, su importe sigue siempre
                          // al de la cuota elegida — con 2+ splits no hace nada.
                          splits: syncSingleBatchSplitAmount(f.splits, amount),
                        };
                      });
                    }}
                    className="w-full px-3 py-2 bg-[#0a0f1e] border border-[#2d3748] rounded-lg text-sm text-white outline-none focus:border-blue-500"
                  >
                    <option value="">Sin vincular cuota específica</option>
                    {installmentGroups == null
                      ? pendingInstallments.map((inst: any) => (
                          <option key={inst.id} value={inst.id}>
                            Cuota #{inst.number} — vence {inst.dueDate} — {"$"}{inst.amount.toLocaleString("es-AR")}
                          </option>
                        ))
                      : installmentGroups.map(({ source, items }) => (
                          <optgroup key={source.policyId} data-testid={`installment-group-${source.policyId}`}
                            label={source.upcoming
                              ? `Póliza ${source.policyNumber} · ${upcomingPolicyLabel(source.startDate)}`
                              : `Póliza ${source.policyNumber}`}>
                            {items.map((inst: any) => (
                              <option key={inst.id} value={inst.id}>
                                Cuota #{inst.number} — vence {inst.dueDate} — {"$"}{inst.amount.toLocaleString("es-AR")}
                                {source.upcoming ? ` — próxima póliza (inicia ${formatCalendarDateAr(source.startDate)})` : ""}
                              </option>
                            ))}
                          </optgroup>
                        ))}
                  </select>
                  {selectedInstallment && (
                    <p className="text-xs text-blue-400 mt-1">Importe auto-completado desde la cuota seleccionada.</p>
                  )}
                  {selectedInstallmentSource?.upcoming && (
                    <p className="text-xs text-amber-300 mt-1" data-testid="upcoming-installment-note">
                      Cuota de la próxima póliza {selectedInstallmentSource.policyNumber}, que inicia el{" "}
                      {formatCalendarDateAr(selectedInstallmentSource.startDate)}. El pago se imputa a esa póliza.
                    </p>
                  )}
                </div>
              )}
              {showCuotaFields && !editing && installmentNoLongerAvailable && (
                <p className="text-xs text-amber-400 flex items-start gap-1.5">
                  <Info className="w-3.5 h-3.5 flex-shrink-0 mt-0.5" />
                  <span>{INSTALLMENT_NO_LONGER_AVAILABLE_MESSAGE}</span>
                </p>
              )}
            </div>
          ) : (
            /* Campos manuales */
            <div className="space-y-3 p-3 bg-[#0a0f1e] border border-[#2d3748] rounded-lg">
              <p className="text-xs text-gray-500">Completá los datos del pago sin vincular póliza del sistema</p>
              <div>
                <label className="block text-xs text-gray-400 mb-1">Nombre del pagador</label>
                <input type="text" value={form.manualPayer}
                  onChange={e => setForm(f => ({ ...f, manualPayer: e.target.value }))}
                  placeholder="Nombre completo..."
                  className="w-full px-3 py-2 bg-[#0d1424] border border-[#2d3748] rounded-lg text-sm text-white placeholder-gray-500 outline-none focus:border-blue-500" />
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs text-gray-400 mb-1">N° de póliza</label>
                  <input type="text" value={form.manualPolicyNumber}
                    onChange={e => setForm(f => ({ ...f, manualPolicyNumber: e.target.value }))}
                    placeholder="Ej: 12345678"
                    className="w-full px-3 py-2 bg-[#0d1424] border border-[#2d3748] rounded-lg text-sm text-white placeholder-gray-500 outline-none focus:border-blue-500" />
                </div>
                <div>
                  <label className="block text-xs text-gray-400 mb-1">Compañía</label>
                  <input type="text" value={form.manualCompany}
                    onChange={e => setForm(f => ({ ...f, manualCompany: e.target.value }))}
                    placeholder="Ej: MAPFRE"
                    className="w-full px-3 py-2 bg-[#0d1424] border border-[#2d3748] rounded-lg text-sm text-white placeholder-gray-500 outline-none focus:border-blue-500" />
                </div>
              </div>
            </div>
          )}

          {showCuotaFields && (
          <>
          {/* Importe */}
          <div>
            <label className="block text-xs text-gray-400 mb-1">Importe *</label>
            <div className="relative">
              <span className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400 text-sm">$</span>
              <input type="number" value={form.amount}
                onChange={e => {
                  // Volver a escribir el importe = pago consciente sin cuota.
                  if (e.target.value !== "") setInstallmentNoLongerAvailable(false);
                  setForm(f => ({
                    ...f,
                    amount: e.target.value,
                    // Con un único medio de pago, su importe sigue siempre al
                    // importe total — con 2+ splits no hace nada (reparto manual).
                    splits: syncSingleBatchSplitAmount(f.splits, e.target.value),
                  }));
                }}
                placeholder="0.00"
                className="w-full pl-7 pr-3 py-2 bg-[#0a0f1e] border border-[#2d3748] rounded-lg text-sm text-white placeholder-gray-500 outline-none focus:border-blue-500" />
            </div>
          </div>

          {/* Medios de pago (splits) — Etapa 3B-2 */}
          <div>
            <div className="flex items-center justify-between mb-1.5">
              <label className="block text-xs text-gray-400">Medios de pago *</label>
              <button type="button"
                onClick={() => setForm(f => ({ ...f, splits: addBatchSplitRow(f.splits) }))}
                disabled={isRendered}
                className="text-xs text-blue-400 hover:text-blue-300 disabled:opacity-40 disabled:cursor-not-allowed transition-colors">
                + Agregar medio
              </button>
            </div>

            <div className="space-y-2">
              {form.splits.map((split, idx) => (
                <div key={split.uid} className="space-y-2">
                  <div className="flex items-center gap-2">
                    <label htmlFor={`split-method-${split.uid}`} className="sr-only">
                      Método del medio de pago {idx + 1}
                    </label>
                    <select
                      id={`split-method-${split.uid}`}
                      value={split.method}
                      disabled={isRendered}
                      onChange={e => setForm(f => ({ ...f, splits: updateSplitMethodPreservingChecks(f.splits, split.uid, e.target.value) }))}
                      className="payment-method-select flex-1 min-w-0 px-2 py-2 bg-[#0a0f1e] border border-[#2d3748] rounded-lg text-sm text-white outline-none focus:border-blue-500 disabled:opacity-50"
                    >
                      <optgroup label="Cuentas propias">
                        {["efectivo", "transferencia", "cheque"].map((key) => (
                          <option key={key} value={key}>{METHOD_LABELS[key]}</option>
                        ))}
                      </optgroup>
                      <optgroup label="Directo a Compañía">
                        {["transferencia_compania", "link_pago"].map((key) => (
                          <option key={key} value={key}>{METHOD_LABELS[key]}</option>
                        ))}
                      </optgroup>
                    </select>

                    <label htmlFor={`split-amount-${split.uid}`} className="sr-only">
                      Importe del medio de pago {idx + 1}
                    </label>
                    <div className="relative w-28 shrink-0">
                      <span className="absolute left-2 top-1/2 -translate-y-1/2 text-gray-400 text-xs">$</span>
                      <input
                        id={`split-amount-${split.uid}`}
                        type="number" step="0.01" min="0"
                        value={split.amount}
                        disabled={isRendered}
                        onChange={e => setForm(f => ({ ...f, splits: updateBatchSplitRow(f.splits, split.uid, { amount: e.target.value }) }))}
                        placeholder="0.00"
                        className="w-full pl-5 pr-2 py-2 bg-[#0a0f1e] border border-[#2d3748] rounded-lg text-sm text-white placeholder-gray-500 outline-none focus:border-blue-500 disabled:opacity-50"
                      />
                    </div>

                    <button type="button"
                      onClick={() => setForm(f => ({ ...f, splits: fundingActive ? removeFundingSplitRow(f.splits, split.uid) : removeBatchSplitRow(f.splits, split.uid) }))}
                      disabled={isRendered || (!fundingActive && form.splits.length <= 1)}
                      aria-label={`Eliminar medio de pago ${idx + 1} (${METHOD_LABELS[split.method] || split.method})`}
                      className="p-2 text-gray-400 hover:text-red-400 disabled:opacity-30 disabled:cursor-not-allowed transition-colors shrink-0">
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </div>

                  {/* Migración 0028: subformulario de cheque(s) — mismo componente que "Cobrar en lote" */}
                  {split.method === "cheque" && !isRendered && (
                    <CheckSubForm
                      split={split}
                      onAdd={() => setForm(f => ({ ...f, splits: addCheckToSplit(f.splits, split.uid) }))}
                      onRemove={(checkUid) => setForm(f => ({ ...f, splits: removeCheckFromSplit(f.splits, split.uid, checkUid) }))}
                      onUpdate={(checkUid, patch) => setForm(f => ({ ...f, splits: updateCheckInSplit(f.splits, split.uid, checkUid, patch) }))}
                    />
                  )}
                </div>
              ))}
            </div>

            {/* Totales / diferencia — todo en centavos, nunca suma directa de floats */}
            {fundingActive ? (
              <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-gray-400" data-testid="funding-splits-totals">
                <span>Importe a cancelar: <span className="text-white font-medium">{formatCurrencyCents(fundingTargetCents)}</span></span>
                <span>Dinero real: <span className="text-white font-medium">{formatCurrencyCents(fundingRealCents)}</span></span>
                {fundingSplits.length === 0 && <span className="text-emerald-300">Sin medios reales: se cubre con saldo a favor</span>}
              </div>
            ) : (
            <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-gray-400">
              <span>Total del cobro: <span className="text-white font-medium">
                {splitTotals.totalCents != null ? formatCurrencyCents(splitTotals.totalCents) : "—"}
              </span></span>
              <span>Distribuido: <span className="text-white font-medium">
                {formatCurrencyCents(splitTotals.distributedCents)}
              </span></span>
              {splitsValidation.group !== "mixed" && splitTotals.diferenciaCents != null && splitTotals.diferenciaCents !== 0 && (
                <span className={splitTotals.diferenciaCents > 0 ? "text-yellow-400" : "text-red-400"}>
                  {form.splits.length === 1
                    ? SINGLE_SPLIT_MISMATCH_MESSAGE
                    : splitTotals.diferenciaCents > 0
                      ? `Faltan distribuir ${formatCurrencyCents(splitTotals.diferenciaCents)}`
                      : `Se excede por ${formatCurrencyCents(Math.abs(splitTotals.diferenciaCents))}`}
                </span>
              )}
            </div>
            )}

            {/* Migración 0028: además de "mixed", cubre los errores propios de
                cheque (número/banco/vencimiento faltante, suma de cheques
                distinta al importe del split) que validateBatchSplitsForm ya
                valida y que el bloque de diferencia de arriba no muestra. */}
            {effectiveSplitsValidation.errorMessage && (
              <p className="mt-2 text-xs text-red-400" role="alert">{effectiveSplitsValidation.errorMessage}</p>
            )}
          </div>

          {/* Recargo Pronto Pago (solo Rivadavia + método propio) */}
          {showSurchargeCheckbox && (
            isRendered ? (
              <div className="p-3 bg-purple-900/20 border border-purple-500/20 rounded-lg">
                <span className="text-xs text-purple-400">
                  Recargo Pronto Pago: {editing?.payment.hasSurcharge ? `aplicado (${formatCurrency(editing.payment.surchargeAmount ?? SURCHARGE_AMOUNT)})` : "no aplicado"}
                </span>
              </div>
            ) : (
              <div className="flex items-center gap-2 p-3 bg-purple-900/20 border border-purple-500/20 rounded-lg cursor-pointer"
                onClick={() => setApplyProntoPagoSurcharge(v => !v)}>
                <input type="checkbox" id="pp-surcharge" checked={applyProntoPagoSurcharge}
                  onChange={e => setApplyProntoPagoSurcharge(e.target.checked)}
                  className="w-4 h-4 accent-purple-500" />
                <label htmlFor="pp-surcharge" className="text-xs text-purple-300 cursor-pointer">
                  Registrar recargo Pronto Pago ({formatCurrency(editing?.payment.hasSurcharge ? (editing.payment.surchargeAmount ?? SURCHARGE_AMOUNT) : SURCHARGE_AMOUNT)}) — Rivadavia
                </label>
              </div>
            )
          )}

          {fundingEligible && (
            <IndividualAccountFundingSection
              insuredName={selectedPolicy?.insured?.name ?? ""}
              funding={funding}
              onChange={setFunding}
              balance={fundingBalance}
              balanceLoading={fundingBalanceLoading}
              balanceError={fundingBalanceError}
              onRetryBalance={() => setFundingBalanceNonce((n) => n + 1)}
              targetCents={fundingTargetCents}
              installmentAmountCents={installmentAmountCents}
              surchargeCents={fundingSurchargeCents}
              realCents={fundingRealCents}
              maxCreditCents={fundingMaxCreditCents}
              multipleRealSplits={fundingSplits.length > 1}
              preview={fundingPreview}
              fieldsErrorMessage={fundingFieldsValidation.valid ? null : fundingFieldsValidation.errorMessage}
              showDebtOption={showFundingDebtOption}
              shortfallAfterCreditCents={fundingShortfallAfterCredit}
              duplicateWarning={fundingDuplicateWarning}
            />
          )}

          {/* Fechas */}
          <div className="grid grid-cols-2 gap-4">
            <div>
              <label className="block text-xs text-gray-400 mb-1">Fecha de pago *</label>
              <input type="date" value={form.paymentDate} onChange={e => setForm(f => ({ ...f, paymentDate: e.target.value }))}
                disabled={isRendered}
                className="w-full px-3 py-2 bg-[#0a0f1e] border border-[#2d3748] rounded-lg text-sm text-white outline-none focus:border-blue-500 disabled:opacity-50" />
            </div>
            <div>
              <label className="block text-xs text-gray-400 mb-1">Período (mes)</label>
              <input type="month" value={form.periodMonth} onChange={e => setForm(f => ({ ...f, periodMonth: e.target.value }))}
                className="w-full px-3 py-2 bg-[#0a0f1e] border border-[#2d3748] rounded-lg text-sm text-white outline-none focus:border-blue-500" />
            </div>
          </div>

          {/* Vencimiento de cuota */}
          <div>
            <label className="block text-xs text-gray-400 mb-1">Vencimiento de cuota</label>
            <input
              type="date"
              value={form.dueDate}
              onChange={e => setForm(f => ({ ...f, dueDate: e.target.value }))}
              disabled={isRendered || !!form.installmentId}
              className="w-full px-3 py-2 bg-[#0a0f1e] border border-[#2d3748] rounded-lg text-sm text-white outline-none focus:border-blue-500 disabled:opacity-50"
            />
            {form.installmentId ? (
              <p className="text-xs text-blue-400/60 mt-1">Tomado de la cuota vinculada</p>
            ) : (
              <p className="text-xs text-gray-500 mt-1">Opcional — fecha límite para rendir esta cuota</p>
            )}
          </div>

          {/* Estado */}
          <div>
            <label className="block text-xs text-gray-400 mb-1">Estado</label>
            <select value={form.status} onChange={e => setForm(f => ({ ...f, status: e.target.value }))}
              className="w-full px-3 py-2 bg-[#0a0f1e] border border-[#2d3748] rounded-lg text-sm text-white outline-none focus:border-blue-500">
              <option value="confirmado">Confirmado</option>
              <option value="pendiente">Pendiente</option>
              <option value="anulado">Anulado</option>
            </select>
          </div>

          {/* Notas */}
          <div>
            <label className="block text-xs text-gray-400 mb-1">Notas</label>
            <textarea value={form.notes} onChange={e => setForm(f => ({ ...f, notes: e.target.value }))}
              rows={2} placeholder="Observaciones opcionales..."
              className="w-full px-3 py-2 bg-[#0a0f1e] border border-[#2d3748] rounded-lg text-sm text-white placeholder-gray-500 outline-none focus:border-blue-500 resize-none" />
          </div>
          </>
          )}
        </div>
        <div className="flex gap-3 px-6 py-4 border-t border-[#1f2937]">
          <button onClick={onClose}
            className="flex-1 py-2 px-4 rounded-lg border border-[#2d3748] text-gray-400 text-sm hover:text-white hover:bg-[#1a2540] transition-all">
            Cancelar
          </button>
          {/* Con modalidad "contado" ya activa, la acción real es "Continuar
              con pago de contado" (dentro del bloque de arriba) — este botón
              quedaría redundante/sin función, así que se oculta en vez de
              dejarlo deshabilitado sin explicación. */}
          {showCuotaFields && (
            <button onClick={handleSave} disabled={isImputarButtonDisabled(saving, effectiveSplitsValidation.valid) || blockedByUnavailableInstallment || blockedByPolicySelector || !fundingReady}
              className="flex-1 py-2 px-4 rounded-lg bg-blue-600 hover:bg-blue-500 text-white text-sm font-medium transition-all disabled:opacity-50">
              {saving ? "Guardando..." : editing ? "Guardar cambios" : "Imputar pago"}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

// ─── Cuenta corriente del asegurado en "Imputar pago" ───────────────────────
// Presentacional: todo el cálculo vive en individual-account-funding-form.ts
// (mismo plan que valida el backend). Exportado para tests.
export function IndividualAccountFundingSection(props: {
  insuredName: string;
  funding: IndividualFundingFormState;
  onChange: (updater: (f: IndividualFundingFormState) => IndividualFundingFormState) => void;
  balance: AccountHolderBalance | null;
  balanceLoading: boolean;
  balanceError: boolean;
  onRetryBalance: () => void;
  targetCents: number;
  installmentAmountCents: number;
  surchargeCents: number;
  realCents: number;
  /** Saldo de "Aplicar saldo máximo" (maxApplicableCreditCents), siempre entre $0 y el disponible. */
  maxCreditCents: number;
  /** Con varios medios el saldo no los reduce solo: se avisa cuánto redistribuir. */
  multipleRealSplits: boolean;
  preview: ReturnType<typeof computeIndividualFundingPreview> | null;
  fieldsErrorMessage: string | null;
  showDebtOption: boolean;
  shortfallAfterCreditCents: number;
  duplicateWarning: boolean;
}) {
  const { funding, onChange, balance } = props;
  const availableCents = balance?.availableCreditCents ?? 0;
  const maxCredit = props.maxCreditCents;
  const errorMessage = props.fieldsErrorMessage ?? (props.preview && !props.preview.ok ? props.preview.errorMessage : null);
  const summary = props.preview?.ok
    ? buildIndividualFundingSummary({
        installmentAmountCents: props.installmentAmountCents, surchargeCents: props.surchargeCents, plan: props.preview.plan,
        priorBalanceCents: balance?.balanceCents,
      })
    : null;

  return (
    <div className="space-y-3 p-3 bg-emerald-500/5 border border-emerald-500/20 rounded-lg" data-testid="individual-account-funding">
      <label className="flex items-start gap-2 cursor-pointer">
        <input type="checkbox" checked={funding.enabled}
          onChange={(e) => { const enabled = e.target.checked; onChange(() => ({ ...emptyIndividualFundingState(), enabled })); }}
          className="w-4 h-4 mt-0.5 accent-emerald-500" />
        <span className="text-xs text-emerald-200">
          Usar cuenta corriente de <span className="font-medium text-white">{props.insuredName || "el asegurado"}</span>
          <span className="block text-gray-400">Saldo a favor, saldo deudor autorizado o sobrante como nuevo saldo a favor.</span>
        </span>
      </label>

      {funding.enabled && (
        <>
          <div className="text-xs" aria-live="polite">
            {props.balanceLoading && <span className="text-gray-400">Leyendo saldo del asegurado…</span>}
            {!props.balanceLoading && props.balanceError && (
              <span className="text-red-400">
                No se pudo leer el saldo.{" "}
                <button type="button" onClick={props.onRetryBalance} className="underline hover:text-red-300">Reintentar</button>
              </span>
            )}
            {!props.balanceLoading && !props.balanceError && balance && (
              balance.balanceCents < 0 ? (
                <span className="text-amber-300" data-testid="funding-balance">Saldo deudor actual: {formatCurrencyCents(-balance.balanceCents)} — sin saldo a favor disponible</span>
              ) : (
                <span className="text-gray-300" data-testid="funding-balance">Saldo a favor disponible: <span className="text-white font-medium">{formatCurrencyCents(availableCents)}</span></span>
              )
            )}
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label htmlFor="funding-credit" className="block text-xs text-gray-400 mb-1">Saldo a favor a aplicar</label>
              <div className="flex flex-col gap-1">
                <input id="funding-credit" type="number" step="0.01" min="0" value={funding.creditAppliedInput}
                  disabled={!balance || availableCents === 0}
                  onChange={(e) => { const v = e.target.value; onChange((f) => ({ ...f, creditAppliedInput: v })); }}
                  placeholder="0.00"
                  className="w-full min-w-0 px-2 py-2 bg-[#0a0f1e] border border-[#2d3748] rounded-lg text-sm text-white outline-none focus:border-emerald-500 disabled:opacity-50" />
                <button type="button" disabled={!balance || maxCredit === 0}
                  onClick={() => onChange((f) => ({ ...f, creditAppliedInput: String(maxCredit / 100) }))}
                  title={`Aplica ${formatCurrencyCents(maxCredit)} de saldo a favor`}
                  className="self-start px-2 py-1 text-xs rounded-lg border border-emerald-500/30 text-emerald-300 hover:bg-emerald-500/10 disabled:opacity-40">
                  Aplicar saldo máximo
                </button>
              </div>
              <p className="text-[11px] text-gray-500 mt-1" data-testid="funding-credit-help">
                {props.multipleRealSplits
                  ? `Con varios medios, el saldo no los reduce solo: ajustalos para que saldo + medios = ${formatCurrencyCents(props.targetCents)}.`
                  : `Máximo aplicable: ${formatCurrencyCents(maxCredit)}. El medio de pago se reduce solo.`}
              </p>
            </div>
            <div>
              <label htmlFor="funding-rounding" className="block text-xs text-gray-400 mb-1">Redondeo oficina (máx. {formatCurrencyCents(MAX_ROUNDING_ADJUSTMENT_CENTS)})</label>
              <input id="funding-rounding" type="number" step="0.01" min="0" value={funding.roundingCoverageInput}
                onChange={(e) => { const v = e.target.value; onChange((f) => ({ ...f, roundingCoverageInput: v })); }}
                placeholder="0.00"
                className="w-full px-2 py-2 bg-[#0a0f1e] border border-[#2d3748] rounded-lg text-sm text-white outline-none focus:border-emerald-500" />
            </div>
          </div>

          {props.showDebtOption && (
            <div className="space-y-2 p-2 bg-amber-500/5 border border-amber-500/20 rounded-lg">
              <label className="flex items-start gap-2 cursor-pointer">
                <input type="checkbox" checked={funding.debtAuthorized}
                  onChange={(e) => { const v = e.target.checked; onChange((f) => setFundingDebtAuthorized(f, v)); }}
                  className="w-4 h-4 mt-0.5 accent-amber-500" />
                <span className="text-xs text-amber-200">
                  Autorizar saldo deudor por el faltante ({formatCurrencyCents(props.shortfallAfterCreditCents)})
                </span>
              </label>
              {funding.debtAuthorized && (
                <input type="text" value={funding.debtReason} aria-label="Motivo del saldo deudor"
                  onChange={(e) => { const v = e.target.value; onChange((f) => ({ ...f, debtReason: v })); }}
                  placeholder="Motivo (obligatorio)"
                  className="w-full px-2 py-2 bg-[#0a0f1e] border border-[#2d3748] rounded-lg text-sm text-white placeholder-gray-500 outline-none focus:border-amber-500" />
              )}
            </div>
          )}

          {summary && (
            <div className="text-xs space-y-1 border-t border-emerald-500/20 pt-2" data-testid="funding-summary">
              {summary.map((line) => (
                <div key={line.key} className={cn("flex justify-between",
                  line.kind === "total" ? "text-gray-200 font-medium" : "text-gray-400")}>
                  <span>{line.label}</span>
                  <span className={cn(
                    line.kind === "credit" ? "text-emerald-300" : line.kind === "debt" ? "text-amber-300" : "text-white")}>
                    {formatCurrencyCents(line.amountCents)}
                  </span>
                </div>
              ))}
            </div>
          )}
          {errorMessage && <p className="text-xs text-red-400" role="alert">{errorMessage}</p>}
          {props.duplicateWarning && (
            <p className="text-xs text-amber-300">Posible cheque duplicado: revisá los datos y volvé a confirmar para registrarlo igual.</p>
          )}
        </>
      )}
    </div>
  );
}

// ─── Pago individual con saldo en el listado ────────────────────────────────
// Identificado por payment.accountFunding (relación estructurada del cobro,
// ver GET /payments) — nunca por texto. No se edita ni elimina como un pago
// suelto: solo notas, o "Anular cobro" (restituye saldo) y volver a cargarlo.

export function IndividualFundedBadge() {
  return (
    <span className="px-1.5 py-0.5 rounded text-[10px] border border-sky-500/30 bg-sky-500/10 text-sky-300 whitespace-nowrap" data-testid="individual-funded-badge">
      Pago individual
    </span>
  );
}

export function IndividualFundedRowDetails({ funding }: { funding: IndividualAccountFundingRowData }) {
  return (
    <div className="flex flex-wrap gap-x-3 gap-y-0.5 text-[11px]" data-testid="individual-funded-details">
      {describeIndividualAccountFundingRow(funding).map((line) => (
        <span key={line.label} className={cn(
          line.kind === "credit" ? "text-emerald-300" : line.kind === "debt" ? "text-amber-300" : "text-gray-400")}>
          {line.label} {formatCurrencyCents(line.amountCents)}
        </span>
      ))}
    </div>
  );
}

export function IndividualFundedRowActions({ status, rendered, onCancel, onEditNotes, compact = false }: {
  status: string;
  rendered: boolean;
  onCancel: () => void;
  onEditNotes: () => void;
  compact?: boolean;
}) {
  if (status === "anulado") return null;
  return (
    <>
      <button onClick={onEditNotes} title="Editar notas"
        className={compact
          ? "flex items-center gap-1 px-2 py-1 rounded text-xs border border-[#2d3748] text-gray-300 hover:text-blue-400 transition-colors"
          : "text-gray-400 hover:text-blue-400 transition-colors"}>
        <Edit2 className={compact ? "w-3 h-3" : "w-4 h-4"} />{compact && " Notas"}
      </button>
      {rendered ? (
        <span className="text-[11px] text-gray-500" title="Para anular el cobro, primero anulá la rendición.">Rendido</span>
      ) : (
        <button onClick={onCancel} title="Anular cobro (restituye el saldo)"
          className={compact
            ? "flex items-center gap-1 px-2 py-1 rounded text-xs border border-red-500/30 text-red-400 hover:bg-red-500/10 transition-colors"
            : "text-red-400 hover:text-red-300 transition-colors"}>
          <Ban className={compact ? "w-3 h-3" : "w-4 h-4"} />{compact && " Anular cobro"}
        </button>
      )}
    </>
  );
}

// Etapa 3B-2: badge de método para la tabla. Un solo split → badge normal,
// sin cambios visuales. N>1 splits → badge "Combinado" + resumen compacto
// agrupado por método (sin alterar los splits originales), visible sin abrir
// edición — sin agregar una columna nueva a la tabla.
function PaymentMethodBadge({ splits, paymentMethod, compact = false }: {
  splits: { method: string; amountCents: number }[]; paymentMethod: string; compact?: boolean;
}) {
  // Solo el badge — nunca el resumen de splits acá (eso ensanchaba la tabla,
  // ver SplitsDetailPanel + el chevron de expansión que lo reemplaza).
  if (!splits || splits.length <= 1) {
    const method = splits?.[0]?.method ?? paymentMethod;
    return (
      <span className={cn(compact ? "px-2 py-0.5 rounded border" : "px-2 py-0.5 rounded text-xs border",
        METHOD_COLORS[method] || "text-gray-400 border-gray-500/30")}>
        {METHOD_LABELS[method] || method}
      </span>
    );
  }
  return (
    <span className={cn(compact ? "px-2 py-0.5 rounded border" : "px-2 py-0.5 rounded text-xs border",
      "bg-indigo-500/20 text-indigo-300 border-indigo-500/30")}>
      Combinado
    </span>
  );
}

// Botón de expansión para un payment con 2+ splits — la fila/card arranca
// cerrada; al abrirla se muestra SplitsDetailPanel debajo, ocupando el ancho
// disponible en vez de ensanchar la columna de Método.
function SplitsExpandToggle({ expanded, onToggle }: { expanded: boolean; onToggle: () => void }) {
  return (
    <button type="button" onClick={onToggle}
      aria-label={expanded ? "Ocultar desglose de medios de pago" : "Ver desglose de medios de pago"}
      aria-expanded={expanded}
      className="text-gray-400 hover:text-white transition-colors shrink-0">
      <ChevronDown className={cn("w-3.5 h-3.5 transition-transform", expanded && "rotate-180")} />
    </button>
  );
}

// Detalle expandido de un pago combinado: método + importe agrupado (métodos
// repetidos se suman) + total distribuido. Es puramente de lectura sobre
// payment.splits ya cargado — no dispara ningún cálculo ni cambia el payload
// de edición.
function SplitsDetailPanel({ splits }: { splits: { method: string; amountCents: number }[] }) {
  const grouped = groupSplitsByMethod(splits);
  const totalCents = grouped.reduce((s, g) => s + g.amountCents, 0);
  return (
    <div className="rounded-lg border border-[#2d3748] bg-[#0a0f1e] p-3 space-y-1.5 max-w-sm">
      {grouped.map(g => (
        <div key={g.method} className="flex items-center justify-between gap-3 text-xs">
          <span className={cn("px-1.5 py-0.5 rounded border shrink-0", METHOD_COLORS[g.method] || "text-gray-400 border-gray-500/30")}>
            {METHOD_LABELS[g.method] || g.method}
          </span>
          <span className="text-gray-300">{formatCurrency(g.amountCents / 100)}</span>
        </div>
      ))}
      <div className="flex items-center justify-between gap-3 text-xs pt-1.5 border-t border-[#1f2937]">
        <span className="text-gray-500">Total distribuido</span>
        <span className="text-white font-medium">{formatCurrency(totalCents / 100)}</span>
      </div>
    </div>
  );
}

function CobranzasTab() {
  const [payments, setPayments] = useState<PaymentRow[]>([]);
  const [stats, setStats] = useState<Stats | null>(null);
  const [loading, setLoading] = useState(true);
  const [modalOpen, setModalOpen] = useState(false);
  const [editing, setEditing] = useState<PaymentRow | null>(null);
  const [filterMethod, setFilterMethod] = useState("");
  const [filterVista, setFilterVista] = useState<"pendiente_rendir" | "rendidos" | "anulados" | "todos">("pendiente_rendir");
  const [search, setSearch] = useState("");
  // Desglose de splits: cerrado por defecto, uno por payment.id — solo UI,
  // no afecta payload ni cálculos.
  const [expandedIds, setExpandedIds] = useState<Set<number>>(new Set());
  function toggleExpanded(id: number) {
    setExpandedIds(prev => {
      const n = new Set(prev);
      if (n.has(id)) n.delete(id); else n.add(id);
      return n;
    });
  }

  async function load() {
    setLoading(true);
    try {
      const [p, s] = await Promise.all([api.get("/api/payments"), api.get("/api/payments/stats")]);
      setPayments(p);
      setStats(s);
    } catch { toast.error("Error al cargar pagos"); }
    setLoading(false);
  }

  useEffect(() => { load(); }, []);

  async function handleDelete(id: number) {
    if (!confirm("¿Eliminar este pago?")) return;
    try {
      await api.delete(`/api/payments/${id}`);
      toast.success("Pago eliminado");
      load();
    } catch (err: any) {
      const msg = err?.message || "";
      const status = err?.status;
      // El backend ya trae un mensaje específico y accionable para 400/409
      // (rendido, cheques asociados, hijo de un cobro múltiple) — se muestra
      // tal cual, igual que en handleSave. El genérico queda solo para
      // fallos inesperados (5xx, red, sin mensaje).
      if (msg && status && status < 500) toast.error(msg);
      else toast.error("Error al eliminar el pago");
    }
  }

  // Migración 0028: un pago con cheques reales asociados nunca se borra
  // físicamente (DELETE ya lo rechaza con 409) — la única corrección
  // disponible es anularlo (soft, conserva payment_splits/received_checks
  // para trazabilidad) y volver a cargarlo si hace falta. Mismo criterio que
  // POST /payment-batches/:id/cancel para cobros múltiples.
  async function handleAnular(id: number) {
    if (!confirm(
      "Este pago tiene cheques asociados. No se eliminará físicamente. Se anulará el pago y el cheque quedará anulado."
    )) return;
    try {
      await api.put(`/api/payments/${id}`, { status: "anulado" });
      toast.success("Pago anulado");
      load();
    } catch (err: any) {
      const msg = err?.message || "";
      const status = err?.status;
      if (msg && status && status < 500) toast.error(msg);
      else toast.error("Error al anular el pago");
    }
  }

  // Rediseño Pago de contado: una fila colapsada nunca es un payments.id
  // real (PUT/DELETE /payments/:id ya rechazan tocar un hijo de batch por
  // separado) — la única corrección posible es anular el cobro completo,
  // mismo endpoint y mismo efecto (cuotas revierten a su estado anterior)
  // que "Anular cobro" en Cobrar en lote.
  // Pago individual con saldo: se anula el cobro completo (lote de un ítem) —
  // el backend restituye el saldo aplicado y anula la deuda / saldo a favor
  // generados, o responde 409 si un movimiento posterior ya los consumió.
  async function handleAnularIndividualFunded(batchId: number) {
    if (!confirm(INDIVIDUAL_FUNDED_CANCEL_CONFIRM)) return;
    try {
      await api.post(`/api/payment-batches/${batchId}/cancel`, { confirm: true, reason: null });
      toast.success("Cobro anulado — saldo restituido");
      load();
    } catch (err: any) {
      const msg = err?.message || "";
      const status = err?.status;
      if (err?.body?.code === "ACCOUNT_MOVEMENT_REQUIRES_MANUAL_REVIEW") {
        toast.error("No se puede anular automáticamente: el saldo de este cobro ya fue usado en otra operación. Requiere revisión manual.");
      } else if (msg && status && status < 500) toast.error(msg);
      else toast.error("Error al anular el cobro");
    }
  }

  async function handleEditIndividualFundedNotes(batchId: number, currentNotes: string | null) {
    const next = window.prompt("Notas del cobro", currentNotes ?? "");
    if (next === null) return;
    try {
      await api.patch(`/api/payment-batches/${batchId}`, { notes: next });
      toast.success("Notas actualizadas");
      load();
    } catch (err: any) {
      const msg = err?.message || "";
      const status = err?.status;
      if (msg && status && status < 500) toast.error(msg);
      else toast.error("Error al actualizar las notas");
    }
  }

  async function handleAnularBatch(batchId: number) {
    if (!confirm(
      "¿Anular este cobro de período de contado? Las cuotas del período vuelven a su estado anterior — no se puede deshacer."
    )) return;
    try {
      await api.post(`/api/payment-batches/${batchId}/cancel`, { confirm: true, reason: null });
      toast.success("Cobro de contado anulado");
      load();
    } catch (err: any) {
      const msg = err?.message || "";
      const status = err?.status;
      if (msg && status && status < 500) toast.error(msg);
      else toast.error("Error al anular el cobro de contado");
    }
  }

  const filtered = payments.filter(r => {
    if (filterVista === "pendiente_rendir") {
      if (r.payment.status !== "confirmado" || r.payment.rendered !== 0) return false;
    } else if (filterVista === "rendidos") {
      if (r.payment.status !== "confirmado" || r.payment.rendered !== 1) return false;
    } else if (filterVista === "anulados") {
      if (r.payment.status !== "anulado") return false;
    }
    if (filterMethod) {
      // Etapa 3B-2: matchea si CUALQUIER split usa ese método — el backend ya
      // filtra así (GET /payments?method=), esto evita que el filtro local
      // vuelva a comparar contra payment.paymentMethod (puede ser "combinado").
      // Fallback legacy a paymentMethod solo si no hay splits cargados.
      const hasSplits = r.payment.splits && r.payment.splits.length > 0;
      const matches = hasSplits
        ? r.payment.splits.some(s => s.method === filterMethod)
        : r.payment.paymentMethod === filterMethod;
      if (!matches) return false;
    }
    if (search) {
      const q = search.toLowerCase();
      const insuredName = (r.insured?.name || r.payment.manualPayer || "").toLowerCase();
      const policyNum = (r.policy?.policyNumber || r.payment.manualPolicyNumber || "").toLowerCase();
      if (!insuredName.includes(q) && !policyNum.includes(q)) return false;
    }
    return true;
  });

  // Últimos 6 meses calendario de Argentina — antes usaba
  // new Date().setMonth() (hora local del navegador) + toISOString() (mes
  // UTC), que podía no coincidir con las claves "YYYY-MM" que arma
  // GET /cash/stats (agrupa por mes de Argentina, ver
  // resolveArgentinaMonthKey en lib/dates/argentina-date.ts) durante la
  // ventana nocturna de fin de mes en Argentina. shiftArgentinaMonth calcula
  // el mes por aritmética entera pura; new Date(year, month, 1) solo se usa
  // al final para el nombre del mes (constructor local, no hay string ni
  // UTC de por medio).
  const monthlyData = (() => {
    if (!stats) return [];
    return Array.from({ length: 6 }, (_, i) => {
      const key = shiftArgentinaMonth(-(5 - i));
      const [y, m] = key.split("-").map(Number);
      const label = new Date(y!, m! - 1, 1).toLocaleDateString("es-AR", { month: "short", year: "2-digit" });
      return { key, label, amount: stats.byMonth[key] || 0 };
    });
  })();
  const maxMonthly = Math.max(...monthlyData.map(m => m.amount), 1);

  return (
    <React.Fragment>
    <div className="space-y-6">
      <div className="flex justify-end">
          <button onClick={() => { setEditing(null); setModalOpen(true); }}
            className="flex items-center justify-center gap-2 px-4 py-2 bg-blue-600 hover:bg-blue-500 text-white text-sm font-medium rounded-lg transition-all">
            <Plus className="w-4 h-4" /> Imputar pago
          </button>
        </div>

        {/* Stats — 5 cards */}
        <div className="grid grid-cols-2 lg:grid-cols-6 gap-4">
          {[
            {
              icon: DollarSign,
              color: "bg-blue-600/20 text-blue-400",
              label: "Total cobrado",
              value: stats ? formatCurrency(stats.total) : "—",
            },
            {
              icon: Banknote,
              color: "bg-green-600/20 text-green-400",
              label: "Efectivo",
              value: stats ? formatCurrency(stats.byMethod.efectivo || 0) : "—",
            },
            {
              icon: ArrowRightLeft,
              color: "bg-blue-600/20 text-blue-400",
              label: "Transf. cuenta propia",
              value: stats ? formatCurrency(stats.byMethod.transferencia || 0) : "—",
            },
            {
              icon: Building2,
              color: "bg-orange-600/20 text-orange-400",
              label: "Transf. Compañía",
              value: stats ? formatCurrency(stats.byMethod.transferencia_compania || 0) : "—",
            },
            {
              icon: Link,
              color: "bg-purple-600/20 text-purple-400",
              label: "Link de Pago",
              value: stats ? formatCurrency(stats.byMethod.link_pago || 0) : "—",
            },
            {
              icon: CheckSquare,
              color: "bg-yellow-600/20 text-yellow-400",
              label: "Cheques",
              value: stats ? formatCurrency(stats.byMethod.cheque || 0) : "—",
            },
          ].map(({ icon: Icon, color, label, value }) => (
            <div key={label} className="bg-[#0d1424] border border-[#1f2937] rounded-xl p-4">
              <div className="flex items-center gap-3">
                <div className={cn("w-9 h-9 rounded-lg flex items-center justify-center shrink-0", color)}>
                  <Icon className="w-5 h-5" />
                </div>
                <div className="min-w-0">
                  <p className="text-xs text-gray-500 truncate">{label}</p>
                  <p className="text-lg font-bold text-white truncate">{value}</p>
                </div>
              </div>
            </div>
          ))}
        </div>

        {/* Bar chart */}
        <div className="bg-[#0d1424] border border-[#1f2937] rounded-xl p-5">
          <div className="flex items-center gap-2 mb-5">
            <TrendingUp className="w-4 h-4 text-blue-400" />
            <h3 className="text-sm font-semibold text-white">Cobrado últimos 6 meses</h3>
          </div>
          <div className="flex items-end gap-3 h-32">
            {monthlyData.map(m => (
              <div key={m.key} className="flex-1 flex flex-col items-center gap-1">
                <span className="text-xs text-gray-500">{m.amount > 0 ? formatCurrency(m.amount, true) : ""}</span>
                <div className="w-full bg-blue-600/80 rounded-t-sm transition-all"
                  style={{ height: `${Math.max((m.amount / maxMonthly) * 96, m.amount > 0 ? 4 : 0)}px` }} />
                <span className="text-xs text-gray-500">{m.label}</span>
              </div>
            ))}
          </div>
        </div>

        {/* Filters */}
        <div className="flex flex-wrap gap-3">
          <div className="relative flex-1 min-w-[200px]">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-500" />
            <input type="text" placeholder="Buscar asegurado o N° póliza..." value={search}
              onChange={e => setSearch(e.target.value)}
              className="w-full pl-9 pr-3 py-2 bg-[#0d1424] border border-[#1f2937] rounded-lg text-sm text-white placeholder-gray-500 outline-none focus:border-blue-500" />
          </div>
          <select value={filterMethod} onChange={e => setFilterMethod(e.target.value)}
            className="payment-method-select px-3 py-2 bg-[#0d1424] border border-[#1f2937] rounded-lg text-sm text-gray-300 outline-none">
            <option value="">Todos los métodos</option>
            {Object.entries(METHOD_LABELS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
          </select>
          <select value={filterVista} onChange={e => setFilterVista(e.target.value as any)}
            className="px-3 py-2 bg-[#0d1424] border border-[#1f2937] rounded-lg text-sm text-gray-300 outline-none">
            <option value="pendiente_rendir">Pendientes de rendir</option>
            <option value="rendidos">Rendidos</option>
            <option value="anulados">Anulados</option>
            <option value="todos">Todos</option>
          </select>
          {(filterMethod || filterVista !== "pendiente_rendir" || search) && (
            <button onClick={() => { setFilterMethod(""); setFilterVista("pendiente_rendir"); setSearch(""); }}
              className="flex items-center gap-1 px-3 py-2 text-sm text-gray-400 hover:text-white border border-[#1f2937] rounded-lg transition-colors">
              <X className="w-3 h-3" /> Limpiar
            </button>
          )}
        </div>

        {/* Table */}
        <div className="bg-[#0d1424] border border-[#1f2937] rounded-xl overflow-hidden">
          <div className="px-5 py-3 border-b border-[#1f2937]">
            <span className="text-sm text-gray-400">{filtered.length} {filtered.length === 1 ? "pago" : "pagos"}</span>
          </div>
          {loading ? (
            <div className="flex justify-center py-12">
              <div className="w-6 h-6 border-2 border-blue-600 border-t-transparent rounded-full animate-spin" />
            </div>
          ) : filtered.length === 0 ? (
            <div className="text-center py-12 text-gray-500">
              <DollarSign className="w-10 h-10 mx-auto mb-3 opacity-30" />
              <p>Sin pagos registrados</p>
              <button onClick={() => { setEditing(null); setModalOpen(true); }}
                className="mt-3 text-blue-400 text-sm hover:underline">Imputar primer pago</button>
            </div>
          ) : (
            <div>
            {/* Mobile cards */}
            <div className="lg:hidden divide-y divide-[#1f2937]">
              {filtered.map(r => {
                const isManual = r.payment.policyId == null;
                const isCashPeriod = r.payment.isCashPeriodPayment === true;
                const funded = r.payment.accountFunding;
                const displayPolicyNum = r.policy?.policyNumber || r.payment.manualPolicyNumber || "—";
                const displayInsured = r.insured?.name || r.payment.manualPayer || "—";
                const rowKey = paymentRowKey(r);
                return (
                  <div key={rowKey} className="p-4 space-y-3">
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <div className="flex items-center gap-2 flex-wrap">
                          <p className="text-white font-medium">{displayPolicyNum}</p>
                          {isManual && !isCashPeriod && (
                            <span className="px-1.5 py-0.5 rounded text-[10px] border border-orange-500/30 bg-orange-500/10 text-orange-400">manual</span>
                          )}
                          {isCashPeriod && (
                            <span className="px-1.5 py-0.5 rounded text-[10px] border border-emerald-500/30 bg-emerald-500/10 text-emerald-400">
                              {r.payment.concept || "Pago de contado"}
                            </span>
                          )}
                          {funded && <IndividualFundedBadge />}
                        </div>
                        <p className="text-xs text-gray-400 truncate">{displayInsured}</p>
                      </div>
                      <p className="text-white font-semibold flex-shrink-0">
                        {formatCurrency(funded ? funded.totalCancelledCents / 100 : r.payment.amount)}
                      </p>
                    </div>
                    {funded && <IndividualFundedRowDetails funding={funded} />}
                    <div className="flex items-center gap-2 flex-wrap text-xs">
                      <PaymentMethodBadge splits={r.payment.splits} paymentMethod={r.payment.paymentMethod} compact />
                      {r.payment.splits.length > 1 && (
                        <SplitsExpandToggle
                          expanded={expandedIds.has(rowKey)}
                          onToggle={() => toggleExpanded(rowKey)}
                        />
                      )}
                      <span className={cn("px-2 py-0.5 rounded border", STATUS_COLORS[r.payment.status] || "text-gray-400 border-gray-500/30")}>
                        {r.payment.status.charAt(0).toUpperCase() + r.payment.status.slice(1)}
                      </span>
                    </div>
                    {r.payment.splits.length > 1 && expandedIds.has(rowKey) && (
                      <SplitsDetailPanel splits={r.payment.splits} />
                    )}
                    <div className="flex items-center gap-4 text-xs text-gray-400">
                      <span>Cobrado: {new Date(r.payment.paymentDate + "T12:00:00").toLocaleDateString("es-AR")}</span>
                      {isCashPeriod ? (
                        <span>Período: {r.payment.cashPeriodPayment?.rebillingId == null ? "Emisión/renovación" : `Refacturación #${r.payment.cashPeriodPayment.rebillingId}`}</span>
                      ) : r.payment.periodMonth && (
                        <span>Período: {new Date(r.payment.periodMonth + "-02").toLocaleDateString("es-AR", { month: "short", year: "numeric" })}</span>
                      )}
                    </div>
                    {isCashPeriod && r.payment.cashPeriodPayment && (
                      <p className="text-xs text-gray-500">
                        Nominal {formatCurrency(r.payment.cashPeriodPayment.nominalAmountCents / 100)} · Descuento {formatCurrency(r.payment.cashPeriodPayment.discountAmountCents / 100)}
                      </p>
                    )}
                    <div className="flex items-center gap-1 text-xs">
                      <span className="text-gray-400">Vence:</span>
                      <DueDateBadge dueDate={r.payment.dueDate} showNull />
                    </div>
                    {r.payment.notes && <p className="text-xs text-gray-400">{r.payment.notes}</p>}
                    <div className="flex items-center gap-2 pt-1">
                      {funded ? (
                        <IndividualFundedRowActions compact status={r.payment.status} rendered={r.payment.rendered === 1}
                          onCancel={() => handleAnularIndividualFunded(funded.batchId)}
                          onEditNotes={() => handleEditIndividualFundedNotes(funded.batchId, r.payment.notes)} />
                      ) : isCashPeriod ? (
                        r.payment.status !== "anulado" && (
                          <button onClick={() => handleAnularBatch(r.payment.batchId!)}
                            className="flex items-center gap-1 px-2 py-1 rounded text-xs border border-red-500/30 text-red-400 hover:bg-red-500/10 transition-colors">
                            <Ban className="w-3 h-3" /> Anular lote
                          </button>
                        )
                      ) : (
                        <>
                          <button onClick={() => { setEditing(r); setModalOpen(true); }}
                            className="flex items-center gap-1 px-2 py-1 rounded text-xs border border-[#2d3748] text-gray-300 hover:text-blue-400 transition-colors">
                            <Edit2 className="w-3 h-3" /> Editar
                          </button>
                          {r.payment.hasChecks ? (
                            <button onClick={() => handleAnular(r.payment.id!)}
                              className="flex items-center gap-1 px-2 py-1 rounded text-xs border border-red-500/30 text-red-400 hover:bg-red-500/10 transition-colors">
                              <Ban className="w-3 h-3" /> Anular pago
                            </button>
                          ) : (
                            <button onClick={() => handleDelete(r.payment.id!)}
                              className="flex items-center gap-1 px-2 py-1 rounded text-xs border border-[#2d3748] text-gray-300 hover:text-red-400 transition-colors">
                              <Trash2 className="w-3 h-3" /> Eliminar
                            </button>
                          )}
                        </>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
            {/* Desktop table */}
            <div className="hidden lg:block overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="text-xs text-gray-500 border-b border-[#1f2937]">
                    <th className="text-left px-5 py-3 font-medium">Póliza / Asegurado</th>
                    <th className="text-left px-3 py-3 font-medium">Período</th>
                    <th className="text-left px-3 py-3 font-medium">Método</th>
                    <th className="text-right px-3 py-3 font-medium">Importe</th>
                    <th className="text-left px-3 py-3 font-medium">Cobrado</th>
                    <th className="text-left px-3 py-3 font-medium">Vencimiento</th>
                    <th className="text-left px-2 py-3 font-medium">Estado</th>
                    <th className="text-left px-2 py-3 font-medium">Notas</th>
                    <th className="px-5 py-3" />
                  </tr>
                </thead>
                <tbody>
                  {filtered.map(r => {
                    const isManual = r.payment.policyId == null;
                    const isCashPeriod = r.payment.isCashPeriodPayment === true;
                    const funded = r.payment.accountFunding;
                    const displayPolicyNum = r.policy?.policyNumber || r.payment.manualPolicyNumber || "—";
                    const displayInsured = r.insured?.name || r.payment.manualPayer || "—";
                    const rowKey = paymentRowKey(r);
                    const isExpanded = r.payment.splits.length > 1 && expandedIds.has(rowKey);
                    return (
                      <React.Fragment key={rowKey}>
                      <tr className="border-b border-[#1f2937] hover:bg-[#1a2540]/30 transition-colors">
                        <td className="px-5 py-3">
                          <div className="flex items-center gap-2">
                            <div>
                              <p className="text-white font-medium">{displayPolicyNum}</p>
                              <p className="text-xs text-gray-400">{displayInsured}</p>
                              {funded && <IndividualFundedRowDetails funding={funded} />}
                            </div>
                            {funded && <IndividualFundedBadge />}
                            {isManual && !isCashPeriod && (
                              <span className="px-1.5 py-0.5 rounded text-[10px] border border-orange-500/30 bg-orange-500/10 text-orange-400">
                                manual
                              </span>
                            )}
                            {isCashPeriod && (
                              <span className="px-1.5 py-0.5 rounded text-[10px] border border-emerald-500/30 bg-emerald-500/10 text-emerald-400 whitespace-nowrap">
                                {r.payment.concept || "Pago de contado"}
                              </span>
                            )}
                          </div>
                        </td>
                        <td className="px-3 py-3 text-gray-300 text-xs">
                          {isCashPeriod
                            ? (r.payment.cashPeriodPayment?.rebillingId == null ? "Emisión/renovación" : `Refacturación #${r.payment.cashPeriodPayment.rebillingId}`)
                            : r.payment.periodMonth
                              ? new Date(r.payment.periodMonth + "-02").toLocaleDateString("es-AR", { month: "short", year: "numeric" })
                              : "—"}
                        </td>
                        <td className="px-3 py-3">
                          <div className="flex items-center gap-1.5">
                            <PaymentMethodBadge splits={r.payment.splits} paymentMethod={r.payment.paymentMethod} />
                            {r.payment.splits.length > 1 && (
                              <SplitsExpandToggle
                                expanded={expandedIds.has(rowKey)}
                                onToggle={() => toggleExpanded(rowKey)}
                              />
                            )}
                          </div>
                        </td>
                        <td className="px-3 py-3 text-right text-white font-semibold">{formatCurrency(funded ? funded.totalCancelledCents / 100 : r.payment.amount)}</td>
                        <td className="px-3 py-3 text-gray-300 text-xs">
                          {new Date(r.payment.paymentDate + "T12:00:00").toLocaleDateString("es-AR")}
                        </td>
                        <td className="px-3 py-3">
                          <DueDateBadge dueDate={r.payment.dueDate} showNull />
                        </td>
                        <td className="px-2 py-3">
                          <span className={cn("px-2 py-0.5 rounded text-xs border", STATUS_COLORS[r.payment.status] || "text-gray-400 border-gray-500/30")}>
                            {r.payment.status.charAt(0).toUpperCase() + r.payment.status.slice(1)}
                          </span>
                        </td>
                        <td className="px-2 py-3 text-gray-400 text-xs max-w-[90px] truncate">{r.payment.notes || "—"}</td>
                        <td className="px-5 py-3">
                          <div className="flex items-center gap-2 justify-end">
                            {funded ? (
                              <IndividualFundedRowActions status={r.payment.status} rendered={r.payment.rendered === 1}
                                onCancel={() => handleAnularIndividualFunded(funded.batchId)}
                                onEditNotes={() => handleEditIndividualFundedNotes(funded.batchId, r.payment.notes)} />
                            ) : isCashPeriod ? (
                              r.payment.status !== "anulado" && (
                                <button onClick={() => handleAnularBatch(r.payment.batchId!)}
                                  className="text-red-400 hover:text-red-300 transition-colors" title="Anular lote de contado">
                                  <Ban className="w-4 h-4" />
                                </button>
                              )
                            ) : (
                              <>
                                <button onClick={() => { setEditing(r); setModalOpen(true); }}
                                  className="text-gray-400 hover:text-blue-400 transition-colors" title="Editar">
                                  <Edit2 className="w-4 h-4" />
                                </button>
                                {r.payment.hasChecks ? (
                                  <button onClick={() => handleAnular(r.payment.id!)}
                                    className="text-red-400 hover:text-red-300 transition-colors" title="Anular pago (tiene cheques asociados)">
                                    <Ban className="w-4 h-4" />
                                  </button>
                                ) : (
                                  <button onClick={() => handleDelete(r.payment.id!)}
                                    className="text-gray-400 hover:text-red-400 transition-colors" title="Eliminar">
                                    <Trash2 className="w-4 h-4" />
                                  </button>
                                )}
                              </>
                            )}
                          </div>
                        </td>
                      </tr>
                      {isExpanded && (
                        <tr className="border-b border-[#1f2937] bg-[#0a0f1e]/40">
                          <td colSpan={9} className="px-5 py-3">
                            <SplitsDetailPanel splits={r.payment.splits} />
                          </td>
                        </tr>
                      )}
                      </React.Fragment>
                    );
                  })}
                </tbody>
              </table>
            </div>
            </div>
          )}
        </div>
      </div>

    <PaymentModal open={modalOpen} onClose={() => { setModalOpen(false); setEditing(null); }}
      onSaved={load} editing={editing} />
    </React.Fragment>
  );
}

// ─── Helpers de fecha de vencimiento ──────────────────────────────────────────
function localTodayYMD(): string {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function fmtDueDate(iso: string): string {
  const [y, m, d] = iso.split("-");
  return `${d}/${m}/${y}`;
}

function DueDateBadge({ dueDate, showNull = false }: { dueDate: string | null; showNull?: boolean }) {
  if (!dueDate) {
    if (showNull) return <span className="text-[10px] text-white/25">Sin vencimiento</span>;
    return null;
  }
  const today = localTodayYMD();
  if (dueDate < today) {
    return (
      <span className="inline-flex items-center text-[10px] px-1.5 py-0.5 rounded border bg-red-900/30 border-red-500/40 text-red-400 shrink-0">
        Vencida
      </span>
    );
  }
  if (dueDate === today) {
    return (
      <span className="inline-flex items-center text-[10px] px-1.5 py-0.5 rounded border bg-yellow-900/30 border-yellow-500/40 text-yellow-400 shrink-0">
        Vence hoy
      </span>
    );
  }
  return (
    <span className="text-[10px] text-white/30 shrink-0">Vence: {fmtDueDate(dueDate)}</span>
  );
}

// Detalle de un cobro de contado agrupado (source="payment_batch") en Nueva
// Rendición: una sola fila por operación, con el período, cuántas cuotas
// cancela, nominal/descuento/total y los medios REALES con que se cobró.
function CashPeriodPendingDetail({ item }: { item: any }) {
  const cpp = item.cashPeriodPayment ?? {};
  const fmtCents = (cents: number | null | undefined) =>
    ((cents ?? 0) / 100).toLocaleString("es-AR", { style: "currency", currency: "ARS", minimumFractionDigits: 0, maximumFractionDigits: 2 });
  const period = cpp.periodStart && cpp.periodEnd
    ? `${fmtDueDate(cpp.periodStart)} al ${fmtDueDate(cpp.periodEnd)}`
    : "período sin fechas";
  const d = describeCashPeriodPendingItem(item);
  return (
    <div data-testid="cash-period-pending-detail" className="mt-1 space-y-0.5">
      <div className="flex items-center gap-2 flex-wrap">
        <span className="text-[10px] px-1.5 py-0.5 rounded border bg-emerald-900/30 border-emerald-500/40 text-emerald-300 shrink-0">
          {item.concept ?? "Pago de contado"}
        </span>
        <span className="text-xs text-white/40">
          Período {period} · {formatCuotasCount(d.installmentCount)}
        </span>
      </div>
      <p className="text-xs text-white/40">
        Nominal {fmtCents(d.nominalCents)} · Descuento {fmtCents(d.discountCents)} · Total a rendir {fmtCents(d.appliedCents)}
      </p>
      {Array.isArray(item.splits) && item.splits.length > 0 && (
        <p className="text-xs text-white/40">
          Medios: {item.splits.map((s: any) => `${METHOD_LABELS[s.method] || s.method} ${fmtCents(s.amountCents)}`).join(" + ")}
        </p>
      )}
      {/* Solo informativo: el ítem se rinde por lo aplicado (item.amount). */}
      {d.roundingCents !== 0 && (
        <p data-testid="cash-period-rounding" className="text-xs text-amber-300/80">
          Recibido {fmtCents(d.receivedCents)} · Redondeo {d.roundingCents > 0 ? "+" : "−"}{fmtCents(Math.abs(d.roundingCents))}
        </p>
      )}
      {itemAuthorizedExcessCents(item) > 0 && (
        <p data-testid="cash-period-authorized-excess" className="text-xs text-amber-300/80">
          Redondeo autorizado +{fmtCents(itemAuthorizedExcessCents(item))}: se entrega a la compañía · Total a entregar {fmtCents(d.appliedCents + itemAuthorizedExcessCents(item))}
        </p>
      )}
    </div>
  );
}

// ─── Constantes de canales ─────────────────────────────────────────────────────
const CANAL_LABELS: Record<string, string> = {
  directo: "Directo a Compañía",
  pronto_pago: "Pronto Pago",
  informativo: "Informativo",
};
const CANAL_COLORS: Record<string, string> = {
  directo: "bg-blue-500/20 text-blue-400 border-blue-500/30",
  pronto_pago: "bg-purple-500/20 text-purple-400 border-purple-500/30",
  informativo: "bg-gray-500/20 text-gray-400 border-gray-500/30",
};

// ─── Modal Nueva Rendición ─────────────────────────────────────────────────────
// Exportado solo para tests (nueva-rendicion-modal-cash-period.test.tsx).
export function NuevaRendicionModal({ onClose, onSaved }: { onClose: () => void; onSaved: () => void }) {
  const [step, setStep] = useState<"select" | "pago">("select");
  const [pending, setPending] = useState<any[]>([]);
  const [loadingPending, setLoadingPending] = useState(true);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [search, setSearch] = useState("");
  const [canal, setCanal] = useState("directo");
  const [date, setDate] = useState(toArgentinaCalendarDay());
  const [notes, setNotes] = useState("");
  // El medio Cheque no se tipea: es la suma de los cheques de cartera elegidos.
  const [breakdown, setBreakdown] = useState({ efectivo: "", transferencia: "" });
  const [debtorItems, setDebtorItems] = useState<Set<string>>(new Set());
  const [saving, setSaving] = useState(false);

  // Cheques de cartera para entregar en esta rendición (Etapa 2, bloque 2).
  const [availableChecks, setAvailableChecks] = useState<AvailableCheck[] | null>(null);
  const [availableChecksError, setAvailableChecksError] = useState(false);
  const [selectedCheckIds, setSelectedCheckIds] = useState<number[]>([]);
  const [companiesList, setCompaniesList] = useState<Array<{ id: number; name: string }>>([]);
  const [deliveryCompanyId, setDeliveryCompanyId] = useState<number | null>(null);
  const [deliveryCompanyTouched, setDeliveryCompanyTouched] = useState(false);

  // Medio de rendición: independiente del medio de cobro original (ver
  // rendicion-pending.ts). Se aplica a TODOS los ítems seleccionados al
  // armar el payload — nunca se manda silenciosamente el paymentMethod
  // original. rendicionMethodTouched evita pisar una elección manual del
  // usuario si vuelve al paso 1 y cambia la selección.
  const [rendicionMethod, setRendicionMethod] = useState<string>("efectivo");
  const [rendicionMethodTouched, setRendicionMethodTouched] = useState(false);

  // ── Estado para ítems manuales ───────────────────────────────────────────────
  const [manualForm, setManualForm] = useState({ insured: "", policy: "", company: "", period: "", amount: "", notes: "" });
  const [manualItems, setManualItems] = useState<any[]>([]);
  const [showManualForm, setShowManualForm] = useState(false);

  // ── Estado para cuotas reales adeudadas (source="installment") ──────────────
  // A diferencia de manualItems (texto libre, sin FK real), estas vienen de
  // /api/remittances/uncollected — cuotas reales todavía no cobradas ni
  // rendidas. Siempre nacen debtorStatus="adeudado": no tiene sentido elegir
  // acá una cuota real para "rendir como pagada" (eso ya lo cubre el flujo
  // normal de selectedCobradas, que solo lista pagos/cobros ya confirmados).
  const [showInstallmentSearch, setShowInstallmentSearch] = useState(false);
  const [installmentSearch, setInstallmentSearch] = useState("");
  const [installmentResults, setInstallmentResults] = useState<any[]>([]);
  const [installmentItems, setInstallmentItems] = useState<any[]>([]);

  useEffect(() => {
    api.get("/api/remittances/pending").then(d => { setPending(d); setLoadingPending(false); });
  }, []);

  // Al pasar al paso de medios: cheques disponibles en cartera (se recargan
  // cada vez, así no se ofrece uno que otra persona acaba de usar) y compañías.
  useEffect(() => {
    if (step !== "pago") return;
    setAvailableChecksError(false);
    api.get("/api/remittances/available-checks")
      .then((d: AvailableCheck[]) => {
        setAvailableChecks(d);
        setSelectedCheckIds(prev => prev.filter(id => d.some(c => c.id === id)));
      })
      .catch(() => { setAvailableChecks([]); setAvailableChecksError(true); });
    api.get("/api/companies").then((d: any[]) => setCompaniesList(d.map(c => ({ id: c.id, name: c.name })))).catch(() => setCompaniesList([]));
  }, [step]);

  useEffect(() => {
    if (!showInstallmentSearch) return;
    const t = setTimeout(() => {
      const qs = installmentSearch.trim() ? `?insured=${encodeURIComponent(installmentSearch.trim())}` : "";
      api.get(`/api/remittances/uncollected${qs}`).then(setInstallmentResults).catch(() => setInstallmentResults([]));
    }, 300);
    return () => clearTimeout(t);
  }, [installmentSearch, showInstallmentSearch]);

  function addInstallmentItem(inst: any) {
    if (installmentItems.some(i => i.sourceId === inst.id)) return;
    setInstallmentItems(prev => [...prev, {
      source: "installment",
      sourceId: inst.id,
      amount: inst.amount,
      clientName: inst.insuredName,
      policyNumber: inst.policyNumber,
      companyName: inst.companyName,
      paymentMethod: null,
    }]);
  }
  function removeInstallmentItem(sourceId: number) {
    setInstallmentItems(prev => prev.filter(i => i.sourceId !== sourceId));
  }

  const key = (item: any) => item._uid != null ? `manual_debt:${item._uid}` : `${item.source}:${item.sourceId}`;

  const toggle = (item: any) => {
    // Un ítem bloqueado (contado con datos inconsistentes) nunca se elige.
    if (!isPendingItemSelectable(item)) return;
    const k = key(item);
    setSelected(prev => {
      const n = new Set(prev);
      if (n.has(k)) n.delete(k);
      else n.add(k);
      return n;
    });
  };

  const toggleDebtor = (item: any) => {
    const k = key(item);
    setDebtorItems(prev => {
      const n = new Set(prev);
      if (n.has(k)) n.delete(k);
      else n.add(k);
      return n;
    });
  };

  function addManualItem() {
    if (!manualForm.insured.trim() || !manualForm.amount) {
      toast.error("Completá al menos asegurado e importe");
      return;
    }
    setManualItems(prev => [...prev, {
      source: "manual_debt",
      sourceId: null,
      _uid: Date.now(),
      amount: Number(manualForm.amount),
      clientName: manualForm.insured.trim(),
      policyNumber: manualForm.policy.trim() || "—",
      companyName: manualForm.company.trim() || "—",
      paymentMethod: null,
      period: manualForm.period.trim(),
      notes: manualForm.notes.trim(),
    }]);
    setManualForm({ insured: "", policy: "", company: "", period: "", amount: "", notes: "" });
  }

  function removeManualItem(uid: number) {
    setManualItems(prev => prev.filter(i => i._uid !== uid));
  }

  const pendingVisible = pending.filter((i: any) => i.entryType !== "pronto_pago_surcharge");
  const selectedCobradas = pendingVisible.filter((i: any) => isPendingItemSelectable(i) && selected.has(key(i)));
  const selectedItems = [...selectedCobradas, ...manualItems, ...installmentItems];
  const totalSeleccionado = selectedItems.reduce((s, i) => s + i.amount, 0);
  const selectedChecks = (availableChecks ?? []).filter(c => selectedCheckIds.includes(c.id));
  const chequeTotalCents = sumCheckCents(selectedChecks);
  const totalBreakdown = (Number(breakdown.efectivo) || 0) + (Number(breakdown.transferencia) || 0) + chequeTotalCents / 100;
  // Recargos ya registrados suman su importe guardado; deudas manuales
  // Rivadavia, el SURCHARGE_AMOUNT vigente — mismo criterio que POST /remittances.
  const surchargeSummary = computeRendicionSurcharge({ canal, selectedCobradas, manualItems });
  const rivadaviaNoSurchargeItems = surchargeSummary.rivadaviaWithoutSurcharge;
  const totalSurchargeCount = surchargeSummary.count;
  const autoSurchargeTotal = surchargeSummary.total;
  const expectedTotal = totalSeleccionado + autoSurchargeTotal;
  const deliveryCompanyName = companiesList.find(c => c.id === deliveryCompanyId)?.name ?? null;
  // Con cheques la suma de los medios debe coincidir al centavo; sin cheques
  // se mantiene la tolerancia histórica de $1. Si hay pagos de contado con
  // redondeo positivo autorizado, los medios deben ser exactamente el
  // contractual + el excedente (que se entrega a la compañía), con o sin
  // cheques — las mismas reglas que POST /remittances (ver rendicion-rounding.ts).
  const rendicionAmounts = computeRendicionAmounts({
    items: selectedItems,
    contractualTotalCents: Math.round(expectedTotal * 100),
    breakdownTotalCents: Math.round(totalBreakdown * 100),
    hasChecks: selectedChecks.length > 0,
    baseDestinationCents: destinationAmountCents(selectedItems, deliveryCompanyName, canal === "pronto_pago" ? autoSurchargeTotal : 0),
    deliveryCompanyName,
  });
  const breakdownMismatch = rendicionAmounts.breakdownMismatch;
  // Bloquea confirmar: con cheques (al centavo, como siempre) o con excedente
  // autorizado (al centavo contra contractual + excedente, con o sin cheques).
  const breakdownBlocksSave = breakdownMismatch && (selectedChecks.length > 0 || rendicionAmounts.authorizedExcessCents > 0);
  const deliveryDestinationCents = rendicionAmounts.destinationCents;
  const chequesError = chequeSelectionError({
    selectedTotalCents: chequeTotalCents, companyId: deliveryCompanyId, companyName: deliveryCompanyName, destinationCents: deliveryDestinationCents,
  });

  // Compañía de destino propuesta: la única de las partidas, salvo que el
  // usuario ya haya elegido otra.
  useEffect(() => {
    if (!deliveryCompanyTouched) setDeliveryCompanyId(defaultDeliveryCompanyId(selectedItems, companiesList));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [companiesList, selected, manualItems, installmentItems, deliveryCompanyTouched]);

  // Cuántos de los ítems seleccionados son hijos de lote (el medio de
  // rendición elegido SÍ reemplaza su instrumento contable real, Migración
  // 0029) vs. standalone/manuales (por ahora solo informativo — ver
  // rendicion-pending.ts). Maneja la nota de aviso más abajo.
  // Contado de un lote mixto (Migración 0037): se rinde con el medio elegido,
  // igual que un hijo de lote — se cuenta con ellos.
  const mixedCashPeriodSelectedCount = selectedCobradas.filter(isMixedCashPeriodPendingItem).length;
  const batchChildSelectedCount = selectedCobradas.filter(isBatchChildPendingPayment).length + mixedCashPeriodSelectedCount;
  // Pagos de contado (no mixtos): se rinden con sus medios reales de cobro,
  // nunca con el medio elegido acá (ver attachRendicionMethod).
  const cashPeriodSelectedCount = selectedCobradas.filter(isCashPeriodPendingItem).length - mixedCashPeriodSelectedCount;
  const limitedSelectedCount = selectedItems.length - batchChildSelectedCount - cashPeriodSelectedCount;

  // Al entrar al paso 2 (o cambiar la selección sin haber tocado el
  // selector a mano todavía), proponer como default el medio de cobro real
  // si todos los ítems seleccionados comparten uno solo — si no, un default
  // neutro. Nunca pisa una elección manual previa del usuario.
  useEffect(() => {
    if (step === "pago" && !rendicionMethodTouched) {
      setRendicionMethod(computeDefaultRendicionMethod(selectedCobradas));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [step]);

  const filteredPending = pendingVisible.filter((i: any) => {
    if (!search) return true;
    const q = search.toLowerCase();
    return i.clientName?.toLowerCase().includes(q) || i.policyNumber?.toLowerCase().includes(q) ||
      i.companyName?.toLowerCase().includes(q);
  });

  // Agrupar por paymentGroup (own/direct_company) para mostrar separador —
  // Etapa 3B-2: nunca comparar paymentMethod contra una lista de strings
  // ("combinado" no matchea nada). getPendingItemPaymentGroup ya prioriza
  // paymentGroup si el backend lo mandó, y solo cae a paymentMethod si no
  // hay ni paymentGroup ni splits (ver rendicion-pending.ts).
  // Contados bloqueados por el backend (datos inconsistentes): visibles, con
  // su aviso, en una sección propia — nunca en propios/directos.
  const blockedPendingItems = filteredPending.filter((i: any) => !isPendingItemSelectable(i));
  const selectablePending = filteredPending.filter((i: any) => isPendingItemSelectable(i));
  const propios = selectablePending.filter((i: any) => getPendingItemPaymentGroup(i) === "own");
  const directos = selectablePending.filter((i: any) => getPendingItemPaymentGroup(i) === "direct_company");
  // Defensivo: las reglas de Etapa 3B-1 ya rechazan mixed en POST/PUT
  // /payments, así que esto no debería ocurrir nunca en datos reales — pero
  // si un dato inconsistente llegara igual, no se clasifica silenciosamente
  // como propio ni como directo, se aísla y se advierte.
  const mixedPendingItems = selectablePending.filter((i: any) => getPendingItemPaymentGroup(i) === "mixed");

  async function save() {
    if (selectedItems.length === 0) { toast.error("Seleccioná al menos una cuota"); return; }
    if (chequesError) { toast.error(chequesError); return; }
    if (breakdownBlocksSave) {
      toast.error(rendicionAmounts.authorizedExcessCents > 0
        ? "La suma de los medios debe ser exactamente el total a entregar (contractual + redondeo autorizado)."
        : "La suma de los medios debe coincidir exactamente con el total a rendir.");
      return;
    }
    setSaving(true);
    try {
      const bd: Record<string, number> = {};
      if (Number(breakdown.efectivo) > 0) bd.efectivo = Number(breakdown.efectivo);
      if (Number(breakdown.transferencia) > 0) bd.transferencia = Number(breakdown.transferencia);
      if (chequeTotalCents > 0) bd.cheque = chequeTotalCents / 100;

      // El medio de rendición elegido por el usuario se aplica a TODOS los
      // ítems de este payload — attachRendicionMethod nunca deja pasar el
      // paymentMethod de cobro original (ver rendicion-pending.ts). Para
      // hijos de lote esto reemplaza de verdad el instrumento contable
      // (Migración 0029); para standalone/manuales queda guardado como
      // informativo (remittance_items.paymentMethod) — el asiento contable
      // real sigue atado al medio de cobro real hasta que exista una
      // migración análoga a 0029 para ese caso.
      const itemsPayload = attachRendicionMethod(
        selectedItems.map(i => ({
          // Un contado (source='payment_batch') viaja exactamente como lo
          // devolvió GET /remittances/pending: sourceId = payment_batches.id
          // y amount = total del contado, lo único que POST /remittances acepta.
          source: i.source,
          sourceId: i.sourceId,
          amount: i.amount,
          // Un payment confirmado (source='payment') o un contado
          // (source='payment_batch') NUNCA puede mandarse como adeudado, sin
          // importar el estado de debtorItems — la UI ya no ofrece el toggle
          // para esos sources, pero esto es defensivo (no depender solo de
          // que el checkbox esté oculto). Un source="installment" (cuota real
          // elegida en el buscador de abajo) siempre es adeudado — no existe
          // otro motivo para agregar una cuota real por esa vía en vez de por
          // selectedCobradas.
          debtorStatus: resolveRendicionItemDebtorStatus(i, debtorItems.has(key(i))),
          clientName: i.clientName,
          policyNumber: i.policyNumber,
          companyName: i.companyName,
          // Contado de un lote mixto: sin medio "real" propio — viaja el
          // medio de rendición elegido (attachRendicionMethod), Migración 0037.
          cashPeriodRealMethod: isCashPeriodPendingItem(i) && !isMixedCashPeriodPendingItem(i) ? i.paymentMethod : null,
        })),
        rendicionMethod,
      );

      await api.post("/api/remittances", {
        date,
        canal,
        notes: notes || null,
        paymentBreakdown: bd,
        prontoPagoSurcharge: canal === "pronto_pago" ? SURCHARGE_AMOUNT : 0,
        items: itemsPayload,
        // La entrega de los cheques se registra en la misma transacción que la rendición.
        ...(selectedChecks.length > 0 ? { deliveredCheckIds: selectedChecks.map(c => c.id), deliveryCompanyId } : {}),
      });
      toast.success("Rendición registrada");
      onSaved();
      onClose();
    } catch (err: any) { toast.error(err?.message || "Error al guardar rendición"); }
    setSaving(false);
  }

  const fmt = (n: number) => n.toLocaleString("es-AR", { style: "currency", currency: "ARS", minimumFractionDigits: 0 });

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70">
      <div className="bg-[#0d1424] border border-[#1f2937] rounded-xl shadow-2xl w-full max-w-2xl mx-4 max-h-[90vh] flex flex-col">
        {/* Header */}
        <div className="flex items-center justify-between px-6 py-4 border-b border-[#1f2937] shrink-0">
          <div className="flex items-center gap-3">
            <ReceiptText size={18} className="text-blue-400" />
            <h3 className="text-white font-semibold">Nueva Rendición</h3>
            {step === "pago" && (
              <span className="text-xs text-white/40">{formatCuotasCount(countRendicionCuotas(selectedItems))} — {fmt(totalSeleccionado)}</span>
            )}
          </div>
          <button onClick={onClose} className="text-white/40 hover:text-white"><X size={18} /></button>
        </div>

        <div className="overflow-y-auto flex-1 p-6">
          {step === "select" ? (
            <div className="space-y-4">
              {/* ── Sección 1: Cobradas pendientes de rendir ─────────────────── */}
              <div>
                <p className="text-xs text-white/30 uppercase tracking-wider mb-3 font-medium">Cobradas — pendientes de rendir</p>
                <p className="text-xs text-white/40 mb-3">Seleccioná los cobros ya registrados. Marcá como "adeudado" los que el asegurado aún no pagó.</p>

                <div className="relative mb-3">
                  <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-white/30" />
                  <input className="w-full pl-8 pr-3 py-2 bg-white/5 border border-white/10 rounded-lg text-sm text-white placeholder-white/30 focus:outline-none focus:border-blue-500"
                    placeholder="Buscar por cliente, póliza o compañía..."
                    value={search} onChange={e => setSearch(e.target.value)} />
                </div>

                {loadingPending ? (
                  <div className="text-center py-6 text-white/30 text-sm">Cargando cobros pendientes...</div>
                ) : pendingVisible.length === 0 ? (
                  <div className="text-center py-6 text-white/30 text-sm">No hay cobros pendientes de rendir.</div>
                ) : (
                  <div className="space-y-3">
                    {propios.length > 0 && (
                      <div>
                        <p className="text-xs text-white/20 uppercase tracking-wider mb-1.5">Cuentas propias</p>
                        <div className="space-y-1">
                          {propios.map(item => {
                            const k = key(item);
                            const sel = selected.has(k);
                            const isDebtor = debtorItems.has(k);
                            return (
                              <div key={k} className={cn("flex items-center gap-3 px-3 py-2.5 rounded-lg border transition-all cursor-pointer",
                                sel ? "bg-blue-900/20 border-blue-500/30" : "bg-white/3 border-white/8 hover:bg-white/5")}
                                onClick={() => toggle(item)}>
                                <div className={cn("w-4 h-4 rounded border flex items-center justify-center shrink-0",
                                  sel ? "bg-blue-600 border-blue-600" : "border-white/20")}>
                                  {sel && <Check size={10} className="text-white" />}
                                </div>
                                <div className="flex-1 min-w-0">
                                  <p className="text-sm text-white truncate">{item.clientName}</p>
                                  <div className="flex items-center gap-2 flex-wrap mt-0.5">
                                    <span className="text-xs text-white/40">{item.companyName} · {item.policyNumber} · {item.paymentDate}</span>
                                    <DueDateBadge dueDate={item.dueDate ?? null} />
                                  </div>
                                  {isCashPeriodPendingItem(item) && <CashPeriodPendingDetail item={item} />}
                                </div>
                                <div className="text-right shrink-0">
                                  <p className="text-sm font-semibold text-white">{fmt(item.amount)}</p>
                                  <PaymentMethodBadge splits={item.splits ?? []} paymentMethod={item.paymentMethod} compact />
                                  {item.hasSurcharge && canal === "pronto_pago" && (
                                    <span className="block text-xs text-purple-400 mt-0.5">+{fmt(item.surchargeAmount ?? SURCHARGE_AMOUNT)} PP</span>
                                  )}
                                </div>
                                {/* Un cobro confirmado (source='payment') o un pago de contado
                                    (source='payment_batch') nunca puede rendirse como adeudado —
                                    representa dinero ya recibido. El toggle solo tiene sentido para
                                    cash_entry (cobro manual de Caja, mismo criterio que ya tenía
                                    antes de esta regla). */}
                                {sel && canMarkPendingItemAsDebtor(item) && (
                                  <button type="button" onClick={e => { e.stopPropagation(); toggleDebtor(item); }}
                                    className={cn("text-xs px-2 py-1 rounded border shrink-0 transition-all",
                                      isDebtor ? "bg-red-900/30 border-red-500/40 text-red-400" : "border-white/15 text-white/40 hover:border-yellow-500/40 hover:text-yellow-400")}>
                                    {isDebtor ? "Adeudado" : "Pagado"}
                                  </button>
                                )}
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    )}
                    {directos.length > 0 && (
                      <div>
                        <p className="text-xs text-orange-400/60 uppercase tracking-wider mb-1.5">Directo a Compañía</p>
                        <div className="space-y-1">
                          {directos.map(item => {
                            const k = key(item);
                            const sel = selected.has(k);
                            return (
                              <div key={k} className={cn("flex items-center gap-3 px-3 py-2.5 rounded-lg border transition-all cursor-pointer",
                                sel ? "bg-orange-900/20 border-orange-500/30" : "bg-white/3 border-white/8 hover:bg-white/5")}
                                onClick={() => toggle(item)}>
                                <div className={cn("w-4 h-4 rounded border flex items-center justify-center shrink-0",
                                  sel ? "bg-orange-600 border-orange-600" : "border-white/20")}>
                                  {sel && <Check size={10} className="text-white" />}
                                </div>
                                <div className="flex-1 min-w-0">
                                  <p className="text-sm text-white truncate">{item.clientName}</p>
                                  <div className="flex items-center gap-2 flex-wrap mt-0.5">
                                    <span className="text-xs text-white/40">{item.companyName} · {item.policyNumber} · {item.paymentDate}</span>
                                    <DueDateBadge dueDate={item.dueDate ?? null} />
                                  </div>
                                  {isCashPeriodPendingItem(item) && <CashPeriodPendingDetail item={item} />}
                                </div>
                                <div className="text-right shrink-0">
                                  <p className="text-sm font-semibold text-white">{fmt(item.amount)}</p>
                                  <PaymentMethodBadge splits={item.splits ?? []} paymentMethod={item.paymentMethod} compact />
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    )}
                    {blockedPendingItems.length > 0 && (
                      <div data-testid="blocked-pending-section">
                        <p className="text-xs text-red-400 uppercase tracking-wider mb-1.5 flex items-center gap-1">
                          <AlertCircle className="w-3.5 h-3.5" /> Pagos de contado bloqueados — no seleccionables
                        </p>
                        <div className="space-y-1">
                          {blockedPendingItems.map(item => {
                            const k = key(item);
                            return (
                              <div key={k} data-blocked-code={item.blockedCode ?? ""} aria-disabled="true"
                                className="flex items-center gap-3 px-3 py-2.5 rounded-lg border border-red-500/30 bg-red-900/10 cursor-not-allowed">
                                <div className="flex-1 min-w-0">
                                  <p className="text-sm text-white truncate">{item.clientName}</p>
                                  <span className="text-xs text-white/40">{item.companyName} · {item.policyNumber} · {item.paymentDate ?? "—"}</span>
                                  {isCashPeriodPendingItem(item) && <CashPeriodPendingDetail item={item} />}
                                  <p className="text-xs text-red-400/80 mt-1">{item.blockedReason ?? "No se puede rendir."}</p>
                                </div>
                                <p className="text-sm font-semibold text-white shrink-0">{fmt(item.amount)}</p>
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    )}
                    {mixedPendingItems.length > 0 && (
                      <div>
                        <p className="text-xs text-red-400 uppercase tracking-wider mb-1.5 flex items-center gap-1">
                          <AlertCircle className="w-3.5 h-3.5" /> Desglose inconsistente — no seleccionable
                        </p>
                        <div className="space-y-1">
                          {mixedPendingItems.map(item => {
                            const k = key(item);
                            return (
                              <div key={k}
                                className="flex items-center gap-3 px-3 py-2.5 rounded-lg border border-red-500/30 bg-red-900/10">
                                <div className="flex-1 min-w-0">
                                  <p className="text-sm text-white truncate">{item.clientName}</p>
                                  <p className="text-xs text-red-400/80">
                                    Combina medios propios y directos a la compañía en un mismo cobro — no se puede
                                    clasificar. Revisá este pago antes de rendir.
                                  </p>
                                </div>
                                <p className="text-sm font-semibold text-white shrink-0">{fmt(item.amount)}</p>
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </div>

              <div className="pt-4 border-t border-white/10">
                {/* ── Carga manual ─────────────────────────────────────────────── */}
                <div className="mt-0 pt-0">
                  <button
                    type="button"
                    onClick={() => setShowManualForm(v => !v)}
                    className="flex items-center gap-1.5 text-xs text-white/40 hover:text-white/70 transition-colors"
                  >
                    <Plus size={12} />
                    {showManualForm ? "Cancelar carga manual" : "Agregar adeudada manualmente"}
                  </button>

                  {showManualForm && (
                    <div className="mt-3 p-3 bg-orange-950/20 border border-orange-500/20 rounded-lg space-y-2">
                      <p className="text-xs text-orange-400/70 font-medium">Deuda manual — se agregará como adeudada</p>
                      <div className="grid grid-cols-2 gap-2">
                        <input
                          placeholder="Asegurado *"
                          value={manualForm.insured}
                          onChange={e => setManualForm(f => ({ ...f, insured: e.target.value }))}
                          className="px-3 py-2 bg-white/5 border border-white/10 rounded-lg text-sm text-white placeholder-white/25 focus:outline-none focus:border-orange-500/50"
                        />
                        <input
                          placeholder="Póliza"
                          value={manualForm.policy}
                          onChange={e => setManualForm(f => ({ ...f, policy: e.target.value }))}
                          className="px-3 py-2 bg-white/5 border border-white/10 rounded-lg text-sm text-white placeholder-white/25 focus:outline-none focus:border-orange-500/50"
                        />
                        <input
                          placeholder="Compañía"
                          value={manualForm.company}
                          onChange={e => setManualForm(f => ({ ...f, company: e.target.value }))}
                          className="px-3 py-2 bg-white/5 border border-white/10 rounded-lg text-sm text-white placeholder-white/25 focus:outline-none focus:border-orange-500/50"
                        />
                        <input
                          placeholder="Período / cuota (ej: Cuota 1 - Jun 2026)"
                          value={manualForm.period}
                          onChange={e => setManualForm(f => ({ ...f, period: e.target.value }))}
                          className="px-3 py-2 bg-white/5 border border-white/10 rounded-lg text-sm text-white placeholder-white/25 focus:outline-none focus:border-orange-500/50"
                        />
                        <input
                          type="number"
                          placeholder="Importe *"
                          value={manualForm.amount}
                          onChange={e => setManualForm(f => ({ ...f, amount: e.target.value }))}
                          className="px-3 py-2 bg-white/5 border border-white/10 rounded-lg text-sm text-white placeholder-white/25 focus:outline-none focus:border-orange-500/50"
                        />
                        <input
                          placeholder="Observación (opcional)"
                          value={manualForm.notes}
                          onChange={e => setManualForm(f => ({ ...f, notes: e.target.value }))}
                          className="px-3 py-2 bg-white/5 border border-white/10 rounded-lg text-sm text-white placeholder-white/25 focus:outline-none focus:border-orange-500/50"
                        />
                      </div>
                      <button
                        type="button"
                        onClick={addManualItem}
                        className="flex items-center gap-1.5 px-3 py-1.5 bg-orange-600/80 hover:bg-orange-500 text-white text-xs rounded-lg transition-all font-medium"
                      >
                        <Plus size={12} /> Agregar a la rendición
                      </button>
                    </div>
                  )}

                  {manualItems.length > 0 && (
                    <div className="mt-2 space-y-1">
                      {manualItems.map(item => (
                        <div key={item._uid} className="flex items-center gap-3 px-3 py-2.5 rounded-lg border bg-orange-900/20 border-orange-500/30">
                          <div className="flex-1 min-w-0">
                            <p className="text-sm text-white truncate">{item.clientName}</p>
                            <p className="text-xs text-white/40">
                              {item.companyName} · {item.policyNumber}
                              {item.period && ` · ${item.period}`}
                              {item.notes && ` · ${item.notes}`}
                            </p>
                          </div>
                          <div className="text-right shrink-0">
                            <p className="text-sm font-semibold text-white">{fmt(item.amount)}</p>
                            <span className="text-xs text-orange-400 border border-orange-500/30 bg-orange-900/20 px-1.5 py-0.5 rounded">Adeudado</span>
                            {canal === "pronto_pago" && String(item.companyName ?? "").trim().toLowerCase().includes("rivadavia") && (
                              <span className="block text-xs text-purple-400 mt-0.5">+{fmt(SURCHARGE_AMOUNT)} PP</span>
                            )}
                          </div>
                          <button
                            type="button"
                            onClick={() => removeManualItem(item._uid)}
                            className="p-1 text-white/30 hover:text-red-400 shrink-0 transition-colors"
                          >
                            <X size={14} />
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                {/* ── Cuota real adeudada (vinculada a policy_installments) ──── */}
                <div className="mt-3 pt-3 border-t border-white/5">
                  <button
                    type="button"
                    onClick={() => setShowInstallmentSearch(v => !v)}
                    className="flex items-center gap-1.5 text-xs text-white/40 hover:text-white/70 transition-colors"
                  >
                    <Plus size={12} />
                    {showInstallmentSearch ? "Cancelar búsqueda" : "Agregar cuota adeudada existente"}
                  </button>

                  {showInstallmentSearch && (
                    <div className="mt-3 p-3 bg-red-950/20 border border-red-500/20 rounded-lg space-y-2">
                      <p className="text-xs text-red-400/70 font-medium">
                        Cuota real todavía no cobrada — Curini adelanta este importe a la compañía y queda como deuda del asegurado.
                      </p>
                      <input
                        placeholder="Buscar por asegurado..."
                        value={installmentSearch}
                        onChange={e => setInstallmentSearch(e.target.value)}
                        className="w-full px-3 py-2 bg-white/5 border border-white/10 rounded-lg text-sm text-white placeholder-white/25 focus:outline-none focus:border-red-500/50"
                      />
                      <div className="max-h-40 overflow-y-auto space-y-1">
                        {installmentResults
                          .filter((r: any) => !installmentItems.some(i => i.sourceId === r.id))
                          .map((r: any) => (
                            <button
                              type="button"
                              key={r.id}
                              onClick={() => addInstallmentItem(r)}
                              className="w-full flex items-center justify-between gap-3 px-3 py-2 rounded-lg border border-white/10 bg-white/3 hover:bg-white/8 text-left transition-colors"
                            >
                              <div className="min-w-0">
                                <p className="text-sm text-white truncate">{r.insuredName}</p>
                                <p className="text-xs text-white/40">{r.companyName} · Póliza {r.policyNumber} · Cuota #{r.number} · vence {r.dueDate}</p>
                              </div>
                              <span className="text-sm font-semibold text-white shrink-0">{fmt(r.amount)}</span>
                            </button>
                          ))}
                        {installmentSearch.trim() && installmentResults.length === 0 && (
                          <p className="text-xs text-white/30 text-center py-2">Sin resultados.</p>
                        )}
                      </div>
                    </div>
                  )}

                  {installmentItems.length > 0 && (
                    <div className="mt-2 space-y-1">
                      {installmentItems.map(item => (
                        <div key={item.sourceId} className="flex items-center gap-3 px-3 py-2.5 rounded-lg border bg-red-900/20 border-red-500/30">
                          <div className="flex-1 min-w-0">
                            <p className="text-sm text-white truncate">{item.clientName}</p>
                            <p className="text-xs text-white/40">{item.companyName} · {item.policyNumber}</p>
                          </div>
                          <div className="text-right shrink-0">
                            <p className="text-sm font-semibold text-white">{fmt(item.amount)}</p>
                            <span className="text-xs text-red-400 border border-red-500/30 bg-red-900/20 px-1.5 py-0.5 rounded">Adeudado</span>
                          </div>
                          <button
                            type="button"
                            onClick={() => removeInstallmentItem(item.sourceId)}
                            className="p-1 text-white/30 hover:text-red-400 shrink-0 transition-colors"
                          >
                            <X size={14} />
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            </div>
          ) : (
            <div className="space-y-5">
              {/* Datos generales */}
              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label className="text-xs text-white/50 mb-1 block">Fecha de rendición *</label>
                  <input type="date" value={date} onChange={e => setDate(e.target.value)}
                    className="w-full px-3 py-2 bg-white/5 border border-white/10 rounded-lg text-sm text-white focus:outline-none focus:border-blue-500" />
                </div>
                <div>
                  <label className="text-xs text-white/50 mb-1 block">Canal *</label>
                  <select value={canal} onChange={e => setCanal(e.target.value)}
                    className="w-full px-3 py-2 bg-[#0a0f1e] border border-white/10 rounded-lg text-sm text-white focus:outline-none focus:border-blue-500">
                    <option value="directo">Directo a Compañía</option>
                    <option value="pronto_pago">Pronto Pago</option>
                    <option value="informativo">Informativo (link/transf.)</option>
                  </select>
                </div>
              </div>

              {canal === "pronto_pago" && totalSurchargeCount > 0 && (
                <div className="bg-purple-900/20 border border-purple-500/20 rounded-lg p-3 flex items-center gap-3">
                  <AlertCircle size={16} className="text-purple-400 shrink-0" />
                  <div>
                    <p className="text-xs text-purple-300">
                      Recargo Pronto Pago: {totalSurchargeCount} cuota{totalSurchargeCount !== 1 ? "s" : ""}
                      {surchargeSummary.uniformUnitAmount != null && <> × {fmt(surchargeSummary.uniformUnitAmount)}</>} = {fmt(autoSurchargeTotal)}
                    </p>
                    <p className="text-xs text-white/40">Se incluye automáticamente al confirmar</p>
                  </div>
                </div>
              )}

              {rivadaviaNoSurchargeItems.length > 0 && (
                <div className="bg-yellow-900/20 border border-yellow-500/30 rounded-lg p-3 flex items-center gap-3">
                  <AlertCircle size={16} className="text-yellow-400 shrink-0" />
                  <p className="text-xs text-yellow-300">
                    Hay {rivadaviaNoSurchargeItems.length} pago{rivadaviaNoSurchargeItems.length > 1 ? "s" : ""} de Rivadavia sin recargo Pronto Pago registrado. No se sumará el recargo automáticamente.
                  </p>
                </div>
              )}

              {/* Medio contable de la partida — independiente del medio de cobro
                  original y de los cheques físicos que se entregan (abajo). */}
              <div data-testid="rendicion-medio-contable">
                <label className="text-xs text-white/50 mb-1 block">Medio contable de la partida *</label>
                <p className="text-xs text-yellow-300/80 mb-1" data-testid="rendicion-medio-contable-aviso">
                  Esto no mueve cheques de cartera. Para entregar cheques físicos, elegilos en «Cheques de cartera a entregar».
                </p>
                <select value={rendicionMethod}
                  onChange={e => { setRendicionMethod(e.target.value); setRendicionMethodTouched(true); }}
                  className="w-full px-3 py-2 bg-[#0a0f1e] border border-white/10 rounded-lg text-sm text-white focus:outline-none focus:border-blue-500">
                  {CONTABLE_METHODS.map(m => (
                    <option key={m} value={m}>{RENDICION_METHOD_LABELS[m]}</option>
                  ))}
                </select>
                <p className="text-xs text-white/30 mt-1">
                  Con qué medio queda asentada cada partida en la rendición. No tiene por qué coincidir con el medio con el que
                  se cobró, ni con lo que efectivamente recibe la compañía (eso es «Cómo se paga a la compañía», más abajo).
                </p>
                {batchChildSelectedCount > 0 && (
                  <p className="text-xs text-indigo-300/80 mt-1">
                    ✓ {batchChildSelectedCount} hijo{batchChildSelectedCount !== 1 ? "s" : ""} de cobro por lote — el medio elegido
                    reemplaza su instrumento contable real.
                  </p>
                )}
                {cashPeriodSelectedCount > 0 && (
                  <p className="text-xs text-emerald-300/80 mt-1">
                    ✓ {cashPeriodSelectedCount} pago{cashPeriodSelectedCount !== 1 ? "s" : ""} de contado — se
                    rinde{cashPeriodSelectedCount !== 1 ? "n" : ""} completo{cashPeriodSelectedCount !== 1 ? "s" : ""} con
                    los medios reales con que se cobró; el medio elegido acá no se aplica.
                  </p>
                )}
                {limitedSelectedCount > 0 && (
                  <p className="text-xs text-yellow-400/70 mt-1">
                    ⚠ {limitedSelectedCount} ítem{limitedSelectedCount !== 1 ? "s" : ""} individual{limitedSelectedCount !== 1 ? "es" : ""} o manual{limitedSelectedCount !== 1 ? "es" : ""} —
                    por ahora este campo es solo informativo para esos casos: el asiento contable sigue usando el medio de cobro
                    real (pendiente de backend).
                  </p>
                )}
              </div>

              {/* Métodos de pago */}
              <div>
                <label className="text-xs text-white/50 mb-2 block">Cómo se paga a la compañía (puede mezclar métodos)</label>
                <div className="grid grid-cols-2 gap-3">
                  {([
                    { k: "efectivo", label: "Efectivo", color: "text-green-400" },
                    { k: "transferencia", label: "Transferencia", color: "text-blue-400" },
                  ] as { k: keyof typeof breakdown; label: string; color: string }[]).map(({ k, label, color }) => (
                    <div key={k}>
                      <label className={cn("text-xs mb-1 block", color)}>{label}</label>
                      <div className="flex items-center gap-1">
                        <span className="text-xs text-white/40">$</span>
                        <input type="number" placeholder="0"
                          value={breakdown[k]} onChange={e => setBreakdown(b => ({ ...b, [k]: e.target.value }))}
                          className="flex-1 px-2 py-1.5 bg-white/5 border border-white/10 rounded-lg text-sm text-white focus:outline-none focus:border-blue-500" />
                      </div>
                    </div>
                  ))}
                  <div>
                    <label className="text-xs mb-1 block text-yellow-400">Cheque</label>
                    <div className="px-2 py-1.5 bg-white/5 border border-white/10 rounded-lg text-sm text-white/80" data-testid="rendicion-cheque-amount">
                      {fmt(chequeTotalCents / 100)}
                    </div>
                    <p className="text-[11px] text-white/30 mt-0.5">Suma de los cheques elegidos abajo</p>
                  </div>
                </div>
                <RendicionChequesPicker
                  available={availableChecks}
                  loadError={availableChecksError}
                  selectedIds={selectedCheckIds}
                  onChangeSelected={setSelectedCheckIds}
                  companies={companiesList}
                  companyId={deliveryCompanyId}
                  onChangeCompany={(id) => { setDeliveryCompanyId(id); setDeliveryCompanyTouched(true); }}
                  destinationCents={deliveryDestinationCents}
                />
                {rendicionAmounts.authorizedExcessCents > 0 && (
                  <div className="mt-3 space-y-0.5 text-xs" data-testid="rendicion-rounding-summary">
                    <div className="flex justify-between items-center text-white/40">
                      <span>Total contractual:</span>
                      <span data-testid="rendicion-contractual-total">{fmt(expectedTotal)}</span>
                    </div>
                    <div className="flex justify-between items-center text-amber-300/80">
                      <span>Excedente por redondeo autorizado (se entrega a la compañía):</span>
                      <span data-testid="rendicion-authorized-excess">+{fmt(rendicionAmounts.authorizedExcessCents / 100)}</span>
                    </div>
                    <div className="flex justify-between items-center text-white/60">
                      <span>Total a entregar:</span>
                      <span className="font-semibold" data-testid="rendicion-total-to-deliver">{fmt(rendicionAmounts.totalToDeliverCents / 100)}</span>
                    </div>
                    <p className="text-amber-300/70">
                      Los medios deben sumar exactamente el total a entregar: el excedente se entrega íntegro a la compañía.
                    </p>
                  </div>
                )}
                <div className="mt-3 flex justify-between items-center text-sm">
                  <span className="text-white/40">Total a rendir:</span>
                  <span className={cn("font-bold", breakdownMismatch ? "text-red-400" : "text-green-400")} data-testid="rendicion-breakdown-total">
                    {fmt(totalBreakdown)}
                    {breakdownMismatch && (
                      <span className="text-xs font-normal text-red-400/70 ml-2">
                        (esperado: {rendicionAmounts.authorizedExcessCents > 0
                          ? `${fmt(rendicionAmounts.totalToDeliverCents / 100)} con el excedente autorizado`
                          : fmt(expectedTotal)})
                      </span>
                    )}
                  </span>
                </div>
                {canal === "pronto_pago" && totalSurchargeCount > 0 && (
                  <div className="mt-1 flex justify-between items-center text-xs text-white/40">
                    <span>Recargo PP ({totalSurchargeCount} cuota{totalSurchargeCount !== 1 ? "s" : ""}
                      {surchargeSummary.uniformUnitAmount != null && <> × {fmt(surchargeSummary.uniformUnitAmount)}</>} — auto-incluido):</span>
                    <span className="text-purple-400">+{fmt(autoSurchargeTotal)}</span>
                  </div>
                )}
              </div>

              {/* Notas */}
              <div>
                <label className="text-xs text-white/50 mb-1 block">Notas</label>
                <textarea value={notes} onChange={e => setNotes(e.target.value)} rows={2}
                  className="w-full px-3 py-2 bg-white/5 border border-white/10 rounded-lg text-sm text-white focus:outline-none focus:border-blue-500 resize-none"
                  placeholder="Compañía, número de rendición, observaciones..." />
              </div>

              {/* Resumen cuotas */}
              <div className="bg-white/3 border border-white/8 rounded-lg p-3">
                <p className="text-xs text-white/40 mb-2">
                  {selectedCobradas.length > 0 && `${selectedCobradas.length} cobradas`}
                  {selectedCobradas.length > 0 && (manualItems.length > 0 || installmentItems.length > 0) && " · "}
                  {manualItems.length > 0 && <span className="text-orange-400/70">{manualItems.length} manuales (adeudadas)</span>}
                  {manualItems.length > 0 && installmentItems.length > 0 && " · "}
                  {installmentItems.length > 0 && <span className="text-red-400/70">{installmentItems.length} cuota{installmentItems.length !== 1 ? "s" : ""} real{installmentItems.length !== 1 ? "es" : ""} (adeudadas)</span>}
                  {" — "}{fmt(totalSeleccionado)}
                </p>
                <div className="space-y-1 max-h-32 overflow-y-auto">
                  {selectedItems.map(i => {
                    const isDebtor = resolveRendicionItemDebtorStatus(i, debtorItems.has(key(i))) === "adeudado";
                    return (
                      <div key={key(i)} className="flex justify-between text-xs">
                        <span className="text-white/60 truncate mr-2">
                          {i.clientName} · {i.companyName}
                          {isCashPeriodPendingItem(i) && ` · ${i.concept ?? "Pago de contado"} (${formatCuotasCount(Number(i.cashPeriodPayment?.installmentCount ?? 0))})`}
                        </span>
                        <span className={cn("shrink-0", isDebtor ? (i.source === "manual_debt" ? "text-orange-400" : "text-red-400") : "text-white/60")}>
                          {isDebtor ? "⚠ " : ""}{fmt(i.amount)}
                        </span>
                      </div>
                    );
                  })}
                </div>
              </div>
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="px-6 py-4 border-t border-[#1f2937] flex justify-between items-center shrink-0">
          {step === "select" ? (
            <>
              <span className="text-sm text-white/40">{selectedItems.length} seleccionadas — {fmt(totalSeleccionado)}</span>
              <button onClick={() => { if (selectedItems.length === 0) { toast.error("Seleccioná al menos una cuota"); return; } setStep("pago"); }}
                className="flex items-center gap-2 px-4 py-2 bg-blue-600 hover:bg-blue-500 text-white text-sm font-medium rounded-lg transition-all">
                Siguiente <ChevronRight size={16} />
              </button>
            </>
          ) : (
            <>
              <button onClick={() => setStep("select")}
                className="px-4 py-2 border border-white/10 text-white/60 hover:text-white text-sm rounded-lg transition-all">
                ← Volver
              </button>
              <button onClick={save} disabled={saving || chequesError != null || breakdownBlocksSave}
                data-testid="rendicion-confirm"
                className="flex items-center gap-2 px-4 py-2 bg-green-600 hover:bg-green-500 text-white text-sm font-medium rounded-lg transition-all disabled:opacity-50">
                {saving ? "Guardando..." : "Confirmar Rendición"}
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

// ─── Tab Rendiciones ──────────────────────────────────────────────────────────
export function RendicionesTab() {
  const { user } = useAuth();
  const [rendiciones, setRendiciones] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [expanded, setExpanded] = useState<Set<number>>(new Set());
  const [itemsCache, setItemsCache] = useState<Record<number, any[]>>({});
  const [modalOpen, setModalOpen] = useState(false);

  const fmt = (n: number) => n.toLocaleString("es-AR", { style: "currency", currency: "ARS", minimumFractionDigits: 0 });

  async function load() {
    setLoading(true);
    try {
      const data = await api.get("/api/remittances");
      setRendiciones(data);
    } catch (err: any) {
      const msg = err?.message || "";
      if (msg.includes("permisos") || msg.includes("autorizado") || msg.includes("Forbidden")) {
        toast.error("Sin permisos para acceder a rendiciones");
      } else {
        toast.error("Error al cargar rendiciones");
      }
    }
    setLoading(false);
  }

  useEffect(() => { load(); }, []);

  async function loadItems(id: number) {
    if (itemsCache[id]) return;
    const items = await api.get(`/api/remittances/${id}/items`);
    setItemsCache(c => ({ ...c, [id]: items }));
  }

  async function toggleExpand(id: number) {
    setExpanded(prev => {
      const n = new Set(prev);
      if (n.has(id)) { n.delete(id); return n; }
      n.add(id);
      loadItems(id);
      return n;
    });
  }

  async function handleDelete(id: number) {
    const rem = rendiciones.find((r: any) => r.id === id);
    const checksCount = rem?.deliveredChecks?.length ?? 0;
    const checksNote = checksCount === 1
      ? " El cheque entregado NO vuelve solo a cartera: queda con devolución pendiente hasta que confirmes en Caja que la compañía lo devolvió."
      : checksCount > 1
        ? ` Los ${checksCount} cheques entregados NO vuelven solos a cartera: quedan con devolución pendiente hasta que confirmes en Caja que la compañía los devolvió.`
        : "";
    if (!confirm(`¿Eliminar esta rendición? Las cuotas volverán a estar pendientes de rendir.${checksNote}`)) return;
    const res = await api.delete(`/api/remittances/${id}`);
    toast.success(res?.checksPendingReturn > 0
      ? `Rendición eliminada. ${res.checksPendingReturn} cheque(s) con devolución pendiente.`
      : "Rendición eliminada");
    load();
  }

  // Totales
  const totalRendido = rendiciones.reduce((s, r) => s + r.totalPaid, 0);
  const totalCuotas = rendiciones.reduce((s, r) => s + r.itemCount, 0);
  const totalAdeudado = rendiciones.reduce((s, r) => s + r.adeudadoTotal, 0);

  return (
    <div className="space-y-5">
      {/* Stats */}
      <div className="grid grid-cols-3 gap-4">
        {[
          { label: "Total rendido", value: fmt(totalRendido), color: "text-blue-400", bg: "bg-blue-900/20 border-blue-500/20" },
          { label: "Ítems rendidos", value: String(totalCuotas), color: "text-white", bg: "bg-white/5 border-white/10" },
          { label: "Adeudado en rendiciones", value: fmt(totalAdeudado), color: "text-red-400", bg: "bg-red-900/20 border-red-500/20" },
        ].map(({ label, value, color, bg }) => (
          <div key={label} className={cn("rounded-lg border px-4 py-3", bg)}>
            <p className="text-xs text-white/40 mb-1">{label}</p>
            <p className={cn("text-lg font-bold", color)}>{value}</p>
          </div>
        ))}
      </div>

      {/* Botón nueva rendición */}
      <div className="flex justify-end">
        <button onClick={() => setModalOpen(true)}
          className="flex items-center gap-2 px-4 py-2 bg-blue-600 hover:bg-blue-500 text-white text-sm font-medium rounded-lg transition-all">
          <Plus size={16} /> Nueva Rendición
        </button>
      </div>

      {/* Lista */}
      {loading ? (
        <div className="text-center py-12 text-white/30 text-sm">Cargando rendiciones...</div>
      ) : rendiciones.length === 0 ? (
        <div className="text-center py-12 text-white/30 text-sm">
          <ReceiptText size={32} className="mx-auto mb-3 opacity-30" />
          No hay rendiciones registradas aún.
        </div>
      ) : (
        <div className="space-y-2">
          {rendiciones.map((r: any) => {
            const isExp = expanded.has(r.id);
            const items = itemsCache[r.id] || [];
            const bd = r.paymentBreakdown || {};
            return (
              <div key={r.id} className="bg-[#0d1424] border border-[#1f2937] rounded-xl overflow-hidden">
                {/* Header row */}
                <div className="flex items-center gap-3 px-4 py-3 cursor-pointer hover:bg-white/2 transition-colors"
                  onClick={() => toggleExpand(r.id)}>
                  <ChevronDown size={16} className={cn("text-white/30 transition-transform shrink-0", isExp && "rotate-180")} />
                  <div className="flex-1 min-w-0 grid grid-cols-2 lg:grid-cols-4 gap-2">
                    <div>
                      <p className="text-xs text-white/40">Fecha</p>
                      <p className="text-sm text-white">{r.date}</p>
                    </div>
                    <div>
                      <p className="text-xs text-white/40">Canal</p>
                      <span className={cn("text-xs px-2 py-0.5 rounded border", CANAL_COLORS[r.canal] || "text-gray-400 border-gray-500/30")}>
                        {CANAL_LABELS[r.canal] || r.canal}
                      </span>
                    </div>
                    <div>
                      <p className="text-xs text-white/40">{r.itemCount} ítem{r.itemCount !== 1 ? "s" : ""}{r.adeudadoCount > 0 ? ` · ${r.adeudadoCount} adeudados` : ""}</p>
                      <p className="text-sm font-semibold text-white">{fmt(r.totalAmount)}</p>
                    </div>
                    <div>
                      <p className="text-xs text-white/40">Pagado a compañía</p>
                      <p className="text-sm font-bold text-green-400">{fmt(r.totalPaid)}</p>
                    </div>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    {/* Métodos */}
                    {Object.entries(bd).filter(([, v]) => Number(v) > 0).map(([m, v]) => (
                      <span key={m} className={cn("hidden lg:inline text-xs px-1.5 py-0.5 rounded border", METHOD_COLORS[m] || "text-gray-400 border-gray-500/30")}>
                        {BREAKDOWN_LABELS[m] || m}: {fmt(Number(v))}
                      </span>
                    ))}
                    {user?.role === "admin" && (
                      <button onClick={e => { e.stopPropagation(); handleDelete(r.id); }}
                        className="p-1.5 text-white/20 hover:text-red-400 transition-colors">
                        <Trash2 size={14} />
                      </button>
                    )}
                  </div>
                </div>

                {/* Cheques de cartera entregados en esta rendición */}
                {r.deliveredChecks?.length > 0 && (
                  <div className="px-4 pb-2 text-xs text-yellow-300/80" data-testid={`rendicion-${r.id}-delivered-checks`}>
                    Cheques entregados a {r.deliveredChecks[0].companyName}:{" "}
                    {r.deliveredChecks.map((c: any) => `${c.bankName} N° ${c.checkNumber} (${fmt(c.amountCents / 100)})`).join(" · ")}
                  </div>
                )}

                {/* Detalle expandido */}
                {isExp && (
                  <div className="border-t border-[#1f2937] px-4 py-3">
                    {r.notes && <p className="text-xs text-white/40 mb-3 italic">{r.notes}</p>}
                    {items.length === 0 ? (
                      <p className="text-xs text-white/30 text-center py-2">Cargando...</p>
                    ) : (
                      <div className="space-y-1">
                        {!(r.deliveredChecks?.length > 0) && items.some((i: any) => i.paymentMethod === "cheque") && (
                          <p className="text-[11px] text-white/40 mb-1" data-testid={`rendicion-${r.id}-no-physical-checks`}>
                            No se entregaron cheques de cartera en esta rendición: «Cheque» en una partida es solo su medio contable.
                            Lo que recibió la compañía figura arriba ({Object.entries(bd).filter(([, v]) => Number(v) > 0).map(([m]) => BREAKDOWN_LABELS[m] || m).join(", ") || "sin medios"}).
                          </p>
                        )}
                        <div className="flex items-center gap-3 text-[10px] uppercase tracking-wider text-white/30 pb-1 border-b border-white/5">
                          <span className="flex-1">Partida</span>
                          <span className="shrink-0">Medio contable</span>
                          <span className="shrink-0 w-24 text-right">Importe</span>
                        </div>
                        {items.map((item: any) => (
                          <div key={item.id} className="flex items-center gap-3 py-1.5 border-b border-white/5 last:border-0">
                            <div className="flex-1 min-w-0">
                              <p className="text-sm text-white truncate">{item.clientName}</p>
                              <p className="text-xs text-white/40">{item.companyName} · {item.policyNumber}</p>
                            </div>
                            {/* item.paymentMethod acá es el MEDIO DE RENDICIÓN (remittance_items.
                                paymentMethod) — nunca el medio de cobro original. METHOD_LABELS
                                (usado en la tabla de Pagos/Cobros) le dice a "transferencia"
                                "Transf. cuenta propia", una etiqueta que solo tiene sentido en el
                                contexto de cobro. Acá usamos getRendicionItemMethodLabel, que no
                                arrastra esa distinción (ver rendicion-pending.ts). */}
                            <span className={cn("text-xs px-1.5 py-0.5 rounded border shrink-0", METHOD_COLORS[item.paymentMethod] || "text-gray-400 border-gray-500/30")}>
                              {getRendicionItemMethodLabel(item.paymentMethod)}
                            </span>
                            <span className={cn("text-sm font-medium shrink-0 w-24 text-right",
                              item.debtorStatus === "adeudado" && !item.paidAt ? "text-red-400" : "text-white")}>
                              {fmt(item.amount)}
                            </span>
                            {item.debtorStatus === "adeudado" && (
                              <span className={cn("text-xs px-1.5 py-0.5 rounded border shrink-0",
                                item.paidAt ? "bg-green-500/20 text-green-400 border-green-500/30" : "bg-red-500/20 text-red-400 border-red-500/30")}>
                                {item.paidAt ? "Cobrado" : "Adeudado"}
                              </span>
                            )}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {modalOpen && <NuevaRendicionModal onClose={() => setModalOpen(false)} onSaved={load} />}
    </div>
  );
}

// ─── Tab Adeudados de Rendiciones ─────────────────────────────────────────────
// Origen de un remittance_item adeudado — solo distingue lo que puede volver
// de /api/remittances/adeudados (cash_debt_legacy vive en otra tabla/endpoint
// y se gestiona aparte, en Caja → "Nuevo adeudado" — no se toca acá).
function adeudadoOriginLabel(source: string): string {
  return source === "installment" ? "Cuota real" : "Deuda manual";
}

function AdeudadosTab() {
  const [items, setItems] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [collectingId, setCollectingId] = useState<number | null>(null);
  const [collectForm, setCollectForm] = useState({ paymentMethod: "efectivo", paymentDate: toArgentinaCalendarDay() });
  const [collecting, setCollecting] = useState(false);

  const fmt = (n: number) => n.toLocaleString("es-AR", { style: "currency", currency: "ARS", minimumFractionDigits: 0 });

  async function load() {
    setLoading(true);
    try {
      const data = await api.get("/api/remittances/adeudados");
      setItems(data);
    } catch { toast.error("Error al cargar adeudados"); }
    setLoading(false);
  }

  useEffect(() => { load(); }, []);

  async function markPaid(id: number) {
    await api.patch(`/api/remittances/items/${id}/paid`, {});
    toast.success("Marcado como cobrado");
    load();
  }

  function startCollect(id: number) {
    setCollectingId(id);
    setCollectForm({ paymentMethod: "efectivo", paymentDate: toArgentinaCalendarDay() });
  }

  // Cuota real (source="installment"): el cobro registra un payment real —
  // nunca el toggle de markPaid, que no crea ningún cobro ni actualiza la
  // cuota (ver guard de PATCH /remittances/items/:id/paid en el backend).
  async function confirmCollect(id: number) {
    setCollecting(true);
    try {
      await api.post(`/api/remittances/items/${id}/collect`, {
        paymentMethod: collectForm.paymentMethod,
        paymentDate: collectForm.paymentDate,
      });
      toast.success("Cobro registrado — la cuota quedó pagada y la deuda cerrada");
      setCollectingId(null);
      load();
    } catch (err: any) {
      toast.error(err?.message || "Error al registrar el cobro");
    }
    setCollecting(false);
  }

  const total = items.reduce((s, i) => s + i.amount, 0);

  return (
    <div className="space-y-5">
      <div className="bg-red-900/20 border border-red-500/20 rounded-lg px-4 py-3 flex justify-between items-center">
        <div className="flex items-center gap-2">
          <AlertCircle size={16} className="text-red-400" />
          <p className="text-sm text-white">Cuotas rendidas que el asegurado aún no pagó a la oficina</p>
        </div>
        <p className="text-lg font-bold text-red-400">{fmt(total)}</p>
      </div>

      {loading ? (
        <div className="text-center py-12 text-white/30 text-sm">Cargando...</div>
      ) : items.length === 0 ? (
        <div className="text-center py-12 text-white/30 text-sm">
          <CheckSquare size={32} className="mx-auto mb-3 opacity-30" />
          No hay adeudados pendientes.
        </div>
      ) : (
        <div className="space-y-2">
          {items.map((item: any) => {
            const isInstallment = item.source === "installment";
            return (
              <div key={item.id} className="bg-[#0d1424] border border-red-500/20 rounded-xl px-4 py-3">
                <div className="flex items-center gap-4">
                  <AlertCircle size={16} className="text-red-400 shrink-0" />
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2">
                      <p className="text-sm text-white font-medium truncate">{item.clientName}</p>
                      <span className={cn("text-[10px] px-1.5 py-0.5 rounded border shrink-0",
                        isInstallment ? "text-red-400 border-red-500/30 bg-red-900/20" : "text-orange-400 border-orange-500/30 bg-orange-900/20")}>
                        {adeudadoOriginLabel(item.source)}
                      </span>
                    </div>
                    <p className="text-xs text-white/40">{item.companyName} · Póliza {item.policyNumber}</p>
                    <p className="text-xs text-white/30 mt-0.5">
                      Rendición del {item.remittanceDate} ·{" "}
                      <span className={cn("", CANAL_COLORS[item.remittanceCanal]?.replace("bg-", "text-").split(" ")[0])}>
                        {CANAL_LABELS[item.remittanceCanal] || item.remittanceCanal}
                      </span>
                    </p>
                  </div>
                  <p className="text-base font-bold text-red-400 shrink-0">{fmt(item.amount)}</p>
                  {isInstallment ? (
                    <button onClick={() => startCollect(item.id)}
                      className="flex items-center gap-1.5 px-3 py-1.5 bg-green-600 hover:bg-green-500 text-white text-xs font-medium rounded-lg transition-all shrink-0">
                      <Check size={12} /> Registrar cobro
                    </button>
                  ) : (
                    <button onClick={() => markPaid(item.id)}
                      className="flex items-center gap-1.5 px-3 py-1.5 bg-green-600 hover:bg-green-500 text-white text-xs font-medium rounded-lg transition-all shrink-0">
                      <Check size={12} /> Cobrado
                    </button>
                  )}
                </div>

                {isInstallment && collectingId === item.id && (
                  <div className="mt-3 pt-3 border-t border-white/10 flex items-end gap-2">
                    <div>
                      <label className="text-xs text-white/50 mb-1 block">Medio de cobro</label>
                      <select value={collectForm.paymentMethod}
                        onChange={e => setCollectForm(f => ({ ...f, paymentMethod: e.target.value }))}
                        className="px-3 py-1.5 bg-[#0a0f1e] border border-white/10 rounded-lg text-sm text-white focus:outline-none focus:border-green-500">
                        <option value="efectivo">Efectivo</option>
                        <option value="transferencia">Transferencia</option>
                        <option value="cheque">Cheque</option>
                      </select>
                    </div>
                    <div>
                      <label className="text-xs text-white/50 mb-1 block">Fecha</label>
                      <input type="date" value={collectForm.paymentDate}
                        onChange={e => setCollectForm(f => ({ ...f, paymentDate: e.target.value }))}
                        className="px-3 py-1.5 bg-[#0a0f1e] border border-white/10 rounded-lg text-sm text-white focus:outline-none focus:border-green-500" />
                    </div>
                    <button disabled={collecting} onClick={() => confirmCollect(item.id)}
                      className="px-3 py-1.5 bg-green-600 hover:bg-green-500 disabled:opacity-50 text-white text-xs font-medium rounded-lg transition-all">
                      Confirmar cobro
                    </button>
                    <button disabled={collecting} onClick={() => setCollectingId(null)}
                      className="px-3 py-1.5 bg-white/5 hover:bg-white/10 text-white/60 text-xs rounded-lg transition-all">
                      Cancelar
                    </button>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

// ─── Tab Transferencias a Compañía ────────────────────────────────────────────
function TransferenciasTab() {
  const [items, setItems] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [filter, setFilter] = useState<"todos" | "pendientes" | "rendidos">("pendientes");

  const fmt = (n: number) => n.toLocaleString("es-AR", { style: "currency", currency: "ARS", minimumFractionDigits: 0 });

  async function load() {
    setLoading(true);
    try {
      const data = await api.get("/api/cash/payments/transferencias");
      setItems(data);
    } catch { toast.error("Error al cargar transferencias"); }
    setLoading(false);
  }

  useEffect(() => { load(); }, []);

  async function toggleRendido(item: any) {
    const newRendered = !item.rendered;
    const msg = newRendered
      ? "¿Marcar esta transferencia como rendida a la compañía?"
      : "¿Desmarcar como rendida? Volverá a estar pendiente.";
    if (!confirm(msg)) return;
    await api.patch(`/api/cash/payments/${item.id}/render`, { rendered: newRendered });
    toast.success(newRendered ? "Marcada como rendida" : "Desmarcada como rendida");
    load();
  }

  const filtered = items.filter(i => {
    if (filter === "pendientes") return !i.rendered;
    if (filter === "rendidos") return !!i.rendered;
    return true;
  });

  const totalPendiente = items.filter(i => !i.rendered).reduce((s, i) => s + i.amount, 0);
  const totalRendido = items.filter(i => i.rendered).reduce((s, i) => s + i.amount, 0);

  return (
    <div className="space-y-5">
      {/* Stats */}
      <div className="grid grid-cols-2 gap-4">
        <div className="bg-orange-900/20 border border-orange-500/20 rounded-xl px-4 py-3">
          <p className="text-xs text-white/40 mb-1">Pendientes de informar a compañía</p>
          <p className="text-xl font-bold text-orange-400">{fmt(totalPendiente)}</p>
          <p className="text-xs text-white/30 mt-0.5">{items.filter(i => !i.rendered).length} cuota{items.filter(i => !i.rendered).length !== 1 ? "s" : ""}</p>
        </div>
        <div className="bg-green-900/20 border border-green-500/20 rounded-xl px-4 py-3">
          <p className="text-xs text-white/40 mb-1">Ya rendidas a compañía</p>
          <p className="text-xl font-bold text-green-400">{fmt(totalRendido)}</p>
          <p className="text-xs text-white/30 mt-0.5">{items.filter(i => i.rendered).length} cuota{items.filter(i => i.rendered).length !== 1 ? "s" : ""}</p>
        </div>
      </div>

      {/* Info */}
      <div className="bg-orange-900/10 border border-orange-500/15 rounded-lg px-4 py-3 flex items-start gap-3">
        <AlertCircle size={16} className="text-orange-400 shrink-0 mt-0.5" />
        <p className="text-xs text-white/50">
          Estas cuotas fueron pagadas por el asegurado directamente a la compañía por transferencia bancaria.
          Marcalas como rendidas una vez que hayas informado el pago a la compañía para que lo imputen correctamente.
        </p>
      </div>

      {/* Filtro */}
      <div className="flex gap-1 bg-white/5 border border-white/10 rounded-lg p-1 w-fit">
        {(["pendientes", "rendidos", "todos"] as const).map(f => (
          <button key={f} onClick={() => setFilter(f)}
            className={cn("px-3 py-1.5 rounded text-xs font-medium transition-all capitalize",
              filter === f ? "bg-white/10 text-white" : "text-white/40 hover:text-white")}>
            {f === "pendientes" ? "Pendientes" : f === "rendidos" ? "Rendidas" : "Todas"}
          </button>
        ))}
      </div>

      {/* Lista */}
      {loading ? (
        <div className="text-center py-12 text-white/30 text-sm">Cargando...</div>
      ) : filtered.length === 0 ? (
        <div className="text-center py-12 text-white/30 text-sm">
          {filter === "pendientes" ? "No hay transferencias pendientes de informar." :
           filter === "rendidos" ? "No hay transferencias rendidas aún." :
           "No hay transferencias registradas."}
        </div>
      ) : (
        <div className="space-y-2">
          {filtered.map((item: any) => {
            const clientName = item.insuredName || item.manualPayer || "—";
            const policyNum = item.policyNumber || item.manualPolicyNumber || "—";
            const company = item.companyName || item.manualCompany || "—";
            const rendDate = item.renderedAt
              ? new Date(typeof item.renderedAt === "number" ? item.renderedAt * 1000 : item.renderedAt)
                  .toLocaleDateString("es-AR")
              : null;
            return (
              <div key={item.id}
                className={cn("bg-[#0d1424] border rounded-xl px-4 py-3 flex items-center gap-4",
                  item.rendered ? "border-green-500/20" : "border-orange-500/20")}>
                {/* Estado */}
                <div className={cn("w-2 h-2 rounded-full shrink-0", item.rendered ? "bg-green-400" : "bg-orange-400")} />
                {/* Info */}
                <div className="flex-1 min-w-0">
                  <div className="flex items-center gap-2 flex-wrap">
                    <p className="text-sm font-medium text-white">{clientName}</p>
                    <span className="text-xs text-white/30">·</span>
                    <p className="text-xs text-white/50">{company}</p>
                  </div>
                  <div className="flex items-center gap-3 mt-0.5 flex-wrap">
                    <p className="text-xs text-white/30">Póliza {policyNum}</p>
                    {item.periodMonth && (
                      <p className="text-xs text-white/30">
                        Período {new Date(item.periodMonth + "-02").toLocaleDateString("es-AR", { month: "short", year: "numeric" })}
                      </p>
                    )}
                    <p className="text-xs text-white/30">
                      Cobrado {new Date(item.paymentDate + "T12:00:00").toLocaleDateString("es-AR")}
                    </p>
                    {item.rendered && rendDate && (
                      <span className="text-xs text-green-400/70">Rendida el {rendDate}</span>
                    )}
                  </div>
                  {item.notes && <p className="text-xs text-white/30 mt-0.5 italic">{item.notes}</p>}
                </div>
                {/* Monto */}
                <p className="text-base font-bold text-white shrink-0">{fmt(item.amount)}</p>
                {/* Acción */}
                <button onClick={() => toggleRendido(item)}
                  className={cn("flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border transition-all shrink-0",
                    item.rendered
                      ? "border-white/15 text-white/40 hover:border-red-500/30 hover:text-red-400"
                      : "bg-orange-600 hover:bg-orange-500 border-transparent text-white")}>
                  {item.rendered ? (
                    <><X size={12} /> Desmarcar</>
                  ) : (
                    <><Check size={12} /> Rendida a compañía</>
                  )}
                </button>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

// ─── Gastos Tab ───────────────────────────────────────────────────────────────
interface Gasto {
  id: number;
  date: string;
  description: string;
  amount: number;
  category: string | null;
  notes: string | null;
}

// Selector mensual del listado de Gastos: anterior / siguiente, mes directo
// y "Todos los meses" (histórico).
export function GastosMonthSelector({ selection, onChange }: {
  selection: ExpensesMonthSelection;
  onChange: (selection: ExpensesMonthSelection) => void;
}) {
  const isAll = selection === EXPENSES_ALL_MONTHS;
  const navBtn = "p-2 rounded-lg bg-white/5 border border-white/10 text-gray-300 hover:text-white hover:bg-white/10 transition-colors disabled:opacity-30 disabled:pointer-events-none";
  return (
    <div data-testid="gastos-month-selector" className="flex flex-wrap items-center gap-2">
      <div className="flex items-center gap-1">
        <button type="button" aria-label="Mes anterior" title="Mes anterior" disabled={isAll}
          onClick={() => !isAll && onChange(shiftExpensesMonth(selection, -1))} className={navBtn}>
          <ChevronLeft size={15} />
        </button>
        <p data-testid="gastos-month-label" className="min-w-[9.5rem] text-center text-sm font-semibold text-white">
          {formatExpensesMonthLabel(selection)}
        </p>
        <button type="button" aria-label="Mes siguiente" title="Mes siguiente" disabled={isAll}
          onClick={() => !isAll && onChange(shiftExpensesMonth(selection, 1))} className={navBtn}>
          <ChevronRight size={15} />
        </button>
      </div>
      <input type="month" aria-label="Elegir mes" value={isAll ? "" : selection}
        onChange={e => { if (isValidExpensesMonth(e.target.value)) onChange(e.target.value); }}
        className="bg-white/5 border border-white/10 rounded-lg px-3 py-1.5 text-sm text-white focus:outline-none focus:border-blue-500/50 [color-scheme:dark]" />
      <button type="button" aria-pressed={isAll}
        onClick={() => onChange(isAll ? shiftArgentinaMonth(0) : EXPENSES_ALL_MONTHS)}
        className={cn("px-3 py-1.5 rounded-lg text-sm font-medium border transition-colors",
          isAll ? "bg-blue-600 border-blue-500 text-white" : "bg-white/5 border-white/10 text-gray-300 hover:text-white hover:bg-white/10")}>
        Todos los meses
      </button>
    </div>
  );
}

export function GastosTab({ selection, onSelectionChange }: {
  selection: ExpensesMonthSelection;
  onSelectionChange: (selection: ExpensesMonthSelection) => void;
}) {
  const [gastos, setGastos] = useState<Gasto[]>([]);
  const [loading, setLoading] = useState(true);
  const [showForm, setShowForm] = useState(false);
  const [editingId, setEditingId] = useState<number | null>(null);
  const [form, setForm] = useState({ date: toArgentinaCalendarDay(), description: "", amount: "", category: "", notes: "" });
  const [saving, setSaving] = useState(false);
  // Gasto guardado con fecha fuera del mes visible: no desaparece sin
  // explicación — se avisa dónde quedó y se ofrece ir a ese mes.
  const [savedElsewhere, setSavedElsewhere] = useState<{ month: string; label: string; edited: boolean } | null>(null);
  const loadSeq = useRef(0);

  const fmt = (v: number) => formatCurrency(v);

  async function load(target: ExpensesMonthSelection = selection) {
    const seq = ++loadSeq.current;
    setLoading(true);
    try {
      const data = await api.get(buildExpensesListUrl(target)) as Gasto[];
      // Una carga más nueva (otro mes) ya empezó: no pisar su resultado.
      if (seq !== loadSeq.current) return;
      setGastos(Array.isArray(data) ? data : []);
    } catch {
      if (seq === loadSeq.current) toast.error("Error cargando gastos");
    } finally {
      if (seq === loadSeq.current) setLoading(false);
    }
  }

  useEffect(() => {
    setSavedElsewhere(null);
    load(selection);
  }, [selection]);

  function openNew() {
    setEditingId(null);
    setForm({ date: toArgentinaCalendarDay(), description: "", amount: "", category: "", notes: "" });
    setShowForm(true);
  }

  function openEdit(g: Gasto) {
    setEditingId(g.id);
    setForm({ date: g.date, description: g.description, amount: String(g.amount), category: g.category || "", notes: g.notes || "" });
    setShowForm(true);
  }

  async function handleSave() {
    if (!form.description.trim()) return toast.error("Ingresá una descripción");
    if (!form.amount || isNaN(Number(form.amount)) || Number(form.amount) <= 0) return toast.error("Monto inválido");
    setSaving(true);
    try {
      const payload = { date: form.date, description: form.description.trim(), amount: Number(form.amount), category: form.category.trim() || null, notes: form.notes.trim() || null };
      if (editingId) {
        await api.put(`/api/cash/expenses/${editingId}`, payload);
      } else {
        await api.post("/api/cash/expenses", payload);
      }
      const outside = describeSavedOutsideSelection(payload.date, selection);
      setSavedElsewhere(outside ? { ...outside, edited: !!editingId } : null);
      toast.success(outside
        ? `${editingId ? "Gasto actualizado" : "Gasto registrado"} — guardado en ${outside.label}`
        : (editingId ? "Gasto actualizado" : "Gasto registrado"));
      setShowForm(false);
      await load();
    } catch { toast.error("Error guardando gasto"); }
    finally { setSaving(false); }
  }

  async function handleDelete(id: number) {
    if (!confirm("¿Anular este gasto?")) return;
    try {
      await api.delete(`/api/cash/expenses/${id}`);
      toast.success("Gasto anulado");
      await load();
    } catch (e: any) { toast.error(e?.message || "Error al anular el gasto"); }
  }

  // Total = suma de exactamente las filas listadas (todas las del mes o del
  // histórico: el endpoint no pagina).
  const totalCents = sumExpensesCents(gastos);

  return (
    <div className="space-y-4">
      {/* Header */}
      <div className="flex items-center justify-between gap-3">
        <div>
          <h2 className="text-white font-semibold text-base">Gastos registrados</h2>
          <p className="text-gray-400 text-xs mt-0.5">Gastos operativos registrados</p>
        </div>
        <button onClick={openNew} className="flex items-center gap-2 px-4 py-2 bg-orange-600 hover:bg-orange-500 text-white rounded-lg text-sm font-medium transition-colors shrink-0">
          <Plus size={15} /> Nuevo gasto
        </button>
      </div>

      <GastosMonthSelector selection={selection} onChange={onSelectionChange} />

      {/* Resumen total (del mes seleccionado o histórico) */}
      {!loading && (
        <div data-testid="gastos-total" className="bg-orange-500/10 border border-orange-500/30 rounded-xl p-4 flex items-center justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-9 h-9 rounded-lg bg-orange-500/20 flex items-center justify-center shrink-0">
              <ShoppingCart size={18} className="text-orange-400" />
            </div>
            <div className="min-w-0">
              <p className="text-xs text-gray-400">{expensesTotalLabel(selection)}</p>
              <p className="text-lg font-bold text-orange-400">{fmt(totalCents / 100)}</p>
            </div>
          </div>
          <p className="text-xs text-gray-500 shrink-0">{gastos.length} {gastos.length === 1 ? "registro" : "registros"}</p>
        </div>
      )}

      {savedElsewhere && (
        <div data-testid="gastos-saved-elsewhere" role="status"
          className="bg-blue-500/10 border border-blue-500/30 rounded-xl px-4 py-3 flex flex-wrap items-center gap-3">
          <Info size={16} className="text-blue-400 shrink-0" />
          <p className="text-sm text-blue-100 flex-1 min-w-[12rem]">
            {savedElsewhere.edited ? "Gasto actualizado. " : "Gasto registrado. "}
            Guardado en <span className="font-semibold">{savedElsewhere.label}</span>, por eso no aparece en este mes.
          </p>
          <button type="button" onClick={() => onSelectionChange(savedElsewhere.month)}
            className="px-3 py-1.5 rounded-lg bg-blue-600 hover:bg-blue-500 text-white text-sm font-medium transition-colors">
            Ir a {savedElsewhere.label}
          </button>
          <button type="button" aria-label="Cerrar aviso" onClick={() => setSavedElsewhere(null)}
            className="p-1.5 rounded-lg text-blue-200/70 hover:text-white hover:bg-white/10 transition-colors">
            <X size={14} />
          </button>
        </div>
      )}

      {/* Form inline */}
      {showForm && (
        <div className="bg-white/5 border border-white/10 rounded-xl p-5 space-y-4">
          <h3 className="text-white font-semibold text-sm">{editingId ? "Editar gasto" : "Nuevo gasto"}</h3>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="text-xs text-gray-400 mb-1 block">Fecha *</label>
              <input type="date" value={form.date} onChange={e => setForm(p => ({ ...p, date: e.target.value }))}
                className="w-full bg-white/5 border border-white/10 rounded-lg px-3 py-2 text-sm text-white focus:outline-none focus:border-blue-500/50" />
            </div>
            <div>
              <label className="text-xs text-gray-400 mb-1 block">Monto *</label>
              <input type="number" value={form.amount} onChange={e => setForm(p => ({ ...p, amount: e.target.value }))}
                placeholder="0.00" min="0" step="0.01"
                className="w-full bg-white/5 border border-white/10 rounded-lg px-3 py-2 text-sm text-white focus:outline-none focus:border-blue-500/50" />
            </div>
            <div className="sm:col-span-2">
              <label className="text-xs text-gray-400 mb-1 block">Descripción *</label>
              <input type="text" value={form.description} onChange={e => setForm(p => ({ ...p, description: e.target.value }))}
                placeholder="Ej: Papelería, servicios, comisión banco..."
                className="w-full bg-white/5 border border-white/10 rounded-lg px-3 py-2 text-sm text-white focus:outline-none focus:border-blue-500/50" />
            </div>
            <div>
              <label className="text-xs text-gray-400 mb-1 block">Categoría (opcional)</label>
              <input type="text" value={form.category} onChange={e => setForm(p => ({ ...p, category: e.target.value }))}
                placeholder="Ej: Administrativo, Impuestos..."
                className="w-full bg-white/5 border border-white/10 rounded-lg px-3 py-2 text-sm text-white focus:outline-none focus:border-blue-500/50" />
            </div>
            <div>
              <label className="text-xs text-gray-400 mb-1 block">Notas (opcional)</label>
              <input type="text" value={form.notes} onChange={e => setForm(p => ({ ...p, notes: e.target.value }))}
                placeholder="Detalle adicional..."
                className="w-full bg-white/5 border border-white/10 rounded-lg px-3 py-2 text-sm text-white focus:outline-none focus:border-blue-500/50" />
            </div>
          </div>
          <div className="flex gap-2 pt-1">
            <button onClick={handleSave} disabled={saving}
              className="flex items-center gap-2 px-4 py-2 bg-blue-600 hover:bg-blue-500 text-white rounded-lg text-sm font-medium transition-colors disabled:opacity-50">
              <Save size={14} /> {saving ? "Guardando..." : "Guardar"}
            </button>
            <button onClick={() => setShowForm(false)}
              className="px-4 py-2 bg-white/5 hover:bg-white/10 text-white/60 rounded-lg text-sm transition-colors">
              Cancelar
            </button>
          </div>
        </div>
      )}

      {/* Lista */}
      {loading ? (
        <div className="text-center py-12 text-gray-500 text-sm">Cargando...</div>
      ) : gastos.length === 0 ? (
        <div className="text-center py-16">
          <ShoppingCart size={32} className="mx-auto text-gray-600 mb-3" />
          <p className="text-gray-400 text-sm font-medium">{expensesEmptyLabel(selection)}</p>
          <p className="text-gray-600 text-xs mt-1">Los gastos se descuentan del saldo en caja</p>
        </div>
      ) : (
        <div className="space-y-2">
          {gastos.map(g => (
            <div key={g.id} className="bg-white/5 border border-white/10 rounded-xl px-4 py-3 flex items-center gap-3">
              <div className="w-8 h-8 rounded-lg bg-orange-500/15 flex items-center justify-center shrink-0">
                <ShoppingCart size={14} className="text-orange-400" />
              </div>
              <div className="flex-1 min-w-0">
                <div className="flex items-center gap-2 flex-wrap">
                  <p className="text-sm font-medium text-white truncate">{g.description}</p>
                  {g.category && (
                    <span className="px-2 py-0.5 text-xs rounded-full bg-white/5 text-gray-400 border border-white/10">{g.category}</span>
                  )}
                </div>
                <div className="flex items-center gap-2 mt-0.5">
                  <p className="text-xs text-gray-500">{g.date}</p>
                  {g.notes && <p className="text-xs text-gray-600 truncate">— {g.notes}</p>}
                </div>
              </div>
              <p className="text-base font-bold text-orange-400 shrink-0">{fmt(g.amount)}</p>
              <div className="flex items-center gap-1 shrink-0">
                <button onClick={() => openEdit(g)} className="p-1.5 rounded-lg hover:bg-white/10 text-gray-400 hover:text-blue-400 transition-colors">
                  <Edit2 size={13} />
                </button>
                <button onClick={() => handleDelete(g.id)} className="p-1.5 rounded-lg hover:bg-red-500/10 text-gray-400 hover:text-red-400 transition-colors">
                  <Trash2 size={13} />
                </button>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

// ─── Contenedor principal con tabs ───────────────────────────────────────────
type CobranzasTabKey = "cobranzas" | "lote" | "rendiciones" | "adeudados" | "transferencias" | "gastos";

export default function Cobranzas() {
  const { user } = useAuth();
  // Solo la pestaña Gastos vive en la URL (?tab=gastos&gastosMes=YYYY-MM|all)
  // para que recarga y atrás/adelante conserven el mes; las demás pestañas
  // siguen siendo estado local, como antes.
  const search = useSearch();
  const [, navigate] = useLocation();
  const gastosInUrl = isGastosTabInSearch(search);
  const gastosMonth = resolveGastosMonthFromSearch(search, shiftArgentinaMonth(0));
  const [tab, setTabState] = useState<CobranzasTabKey>(gastosInUrl ? "gastos" : "cobranzas");

  useEffect(() => {
    if (gastosInUrl) setTabState("gastos");
    else setTabState(t => (t === "gastos" ? "cobranzas" : t));
  }, [gastosInUrl]);

  // ?gastosMes ausente o inválido → mes actual de Argentina, reescrito sin
  // sumar una entrada al historial.
  useEffect(() => {
    if (gastosInUrl && !gastosMonth.isCanonical) navigate(buildGastosPath(gastosMonth.selection), { replace: true });
  }, [gastosInUrl, gastosMonth.isCanonical, gastosMonth.selection]);

  function setTab(key: CobranzasTabKey) {
    setTabState(key);
    if (key === "gastos") {
      if (!gastosInUrl) navigate(buildGastosPath(shiftArgentinaMonth(0)), { replace: true });
    } else if (gastosInUrl) {
      navigate("/cobranzas", { replace: true });
    }
  }

  return (
    <AppLayout>
      <div className="p-4 lg:p-8 space-y-6">
        {/* Header */}
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <div>
            <h1 className="text-xl lg:text-2xl font-bold text-white" style={{ fontFamily: "Syne, sans-serif" }}>Cobranzas y Rendiciones</h1>
            <p className="text-gray-400 text-sm mt-1">Imputación de cobros y gestión de rendiciones a compañías</p>
          </div>
        </div>

        {/* Tabs */}
        <div className="flex flex-wrap gap-1 bg-white/5 border border-white/10 rounded-lg p-1 w-fit">
          {[
            { key: "cobranzas", label: "Cobranzas", icon: DollarSign },
            { key: "lote", label: "Cuotas pendientes", icon: Layers },
            { key: "transferencias", label: "Transf. Compañía", icon: Building2 },
            { key: "rendiciones", label: "Rendiciones", icon: ReceiptText },
            { key: "adeudados", label: "Adeudados", icon: AlertCircle },
            { key: "gastos", label: "Gastos", icon: ShoppingCart },
          ].filter(t => t.key !== "transferencias" || user?.role === "admin")
          .map(({ key, label, icon: Icon }) => (
            <button key={key} onClick={() => setTab(key as any)}
              className={cn("flex items-center gap-2 px-4 py-2 rounded-md text-sm font-medium transition-all",
                tab === key ? "bg-blue-600 text-white" : "text-white/40 hover:text-white")}>
              <Icon size={15} />
              {label}
            </button>
          ))}
        </div>

        {/* Contenido del tab */}
        {tab === "cobranzas" && <CobranzasTab />}
        {tab === "lote" && <PendingInstallmentsBatchTab />}
        {tab === "transferencias" && <TransferenciasTab />}
        {tab === "rendiciones" && <RendicionesTab />}
        {tab === "adeudados" && <AdeudadosTab />}
        {tab === "gastos" && (
          <GastosTab selection={gastosMonth.selection} onSelectionChange={s => navigate(buildGastosPath(s))} />
        )}
      </div>
    </AppLayout>
  );
}

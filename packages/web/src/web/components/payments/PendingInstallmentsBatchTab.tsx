import { useEffect, useState } from "react";
import { api } from "@/lib/api";
import { toast } from "sonner";
import {
  Search, Loader2, X, Plus, Trash2, ReceiptText, Layers, RefreshCw, Info, ChevronDown, ShoppingCart, FileEdit, Users,
  Pencil, Ban, AlertTriangle, Wallet, UserCheck,
} from "lucide-react";
import { cn, formatCurrency, formatCurrencyCents } from "@/lib/utils";
import { toArgentinaCalendarDay } from "../../../lib/dates/argentina-date";
import {
  buildPendingForPaymentQuery, looksLikeIsoDate, parseCollectableInstallmentIds, resolveCartCollectability,
  type CollectableCheckState,
} from "@/lib/collectable-installments";
import {
  type PendingInstallmentForPayment, type BatchSplitFormRow, type PaymentBatchSummary,
  type PaymentBatchDetail, type BatchCartItem, type ManualPaymentFormState,
  type PaymentBatchCancelCheckResponse, type BatchEditFormState, type BatchDifferenceResolutionFormState,
  summarizeCartInsureds, calculateCartTotal, getInstallmentRowState, addInstallmentToCart, removeFromCart,
  cartItemKey, emptyManualPaymentForm, validateManualPaymentForm, addManualPaymentToCart,
  estimateProntoPagoSurchargeCents, calculateBatchTargetAmountCents,
  createBatchSplitRow, addBatchSplitRow, removeBatchSplitRow, updateBatchSplitRow,
  syncSingleBatchSplitAmount, addCheckToSplit, removeCheckFromSplit, updateCheckInSplit,
  validateBatchSplitsForm, computeSplitTotals, groupSplitsByMethod,
  isBatchSubmitDisabled, buildPaymentBatchPayload, normalizeBatchSubmitError,
  isManualBatchDetailItem,
  canShowCancelButton, canShowEditButton, describeBatchCancelImpact, isCancelConfirmationValid,
  isBatchTrulyCancellable, combinedCancelBlockingReasons,
  buildBatchCancelPayload, emptyBatchEditForm, validateBatchEditForm, buildBatchPatchPayload, BATCH_CORRECTION_HINT,
  calculateBatchReceivedAppliedDifference, emptyBatchDifferenceResolutionForm,
  buildAccountDifferenceResolutionPayload, receivedCentsOf, summarizeBatchResolution,
  syncChequeSplitAmounts, isRoundingAdjustmentEligible, buildRoundingAdjustmentPayload,
  validateBatchDifferenceResolutionWithRounding,
  type CashPeriodCandidateForCart, addCashPeriodToCart, getCashPeriodRowState, cartCashPeriodItem,
  buildBatchReceiptRows, upcomingPolicyStartDateOf,
} from "@/lib/payment-batch-form";
import { buildCashPeriodSearchQuery, cashPeriodCandidateLabel } from "@/lib/cash-period-payment-form";
import {
  type TitularFormState, type AccountHolderOption, type AccountHolderBalance,
  emptyTitularFormState, selectAccountHolder, clearAccountHolder, setDebtAuthorized,
  parseNonNegativeCentsInput, validateTitularEconomicFields, computeTitularPreview, buildTitularPayloadInput,
  computeTitularEconomicFingerprint, generateIdempotencyKey, buildTitularSummaryLines,
  isRebalanceableSingleSplit, rebalanceSingleSplitForCredit,
  hasNoRealMoneyRows, ZERO_REAL_MONEY_ROUNDING_MESSAGE, computeBatchAccountSummary,
  MAX_ROUNDING_ADJUSTMENT_CENTS,
} from "@/lib/payment-batch-titular-form";
import { summarizeTitularBatchFunding, buildTitularBatchFundingLines } from "../../lib/payment-batch-titular-detail";
import { CheckSubForm } from "./CheckSubForm";
import {
  type CollectablePolicyOption, type PolicySelectorState, type CartPolicyCheckState,
  buildCollectablePoliciesQuery, parseCollectablePoliciesResponse, parseCollectablePolicyIds, policySelectorKey,
  isPolicySelectorReady, groupPolicySelectorOptions, resolveCartPolicyCollectability, POLICY_SELECTOR_ERROR_MESSAGE,
  upcomingPolicyLabel,
} from "@/lib/payment-policy-selector";

const METHOD_LABELS: Record<string, string> = {
  efectivo: "Efectivo",
  transferencia: "Transf. cuenta propia",
  cheque: "Cheque",
  link_pago: "Link de Pago",
  transferencia_compania: "Transf. a Compañía",
};
const PAYMENT_METHODS = ["efectivo", "transferencia", "cheque", "link_pago", "transferencia_compania"];

type PolicyOption = CollectablePolicyOption;

function fmtDate(iso: string): string {
  if (!iso) return "—";
  const [y, m, d] = iso.split("-");
  return `${d}/${m}/${y}`;
}

/** Asegurado/pagador de un ítem de carrito, para mostrar en cada fila. */
function cartItemInsuredLabel(item: BatchCartItem): string {
  if (item.insuredId != null) return item.insuredName!;
  if (item.kind === "manual_payment" && item.manualPayer) return item.manualPayer;
  return "—";
}

function cartItemLabel(item: BatchCartItem): string {
  if (item.kind === "installment") return `Cuota #${item.installmentNumber} — ${item.policyNumber}`;
  if (item.kind === "cash_period") return `Contado ${cashPeriodCandidateLabel(item)} — ${item.policyNumber}`;
  if (item.kind === "policy_manual_payment") return `Cobro manual — ${item.policyNumber}`;
  const parts = [item.manualPayer, item.manualPolicyNumber].filter(Boolean);
  return `Cobro manual — ${parts.length > 0 ? parts.join(" / ") : "imputación libre"}`;
}

/** Pista visual discreta cuando el ítem es una accesoria de Accidentes de
 * Pasajeros vinculada por parentPolicyId (ver lib/payments/policy-economic-group.ts)
 * — nunca fusiona la fila con la de su principal, solo la identifica. */
function cartItemAccessoryHint(item: BatchCartItem): string | null {
  if (item.kind === "installment" || item.kind === "policy_manual_payment") {
    return item.parentPolicyNumber ? ` · Accesoria de póliza ${item.parentPolicyNumber}` : null;
  }
  return null;
}

/** " · Próxima — inicia DD/MM/AAAA" si la cuota es de la próxima póliza (todavía sin iniciar). */
function upcomingHint(item: BatchCartItem): string {
  return item.kind === "installment" && item.upcomingPolicyStartDate ? ` · ${upcomingPolicyLabel(item.upcomingPolicyStartDate)}` : "";
}

function cartItemSubtitle(item: BatchCartItem): string {
  const hint = cartItemAccessoryHint(item) ?? "";
  if (item.kind === "installment") return `${item.companyName} · vence ${fmtDate(item.dueDate)}${hint}${upcomingHint(item)}`;
  if (item.kind === "cash_period") {
    return `${item.companyName} · cancela ${item.installmentCount} cuota${item.installmentCount === 1 ? "" : "s"} ` +
      `(nominal ${formatCurrency(item.nominalAmount)}, descuento ${formatCurrency(item.nominalAmount - item.amount)})`;
  }
  if (item.kind === "policy_manual_payment") return `${item.companyName}${item.description ? ` · ${item.description}` : ""}${hint}`;
  const company = item.manualCompany ? `Compañía: ${item.manualCompany}` : "Sin compañía";
  return `${company}${item.description ? ` · ${item.description}` : ""}`;
}

// ─── Tab principal: buscador + carrito + acciones ───────────────────────────
// Un lote es una operación de cobro, no un asegurado: el carrito acepta
// libremente cuotas, cobros con póliza real y cobros completamente
// manuales de distintos integrantes de una misma familia (o directamente
// sin ningún asegurado real) — no existe ningún "Cliente del lote" que
// fijar de antemano.

export function PendingInstallmentsBatchTab() {
  const [cart, setCart] = useState<BatchCartItem[]>([]);
  const [search, setSearch] = useState("");
  const [companyId, setCompanyId] = useState("");
  const [pending, setPending] = useState<PendingInstallmentForPayment[]>([]);
  const [loadingPending, setLoadingPending] = useState(false);
  // Contados por período con importe cargado para los mismos filtros
  // (GET /policies/cash-period-search, fecha de hoy) — Migración 0037. El
  // modal de confirmación los revalida con la fecha de pago real.
  const [cashCandidates, setCashCandidates] = useState<CashPeriodCandidateForCart[]>([]);

  // "Vincular a una póliza existente" del cobro manual: SOLO pólizas en
  // posición cobrable (GET /policies/collectable-for-payment), con la fecha
  // de HOY — igual que la lista de cuotas de este tab. La fecha real se elige
  // en el modal de confirmación, que revalida cada cobro manual con póliza
  // para esa fecha. Fail closed: sin lista OK no se ofrece ninguna póliza.
  const [manualPolicySelector, setManualPolicySelector] = useState<PolicySelectorState | null>(null);
  const [manualPolicySelectorRetry, setManualPolicySelectorRetry] = useState(0);
  const [manualPolicySelectorDate] = useState(() => toArgentinaCalendarDay());
  const manualPolicySelectorCurrentKey = policySelectorKey(manualPolicySelectorDate);
  const policies: PolicyOption[] = manualPolicySelector?.options ?? [];
  const [showManualForm, setShowManualForm] = useState(false);
  const [manualForm, setManualForm] = useState<ManualPaymentFormState>(emptyManualPaymentForm());
  const [manualPolicySearch, setManualPolicySearch] = useState("");
  const [manualPolicyOpen, setManualPolicyOpen] = useState(false);

  const [showBatchModal, setShowBatchModal] = useState(false);
  const [receipt, setReceipt] = useState<PaymentBatchDetail | null>(null);
  const [recentBatches, setRecentBatches] = useState<PaymentBatchSummary[]>([]);
  const [loadingRecent, setLoadingRecent] = useState(true);
  const [pendingBatchId, setPendingBatchId] = useState<number | null>(null); // creado pero sin poder refrescar/leer detalle

  // Edición administrativa (solo fecha/notas) y anulación de un lote ya
  // confirmado — ambos accesibles desde el comprobante y desde el listado de
  // lotes recientes.
  const [editingBatchId, setEditingBatchId] = useState<number | null>(null);
  const [cancellingBatchId, setCancellingBatchId] = useState<number | null>(null);

  const cartTotal = calculateCartTotal(cart);
  const surchargeEstimateCents = estimateProntoPagoSurchargeCents(cart);
  const cartInsuredSummary = summarizeCartInsureds(cart);
  const shouldSearch = search.trim() !== "" || companyId !== "";

  async function loadPending() {
    setLoadingPending(true);
    try {
      const params = new URLSearchParams();
      if (search) params.set("search", search);
      if (companyId) params.set("companyId", companyId);
      const qs = params.toString();
      const data = await api.get(`/api/installments/pending-for-payment${qs ? `?${qs}` : ""}`);
      setPending(data);
    } catch {
      toast.error("No se pudieron cargar las cuotas pendientes.");
    } finally {
      setLoadingPending(false);
    }
    // No bloqueante: si falla, simplemente no se ofrece el contado.
    try {
      const params = new URLSearchParams();
      if (search) params.set("search", search);
      if (companyId) params.set("companyId", companyId);
      const rows = await api.get(`/api/policies/cash-period-search?${params.toString()}`);
      setCashCandidates(Array.isArray(rows) ? rows.filter((r: CashPeriodCandidateForCart) => r.eligible) : []);
    } catch {
      setCashCandidates([]);
    }
  }

  function addCashPeriod(candidate: CashPeriodCandidateForCart) {
    const result = addCashPeriodToCart(cart, candidate);
    if (result.error) { toast.error(result.error); return; }
    setCart(result.cart);
  }

  async function loadRecentBatches() {
    setLoadingRecent(true);
    try {
      const data = await api.get("/api/payment-batches?limit=10");
      setRecentBatches(data);
    } catch {
      // no bloqueante — el listado reciente es informativo
    } finally {
      setLoadingRecent(false);
    }
  }

  useEffect(() => {
    if (!shouldSearch) { setPending([]); setCashCandidates([]); return; }
    loadPending();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [search, companyId]);

  useEffect(() => { loadRecentBatches(); }, []);
  useEffect(() => {
    let cancelled = false;
    const key = policySelectorKey(manualPolicySelectorDate);
    setManualPolicySelector((prev) => ({ status: "loading", key, options: prev?.options ?? [] }));
    api.get(buildCollectablePoliciesQuery({ paymentDate: manualPolicySelectorDate }))
      .then((data: unknown) => {
        if (cancelled) return;
        const options = parseCollectablePoliciesResponse(data);
        setManualPolicySelector(options ? { status: "ok", key, options } : { status: "error", key, options: [] });
      })
      .catch(() => { if (!cancelled) setManualPolicySelector({ status: "error", key, options: [] }); });
    return () => { cancelled = true; };
  }, [manualPolicySelectorDate, manualPolicySelectorRetry]);

  function addInstallment(item: PendingInstallmentForPayment) {
    const result = addInstallmentToCart(cart, item);
    if (result.error) { toast.error(result.error); return; }
    setCart(result.cart);
  }

  function removeItem(key: string) {
    setCart((prev) => removeFromCart(prev, key));
  }

  function clearCart() {
    setCart([]);
  }

  function selectManualPolicy(p: PolicyOption) {
    setManualForm((f) => ({
      ...f,
      policyId: String(p.policy.id),
      policyNumber: p.policy.policyNumber,
      policyStatus: p.policy.status,
      policyInsuredId: String(p.insured?.id ?? p.policy.insuredId ?? ""),
      policyInsuredName: p.insured?.name ?? "",
      policyCompanyId: String(p.company?.id ?? ""),
      policyCompanyName: p.company?.name ?? "",
    }));
    setManualPolicyOpen(false);
    setManualPolicySearch("");
  }

  function addManualPayment() {
    const result = addManualPaymentToCart(cart, manualForm);
    if (result.error) { toast.error(result.error); return; }
    setCart(result.cart);
    setManualForm(emptyManualPaymentForm());
    setShowManualForm(false);
  }

  const manualValidation = validateManualPaymentForm(manualForm);
  const manualPolicySelectorReady = isPolicySelectorReady(manualPolicySelector, manualPolicySelectorCurrentKey);
  const manualPolicyEntries = manualPolicySelectorReady ? groupPolicySelectorOptions(policies, manualPolicySearch) : [];

  async function openReceipt(batchId: number) {
    try {
      const detail = await api.get(`/api/payment-batches/${batchId}`);
      setReceipt(detail);
      setPendingBatchId(null);
    } catch {
      toast.error("No se pudo abrir el comprobante. El cobro ya fue creado (id " + batchId + ").");
      setPendingBatchId(batchId);
    }
  }

  async function handleBatchCreated(batchId: number) {
    setShowBatchModal(false);
    clearCart();
    let refreshFailed = false;
    try {
      await loadPending();
    } catch { refreshFailed = true; }
    try {
      await loadRecentBatches();
    } catch { refreshFailed = true; }
    await openReceipt(batchId);
    if (refreshFailed) {
      toast.error("El cobro fue creado, pero no se pudo actualizar la pantalla. Podés recargar manualmente.");
    } else {
      toast.success("Cobro por lote registrado correctamente.");
    }
  }

  return (
    <div className="space-y-6">
      {/* Búsqueda de cuotas existentes */}
      <div className="bg-white/5 border border-white/10 rounded-xl p-5 space-y-3">
        <div className="flex items-center gap-2">
          <Search className="w-4 h-4 text-white/40" />
          <h3 className="text-sm font-semibold text-white">Buscar cuotas para agregar al lote</h3>
        </div>
        <div className="flex flex-col sm:flex-row gap-3">
          <div className="relative flex-1">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-white/30" />
            <input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Buscar por asegurado o póliza..."
              className="w-full pl-10 pr-3 py-2 bg-white/5 border border-white/10 rounded-lg text-white text-sm placeholder-white/30 outline-none focus:border-blue-500"
            />
          </div>
          <input
            value={companyId}
            onChange={(e) => setCompanyId(e.target.value.replace(/\D/g, ""))}
            placeholder="ID compañía (opcional)"
            className="sm:w-56 px-3 py-2 bg-white/5 border border-white/10 rounded-lg text-white text-sm placeholder-white/30 outline-none focus:border-blue-500"
          />
          <button onClick={loadPending} disabled={!shouldSearch} className="px-3 py-2 bg-white/5 border border-white/10 rounded-lg text-white/60 hover:text-white transition-all disabled:opacity-30 disabled:cursor-not-allowed">
            <RefreshCw className="w-4 h-4" />
          </button>
        </div>

        <p className="text-xs text-white/30 flex items-center gap-1.5">
          <Info className="w-3.5 h-3.5" /> Podés agregar cuotas de distintos asegurados, pólizas y compañías al mismo lote.
        </p>

        {!shouldSearch ? (
          <div className="p-8 text-center text-white/40 text-sm">
            Buscá por asegurado, póliza o compañía para ver cuotas cobrables.
          </div>
        ) : (
          <div className="border border-white/10 rounded-xl overflow-x-auto">
            {loadingPending ? (
              <div className="p-8 text-center text-white/40 flex items-center justify-center gap-2">
                <Loader2 className="w-4 h-4 animate-spin" /> Buscando cuotas...
              </div>
            ) : pending.length === 0 ? (
              <div className="p-8 text-center text-white/40">No hay cuotas cobrables con estos filtros.</div>
            ) : (
              <table className="w-full text-sm min-w-[820px]">
                <thead>
                  <tr className="text-xs text-white/40 border-b border-white/10">
                    <th className="text-left px-3 py-2.5 font-medium">Asegurado</th>
                    <th className="text-left px-3 py-2.5 font-medium">Póliza</th>
                    <th className="text-left px-3 py-2.5 font-medium">Compañía</th>
                    <th className="text-left px-3 py-2.5 font-medium">Cuota</th>
                    <th className="text-left px-3 py-2.5 font-medium">Vencimiento</th>
                    <th className="text-right px-3 py-2.5 font-medium">Importe</th>
                    <th className="w-32 px-3 py-2.5"></th>
                  </tr>
                </thead>
                <tbody>
                  {pending.map((item) => {
                    const state = getInstallmentRowState(item, cart);
                    return (
                      <tr
                        key={item.installmentId}
                        title={state.reason ?? undefined}
                        className={cn("border-b border-white/5 last:border-0", !state.addable && "opacity-40")}
                      >
                        <td className="px-3 py-2.5 text-white">{item.insuredName}</td>
                        <td className="px-3 py-2.5 text-white/70 font-mono text-xs">
                          {item.policyNumber}
                          {item.parentPolicyNumber && (
                            <span className="block text-[10px] text-white/40 font-sans normal-case">
                              Accesoria de póliza {item.parentPolicyNumber}
                            </span>
                          )}
                          {upcomingPolicyStartDateOf(item) && (
                            <span className="block text-[10px] text-amber-300 font-sans normal-case" data-testid={`upcoming-policy-${item.installmentId}`}>
                              {upcomingPolicyLabel(upcomingPolicyStartDateOf(item))}
                            </span>
                          )}
                        </td>
                        <td className="px-3 py-2.5 text-white/70">{item.companyName}</td>
                        <td className="px-3 py-2.5 text-white/50 font-mono text-xs">#{item.installmentNumber}</td>
                        <td className="px-3 py-2.5 text-white/70">{fmtDate(item.dueDate)}</td>
                        <td className="px-3 py-2.5 text-right text-white font-mono">{formatCurrency(item.amount)}</td>
                        <td className="px-3 py-2.5 text-right">
                          <button
                            onClick={() => addInstallment(item)}
                            disabled={!state.addable}
                            className="flex items-center gap-1 px-2.5 py-1 bg-blue-600/80 hover:bg-blue-500 disabled:opacity-40 disabled:cursor-not-allowed text-white text-xs rounded-lg transition-all ml-auto"
                          >
                            <Plus className="w-3 h-3" /> Agregar
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
          </div>
        )}

        {shouldSearch && cashCandidates.length > 0 && (
          <div className="border border-emerald-500/20 rounded-xl overflow-x-auto" data-testid="batch-cash-period-candidates">
            <p className="px-3 pt-2.5 text-xs text-emerald-300 font-medium">Contado por período disponible</p>
            <p className="px-3 pb-2 text-[11px] text-white/40">
              Cobra el período completo por su importe de contado: cancela todas sus cuotas (no se agregan sueltas). Un contado por lote.
            </p>
            <table className="w-full text-sm min-w-[820px]">
              <tbody>
                {cashCandidates.map((cand) => {
                  const state = getCashPeriodRowState(cand, cart);
                  return (
                    <tr key={`${cand.policyId}-${cand.rebillingId ?? "emision"}`} title={state.reason ?? undefined}
                      className={cn("border-t border-white/5", !state.addable && "opacity-40")}>
                      <td className="px-3 py-2.5 text-white">{cand.insuredName}</td>
                      <td className="px-3 py-2.5 text-white/70 font-mono text-xs">{cand.policyNumber}</td>
                      <td className="px-3 py-2.5 text-white/70">{cand.companyName}</td>
                      <td className="px-3 py-2.5 text-white/50 text-xs">
                        {cashPeriodCandidateLabel(cand)} · {cand.installmentCount} cuota{cand.installmentCount === 1 ? "" : "s"} · nominal {formatCurrency(cand.nominalAmountCents / 100)}
                      </td>
                      <td className="px-3 py-2.5 text-right text-white font-mono">{formatCurrency((cand.cashPaymentAmountCents ?? 0) / 100)}</td>
                      <td className="px-3 py-2.5 text-right w-40">
                        <button onClick={() => addCashPeriod(cand)} disabled={!state.addable}
                          className="flex items-center gap-1 px-2.5 py-1 bg-emerald-600/80 hover:bg-emerald-500 disabled:opacity-40 disabled:cursor-not-allowed text-white text-xs rounded-lg transition-all ml-auto">
                          <Plus className="w-3 h-3" /> Agregar contado
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Agregar cobro manual */}
      <div className="bg-white/5 border border-white/10 rounded-xl p-5 space-y-3">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <FileEdit className="w-4 h-4 text-white/40" />
            <h3 className="text-sm font-semibold text-white">Cobro manual</h3>
          </div>
          <button
            onClick={() => setShowManualForm((v) => !v)}
            className="flex items-center gap-1.5 text-xs text-blue-400 hover:text-blue-300"
          >
            <Plus className="w-3.5 h-3.5" /> {showManualForm ? "Cancelar" : "Agregar cobro manual"}
          </button>
        </div>

        {showManualForm && (
          <div className="space-y-3 p-3 bg-white/5 border border-white/10 rounded-lg">
            <p className="text-xs text-white/40">
              Cobro real sin cuota puntual (ej. una cuota faltante que se cobra igual, o un pago cuya póliza no está
              cargada o está mal cargada). No crea ninguna cuota nueva ni queda registrado como deuda. Podés cargarlo
              aunque el carrito esté vacío y sin elegir ningún cliente de antemano.
            </p>

            <label className="flex items-center gap-2 text-xs text-white/60">
              <input type="checkbox" checked={manualForm.linkPolicy}
                onChange={(e) => setManualForm((f) => ({ ...f, linkPolicy: e.target.checked }))}
                className="accent-blue-600" />
              Vincular a una póliza existente (opcional)
            </label>

            {manualForm.linkPolicy ? (
              <div>
                <label className="block text-xs text-white/50 mb-1">Póliza *</label>
                <div className="relative">
                  <button type="button" onClick={() => setManualPolicyOpen(!manualPolicyOpen)}
                    className="w-full flex items-center justify-between px-3 py-2 bg-white/5 border border-white/10 rounded-lg text-sm text-left">
                    <span className={manualForm.policyId ? "text-white" : "text-white/40"}>
                      {manualForm.policyId ? `${manualForm.policyNumber} — ${manualForm.policyInsuredName}` : "Seleccionar póliza..."}
                    </span>
                    <ChevronDown className="w-4 h-4 text-white/40" />
                  </button>
                  {manualPolicyOpen && (
                    <div className="absolute z-20 w-full mt-1 bg-[#0d1117] border border-white/10 rounded-lg shadow-xl max-h-52 overflow-y-auto">
                      <div className="p-2 border-b border-white/10">
                        <input type="text" placeholder="Buscar..." value={manualPolicySearch}
                          onChange={(e) => setManualPolicySearch(e.target.value)} autoFocus
                          className="w-full bg-white/5 border border-white/10 rounded px-3 py-1.5 text-sm text-white placeholder-white/30 outline-none" />
                      </div>
                      {manualPolicyEntries.map(({ option: p, kind, accessoryLabel, badges }) => (
                        <button key={p.policy.id} type="button" onClick={() => selectManualPolicy(p)} data-testid={`manual-policy-option-${p.policy.id}`}
                          className={cn("w-full text-left px-3 py-2 text-sm hover:bg-white/5 transition-colors", kind === "accessory" && "pl-7")}>
                          <span className="text-white">{p.policy.policyNumber}</span>
                          <span className="text-white/40 ml-2">— {p.insured?.name}</span>
                          {accessoryLabel && (
                            <span className={cn("block text-[11px]", kind === "accessory_to_review" ? "text-amber-400" : "text-white/40")}>{accessoryLabel}</span>
                          )}
                          {badges.length > 0 && <span className="block text-[11px] text-white/40">{badges.join(" · ")}</span>}
                        </button>
                      ))}
                      {manualPolicySelectorReady && manualPolicyEntries.length === 0 && <p className="text-white/40 text-sm px-3 py-2">Sin resultados</p>}
                      {!manualPolicySelectorReady && manualPolicySelector?.status !== "error" && (
                        <p className="text-white/40 text-sm px-3 py-2">Cargando pólizas disponibles…</p>
                      )}
                    </div>
                  )}
                </div>
                {manualPolicySelector?.status === "error" && (
                  <p className="text-xs text-red-400 mt-1" data-testid="manual-policy-selector-error">
                    {POLICY_SELECTOR_ERROR_MESSAGE}{" "}
                    <button type="button" onClick={() => setManualPolicySelectorRetry((n) => n + 1)} className="underline hover:text-red-300">Reintentar</button>
                  </p>
                )}
              </div>
            ) : (
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs text-white/50 mb-1">Pagador / asegurado</label>
                  <input value={manualForm.manualPayer}
                    onChange={(e) => setManualForm((f) => ({ ...f, manualPayer: e.target.value }))}
                    placeholder="Nombre completo..."
                    className="w-full px-3 py-2 bg-white/5 border border-white/10 rounded-lg text-white text-sm outline-none focus:border-blue-500" />
                </div>
                <div>
                  <label className="block text-xs text-white/50 mb-1">N° de póliza (manual)</label>
                  <input value={manualForm.manualPolicyNumber}
                    onChange={(e) => setManualForm((f) => ({ ...f, manualPolicyNumber: e.target.value }))}
                    placeholder="Ej: 12345678"
                    className="w-full px-3 py-2 bg-white/5 border border-white/10 rounded-lg text-white text-sm outline-none focus:border-blue-500" />
                </div>
                <div className="col-span-2">
                  <label className="block text-xs text-white/50 mb-1">Compañía (manual)</label>
                  <input value={manualForm.manualCompany}
                    onChange={(e) => setManualForm((f) => ({ ...f, manualCompany: e.target.value }))}
                    placeholder="Ej: MAPFRE"
                    className="w-full px-3 py-2 bg-white/5 border border-white/10 rounded-lg text-white text-sm outline-none focus:border-blue-500" />
                </div>
                <p className="col-span-2 text-[11px] text-white/30">
                  Completá al menos el pagador o el N° de póliza. Una compañía tipeada acá nunca activa el recargo
                  Pronto Pago automáticamente — solo una póliza real vinculada calificaría.
                </p>
              </div>
            )}

            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block text-xs text-white/50 mb-1">Importe *</label>
                <input type="number" value={manualForm.amount}
                  onChange={(e) => setManualForm((f) => ({ ...f, amount: e.target.value }))}
                  placeholder="0.00"
                  className="w-full px-3 py-2 bg-white/5 border border-white/10 rounded-lg text-white text-sm outline-none focus:border-blue-500" />
              </div>
              <div>
                <label className="block text-xs text-white/50 mb-1">Descripción / notas</label>
                <input value={manualForm.description}
                  onChange={(e) => setManualForm((f) => ({ ...f, description: e.target.value }))}
                  placeholder="Ej: cuota faltante importada"
                  className="w-full px-3 py-2 bg-white/5 border border-white/10 rounded-lg text-white text-sm outline-none focus:border-blue-500" />
              </div>
            </div>

            <button
              onClick={addManualPayment}
              disabled={!manualValidation.valid}
              className="flex items-center gap-1.5 px-3 py-1.5 bg-blue-600/80 hover:bg-blue-500 disabled:opacity-40 disabled:cursor-not-allowed text-white text-xs rounded-lg transition-all font-medium"
            >
              <Plus className="w-3.5 h-3.5" /> Agregar al carrito
            </button>
            {!manualValidation.valid && manualValidation.errorMessage && (manualForm.manualPayer || manualForm.manualPolicyNumber || manualForm.policyId) && (
              <p className="text-xs text-red-400">{manualValidation.errorMessage}</p>
            )}
          </div>
        )}
      </div>

      {/* Carrito */}
      <div className="bg-white/5 border border-blue-500/20 rounded-xl p-5 space-y-3">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <ShoppingCart className="w-4 h-4 text-blue-400" />
            <h3 className="text-sm font-semibold text-white">Carrito {cart.length > 0 && `(${cart.length})`}</h3>
            {cartInsuredSummary.kind === "multiple" && (
              <span className="flex items-center gap-1 text-[11px] px-1.5 py-0.5 rounded border border-purple-500/30 bg-purple-500/10 text-purple-300">
                <Users className="w-3 h-3" /> Varios asegurados
              </span>
            )}
          </div>
          {cart.length > 0 && (
            <button onClick={clearCart} className="text-xs text-white/50 hover:text-white transition-all">
              Vaciar carrito
            </button>
          )}
        </div>

        {cart.length === 0 ? (
          <p className="text-sm text-white/40 py-4 text-center">
            El carrito está vacío. Buscá una cuota o agregá un cobro manual para empezar — puede ser de cualquier
            asegurado, o incluso una imputación completamente manual sin ningún asegurado real.
          </p>
        ) : (
          <>
            <div className="space-y-1.5">
              {cart.map((item) => {
                const k = cartItemKey(item);
                return (
                  <div key={k} className="flex items-center justify-between gap-3 px-3 py-2 bg-white/5 rounded-lg text-sm">
                    <div className="min-w-0 flex-1">
                      <p className="text-white truncate">
                        {item.kind === "cash_period" && (
                          <span className="text-xs px-1.5 py-0.5 rounded border border-emerald-500/30 bg-emerald-500/10 text-emerald-400 mr-1.5">Contado</span>
                        )}
                        {item.kind !== "installment" && item.kind !== "cash_period" && (
                          <span className="text-xs px-1.5 py-0.5 rounded border border-orange-500/30 bg-orange-500/10 text-orange-400 mr-1.5">Cobro manual</span>
                        )}
                        {item.kind === "installment" || item.kind === "cash_period" ? cartItemLabel(item) : (
                          item.kind === "policy_manual_payment" ? item.policyNumber
                            : [item.manualPayer, item.manualPolicyNumber].filter(Boolean).join(" / ") || "imputación libre"
                        )}
                      </p>
                      <p className="text-xs text-white/40">{cartItemInsuredLabel(item)} · {cartItemSubtitle(item)}</p>
                    </div>
                    <span className="text-white font-mono shrink-0">{formatCurrency(item.amount)}</span>
                    <button onClick={() => removeItem(k)} className="text-white/30 hover:text-red-400 shrink-0">
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                );
              })}
            </div>

            <div className="pt-3 border-t border-white/10 space-y-1 text-sm">
              <div className="flex justify-between text-white/60">
                <span>Subtotal ({cart.length} ítem{cart.length === 1 ? "" : "s"})</span>
                <span className="font-mono">{formatCurrency(cartTotal)}</span>
              </div>
              {surchargeEstimateCents > 0 && (
                <div className="flex justify-between text-purple-400">
                  <span>Posible recargo Pronto Pago (si todos los medios son propios)</span>
                  <span className="font-mono">+{formatCurrency(surchargeEstimateCents / 100)}</span>
                </div>
              )}
              <div className="flex justify-between text-white font-semibold pt-1">
                <span>Total estimado</span>
                <span className="font-mono">{formatCurrency(cartTotal + surchargeEstimateCents / 100)}</span>
              </div>
            </div>

            <div className="flex justify-end pt-2">
              <button
                onClick={() => setShowBatchModal(true)}
                className="flex items-center gap-2 px-4 py-2 bg-blue-600 hover:bg-blue-500 text-white text-sm font-medium rounded-lg transition-all"
              >
                <Layers className="w-4 h-4" /> Cobrar en lote
              </button>
            </div>
          </>
        )}
      </div>

      {/* Lotes recientes */}
      <div className="bg-white/5 border border-white/10 rounded-xl p-5">
        <div className="flex items-center gap-2 mb-3">
          <ReceiptText className="w-4 h-4 text-white/40" />
          <h3 className="text-sm font-semibold text-white">Cobros por lote recientes</h3>
        </div>
        {loadingRecent ? (
          <p className="text-xs text-white/40">Cargando...</p>
        ) : recentBatches.length === 0 ? (
          <p className="text-xs text-white/40">Todavía no se registró ningún cobro por lote.</p>
        ) : (
          <div className="space-y-2">
            {recentBatches.map((b) => (
              <div key={b.id} className="flex items-center justify-between gap-3 px-3 py-2 bg-white/5 rounded-lg text-xs">
                <div className="flex items-center gap-3">
                  <span className="text-white/40">#{b.id}</span>
                  <span className="text-white">{b.insuredDisplay}</span>
                  <span className="text-white/40">{fmtDate(b.paymentDate)}</span>
                  <span className="text-white/40">{b.itemCount} ítem{b.itemCount === 1 ? "" : "s"}</span>
                  {b.checkCount > 0 && <span className="text-yellow-400">{b.checkCount} cheque{b.checkCount === 1 ? "" : "s"}</span>}
                  {b.status === "anulado" && (
                    <span className="text-[10px] px-1.5 py-0.5 rounded border border-red-500/30 bg-red-500/10 text-red-400">Anulado</span>
                  )}
                </div>
                <div className="flex items-center gap-3">
                  {/* Fase 2G: b.totalReceivedCents es lo APLICADO (legacy) —
                      nunca dinero real por sí solo. Mismo criterio que el
                      comprobante (Fase 2F): sin diferencia se muestra un
                      único número (comportamiento sin cambios); con
                      sobrante/faltante se agregan las 2 líneas de contexto,
                      nunca se llama "Total recibido" al aplicado. */}
                  {(() => {
                    const receivedCents = receivedCentsOf(b);
                    const difference = calculateBatchReceivedAppliedDifference(receivedCents, b.totalReceivedCents);
                    // Etapa 1B-4: con titular de cuenta la diferencia real-vs-
                    // aplicado la cubren crédito/redondeo/deuda — no es un
                    // faltante (el desglose está en el comprobante).
                    if (b.accountHolderInsuredId != null && difference.kind !== "exacto") {
                      return (
                        <div className="flex flex-col items-end leading-tight">
                          <span className="text-white font-mono">{formatCurrencyCents(b.totalReceivedCents)}</span>
                          <span className="text-white/35 font-mono text-[10px]">Aplicado · medios reales: {formatCurrencyCents(receivedCents)}</span>
                          <span className="text-blue-300 text-[10px] font-medium">Con titular de cuenta</span>
                        </div>
                      );
                    }
                    if (difference.kind === "exacto") {
                      return <span className="text-white font-mono">{formatCurrencyCents(receivedCents)}</span>;
                    }
                    const isSobrante = difference.kind === "saldo_a_favor";
                    return (
                      <div className="flex flex-col items-end leading-tight">
                        <span className="text-white font-mono">{formatCurrencyCents(receivedCents)}</span>
                        <span className="text-white/35 font-mono text-[10px]">Aplicado a cuotas: {formatCurrencyCents(b.totalReceivedCents)}</span>
                        <span className={cn("font-mono text-[10px] font-medium", isSobrante ? "text-emerald-400" : "text-red-400")}>
                          {isSobrante ? "Sobrante" : "Faltante"}: {formatCurrencyCents(Math.abs(difference.differenceCents))}
                        </span>
                      </div>
                    );
                  })()}
                  {canShowEditButton(b.status) && (
                    <button onClick={() => setEditingBatchId(b.id)} title="Editar datos" className="text-white/40 hover:text-white">
                      <Pencil className="w-3.5 h-3.5" />
                    </button>
                  )}
                  {canShowCancelButton(b.status) && (
                    <button onClick={() => setCancellingBatchId(b.id)} title="Anular cobro" className="text-white/40 hover:text-red-400">
                      <Ban className="w-3.5 h-3.5" />
                    </button>
                  )}
                  <button onClick={() => openReceipt(b.id)} className="text-blue-400 hover:text-blue-300">Ver</button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {pendingBatchId != null && (
        <div className="bg-amber-500/10 border border-amber-500/20 rounded-xl px-4 py-3 text-xs text-amber-300 flex items-center justify-between gap-3">
          <span>El cobro (id {pendingBatchId}) fue creado, pero no se pudo abrir el comprobante.</span>
          <button onClick={() => openReceipt(pendingBatchId)} className="px-2.5 py-1 bg-amber-500/15 hover:bg-amber-500/25 rounded-lg border border-amber-500/30">
            Reintentar
          </button>
        </div>
      )}

      {showBatchModal && (
        <BatchPaymentModal
          cart={cart}
          onClose={() => setShowBatchModal(false)}
          onCreated={handleBatchCreated}
        />
      )}

      {receipt && (
        <BatchReceiptModal
          detail={receipt}
          onClose={() => setReceipt(null)}
          onEdit={() => setEditingBatchId(receipt.batch.id)}
          onCancelRequest={() => setCancellingBatchId(receipt.batch.id)}
        />
      )}

      {editingBatchId != null && (
        <EditBatchModal
          batchId={editingBatchId}
          onClose={() => setEditingBatchId(null)}
          onSaved={async () => {
            setEditingBatchId(null);
            await loadRecentBatches();
            if (receipt?.batch.id === editingBatchId) await openReceipt(editingBatchId);
          }}
        />
      )}

      {cancellingBatchId != null && (
        <CancelBatchModal
          batchId={cancellingBatchId}
          onClose={() => setCancellingBatchId(null)}
          onCancelled={async () => {
            setCancellingBatchId(null);
            await loadRecentBatches();
            await loadPending();
            if (receipt?.batch.id === cancellingBatchId) await openReceipt(cancellingBatchId);
            toast.success("Cobro anulado correctamente.");
          }}
        />
      )}
    </div>
  );
}

// ─── Modal "Cobrar en lote" ─────────────────────────────────────────────────────

// Exportado solo para el test de presentación
// (__tests__/batch-payment-modal-collectability.test.tsx).
export function BatchPaymentModal({
  cart, onClose, onCreated,
}: {
  cart: BatchCartItem[];
  onClose: () => void;
  onCreated: (batchId: number) => void;
}) {
  const [paymentDate, setPaymentDate] = useState(toArgentinaCalendarDay());
  const [notes, setNotes] = useState("");
  const [splits, setSplits] = useState<BatchSplitFormRow[]>(() => {
    const target = calculateBatchTargetAmountCents(cart, [{ ...createBatchSplitRow("efectivo"), method: "efectivo" }]);
    return [createBatchSplitRow("efectivo", String(target / 100))];
  });
  const [submitting, setSubmitting] = useState(false);
  let submissionLock = false; // guard sincrónico además del estado `submitting` — ver nota en handleSubmit

  // Fase 2E: sobrantes/faltantes — cómo resolver la diferencia entre el
  // dinero real recibido (SUM(splits)) y lo aplicado a las cuotas (target).
  const [differenceResolution, setDifferenceResolution] = useState<BatchDifferenceResolutionFormState>(emptyBatchDifferenceResolutionForm());
  // Tolerancia de redondeo (ver 7C de payment-batch-form.ts) — checkbox
  // independiente del radio saldo_a_favor/saldo_deudor, nunca preseleccionado.
  const [roundingAccepted, setRoundingAccepted] = useState(false);

  // ─── Etapa 1B-4: modo titular de cuenta ("Titular de cuenta y saldo a
  // favor") — opcional, apagado por defecto (modo legacy sin cambios). Ver
  // payment-batch-titular-form.ts para toda la lógica pura.
  const [titular, setTitular] = useState<TitularFormState>(emptyTitularFormState());
  const [titularSearch, setTitularSearch] = useState("");
  const [titularSearchResults, setTitularSearchResults] = useState<AccountHolderOption[]>([]);
  const [titularSearchOpen, setTitularSearchOpen] = useState(false);
  const [titularSearchLoading, setTitularSearchLoading] = useState(false);
  const [titularBalance, setTitularBalance] = useState<AccountHolderBalance | null>(null);
  const [titularBalanceLoading, setTitularBalanceLoading] = useState(false);
  const [titularBalanceError, setTitularBalanceError] = useState(false);
  // Fingerprint económico con el que se generó titular.idempotencyKey — si el
  // fingerprint ACTUAL ya no coincide, la key vigente quedó obsoleta (Regla 4
  // del pedido: cualquier cambio económico invalida la key).
  const [titularKeyFingerprint, setTitularKeyFingerprint] = useState<string | null>(null);
  // Checkbox de confirmación explícita (Regla 6) — se resetea junto con la
  // key cada vez que cambia algo económico, nunca se arrastra a una versión
  // distinta del cobro.
  const [titularConfirmed, setTitularConfirmed] = useState(false);
  // true tras un 409 CHECK_POSSIBLE_DUPLICATE — el próximo envío reintenta
  // con confirmPossibleDuplicates:true, reusando la MISMA idempotencyKey
  // (Regla 4: mismo intento semántico).
  const [titularDuplicateWarning, setTitularDuplicateWarning] = useState(false);

  // Regla única de cobrabilidad: el carrito se arma con la lista de HOY, pero
  // la fecha de pago se elige recién acá. La lista de cuotas cobrables
  // (GET /installments/pending-for-payment?paymentDate=) se pide al abrir y
  // en cada cambio de fecha — NO al cambiar el carrito: agregar o quitar
  // ítems se evalúa contra el último resultado de esa fecha. Fail closed: un
  // error, una respuesta inválida o un resultado de otra fecha bloquean
  // Confirmar. El backend la revalida igual dentro de la transacción.
  const [collectableCheck, setCollectableCheck] = useState<CollectableCheckState>({ status: "loading", paymentDate });
  const [collectableCheckRetry, setCollectableCheckRetry] = useState(0);
  useEffect(() => {
    if (!looksLikeIsoDate(paymentDate)) { setCollectableCheck({ status: "invalid_date", paymentDate }); return; }
    // cancelled: la respuesta de una fecha anterior (efecto ya limpiado) nunca
    // pisa el estado de la fecha actual.
    let cancelled = false;
    setCollectableCheck({ status: "loading", paymentDate });
    api.get(buildPendingForPaymentQuery({ paymentDate }))
      .then((rows: unknown) => {
        if (cancelled) return;
        const collectableIds = parseCollectableInstallmentIds(rows);
        setCollectableCheck(collectableIds ? { status: "ok", paymentDate, collectableIds } : { status: "error", paymentDate });
      })
      .catch(() => { if (!cancelled) setCollectableCheck({ status: "error", paymentDate }); });
    return () => { cancelled = true; };
  }, [paymentDate, collectableCheckRetry]);
  const cartCollectability = resolveCartCollectability(cart, collectableCheck, paymentDate);
  const unavailableInstallmentIds = cartCollectability.unavailableIds;

  // Cobros manuales con póliza del carrito: misma revalidación por fecha con
  // la regla de posición (GET /policies/collectable-for-payment). Solo se
  // consulta si el carrito tiene alguno. Fail closed igual que las cuotas.
  const cartHasPolicyManual = cart.some((i) => i.kind === "policy_manual_payment");
  const [policyCheck, setPolicyCheck] = useState<CartPolicyCheckState>({ status: "loading", paymentDate });
  const [policyCheckRetry, setPolicyCheckRetry] = useState(0);
  useEffect(() => {
    if (!cartHasPolicyManual) return;
    if (!looksLikeIsoDate(paymentDate)) { setPolicyCheck({ status: "invalid_date", paymentDate }); return; }
    let cancelled = false;
    setPolicyCheck({ status: "loading", paymentDate });
    api.get(buildCollectablePoliciesQuery({ paymentDate }))
      .then((data: unknown) => {
        if (cancelled) return;
        const collectablePolicyIds = parseCollectablePolicyIds(data);
        setPolicyCheck(collectablePolicyIds ? { status: "ok", paymentDate, collectablePolicyIds } : { status: "error", paymentDate });
      })
      .catch(() => { if (!cancelled) setPolicyCheck({ status: "error", paymentDate }); });
    return () => { cancelled = true; };
  }, [paymentDate, policyCheckRetry, cartHasPolicyManual]);
  const cartPolicyCollectability = resolveCartPolicyCollectability(cart, policyCheck, paymentDate);
  const unavailablePolicyLocalIds = cartPolicyCollectability.unavailableLocalIds;

  // Migración 0037 — contado del período: se revalida con la fecha de pago
  // elegida (misma búsqueda que "Imputar pago", GET /policies/cash-period-search
  // con policyId + paymentDate). Fail closed: sin respuesta OK, o si el
  // período dejó de ser elegible o cambió su importe de contado, no se puede
  // confirmar. El backend vuelve a validar todo dentro de la transacción.
  const cashItem = cartCashPeriodItem(cart);
  type CashCheck = { status: "not_needed" | "loading" | "ok" | "unavailable" | "error"; paymentDate: string; reason?: string };
  const [cashCheck, setCashCheck] = useState<CashCheck>({ status: cashItem ? "loading" : "not_needed", paymentDate });
  const [cashCheckRetry, setCashCheckRetry] = useState(0);
  useEffect(() => {
    if (!cashItem) { setCashCheck({ status: "not_needed", paymentDate }); return; }
    if (!looksLikeIsoDate(paymentDate)) { setCashCheck({ status: "error", paymentDate, reason: "Ingresá una fecha de pago válida." }); return; }
    let cancelled = false;
    setCashCheck({ status: "loading", paymentDate });
    api.get(buildCashPeriodSearchQuery({ policyId: cashItem.policyId, paymentDate }))
      .then((rows: unknown) => {
        if (cancelled) return;
        const row = Array.isArray(rows)
          ? (rows as CashPeriodCandidateForCart[]).find((r) => r.policyId === cashItem.policyId && (r.rebillingId ?? null) === cashItem.rebillingId)
          : undefined;
        if (!row) { setCashCheck({ status: "error", paymentDate, reason: "No se pudo validar el contado del período." }); return; }
        if (!row.eligible) {
          setCashCheck({ status: "unavailable", paymentDate, reason: row.ineligibleReasons?.[0] ?? "El contado ya no está disponible." });
          return;
        }
        if (row.cashPaymentAmountCents !== Math.round(cashItem.amount * 100)) {
          setCashCheck({ status: "unavailable", paymentDate, reason: "El importe de contado del período cambió: quitalo y volvé a agregarlo." });
          return;
        }
        setCashCheck({ status: "ok", paymentDate });
      })
      .catch(() => { if (!cancelled) setCashCheck({ status: "error", paymentDate, reason: "No se pudo validar el contado del período." }); });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [paymentDate, cashItem?.policyId, cashItem?.rebillingId, cashCheckRetry]);
  const cashCanConfirm = !cashItem || (cashCheck.status === "ok" && cashCheck.paymentDate === paymentDate);

  const subtotal = calculateCartTotal(cart);
  const targetCents = calculateBatchTargetAmountCents(cart, splits);
  const surchargeCents = targetCents - Math.round(subtotal * 100);
  // allowAmountDifference:true — a diferencia del pago individual
  // (cobranzas.tsx), acá SUM(splits) puede legítimamente no coincidir con el
  // target: la diferencia se resuelve más abajo (ver validateBatchDifferenceResolution),
  // nunca bloqueada acá.
  const validation = validateBatchSplitsForm(targetCents, splits, { allowAmountDifference: true });
  const totals = computeSplitTotals(String(targetCents / 100), splits);
  const cartInsuredSummary = summarizeCartInsureds(cart);
  const difference = calculateBatchReceivedAppliedDifference(totals.distributedCents, targetCents);
  const differenceValidation = validateBatchDifferenceResolutionWithRounding(
    difference, differenceResolution, roundingAccepted, cartInsuredSummary.kind
  );

  // Cambiar cualquier importe (cuota agregada/quitada, medio editado, cheque
  // cargado) puede cambiar `difference.differenceCents` — cuando eso pasa, la
  // aceptación previa (checkbox de redondeo O radio saldo a favor/deudor) ya
  // no corresponde a la diferencia real y se resetea, nunca se arrastra.
  useEffect(() => {
    setDifferenceResolution(emptyBatchDifferenceResolutionForm());
    setRoundingAccepted(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [difference.differenceCents]);

  // ─── Etapa 1B-4: modo titular — búsqueda de asegurado ──────────────────
  const isTitularMode = titular.accountHolder != null;

  useEffect(() => {
    if (!titularSearchOpen || titularSearch.trim() === "") { setTitularSearchResults([]); return; }
    let cancelled = false;
    setTitularSearchLoading(true);
    api.get(`/api/insureds?q=${encodeURIComponent(titularSearch.trim())}`)
      .then((rows: Array<{ id: number; name: string }>) => {
        if (cancelled) return;
        setTitularSearchResults(rows.map((r) => ({ insuredId: r.id, name: r.name })));
      })
      .catch(() => { if (!cancelled) setTitularSearchResults([]); })
      .finally(() => { if (!cancelled) setTitularSearchLoading(false); });
    return () => { cancelled = true; };
  }, [titularSearch, titularSearchOpen]);

  // ─── Saldo del titular seleccionado ─────────────────────────────────────
  useEffect(() => {
    setTitularBalance(null);
    if (!titular.accountHolder) { setTitularBalanceError(false); return; }
    let cancelled = false;
    setTitularBalanceLoading(true);
    setTitularBalanceError(false);
    api.get(`/api/insureds/${titular.accountHolder.insuredId}/account-holder-balance`)
      .then((data: AccountHolderBalance) => { if (!cancelled) setTitularBalance(data); })
      .catch(() => { if (!cancelled) { setTitularBalance(null); setTitularBalanceError(true); } })
      .finally(() => { if (!cancelled) setTitularBalanceLoading(false); });
    return () => { cancelled = true; };
  }, [titular.accountHolder?.insuredId]);

  const titularAvailableCreditCents = titularBalance?.availableCreditCents ?? 0;
  const titularFieldsValidation = isTitularMode ? validateTitularEconomicFields(titular, titularAvailableCreditCents) : null;
  const titularCreditAppliedCents = parseNonNegativeCentsInput(titular.creditAppliedInput) ?? 0;
  const titularRoundingCoverageCents = parseNonNegativeCentsInput(titular.roundingCoverageInput) ?? 0;
  // Cobro con titular sin dinero nuevo: todas las filas de medios vacías o en
  // $ 0 (sin cheques). Se manda splits: [] y el total se cierra con saldo a
  // favor (+ deuda autorizada). Una fila con importe real nunca se descarta:
  // en ese caso se valida y se manda como siempre.
  const titularZeroRealMoney = isTitularMode && !cashItem && hasNoRealMoneyRows(splits);
  const effectiveValidation = titularZeroRealMoney ? { ...validation, valid: true, errorMessage: null } : validation;
  const titularZeroMoneyRoundingError = titularZeroRealMoney && (parseNonNegativeCentsInput(titular.roundingCoverageInput) ?? 0) > 0
    ? ZERO_REAL_MONEY_ROUNDING_MESSAGE : null;
  const titularPreview = isTitularMode
    ? computeTitularPreview({
        targetCents, splits, creditAppliedCents: titularCreditAppliedCents, roundingCoverageCents: titularRoundingCoverageCents,
        availableCreditCents: titularAvailableCreditCents, debtAuthorized: titular.debtAuthorized,
      })
    : null;

  const titularEconomicFingerprint = isTitularMode
    ? computeTitularEconomicFingerprint({
        paymentDate, cart, splits, notes: notes || null, accountHolderInsuredId: titular.accountHolder!.insuredId,
        creditAppliedCents: titularCreditAppliedCents, roundingCoverageCents: titularRoundingCoverageCents,
        debtAuthorized: titular.debtAuthorized, debtReason: titular.debtReason,
      })
    : null;

  // Regla 4 del pedido: cualquier cambio económico (cuota agregada/quitada,
  // medio/cheque editado, crédito, redondeo, deuda, o el titular mismo)
  // invalida la idempotencyKey vigente — la próxima confirmación genera una
  // nueva. También descarta la confirmación explícita y el aviso de cheque
  // duplicado: ninguno de los dos corresponde ya a estos números nuevos.
  useEffect(() => {
    if (titularEconomicFingerprint == null) return;
    if (titularEconomicFingerprint === titularKeyFingerprint) return;
    setTitular((t) => (t.idempotencyKey != null ? { ...t, idempotencyKey: null } : t));
    setTitularKeyFingerprint(null);
    setTitularConfirmed(false);
    setTitularDuplicateWarning(false);
  }, [titularEconomicFingerprint, titularKeyFingerprint]);

  function handleSelectTitular(holder: AccountHolderOption) {
    setTitular(selectAccountHolder(holder));
    setTitularSearch("");
    setTitularSearchOpen(false);
    setTitularConfirmed(false);
    setTitularDuplicateWarning(false);
  }

  function handleClearTitular() {
    // Sin titular no hay crédito: el único medio que lo descontaba vuelve a cubrir el total.
    if (titularCreditAppliedCents > 0 && isRebalanceableSingleSplit(splits)) {
      setSplits((prev) => rebalanceSingleSplitForCredit(prev, calculateBatchTargetAmountCents(cart, prev), 0));
    }
    setTitular(clearAccountHolder());
    setTitularBalance(null);
    setTitularKeyFingerprint(null);
    setTitularConfirmed(false);
    setTitularDuplicateWarning(false);
  }

  // Modo titular con un único medio (no cheque): el crédito aplicado reemplaza
  // parte de ese medio (medio = total − crédito), salvo que el usuario esté
  // armando a propósito un redondeo o una deuda.
  const titularRebalancesSingleSplit = isTitularMode && !titular.debtAuthorized
    && parseNonNegativeCentsInput(titular.roundingCoverageInput) === 0;

  function handleTitularCreditInput(value: string) {
    setTitular((t) => ({ ...t, creditAppliedInput: value }));
    const creditCents = parseNonNegativeCentsInput(value);
    if (creditCents == null || !titularRebalancesSingleSplit || !isRebalanceableSingleSplit(splits)) return;
    setSplits((prev) => rebalanceSingleSplitForCredit(prev, calculateBatchTargetAmountCents(cart, prev), creditCents));
  }

  function setSplitsAndSync(next: BatchSplitFormRow[]) {
    const target = calculateBatchTargetAmountCents(cart, next);
    const synced = next.length !== 1 ? next
      : titularRebalancesSingleSplit && isRebalanceableSingleSplit(next)
        ? rebalanceSingleSplitForCredit(next, target, titularCreditAppliedCents)
        : syncSingleBatchSplitAmount(next, String(target / 100));
    // syncChequeSplitAmounts SIEMPRE corre al final — un split "cheque" nunca
    // se queda con el importe sincronizado al target: su importe real es la
    // suma de sus propios cheques (0 si todavía no cargó ninguno).
    setSplits(syncChequeSplitAmounts(synced));
  }

  function handleAddSplit() {
    setSplitsAndSync(addBatchSplitRow(splits));
  }
  function handleRemoveSplit(uid: string) {
    setSplitsAndSync(removeBatchSplitRow(splits, uid));
  }
  function handleUpdateSplit(uid: string, patch: Partial<Pick<BatchSplitFormRow, "method" | "amount">>) {
    // Fase 2E: un cambio de IMPORTE en el único split nunca se vuelve a
    // pisar con el target (a diferencia de un cambio de MÉTODO, que sigue
    // autocompletando como antes) — así el usuario puede declarar un cheque
    // real mayor o menor a lo aplicado, sin que la UI se lo "achique" solo
    // porque hay un único medio de pago (Regla 5 del pedido). Nunca aplica a
    // un split "cheque": ese importe ya no es editable a mano (ver el input
    // deshabilitado más abajo) — su valor real lo fija syncChequeSplitAmounts.
    const next = updateBatchSplitRow(splits, uid, patch);
    if (next.length === 1 && patch.amount === undefined) {
      setSplitsAndSync(next);
    } else {
      setSplits(syncChequeSplitAmounts(next));
    }
  }

  function updateChecksAndSync(mutate: (prev: BatchSplitFormRow[]) => BatchSplitFormRow[]) {
    setSplits((prev) => syncChequeSplitAmounts(mutate(prev)));
  }

  async function handleSubmit() {
    // Guard sincrónico: además de deshabilitar el botón vía `submitting`
    // (estado, asíncrono), esta variable local corta un segundo click que
    // llegue antes del primer re-render — es la "submission lock" pedida,
    // sin depender de una idempotency key persistida (ver nota en el
    // backend, index.ts, sección PAYMENT BATCHES).
    if (submissionLock || submitting) return;
    submissionLock = true;
    if (!effectiveValidation.valid) {
      toast.error(effectiveValidation.errorMessage ?? "Revisá los medios de pago.");
      submissionLock = false;
      return;
    }

    if (isTitularMode && !cashItem) {
      await handleTitularSubmit();
      submissionLock = false;
      return;
    }

    if (cashItem && difference.kind !== "exacto") {
      toast.error("Con contado del período, los medios deben sumar exactamente el total a cobrar.");
      submissionLock = false;
      return;
    }
    if (!cashItem && !differenceValidation.valid) {
      toast.error(differenceValidation.errorMessage ?? "Resolvé la diferencia entre lo recibido y lo aplicado.");
      submissionLock = false;
      return;
    }
    setSubmitting(true);
    try {
      const payload = buildPaymentBatchPayload({
        paymentDate, cart, splits, notes: notes || null,
        accountDifferenceResolution:
          difference.kind === "exacto" ? null :
          (roundingAccepted && isRoundingAdjustmentEligible(difference.differenceCents)) ? buildRoundingAdjustmentPayload() :
          buildAccountDifferenceResolutionPayload(differenceResolution),
      });
      const result = await api.post("/api/payment-batches", payload);
      onCreated(result.id);
    } catch (err: any) {
      const normalized = normalizeBatchSubmitError(err);
      toast.error(normalized.message);
    } finally {
      setSubmitting(false);
      submissionLock = false;
    }
  }

  // ─── Etapa 1B-4: envío del modo titular ─────────────────────────────────
  // Reusa idempotencyKey vigente si el fingerprint económico no cambió desde
  // que se generó (Regla 4) — nunca genera una nueva key en un reintento por
  // error de red ni en la confirmación de un cheque posiblemente duplicado
  // (mismo request semántico). Solo se descarta la key (vuelve a null) desde
  // el efecto de invalidación de arriba, cuando algo económico cambió, o
  // explícitamente tras un envío exitoso.
  async function handleTitularSubmit() {
    if (!titularFieldsValidation?.valid) {
      toast.error(titularFieldsValidation?.errorMessage ?? "Revisá los datos del titular.");
      return;
    }
    if (titularZeroMoneyRoundingError) {
      toast.error(titularZeroMoneyRoundingError);
      return;
    }
    if (!titularPreview?.ok) {
      toast.error(titularPreview?.errorMessage ?? "No se pudo calcular el cierre del cobro con titular.");
      return;
    }
    if (!titularConfirmed) {
      toast.error("Confirmá el cobro con titular antes de continuar.");
      return;
    }
    const holder = titular.accountHolder!;
    const key = titular.idempotencyKey ?? generateIdempotencyKey();
    if (titular.idempotencyKey == null) {
      setTitular((t) => ({ ...t, idempotencyKey: key }));
      setTitularKeyFingerprint(titularEconomicFingerprint);
    }

    setSubmitting(true);
    try {
      const payload = buildPaymentBatchPayload({
        paymentDate, cart,
        // Sin dinero nuevo: cero medios reales (las filas vacías o en $ 0 no son dinero).
        splits: titularZeroRealMoney ? [] : splits,
        notes: notes || null,
        confirmPossibleDuplicates: titularDuplicateWarning,
        titular: buildTitularPayloadInput({
          accountHolderInsuredId: holder.insuredId,
          creditAppliedCents: titularCreditAppliedCents,
          roundingCoverageCents: titularRoundingCoverageCents,
          debtAuthorized: titular.debtAuthorized,
          debtReason: titular.debtReason,
          idempotencyKey: key,
        }),
      });
      const result = await api.post("/api/payment-batches", payload);
      setTitular((t) => ({ ...t, idempotencyKey: null }));
      setTitularKeyFingerprint(null);
      setTitularConfirmed(false);
      setTitularDuplicateWarning(false);
      onCreated(result.id);
    } catch (err: any) {
      if (err?.body?.code === "CHECK_POSSIBLE_DUPLICATE") {
        setTitularDuplicateWarning(true);
        toast.error("Se detectaron posibles cheques duplicados. Verificá y confirmá de nuevo para continuar.");
      } else {
        const normalized = normalizeBatchSubmitError(err);
        toast.error(normalized.message);
      }
    } finally {
      setSubmitting(false);
    }
  }

  // Con contado del período (Migración 0037, primera versión): lo recibido
  // debe coincidir exacto con lo imputado — sin saldos ni redondeo.
  const cashExactValid = !cashItem || difference.kind === "exacto";
  const legacyValid = validation.valid && (cashItem ? cashExactValid : differenceValidation.valid);
  const titularValid = effectiveValidation.valid && !titularZeroMoneyRoundingError && !titularBalanceLoading && titularBalance != null && !!titularFieldsValidation?.valid && !!titularPreview?.ok && titularConfirmed;
  const disabled = isBatchSubmitDisabled(
    submitting,
    (isTitularMode && !cashItem ? titularValid : legacyValid) && cartCollectability.canConfirm && cartPolicyCollectability.canConfirm && cashCanConfirm,
    cart.length > 0,
  );

  return (
    <div className="fixed inset-0 bg-black/70 flex items-start justify-center z-50 p-4 overflow-y-auto">
      <div className="bg-[#0d1117] border border-white/10 rounded-2xl w-full max-w-2xl my-4">
        <div className="flex items-center justify-between px-6 py-4 border-b border-white/10">
          <h2 className="text-lg font-semibold text-white" style={{ fontFamily: "Syne, sans-serif" }}>Cobrar en lote</h2>
          <button onClick={onClose} className="text-white/40 hover:text-white transition-colors"><X className="w-5 h-5" /></button>
        </div>

        <div className="p-6 space-y-5">
          {/* Resumen del carrito */}
          <div className="bg-white/5 border border-white/10 rounded-xl overflow-hidden">
            <table className="w-full text-xs">
              <thead>
                <tr className="text-white/40 border-b border-white/10">
                  <th className="text-left px-3 py-2">Ítem</th>
                  <th className="text-left px-3 py-2">Asegurado/Pagador</th>
                  <th className="text-left px-3 py-2">Compañía</th>
                  <th className="text-right px-3 py-2">Importe</th>
                </tr>
              </thead>
              <tbody>
                {cart.map((item) => (
                  <tr key={cartItemKey(item)} className="border-b border-white/5 last:border-0">
                    <td className="px-3 py-2 text-white/80">
                      {((item.kind === "installment" && unavailableInstallmentIds.includes(item.installmentId))
                        || (item.kind === "policy_manual_payment" && unavailablePolicyLocalIds.includes(item.localId))) && (
                        <span className="mr-1.5 text-[10px] px-1.5 py-0.5 rounded border border-amber-500/30 bg-amber-500/10 text-amber-400">no disponible</span>
                      )}
                      {item.kind === "cash_period" && cashCheck.status === "unavailable" && (
                        <span className="mr-1.5 text-[10px] px-1.5 py-0.5 rounded border border-amber-500/30 bg-amber-500/10 text-amber-400">no disponible</span>
                      )}
                      {item.kind === "installment"
                        ? `Cuota #${item.installmentNumber} — ${item.policyNumber} — vence ${fmtDate(item.dueDate)}${upcomingHint(item)}`
                        : item.kind === "cash_period"
                          ? `${cartItemLabel(item)} — ${cartItemSubtitle(item)}`
                        : item.kind === "policy_manual_payment"
                          ? `Cobro manual — ${item.policyNumber}${item.description ? ` — ${item.description}` : ""}`
                          : `Cobro manual — ${[item.manualPayer, item.manualPolicyNumber].filter(Boolean).join(" / ") || "imputación libre"}${item.description ? ` — ${item.description}` : ""}`}
                    </td>
                    <td className="px-3 py-2 text-white/70">{cartItemInsuredLabel(item)}</td>
                    <td className="px-3 py-2 text-white/70">
                      {item.kind === "manual_payment" ? (item.manualCompany || "—") : item.companyName}
                    </td>
                    <td className="px-3 py-2 text-right text-white font-mono">{formatCurrency(item.amount)}</td>
                  </tr>
                ))}
              </tbody>
              <tfoot>
                <tr className="border-t border-white/10">
                  <td colSpan={3} className="px-3 py-2 text-white/60 font-medium">Subtotal ({cart.length} ítem{cart.length === 1 ? "" : "s"})</td>
                  <td className="px-3 py-2 text-right text-white font-mono">{formatCurrency(subtotal)}</td>
                </tr>
                {surchargeCents > 0 && (
                  <tr>
                    <td colSpan={3} className="px-3 py-2 text-purple-400">Recargo Pronto Pago Rivadavia</td>
                    <td className="px-3 py-2 text-right text-purple-400 font-mono">+{formatCurrency(surchargeCents / 100)}</td>
                  </tr>
                )}
                <tr>
                  <td colSpan={3} className="px-3 py-2 text-white font-semibold">Total a cobrar</td>
                  <td className="px-3 py-2 text-right text-white font-mono font-semibold">{formatCurrencyCents(targetCents)}</td>
                </tr>
              </tfoot>
            </table>
          </div>

          {/* Fecha y notas */}
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="text-xs text-white/50 block mb-1">Fecha de pago *</label>
              <input type="date" value={paymentDate} onChange={(e) => setPaymentDate(e.target.value)}
                className="w-full px-3 py-2 bg-white/5 border border-white/10 rounded-lg text-white text-sm outline-none focus:border-blue-500" />
              {cartCollectability.kind === "unavailable" && (
                <p className="text-xs text-amber-400 mt-1">
                  {unavailableInstallmentIds.length === 1 ? "1 cuota del carrito no está disponible" : `${unavailableInstallmentIds.length} cuotas del carrito no están disponibles`}{" "}
                  para cobrar con esta fecha de pago. Quitalas o cambiá la fecha para continuar.
                </p>
              )}
              {cartCollectability.kind === "checking" && (
                <p className="text-xs text-white/40 mt-1">Validando las cuotas para esta fecha…</p>
              )}
              {cartCollectability.kind === "invalid_date" && (
                <p className="text-xs text-amber-400 mt-1">Ingresá una fecha de pago válida para validar las cuotas.</p>
              )}
              {cartCollectability.kind === "error" && (
                <p className="text-xs text-red-400 mt-1">
                  No se pudieron validar las cuotas para esta fecha. Reintentá antes de confirmar.{" "}
                  <button type="button" onClick={() => setCollectableCheckRetry((n) => n + 1)} className="underline hover:text-red-300">
                    Reintentar
                  </button>
                </p>
              )}
              {cartPolicyCollectability.kind === "unavailable" && (
                <p className="text-xs text-amber-400 mt-1" data-testid="cart-policy-unavailable">
                  {unavailablePolicyLocalIds.length === 1 ? "1 cobro manual con póliza no está disponible" : `${unavailablePolicyLocalIds.length} cobros manuales con póliza no están disponibles`}{" "}
                  para esta fecha de pago (la póliza no es la vigente, la anterior inmediata ni la próxima). Quitalos o cambiá la fecha para continuar.
                </p>
              )}
              {cartPolicyCollectability.kind === "checking" && (
                <p className="text-xs text-white/40 mt-1">Validando las pólizas de los cobros manuales para esta fecha…</p>
              )}
              {cashItem && (cashCheck.status === "unavailable" || cashCheck.status === "error") && (
                <p className="text-xs text-amber-400 mt-1" data-testid="cart-cash-period-unavailable">
                  Contado del período: {cashCheck.reason}{" "}
                  {cashCheck.status === "error" && (
                    <button type="button" onClick={() => setCashCheckRetry((n) => n + 1)} className="underline hover:text-amber-300">Reintentar</button>
                  )}
                </p>
              )}
              {cashItem && cashCheck.status === "loading" && (
                <p className="text-xs text-white/40 mt-1">Validando el contado del período para esta fecha…</p>
              )}
              {cartPolicyCollectability.kind === "error" && (
                <p className="text-xs text-red-400 mt-1" data-testid="cart-policy-error">
                  No se pudieron validar las pólizas de los cobros manuales para esta fecha. Reintentá antes de confirmar.{" "}
                  <button type="button" onClick={() => setPolicyCheckRetry((n) => n + 1)} className="underline hover:text-red-300">
                    Reintentar
                  </button>
                </p>
              )}
            </div>
            <div>
              <label className="text-xs text-white/50 block mb-1">Notas</label>
              <input value={notes} onChange={(e) => setNotes(e.target.value)}
                className="w-full px-3 py-2 bg-white/5 border border-white/10 rounded-lg text-white text-sm outline-none focus:border-blue-500" />
            </div>
          </div>

          {/* Editor de medios */}
          <div>
            <div className="flex items-center justify-between mb-2">
              <p className="text-xs text-white/50 uppercase tracking-wider font-medium">Medios de pago</p>
              <button onClick={handleAddSplit} className="flex items-center gap-1 text-xs text-blue-400 hover:text-blue-300">
                <Plus className="w-3.5 h-3.5" /> Agregar medio
              </button>
            </div>
            <div className="space-y-3">
              {splits.map((split) => (
                <div key={split.uid} className="bg-white/5 border border-white/10 rounded-lg p-3 space-y-2">
                  <div className="flex items-center gap-2">
                    <select value={split.method} onChange={(e) => handleUpdateSplit(split.uid, { method: e.target.value })}
                      className="payment-method-select flex-1 px-2 py-1.5 bg-white/5 border border-white/10 rounded text-white text-xs outline-none focus:border-blue-500">
                      {PAYMENT_METHODS.map((m) => <option key={m} value={m}>{METHOD_LABELS[m]}</option>)}
                    </select>
                    <input type="number" value={split.amount}
                      onChange={(e) => handleUpdateSplit(split.uid, { amount: e.target.value })}
                      placeholder="0.00"
                      disabled={split.method === "cheque"}
                      title={split.method === "cheque" ? "Se calcula automáticamente como la suma de los cheques cargados abajo." : undefined}
                      className="w-32 px-2 py-1.5 bg-white/5 border border-white/10 rounded text-white text-xs outline-none focus:border-blue-500 disabled:opacity-60 disabled:cursor-not-allowed" />
                    {splits.length > 1 && (
                      <button onClick={() => handleRemoveSplit(split.uid)} className="text-white/40 hover:text-red-400">
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>

                  {split.method === "cheque" && (
                    <CheckSubForm
                      split={split}
                      onAdd={() => updateChecksAndSync((prev) => addCheckToSplit(prev, split.uid))}
                      onRemove={(checkUid) => updateChecksAndSync((prev) => removeCheckFromSplit(prev, split.uid, checkUid))}
                      onUpdate={(checkUid, patch) => updateChecksAndSync((prev) => updateCheckInSplit(prev, split.uid, checkUid, patch))}
                    />
                  )}
                </div>
              ))}
            </div>

            {/* Totales */}
            <div className="mt-3 flex items-center justify-between text-xs">
              <span className="text-white/40">Distribuido: {formatCurrencyCents(totals.distributedCents)}</span>
              {totals.diferenciaCents !== 0 && totals.diferenciaCents != null && (
                <span className="text-amber-400">Diferencia: {formatCurrencyCents(totals.diferenciaCents)}</span>
              )}
            </div>
            {effectiveValidation.errorMessage && (
              <p className="mt-2 text-xs text-red-400">{effectiveValidation.errorMessage}</p>
            )}
            {titularZeroRealMoney && (
              <p className="mt-2 text-xs text-emerald-300" data-testid="titular-zero-money-notice">
                Sin dinero nuevo: el total se cubre con el saldo a favor del titular{titular.debtAuthorized ? " y la deuda autorizada" : ""}. No se registran medios de pago.
              </p>
            )}

            {/* Fase 2E: sobrante/faltante — dinero real (SUM(splits)) distinto
                de lo aplicado a las cuotas seleccionadas (target). Nunca se
                muestra si coinciden (difference.kind === "exacto"): mismo
                comportamiento que antes de esta fase. Etapa 1B-4: en modo
                titular esta diferencia se resuelve con crédito/redondeo/
                deuda (ver más abajo) — accountDifferenceResolution es
                mutuamente excluyente con accountHolderInsuredId (Regla 5),
                así que este bloque nunca se muestra con un titular activo. */}
            {cashItem && validation.valid && difference.kind !== "exacto" && (
              <p className="mt-3 text-xs text-red-400" data-testid="cash-period-exact-required">
                Con contado del período, lo recibido debe coincidir exactamente con lo imputado
                ({formatCurrencyCents(targetCents)}). Diferencia: {formatCurrencyCents(difference.differenceCents)}.
                Los cheques se cargan por su importe real; ajustá los medios para que sumen el total.
              </p>
            )}
            {!cashItem && !isTitularMode && validation.valid && difference.kind !== "exacto" && (
              <div className={cn(
                "mt-3 rounded-xl border p-3 space-y-2",
                difference.kind === "saldo_a_favor" ? "bg-emerald-500/10 border-emerald-500/20" : "bg-red-500/10 border-red-500/20"
              )}>
                <div className="flex items-center gap-2">
                  <AlertTriangle className={cn("w-3.5 h-3.5 flex-shrink-0", difference.kind === "saldo_a_favor" ? "text-emerald-400" : "text-red-400")} />
                  <p className={cn("text-xs font-semibold", difference.kind === "saldo_a_favor" ? "text-emerald-300" : "text-red-300")}>
                    {difference.kind === "saldo_a_favor" ? "Sobrante" : "Faltante"}: {formatCurrencyCents(Math.abs(difference.differenceCents))}
                  </p>
                </div>
                <p className="text-xs text-white/60">
                  {difference.kind === "saldo_a_favor"
                    ? "Se recibió más dinero real del que se aplica a las cuotas seleccionadas (ej. un cheque mayor a la cuota). El cheque/medio queda por su importe real — nunca se achica."
                    : "Se recibió menos dinero real del que se aplica a las cuotas seleccionadas."}
                </p>

                {/* Tolerancia de redondeo: única vía disponible en un lote
                    multiasegurado/manual (no exige asegurado real); para un
                    asegurado único convive con saldo a favor/deudor de abajo
                    — tildarla excluye esa otra resolución (nunca se mandan
                    las dos). No preseleccionada nunca. */}
                {isRoundingAdjustmentEligible(difference.differenceCents) && (
                  <label className="flex items-start gap-2 text-xs text-white/70">
                    <input
                      type="checkbox"
                      checked={roundingAccepted}
                      onChange={(e) => {
                        const checked = e.target.checked;
                        setRoundingAccepted(checked);
                        if (checked) setDifferenceResolution(emptyBatchDifferenceResolutionForm());
                      }}
                      className="mt-0.5 accent-blue-600"
                    />
                    Aceptar ajuste por redondeo de {formatCurrencyCents(Math.abs(difference.differenceCents))}
                  </label>
                )}

                {!roundingAccepted && (cartInsuredSummary.kind !== "single" ? (
                  !isRoundingAdjustmentEligible(difference.differenceCents) && (
                    <p className="text-xs text-amber-300">
                      No se puede resolver esta diferencia: el cobro {cartInsuredSummary.kind === "multiple" ? "mezcla varios asegurados" : "es 100% manual, sin asegurado real"}.
                      Separá este cobro en uno por asegurado para poder continuar.
                    </p>
                  )
                ) : (
                  <>
                    <label className="flex items-start gap-2 text-xs text-white/70">
                      <input
                        type="radio"
                        checked={differenceResolution.action === difference.kind}
                        onChange={() => setDifferenceResolution((f) => ({ ...f, action: difference.kind as "saldo_a_favor" | "saldo_deudor" }))}
                        className="mt-0.5 accent-blue-600"
                      />
                      {difference.kind === "saldo_a_favor" ? "Registrar como saldo a favor del asegurado" : "Registrar como saldo deudor del asegurado"}
                    </label>
                    <div>
                      <label className="text-xs text-white/50 block mb-1">
                        Motivo {difference.kind === "saldo_deudor" ? "*" : "(opcional)"}
                      </label>
                      <textarea
                        value={differenceResolution.reason}
                        onChange={(e) => setDifferenceResolution((f) => ({ ...f, reason: e.target.value }))}
                        rows={2}
                        placeholder={difference.kind === "saldo_a_favor" ? "Ej: el cheque recibido fue mayor al importe de las cuotas..." : "Ej: el cheque recibido fue menor al importe de las cuotas..."}
                        className={cn(
                          "w-full px-3 py-2 bg-white/5 border border-white/10 rounded-lg text-white text-sm outline-none resize-none",
                          difference.kind === "saldo_a_favor" ? "focus:border-emerald-500" : "focus:border-red-500"
                        )}
                      />
                    </div>
                    {differenceValidation.errorMessage && (
                      <p className="text-xs text-red-400">{differenceValidation.errorMessage}</p>
                    )}
                  </>
                ))}
              </div>
            )}
          </div>

          {/* Etapa 1B-4: modo titular de cuenta — opcional, apagado por
              defecto. Seleccionar un titular activa el modo nuevo (oculta el
              bloque de sobrante/faltante de arriba); quitarlo vuelve al modo
              legacy y limpia todos sus campos (handleClearTitular). */}
          {cashItem ? (
            <p className="text-[11px] text-white/40 px-1" data-testid="cash-period-no-titular">
              Un lote con contado del período no usa titular de cuenta ni saldo a favor.
            </p>
          ) : (
          <div className="bg-white/5 border border-white/10 rounded-xl p-4 space-y-3">
            <div className="flex items-center gap-2">
              <UserCheck className="w-4 h-4 text-blue-400" />
              <h3 className="text-sm font-semibold text-white">Titular de cuenta y saldo a favor</h3>
              <span className="text-[11px] text-white/30">(opcional)</span>
            </div>

            {!titular.accountHolder ? (
              <div className="relative">
                <div className="relative">
                  <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-white/30" />
                  <input
                    value={titularSearch}
                    onChange={(e) => { setTitularSearch(e.target.value); setTitularSearchOpen(true); }}
                    onFocus={() => setTitularSearchOpen(true)}
                    placeholder="Buscar asegurado para usar como titular de cuenta..."
                    className="w-full pl-9 pr-3 py-2 bg-white/5 border border-white/10 rounded-lg text-white text-sm placeholder-white/30 outline-none focus:border-blue-500"
                  />
                </div>
                {titularSearchOpen && titularSearch.trim() !== "" && (
                  <div className="absolute z-20 w-full mt-1 bg-[#0d1117] border border-white/10 rounded-lg shadow-xl max-h-52 overflow-y-auto">
                    {titularSearchLoading ? (
                      <p className="text-white/40 text-xs px-3 py-2 flex items-center gap-1.5"><Loader2 className="w-3 h-3 animate-spin" /> Buscando...</p>
                    ) : titularSearchResults.length === 0 ? (
                      <p className="text-white/40 text-xs px-3 py-2">Sin resultados.</p>
                    ) : (
                      titularSearchResults.map((r) => (
                        <button key={r.insuredId} type="button" onClick={() => handleSelectTitular(r)}
                          className="w-full text-left px-3 py-2 text-sm text-white hover:bg-white/5 transition-colors">
                          {r.name}
                        </button>
                      ))
                    )}
                  </div>
                )}
                <p className="text-[11px] text-white/30 mt-1.5">Sin titular: el cobro funciona exactamente igual que siempre (modo legacy).</p>
              </div>
            ) : (
              <div className="space-y-3">
                <div className="flex items-center justify-between gap-3 px-3 py-2 bg-blue-500/10 border border-blue-500/20 rounded-lg">
                  <span className="text-sm text-white">{titular.accountHolder.name}</span>
                  <button type="button" onClick={handleClearTitular} className="text-white/40 hover:text-red-400" title="Quitar titular (vuelve al modo legacy)">
                    <X className="w-4 h-4" />
                  </button>
                </div>

                <div className="flex items-center gap-2 text-xs">
                  <Wallet className="w-3.5 h-3.5 text-white/40 flex-shrink-0" />
                  {titularBalanceLoading ? (
                    <span className="text-white/40 flex items-center gap-1.5"><Loader2 className="w-3 h-3 animate-spin" /> Consultando saldo...</span>
                  ) : titularBalanceError ? (
                    <span className="text-red-400">No se pudo consultar el saldo de este titular.</span>
                  ) : titularBalance ? (
                    <span className={cn("font-mono", titularBalance.balanceCents < 0 ? "text-red-400" : "text-emerald-400")}>
                      Saldo: {formatCurrencyCents(titularBalance.balanceCents)}
                      {titularBalance.balanceCents < 0 && " (el titular ya debe plata — crédito disponible $0,00)"}
                    </span>
                  ) : null}
                </div>

                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs text-white/50 mb-1">Crédito aplicado</label>
                    <input type="number" value={titular.creditAppliedInput}
                      onChange={(e) => handleTitularCreditInput(e.target.value)}
                      placeholder="0.00" max={titularAvailableCreditCents / 100}
                      className="w-full px-3 py-2 bg-white/5 border border-white/10 rounded-lg text-white text-sm outline-none focus:border-blue-500" />
                    <p className="text-[10px] text-white/30 mt-0.5">Máximo disponible: {formatCurrencyCents(Math.max(0, titularAvailableCreditCents))}</p>
                  </div>
                  <div>
                    <label className="block text-xs text-white/50 mb-1">Redondeo cubierto por oficina</label>
                    <input type="number" value={titular.roundingCoverageInput}
                      onChange={(e) => setTitular((t) => ({ ...t, roundingCoverageInput: e.target.value }))}
                      placeholder="0.00" max={MAX_ROUNDING_ADJUSTMENT_CENTS / 100}
                      className="w-full px-3 py-2 bg-white/5 border border-white/10 rounded-lg text-white text-sm outline-none focus:border-blue-500" />
                    <p className="text-[10px] text-white/30 mt-0.5">Máximo: {formatCurrencyCents(MAX_ROUNDING_ADJUSTMENT_CENTS)}</p>
                  </div>
                </div>

                <div className="space-y-1.5">
                  <label className="flex items-center gap-2 text-xs text-white/70">
                    <input type="checkbox" checked={titular.debtAuthorized}
                      onChange={(e) => setTitular((t) => setDebtAuthorized(t, e.target.checked))}
                      className="accent-blue-600" />
                    Autorizar deuda nueva si falta cubrir el total
                  </label>
                  {titular.debtAuthorized && (
                    <textarea value={titular.debtReason}
                      onChange={(e) => setTitular((t) => ({ ...t, debtReason: e.target.value }))}
                      rows={2} placeholder="Motivo de la deuda autorizada..."
                      className="w-full px-3 py-2 bg-white/5 border border-white/10 rounded-lg text-white text-sm outline-none focus:border-blue-500 resize-none" />
                  )}
                </div>

                {titularFieldsValidation && !titularFieldsValidation.valid && (
                  <p className="text-xs text-red-400">{titularFieldsValidation.errorMessage}</p>
                )}
                {titularZeroMoneyRoundingError && (
                  <p className="text-xs text-red-400" data-testid="titular-zero-money-rounding-error">{titularZeroMoneyRoundingError}</p>
                )}

                {titularFieldsValidation?.valid && titularPreview && (
                  titularPreview.ok ? (
                    <div className="bg-white/5 border border-white/10 rounded-lg p-3 space-y-1">
                      <p className="text-[11px] text-white/40 uppercase tracking-wider mb-1">Resumen del cierre</p>
                      {buildTitularSummaryLines(titularPreview.plan, titularBalance?.balanceCents).map((line) => (
                        <div key={line.label} className="flex justify-between text-xs">
                          <span className="text-white/60">{line.label}</span>
                          <span className={cn(
                            "font-mono",
                            line.kind === "debt" ? "text-red-400" : line.kind === "credit" ? "text-emerald-400" : "text-white"
                          )}>
                            {formatCurrencyCents(line.amountCents)}
                          </span>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <p className="text-xs text-amber-300">{titularPreview.errorMessage}</p>
                  )
                )}

                {/* Cuenta del titular: saldo anterior → crédito, dinero nuevo y deuda → saldo restante. */}
                {titularFieldsValidation?.valid && titularPreview?.ok && (() => {
                  const acc = computeBatchAccountSummary(titularPreview.plan, titularBalance?.balanceCents);
                  if (!acc) return null;
                  const rows: Array<{ id: string; label: string; cents: number; tone: string }> = [
                    { id: "prior", label: "Saldo anterior del titular", cents: acc.priorBalanceCents, tone: acc.priorBalanceCents < 0 ? "text-red-400" : "text-white" },
                    { id: "credit", label: "Crédito aplicado", cents: acc.creditAppliedCents, tone: "text-emerald-400" },
                    { id: "new-money", label: "Dinero nuevo recibido", cents: acc.newMoneyCents, tone: "text-white" },
                    { id: "debt", label: "Deuda autorizada", cents: acc.authorizedDebtCents, tone: acc.authorizedDebtCents > 0 ? "text-red-400" : "text-white" },
                    ...(acc.newCreditCents > 0 ? [{ id: "new-credit", label: "Sobrante a cuenta corriente", cents: acc.newCreditCents, tone: "text-emerald-400" }] : []),
                    { id: "remaining", label: "Saldo restante del titular", cents: acc.remainingBalanceCents, tone: acc.remainingBalanceCents < 0 ? "text-red-400" : "text-white" },
                  ];
                  return (
                    <div className="bg-white/5 border border-white/10 rounded-lg p-3 space-y-1" data-testid="titular-account-summary">
                      <p className="text-[11px] text-white/40 uppercase tracking-wider mb-1">Cuenta del titular</p>
                      {rows.map((r) => (
                        <div key={r.id} className="flex justify-between text-xs">
                          <span className="text-white/60">{r.label}</span>
                          <span className={cn("font-mono", r.tone)} data-testid={`titular-account-${r.id}`}>{formatCurrencyCents(r.cents)}</span>
                        </div>
                      ))}
                    </div>
                  );
                })()}

                {titularDuplicateWarning && (
                  <div className="flex items-start gap-2 px-3 py-2 bg-amber-500/10 border border-amber-500/20 rounded-lg text-xs text-amber-300">
                    <AlertTriangle className="w-3.5 h-3.5 flex-shrink-0 mt-0.5" />
                    <span>Se detectaron posibles cheques duplicados. Verificá los datos y confirmá de nuevo para continuar de todos modos.</span>
                  </div>
                )}

                {titularFieldsValidation?.valid && titularPreview?.ok && (
                  <label className="flex items-start gap-2 text-xs text-white/70">
                    <input type="checkbox" checked={titularConfirmed} onChange={(e) => setTitularConfirmed(e.target.checked)} className="mt-0.5 accent-blue-600" />
                    Confirmo el cobro con estos datos de titular de cuenta (saldo usado, medios reales, redondeo y deuda/sobrante resultante de arriba).
                  </label>
                )}
              </div>
            )}
          </div>
          )}

          <div className="flex justify-end gap-3 pt-1">
            <button onClick={onClose} className="px-4 py-2 bg-white/5 text-white/60 text-sm rounded-lg hover:bg-white/10 transition-all">Cancelar</button>
            <button onClick={handleSubmit} disabled={disabled}
              className="px-5 py-2 bg-blue-600 hover:bg-blue-500 disabled:opacity-40 text-white text-sm font-medium rounded-lg transition-all flex items-center gap-2">
              {submitting && <Loader2 className="w-4 h-4 animate-spin" />}
              Confirmar cobro
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

// ─── Comprobante del lote ────────────────────────────────────────────────────

function BatchReceiptModal({
  detail, onClose, onEdit, onCancelRequest,
}: {
  detail: PaymentBatchDetail;
  onClose: () => void;
  onEdit: () => void;
  onCancelRequest: () => void;
}) {
  const groupedSplits = groupSplitsByMethod(detail.splits);
  const isAnulado = detail.batch.status === "anulado";
  return (
    <div className="fixed inset-0 bg-black/70 flex items-start justify-center z-50 p-4 overflow-y-auto">
      <div className={cn("bg-[#0d1117] border rounded-2xl w-full max-w-lg my-4", isAnulado ? "border-red-500/30" : "border-emerald-500/30")}>
        <div className="flex items-center justify-between px-6 py-4 border-b border-white/10">
          <div className="flex items-center gap-2">
            <ReceiptText className={cn("w-4 h-4", isAnulado ? "text-red-400" : "text-emerald-400")} />
            <h2 className="text-lg font-semibold text-white" style={{ fontFamily: "Syne, sans-serif" }}>Comprobante del cobro #{detail.batch.id}</h2>
            {isAnulado && (
              <span className="text-[10px] px-1.5 py-0.5 rounded border border-red-500/30 bg-red-500/10 text-red-400">Anulado</span>
            )}
          </div>
          <button onClick={onClose} className="text-white/40 hover:text-white transition-colors"><X className="w-5 h-5" /></button>
        </div>
        <div className="p-6 space-y-4 text-sm">
          {!isAnulado && (
            <div className="flex justify-end gap-2">
              <button onClick={onEdit} className="flex items-center gap-1.5 px-2.5 py-1.5 bg-white/5 hover:bg-white/10 border border-white/10 rounded-lg text-xs text-white/70">
                <Pencil className="w-3.5 h-3.5" /> Editar datos
              </button>
              <button onClick={onCancelRequest} className="flex items-center gap-1.5 px-2.5 py-1.5 bg-red-500/10 hover:bg-red-500/20 border border-red-500/30 rounded-lg text-xs text-red-400">
                <Ban className="w-3.5 h-3.5" /> Anular cobro
              </button>
            </div>
          )}

          {isAnulado && (
            <div className="flex items-start gap-2 px-3 py-2 bg-red-500/10 border border-red-500/20 rounded-xl text-xs text-red-300">
              <AlertTriangle className="w-3.5 h-3.5 flex-shrink-0 mt-0.5" />
              <span>
                Este cobro fue anulado{detail.batch.cancelledAt ? ` el ${fmtDate(detail.batch.cancelledAt.slice(0, 10))}` : ""}
                {detail.batch.cancellationReason ? ` — motivo: ${detail.batch.cancellationReason}` : ""}.
              </span>
            </div>
          )}

          <div className="grid grid-cols-2 gap-3 text-xs">
            <div><span className="text-white/40">Fecha:</span> <span className="text-white">{fmtDate(detail.batch.paymentDate)}</span></div>
            <div><span className="text-white/40">Estado:</span> <span className="text-white">{detail.batch.status}</span></div>
            <div><span className="text-white/40">Asegurado:</span> <span className="text-white">{detail.insuredSummary.insuredDisplay}</span></div>
            <div><span className="text-white/40">Ítems:</span> <span className="text-white">{detail.items.length}</span></div>
            <div className="col-span-2"><span className="text-white/40">Recargos:</span> <span className="text-white">{formatCurrency(detail.batch.surchargeAmountCents / 100)}</span></div>
          </div>

          <div className="bg-white/5 border border-white/10 rounded-xl p-3">
            <p className="text-xs text-white/40 uppercase tracking-wider mb-2">Ítems del cobro</p>
            {buildBatchReceiptRows(detail.items, detail.cashPeriodPayment).map((row) => (
              <div key={row.key} className="flex justify-between items-start gap-3 text-xs py-1 border-b border-white/5 last:border-0">
                <span className={cn(
                  "flex-1",
                  row.kind === "cash_period" ? "text-emerald-300" : isManualBatchDetailItem(row.item) ? "text-orange-300" : "text-white/70",
                )}>
                  <span className="text-white/50">{row.insuredLabel}</span> — {row.label}
                  {row.kind === "cash_period" && (
                    <span className="block text-[11px] text-white/40">
                      Nominal {formatCurrencyCents(row.nominalCents)} · descuento {formatCurrencyCents(row.discountCents)} · cuotas{" "}
                      {row.installments.map((i) => i.installment?.number ?? "—").join(", ")}
                    </span>
                  )}
                </span>
                <span className="text-white font-mono shrink-0">{formatCurrencyCents(row.amountCents)}</span>
              </div>
            ))}
          </div>

          <div className="bg-white/5 border border-white/10 rounded-xl p-3">
            <p className="text-xs text-white/40 uppercase tracking-wider mb-2">Medios de pago</p>
            {groupedSplits.map((s) => (
              <div key={s.method} className="flex justify-between text-xs py-0.5">
                <span className="text-white/70">{METHOD_LABELS[s.method] ?? s.method}</span>
                <span className="text-white font-mono">{formatCurrencyCents(s.amountCents)}</span>
              </div>
            ))}
          </div>

          {detail.splits.some((s) => s.checks.length > 0) && (
            <div className="bg-white/5 border border-white/10 rounded-xl p-3">
              <p className="text-xs text-white/40 uppercase tracking-wider mb-2">Cheques</p>
              {detail.splits.flatMap((s) => s.checks).map((c) => (
                <div key={c.id} className="flex justify-between text-xs py-0.5">
                  <span className="text-white/70">{c.bankName} #{c.checkNumber} — vence {fmtDate(c.dueDate)}</span>
                  <span className="text-white font-mono">{formatCurrencyCents(c.amountCents)}</span>
                </div>
              ))}
            </div>
          )}

          {/* Fase 2F: batch.totalReceivedCents SIEMPRE fue lo APLICADO a las
              cuotas (nombre legacy) — nunca dinero real por sí solo. Con
              diferencia (sobrante/faltante), mostrar solo ese número bajo
              "Total recibido" mentía sobre cuánto entró de verdad (ver
              receivedCentsOf/calculateBatchReceivedAppliedDifference). Sin
              diferencia, se muestra igual que siempre — sin ruido nuevo. */}
          {(() => {
            // Etapa 1B-4: batch con titular de cuenta — el dinero real es menor
            // al aplicado a propósito (lo cubren crédito/redondeo/deuda), así
            // que nunca se calcula "Faltante" como aplicado - medios reales.
            // Desglose desde allocations/movimientos persistidos.
            const titularFunding = summarizeTitularBatchFunding(detail);
            if (titularFunding) {
              if (titularFunding.kind === "inactive") {
                return (
                  <div className="rounded-xl border border-red-500/20 bg-red-500/10 p-3 space-y-1 text-xs">
                    {titularFunding.accountHolder && (
                      <div className="flex justify-between"><span className="text-white/60">Titular de cuenta</span><span className="text-white">{titularFunding.accountHolder.name}</span></div>
                    )}
                    <p className="text-red-300">Cobro anulado — la financiación con titular de cuenta ya no está vigente.</p>
                  </div>
                );
              }
              return (
                <div className="rounded-xl border border-emerald-500/20 bg-emerald-500/10 p-3 space-y-1.5">
                  {titularFunding.accountHolder && (
                    <div className="flex justify-between text-xs">
                      <span className="text-white/60">Titular de cuenta</span>
                      <span className="text-white font-medium">{titularFunding.accountHolder.name}</span>
                    </div>
                  )}
                  {buildTitularBatchFundingLines(titularFunding).map((line) => (
                    <div key={line.label} className={cn(
                      "flex justify-between text-xs",
                      line.kind === "total" && "pt-1.5 border-t border-emerald-500/20 text-sm font-medium",
                      line.kind === "difference" && (line.amountCents === 0 ? "text-emerald-300 font-medium" : "text-amber-300 font-medium"),
                    )}>
                      <span className={line.kind === "difference" ? "" : "text-white/60"}>{line.label}</span>
                      <span className={cn(
                        "font-mono",
                        line.kind === "debt" ? "text-red-400" : line.kind === "credit" ? "text-emerald-400" : line.kind === "difference" ? "" : "text-white"
                      )}>
                        {formatCurrencyCents(line.amountCents)}
                      </span>
                    </div>
                  ))}
                </div>
              );
            }
            const receivedCents = receivedCentsOf(detail.batch);
            const difference = calculateBatchReceivedAppliedDifference(receivedCents, detail.batch.totalReceivedCents);
            if (difference.kind === "exacto") {
              return (
                <div className="flex justify-between items-center px-3 py-2 bg-emerald-500/10 border border-emerald-500/20 rounded-xl">
                  <span className="text-emerald-300 text-sm font-medium">Total recibido</span>
                  <span className="text-white font-mono font-semibold">{formatCurrencyCents(receivedCents)}</span>
                </div>
              );
            }
            const isSobrante = difference.kind === "saldo_a_favor";
            const resolutionSummary = summarizeBatchResolution(detail.accountMovements, detail.amountAdjustments, detail.batch.status);
            return (
              <div className={cn(
                "rounded-xl border p-3 space-y-1.5",
                isSobrante ? "bg-emerald-500/10 border-emerald-500/20" : "bg-red-500/10 border-red-500/20"
              )}>
                <div className="flex justify-between text-xs">
                  <span className="text-white/60">Total recibido real</span>
                  <span className="text-white font-mono font-semibold">{formatCurrencyCents(receivedCents)}</span>
                </div>
                <div className="flex justify-between text-xs">
                  <span className="text-white/60">Total aplicado a cuotas</span>
                  <span className="text-white font-mono">{formatCurrencyCents(detail.batch.totalReceivedCents)}</span>
                </div>
                <div className={cn(
                  "flex justify-between text-sm font-medium pt-1.5 border-t",
                  isSobrante ? "text-emerald-300 border-emerald-500/20" : "text-red-300 border-red-500/20"
                )}>
                  <span>{isSobrante ? "Sobrante" : "Faltante"}</span>
                  <span className="font-mono">{formatCurrencyCents(Math.abs(difference.differenceCents))}</span>
                </div>

                {/* Caso anómalo (nunca debería pasar por diseño del backend):
                    el batch tiene registrada a la vez una resolución de
                    cuenta corriente Y un ajuste de redondeo. Se muestran los
                    DOS bloques de abajo en vez de ocultar cualquiera. */}
                {resolutionSummary.kind === "inconsistent_both" && (
                  <div className="flex items-start gap-2 px-2 py-1.5 bg-amber-500/10 border border-amber-500/20 rounded-lg text-xs text-amber-300">
                    <Info className="w-3.5 h-3.5 flex-shrink-0 mt-0.5" />
                    <span>Se registraron dos resoluciones distintas para este cobro (inconsistencia de datos) — revisar con un administrador.</span>
                  </div>
                )}

                {resolutionSummary.accountMovement && (
                  <>
                    <div className="text-xs text-white/70">
                      <span className="text-white/40">Resolución: </span>
                      {resolutionSummary.accountMovement.action === "saldo_a_favor" ? "Saldo a favor del asegurado" : "Saldo deudor del asegurado"}
                      {resolutionSummary.accountMovement.status === "anulado" && <span className="text-red-400"> (anulada junto con el cobro)</span>}
                    </div>
                    {resolutionSummary.accountMovement.reason && (
                      <p className="text-xs text-white/50 italic">"{resolutionSummary.accountMovement.reason}"</p>
                    )}
                  </>
                )}

                {resolutionSummary.roundingAdjustment && (
                  <>
                    <div className="text-xs text-white/70">
                      <span className="text-white/40">Resolución: </span>
                      {resolutionSummary.roundingAdjustment.label}
                      {!resolutionSummary.roundingAdjustment.contributesToCaja && (
                        <span className="text-red-400"> (cobro anulado — ya no contribuye a Caja)</span>
                      )}
                    </div>
                    <p className="text-xs text-white/50 italic">"{resolutionSummary.roundingAdjustment.reason}"</p>
                  </>
                )}

                {resolutionSummary.kind === "none" && (
                  <div className="text-xs text-white/70">
                    <span className="text-white/40">Resolución: </span>
                    sin resolución registrada
                  </div>
                )}
              </div>
            );
          })()}

          {Object.values(detail.integrity).some((v) => v === false || (Array.isArray(v) && v.length > 0)) && (
            <div className="flex items-start gap-2 px-3 py-2 bg-amber-500/10 border border-amber-500/20 rounded-xl text-xs text-amber-300">
              <Info className="w-3.5 h-3.5 flex-shrink-0 mt-0.5" />
              <span>Se detectaron inconsistencias de integridad en este cobro — revisar con un administrador.</span>
            </div>
          )}

          <p className="text-[11px] text-white/30">{BATCH_CORRECTION_HINT}</p>
        </div>
      </div>
    </div>
  );
}

// ─── Modal "Editar datos" (solo fecha/notas) ────────────────────────────────

function EditBatchModal({ batchId, onClose, onSaved }: { batchId: number; onClose: () => void; onSaved: () => void }) {
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [form, setForm] = useState<BatchEditFormState>(emptyBatchEditForm("", null));

  useEffect(() => {
    api.get(`/api/payment-batches/${batchId}`)
      .then((detail: PaymentBatchDetail) => setForm(emptyBatchEditForm(detail.batch.paymentDate, detail.batch.notes)))
      .catch(() => toast.error("No se pudieron cargar los datos del cobro."))
      .finally(() => setLoading(false));
  }, [batchId]);

  const validation = validateBatchEditForm(form);

  async function handleSave() {
    if (!validation.valid) { toast.error(validation.errorMessage ?? "Revisá los datos."); return; }
    setSaving(true);
    try {
      await api.patch(`/api/payment-batches/${batchId}`, buildBatchPatchPayload(form));
      toast.success("Datos del cobro actualizados.");
      onSaved();
    } catch (err: any) {
      toast.error(err?.body?.error || err?.message || "No se pudieron guardar los cambios.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="fixed inset-0 bg-black/70 flex items-start justify-center z-50 p-4 overflow-y-auto">
      <div className="bg-[#0d1117] border border-white/10 rounded-2xl w-full max-w-md my-4">
        <div className="flex items-center justify-between px-6 py-4 border-b border-white/10">
          <div className="flex items-center gap-2">
            <Pencil className="w-4 h-4 text-white/60" />
            <h2 className="text-lg font-semibold text-white" style={{ fontFamily: "Syne, sans-serif" }}>Editar datos del cobro #{batchId}</h2>
          </div>
          <button onClick={onClose} className="text-white/40 hover:text-white transition-colors"><X className="w-5 h-5" /></button>
        </div>

        {loading ? (
          <div className="p-8 text-center text-white/40 flex items-center justify-center gap-2">
            <Loader2 className="w-4 h-4 animate-spin" /> Cargando...
          </div>
        ) : (
          <div className="p-6 space-y-4">
            <div className="flex items-start gap-2 px-3 py-2 bg-amber-500/10 border border-amber-500/20 rounded-xl text-xs text-amber-300">
              <Info className="w-3.5 h-3.5 flex-shrink-0 mt-0.5" />
              <span>{BATCH_CORRECTION_HINT}</span>
            </div>

            <div>
              <label className="text-xs text-white/50 block mb-1">Fecha de pago *</label>
              <input type="date" value={form.paymentDate} onChange={(e) => setForm((f) => ({ ...f, paymentDate: e.target.value }))}
                className="w-full px-3 py-2 bg-white/5 border border-white/10 rounded-lg text-white text-sm outline-none focus:border-blue-500" />
            </div>
            <div>
              <label className="text-xs text-white/50 block mb-1">Notas</label>
              <textarea value={form.notes} onChange={(e) => setForm((f) => ({ ...f, notes: e.target.value }))} rows={3}
                className="w-full px-3 py-2 bg-white/5 border border-white/10 rounded-lg text-white text-sm outline-none focus:border-blue-500 resize-none" />
            </div>

            <div className="flex justify-end gap-3 pt-1">
              <button onClick={onClose} className="px-4 py-2 bg-white/5 text-white/60 text-sm rounded-lg hover:bg-white/10 transition-all">Cancelar</button>
              <button onClick={handleSave} disabled={saving || !validation.valid}
                className="px-5 py-2 bg-blue-600 hover:bg-blue-500 disabled:opacity-40 text-white text-sm font-medium rounded-lg transition-all flex items-center gap-2">
                {saving && <Loader2 className="w-4 h-4 animate-spin" />}
                Guardar
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

// ─── Modal "Anular cobro" ────────────────────────────────────────────────────

function CancelBatchModal({ batchId, onClose, onCancelled }: { batchId: number; onClose: () => void; onCancelled: () => void }) {
  const [loading, setLoading] = useState(true);
  const [check, setCheck] = useState<PaymentBatchCancelCheckResponse | null>(null);
  const [reason, setReason] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    api.get(`/api/payment-batches/${batchId}/cancel-check`)
      .then(setCheck)
      .catch(() => toast.error("No se pudo verificar si este cobro se puede anular."))
      .finally(() => setLoading(false));
  }, [batchId]);

  async function handleConfirmCancel() {
    if (!isCancelConfirmationValid(check, confirmed)) return;
    setSubmitting(true);
    try {
      await api.post(`/api/payment-batches/${batchId}/cancel`, buildBatchCancelPayload(reason));
      onCancelled();
    } catch (err: any) {
      toast.error(err?.body?.error || err?.message || "No se pudo anular el cobro.");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="fixed inset-0 bg-black/70 flex items-start justify-center z-50 p-4 overflow-y-auto">
      <div className="bg-[#0d1117] border border-red-500/30 rounded-2xl w-full max-w-lg my-4">
        <div className="flex items-center justify-between px-6 py-4 border-b border-white/10">
          <div className="flex items-center gap-2">
            <Ban className="w-4 h-4 text-red-400" />
            <h2 className="text-lg font-semibold text-white" style={{ fontFamily: "Syne, sans-serif" }}>Anular cobro #{batchId}</h2>
          </div>
          <button onClick={onClose} className="text-white/40 hover:text-white transition-colors"><X className="w-5 h-5" /></button>
        </div>

        {loading ? (
          <div className="p-8 text-center text-white/40 flex items-center justify-center gap-2">
            <Loader2 className="w-4 h-4 animate-spin" /> Verificando...
          </div>
        ) : !check ? (
          <div className="p-8 text-center text-white/40">No se pudo verificar este cobro.</div>
        ) : !isBatchTrulyCancellable(check) ? (
          <div className="p-6 space-y-3">
            <div className="flex items-start gap-2 px-3 py-2 bg-red-500/10 border border-red-500/20 rounded-xl text-sm text-red-300">
              <AlertTriangle className="w-4 h-4 flex-shrink-0 mt-0.5" />
              <div>
                <p className="font-medium mb-1">Este cobro no se puede anular todavía.</p>
                <ul className="list-disc list-inside space-y-0.5 text-xs text-red-300/90">
                  {combinedCancelBlockingReasons(check).map((r, i) => <li key={i}>{r}</li>)}
                </ul>
              </div>
            </div>
            <div className="flex justify-end">
              <button onClick={onClose} className="px-4 py-2 bg-white/5 text-white/60 text-sm rounded-lg hover:bg-white/10 transition-all">Cerrar</button>
            </div>
          </div>
        ) : (
          <div className="p-6 space-y-4">
            <div className="bg-white/5 border border-white/10 rounded-xl p-3 space-y-1.5">
              <p className="text-xs text-white/40 uppercase tracking-wider mb-1">Esto es lo que va a pasar</p>
              {describeBatchCancelImpact(check).map((line, i) => (
                <p key={i} className="text-xs text-white/70 flex items-start gap-1.5">
                  <span className="text-white/30">•</span> {line}
                </p>
              ))}
            </div>

            <div>
              <label className="text-xs text-white/50 block mb-1">Motivo (opcional, queda registrado)</label>
              <textarea value={reason} onChange={(e) => setReason(e.target.value)} rows={2}
                placeholder="Ej: error de carga, importe equivocado..."
                className="w-full px-3 py-2 bg-white/5 border border-white/10 rounded-lg text-white text-sm outline-none focus:border-red-500 resize-none" />
            </div>

            <label className="flex items-start gap-2 text-xs text-white/70">
              <input type="checkbox" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} className="accent-red-600 mt-0.5" />
              Confirmo que deseo anular este cobro por lote
            </label>

            <div className="flex justify-end gap-3 pt-1">
              <button onClick={onClose} className="px-4 py-2 bg-white/5 text-white/60 text-sm rounded-lg hover:bg-white/10 transition-all">Cancelar</button>
              <button onClick={handleConfirmCancel} disabled={submitting || !isCancelConfirmationValid(check, confirmed)}
                className="px-5 py-2 bg-red-600 hover:bg-red-500 disabled:opacity-40 text-white text-sm font-medium rounded-lg transition-all flex items-center gap-2">
                {submitting && <Loader2 className="w-4 h-4 animate-spin" />}
                Anular cobro
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

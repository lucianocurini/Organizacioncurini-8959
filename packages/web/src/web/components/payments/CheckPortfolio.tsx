// Registro de cheques (Caja → "Cartera de cheques"). Tres pestañas:
//  - En cartera: disponibles para entregar en una rendición.
//  - A verificar: históricos que figuraban en cartera; se confirman uno por
//    uno cuando se los encuentra físicamente (POST .../confirm-custody).
//  - Utilizados: entregados a una compañía al confirmar una rendición, con
//    fecha, compañía y número de rendición. Si la rendición se anuló, el
//    cheque queda acá con "devolución pendiente" hasta confirmar que la
//    compañía lo devolvió (POST .../confirm-return).
//  - Fuera de cartera (histórico): históricos que un administrador marcó como
//    que ya no están, con la acción masiva de "A verificar" (POST
//    .../mark-out-of-portfolio, migración 0039). No se reconstruye su salida:
//    no son entregas ni cobros, y nunca se ofrecen en Rendiciones.
// Nunca se deduce una entrega de rendiciones viejas: esas solo se muestran
// como dato en "A verificar".
import { useCallback, useEffect, useState } from "react";
import { AlertTriangle, Archive, CheckCircle2, Undo2 } from "lucide-react";

export interface CheckDeliveryInfo {
  id: number;
  status: "entregado" | "devolucion_pendiente" | "devuelto" | string;
  remittanceId: number | null;
  remittanceNumber: number;
  companyName: string;
  deliveredOn: string;
  remittanceCancelledAt: string | null;
  returnedAt: string | null;
}

export interface CheckPortfolioItem {
  id: number;
  checkNumber: string;
  bankName: string;
  drawerName: string | null;
  dueDate: string;
  amountCents: number;
  status: string;
  receivedAt: string;
  deliveredAt: string | null;
  custodyVerification: string | null;
  custodyVerifiedAt: string | null;
  custodyVerifiedByName: string | null;
  origin: { type: "batch" | "payment"; id: number; status: string; date: string | null };
  insuredDisplay: string;
  originCancelled: boolean;
  canConfirmCustody: boolean;
  historicalRemittances: Array<{ remittanceId: number; date: string; status: string }>;
  delivery?: CheckDeliveryInfo | null;
  canConfirmReturn?: boolean;
  /** Histórico pendiente que se puede marcar fuera de cartera (lo decide el servidor). */
  canMarkOutOfPortfolio?: boolean;
  outOfPortfolioAt?: string | null;
  outOfPortfolioByName?: string | null;
}

type TabKey = "enCartera" | "aVerificar" | "utilizados" | "fueraDeCartera";

export interface CheckPortfolioData {
  enCartera: CheckPortfolioItem[];
  aVerificar: CheckPortfolioItem[];
  utilizados: CheckPortfolioItem[];
  fueraDeCartera?: CheckPortfolioItem[];
  totals: Partial<Record<TabKey, { count: number; amountCents: number }>>;
}

const TABS: Array<{ key: TabKey; label: string }> = [
  { key: "enCartera", label: "En cartera" },
  { key: "aVerificar", label: "A verificar" },
  { key: "utilizados", label: "Utilizados" },
  { key: "fueraDeCartera", label: "Fuera de cartera (histórico)" },
];
const EMPTY_TEXT: Record<TabKey, string> = {
  enCartera: "No hay cheques en cartera.",
  aVerificar: "No hay cheques pendientes de verificar.",
  utilizados: "Todavía no se utilizó ningún cheque en una rendición.",
  fueraDeCartera: "No hay cheques históricos marcados fuera de cartera.",
};
const NO_TOTALS = { count: 0, amountCents: 0 };

/** Selección de la acción masiva "Marcar como fuera de cartera" (solo pestaña A verificar). */
export interface OutOfPortfolioSelection {
  selectedIds: ReadonlySet<number>;
  onToggle: (id: number) => void;
  onToggleAll: (ids: number[], select: boolean) => void;
  /** Abre el paso de confirmación con la cantidad a mover. */
  onRequestMark: () => void;
  /** Paso de confirmación abierto: cantidad e importe que se van a mover. */
  pending: { count: number; amountCents: number } | null;
  onConfirmMark: () => void;
  onCancelMark: () => void;
  busy: boolean;
}
const STATUS_LABEL: Record<string, string> = {
  entregado_compania: "Entregado a compañía",
  cobrado: "Cobrado",
  rechazado: "Rechazado",
};

const fmtCents = (cents: number) =>
  (cents / 100).toLocaleString("es-AR", { style: "currency", currency: "ARS", minimumFractionDigits: 2 });
function fmtDay(d: string | null | undefined) {
  if (!d) return "—";
  const [y, m, day] = d.slice(0, 10).split("-");
  return `${day}/${m}/${y}`;
}
function originLabel(o: CheckPortfolioItem["origin"]) {
  return o.type === "batch" ? `Cobro múltiple #${o.id}` : `Pago #${o.id}`;
}

export function CheckPortfolioView({
  data, onConfirm, onConfirmReturn, busyId = null, error = null, tab: controlledTab, onTabChange, selection,
}: {
  data: CheckPortfolioData;
  onConfirm: (check: CheckPortfolioItem) => void;
  onConfirmReturn?: (check: CheckPortfolioItem) => void;
  busyId?: number | null;
  error?: string | null;
  tab?: TabKey;
  onTabChange?: (tab: TabKey) => void;
  /** Sin esta prop no se ofrece la acción masiva. */
  selection?: OutOfPortfolioSelection;
}) {
  const [ownTab, setOwnTab] = useState<TabKey>("enCartera");
  const tab = controlledTab ?? ownTab;
  const setTab = onTabChange ?? setOwnTab;
  const rows = data[tab] ?? [];
  const selectable = tab === "aVerificar" && selection ? rows.filter((r) => r.canMarkOutOfPortfolio) : [];
  const showSelection = selectable.length > 0;
  const selectedCount = selection ? selectable.filter((r) => selection.selectedIds.has(r.id)).length : 0;
  const allSelected = showSelection && selectedCount === selectable.length;

  return (
    <div data-testid="check-portfolio">
      <div className="flex flex-wrap gap-2 mb-3" role="tablist">
        {TABS.map((t) => (
          <button
            key={t.key}
            role="tab"
            aria-selected={tab === t.key}
            data-testid={`check-portfolio-tab-${t.key}`}
            onClick={() => setTab(t.key)}
            className={`text-xs px-3 py-1.5 rounded-lg border ${tab === t.key ? "bg-blue-600 border-blue-500 text-white" : "border-white/10 text-white/60 hover:bg-white/5"}`}
          >
            {t.label} ({(data.totals[t.key] ?? NO_TOTALS).count}) · {fmtCents((data.totals[t.key] ?? NO_TOTALS).amountCents)}
          </button>
        ))}
      </div>

      {tab === "aVerificar" && (
        <p className="text-[11px] text-white/40 mb-2" data-testid="check-portfolio-verify-note">
          Cheques cargados antes de este control que figuraban en cartera. Confirmá cada uno solo cuando lo tengas físicamente en la oficina:
          recién ahí se puede usar en una rendición. Las rendiciones donde aparece son un dato para buscarlo: no prueban que se haya entregado.
        </p>
      )}
      {tab === "aVerificar" && showSelection && selection && (
        <div className="flex flex-wrap items-center gap-3 mb-2 text-xs" data-testid="check-portfolio-bulk-bar">
          <span className="text-white/60" data-testid="check-portfolio-selected-count">
            {selectedCount} seleccionado{selectedCount === 1 ? "" : "s"}
          </span>
          <button
            data-testid="check-portfolio-mark-out"
            disabled={selectedCount === 0 || selection.busy || selection.pending != null}
            onClick={selection.onRequestMark}
            className="flex items-center gap-1 bg-slate-700 hover:bg-slate-600 disabled:opacity-50 text-white px-2.5 py-1 rounded-lg"
          >
            <Archive size={12} /> Marcar como fuera de cartera{selectedCount > 0 ? ` (${selectedCount})` : ""}
          </button>
        </div>
      )}
      {tab === "aVerificar" && selection?.pending && (
        <div className="mb-3 p-3 rounded-lg border border-amber-500/30 bg-amber-500/10 text-xs" role="alertdialog" data-testid="check-portfolio-mark-confirm">
          <p className="text-amber-200 font-medium" data-testid="check-portfolio-mark-confirm-count">
            Se van a mover {selection.pending.count} cheque{selection.pending.count === 1 ? "" : "s"} ({fmtCents(selection.pending.amountCents)}) a
            «Fuera de cartera (histórico)».
          </p>
          <p className="text-white/50 mt-1">
            Salen de «A verificar» y no se podrán usar en rendiciones. No se registran como entregados ni cobrados, no se crean entregas
            ni movimientos de Caja. Si alguno cambió mientras tanto, no se marca ninguno.
          </p>
          <div className="flex gap-2 mt-2">
            <button
              data-testid="check-portfolio-mark-confirm-yes"
              disabled={selection.busy}
              onClick={selection.onConfirmMark}
              className="bg-amber-700 hover:bg-amber-600 disabled:opacity-50 text-white px-2.5 py-1 rounded-lg"
            >
              {selection.busy ? "Guardando…" : `Confirmar (${selection.pending.count})`}
            </button>
            <button
              data-testid="check-portfolio-mark-confirm-no"
              disabled={selection.busy}
              onClick={selection.onCancelMark}
              className="border border-white/10 text-white/70 hover:bg-white/5 px-2.5 py-1 rounded-lg"
            >
              Cancelar
            </button>
          </div>
        </div>
      )}
      {tab === "fueraDeCartera" && (
        <p className="text-[11px] text-white/40 mb-2" data-testid="check-portfolio-out-note">
          Cheques históricos que figuraban en cartera y se marcaron como que ya no están. No se registró cómo salieron (no figuran como
          entregados ni cobrados) y no se pueden usar en rendiciones.
        </p>
      )}
      {tab === "utilizados" && (
        <p className="text-[11px] text-white/40 mb-2" data-testid="check-portfolio-used-note">
          Cheques entregados a una compañía al confirmar una rendición. Si la rendición se anula, el cheque no vuelve solo a cartera:
          confirmá la devolución cuando la compañía lo devuelva.
        </p>
      )}
      {error && <p className="text-xs text-red-400 mb-2" role="alert" data-testid="check-portfolio-error">{error}</p>}

      {rows.length === 0 ? (
        <p className="text-sm text-white/40 py-4 text-center" data-testid="check-portfolio-empty">{EMPTY_TEXT[tab]}</p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-xs text-white/40 border-b border-white/10">
                {showSelection && selection && (
                  <th className="py-2 pr-2 w-6">
                    <input
                      type="checkbox"
                      aria-label="Seleccionar todos los que se pueden marcar"
                      data-testid="check-portfolio-select-all"
                      checked={allSelected}
                      disabled={selection.busy || selection.pending != null}
                      onChange={() => selection.onToggleAll(selectable.map((r) => r.id), !allSelected)}
                    />
                  </th>
                )}
                <th className="py-2 pr-3">Vence</th>
                <th className="py-2 pr-3">Banco / N°</th>
                <th className="py-2 pr-3">Librador</th>
                {tab === "utilizados" ? (
                  <>
                    <th className="py-2 pr-3">Entregado</th>
                    <th className="py-2 pr-3">Compañía</th>
                    <th className="py-2 pr-3">Rendición</th>
                  </>
                ) : (
                  <>
                    <th className="py-2 pr-3">Asegurado</th>
                    <th className="py-2 pr-3">Origen</th>
                  </>
                )}
                <th className="py-2 pr-3 text-right">Importe</th>
                <th className="py-2"></th>
              </tr>
            </thead>
            <tbody>
              {rows.map((chk) => (
                <tr key={chk.id} className="border-b border-white/5 align-top" data-testid={`check-row-${chk.id}`}>
                  {showSelection && selection && (
                    <td className="py-2 pr-2">
                      {chk.canMarkOutOfPortfolio && (
                        <input
                          type="checkbox"
                          aria-label={`Seleccionar cheque ${chk.bankName} N° ${chk.checkNumber}`}
                          data-testid={`check-row-${chk.id}-select`}
                          checked={selection.selectedIds.has(chk.id)}
                          disabled={selection.busy || selection.pending != null}
                          onChange={() => selection.onToggle(chk.id)}
                        />
                      )}
                    </td>
                  )}
                  <td className="py-2 pr-3 text-white/80">{fmtDay(chk.dueDate)}</td>
                  <td className="py-2 pr-3 text-white/80">{chk.bankName} · {chk.checkNumber}</td>
                  <td className="py-2 pr-3 text-white/60">{chk.drawerName ?? "—"}</td>
                  {tab === "utilizados" ? (
                    <>
                      <td className="py-2 pr-3 text-white/70" data-testid={`check-row-${chk.id}-delivered-on`}>
                        {chk.delivery ? fmtDay(chk.delivery.deliveredOn) : (STATUS_LABEL[chk.status] ?? chk.status)}
                      </td>
                      <td className="py-2 pr-3 text-white/70" data-testid={`check-row-${chk.id}-company`}>{chk.delivery?.companyName ?? "—"}</td>
                      <td className="py-2 pr-3 text-white/70" data-testid={`check-row-${chk.id}-remittance`}>
                        {chk.delivery ? `#${chk.delivery.remittanceNumber}` : "—"}
                        {chk.delivery?.status === "devolucion_pendiente" && (
                          <div className="text-[11px] text-orange-400" data-testid={`check-row-${chk.id}-return-pending`}>
                            Rendición anulada · devolución pendiente
                          </div>
                        )}
                      </td>
                    </>
                  ) : (
                    <>
                      <td className="py-2 pr-3 text-white/60">{chk.insuredDisplay}</td>
                      <td className="py-2 pr-3 text-white/60">
                        {originLabel(chk.origin)} · {fmtDay(chk.origin.date)}
                        {tab === "aVerificar" && chk.historicalRemittances.length > 0 && (
                          <div className="text-[11px] text-white/40" data-testid={`check-row-${chk.id}-remittances`}>
                            Figura en rendición {chk.historicalRemittances.map((r) => `#${r.remittanceId} (${fmtDay(r.date)})`).join(", ")}
                          </div>
                        )}
                        {tab === "fueraDeCartera" && chk.outOfPortfolioAt && (
                          <div className="text-[11px] text-white/40" data-testid={`check-row-${chk.id}-out`}>
                            Marcado fuera de cartera{chk.outOfPortfolioByName ? ` por ${chk.outOfPortfolioByName}` : ""} · {fmtDay(chk.outOfPortfolioAt)}
                          </div>
                        )}
                        {chk.custodyVerification === "verificado" && (
                          <div className="text-[11px] text-emerald-400/70" data-testid={`check-row-${chk.id}-verified`}>
                            Verificado{chk.custodyVerifiedByName ? ` por ${chk.custodyVerifiedByName}` : ""} · {fmtDay(chk.custodyVerifiedAt)}
                          </div>
                        )}
                      </td>
                    </>
                  )}
                  <td className="py-2 pr-3 text-right text-white font-medium">{fmtCents(chk.amountCents)}</td>
                  <td className="py-2 text-right">
                    {tab === "aVerificar" && chk.canConfirmCustody && (
                      <button
                        data-testid={`check-row-${chk.id}-confirm`}
                        disabled={busyId != null}
                        onClick={() => onConfirm(chk)}
                        className="flex items-center gap-1 text-xs bg-emerald-700 hover:bg-emerald-600 disabled:opacity-50 text-white px-2.5 py-1 rounded-lg whitespace-nowrap"
                      >
                        <CheckCircle2 size={12} /> {busyId === chk.id ? "Guardando…" : "Está en la oficina"}
                      </button>
                    )}
                    {tab === "aVerificar" && chk.originCancelled && (
                      <span className="flex items-center gap-1 text-[11px] text-orange-400 whitespace-nowrap" data-testid={`check-row-${chk.id}-origin-cancelled`}>
                        <AlertTriangle size={12} /> Cobro anulado: revisar
                      </span>
                    )}
                    {tab === "utilizados" && chk.canConfirmReturn && onConfirmReturn && (
                      <button
                        data-testid={`check-row-${chk.id}-confirm-return`}
                        disabled={busyId != null}
                        onClick={() => onConfirmReturn(chk)}
                        className="flex items-center gap-1 text-xs bg-orange-700 hover:bg-orange-600 disabled:opacity-50 text-white px-2.5 py-1 rounded-lg whitespace-nowrap"
                      >
                        <Undo2 size={12} /> {busyId === chk.id ? "Guardando…" : "Confirmar devolución"}
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function askConfirmation(message: string): boolean {
  return typeof window !== "undefined" && typeof window.confirm === "function" ? window.confirm(message) : true;
}

/** Carga el registro de cheques y ejecuta sus acciones. `client` es inyectable para tests. */
export function CheckPortfolioPanel({ client }: {
  client: { get: (path: string) => Promise<any>; post: (path: string, body: any) => Promise<any> };
}) {
  const [data, setData] = useState<CheckPortfolioData | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<number | null>(null);
  const [tab, setTab] = useState<TabKey>("enCartera");
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<number>>(new Set());
  const [pendingMark, setPendingMark] = useState<{ ids: number[]; count: number; amountCents: number } | null>(null);
  const [markBusy, setMarkBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const next: CheckPortfolioData = await client.get("/api/cash/check-portfolio");
      setData(next);
      setLoadError(false);
      // La selección solo conserva cheques que siguen elegibles en la lista nueva.
      const eligible = new Set(next.aVerificar.filter((r) => r.canMarkOutOfPortfolio).map((r) => r.id));
      setSelectedIds((prev) => new Set([...prev].filter((id) => eligible.has(id))));
    } catch {
      setLoadError(true);
    }
  }, [client]);

  function requestMark() {
    if (!data) return;
    const rows = data.aVerificar.filter((r) => r.canMarkOutOfPortfolio && selectedIds.has(r.id));
    if (rows.length === 0) return;
    setActionError(null);
    setPendingMark({ ids: rows.map((r) => r.id), count: rows.length, amountCents: rows.reduce((s, r) => s + r.amountCents, 0) });
  }

  async function confirmMark() {
    if (!pendingMark || markBusy) return;
    setMarkBusy(true);
    setActionError(null);
    try {
      await client.post("/api/cash/check-portfolio/mark-out-of-portfolio", { checkIds: pendingMark.ids, expectedCount: pendingMark.count });
      setSelectedIds(new Set());
    } catch (e: any) {
      setActionError(e?.message || "No se pudieron marcar los cheques. No se marcó ninguno.");
    } finally {
      setPendingMark(null);
      setMarkBusy(false);
      await load();
    }
  }

  useEffect(() => { load(); }, [load]);

  async function run(chk: CheckPortfolioItem, message: string, path: string, fallbackError: string) {
    if (!askConfirmation(message)) return;
    setBusyId(chk.id);
    setActionError(null);
    try {
      await client.post(path, {});
    } catch (e: any) {
      setActionError(e?.message || fallbackError);
    } finally {
      setBusyId(null);
      await load();
    }
  }

  const label = (chk: CheckPortfolioItem) => `${chk.bankName} N° ${chk.checkNumber} por ${fmtCents(chk.amountCents)}`;

  if (loadError) {
    return (
      <p className="text-sm text-red-400" role="alert" data-testid="check-portfolio-load-error">
        No se pudo cargar la cartera de cheques. <button className="underline" onClick={load}>Reintentar</button>
      </p>
    );
  }
  if (!data) return <p className="text-sm text-white/40">Cargando cartera de cheques…</p>;
  return (
    <CheckPortfolioView
      data={data}
      busyId={busyId}
      error={actionError}
      tab={tab}
      onTabChange={(t) => { setTab(t); setPendingMark(null); }}
      selection={{
        selectedIds,
        onToggle: (id) => setSelectedIds((prev) => {
          const next = new Set(prev);
          if (next.has(id)) next.delete(id); else next.add(id);
          return next;
        }),
        onToggleAll: (ids, select) => setSelectedIds((prev) => {
          const next = new Set(prev);
          for (const id of ids) { if (select) next.add(id); else next.delete(id); }
          return next;
        }),
        onRequestMark: requestMark,
        pending: pendingMark ? { count: pendingMark.count, amountCents: pendingMark.amountCents } : null,
        onConfirmMark: confirmMark,
        onCancelMark: () => setPendingMark(null),
        busy: markBusy,
      }}
      onConfirm={(chk) => run(chk, `¿Confirmás que el cheque ${label(chk)} está físicamente en la oficina?`,
        `/api/cash/check-portfolio/${chk.id}/confirm-custody`, "No se pudo confirmar el cheque.")}
      onConfirmReturn={(chk) => run(chk, `¿Confirmás que la compañía devolvió el cheque ${label(chk)} y está físicamente en la oficina? Vuelve a En cartera.`,
        `/api/cash/check-portfolio/${chk.id}/confirm-return`, "No se pudo confirmar la devolución.")}
    />
  );
}

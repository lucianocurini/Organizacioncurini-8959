// Registro de cheques (Caja → "Cartera de cheques"). Tres pestañas:
//  - En cartera: disponibles para entregar en una rendición.
//  - A verificar: históricos que figuraban en cartera; se confirman uno por
//    uno cuando se los encuentra físicamente (POST .../confirm-custody).
//  - Utilizados: entregados a una compañía al confirmar una rendición, con
//    fecha, compañía y número de rendición. Si la rendición se anuló, el
//    cheque queda acá con "devolución pendiente" hasta confirmar que la
//    compañía lo devolvió (POST .../confirm-return).
// Nunca se deduce una entrega de rendiciones viejas: esas solo se muestran
// como dato en "A verificar".
import { useCallback, useEffect, useState } from "react";
import { AlertTriangle, CheckCircle2, Undo2 } from "lucide-react";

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
}

type TabKey = "enCartera" | "aVerificar" | "utilizados";

export interface CheckPortfolioData {
  enCartera: CheckPortfolioItem[];
  aVerificar: CheckPortfolioItem[];
  utilizados: CheckPortfolioItem[];
  totals: Record<TabKey, { count: number; amountCents: number }>;
}

const TABS: Array<{ key: TabKey; label: string }> = [
  { key: "enCartera", label: "En cartera" },
  { key: "aVerificar", label: "A verificar" },
  { key: "utilizados", label: "Utilizados" },
];
const EMPTY_TEXT: Record<TabKey, string> = {
  enCartera: "No hay cheques en cartera.",
  aVerificar: "No hay cheques pendientes de verificar.",
  utilizados: "Todavía no se utilizó ningún cheque en una rendición.",
};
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
  data, onConfirm, onConfirmReturn, busyId = null, error = null, tab: controlledTab, onTabChange,
}: {
  data: CheckPortfolioData;
  onConfirm: (check: CheckPortfolioItem) => void;
  onConfirmReturn?: (check: CheckPortfolioItem) => void;
  busyId?: number | null;
  error?: string | null;
  tab?: TabKey;
  onTabChange?: (tab: TabKey) => void;
}) {
  const [ownTab, setOwnTab] = useState<TabKey>("enCartera");
  const tab = controlledTab ?? ownTab;
  const setTab = onTabChange ?? setOwnTab;
  const rows = data[tab];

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
            {t.label} ({data.totals[t.key].count}) · {fmtCents(data.totals[t.key].amountCents)}
          </button>
        ))}
      </div>

      {tab === "aVerificar" && (
        <p className="text-[11px] text-white/40 mb-2" data-testid="check-portfolio-verify-note">
          Cheques cargados antes de este control que figuraban en cartera. Confirmá cada uno solo cuando lo tengas físicamente en la oficina:
          recién ahí se puede usar en una rendición. Las rendiciones donde aparece son un dato para buscarlo: no prueban que se haya entregado.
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

  const load = useCallback(async () => {
    try {
      setData(await client.get("/api/cash/check-portfolio"));
      setLoadError(false);
    } catch {
      setLoadError(true);
    }
  }, [client]);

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
      onTabChange={setTab}
      onConfirm={(chk) => run(chk, `¿Confirmás que el cheque ${label(chk)} está físicamente en la oficina?`,
        `/api/cash/check-portfolio/${chk.id}/confirm-custody`, "No se pudo confirmar el cheque.")}
      onConfirmReturn={(chk) => run(chk, `¿Confirmás que la compañía devolvió el cheque ${label(chk)} y está físicamente en la oficina? Vuelve a En cartera.`,
        `/api/cash/check-portfolio/${chk.id}/confirm-return`, "No se pudo confirmar la devolución.")}
    />
  );
}

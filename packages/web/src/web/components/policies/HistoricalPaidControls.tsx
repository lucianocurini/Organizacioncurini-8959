// Pólizas → Detalle → Cuotas: "Marcar como pagadas (histórico)" y "Revertir
// marca histórica" (Migración 0040). Marcar: cualquier usuario autenticado.
// Revertir: solo administradores (canRevert); sin ese permiso la barra no
// ofrece revertir y el servidor responde 403 igual.
//
// Una sola confirmación por lote, con motivo obligatorio. Nunca registra un
// cobro ni toca Caja, cuenta corriente o Rendiciones: solo marca el estado
// con su auditoría. Si el servidor rechaza el lote (alguna cuota no es
// elegible o cambió mientras tanto), se muestra cuál y por qué y no se aplicó
// nada.
import { useState } from "react";
import { formatCurrencyCents, formatDate } from "@/lib/utils";
import { formatArgentinaTimestampLabel } from "../../../lib/dates/argentina-date";
import {
  historicalPaidSelectionMode, historicalPaidSelectionTotalCents, type HistoricalPaidInstallmentView,
} from "@/lib/historical-paid-selection";

export interface HistoricalPaidClient {
  post: (path: string, body: any) => Promise<any>;
}

interface Problem { installmentId: number; number: number | null; reasons: string[] }

export function HistoricalPaidBar({ client, policyId, canRevert, selected, onClear, onDone }: {
  client: HistoricalPaidClient;
  policyId: number;
  /** Solo un administrador puede revertir la marca (el servidor lo vuelve a exigir). */
  canRevert: boolean;
  /** Cuotas seleccionadas, en el orden de la tabla. */
  selected: HistoricalPaidInstallmentView[];
  onClear: () => void;
  /** Después de aplicar: recargar la póliza y su auditoría. */
  onDone: (message: string) => void;
}) {
  const mode = historicalPaidSelectionMode(selected);
  const [open, setOpen] = useState<"mark" | "revert" | null>(null);
  const [reason, setReason] = useState("");
  const [ack, setAck] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [problems, setProblems] = useState<Problem[]>([]);

  const totalCents = historicalPaidSelectionTotalCents(selected);
  const close = () => { setOpen(null); setReason(""); setAck(false); setError(null); setProblems([]); };
  const start = (action: "mark" | "revert") => {
    if (action === "revert" && !canRevert) return;
    setOpen(action); setReason(""); setAck(false); setError(null); setProblems([]);
  };

  async function submit() {
    if (!open || reason.trim() === "" || !ack || submitting) return;
    setSubmitting(true);
    setError(null);
    setProblems([]);
    try {
      const path = `/api/policies/${policyId}/installments/historical-paid/${open === "mark" ? "mark" : "revert"}`;
      const r = await client.post(path, { installmentIds: selected.map((i) => i.id), reason: reason.trim() });
      const n = r?.installments?.length ?? selected.length;
      const msg = open === "mark"
        ? `${n} cuota${n === 1 ? "" : "s"} marcada${n === 1 ? "" : "s"} como pagada${n === 1 ? "" : "s"} (histórico).`
        : `Marca histórica revertida en ${n} cuota${n === 1 ? "" : "s"}: vuelven a estar disponibles para cobrar.`;
      close();
      onClear();
      onDone(msg);
    } catch (e: any) {
      setError(e?.message || "No se pudo aplicar.");
      setProblems(Array.isArray(e?.body?.problems) ? e.body.problems : []);
    } finally {
      setSubmitting(false);
    }
  }

  if (mode === "empty") {
    return (
      <p className="mb-3 text-[11px] text-gray-600" data-testid="hist-paid-hint">
        {canRevert
          ? "Tildá cuotas pendientes o vencidas para marcarlas como pagadas (histórico), o cuotas con esa marca para revertirla."
          : "Tildá cuotas pendientes o vencidas para marcarlas como pagadas (histórico). Revertir una marca lo hace un administrador."}
      </p>
    );
  }

  return (
    <div className="mb-3" data-testid="hist-paid-bar">
      <div className="flex items-center gap-2 flex-wrap bg-[#111827] border border-sky-500/20 rounded-xl px-4 py-2.5">
        <span className="text-xs text-gray-300">
          {selected.length} cuota{selected.length === 1 ? "" : "s"} seleccionada{selected.length === 1 ? "" : "s"} · {formatCurrencyCents(totalCents)}
        </span>
        {mode === "mark" && (
          <button type="button" data-testid="hist-paid-open-mark" onClick={() => start("mark")}
            className="text-xs px-3 py-1 bg-sky-500/15 text-sky-300 border border-sky-500/30 rounded-lg hover:bg-sky-500/25">
            Marcar como pagadas (histórico)
          </button>
        )}
        {mode === "revert" && !canRevert && (
          <span className="text-xs text-amber-400" data-testid="hist-paid-revert-admin-only">
            Solo un administrador puede revertir la marca histórica.
          </span>
        )}
        {mode === "revert" && canRevert && (
          <button type="button" data-testid="hist-paid-open-revert" onClick={() => start("revert")}
            className="text-xs px-3 py-1 bg-amber-500/15 text-amber-300 border border-amber-500/30 rounded-lg hover:bg-amber-500/25">
            Revertir marca histórica
          </button>
        )}
        {mode === "mixed" && (
          <span className="text-xs text-amber-400" data-testid="hist-paid-mixed">
            La selección mezcla cuotas a marcar con cuotas ya marcadas: elegí solo un tipo.
          </span>
        )}
        <button type="button" data-testid="hist-paid-clear" onClick={onClear} className="ml-auto text-xs text-gray-500 hover:text-white">
          Limpiar selección
        </button>
      </div>

      {open && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60" data-testid="hist-paid-modal">
          <div className="bg-[#111827] border border-[#1f2937] rounded-xl w-full max-w-lg mx-4 p-5 space-y-3">
            <h3 className="text-sm font-semibold text-white">
              {open === "mark" ? "Marcar como pagadas (histórico)" : "Revertir marca histórica"}
            </h3>
            <p className="text-xs text-gray-400">
              {open === "mark"
                ? "Se registra que estas cuotas se pagaron fuera de la oficina. No se registra ningún cobro ni movimiento de Caja, cuenta corriente o Rendiciones, y no cambian importes, vencimientos ni notas."
                : "Las cuotas vuelven a pendiente o vencida según su vencimiento y quedan disponibles para cobrar. La marca original queda en la auditoría."}
            </p>
            <div className="max-h-48 overflow-y-auto border border-[#1f2937] rounded-lg">
              <table className="w-full text-xs" data-testid="hist-paid-modal-list">
                <thead><tr className="text-gray-500"><th className="text-left px-3 py-1.5">#</th><th className="text-left px-3 py-1.5">Vencimiento</th><th className="text-right px-3 py-1.5">Importe</th></tr></thead>
                <tbody>
                  {selected.map((i) => (
                    <tr key={i.id} className="border-t border-[#1f2937] text-gray-300">
                      <td className="px-3 py-1.5 font-mono">{i.number}</td>
                      <td className="px-3 py-1.5">{formatDate(i.dueDate)}</td>
                      <td className="px-3 py-1.5 text-right font-mono">{formatCurrencyCents(Math.round(i.amount * 100))}</td>
                    </tr>
                  ))}
                </tbody>
                <tfoot><tr className="border-t border-[#1f2937] text-white"><td className="px-3 py-1.5" colSpan={2}>Total ({selected.length})</td><td className="px-3 py-1.5 text-right font-mono" data-testid="hist-paid-modal-total">{formatCurrencyCents(totalCents)}</td></tr></tfoot>
              </table>
            </div>
            <label className="block text-xs text-gray-400">
              Motivo (obligatorio)
              <textarea data-testid="hist-paid-reason" value={reason} onChange={(e) => setReason(e.target.value)} rows={2} maxLength={500}
                placeholder={open === "mark" ? "Ej.: pagó directamente en la compañía (comprobante en carpeta)" : "Ej.: se marcó por error"}
                className="mt-1 w-full px-2 py-1.5 bg-[#1f2937] border border-[#374151] rounded text-white text-xs outline-none focus:border-sky-500" />
            </label>
            <label className="flex items-start gap-2 text-xs text-gray-300">
              <input type="checkbox" data-testid="hist-paid-ack" checked={ack} onChange={(e) => setAck(e.target.checked)} className="mt-0.5" />
              {open === "mark"
                ? "Entiendo que no se registra ningún cobro ni movimiento de Caja: solo cambia el estado, con esta auditoría."
                : "Entiendo que estas cuotas vuelven a quedar pendientes de cobro."}
            </label>
            {error && (
              <div className="bg-red-500/10 border border-red-500/20 rounded-lg p-2.5 text-xs text-red-300" data-testid="hist-paid-error">
                <p>{error}</p>
                {problems.length > 0 && (
                  <ul className="mt-1 space-y-0.5" data-testid="hist-paid-problems">
                    {problems.map((p) => (
                      <li key={p.installmentId}>· Cuota {p.number != null ? `#${p.number}` : `id ${p.installmentId}`}: {p.reasons.join("; ")}.</li>
                    ))}
                  </ul>
                )}
              </div>
            )}
            <div className="flex gap-2 justify-end">
              <button type="button" onClick={close} className="text-xs px-3 py-1.5 bg-[#1f2937] text-gray-400 rounded-lg hover:bg-[#374151]">Cancelar</button>
              <button type="button" data-testid="hist-paid-confirm" onClick={submit} disabled={reason.trim() === "" || !ack || submitting}
                className="text-xs px-3 py-1.5 bg-sky-600 text-white font-medium rounded-lg hover:bg-sky-500 disabled:opacity-40">
                {submitting ? "Aplicando…" : open === "mark" ? `Marcar ${selected.length} como pagadas` : `Revertir ${selected.length}`}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export interface HistoricalPaidEventView {
  id: number;
  operationId: string;
  installmentId: number;
  installmentNumber: number;
  installmentDueDate: string;
  action: "marcar" | "revertir" | string;
  previousStatus: string;
  newStatus: string;
  reason: string;
  revertsEventId: number | null;
  createdAt: string | number | null;
  createdByName: string | null;
}

/** Auditoría de solo lectura: cada marca y cada reversión, con fecha, usuario y motivo. */
export function HistoricalPaidAudit({ events }: { events: HistoricalPaidEventView[] }) {
  if (events.length === 0) return null;
  return (
    <div className="mt-4 bg-[#111827] border border-sky-500/20 rounded-xl overflow-hidden" data-testid="hist-paid-audit">
      <div className="px-4 py-2.5 border-b border-sky-500/20 bg-sky-500/5">
        <h3 className="text-xs font-semibold text-sky-300 uppercase tracking-wider">Pagadas (histórico) — auditoría ({events.length})</h3>
      </div>
      <div className="overflow-x-auto">
        <table className="w-full text-xs min-w-[640px]">
          <thead>
            <tr className="text-[11px] text-gray-500 border-b border-[#1f2937]">
              <th className="text-left px-4 py-2 font-medium">Fecha</th>
              <th className="text-left px-3 py-2 font-medium">Acción</th>
              <th className="text-left px-3 py-2 font-medium">Cuota</th>
              <th className="text-left px-3 py-2 font-medium">Estado</th>
              <th className="text-left px-3 py-2 font-medium">Usuario</th>
              <th className="text-left px-3 py-2 font-medium">Motivo</th>
            </tr>
          </thead>
          <tbody>
            {events.map((e) => (
              <tr key={e.id} className="border-b border-[#1f2937] last:border-0 text-gray-300" data-testid={`hist-paid-event-${e.id}`}>
                <td className="px-4 py-2">{formatArgentinaTimestampLabel(e.createdAt) ?? "—"}</td>
                <td className="px-3 py-2">{e.action === "marcar" ? "Marcada pagada (histórico)" : "Marca revertida"}</td>
                <td className="px-3 py-2 font-mono">#{e.installmentNumber} · {formatDate(e.installmentDueDate)}</td>
                <td className="px-3 py-2">{e.previousStatus} → {e.newStatus}</td>
                <td className="px-3 py-2">{e.createdByName ?? "—"}</td>
                <td className="px-3 py-2 text-gray-400">{e.reason}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

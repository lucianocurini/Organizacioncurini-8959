// Nueva rendición → "Cómo se paga a la compañía" → Cheque. Lista los cheques
// En cartera (de cualquier cobro individual o lote, sin filtrar por póliza,
// cuota ni cobro) para elegir cuáles se entregan, cada uno por su importe
// completo, y la compañía que los recibe. La entrega se registra recién al
// confirmar la rendición.
import { type AvailableCheck, chequeSelectionError, sumCheckCents } from "@/lib/rendicion-checks";

const fmtCents = (cents: number) =>
  (cents / 100).toLocaleString("es-AR", { style: "currency", currency: "ARS", minimumFractionDigits: 2 });
function fmtDay(d: string | null | undefined) {
  if (!d) return "—";
  const [y, m, day] = d.slice(0, 10).split("-");
  return `${day}/${m}/${y}`;
}

export function RendicionChequesPicker({
  available, loadError = false, selectedIds, onChangeSelected, companies, companyId, onChangeCompany, destinationCents,
}: {
  available: AvailableCheck[] | null;
  loadError?: boolean;
  selectedIds: number[];
  onChangeSelected: (ids: number[]) => void;
  companies: Array<{ id: number; name: string }>;
  companyId: number | null;
  onChangeCompany: (id: number | null) => void;
  /** Importe que se rinde a la compañía elegida (centavos). */
  destinationCents: number;
}) {
  const selected = (available ?? []).filter((c) => selectedIds.includes(c.id));
  const totalCents = sumCheckCents(selected);
  const companyName = companies.find((c) => c.id === companyId)?.name ?? null;
  const error = chequeSelectionError({ selectedTotalCents: totalCents, companyId, companyName, destinationCents });

  function toggle(id: number) {
    onChangeSelected(selectedIds.includes(id) ? selectedIds.filter((x) => x !== id) : [...selectedIds, id]);
  }

  return (
    <div className="mt-3 border border-yellow-500/20 rounded-lg p-3" data-testid="rendicion-cheques-picker">
      <div className="flex items-center justify-between mb-2">
        <p className="text-xs text-yellow-400">Cheques de cartera a entregar</p>
        <p className="text-xs text-white/60" data-testid="rendicion-cheques-total">Total en cheques: {fmtCents(totalCents)}</p>
      </div>
      <p className="text-[11px] text-white/40 mb-2">
        Cada cheque se entrega por su importe completo y puede venir de cualquier cobro. Si no alcanza, completá con otro medio.
        Los cheques "A verificar" no aparecen hasta confirmar que están en la oficina.
      </p>
      {loadError ? (
        <p className="text-xs text-red-400" role="alert" data-testid="rendicion-cheques-load-error">No se pudieron cargar los cheques en cartera.</p>
      ) : available == null ? (
        <p className="text-xs text-white/40">Cargando cheques…</p>
      ) : available.length === 0 ? (
        <p className="text-xs text-white/40" data-testid="rendicion-cheques-empty">No hay cheques disponibles en cartera.</p>
      ) : (
        <div className="space-y-1 max-h-40 overflow-y-auto">
          {available.map((chk) => (
            <label key={chk.id} className="flex items-center gap-2 text-xs text-white/70 cursor-pointer" data-testid={`rendicion-cheque-${chk.id}`}>
              <input type="checkbox" checked={selectedIds.includes(chk.id)} onChange={() => toggle(chk.id)} data-testid={`rendicion-cheque-${chk.id}-check`} />
              <span className="flex-1 truncate">
                {chk.bankName} N° {chk.checkNumber} · vence {fmtDay(chk.dueDate)} · {chk.drawerName ?? "sin librador"} · {chk.insuredDisplay}
              </span>
              <span className="text-white font-medium shrink-0">{fmtCents(chk.amountCents)}</span>
            </label>
          ))}
        </div>
      )}
      {selected.length > 0 && (
        <div className="mt-2">
          <label className="text-xs text-white/50 mb-1 block">Compañía que recibe los cheques *</label>
          <select
            value={companyId ?? ""}
            onChange={(e) => onChangeCompany(e.target.value ? Number(e.target.value) : null)}
            data-testid="rendicion-cheques-company"
            className="w-full px-3 py-2 bg-[#0a0f1e] border border-white/10 rounded-lg text-sm text-white focus:outline-none focus:border-blue-500"
          >
            <option value="">Elegí la compañía…</option>
            {companies.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
          {companyId != null && (
            <p className="text-[11px] text-white/40 mt-1" data-testid="rendicion-cheques-destination">
              Se rinde a {companyName}: {fmtCents(destinationCents)}
            </p>
          )}
        </div>
      )}
      {error && <p className="text-xs text-red-400 mt-2" role="alert" data-testid="rendicion-cheques-error">{error}</p>}
    </div>
  );
}

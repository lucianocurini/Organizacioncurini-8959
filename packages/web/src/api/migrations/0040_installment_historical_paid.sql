-- Migración 0040: cuotas "Pagada (histórico)" — pagadas fuera de la oficina.
--
-- ── Contexto ──────────────────────────────────────────────────────────────
-- Hay cuotas que el asegurado pagó antes de que existiera el sistema (o por
-- fuera de la oficina) y siguen figurando pendientes/vencidas. Un
-- administrador las marca como pagadas en lote desde Pólizas → Detalle →
-- Cuotas (POST /api/policies/:id/installments/historical-paid/mark), con
-- motivo obligatorio. Nunca se crea un pago, ni un movimiento de Caja,
-- cuenta corriente o Rendiciones; importe, vencimiento y nota no cambian.
--
-- ── Cambio (puramente aditivo, sin recrear tablas ni backfill) ────────────
-- 1. installment_historical_paid_events: auditoría de SOLO ALTA. Un evento
--    por cuota y por acción ('marcar' / 'revertir'); operation_id agrupa el
--    lote. Revertir agrega un evento nuevo que apunta al original
--    (reverts_event_id): el evento original nunca se edita ni se borra.
-- 2. policy_installments.historical_paid_event_id: el evento 'marcar'
--    vigente. NULL = sin marca. La cuota sigue en status='pagada', así que
--    todos los filtros existentes (cobrar, rendir, anular póliza, rehacer
--    plan) la tratan como pagada sin cambios; la marca solo distingue el
--    origen. Las cuotas que ya se marcaron "pagada" a mano con el lápiz NO
--    se reclasifican: quedan con NULL.
-- 3. Triggers de protección: mientras una cuota tenga la marca, ningún pago
--    no anulado puede apuntarle (alta o cambio) ni puede rendirse
--    (remittance_items source='installment'). Garantiza a nivel base que un
--    cobro o una rendición concurrente con el marcado no prosperen los dos.
--    No dependen de que el código los conozca: la versión anterior de la app
--    nunca carga la columna, así que nunca los dispara.
-- 4. Triggers de la marca en policy_installments:
--    - con marca vigente el estado solo puede ser 'pagada' (ni el lápiz de
--      una versión anterior de la app puede cambiarlo; como el UPDATE entero
--      se aborta, tampoco quedan cambios parciales de importe/nota/fecha);
--    - la marca solo se limpia si ya existe el evento 'revertir' que la
--      revierte (la reversión oficial lo registra y en la MISMA sentencia
--      limpia la marca y devuelve el estado);
--    - la marca solo puede apuntar a un evento 'marcar' de esa misma cuota;
--    - ninguna cuota nace con marca.

CREATE TABLE installment_historical_paid_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  operation_id TEXT NOT NULL,
  installment_id INTEGER NOT NULL REFERENCES policy_installments(id),
  policy_id INTEGER NOT NULL REFERENCES policies(id),
  action TEXT NOT NULL CHECK (action IN ('marcar', 'revertir')),
  previous_status TEXT NOT NULL,
  new_status TEXT NOT NULL,
  reason TEXT NOT NULL CHECK (length(trim(reason)) > 0),
  reverts_event_id INTEGER REFERENCES installment_historical_paid_events(id),
  created_by INTEGER NOT NULL REFERENCES users(id),
  created_at INTEGER NOT NULL,
  CHECK ((action = 'revertir') = (reverts_event_id IS NOT NULL))
);
--> statement-breakpoint
CREATE INDEX installment_historical_paid_events_installment_idx ON installment_historical_paid_events (installment_id);
--> statement-breakpoint
CREATE INDEX installment_historical_paid_events_operation_idx ON installment_historical_paid_events (operation_id);
--> statement-breakpoint
ALTER TABLE policy_installments ADD COLUMN historical_paid_event_id INTEGER REFERENCES installment_historical_paid_events(id);
--> statement-breakpoint
CREATE TRIGGER installment_historical_paid_events_no_update
BEFORE UPDATE ON installment_historical_paid_events
BEGIN
  SELECT RAISE(ABORT, 'installment_historical_paid_events es de solo alta: no se edita.');
END;
--> statement-breakpoint
CREATE TRIGGER installment_historical_paid_events_no_delete
BEFORE DELETE ON installment_historical_paid_events
BEGIN
  SELECT RAISE(ABORT, 'installment_historical_paid_events es de solo alta: no se borra.');
END;
--> statement-breakpoint
CREATE TRIGGER payments_block_historical_paid_insert
BEFORE INSERT ON payments
WHEN NEW.installment_id IS NOT NULL AND NEW.status <> 'anulado'
  AND EXISTS (SELECT 1 FROM policy_installments WHERE id = NEW.installment_id AND historical_paid_event_id IS NOT NULL)
BEGIN
  SELECT RAISE(ABORT, 'CUOTA_PAGADA_HISTORICA: la cuota está marcada como pagada (histórico) y no admite cobros.');
END;
--> statement-breakpoint
CREATE TRIGGER payments_block_historical_paid_update
BEFORE UPDATE OF installment_id, status ON payments
WHEN NEW.installment_id IS NOT NULL AND NEW.status <> 'anulado'
  AND EXISTS (SELECT 1 FROM policy_installments WHERE id = NEW.installment_id AND historical_paid_event_id IS NOT NULL)
BEGIN
  SELECT RAISE(ABORT, 'CUOTA_PAGADA_HISTORICA: la cuota está marcada como pagada (histórico) y no admite cobros.');
END;
--> statement-breakpoint
CREATE TRIGGER remittance_items_block_historical_paid_insert
BEFORE INSERT ON remittance_items
WHEN NEW.source = 'installment' AND NEW.source_id IS NOT NULL
  AND EXISTS (SELECT 1 FROM policy_installments WHERE id = NEW.source_id AND historical_paid_event_id IS NOT NULL)
BEGIN
  SELECT RAISE(ABORT, 'CUOTA_PAGADA_HISTORICA: la cuota está marcada como pagada (histórico) y no se puede rendir.');
END;
--> statement-breakpoint
CREATE TRIGGER policy_installments_historical_paid_status
BEFORE UPDATE OF status, historical_paid_event_id ON policy_installments
WHEN NEW.historical_paid_event_id IS NOT NULL AND NEW.status <> 'pagada'
BEGIN
  SELECT RAISE(ABORT, 'CUOTA_PAGADA_HISTORICA: con la marca histórica vigente el estado debe seguir siendo pagada; usá «Revertir marca histórica».');
END;
--> statement-breakpoint
CREATE TRIGGER policy_installments_historical_paid_clear
BEFORE UPDATE OF historical_paid_event_id ON policy_installments
WHEN OLD.historical_paid_event_id IS NOT NULL
  AND (NEW.historical_paid_event_id IS NULL OR NEW.historical_paid_event_id <> OLD.historical_paid_event_id)
  AND NOT EXISTS (SELECT 1 FROM installment_historical_paid_events
                  WHERE action = 'revertir' AND installment_id = OLD.id AND reverts_event_id = OLD.historical_paid_event_id)
BEGIN
  SELECT RAISE(ABORT, 'CUOTA_PAGADA_HISTORICA: la marca histórica solo se quita con la reversión oficial (evento revertir con motivo).');
END;
--> statement-breakpoint
CREATE TRIGGER policy_installments_historical_paid_set
BEFORE UPDATE OF historical_paid_event_id ON policy_installments
WHEN NEW.historical_paid_event_id IS NOT NULL
  AND (OLD.historical_paid_event_id IS NULL OR NEW.historical_paid_event_id <> OLD.historical_paid_event_id)
  AND NOT EXISTS (SELECT 1 FROM installment_historical_paid_events
                  WHERE id = NEW.historical_paid_event_id AND action = 'marcar' AND installment_id = NEW.id)
BEGIN
  SELECT RAISE(ABORT, 'CUOTA_PAGADA_HISTORICA: la marca histórica debe apuntar a un evento marcar de esta misma cuota.');
END;
--> statement-breakpoint
CREATE TRIGGER policy_installments_historical_paid_insert
BEFORE INSERT ON policy_installments
WHEN NEW.historical_paid_event_id IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'CUOTA_PAGADA_HISTORICA: una cuota nueva no puede nacer con marca histórica.');
END;

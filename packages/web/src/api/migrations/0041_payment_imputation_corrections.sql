-- Migración 0041: registro de correcciones de imputación de pagos.
--
-- ── Contexto ──────────────────────────────────────────────────────────────
-- Un pago hijo de un cobro por lote puede quedar vinculado a una cuota
-- equivocada de la misma póliza (p. ej. diciembre en lugar de noviembre). La
-- aplicación no permite cambiar la cuota de un hijo de lote ni de un pago
-- rendido (PUT /payments responde 409) y eso NO cambia. La corrección se hace
-- con una herramienta puntual (src/lib/corrections/run-reimputacion-pago.ts)
-- que mueve payments.installment_id y recalcula el estado de ambas cuotas en
-- UNA transacción, y registra en esa MISMA transacción un evento en esta tabla.
--
-- ── Cambio (puramente aditivo, sin recrear tablas ni backfill) ────────────
-- 1. payment_imputation_corrections: registro de SOLO ALTA. Un evento por
--    corrección: quién la autorizó (authorized_by), cuándo (created_at), el
--    motivo, el pago, el lote, la póliza, las cuotas de origen y destino, el
--    importe y el estado de cada cuota antes y después.
-- 2. Triggers: el registro no se edita ni se borra; y un evento solo puede
--    insertarse si el pago YA está vinculado a la cuota destino (el evento
--    describe un cambio ya hecho en la misma transacción, nunca uno futuro).
-- Ninguna fila existente cambia.

CREATE TABLE payment_imputation_corrections (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  payment_id INTEGER NOT NULL REFERENCES payments(id),
  payment_batch_id INTEGER REFERENCES payment_batches(id),
  policy_id INTEGER NOT NULL REFERENCES policies(id),
  from_installment_id INTEGER NOT NULL REFERENCES policy_installments(id),
  to_installment_id INTEGER NOT NULL REFERENCES policy_installments(id),
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  from_status_before TEXT NOT NULL,
  from_status_after TEXT NOT NULL,
  to_status_before TEXT NOT NULL,
  to_status_after TEXT NOT NULL,
  reason TEXT NOT NULL CHECK (length(trim(reason)) > 0),
  authorized_by INTEGER NOT NULL REFERENCES users(id),
  created_at INTEGER NOT NULL,
  CHECK (from_installment_id <> to_installment_id)
);
--> statement-breakpoint
CREATE INDEX payment_imputation_corrections_payment_idx ON payment_imputation_corrections (payment_id);
--> statement-breakpoint
CREATE TRIGGER payment_imputation_corrections_no_update
BEFORE UPDATE ON payment_imputation_corrections
BEGIN
  SELECT RAISE(ABORT, 'payment_imputation_corrections es de solo alta: no se edita.');
END;
--> statement-breakpoint
CREATE TRIGGER payment_imputation_corrections_no_delete
BEFORE DELETE ON payment_imputation_corrections
BEGIN
  SELECT RAISE(ABORT, 'payment_imputation_corrections es de solo alta: no se borra.');
END;
--> statement-breakpoint
CREATE TRIGGER payment_imputation_corrections_matches_payment
BEFORE INSERT ON payment_imputation_corrections
WHEN NOT EXISTS (SELECT 1 FROM payments WHERE id = NEW.payment_id AND installment_id = NEW.to_installment_id)
BEGIN
  SELECT RAISE(ABORT, 'payment_imputation_corrections: el pago debe estar ya vinculado a la cuota destino.');
END;

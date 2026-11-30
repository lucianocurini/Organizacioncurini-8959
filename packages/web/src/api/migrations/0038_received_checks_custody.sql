-- Migración 0038: verificación de custodia de cheques (cartera física).
--
-- ── Contexto ──────────────────────────────────────────────────────────────
-- received_checks.status nunca salió de 'en_cartera' por un circuito real:
-- ningún endpoint pasa un cheque a 'entregado_compania' al rendir (las
-- rendiciones registran el medio en remittance_allocations, pero no mueven
-- el cheque). Por eso hoy "en_cartera" NO prueba que el cheque esté en la
-- oficina: puede haberse entregado con una rendición vieja o devuelto.
--
-- ── Cambio (puramente aditivo, sin recrear tablas) ────────────────────────
-- custody_verification  NULL         = sin verificación pendiente (cheque
--                                      recibido después de esta migración).
--                       'pendiente'  = cheque histórico que figuraba en
--                                      cartera: queda "A verificar" hasta
--                                      confirmar que está físicamente.
--                       'verificado' = alguien confirmó que está físicamente.
-- custody_verified_at / custody_verified_by: quién y cuándo lo confirmó.
--
-- ── Backfill ──────────────────────────────────────────────────────────────
-- SOLO los cheques con status='en_cartera' pasan a 'pendiente'. No se
-- deduce ninguna entrega a partir de rendiciones viejas: status no cambia
-- para ninguna fila. El backfill corre una única vez, en el mismo paso que
-- agrega la columna (ver src/lib/migrations/apply-0038-received-checks-
-- custody.ts): re-ejecutarlo nunca marca como pendiente un cheque nuevo.

-- ── check_deliveries (Etapa 2, bloque 2) ──────────────────────────────────
-- Entrega física de un cheque de cartera a una compañía al confirmar una
-- rendición. Compañía, número de rendición y fecha quedan copiados acá
-- (remittance_id se pone en NULL si la rendición se elimina, pero el número
-- se conserva). status: 'entregado' -> 'devolucion_pendiente' (la rendición
-- se anuló; el cheque sigue fuera de cartera) -> 'devuelto' (se confirmó la
-- devolución física; el cheque vuelve a cartera). El índice único parcial
-- impide que un cheque tenga dos entregas activas a la vez, incluso con dos
-- rendiciones simultáneas. No se reconstruyen entregas viejas: la tabla nace
-- vacía.

CREATE TABLE check_deliveries (
  id                      INTEGER PRIMARY KEY AUTOINCREMENT,
  received_check_id       INTEGER NOT NULL REFERENCES received_checks(id),
  remittance_id           INTEGER REFERENCES remittances(id),
  remittance_number       INTEGER NOT NULL,
  company_id              INTEGER NOT NULL REFERENCES companies(id),
  company_name            TEXT NOT NULL,
  delivered_on            TEXT NOT NULL,
  amount_cents            INTEGER NOT NULL CHECK (amount_cents > 0),
  status                  TEXT NOT NULL DEFAULT 'entregado'
                            CHECK (status IN ('entregado', 'devolucion_pendiente', 'devuelto')),
  remittance_cancelled_at INTEGER,
  returned_at             INTEGER,
  returned_by             INTEGER REFERENCES users(id),
  created_by              INTEGER REFERENCES users(id),
  created_at              INTEGER NOT NULL
);
CREATE UNIQUE INDEX ux_check_deliveries_active_check ON check_deliveries(received_check_id)
  WHERE status IN ('entregado', 'devolucion_pendiente');
CREATE INDEX idx_check_deliveries_remittance_id ON check_deliveries(remittance_id);

-- ── received_checks: verificación de custodia ─────────────────────────────

ALTER TABLE received_checks ADD COLUMN custody_verification TEXT
  CHECK (custody_verification IS NULL OR custody_verification IN ('pendiente', 'verificado'));
ALTER TABLE received_checks ADD COLUMN custody_verified_at INTEGER;
ALTER TABLE received_checks ADD COLUMN custody_verified_by INTEGER REFERENCES users(id);
UPDATE received_checks SET custody_verification = 'pendiente' WHERE status = 'en_cartera';

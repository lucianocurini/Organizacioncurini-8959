-- Migración 0039: cheques históricos "Fuera de cartera (histórico)".
--
-- ── Contexto ──────────────────────────────────────────────────────────────
-- La 0038 dejó "A verificar" (custody_verification='pendiente') todos los
-- cheques históricos que figuraban en cartera. Muchos ya no están en la
-- oficina, pero no hay forma (ni necesidad) de reconstruir cómo salieron:
-- no se sabe si se entregaron, cobraron o devolvieron.
--
-- ── Cambio (puramente aditivo, sin recrear tablas ni backfill) ────────────
-- out_of_portfolio_at / out_of_portfolio_by: un administrador marcó el
-- cheque histórico como fuera de cartera (POST /api/cash/check-portfolio/
-- mark-out-of-portfolio). Se muestra en "Fuera de cartera (histórico)" y
-- nunca se puede entregar en una rendición.
--
-- Deliberadamente NO cambia: status (sigue 'en_cartera': no se lo marca
-- entregado ni cobrado), custody_verification (sigue 'pendiente': nadie
-- verificó que esté), check_deliveries ni movimientos de Caja. Los cheques
-- recibidos después de la 0038 nunca tienen estas columnas cargadas.
-- Ver src/lib/payments/check-custody.ts.

ALTER TABLE received_checks ADD COLUMN out_of_portfolio_at INTEGER;
ALTER TABLE received_checks ADD COLUMN out_of_portfolio_by INTEGER REFERENCES users(id);

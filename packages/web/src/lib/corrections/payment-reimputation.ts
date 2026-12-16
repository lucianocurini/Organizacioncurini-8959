// Reimputación PUNTUAL de un pago hijo de lote a otra cuota de la MISMA póliza
// (migración 0041: registro payment_imputation_corrections).
//
// NO es una vía general de la aplicación: PUT /payments sigue rechazando
// cambiar la cuota de un hijo de lote o de un pago rendido. Esta función la
// usa solo el ejecutor run-reimputacion-pago.ts, con un administrador que
// autoriza y un motivo obligatorio.
//
// Trabajo puro, SIN BEGIN/COMMIT (quien llama decide la atomicidad). En una
// sola transacción:
//   1. valida (dentro de la transacción) todos los resguardos;
//   2. mueve payments.installment_id (UPDATE condicionado: una sola fila);
//   3. recalcula el estado de ambas cuotas con la MISMA regla que
//      recalculateInstallmentPaymentStatus (lib/payments/installment-status.ts);
//   4. inserta el evento de auditoría (si falla, el caller revierte todo:
//      el pago tampoco se mueve);
//   5. verifica que solo cambiaron el installment_id del pago, el estado de
//      las dos cuotas y una fila nueva del registro.
//
// Excepción puntual respecto de la regla general (pendiente/vencida): la cuota
// destino puede estar «pagada» SOLO si no tiene ningún respaldo (ningún pago
// no anulado, no rendida, sin ítems de rendición como cuota, sin marca
// «Pagada (histórico)», no duplicada ni no exigible). No se cambia su estado
// antes: el recálculo la deja «pagada», respaldada por el pago movido.
import { createHash } from "crypto";

export interface SqlClient {
  execute(sql: string, params?: any[]): Promise<{ rows: any[] }>;
}

export interface ReimputationParams {
  paymentId: number;
  batchId: number;
  policyId: number;
  fromInstallmentId: number;
  toInstallmentId: number;
  expectedAmountCents: number;
  authorizedBy: number;
  reason: string;
}

export interface ReimputationReport {
  correctionId: number;
  paymentId: number;
  batchId: number;
  policyId: number;
  amountCents: number;
  from: { installmentId: number; statusBefore: string; statusAfter: string };
  to: { installmentId: number; statusBefore: string; statusAfter: string };
  authorizedBy: number;
  reasonLength: number;
  createdAt: number;
  untouchedFingerprint: string;
}

export class ReimputationRejected extends Error {
  constructor(public readonly failures: string[]) { super(`Reimputación rechazada: ${failures.join(", ")}`); }
}

export const REASON_MAX_LENGTH = 500;
const cents = (n: unknown) => Math.round(Number(n) * 100);

async function one(db: SqlClient, sql: string, params: any[] = []): Promise<any | undefined> {
  return (await db.execute(sql, params)).rows[0];
}
async function all(db: SqlClient, sql: string, params: any[] = []): Promise<any[]> {
  return (await db.execute(sql, params)).rows;
}
/** Fila como objeto plano (libsql devuelve filas con índices y nombres). */
function plain(row: any): Record<string, unknown> {
  if (!row) return row;
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(row)) if (!/^\d+$/.test(k)) out[k] = row[k];
  return out;
}

/**
 * Misma regla que recalculateInstallmentPaymentStatus (installment-status.ts),
 * en SQL directo: «pagada» si hay un pago confirmado con el importe exacto;
 * duplicada / no_exigible / marca histórica se conservan; si no, vencida o
 * pendiente según dueDate < today (comparación de texto AAAA-MM-DD).
 * La paridad con la función de la app está probada en payment-reimputation.test.ts.
 */
export async function recalculateInstallmentStatusSql(db: SqlClient, installmentId: number, today: string): Promise<void> {
  const inst = await one(db, "SELECT due_date, amount, status, historical_paid_event_id FROM policy_installments WHERE id = ?", [installmentId]);
  if (!inst) return;
  const confirmed = await all(db, "SELECT amount FROM payments WHERE installment_id = ? AND status = 'confirmado'", [installmentId]);
  const hasValid = confirmed.some((p) => cents(p.amount) === cents(inst.amount));
  if (inst.status === "duplicada") return;
  if (hasValid) { await db.execute("UPDATE policy_installments SET status = 'pagada' WHERE id = ?", [installmentId]); return; }
  if (inst.status === "no_exigible") return;
  if (inst.historical_paid_event_id != null) return;
  const status = String(inst.due_date) < today ? "vencida" : "pendiente";
  await db.execute("UPDATE policy_installments SET status = ? WHERE id = ?", [status, installmentId]);
}

/** Tablas que la reimputación nunca toca (huella fila por fila). */
export const UNTOUCHED_TABLES = [
  "payment_batches", "payment_batch_splits", "payment_splits", "received_checks", "check_deliveries",
  "remittances", "remittance_items", "remittance_allocations", "cash_entries", "cash_period_payments",
  "insured_account_movements", "payment_amount_adjustments", "payment_batch_funding_allocations",
  "installment_historical_paid_events",
] as const;

/**
 * Huella de todo lo que la reimputación NO debe cambiar: las tablas de arriba,
 * todos los pagos salvo el installment_id del pago corregido, todas las cuotas
 * salvo el estado de las dos involucradas, y las correcciones existentes.
 */
export async function untouchedFingerprint(db: SqlClient, p: Pick<ReimputationParams, "paymentId" | "fromInstallmentId" | "toInstallmentId">): Promise<string> {
  const h = createHash("sha256");
  const tables = new Set((await all(db, "SELECT name FROM sqlite_master WHERE type = 'table'")).map((r) => String(r.name)));
  for (const t of UNTOUCHED_TABLES) {
    if (!tables.has(t)) { h.update(`${t}:ausente\n`); continue; }
    h.update(`${t}:${JSON.stringify((await all(db, `SELECT * FROM ${t} ORDER BY id`)).map(plain))}\n`);
  }
  const pays = (await all(db, "SELECT * FROM payments ORDER BY id")).map(plain)
    .map((r) => (Number(r.id) === p.paymentId ? { ...r, installment_id: "<corregido>" } : r));
  h.update(`payments:${JSON.stringify(pays)}\n`);
  const insts = (await all(db, "SELECT * FROM policy_installments ORDER BY id")).map(plain)
    .map((r) => ([p.fromInstallmentId, p.toInstallmentId].includes(Number(r.id)) ? { ...r, status: "<recalculado>" } : r));
  h.update(`policy_installments:${JSON.stringify(insts)}\n`);
  const corr = tables.has("payment_imputation_corrections")
    ? (await all(db, "SELECT * FROM payment_imputation_corrections ORDER BY id")).map(plain) : [];
  h.update(`payment_imputation_corrections:${JSON.stringify(corr)}\n`);
  return h.digest("hex");
}

/** Valida dentro de la transacción. Devuelve las filas leídas o lanza ReimputationRejected. */
export async function validateReimputation(db: SqlClient, p: ReimputationParams) {
  const f: string[] = [];
  const need = (ok: unknown, name: string) => { if (!ok) f.push(name); };

  const reg = await one(db, "SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name = 'payment_imputation_corrections'");
  if (Number(reg?.c ?? 0) === 0) throw new ReimputationRejected(["falta_migracion_0041"]);

  const reason = String(p.reason ?? "").trim();
  need(reason.length > 0, "motivo_obligatorio");
  need(reason.length <= REASON_MAX_LENGTH, "motivo_demasiado_largo");
  const user = await one(db, "SELECT id, role, active FROM users WHERE id = ?", [p.authorizedBy]);
  need(user && user.role === "admin" && Number(user.active) === 1, "autoriza_un_administrador_activo");

  const pay = await one(db, "SELECT * FROM payments WHERE id = ?", [p.paymentId]);
  const from = await one(db, "SELECT * FROM policy_installments WHERE id = ?", [p.fromInstallmentId]);
  const to = await one(db, "SELECT * FROM policy_installments WHERE id = ?", [p.toInstallmentId]);
  const batch = await one(db, "SELECT * FROM payment_batches WHERE id = ?", [p.batchId]);
  need(pay, "pago_existe");
  need(from && to, "cuotas_existen");
  need(batch, "lote_existe");
  if (!pay || !from || !to || !batch) throw new ReimputationRejected(f);

  // Pago
  need(pay.status === "confirmado", "pago_confirmado");
  need(Number(pay.batch_id) === p.batchId, "pago_en_el_lote");
  need(Number(pay.installment_id) === p.fromInstallmentId, "pago_vinculado_a_cuota_origen");
  need(Number(pay.policy_id) === p.policyId, "pago_de_la_poliza");
  need(pay.cash_period_payment_id == null, "pago_no_es_de_contado");
  need(pay.period_month == null && pay.due_date == null, "pago_sin_periodo_ni_vencimiento_propios");
  need(cents(pay.amount) === p.expectedAmountCents, "importe_pago_esperado");
  // Lote
  need(batch.status === "confirmado", "lote_confirmado");
  need(batch.account_holder_insured_id == null, "lote_sin_titular_de_cuenta");
  // Cuotas
  need(Number(from.policy_id) === p.policyId && Number(to.policy_id) === p.policyId, "cuotas_de_la_poliza");
  need(p.fromInstallmentId !== p.toInstallmentId, "cuotas_distintas");
  need(cents(to.amount) === p.expectedAmountCents, "importe_cuota_destino_igual");
  need(cents(from.amount) === p.expectedAmountCents, "importe_cuota_origen_igual");

  // Destino: sin ningún respaldo propio.
  const toPays = await all(db, "SELECT id FROM payments WHERE installment_id = ? AND status <> 'anulado'", [p.toInstallmentId]);
  const toItems = await all(db, "SELECT id FROM remittance_items WHERE source = 'installment' AND source_id = ?", [p.toInstallmentId]);
  need(toPays.length === 0, "destino_sin_pagos");
  need(Number(to.rendered) === 0 && toItems.length === 0, "destino_no_rendida_ni_en_rendicion");
  need(to.historical_paid_event_id == null, "destino_sin_marca_historica");
  need(to.duplicate_of_installment_id == null && !["duplicada", "no_exigible"].includes(String(to.status)), "destino_no_duplicada_ni_no_exigible");
  need(["pendiente", "vencida", "pagada"].includes(String(to.status)), "destino_estado_admitido");

  // Origen: su único respaldo es este pago.
  const fromPays = await all(db, "SELECT id FROM payments WHERE installment_id = ? AND status <> 'anulado'", [p.fromInstallmentId]);
  const fromItems = await all(db, "SELECT id FROM remittance_items WHERE source = 'installment' AND source_id = ?", [p.fromInstallmentId]);
  need(fromPays.length === 1 && Number(fromPays[0].id) === p.paymentId, "origen_solo_este_pago");
  need(Number(from.rendered) === 0 && fromItems.length === 0, "origen_no_rendida_como_cuota");
  need(from.historical_paid_event_id == null, "origen_sin_marca_historica");

  // Nada más depende del pago o de las cuotas.
  const surcharge = await all(db, "SELECT id FROM cash_entries WHERE payment_id = ? AND entry_type = 'pronto_pago_surcharge'", [p.paymentId]);
  need(surcharge.length === 0, "sin_recargo_pronto_pago");
  const movs = await all(db,
    "SELECT id FROM insured_account_movements WHERE related_installment_id IN (?, ?) OR related_payment_id = ? OR origin_payment_id = ?",
    [p.fromInstallmentId, p.toInstallmentId, p.paymentId, p.paymentId]);
  need(movs.length === 0, "sin_movimientos_de_cuenta_vinculados");
  const funding = await all(db, "SELECT id FROM payment_batch_funding_allocations WHERE payment_id = ?", [p.paymentId]);
  need(funding.length === 0, "sin_financiacion_de_titular");

  if (f.length > 0) throw new ReimputationRejected(f);
  return { pay, from, to };
}

export interface ReimputationOptions {
  /** Día calendario de Argentina (AAAA-MM-DD) para el recálculo. */
  today: string;
  /** Instante del evento, en segundos (mismo formato timestamp que el resto del esquema). */
  nowSeconds: number;
}

/** Trabajo completo de la reimputación, SIN BEGIN/COMMIT propios. */
export async function reimputePaymentWork(db: SqlClient, p: ReimputationParams, o: ReimputationOptions): Promise<ReimputationReport> {
  const { pay, from, to } = await validateReimputation(db, p);
  const fpBefore = await untouchedFingerprint(db, p);
  const corrBefore = Number((await one(db, "SELECT COUNT(*) AS c FROM payment_imputation_corrections"))?.c ?? 0);

  // 2. Mover el pago (condición optimista: exactamente esta fila en este estado).
  const moved = await all(db,
    "UPDATE payments SET installment_id = ? WHERE id = ? AND installment_id = ? AND batch_id = ? AND status = 'confirmado' RETURNING id",
    [p.toInstallmentId, p.paymentId, p.fromInstallmentId, p.batchId]);
  if (moved.length !== 1) throw new ReimputationRejected(["carrera: el pago cambió durante la operación"]);

  // 3. Recalcular ambas cuotas con la regla estándar.
  await recalculateInstallmentStatusSql(db, p.toInstallmentId, o.today);
  await recalculateInstallmentStatusSql(db, p.fromInstallmentId, o.today);
  const toAfter = String((await one(db, "SELECT status FROM policy_installments WHERE id = ?", [p.toInstallmentId])).status);
  const fromAfter = String((await one(db, "SELECT status FROM policy_installments WHERE id = ?", [p.fromInstallmentId])).status);

  // 4. Evento de auditoría en la MISMA transacción.
  const reason = String(p.reason).trim();
  const inserted = await all(db,
    `INSERT INTO payment_imputation_corrections
      (payment_id, payment_batch_id, policy_id, from_installment_id, to_installment_id, amount_cents,
       from_status_before, from_status_after, to_status_before, to_status_after, reason, authorized_by, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
    [p.paymentId, p.batchId, p.policyId, p.fromInstallmentId, p.toInstallmentId, p.expectedAmountCents,
     String(from.status), fromAfter, String(to.status), toAfter, reason, p.authorizedBy, o.nowSeconds]);
  const correctionId = Number(inserted[0]?.id);
  if (!Number.isInteger(correctionId)) throw new Error("No se pudo registrar el evento de corrección.");

  // 5. Verificación dentro de la transacción.
  const post: string[] = [];
  const payAfter = await one(db, "SELECT * FROM payments WHERE id = ?", [p.paymentId]);
  if (Number(payAfter.installment_id) !== p.toInstallmentId) post.push("pago_no_quedo_en_destino");
  const strip = (r: any) => { const o2 = plain(r); delete o2.installment_id; return JSON.stringify(o2); };
  if (strip(payAfter) !== strip(pay)) post.push("cambio_otra_columna_del_pago");
  if (toAfter !== "pagada") post.push("destino_no_quedo_pagada");
  if (!["pendiente", "vencida"].includes(fromAfter)) post.push("origen_no_quedo_pendiente_o_vencida");
  const corrAfter = Number((await one(db, "SELECT COUNT(*) AS c FROM payment_imputation_corrections"))?.c ?? 0);
  if (corrAfter !== corrBefore + 1) post.push("registro_no_sumo_un_evento");
  const ev = plain(await one(db, "SELECT * FROM payment_imputation_corrections WHERE id = ?", [correctionId]));
  const expectedEv = {
    payment_id: p.paymentId, payment_batch_id: p.batchId, policy_id: p.policyId,
    from_installment_id: p.fromInstallmentId, to_installment_id: p.toInstallmentId, amount_cents: p.expectedAmountCents,
    from_status_before: String(from.status), from_status_after: fromAfter, to_status_before: String(to.status), to_status_after: toAfter,
    reason, authorized_by: p.authorizedBy, created_at: o.nowSeconds,
  };
  for (const [k, v] of Object.entries(expectedEv)) if (String(ev[k]) !== String(v)) post.push(`evento_${k}`);
  // La huella excluye el registro nuevo: se compara contra la misma vista sin él.
  const fpAfterWithoutNew = await untouchedFingerprintExcluding(db, p, correctionId);
  if (fpAfterWithoutNew !== fpBefore) post.push("cambio_otra_fila");
  if (post.length > 0) throw new ReimputationRejected(post.map((x) => `post:${x}`));

  return {
    correctionId, paymentId: p.paymentId, batchId: p.batchId, policyId: p.policyId, amountCents: p.expectedAmountCents,
    from: { installmentId: p.fromInstallmentId, statusBefore: String(from.status), statusAfter: fromAfter },
    to: { installmentId: p.toInstallmentId, statusBefore: String(to.status), statusAfter: toAfter },
    authorizedBy: p.authorizedBy, reasonLength: reason.length, createdAt: o.nowSeconds, untouchedFingerprint: fpBefore,
  };
}

/** untouchedFingerprint ignorando una fila del registro (la recién insertada). */
async function untouchedFingerprintExcluding(db: SqlClient, p: ReimputationParams, correctionId: number): Promise<string> {
  const view: SqlClient = {
    async execute(sql: string, params?: any[]) {
      const rs = await db.execute(sql, params);
      if (/FROM payment_imputation_corrections ORDER BY id/.test(sql)) return { rows: rs.rows.filter((r: any) => Number(r.id) !== correctionId) };
      return rs;
    },
  };
  return untouchedFingerprint(view, p);
}

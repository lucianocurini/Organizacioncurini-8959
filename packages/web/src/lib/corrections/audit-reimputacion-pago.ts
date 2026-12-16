// Auditoría de SOLO LECTURA de una reimputación puntual (run-reimputacion-pago.ts).
// Solo SELECT (sin transacción, sin escrituras). Devuelve el estado del pago y
// de las dos cuotas, los eventos del registro para ese pago (sin el motivo), y
// una huella sha256 de todo lo que la reimputación nunca debe cambiar. Nunca
// imprime nombres, motivos, token ni URL completa.
//
// Uso (desde packages/web, siempre con --no-env-file):
//   bun --no-env-file src/lib/corrections/audit-reimputacion-pago.ts \
//     --payment <id> --batch <id> --policy <id> --from <id> --to <id> [--out <archivo.json>] [--previous <archivo.json>]
//
// Los ids son siempre los de la corrección ORIGINAL (--from = cuota origen,
// --to = cuota destino), también para auditar una reversión. Fases:
// "pendiente" (el pago está en la cuota origen, sin eventos o con el último
// evento de reversión), "aplicada" (pago en destino, destino «pagada», origen
// pendiente/vencida y el último evento es origen→destino) o "inconsistente"
// (alerta; también si los eventos no alternan ida/vuelta).
// --previous compara con la auditoría inmediatamente anterior: no_aplicada /
// coincide_con_aplicada / coincide_con_revertida / compatible_sin_confirmar /
// discrepancia.
// Exit 0 = sin alertas (o veredicto distinto de discrepancia), 1 = alertas o
// discrepancia, 2 = uso inválido, 4 = error de conexión/consulta.

import { createClient, type Client } from "@libsql/client";
import { existsSync, readFileSync, writeFileSync } from "fs";
import { resolve } from "path";
import { untouchedFingerprint, type SqlClient } from "./payment-reimputation";
import { describeDatabaseTarget } from "../migrations/run-0037-cash-period-payment-children";

export type AuditReimputationPhase = "pendiente" | "aplicada" | "inconsistente";

export interface AuditReimputationIds { paymentId: number; batchId: number; policyId: number; fromInstallmentId: number; toInstallmentId: number }

export interface AuditReimputationResult {
  ids: AuditReimputationIds;
  phase: AuditReimputationPhase;
  payment: { installmentId: number | null; batchId: number | null; policyId: number | null; status: string | null; amountCents: number | null; rendered: number | null } | null;
  from: { status: string | null; policyId: number | null } | null;
  to: { status: string | null; policyId: number | null } | null;
  events: Array<{ id: number; fromInstallmentId: number; toInstallmentId: number; amountCents: number; fromStatusBefore: string; fromStatusAfter: string; toStatusBefore: string; toStatusAfter: string; authorizedBy: number; createdAt: number }>;
  registryExists: boolean;
  /** Huella de todo lo que no debe cambiar (excluye los eventos de este pago). */
  untouchedFingerprint: string;
  alerts: string[];
}

export function readOnlyClientReimputation(client: Client): SqlClient {
  return {
    async execute(sql: string, params: any[] = []) {
      const s = sql.trim();
      if (!/^SELECT\b/i.test(s) || /;\s*\S/.test(s)) throw new Error("Consulta de auditoría no permitida.");
      const rs = await client.execute({ sql: s, args: params });
      return { rows: rs.rows as any[] };
    },
  };
}

export async function runAuditReimputation(db: SqlClient, ids: AuditReimputationIds): Promise<AuditReimputationResult> {
  const one = async (sql: string, p: any[]) => (await db.execute(sql, p)).rows[0];
  const pay = await one("SELECT installment_id, batch_id, policy_id, status, amount, rendered FROM payments WHERE id = ?", [ids.paymentId]);
  const from = await one("SELECT status, policy_id FROM policy_installments WHERE id = ?", [ids.fromInstallmentId]);
  const to = await one("SELECT status, policy_id FROM policy_installments WHERE id = ?", [ids.toInstallmentId]);
  const registryExists = Number((await one("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name = 'payment_imputation_corrections'", []))?.c ?? 0) > 0;
  const events = registryExists ? (await db.execute(
    `SELECT id, from_installment_id, to_installment_id, amount_cents, from_status_before, from_status_after,
            to_status_before, to_status_after, authorized_by, created_at
       FROM payment_imputation_corrections WHERE payment_id = ? ORDER BY id`, [ids.paymentId])).rows.map((r: any) => ({
    id: Number(r.id), fromInstallmentId: Number(r.from_installment_id), toInstallmentId: Number(r.to_installment_id),
    amountCents: Number(r.amount_cents), fromStatusBefore: String(r.from_status_before), fromStatusAfter: String(r.from_status_after),
    toStatusBefore: String(r.to_status_before), toStatusAfter: String(r.to_status_after), authorizedBy: Number(r.authorized_by), createdAt: Number(r.created_at),
  })) : [];
  // Vista sin los eventos de este pago: así la huella es comparable antes y después.
  const view: SqlClient = {
    async execute(sql: string, params?: any[]) {
      const rs = await db.execute(sql, params);
      if (/FROM payment_imputation_corrections ORDER BY id/.test(sql)) return { rows: rs.rows.filter((r: any) => Number(r.payment_id) !== ids.paymentId) };
      return rs;
    },
  };
  const fp = await untouchedFingerprint(view, ids);

  const alerts: string[] = [];
  const instId = pay?.installment_id == null ? null : Number(pay.installment_id);
  const last = events[events.length - 1];
  const isForward = (e: any) => e && e.fromInstallmentId === ids.fromInstallmentId && e.toInstallmentId === ids.toInstallmentId;
  const isReverse = (e: any) => e && e.fromInstallmentId === ids.toInstallmentId && e.toInstallmentId === ids.fromInstallmentId;
  // Los eventos de este pago deben alternar ida/vuelta entre estas dos cuotas, empezando por la ida.
  const alternates = events.every((e, i) => (i % 2 === 0 ? isForward(e) : isReverse(e)));
  let phase: AuditReimputationPhase = "inconsistente";
  if (!pay || !from || !to) alerts.push("faltan_filas");
  else if (Number(pay.batch_id) !== ids.batchId || Number(pay.policy_id) !== ids.policyId || Number(from.policy_id) !== ids.policyId || Number(to.policy_id) !== ids.policyId) alerts.push("ids_no_coinciden");
  else if (!alternates) alerts.push(`eventos_no_alternan (eventos ${events.length})`);
  // Pendiente: el pago está en el origen y no hay eventos, o el último es una reversión.
  else if (instId === ids.fromInstallmentId && (events.length === 0 || isReverse(last)) && from.status === "pagada") phase = "pendiente";
  // Aplicada: el pago está en el destino, el último evento es la ida y los estados son los esperados.
  else if (instId === ids.toInstallmentId && isForward(last) && to.status === "pagada" && ["pendiente", "vencida"].includes(String(from.status))) phase = "aplicada";
  else alerts.push(`estado_inesperado (cuota del pago ${instId}, eventos ${events.length}, destino ${to.status}, origen ${from.status})`);

  return {
    ids, phase,
    payment: pay ? { installmentId: instId, batchId: Number(pay.batch_id), policyId: Number(pay.policy_id), status: String(pay.status), amountCents: Math.round(Number(pay.amount) * 100), rendered: Number(pay.rendered) } : null,
    from: from ? { status: String(from.status), policyId: Number(from.policy_id) } : null,
    to: to ? { status: String(to.status), policyId: Number(to.policy_id) } : null,
    events, registryExists, untouchedFingerprint: fp, alerts,
  };
}

export type VerdictReimputation = "no_aplicada" | "coincide_con_aplicada" | "coincide_con_revertida" | "compatible_sin_confirmar" | "discrepancia";

export function assessReimputationAgainstPrevious(previous: AuditReimputationResult, current: AuditReimputationResult): { verdict: VerdictReimputation; message: string } {
  const KEEP = "No reintentes automáticamente: la decisión de continuar es manual.";
  const result = (verdict: VerdictReimputation, message: string) => ({ verdict, message: `${message} ${KEEP}` });
  if (JSON.stringify(previous.ids) !== JSON.stringify(current.ids)) return result("discrepancia", "Las auditorías son de pagos o cuotas distintos.");
  if (previous.untouchedFingerprint !== current.untouchedFingerprint) return result("discrepancia", "Cambió algo que la reimputación nunca toca (otros pagos, cuotas, lote, rendiciones, Caja…).");
  if (previous.alerts.length > 0 || current.alerts.length > 0) return result("discrepancia", "Alguna auditoría tiene alertas.");
  const sameMoney = current.payment?.amountCents === previous.payment?.amountCents && current.payment?.rendered === previous.payment?.rendered;
  const added = current.events.length - previous.events.length;
  if (previous.phase === "pendiente" && current.phase === "pendiente") {
    if (added === 0) return result("no_aplicada", "Todo está igual que antes: la reimputación no se aplicó.");
    return added === 2 && sameMoney
      ? result("coincide_con_revertida", "Se aplicó y se revirtió: el pago volvió a la cuota origen, hay dos eventos nuevos (ida y vuelta) y nada más cambió.")
      : result("discrepancia", `El pago sigue en la cuota origen pero hay ${added} evento(s) nuevo(s).`);
  }
  if (previous.phase === "aplicada" && current.phase === "pendiente") {
    return added === 1 && sameMoney
      ? result("coincide_con_revertida", "La reimputación se revirtió: el pago volvió a la cuota origen con un evento de reversión y nada más cambió.")
      : result("discrepancia", "El pago volvió a la cuota origen pero con eventos, importe o rendido inesperados.");
  }
  if (previous.phase === "pendiente" && current.phase === "aplicada") {
    const ok = sameMoney && added === 1 && current.events[current.events.length - 1]?.toStatusAfter === "pagada";
    return ok
      ? result("coincide_con_aplicada", "El pago pasó a la cuota destino, el destino quedó «pagada», el origen pendiente/vencida, hay un único evento y nada más cambió.")
      : result("discrepancia", "La reimputación figura aplicada pero con importe, rendido o evento inesperados.");
  }
  if (previous.phase === "aplicada" && current.phase === "aplicada") {
    return previous.events.length === current.events.length
      ? result("compatible_sin_confirmar", "Ya estaba aplicada y quedó igual.")
      : result("discrepancia", "Ya estaba aplicada pero cambió el registro de eventos.");
  }
  return result("discrepancia", `Transición inesperada (${previous.phase} → ${current.phase}).`);
}

function parseArgs(argv: string[]): { ids: AuditReimputationIds; out: string | null; previous: string | null } | null {
  const map = new Map<string, string>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (["--payment", "--batch", "--policy", "--from", "--to", "--out", "--previous"].includes(a) && argv[i + 1] && !argv[i + 1]!.startsWith("--") && !map.has(a)) map.set(a, argv[++i]!);
    else return null;
  }
  const n = (k: string) => { const v = map.get(k); return v && /^\d{1,12}$/.test(v) && Number(v) > 0 ? Number(v) : null; };
  const ids = { paymentId: n("--payment"), batchId: n("--batch"), policyId: n("--policy"), fromInstallmentId: n("--from"), toInstallmentId: n("--to") };
  if (Object.values(ids).some((v) => v == null)) return null;
  return { ids: ids as AuditReimputationIds, out: map.get("--out") ?? null, previous: map.get("--previous") ?? null };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (!args) { console.error("Uso: bun audit-reimputacion-pago.ts --payment <id> --batch <id> --policy <id> --from <id> --to <id> [--out <archivo.json>] [--previous <archivo.json>]"); process.exit(2); }
  if (args.out && existsSync(args.out)) { console.error("El archivo de --out ya existe: no se sobrescribe."); process.exit(2); }
  let previous: AuditReimputationResult | null = null;
  if (args.previous) {
    try {
      previous = JSON.parse(readFileSync(args.previous, "utf8"));
      if (!previous || !["pendiente", "aplicada", "inconsistente"].includes(previous.phase) || typeof previous.untouchedFingerprint !== "string") throw new Error("formato");
    } catch { console.error("No se pudo leer la auditoría anterior (--previous)."); process.exit(2); }
  }
  const url = process.env.DATABASE_URL;
  if (!url) { console.error("Falta DATABASE_URL."); process.exit(2); }
  if (url.startsWith("file:") && !existsSync(resolve(url.slice("file:".length)))) { console.error("El archivo de DATABASE_URL no existe."); process.exit(2); }
  console.log(`Auditoría de reimputación (solo lectura) — destino: ${describeDatabaseTarget(url)}`);
  const client = createClient({ url, authToken: process.env.DATABASE_AUTH_TOKEN });
  let code = 0;
  try {
    const result = await runAuditReimputation(readOnlyClientReimputation(client), args.ids);
    if (args.out) writeFileSync(args.out, JSON.stringify(result, null, 2), { flag: "wx" });
    if (previous) {
      const assessment = assessReimputationAgainstPrevious(previous, result);
      console.log(`RESULT_JSON:${JSON.stringify({ ...result, assessment })}`);
      code = assessment.verdict === "discrepancia" ? 1 : 0;
    } else {
      console.log(`RESULT_JSON:${JSON.stringify(result)}`);
      code = result.alerts.length > 0 ? 1 : 0;
    }
  } catch (e: any) {
    console.log(`RESULT_JSON:${JSON.stringify({ error: String(e?.message ?? e) })}`);
    code = 4;
  } finally {
    client.close();
  }
  process.exit(code);
}

if (import.meta.main) await main();

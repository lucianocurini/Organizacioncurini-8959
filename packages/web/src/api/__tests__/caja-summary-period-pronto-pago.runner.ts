/**
 * Runner de PROCESO HIJO para caja-summary-period-pronto-pago.test.ts —
 * GET /api/cash/summary por período: recargo Pronto Pago contado una sola vez
 * (lote e individual, cobrado y rendido por canal pronto_pago), recargo de un
 * lote anulado excluido y gastos anulados excluidos.
 *
 * SQLite descartable creada acá con el bootstrap del repo
 * (support/disposable-db.ts). Nunca dev.db ni Turso. Datos 100% ficticios
 * (prefijo FICT-PP). Imprime "RESULT_JSON:{...}" y sale 0 solo si todo pasó.
 */
import { mkdtempSync } from "fs";
import { createHash } from "crypto";
import { tmpdir } from "os";
import { join } from "path";
import { buildDisposableSchema } from "./support/disposable-db";

const SESSION_ID = "test-session-caja-pronto-pago-001";
const MONTH = "2026-12";

const tmpDir = mkdtempSync(join(tmpdir(), "caja-pronto-pago-"));
const dbPath = join(tmpDir, "disposable.db");
process.env.NODE_ENV = "test";
process.env.DATABASE_URL = `file:${dbPath}`;
process.env.DATABASE_AUTH_TOKEN = "local-test-disposable";
if (process.env.DATABASE_URL !== `file:${dbPath}` || process.env.DATABASE_URL.toLowerCase().includes("dev.db")) {
  console.error("REFUSED: DATABASE_URL no apunta exactamente al archivo temporal de este runner.");
  process.exit(1);
}

interface CheckResult { name: string; pass: boolean; message?: string }
const results: CheckResult[] = [];
async function check(name: string, fn: () => Promise<void>): Promise<void> {
  try { await fn(); results.push({ name, pass: true }); }
  catch (e: any) { results.push({ name, pass: false, message: String(e?.stack ?? e?.message ?? e) }); }
}
function eqv(actual: unknown, expected: unknown, label: string): void {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error(`${label}: esperado ${JSON.stringify(expected)}, obtuve ${JSON.stringify(actual)}`);
}

async function main(): Promise<void> {
  await buildDisposableSchema(dbPath);
  const { default: app } = await import("../index");
  const { database: db } = await import("../database/index");
  const schema = await import("../database/schema");
  const { eq } = await import("drizzle-orm");

  const [admin] = await db.insert(schema.users).values({ name: "FICT Admin", email: "fict-pp-admin@test.local", password: "x", role: "admin", active: 1 }).returning({ id: schema.users.id });
  await db.insert(schema.sessions).values({ id: SESSION_ID, userId: admin!.id, expiresAt: new Date(Date.now() + 86400000) });
  const [riv] = await db.insert(schema.companies).values({ name: "FICT-PP Rivadavia Seguros" }).returning({ id: schema.companies.id, name: schema.companies.name });
  const [otra] = await db.insert(schema.companies).values({ name: "FICT-PP Otra Compañía" }).returning({ id: schema.companies.id, name: schema.companies.name });

  async function call(method: string, path: string, body?: unknown) {
    const res = await app.fetch(new Request(`http://localhost/api${path}`, {
      method, headers: { "x-session-id": SESSION_ID, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    }));
    const text = await res.text(); let json: any = null; try { json = JSON.parse(text); } catch { json = text; }
    return { status: res.status, body: json };
  }
  const ok = (r: { status: number; body: any }, codes: number[], what: string) => {
    if (!codes.includes(r.status)) throw new Error(`${what} -> ${r.status} ${JSON.stringify(r.body)}`);
    return r;
  };
  const summary = async () => ok(await call("GET", `/cash/summary?month=${MONTH}`), [200], "summary").body;
  let seq = 0;
  async function installment(company: { id: number }, amount: number) {
    const [ins] = await db.insert(schema.insureds).values({ name: `FICT-PP Asegurado ${++seq}`, createdBy: admin!.id }).returning({ id: schema.insureds.id });
    const [p] = await db.insert(schema.policies).values({ policyNumber: `FICT-PP-${++seq}`, type: "automotor", status: "activa", companyId: company.id, insuredId: ins!.id, startDate: "2026-07-01", endDate: "2027-06-30", isRebilling: 0, createdBy: admin!.id }).returning({ id: schema.policies.id });
    const [i] = await db.insert(schema.policyInstallments).values({ policyId: p!.id, number: 1, dueDate: "2026-12-10", amount, status: "pendiente", rendered: 0 }).returning({ id: schema.policyInstallments.id });
    return { policyId: p!.id, installmentId: i!.id };
  }
  /** Rinde un pago por el canal Pronto Pago con el desglose indicado, como lo arma la pantalla. */
  async function renderProntoPago(paymentId: number, totalPesos: number) {
    const pend = ok(await call("GET", "/remittances/pending"), [200], "pendientes").body as any[];
    const it = pend.find((x) => x.source === "payment" && x.sourceId === paymentId);
    return ok(await call("POST", "/remittances", { date: "2026-12-20", canal: "pronto_pago", paymentBreakdown: { efectivo: totalPesos },
      items: [{ source: "payment", sourceId: paymentId, amount: it.amount, paymentMethod: "efectivo", debtorStatus: "pagado",
        clientName: it.clientName, policyNumber: it.policyNumber, companyName: it.companyName }] }), [200], "rendición pronto_pago");
  }
  /** Huella de las filas guardadas (para probar que el resumen no escribe nada). */
  async function storedFingerprint() {
    const h = createHash("sha256");
    for (const t of [schema.receivedChecks, schema.checkDeliveries, schema.remittances, schema.remittanceItems, schema.remittanceAllocations,
      schema.ownMoneyMovements, schema.cashEntries, schema.cashExpenses, schema.payments, schema.paymentBatches, schema.paymentBatchSplits, schema.paymentSplits]) {
      h.update(JSON.stringify(await db.select().from(t).all())); h.update("\n");
    }
    return h.digest("hex");
  }

  // ── Lote Rivadavia: cuota $10.000 + recargo $900, cobrado $10.900 en efectivo ──
  const iL = await installment(riv!, 10000);
  const lote = ok(await call("POST", "/payment-batches", { paymentDate: "2026-12-10", applyProntoPagoSurcharge: true,
    items: [{ source: "installment", installmentId: iL.installmentId }], splits: [{ method: "efectivo", amount: 10900 }] }), [201], "lote");
  const loteChild = (await db.select().from(schema.payments).where(eq(schema.payments.batchId, lote.body.id)).all())[0]!;

  await check("P1. lote con recargo: cobrado $10.900 una sola vez (período y total), todo pendiente", async () => {
    const s = await summary();
    eqv(s.periodo.cobrado, 10900, "periodo.cobrado");
    eqv(s.totalCobrado, 10900, "totalCobrado");
    eqv(s.cartera.total, 10900, "cartera.total");
    eqv(s.periodo.rendido, 0, "periodo.rendido");
  });

  await check("P2. lote rendido por Pronto Pago: rendido $10.900, pendiente $0, cobrado sigue en $10.900", async () => {
    const r = await renderProntoPago(loteChild.id, 10900);
    const rem = await db.select().from(schema.remittances).where(eq(schema.remittances.id, r.body.id)).get();
    eqv(rem!.totalPaid, 10900, "la rendición guarda el egreso completo");
    const s = await summary();
    eqv(s.cartera.total, 0, "pendiente");
    eqv(s.totalRendido, 10900, "totalRendido");
    eqv(s.periodo.rendido, 10900, "periodo.rendido");
    eqv(s.periodo.cobrado, 10900, "periodo.cobrado");
    eqv(s.totalCobrado, 10900, "totalCobrado (no suma el recargo rendido dos veces)");
  });

  // ── Cobro individual Rivadavia: $10.000 + $900 ──
  // P3/P4 miden SOLO el efecto del pago individual: resumen inmediatamente
  // antes y después de cada operación (las diferencias del lote de P1/P2 no
  // se arrastran acá).
  const iI = await installment(riv!, 10000);
  const delta = (a: any, b: any, path: (s: any) => number) => Math.round((path(b) - path(a)) * 100) / 100;
  let indivId: number | null = null;

  await check("P3. individual con recargo: cobrado $10.900 (el recargo de un pago individual SÍ cuenta)", async () => {
    const before = await summary();
    const indiv = ok(await call("POST", "/payments", { policyId: iI.policyId, installmentId: iI.installmentId, amount: 10000, paymentDate: "2026-12-11",
      status: "confirmado", applyProntoPagoSurcharge: true, splits: [{ method: "efectivo", amount: 10000 }] }), [201], "pago individual");
    indivId = indiv.body.id;
    const after = await summary();
    eqv(delta(before, after, (s) => s.periodo.cobrado), 10900, "periodo.cobrado (variación)");
    eqv(delta(before, after, (s) => s.totalCobrado), 10900, "totalCobrado (variación)");
    eqv(delta(before, after, (s) => s.cartera.total), 10900, "cartera.total (variación)");
    eqv(delta(before, after, (s) => s.cartera.recargosProntoPago), 900, "recargo pendiente (variación)");
    eqv(delta(before, after, (s) => s.totalRendido), 0, "totalRendido (variación)");
  });

  await check("P4. individual rendido por Pronto Pago: rendido $10.900, pendiente $0, cobrado sin cambios", async () => {
    if (indivId == null) throw new Error("P3 no creó el pago individual");
    const before = await summary();
    await renderProntoPago(indivId, 10900);
    const after = await summary();
    eqv(delta(before, after, (s) => s.cartera.total), -10900, "cartera.total (variación)");
    eqv(delta(before, after, (s) => s.cartera.recargosProntoPago), -900, "recargo pendiente (variación)");
    eqv(delta(before, after, (s) => s.totalRendido), 10900, "totalRendido (variación)");
    eqv(delta(before, after, (s) => s.periodo.rendido), 10900, "periodo.rendido (variación)");
    eqv(delta(before, after, (s) => s.periodo.cobrado), 0, "periodo.cobrado (variación)");
    eqv(delta(before, after, (s) => s.totalCobrado), 0, "totalCobrado (variación)");
    eqv(after.cartera.total, 0, "pendiente después de rendir");
  });

  // ── Lote Rivadavia anulado: $8.000 + $900 ──
  const iA = await installment(riv!, 8000);
  const beforeAnulado = await summary();
  const anulado = ok(await call("POST", "/payment-batches", { paymentDate: "2026-12-12", applyProntoPagoSurcharge: true,
    items: [{ source: "installment", installmentId: iA.installmentId }], splits: [{ method: "efectivo", amount: 8900 }] }), [201], "lote a anular");
  ok(await call("POST", `/payment-batches/${anulado.body.id}/cancel`, { confirm: true, reason: "FICT-PP prueba" }), [200], "anular lote");

  await check("P5. lote anulado: ni su cuota ni su recargo cuentan; su recargo queda guardado como anulado", async () => {
    const s = await summary();
    eqv(s.periodo.cobrado, 21800, "periodo.cobrado sin el lote anulado");
    eqv(s.totalCobrado, 21800, "totalCobrado");
    // Aislado del lote de P1: crear y anular este lote no puede mover el cobrado.
    eqv(Math.round((s.periodo.cobrado - beforeAnulado.periodo.cobrado) * 100) / 100, 0, "periodo.cobrado (variación crear+anular)");
    eqv(Math.round((s.totalCobrado - beforeAnulado.totalCobrado) * 100) / 100, 0, "totalCobrado (variación crear+anular)");
    const child = (await db.select().from(schema.payments).where(eq(schema.payments.batchId, anulado.body.id)).all())[0]!;
    const entries = await db.select().from(schema.cashEntries).where(eq(schema.cashEntries.paymentId, child.id)).all();
    eqv(entries.map((e: any) => [e.entryType, e.status, e.amount]), [["pronto_pago_surcharge", "anulado", 900]], "recargo anulado conservado");
  });

  // ── Gastos ──
  ok(await call("POST", "/cash/expenses", { date: "2026-12-15", amount: 2000, description: "FICT-PP gasto", type: "gasto_operativo", paymentMethod: "efectivo" }), [200, 201], "gasto");
  const g2 = ok(await call("POST", "/cash/expenses", { date: "2026-12-16", amount: 1500, description: "FICT-PP gasto anulado", type: "gasto_operativo", paymentMethod: "efectivo" }), [200, 201], "gasto 2");
  ok(await call("DELETE", `/cash/expenses/${g2.body.id}`), [200], "anular gasto");
  ok(await call("POST", "/cash/expenses", { date: "2027-01-03", amount: 700, description: "FICT-PP gasto enero", type: "gasto_operativo", paymentMethod: "efectivo" }), [200, 201], "gasto de enero");

  await check("P6. gastos del período: sin anulados ni de otro mes; flujo neto coherente", async () => {
    const s = await summary();
    eqv(s.periodo.gastos, 2000, "periodo.gastos");
    eqv(s.cajaPropia.periodo.gastosOperativos, 2000, "Caja propia del período");
    eqv(s.totalGastos, 2700, "totalGastos (histórico, sin anulados)");
    eqv(s.periodo.flujoNeto, s.periodo.cobrado - s.periodo.rendido - s.periodo.gastos - s.periodo.adelantosAdeudados, "flujoNeto");
  });

  // ── Lo que el resumen no debe tocar ──
  await call("POST", "/payments", { manualPayer: "FICT-PP Pagador", manualPolicyNumber: "FICT-PP-M", manualCompany: otra!.name, amount: 3000,
    paymentDate: "2026-12-21", status: "confirmado", splits: [{ method: "cheque", amount: 3000, checks: [{ checkNumber: "FICT-PP-CH-1", bankName: "FICT Banco", dueDate: "2027-01-20", amount: 3000 }] }] });
  ok(await call("POST", "/cash/own-movements", { type: "aporte", date: "2026-12-05", amount: 5000, paymentMethod: "transferencia" }), [201], "aporte");
  ok(await call("POST", "/cash/own-movements", { type: "reintegro", date: "2026-12-28", amount: 1000, paymentMethod: "efectivo" }), [201], "reintegro");

  await check("P7. consultar el resumen no escribe nada: filas, cartera de cheques, rendiciones y aportes idénticos", async () => {
    const before = await storedFingerprint();
    const portfolio0 = ok(await call("GET", "/cash/check-portfolio"), [200], "cartera").body;
    const remittances0 = ok(await call("GET", "/remittances"), [200], "rendiciones").body;
    const own0 = ok(await call("GET", "/cash/own-movements"), [200], "aportes").body;
    const s1 = await summary();
    const s2 = await summary();
    eqv(s2, s1, "el resumen es estable entre consultas");
    eqv(await storedFingerprint(), before, "filas guardadas");
    eqv(ok(await call("GET", "/cash/check-portfolio"), [200], "cartera").body, portfolio0, "cartera de cheques");
    eqv(ok(await call("GET", "/remittances"), [200], "rendiciones").body, remittances0, "rendiciones");
    eqv(ok(await call("GET", "/cash/own-movements"), [200], "aportes").body, own0, "aportes y reintegros");
    eqv([s1.cajaPropia.periodo.aportes, s1.cajaPropia.periodo.reintegros], [5000, 1000], "aportes/reintegros del período sin cambios de criterio");
    eqv(s1.cartera.cheque, 3000, "cheque pendiente (sin cambios de criterio)");
  });
}

main()
  .catch((e) => results.push({ name: "setup", pass: false, message: String(e?.stack ?? e) }))
  .finally(() => {
    console.log(`RESULT_JSON:${JSON.stringify({ results })}`);
    process.exit(results.length > 0 && results.every((r) => r.pass) ? 0 : 1);
  });

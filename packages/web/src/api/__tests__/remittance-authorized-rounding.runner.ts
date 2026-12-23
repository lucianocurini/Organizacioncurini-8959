/**
 * Runner de PROCESO HIJO para remittance-authorized-rounding.test.ts —
 * excedente por redondeo positivo autorizado al rendir un pago de contado.
 *
 * Caso real reproducido con datos ficticios: contado contractual
 * $1.212.529,79 (121252979 centavos), cobrado con un cheque de $1.212.530,00
 * (121253000) y redondeo positivo de 21 centavos registrado y autorizado en
 * el cobro. Al rendir, el cheque se entrega completo a la compañía.
 *
 * `app`/`database` se importan por primera vez en este proceso, apuntando a
 * una SQLite descartable creada acá (support/disposable-db.ts). Nunca dev.db
 * ni Turso. Datos sintéticos (prefijo TEST-RED). Imprime "RESULT_JSON:{...}"
 * y termina con exit 0 solo si todo pasó.
 */
import { mkdtempSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { buildDisposableSchema } from "./support/disposable-db";

const SESSION_ID = "test-session-authorized-rounding-001";
const PREFIX = "TEST-RED";
const DATE = "2028-07-01";

const tmpDir = mkdtempSync(join(tmpdir(), "remittance-rounding-"));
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
  try {
    await fn();
    results.push({ name, pass: true });
  } catch (e: any) {
    results.push({ name, pass: false, message: String(e?.stack ?? e?.message ?? e) });
  }
}
function assertEqual(actual: unknown, expected: unknown, label: string): void {
  if (actual !== expected) throw new Error(`${label}: esperado ${JSON.stringify(expected)}, obtuve ${JSON.stringify(actual)}`);
}
function assertTrue(cond: boolean, label: string): void {
  if (!cond) throw new Error(`${label}: esperado true`);
}

const CASH_CENTS = 121252979; // $1.212.529,79 contractual
const CHECK_CENTS = 121253000; // $1.212.530,00 cheque recibido
const pesos = (cents: number) => cents / 100;
const cents = (p: number) => Math.round(p * 100);

async function main(): Promise<void> {
  await buildDisposableSchema(dbPath);

  const { default: app } = await import("../index");
  const { database: db } = await import("../database/index");
  const schema = await import("../database/schema");
  const { eq, inArray } = await import("drizzle-orm");

  const [admin] = await db.insert(schema.users).values({
    name: "QA Redondeo Admin", email: "test-red-admin@test.local", password: "hashed-dummy", role: "admin", active: 1,
  }).returning({ id: schema.users.id });
  const adminId = admin!.id;
  await db.insert(schema.sessions).values({ id: SESSION_ID, userId: adminId, expiresAt: new Date(Date.now() + 86400000) });

  const [coA] = await db.insert(schema.companies).values({ name: `${PREFIX} Compañía Norte` }).returning({ id: schema.companies.id, name: schema.companies.name });
  const [coB] = await db.insert(schema.companies).values({ name: `${PREFIX} Compañía Sur` }).returning({ id: schema.companies.id, name: schema.companies.name });
  const A = coA!, B = coB!;

  async function call(method: string, path: string, body?: unknown) {
    const res = await app.fetch(new Request(`http://localhost/api${path}`, {
      method, headers: { "x-session-id": SESSION_ID, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    }));
    const text = await res.text();
    let json: any = null;
    try { json = JSON.parse(text); } catch { json = text; }
    return { status: res.status, body: json };
  }

  let seq = 0;
  const cheque = (amountCents: number) => ({
    checkNumber: `${PREFIX}-CH-${++seq}`, bankName: `${PREFIX} Banco`, dueDate: "2028-08-15", amount: pesos(amountCents), drawerName: `${PREFIX} Librador`,
  });

  /**
   * Pago de contado ficticio: póliza de la compañía dada, 4 cuotas, contado
   * contractual `cashCents`, cobrado con `means`. Si los medios difieren del
   * contado, se acepta el redondeo (ajuste_redondeo), como en la pantalla.
   */
  async function cashPeriod(company: { id: number }, cashCents: number, means: Array<{ method: string; cents: number }>) {
    const [ins] = await db.insert(schema.insureds).values({ name: `${PREFIX} Asegurado ${++seq}`, createdBy: adminId }).returning({ id: schema.insureds.id });
    const [pol] = await db.insert(schema.policies).values({
      policyNumber: `${PREFIX}-${++seq}`, type: "automotor", status: "activa", companyId: company.id, insuredId: ins!.id,
      startDate: "2028-01-01", endDate: "2028-12-31", isRebilling: 0, createdBy: adminId,
    }).returning({ id: schema.policies.id });
    const nominalEachCents = Math.ceil((cashCents * 1.05) / 4);
    for (let n = 1; n <= 4; n++) {
      await db.insert(schema.policyInstallments).values({ policyId: pol!.id, number: n, dueDate: DATE, amount: pesos(nominalEachCents), status: "pendiente", rendered: 0 });
    }
    const put = await call("PUT", `/policies/${pol!.id}`, { cashPaymentAmountCents: cashCents });
    if (put.status !== 200) throw new Error(`PUT /policies -> ${put.status} ${JSON.stringify(put.body)}`);
    const receivedCents = means.reduce((s, m) => s + m.cents, 0);
    const r = await call("POST", "/payment-batches/cash-period-payment", {
      policyId: pol!.id, rebillingId: null, paymentDate: DATE,
      splits: means.map((m) => (m.method === "cheque"
        ? { method: "cheque", amount: pesos(m.cents), checks: [cheque(m.cents)] }
        : { method: m.method, amount: pesos(m.cents) })),
      ...(receivedCents !== cashCents ? { accountDifferenceResolution: { action: "ajuste_redondeo" } } : {}),
    });
    if (r.status !== 201) throw new Error(`POST cash-period-payment -> ${r.status} ${JSON.stringify(r.body)}`);
    const batchId = r.body.id as number;
    const splits = await db.select().from(schema.paymentBatchSplits).where(eq(schema.paymentBatchSplits.batchId, batchId)).all();
    const checks = splits.length
      ? await db.select().from(schema.receivedChecks).where(inArray(schema.receivedChecks.batchSplitId, splits.map((s: any) => s.id))).all()
      : [];
    return { batchId, policyId: pol!.id, checkIds: checks.map((c: any) => c.id as number), cashCents, receivedCents };
  }

  /** Pago individual (manual) con un cheque — para tener cheques "de otro cobro" en cartera. */
  async function looseCheck(company: { name: string }, amountCents: number) {
    const r = await call("POST", "/payments", {
      manualPayer: `${PREFIX} Pagador ${++seq}`, manualPolicyNumber: `${PREFIX}-M${seq}`, manualCompany: company.name,
      amount: pesos(amountCents), paymentDate: DATE, splits: [{ method: "cheque", amount: pesos(amountCents), checks: [cheque(amountCents)] }],
    });
    if (r.status !== 201) throw new Error(`POST /payments -> ${r.status} ${JSON.stringify(r.body)}`);
    const splits = await db.select().from(schema.paymentSplits).where(eq(schema.paymentSplits.paymentId, r.body.id)).all();
    const [chk] = await db.select().from(schema.receivedChecks).where(inArray(schema.receivedChecks.paymentSplitId, splits.map((s: any) => s.id))).all();
    return { paymentId: r.body.id as number, checkId: chk!.id as number };
  }

  function rendir(opts: {
    batches: Array<{ batchId: number; cashCents: number }>;
    breakdown: Record<string, number>;
    checks?: number[];
    companyId?: number;
  }) {
    return call("POST", "/remittances", {
      date: DATE, canal: "directo", paymentBreakdown: opts.breakdown,
      deliveredCheckIds: opts.checks, deliveryCompanyId: opts.companyId,
      items: opts.batches.map((b) => ({
        source: "payment_batch", sourceId: b.batchId, amount: pesos(b.cashCents), debtorStatus: "pagado",
        clientName: "x", policyNumber: "x", companyName: "x",
      })),
    });
  }

  const cajaNetaCents = async () => {
    const r = await call("GET", "/cash/summary");
    if (r.status !== 200) throw new Error(`GET /cash/summary -> ${r.status}`);
    return cents(r.body.cajaNeta.total);
  };
  const carteraInconsistencias = async () => (await call("GET", "/cash/summary")).body.carteraInconsistencias as any[];
  const portfolio = async () => {
    const r = await call("GET", "/cash/check-portfolio");
    if (r.status !== 200) throw new Error(`GET /cash/check-portfolio -> ${r.status}`);
    return r.body as any;
  };
  const checkRow = (id: number) => db.select().from(schema.receivedChecks).where(eq(schema.receivedChecks.id, id)).get() as Promise<any>;
  const deliveriesOf = (id: number) => db.select().from(schema.checkDeliveries).where(eq(schema.checkDeliveries.receivedCheckId, id)).all() as Promise<any[]>;
  const cppOf = (batchId: number) => db.select().from(schema.cashPeriodPayments).where(eq(schema.cashPeriodPayments.paymentBatchId, batchId)).get() as Promise<any>;
  const adjustmentsOf = (batchId: number) => db.select().from(schema.paymentAmountAdjustments).where(eq(schema.paymentAmountAdjustments.paymentBatchId, batchId)).all() as Promise<any[]>;
  const countRows = async (table: any) => (await db.select().from(table).all()).length;
  const snapshot = async () => ({
    remittances: await countRows(schema.remittances),
    items: await countRows(schema.remittanceItems),
    allocations: await countRows(schema.remittanceAllocations),
    deliveries: await countRows(schema.checkDeliveries),
    adjustments: await countRows(schema.paymentAmountAdjustments),
    movements: await countRows(schema.insuredAccountMovements),
  });
  async function assertNothingWritten(before: Awaited<ReturnType<typeof snapshot>>, batchIds: number[], checkIds: number[], label: string) {
    const after = await snapshot();
    assertEqual(JSON.stringify(after), JSON.stringify(before), `${label}: no se escribió nada`);
    for (const id of batchIds) assertEqual((await cppOf(id)).rendered, 0, `${label}: el contado ${id} sigue sin rendir`);
    for (const id of checkIds) assertEqual((await checkRow(id)).status, "en_cartera", `${label}: el cheque ${id} sigue en cartera`);
  }
  async function pendingItem(batchId: number) {
    const r = await call("GET", "/remittances/pending");
    if (r.status !== 200) throw new Error(`GET /remittances/pending -> ${r.status}`);
    const list = (Array.isArray(r.body) ? r.body : r.body.payments ?? r.body.items ?? []) as any[];
    return list.find((x) => x.source === "payment_batch" && x.sourceId === batchId) ?? null;
  }

  // ─── R1 ────────────────────────────────────────────────────────────────────
  const p1 = await cashPeriod(A, CASH_CENTS, [{ method: "cheque", cents: CHECK_CENTS }]);
  let r1RemittanceId = 0;
  let cajaBeforeR1 = 0;
  await check("R1. redondeo positivo autorizado (+$0,21): confirma, el cheque se entrega completo y Caja baja exactamente $1.212.530,00", async () => {
    const adj = await adjustmentsOf(p1.batchId);
    assertEqual(adj.length, 1, "un ajuste registrado en el cobro");
    assertEqual(adj[0].amountCents, 21, "ajuste +21");
    const pend = await pendingItem(p1.batchId);
    assertTrue(pend != null && pend.blocked === false, "el contado figura pendiente y seleccionable");
    assertEqual(pend.amount, pesos(CASH_CENTS), "el pendiente conserva el contado contractual");
    cajaBeforeR1 = await cajaNetaCents();
    const port0 = await portfolio();
    const adjBefore = await snapshot();
    const res = await rendir({ batches: [p1], breakdown: { cheque: pesos(CHECK_CENTS) }, checks: p1.checkIds, companyId: A.id });
    assertEqual(res.status, 200, `rendir (${JSON.stringify(res.body)})`);
    r1RemittanceId = res.body.id;
    const rem = await db.select().from(schema.remittances).where(eq(schema.remittances.id, r1RemittanceId)).get() as any;
    assertEqual(cents(rem.totalAmount), CASH_CENTS, "remittances.totalAmount = contado contractual");
    assertEqual(cents(rem.totalPaid), CHECK_CENTS, "remittances.totalPaid = dinero entregado");
    const [item] = await db.select().from(schema.remittanceItems).where(eq(schema.remittanceItems.remittanceId, r1RemittanceId)).all() as any[];
    assertEqual(cents(item.amount), CASH_CENTS, "remittance_items.amount = contado contractual");
    const allocs = await db.select().from(schema.remittanceAllocations).where(eq(schema.remittanceAllocations.remittanceId, r1RemittanceId)).all() as any[];
    assertEqual(allocs.reduce((s, a) => s + a.amountCents, 0), CHECK_CENTS, "allocations = dinero real");
    const chk = await checkRow(p1.checkIds[0]!);
    assertEqual(chk.status, "entregado_compania", "cheque entregado");
    const [d] = await deliveriesOf(p1.checkIds[0]!);
    assertEqual(d.amountCents, CHECK_CENTS, "entrega por el importe completo");
    assertEqual(d.companyId, A.id, "a la compañía del contado");
    assertEqual((await cppOf(p1.batchId)).rendered, 1, "contado rendido");
    const after = await snapshot();
    assertEqual(after.adjustments, adjBefore.adjustments, "sin ajustes nuevos");
    assertEqual(after.movements, adjBefore.movements, "sin movimientos de cuenta (saldo a favor)");
    assertEqual((await adjustmentsOf(p1.batchId))[0].amountCents, 21, "el ajuste original no cambia");
    assertEqual(cajaBeforeR1 - (await cajaNetaCents()), CHECK_CENTS, "Caja baja exactamente el cheque entregado");
    const port1 = await portfolio();
    assertEqual(port0.totals.enCartera.amountCents - port1.totals.enCartera.amountCents, CHECK_CENTS, "la cartera baja el cheque completo");
    assertEqual((await carteraInconsistencias()).length, 0, "sin inconsistencias de cartera en Caja");
    const list = await call("GET", "/remittances");
    const listed = (list.body as any[]).find((r) => r.id === r1RemittanceId);
    assertEqual(cents(listed.totalAmount), CASH_CENTS, "reporte: total contractual");
    assertEqual(cents(listed.totalPaid), CHECK_CENTS, "reporte: total entregado");
    assertEqual(listed.deliveredChecks.length, 1, "reporte: cheque entregado listado");
    assertTrue((await pendingItem(p1.batchId)) == null, "ya no figura pendiente");
  });

  // ─── R2 ────────────────────────────────────────────────────────────────────
  await check("R2. cheque exacto sin ajuste: igual que hoy", async () => {
    const p = await cashPeriod(A, 5000000, [{ method: "cheque", cents: 5000000 }]);
    assertEqual((await adjustmentsOf(p.batchId)).length, 0, "sin ajuste");
    assertEqual((await pendingItem(p.batchId)).cashPeriodPayment.authorizedRoundingExcessCents, 0, "excedente 0");
    const before = await cajaNetaCents();
    const res = await rendir({ batches: [p], breakdown: { cheque: 50000 }, checks: p.checkIds, companyId: A.id });
    assertEqual(res.status, 200, `rendir (${JSON.stringify(res.body)})`);
    assertEqual(before - (await cajaNetaCents()), 5000000, "Caja baja el cheque");
    const s0 = await snapshot();
    const p2 = await cashPeriod(A, 5000000, [{ method: "cheque", cents: 5000000 }]);
    const s1 = await snapshot();
    const over = await rendir({ batches: [p2], breakdown: { cheque: 50000, efectivo: 0.21 }, checks: p2.checkIds, companyId: A.id });
    assertEqual(over.status, 400, `sin ajuste, medios de más se rechazan (${JSON.stringify(over.body)})`);
    await assertNothingWritten(s1, [p2.batchId], p2.checkIds, "medios de más sin ajuste");
    assertTrue(s0.remittances === s1.remittances, "control");
  });

  // ─── R3 ────────────────────────────────────────────────────────────────────
  await check("R3. redondeo negativo (−$0,79): sin completar se rechaza; completando $0,79 en efectivo confirma (igual que hoy)", async () => {
    const p = await cashPeriod(A, CASH_CENTS, [{ method: "cheque", cents: CASH_CENTS - 79 }]);
    assertEqual((await adjustmentsOf(p.batchId))[0].amountCents, -79, "ajuste −79");
    assertEqual((await pendingItem(p.batchId)).cashPeriodPayment.authorizedRoundingExcessCents, 0, "un redondeo negativo nunca es excedente");
    const s = await snapshot();
    const bad = await rendir({ batches: [p], breakdown: { cheque: pesos(CASH_CENTS - 79) }, checks: p.checkIds, companyId: A.id });
    assertEqual(bad.status, 400, `sin completar se rechaza (${JSON.stringify(bad.body)})`);
    await assertNothingWritten(s, [p.batchId], p.checkIds, "negativo sin completar");
    const ok = await rendir({ batches: [p], breakdown: { cheque: pesos(CASH_CENTS - 79), efectivo: 0.79 }, checks: p.checkIds, companyId: A.id });
    assertEqual(ok.status, 200, `completando $0,79 confirma (${JSON.stringify(ok.body)})`);
    assertEqual((await adjustmentsOf(p.batchId))[0].amountCents, -79, "el ajuste no cambia");
  });

  // ─── R4 ────────────────────────────────────────────────────────────────────
  await check("R4. diferencias no autorizadas se rechazan sin escribir: sin ajuste, por encima del ajuste, ajuste que no coincide, otra compañía, contado mixto", async () => {
    // a) Excedente sin ajuste: contado exacto por transferencia + un cheque de otro cobro $0,21 mayor.
    {
      const p = await cashPeriod(A, 3000000, [{ method: "transferencia", cents: 3000000 }]);
      const loose = await looseCheck(A, 3000021);
      const s = await snapshot();
      const r = await rendir({ batches: [p], breakdown: { cheque: pesos(3000021) }, checks: [loose.checkId], companyId: A.id });
      assertEqual(r.status, 400, `a) sin ajuste (${JSON.stringify(r.body)})`); assertTrue(String(r.body.error).includes("La suma de los medios"), "a) motivo: medios");
      await assertNothingWritten(s, [p.batchId], [loose.checkId], "a) sin ajuste");
    }
    // a2) Lote con recibido ≠ aplicado pero sin fila de ajuste (estado inconsistente).
    {
      const p = await cashPeriod(A, CASH_CENTS, [{ method: "cheque", cents: CHECK_CENTS }]);
      await db.delete(schema.paymentAmountAdjustments).where(eq(schema.paymentAmountAdjustments.paymentBatchId, p.batchId));
      const s = await snapshot();
      const r = await rendir({ batches: [p], breakdown: { cheque: pesos(CHECK_CENTS) }, checks: p.checkIds, companyId: A.id });
      assertEqual(r.status, 400, `a2) diferencia sin ajuste registrado (${JSON.stringify(r.body)})`); assertTrue(String(r.body.error).includes("La suma de los medios"), "a2) motivo: medios");
      await assertNothingWritten(s, [p.batchId], p.checkIds, "a2) sin ajuste registrado");
    }
    // b) Por encima del ajuste: medios = contado + 21 + 10; y cheque de otro cobro que supera contado + 21.
    {
      const p = await cashPeriod(A, CASH_CENTS, [{ method: "cheque", cents: CHECK_CENTS }]);
      const s = await snapshot();
      const r = await rendir({ batches: [p], breakdown: { cheque: pesos(CHECK_CENTS), efectivo: 0.10 }, checks: p.checkIds, companyId: A.id });
      assertEqual(r.status, 400, `b) medios por encima del excedente (${JSON.stringify(r.body)})`);
      await assertNothingWritten(s, [p.batchId], p.checkIds, "b) por encima");
      const loose = await looseCheck(A, CHECK_CENTS + 1);
      const s2 = await snapshot();
      const r2 = await rendir({ batches: [p], breakdown: { cheque: pesos(CHECK_CENTS + 1) }, checks: [loose.checkId], companyId: A.id });
      assertEqual(r2.status, 400, `b) cheque mayor que contado + excedente (${JSON.stringify(r2.body)})`); assertTrue(String(r2.body.error).includes("La suma de los medios"), "b) motivo: medios");
      await assertNothingWritten(s2, [p.batchId], [loose.checkId], "b) cheque mayor");
      const r3 = await rendir({ batches: [p], breakdown: { cheque: pesos(CHECK_CENTS) }, checks: p.checkIds, companyId: A.id });
      assertEqual(r3.status, 200, `b) control: exacto con el excedente confirma (${JSON.stringify(r3.body)})`);
    }
    // c) Ajuste que no coincide con la diferencia real, dos ajustes, o por encima del tope.
    {
      const p = await cashPeriod(A, CASH_CENTS, [{ method: "cheque", cents: CHECK_CENTS }]);
      await db.update(schema.paymentAmountAdjustments).set({ amountCents: 15 }).where(eq(schema.paymentAmountAdjustments.paymentBatchId, p.batchId));
      let s = await snapshot();
      let r = await rendir({ batches: [p], breakdown: { cheque: pesos(CHECK_CENTS) }, checks: p.checkIds, companyId: A.id });
      assertEqual(r.status, 400, `c) ajuste 15 ≠ diferencia 21 (${JSON.stringify(r.body)})`);
      await assertNothingWritten(s, [p.batchId], p.checkIds, "c) no coincide");
      await db.update(schema.paymentAmountAdjustments).set({ amountCents: 21 }).where(eq(schema.paymentAmountAdjustments.paymentBatchId, p.batchId));
      await db.insert(schema.paymentAmountAdjustments).values({ paymentBatchId: p.batchId, amountCents: 21, reason: "duplicado ficticio", authorizedBy: adminId, createdBy: adminId, createdAt: new Date() });
      s = await snapshot();
      r = await rendir({ batches: [p], breakdown: { cheque: pesos(CHECK_CENTS) }, checks: p.checkIds, companyId: A.id });
      assertEqual(r.status, 400, `c) dos ajustes (${JSON.stringify(r.body)})`);
      await assertNothingWritten(s, [p.batchId], p.checkIds, "c) dos ajustes");
      const big = await cashPeriod(A, 4000000, [{ method: "cheque", cents: 4000500 }]);
      await db.update(schema.paymentBatches).set({ receivedAmountCents: 4000600 }).where(eq(schema.paymentBatches.id, big.batchId));
      await db.update(schema.paymentAmountAdjustments).set({ amountCents: 600 }).where(eq(schema.paymentAmountAdjustments.paymentBatchId, big.batchId));
      await db.update(schema.receivedChecks).set({ amountCents: 4000600 }).where(eq(schema.receivedChecks.id, big.checkIds[0]!));
      await db.update(schema.paymentBatchSplits).set({ amountCents: 4000600 }).where(eq(schema.paymentBatchSplits.batchId, big.batchId));
      s = await snapshot();
      r = await rendir({ batches: [big], breakdown: { cheque: pesos(4000600) }, checks: big.checkIds, companyId: A.id });
      assertEqual(r.status, 400, `c) por encima del tope de 500 centavos (${JSON.stringify(r.body)})`);
      await assertNothingWritten(s, [big.batchId], big.checkIds, "c) tope");
    }
    // d) Otra compañía: el excedente de Norte no compensa lo que se rinde a Sur.
    {
      const pa = await cashPeriod(A, CASH_CENTS, [{ method: "cheque", cents: CHECK_CENTS }]);
      const pb = await cashPeriod(B, CASH_CENTS, [{ method: "transferencia", cents: CASH_CENTS }]);
      const s = await snapshot();
      const r = await rendir({
        batches: [pa, pb], breakdown: { cheque: pesos(CHECK_CENTS), transferencia: pesos(CASH_CENTS) }, checks: pa.checkIds, companyId: B.id,
      });
      assertEqual(r.status, 400, `d) cheque de Norte entregado a Sur (${JSON.stringify(r.body)})`); assertTrue(String(r.body.error).includes("superan lo que se rinde a"), "d) motivo: destino por compañía");
      await assertNothingWritten(s, [pa.batchId, pb.batchId], pa.checkIds, "d) otra compañía");
    }
    // e) Contado mixto (lote con otras cuotas): nunca lleva excedente.
    {
      const p = await cashPeriod(A, CASH_CENTS, [{ method: "cheque", cents: CHECK_CENTS }]);
      const [inst] = await db.insert(schema.policyInstallments).values({ policyId: p.policyId, number: 9, dueDate: DATE, amount: 10, status: "pagada", rendered: 0 }).returning({ id: schema.policyInstallments.id });
      await db.insert(schema.payments).values({
        policyId: p.policyId, installmentId: inst!.id, batchId: p.batchId, amount: 10, paymentMethod: "lote", paymentDate: DATE,
        status: "confirmado", rendered: 0, createdBy: adminId,
      } as any);
      const s = await snapshot();
      const r = await call("POST", "/remittances", {
        date: DATE, canal: "directo", paymentBreakdown: { cheque: pesos(CHECK_CENTS) }, deliveredCheckIds: p.checkIds, deliveryCompanyId: A.id,
        items: [{ source: "payment_batch", sourceId: p.batchId, amount: pesos(CASH_CENTS), paymentMethod: "cheque", debtorStatus: "pagado" }],
      });
      assertEqual(r.status, 400, `e) contado mixto (${JSON.stringify(r.body)})`); assertTrue(String(r.body.error).includes("La suma de los medios"), "e) motivo: medios");
      await assertNothingWritten(s, [p.batchId], p.checkIds, "e) mixto");
    }
  });

  // ─── R5 ────────────────────────────────────────────────────────────────────
  await check("R5. dos contados en la misma rendición (uno con excedente, otro exacto): total entregado = contractual + $0,21", async () => {
    const pa = await cashPeriod(A, CASH_CENTS, [{ method: "cheque", cents: CHECK_CENTS }]);
    const pb = await cashPeriod(A, 5000000, [{ method: "transferencia", cents: 5000000 }]);
    const before = await cajaNetaCents();
    const r = await rendir({ batches: [pa, pb], breakdown: { cheque: pesos(CHECK_CENTS), transferencia: 50000 }, checks: pa.checkIds, companyId: A.id });
    assertEqual(r.status, 200, `rendir (${JSON.stringify(r.body)})`);
    const rem = await db.select().from(schema.remittances).where(eq(schema.remittances.id, r.body.id)).get() as any;
    assertEqual(cents(rem.totalAmount), CASH_CENTS + 5000000, "total contractual");
    assertEqual(cents(rem.totalPaid), CHECK_CENTS + 5000000, "total entregado");
    assertEqual(before - (await cajaNetaCents()), CHECK_CENTS + 5000000, "Caja baja el dinero real de ambos");
    assertEqual((await cppOf(pa.batchId)).rendered, 1, "contado A rendido");
    assertEqual((await cppOf(pb.batchId)).rendered, 1, "contado B rendido");
    const pc = await cashPeriod(A, CASH_CENTS, [{ method: "cheque", cents: CHECK_CENTS }]);
    const pd = await cashPeriod(A, 5000000, [{ method: "transferencia", cents: 5000000 }]);
    const s = await snapshot();
    const twice = await rendir({ batches: [pc, pd], breakdown: { cheque: pesos(CHECK_CENTS), transferencia: 50000.21 }, checks: pc.checkIds, companyId: A.id });
    assertEqual(twice.status, 400, `el excedente no se suma dos veces (${JSON.stringify(twice.body)})`);
    await assertNothingWritten(s, [pc.batchId, pd.batchId], pc.checkIds, "excedente duplicado");
  });

  // ─── R6 ────────────────────────────────────────────────────────────────────
  await check("R6. anular la rendición: vuelve a pendiente, Caja vuelve a contar los $0,21, cheque en devolución pendiente, se vuelve a rendir una sola vez, el ajuste no cambia", async () => {
    assertTrue(r1RemittanceId > 0, "R1 dejó una rendición");
    const cajaRendered = await cajaNetaCents();
    const del = await call("DELETE", `/remittances/${r1RemittanceId}`);
    assertEqual(del.status, 200, `anular (${JSON.stringify(del.body)})`);
    assertEqual(del.body.checksPendingReturn, 1, "un cheque queda con devolución pendiente");
    assertEqual((await cppOf(p1.batchId)).rendered, 0, "contado vuelve a pendiente");
    assertEqual((await cajaNetaCents()) - cajaRendered, CHECK_CENTS, "Caja vuelve a contar el contado + $0,21");
    const [d] = await deliveriesOf(p1.checkIds[0]!);
    assertEqual(d.status, "devolucion_pendiente", "entrega en devolución pendiente");
    assertEqual((await adjustmentsOf(p1.batchId)).length, 1, "el ajuste sigue siendo uno");
    assertEqual((await adjustmentsOf(p1.batchId))[0].amountCents, 21, "el ajuste no cambia");
    const pend = await pendingItem(p1.batchId);
    assertEqual(pend?.cashPeriodPayment?.authorizedRoundingExcessCents, 21, "vuelve a figurar con su excedente");
    assertEqual((await call("POST", `/cash/check-portfolio/${p1.checkIds[0]}/confirm-return`, {})).status, 200, "se confirma la devolución del cheque");
    const again = await rendir({ batches: [p1], breakdown: { cheque: pesos(CHECK_CENTS) }, checks: p1.checkIds, companyId: A.id });
    assertEqual(again.status, 200, `se vuelve a rendir (${JSON.stringify(again.body)})`);
    const s = await snapshot();
    const third = await rendir({ batches: [p1], breakdown: { cheque: pesos(CHECK_CENTS) }, checks: p1.checkIds, companyId: A.id });
    assertTrue(third.status === 409 || third.status === 400, `no se rinde dos veces (status ${third.status})`);
    assertEqual(JSON.stringify(await snapshot()), JSON.stringify(s), "el segundo intento no escribió nada");
    assertEqual((await adjustmentsOf(p1.batchId))[0].amountCents, 21, "el ajuste sigue igual");
  });

  // ─── R7 ────────────────────────────────────────────────────────────────────
  await check("R7. anular el cobro antes de rendir: el contado deja de estar pendiente y ya no se puede rendir con su excedente", async () => {
    const p = await cashPeriod(A, CASH_CENTS, [{ method: "cheque", cents: CHECK_CENTS }]);
    const cajaBefore = await cajaNetaCents();
    const cancel = await call("POST", `/payment-batches/${p.batchId}/cancel`, { confirm: true });
    assertEqual(cancel.status, 200, `anular cobro (${JSON.stringify(cancel.body)})`);
    assertTrue((await pendingItem(p.batchId)) == null, "ya no figura pendiente");
    assertEqual(cajaBefore - (await cajaNetaCents()), CHECK_CENTS, "Caja deja de contar contado + $0,21");
    const s = await snapshot();
    const r = await rendir({ batches: [p], breakdown: { cheque: pesos(CHECK_CENTS) }, checks: p.checkIds, companyId: A.id });
    assertTrue(r.status === 409 || r.status === 400, `rechazado (status ${r.status})`);
    assertEqual(JSON.stringify(await snapshot()), JSON.stringify(s), "sin escrituras");
  });

  // ─── R8 ────────────────────────────────────────────────────────────────────
  await check("R8. concurrencia: dos rendiciones simultáneas del mismo contado con excedente → una sola se guarda", async () => {
    const p = await cashPeriod(A, CASH_CENTS, [{ method: "cheque", cents: CHECK_CENTS }]);
    const s = await snapshot();
    const [r1, r2] = await Promise.all([
      rendir({ batches: [p], breakdown: { cheque: pesos(CHECK_CENTS) }, checks: p.checkIds, companyId: A.id }),
      rendir({ batches: [p], breakdown: { cheque: pesos(CHECK_CENTS) }, checks: p.checkIds, companyId: A.id }),
    ]);
    const statuses = [r1.status, r2.status].sort();
    assertEqual(statuses[0], 200, `una pasa (${JSON.stringify([r1.body, r2.body])})`);
    assertTrue(statuses[1] === 409 || statuses[1] === 400, `la otra se rechaza (status ${statuses[1]})`);
    const after = await snapshot();
    assertEqual(after.remittances - s.remittances, 1, "una sola rendición");
    assertEqual(after.deliveries - s.deliveries, 1, "una sola entrega");
    assertEqual(after.adjustments, s.adjustments, "sin ajustes nuevos");
    // Mismo contado, sin cheques (transferencia por contado + excedente), simultáneas.
    const q = await cashPeriod(A, 2000000, [{ method: "efectivo", cents: 2000021 }]);
    const s2 = await snapshot();
    const [t1, t2] = await Promise.all([
      rendir({ batches: [q], breakdown: { transferencia: pesos(2000021) } }),
      rendir({ batches: [q], breakdown: { transferencia: pesos(2000021) } }),
    ]);
    const st2 = [t1.status, t2.status].sort();
    assertEqual(st2[0], 200, `sin cheques: una pasa (${JSON.stringify([t1.body, t2.body])})`);
    assertTrue(st2[1] === 409 || st2[1] === 400, `sin cheques: la otra se rechaza (status ${st2[1]})`);
    assertEqual((await snapshot()).remittances - s2.remittances, 1, "sin cheques: una sola rendición");
  });

  // ─── R9 ────────────────────────────────────────────────────────────────────
  // Regla definitiva: con excedente autorizado, los medios deben ser
  // exactamente contractual + excedente, también sin cheques (sin la
  // tolerancia general de $1). Sin excedente, la tolerancia de $1 sigue igual.
  await check("R9. sin cheques: con excedente solo se acepta contractual + excedente exacto (ni el contractual solo ni la tolerancia de $1); sin excedente, la tolerancia de $1 sigue igual", async () => {
    const p = await cashPeriod(A, 300000, [{ method: "efectivo", cents: 300450 }]); // +$4,50
    for (const [label, declared] of [
      ["contractual solo", 300000], ["contractual + excedente − 1 centavo", 300449], ["contractual + excedente + 1 centavo", 300451],
      ["dentro de la tolerancia de $1 (+$0,50)", 300500], ["dentro de la tolerancia de $1 (−$0,50)", 300400],
    ] as Array<[string, number]>) {
      const s = await snapshot();
      const r = await rendir({ batches: [p], breakdown: { efectivo: pesos(declared) } });
      assertEqual(r.status, 400, `${label} se rechaza (${JSON.stringify(r.body)})`);
      assertTrue(String(r.body.error).includes("redondeo autorizado"), `${label}: el mensaje explica el excedente`);
      await assertNothingWritten(s, [p.batchId], [], label);
    }
    const ok = await rendir({ batches: [p], breakdown: { efectivo: pesos(300450) } });
    assertEqual(ok.status, 200, `contractual + excedente exacto (${JSON.stringify(ok.body)})`);
    // Contado sin excedente (cobro exacto): la tolerancia de $1 no cambia.
    const exact = await cashPeriod(A, 300000, [{ method: "efectivo", cents: 300000 }]);
    const tol = await rendir({ batches: [exact], breakdown: { efectivo: pesos(300050) } });
    assertEqual(tol.status, 200, `sin excedente, +$0,50 sigue dentro de la tolerancia (${JSON.stringify(tol.body)})`);
    // Redondeo negativo sin cheques: sin cambios (tolerancia de $1 contra el contractual).
    const neg = await cashPeriod(A, 300000, [{ method: "efectivo", cents: 299950 }]);
    const negR = await rendir({ batches: [neg], breakdown: { efectivo: pesos(300000) } });
    assertEqual(negR.status, 200, `redondeo negativo sin cheques, igual que hoy (${JSON.stringify(negR.body)})`);
  });

  // ─── R10 ───────────────────────────────────────────────────────────────────
  await check("R10. coherencia: declarar solo el contractual se rechaza (con y sin cheques); con el excedente, entregado = totalPaid = allocations = baja de Caja; sin ajustes ni saldos nuevos", async () => {
    // Sin cheques.
    const p = await cashPeriod(A, 2000000, [{ method: "efectivo", cents: 2000021 }]);
    let s = await snapshot();
    const only = await rendir({ batches: [p], breakdown: { efectivo: pesos(2000000) } });
    assertEqual(only.status, 400, `sin cheques, solo contractual (${JSON.stringify(only.body)})`);
    await assertNothingWritten(s, [p.batchId], [], "sin cheques, solo contractual");
    // Con cheques: un cheque de otro cobro por exactamente el contractual.
    const q = await cashPeriod(A, 2000000, [{ method: "transferencia", cents: 2000021 }]);
    const loose = await looseCheck(A, 2000000);
    s = await snapshot();
    const onlyChk = await rendir({ batches: [q], breakdown: { cheque: pesos(2000000) }, checks: [loose.checkId], companyId: A.id });
    assertEqual(onlyChk.status, 400, `con cheques, solo contractual (${JSON.stringify(onlyChk.body)})`);
    await assertNothingWritten(s, [q.batchId], [loose.checkId], "con cheques, solo contractual");
    // Entregando el excedente: todo coincide.
    const cajaBefore = await cajaNetaCents();
    s = await snapshot();
    const r = await rendir({ batches: [p], breakdown: { efectivo: pesos(2000021) } });
    assertEqual(r.status, 200, `contractual + excedente (${JSON.stringify(r.body)})`);
    const rem = await db.select().from(schema.remittances).where(eq(schema.remittances.id, r.body.id)).get() as any;
    assertEqual(cents(rem.totalAmount), 2000000, "totalAmount contractual");
    assertEqual(cents(rem.totalPaid), 2000021, "totalPaid = dinero entregado");
    const allocs = await db.select().from(schema.remittanceAllocations).where(eq(schema.remittanceAllocations.remittanceId, r.body.id)).all() as any[];
    assertEqual(allocs.reduce((t, a) => t + a.amountCents, 0), 2000021, "allocations = dinero entregado");
    assertEqual(cajaBefore - (await cajaNetaCents()), 2000021, "Caja baja exactamente lo entregado");
    const listed = ((await call("GET", "/remittances")).body as any[]).find((x) => x.id === r.body.id);
    assertEqual(cents(listed.totalPaid), 2000021, "reporte: total entregado");
    const after = await snapshot();
    assertEqual(after.adjustments, s.adjustments, "sin ajustes nuevos");
    assertEqual(after.movements, s.movements, "sin saldos a favor");
    assertEqual((await carteraInconsistencias()).length, 0, "sin inconsistencias de cartera");
  });
  const failed = results.filter((r) => !r.pass).length;
  console.log("RESULT_JSON:" + JSON.stringify({ results }));
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error("FATAL", e?.stack ?? e);
  console.log("RESULT_JSON:" + JSON.stringify({ results }));
  process.exit(1);
});

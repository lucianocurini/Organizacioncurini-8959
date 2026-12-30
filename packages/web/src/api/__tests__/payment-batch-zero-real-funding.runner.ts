/**
 * Runner de PROCESO HIJO para payment-batch-zero-real-funding.test.ts —
 * "Cobrar en lote" con titular de cuenta SIN dinero nuevo (splits: []):
 * financiado con saldo a favor del titular (total) o con saldo a favor +
 * deuda autorizada del titular (parcial), con titular distinto del asegurado.
 *
 * Igualdad que se exige siempre: total a cancelar = medios reales (0) +
 * crédito aplicado + deuda autorizada. Sin redondeo sin medios reales.
 *
 * `app`/`database` se importan por primera vez en este proceso, apuntando a
 * una SQLite descartable (support/disposable-db.ts). Nunca dev.db ni Turso.
 * Datos sintéticos (prefijo TEST-ZRF). Imprime "RESULT_JSON:{...}".
 */
import { mkdtempSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { buildDisposableSchema } from "./support/disposable-db";
import { SURCHARGE_AMOUNT, SURCHARGE_AMOUNT_CENTS } from "../../lib/payments/batches";

const SESSION_ID = "test-session-zero-real-funding-001";
const PREFIX = "TEST-ZRF";
const PAYMENT_DATE = "2028-02-01";

const tmpDir = mkdtempSync(join(tmpdir(), "batch-zero-real-funding-"));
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
function assertEqual(actual: unknown, expected: unknown, label: string): void {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error(`${label}: esperado ${JSON.stringify(expected)}, obtuve ${JSON.stringify(actual)}`);
}
function assertTrue(cond: boolean, label: string): void { if (!cond) throw new Error(`${label}: esperado true`); }

async function main(): Promise<void> {
  await buildDisposableSchema(dbPath);
  const { default: app } = await import("../index");
  const { database: db } = await import("../database/index");
  const schema = await import("../database/schema");
  const { eq, and, inArray } = await import("drizzle-orm");
  const { loadActiveAccountHolderBalanceCents } = await import("../account-holder-funding-batch");

  const [u] = await db.insert(schema.users).values({
    name: "QA Lote sin dinero", email: "test-zrf@test.local", password: "hashed-dummy", role: "admin", active: 1,
  }).returning({ id: schema.users.id });
  const userId = u!.id;
  await db.insert(schema.sessions).values({ id: SESSION_ID, userId, expiresAt: new Date(Date.now() + 86400000) });
  const [co] = await db.insert(schema.companies).values({ name: `${PREFIX} Compañía` }).returning({ id: schema.companies.id });
  const [riv] = await db.insert(schema.companies).values({ name: `${PREFIX} Rivadavia Seguros` }).returning({ id: schema.companies.id });
  const companyId = co!.id, rivadaviaId = riv!.id;

  let seq = 0;
  async function mkInsured(): Promise<number> {
    const [i] = await db.insert(schema.insureds).values({ name: `${PREFIX} Asegurado ${++seq}`, createdBy: userId }).returning({ id: schema.insureds.id });
    return i!.id;
  }
  async function mkInstallment(insuredId: number, amount: number, company = companyId): Promise<number> {
    const [p] = await db.insert(schema.policies).values({
      policyNumber: `${PREFIX}-${++seq}`, type: "automotor", status: "activa", companyId: company, insuredId,
      startDate: "2028-01-01", endDate: "2028-12-31", isRebilling: 0, createdBy: userId,
    }).returning({ id: schema.policies.id });
    const [i] = await db.insert(schema.policyInstallments).values({
      policyId: p!.id, number: 1, dueDate: PAYMENT_DATE, amount, status: "pendiente", rendered: 0,
    }).returning({ id: schema.policyInstallments.id });
    return i!.id;
  }
  async function seedCredit(insuredId: number, cents: number) {
    await db.insert(schema.insuredAccountMovements).values({ insuredId, type: "saldo_a_favor", signedAmountCents: cents, status: "activo", createdBy: userId, createdAt: new Date() });
  }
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
  let keySeq = 0;
  const newKey = () => `zrf-key-${++keySeq}`;
  const lote = (holder: number, installmentIds: number[], extra: Record<string, unknown> = {}) => ({
    paymentDate: PAYMENT_DATE, accountHolderInsuredId: holder, idempotencyKey: newKey(),
    items: installmentIds.map((installmentId) => ({ source: "installment", installmentId })), splits: [], ...extra,
  });
  const postLote = (body: unknown) => call("POST", "/payment-batches", body);
  const balance = (id: number) => loadActiveAccountHolderBalanceCents(db, id);
  async function cajaTotal(): Promise<number> {
    const r = await call("GET", "/cash/summary");
    if (r.status !== 200) throw new Error(`GET /cash/summary -> ${r.status}`);
    assertEqual((r.body.carteraInconsistencias ?? []).length, 0, "Caja sin inconsistencias de cartera");
    return Math.round(r.body.cajaNeta.total * 100);
  }
  const children = (batchId: number) => db.select().from(schema.payments).where(eq(schema.payments.batchId, batchId)).all() as Promise<any[]>;
  const childByInstallment = async (batchId: number, installmentId: number) => (await children(batchId)).find((p) => p.installmentId === installmentId)!;
  const installmentStatus = async (id: number) => (await db.select().from(schema.policyInstallments).where(eq(schema.policyInstallments.id, id)).get() as any)?.status;
  const movementsOf = (insuredId: number) => db.select().from(schema.insuredAccountMovements).where(eq(schema.insuredAccountMovements.insuredId, insuredId)).all() as Promise<any[]>;
  const movementsOfBatch = (batchId: number) => db.select().from(schema.insuredAccountMovements).where(eq(schema.insuredAccountMovements.originBatchId, batchId)).all() as Promise<any[]>;
  const fundingOf = (batchId: number) => db.select().from(schema.paymentBatchFundingAllocations).where(eq(schema.paymentBatchFundingAllocations.paymentBatchId, batchId)).all() as Promise<any[]>;
  const surchargesOf = async (batchId: number) => {
    const ids = (await children(batchId)).map((p) => p.id);
    return ids.length ? db.select().from(schema.cashEntries).where(and(inArray(schema.cashEntries.paymentId, ids), eq(schema.cashEntries.entryType, "pronto_pago_surcharge"))).all() as Promise<any[]> : [];
  };
  const countAll = async (t: any) => (await db.select().from(t).all()).length;
  async function snapshot() {
    return {
      batches: await countAll(schema.paymentBatches), splits: await countAll(schema.paymentBatchSplits), checks: await countAll(schema.receivedChecks),
      payments: await countAll(schema.payments), movements: await countAll(schema.insuredAccountMovements), funding: await countAll(schema.paymentBatchFundingAllocations),
      adjustments: await countAll(schema.paymentAmountAdjustments), cashEntries: await countAll(schema.cashEntries), idem: await countAll(schema.accountHolderFundingIdempotencyKeys),
      remittances: await countAll(schema.remittances),
    };
  }
  const render = async (paymentId: number, cents: number, method = "efectivo") => call("POST", "/remittances", {
    date: PAYMENT_DATE, canal: "directo", paymentBreakdown: { [method]: cents / 100 },
    items: [{ source: "payment", sourceId: paymentId, amount: cents / 100, paymentMethod: method }],
  });
  const renderProntoPago = async (paymentId: number, cents: number, method = "efectivo") => call("POST", "/remittances", {
    date: PAYMENT_DATE, canal: "pronto_pago", paymentBreakdown: { [method]: cents / 100 + SURCHARGE_AMOUNT },
    items: [{ source: "payment", sourceId: paymentId, amount: cents / 100, paymentMethod: method }],
  });
  const cancelBatch = (batchId: number) => call("POST", `/payment-batches/${batchId}/cancel`, { confirm: true, reason: null });
  async function assertNoWrites(before: Awaited<ReturnType<typeof snapshot>>, label: string) {
    assertEqual(await snapshot(), before, `${label}: no se escribió nada`);
  }

  // ─── L1 ────────────────────────────────────────────────────────────────────
  await check("L1. una cuota de OTRO asegurado, 100% con saldo del titular, sin medios reales: pagada, saldo consumido una vez, sin dinero ni Caja nuevos", async () => {
    const holder = await mkInsured();
    const other = await mkInsured();
    const inst = await mkInstallment(other, 100000);
    await seedCredit(holder, 15000000);
    const caja0 = await cajaTotal();
    const r = await postLote(lote(holder, [inst], { creditAppliedCents: 10000000 }));
    assertEqual(r.status, 201, `status (${JSON.stringify(r.body)})`);
    const batchId = r.body.id as number;
    const b = await db.select().from(schema.paymentBatches).where(eq(schema.paymentBatches.id, batchId)).get() as any;
    assertEqual([b.receivedAmountCents, b.totalReceivedCents, b.accountHolderInsuredId], [0, 10000000, holder], "lote: sin dinero real, total aplicado, titular");
    assertEqual((await db.select().from(schema.paymentBatchSplits).where(eq(schema.paymentBatchSplits.batchId, batchId)).all()).length, 0, "sin medios reales");
    assertEqual(await installmentStatus(inst), "pagada", "cuota pagada");
    const movs = await movementsOfBatch(batchId);
    assertEqual(movs.map((m) => [m.insuredId, m.type, m.signedAmountCents, m.status]), [[holder, "aplicacion_saldo_favor", -10000000, "activo"]], "una sola aplicación, en el titular");
    assertEqual((await movementsOf(other)).length, 0, "el asegurado de la póliza no tiene movimientos");
    const fund = await fundingOf(batchId);
    const child = await childByInstallment(batchId, inst);
    assertEqual(fund.map((f) => [f.sourceAccountMovementId, f.paymentId, f.amountCents]), [[movs[0].id, child.id, 10000000]], "financiación: movimiento → pago");
    assertEqual(await balance(holder), 5000000, "saldo restante del titular");
    assertEqual(await cajaTotal(), caja0, "Caja sin cambios al cobrar");
  });

  // ─── L2 / L3 ───────────────────────────────────────────────────────────────
  let l2: { batchId: number; holder: number; insts: number[]; caja0: number } | null = null;
  await check("L2. lote con varias pólizas y asegurados (incluye Pronto Pago Rivadavia cubierto por el saldo): financiación hacia cada pago y recargo", async () => {
    const holder = await mkInsured();
    const a = await mkInsured(), bIns = await mkInsured();
    const i1 = await mkInstallment(a, 50000);
    const i2 = await mkInstallment(bIns, 30000, rivadaviaId);
    const i3 = await mkInstallment(holder, 20000);
    const total = 10000000 + SURCHARGE_AMOUNT_CENTS;
    await seedCredit(holder, total + 100);
    const caja0 = await cajaTotal();
    const r = await postLote(lote(holder, [i1, i2, i3], { creditAppliedCents: total }));
    assertEqual(r.status, 201, `status (${JSON.stringify(r.body)})`);
    const batchId = r.body.id as number;
    const b = await db.select().from(schema.paymentBatches).where(eq(schema.paymentBatches.id, batchId)).get() as any;
    assertEqual([b.receivedAmountCents, b.totalReceivedCents, b.surchargeAmountCents], [0, total, SURCHARGE_AMOUNT_CENTS], "lote");
    for (const i of [i1, i2, i3]) assertEqual(await installmentStatus(i), "pagada", `cuota ${i} pagada`);
    const fund = await fundingOf(batchId);
    const movs = await movementsOfBatch(batchId);
    assertEqual(movs.length, 1, "una sola aplicación");
    assertTrue(fund.every((f) => f.sourceAccountMovementId === movs[0].id), "toda la financiación sale del saldo");
    const sur = await surchargesOf(batchId);
    assertEqual(sur.map((s) => Math.round(s.amount * 100)), [SURCHARGE_AMOUNT_CENTS], "un recargo Rivadavia");
    assertEqual(fund.filter((f) => f.cashEntryId === sur[0].id).reduce((s, f) => s + f.amountCents, 0), SURCHARGE_AMOUNT_CENTS, "recargo financiado");
    for (const p of await children(batchId)) assertEqual(fund.filter((f) => f.paymentId === p.id).reduce((s, f) => s + f.amountCents, 0), Math.round(p.amount * 100), `pago ${p.id} financiado`);
    assertEqual(fund.reduce((s, f) => s + f.amountCents, 0), total, "suma de la financiación = total");
    assertEqual(await balance(holder), 100, "saldo restante");
    assertEqual(await cajaTotal(), caja0, "Caja sin cambios al cobrar");
    const pending = await call("GET", "/remittances/pending");
    const pendingIds = (pending.body as any[]).filter((x) => x.source === "payment").map((x) => x.sourceId);
    for (const p of await children(batchId)) assertTrue(pendingIds.includes(p.id), `pago ${p.id} disponible para rendir`);
    l2 = { batchId, holder, insts: [i1, i2, i3], caja0 };
  });

  await check("L3. rendiciones parciales del lote: cada cuota se rinde una vez con el medio real entregado; Caja baja exactamente lo rendido; anular y volver a rendir sin duplicar", async () => {
    const { batchId, insts, caja0 } = l2!;
    const [i1, i2, i3] = insts as [number, number, number];
    const p1 = await childByInstallment(batchId, i1), p2 = await childByInstallment(batchId, i2), p3 = await childByInstallment(batchId, i3);
    const r1 = await render(p1.id, 5000000, "transferencia");
    assertEqual(r1.status, 200, `rendir cuota 1 (${JSON.stringify(r1.body)})`);
    assertEqual(caja0 - (await cajaTotal()), 5000000, "Caja baja solo la cuota 1");
    const dup = await render(p1.id, 5000000, "transferencia");
    assertTrue(dup.status === 409 || dup.status === 400, `cuota 1 no se rinde dos veces (status ${dup.status})`);
    const r2 = await renderProntoPago(p2.id, 3000000, "efectivo");
    assertEqual(r2.status, 200, `rendir cuota 2 con su recargo (${JSON.stringify(r2.body)})`);
    assertEqual(caja0 - (await cajaTotal()), 5000000 + 3000000 + SURCHARGE_AMOUNT_CENTS, "Caja baja cuota 2 + recargo");
    const del = await call("DELETE", `/remittances/${r2.body.id}`);
    assertEqual(del.status, 200, "anular rendición de la cuota 2");
    assertEqual(caja0 - (await cajaTotal()), 5000000, "Caja vuelve a contar la cuota 2 y su recargo");
    const r2b = await renderProntoPago(p2.id, 3000000, "efectivo");
    assertEqual(r2b.status, 200, "se vuelve a rendir la cuota 2");
    const r3 = await render(p3.id, 2000000, "efectivo");
    assertEqual(r3.status, 200, "rendir cuota 3");
    assertEqual(caja0 - (await cajaTotal()), 10000000 + SURCHARGE_AMOUNT_CENTS, "Caja baja exactamente el total entregado, una vez");
  });

  // ─── L4 / L5 ───────────────────────────────────────────────────────────────
  await check("L4. anular el lote antes de rendir: aplicación anulada, saldo restituido exacto, cuotas pendientes, Caja sin cambios", async () => {
    const holder = await mkInsured(), other = await mkInsured();
    const i1 = await mkInstallment(other, 40000), i2 = await mkInstallment(holder, 10000);
    await seedCredit(holder, 5000000);
    const caja0 = await cajaTotal();
    const r = await postLote(lote(holder, [i1, i2], { creditAppliedCents: 5000000 }));
    assertEqual(r.status, 201, `status (${JSON.stringify(r.body)})`);
    assertEqual(await balance(holder), 0, "saldo consumido");
    const c = await cancelBatch(r.body.id);
    assertEqual(c.status, 200, `anular (${JSON.stringify(c.body)})`);
    assertEqual((await movementsOfBatch(r.body.id)).map((m) => m.status), ["anulado"], "aplicación anulada");
    assertEqual(await balance(holder), 5000000, "saldo restituido");
    assertEqual([await installmentStatus(i1), await installmentStatus(i2)], ["pendiente", "pendiente"], "cuotas pendientes");
    assertEqual(await cajaTotal(), caja0, "Caja sin cambios");
  });

  await check("L5. anular un lote con cuotas rendidas: bloqueado, saldo y aplicación intactos", async () => {
    const holder = await mkInsured(), other = await mkInsured();
    const i1 = await mkInstallment(other, 40000);
    await seedCredit(holder, 4000000);
    const r = await postLote(lote(holder, [i1], { creditAppliedCents: 4000000 }));
    assertEqual(r.status, 201, "cobro");
    const p = await childByInstallment(r.body.id, i1);
    assertEqual((await render(p.id, 4000000)).status, 200, "rendido");
    const before = await snapshot();
    const c = await cancelBatch(r.body.id);
    assertTrue(c.status !== 200, `anulación bloqueada (status ${c.status})`);
    assertEqual(await snapshot(), before, "nada cambió");
    assertEqual((await movementsOfBatch(r.body.id)).map((m) => m.status), ["activo"], "aplicación activa");
    assertEqual(await balance(holder), 0, "saldo sin restituir");
  });

  // ─── L6 ────────────────────────────────────────────────────────────────────
  await check("L6. rechazos sin escribir: saldo insuficiente sin deuda, saldo mayor al total o al disponible, redondeo sin medios, sin saldo aplicado, legacy, medio en $0, POST /payments", async () => {
    const holder = await mkInsured(), other = await mkInsured();
    const inst = await mkInstallment(other, 100000);
    await seedCredit(holder, 6000000);
    const before = await snapshot();
    const cases: Array<[string, any, RegExp?]> = [
      ["saldo insuficiente sin deuda", lote(holder, [inst], { creditAppliedCents: 6000000 }), /deuda/i],
      ["saldo aplicado mayor al total", lote(holder, [inst], { creditAppliedCents: 10000001 })],
      ["saldo aplicado mayor al disponible", lote(holder, [inst], { creditAppliedCents: 10000000 }), /disponible/i],
      ["redondeo sin medios reales", lote(holder, [inst], { creditAppliedCents: 6000000, roundingCoverageCents: 100, debtAuthorized: true, debtReason: "x" }), /redondeo/i],
      ["sin saldo aplicado", lote(holder, [inst], { creditAppliedCents: 0, debtAuthorized: true, debtReason: "x" })],
      ["saldo sin agotar + deuda", lote(holder, [inst], { creditAppliedCents: 1000000, debtAuthorized: true, debtReason: "x" }), /saldo a favor disponible sin aplicar/i],
      ["deuda sin motivo", lote(holder, [inst], { creditAppliedCents: 6000000, debtAuthorized: true }), /debtReason/],
      ["medio real en $0", lote(holder, [inst], { creditAppliedCents: 6000000, splits: [{ method: "efectivo", amount: 0 }] })],
    ];
    for (const [label, body, re] of cases) {
      const r = await postLote(body);
      assertEqual(r.status, 400, `${label} (${JSON.stringify(r.body)})`);
      if (re) assertTrue(re.test(String(r.body.error)), `${label}: mensaje "${r.body.error}"`);
    }
    const legacy = await postLote({ paymentDate: PAYMENT_DATE, items: [{ source: "installment", installmentId: inst }], splits: [] });
    assertEqual(legacy.status, 400, "lote sin titular con cero medios");
    const pay = await call("POST", "/payments", { policyId: null, installmentId: inst, amount: 1000, paymentDate: PAYMENT_DATE, splits: [], paymentMethod: "" });
    assertEqual(pay.status, 400, "POST /payments con cero medios");
    await assertNoWrites(before, "rechazos");
    assertEqual(await installmentStatus(inst), "pendiente", "cuota sigue pendiente");
  });

  // ─── L7 / L8 / L9 ──────────────────────────────────────────────────────────
  await check("L7. doble clic: dos requests simultáneos con la misma clave → un solo lote y la misma respuesta", async () => {
    const holder = await mkInsured(), other = await mkInsured();
    const inst = await mkInstallment(other, 30000);
    await seedCredit(holder, 3000000);
    const body = lote(holder, [inst], { creditAppliedCents: 3000000 });
    const before = await snapshot();
    const [a, b] = await Promise.all([postLote(body), postLote(body)]);
    assertTrue([a.status, b.status].every((s) => s === 201 || s === 200), `ambos responden éxito (${a.status}/${b.status} ${JSON.stringify([a.body, b.body])})`);
    assertEqual(a.body.id, b.body.id, "mismo lote");
    assertEqual((await snapshot()).batches - before.batches, 1, "un solo lote");
    assertEqual(await balance(holder), 0, "saldo consumido una vez");
  });

  await check("L8. dos claves distintas consumen el mismo saldo al mismo tiempo: una pasa, la otra se rechaza; el saldo nunca queda negativo", async () => {
    const holder = await mkInsured(), o1 = await mkInsured(), o2 = await mkInsured();
    const i1 = await mkInstallment(o1, 30000), i2 = await mkInstallment(o2, 30000);
    await seedCredit(holder, 3000000);
    const before = await snapshot();
    const [a, b] = await Promise.all([postLote(lote(holder, [i1], { creditAppliedCents: 3000000 })), postLote(lote(holder, [i2], { creditAppliedCents: 3000000 }))]);
    const ok = [a, b].filter((r) => r.status === 201);
    assertEqual(ok.length, 1, `exactamente uno pasa (${a.status}/${b.status})`);
    assertTrue([a, b].some((r) => r.status >= 400 && r.status < 500), "el otro se rechaza");
    assertEqual((await snapshot()).batches - before.batches, 1, "un solo lote");
    assertEqual(await balance(holder), 0, "saldo 0, nunca negativo");
  });

  await check("L9. el saldo cambió entre la vista previa y la confirmación (otra operación lo consumió) → se rechaza sin escribir", async () => {
    const holder = await mkInsured(), o1 = await mkInsured(), o2 = await mkInsured();
    const i1 = await mkInstallment(o1, 20000), i2 = await mkInstallment(o2, 20000);
    await seedCredit(holder, 3000000);
    const stale = lote(holder, [i2], { creditAppliedCents: 2000000 });
    assertEqual((await postLote(lote(holder, [i1], { creditAppliedCents: 2000000 }))).status, 201, "otra operación consume el saldo");
    const before = await snapshot();
    const r = await postLote(stale);
    assertEqual(r.status, 400, `rechazado (${JSON.stringify(r.body)})`);
    await assertNoWrites(before, "saldo cambiado");
    assertEqual(await balance(holder), 1000000, "saldo intacto");
  });

  // ─── L10 ───────────────────────────────────────────────────────────────────
  await check("L10. huellas: solo cambian las tablas esperadas (sin medios, cheques, ajustes ni movimientos de otros asegurados)", async () => {
    const holder = await mkInsured(), other = await mkInsured();
    const inst = await mkInstallment(other, 25000, rivadaviaId);
    await seedCredit(holder, 2500000 + SURCHARGE_AMOUNT_CENTS);
    const otherMovs = JSON.stringify(await movementsOf(other));
    const before = await snapshot();
    const r = await postLote(lote(holder, [inst], { creditAppliedCents: 2500000 + SURCHARGE_AMOUNT_CENTS }));
    assertEqual(r.status, 201, `status (${JSON.stringify(r.body)})`);
    const after = await snapshot();
    assertEqual({
      batches: after.batches - before.batches, splits: after.splits - before.splits, checks: after.checks - before.checks, payments: after.payments - before.payments,
      movements: after.movements - before.movements, funding: after.funding - before.funding, adjustments: after.adjustments - before.adjustments,
      cashEntries: after.cashEntries - before.cashEntries, idem: after.idem - before.idem, remittances: after.remittances - before.remittances,
    }, { batches: 1, splits: 0, checks: 0, payments: 1, movements: 1, funding: 2, adjustments: 0, cashEntries: 1, idem: 1, remittances: 0 }, "filas nuevas por tabla");
    assertEqual(JSON.stringify(await movementsOf(other)), otherMovs, "asegurado de la póliza sin movimientos");
  });

  // ─── Deuda autorizada (cambio de definición) ───────────────────────────────
  let d1: { batchId: number; holder: number; insts: number[]; caja0: number; debt: number; credit: number } | null = null;
  await check("D1. saldo insuficiente + deuda autorizada del titular, sin medios reales: total = 0 + crédito + deuda; deuda en el titular aunque la póliza sea de otro; Caja sin cambios", async () => {
    const holder = await mkInsured(), a = await mkInsured(), bIns = await mkInsured();
    const i1 = await mkInstallment(a, 60000), i2 = await mkInstallment(bIns, 40000, rivadaviaId);
    const total = 10000000 + SURCHARGE_AMOUNT_CENTS;
    const credit = 3500000, debt = total - credit;
    await seedCredit(holder, credit);
    const caja0 = await cajaTotal();
    const r = await postLote(lote(holder, [i1, i2], { creditAppliedCents: credit, debtAuthorized: true, debtReason: "QA: el titular abona la diferencia el mes próximo" }));
    assertEqual(r.status, 201, `status (${JSON.stringify(r.body)})`);
    const batchId = r.body.id as number;
    const movs = (await movementsOfBatch(batchId)).map((m) => [m.insuredId, m.type, m.signedAmountCents, m.status]).sort();
    assertEqual(movs, [[holder, "aplicacion_saldo_favor", -credit, "activo"], [holder, "saldo_deudor", -debt, "activo"]].sort(), "aplicación + deuda, ambas del titular");
    assertEqual([(await movementsOf(a)).length, (await movementsOf(bIns)).length], [0, 0], "los asegurados de las pólizas no tienen movimientos");
    const deuda = (await movementsOfBatch(batchId)).find((m) => m.type === "saldo_deudor")!;
    assertEqual(deuda.reason, "QA: el titular abona la diferencia el mes próximo", "motivo de la deuda");
    const fund = await fundingOf(batchId);
    assertEqual(fund.reduce((s, f) => s + f.amountCents, 0), total, "financiación = total");
    assertEqual(fund.filter((f) => f.sourceAccountMovementId === deuda.id).reduce((s, f) => s + f.amountCents, 0), debt, "parte financiada con deuda");
    for (const p of await children(batchId)) assertEqual(fund.filter((f) => f.paymentId === p.id).reduce((s, f) => s + f.amountCents, 0), Math.round(p.amount * 100), `pago ${p.id} financiado`);
    const sur = await surchargesOf(batchId);
    assertEqual(fund.filter((f) => f.cashEntryId === sur[0].id).reduce((s, f) => s + f.amountCents, 0), SURCHARGE_AMOUNT_CENTS, "recargo financiado");
    assertEqual(await balance(holder), -debt, "saldo del titular = −deuda");
    assertEqual((await db.select().from(schema.paymentBatches).where(eq(schema.paymentBatches.id, batchId)).get() as any).receivedAmountCents, 0, "sin dinero real");
    assertEqual(await cajaTotal(), caja0, "Caja sin cambios al cobrar");
    d1 = { batchId, holder, insts: [i1, i2], caja0, debt, credit };
  });

  await check("D2. deuda: exige autorización expresa y motivo; sin autorización no se genera", async () => {
    const holder = await mkInsured(), other = await mkInsured();
    const inst = await mkInstallment(other, 50000);
    await seedCredit(holder, 1000000);
    const before = await snapshot();
    const noAuth = await postLote(lote(holder, [inst], { creditAppliedCents: 1000000 }));
    assertEqual(noAuth.status, 400, "sin autorización");
    const noReason = await postLote(lote(holder, [inst], { creditAppliedCents: 1000000, debtAuthorized: true, debtReason: "   " }));
    assertEqual(noReason.status, 400, "motivo vacío");
    const reasonWithoutAuth = await postLote(lote(holder, [inst], { creditAppliedCents: 1000000, debtAuthorized: false, debtReason: "x" }));
    assertEqual(reasonWithoutAuth.status, 400, "motivo sin autorización");
    await assertNoWrites(before, "deuda no autorizada");
  });

  await check("D3. rendición parcial de un lote con crédito + deuda: Caja baja exactamente lo entregado a la compañía, una vez por cuota", async () => {
    const { batchId, insts } = d1!;
    const p1 = await childByInstallment(batchId, insts[0]!), p2 = await childByInstallment(batchId, insts[1]!);
    // Caja se mide justo antes de rendir: entre D1 y D3 otras pruebas cargan saldos ficticios.
    const caja0 = await cajaTotal();
    assertEqual((await render(p1.id, 6000000, "transferencia")).status, 200, "rendir cuota 1");
    assertEqual(caja0 - (await cajaTotal()), 6000000, "Caja baja la cuota 1 (parte saldo + parte deuda)");
    assertTrue((await render(p1.id, 6000000)).status >= 400, "no se rinde dos veces");
    assertEqual((await renderProntoPago(p2.id, 4000000, "efectivo")).status, 200, "rendir cuota 2 con recargo");
    assertEqual(caja0 - (await cajaTotal()), 10000000 + SURCHARGE_AMOUNT_CENTS, "Caja baja el total entregado");
  });

  await check("D4. cobro posterior de la deuda: ingreso real registrado una vez, saldo del titular en 0, sin volver a cobrar las cuotas originales", async () => {
    const { holder, debt, insts, batchId } = d1!;
    const nextInst = await mkInstallment(holder, 10000);
    const caja0 = await cajaTotal();
    const realCents = 1000000 + debt;
    const r = await postLote({
      paymentDate: PAYMENT_DATE, accountHolderInsuredId: holder, idempotencyKey: newKey(),
      items: [{ source: "installment", installmentId: nextInst }], splits: [{ method: "efectivo", amount: realCents / 100 }],
    });
    assertEqual(r.status, 201, `cobro de la deuda (${JSON.stringify(r.body)})`);
    assertEqual(await balance(holder), 0, "saldo del titular en 0");
    assertEqual((await cajaTotal()) - caja0, realCents, "Caja recibe exactamente el dinero real");
    for (const i of insts) {
      const pays = await db.select().from(schema.payments).where(and(eq(schema.payments.installmentId, i), eq(schema.payments.status, "confirmado"))).all();
      assertEqual(pays.length, 1, `cuota ${i} con un solo pago`);
    }
    assertEqual((await children(batchId)).length, 2, "el lote original no cambió");
  });

  await check("D5. anular (antes de rendir) un lote con crédito + deuda: se anulan la aplicación y la deuda, el crédito se restituye exacto, Caja sin cambios", async () => {
    const holder = await mkInsured(), other = await mkInsured();
    const inst = await mkInstallment(other, 80000);
    await seedCredit(holder, 3000000);
    const caja0 = await cajaTotal();
    const r = await postLote(lote(holder, [inst], { creditAppliedCents: 3000000, debtAuthorized: true, debtReason: "QA deuda" }));
    assertEqual(r.status, 201, `cobro (${JSON.stringify(r.body)})`);
    assertEqual(await balance(holder), -5000000, "saldo −deuda");
    const c = await cancelBatch(r.body.id);
    assertEqual(c.status, 200, `anular (${JSON.stringify(c.body)})`);
    assertEqual((await movementsOfBatch(r.body.id)).map((m) => m.status).sort(), ["anulado", "anulado"], "aplicación y deuda anuladas");
    assertEqual(await balance(holder), 3000000, "crédito restituido exacto");
    assertEqual(await installmentStatus(inst), "pendiente", "cuota pendiente");
    assertEqual(await cajaTotal(), caja0, "Caja sin cambios");
  });

  await check("D6. concurrencia con deuda: dos lotes simultáneos del mismo titular con el mismo saldo → uno solo se registra", async () => {
    const holder = await mkInsured(), o1 = await mkInsured(), o2 = await mkInsured();
    const i1 = await mkInstallment(o1, 50000), i2 = await mkInstallment(o2, 50000);
    await seedCredit(holder, 2000000);
    const before = await snapshot();
    const body = (i: number) => lote(holder, [i], { creditAppliedCents: 2000000, debtAuthorized: true, debtReason: "QA" });
    const [a, b] = await Promise.all([postLote(body(i1)), postLote(body(i2))]);
    assertEqual([a, b].filter((r) => r.status === 201).length, 1, `uno solo pasa (${a.status}/${b.status})`);
    assertEqual((await snapshot()).batches - before.batches, 1, "un solo lote");
    assertEqual(await balance(holder), -3000000, "saldo = −deuda de un solo lote");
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

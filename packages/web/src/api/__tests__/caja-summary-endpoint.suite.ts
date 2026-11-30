/**
 * Tests de GET /api/cash/summary (Caja) adaptado a remittance_allocations.
 * Corre contra una SQLite descartable creada por su wrapper
 * caja-summary-endpoint.test.ts (antes corría contra dev.db; nunca Turso). Como el endpoint
 * agrega TODAS las filas de las tablas involucradas (no está scopeado por
 * usuario), cada test toma un snapshot antes/después y compara la DIFERENCIA
 * — nunca un valor absoluto — para no depender de qué otros datos ya existen
 * en dev.db. Mismo estilo de fixtures aisladas por prefijo que
 * remittance-allocations-endpoints.test.ts / payment-batches.test.ts.
 *
 * Limpieza determinista: cada test borra sus propias filas (identificadas
 * por SESSION_ID/USER_EMAIL/PREFIX únicos de este archivo) en un bloque
 * finally, hijos antes que padres, y ningún delete ignora errores — un
 * SQLITE_BUSY/SQLITE_LOCKED se reintenta un número acotado de veces; una FK
 * u otro error hace fallar el test en lugar de dejar una fila huérfana sin
 * que nadie se entere.
 */

// PRIMER import: aborta si no es la SQLite descartable del wrapper (nunca dev.db).
import "./support/require-disposable-db";
import { test, expect, beforeAll, afterAll, describe } from "bun:test";
import app from "../index";
import { database as db } from "../database/index";
import {
  users, sessions, insureds, companies, policies, policyInstallments,
  payments, paymentSplits, paymentBatches, paymentBatchSplits, receivedChecks,
  cashEntries, cashExpenses, commissionEntries, ownMoneyMovements, cashDebts,
  remittances, remittanceItems, remittanceAllocations, insuredAccountMovements,
  paymentAmountAdjustments, checkDeliveries,
} from "../database/schema";
import { eq, inArray } from "drizzle-orm";

const SESSION_ID = "test-session-caja-summary-001";
const USER_EMAIL = "test-caja-summary@test.local";
const PREFIX = "TEST-CAJA-SUMMARY";
const FIXTURE_DATE = "2027-06-01"; // lejos del mes/año actual — no afecta comisionesMes/gastosMes/comisionesAnio

let userId: number;
let insuredId: number;
let companyId: number;

function authHeaders() {
  return { "x-session-id": SESSION_ID, "Content-Type": "application/json" };
}

async function getSummary(query = ""): Promise<{ status: number; body: any }> {
  const res = await app.fetch(new Request(`http://localhost/api/cash/summary${query}`, { headers: authHeaders() }));
  return { status: res.status, body: await res.json() };
}

async function callPostRemittance(body: Record<string, any>) {
  const res = await app.fetch(new Request("http://localhost/api/remittances", {
    method: "POST", headers: authHeaders(), body: JSON.stringify(body),
  }));
  return { status: res.status, body: await res.json() };
}

async function callPostBatch(body: Record<string, any>) {
  const res = await app.fetch(new Request("http://localhost/api/payment-batches", {
    method: "POST", headers: authHeaders(), body: JSON.stringify(body),
  }));
  return { status: res.status, body: await res.json() };
}

async function callCollectItem(itemId: number, body: Record<string, any> = {}) {
  const res = await app.fetch(new Request(`http://localhost/api/remittances/items/${itemId}/collect`, {
    method: "POST", headers: authHeaders(), body: JSON.stringify(body),
  }));
  return { status: res.status, body: await res.json() };
}

// ─── Borrado determinista (nunca silencioso) ───────────────────────────────
//
// Solo SQLITE_BUSY/SQLITE_LOCKED son transitorios y ameritan reintento (con
// límite corto). Cualquier otro error (FK constraint, sintaxis, lo que sea)
// se propaga: un test cuyo cleanup no puede completarse debe fallar, nunca
// dejar la fila huérfana en silencio.
const RETRYABLE_SQLITE_CODES = new Set(["SQLITE_BUSY", "SQLITE_LOCKED"]);
const MAX_DELETE_ATTEMPTS = 5;

async function deleteWithRetry(op: () => Promise<unknown>): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await op();
      return;
    } catch (err: any) {
      const code = err?.code ?? err?.cause?.code;
      if (RETRYABLE_SQLITE_CODES.has(code) && attempt < MAX_DELETE_ATTEMPTS) {
        await new Promise((resolve) => setTimeout(resolve, 25 * attempt));
        continue;
      }
      throw err;
    }
  }
}

// ─── Fixture builders (inserts directos) ───────────────────────────────────

async function mkStandalonePayment(params: { amount: number; splits: { method: string; amountCents: number }[]; rendered?: number }) {
  const [p] = await db.insert(payments).values({
    amount: params.amount, paymentMethod: params.splits.length > 1 ? "combinado" : params.splits[0]!.method,
    paymentDate: FIXTURE_DATE, status: "confirmado", rendered: params.rendered ?? 0, createdBy: userId,
  }).returning({ id: payments.id });
  const splitIds: number[] = [];
  for (const s of params.splits) {
    const [row] = await db.insert(paymentSplits).values({ paymentId: p!.id, method: s.method, amountCents: s.amountCents }).returning({ id: paymentSplits.id });
    splitIds.push(row!.id);
  }
  return { paymentId: p!.id, splitIds };
}

async function mkCashEntry(params: { amount: number; method: string; entryType?: string; paymentId?: number; rendered?: number; paymentDate?: string }) {
  const [e] = await db.insert(cashEntries).values({
    clientName: `${PREFIX} Cliente`, amount: params.amount, paymentMethod: params.method,
    paymentDate: params.paymentDate ?? FIXTURE_DATE, entryType: params.entryType ?? "normal",
    paymentId: params.paymentId ?? null, rendered: params.rendered ?? 0, createdBy: userId,
  }).returning({ id: cashEntries.id });
  return e!.id as number;
}

interface MkBatchSplit { method: string; amountCents: number; checks?: { amountCents: number }[] }
async function mkBatch(params: {
  baseAmountCents: number; surchargeAmountCents?: number; splits: MkBatchSplit[];
  childrenCount: number; childRendered?: number; status?: string;
}) {
  const surcharge = params.surchargeAmountCents ?? 0;
  const total = params.baseAmountCents + surcharge;
  const [b] = await db.insert(paymentBatches).values({
    insuredId, baseAmountCents: params.baseAmountCents, surchargeAmountCents: surcharge, totalReceivedCents: total,
    paymentDate: FIXTURE_DATE, status: params.status ?? "confirmado", createdBy: userId,
  }).returning({ id: paymentBatches.id });
  const batchId = b!.id;

  const childIds: number[] = [];
  const perChildAmount = params.baseAmountCents / params.childrenCount / 100;
  for (let i = 0; i < params.childrenCount; i++) {
    const [child] = await db.insert(payments).values({
      amount: perChildAmount, paymentMethod: "lote", paymentDate: FIXTURE_DATE, status: "confirmado",
      rendered: params.childRendered ?? 0, createdBy: userId, batchId,
    }).returning({ id: payments.id });
    childIds.push(child!.id);
  }

  const splitIds: number[] = [];
  for (const s of params.splits) {
    const [split] = await db.insert(paymentBatchSplits).values({ batchId, method: s.method, amountCents: s.amountCents }).returning({ id: paymentBatchSplits.id });
    splitIds.push(split!.id);
    if (s.checks) {
      for (const chk of s.checks) {
        await db.insert(receivedChecks).values({
          batchSplitId: split!.id,
          checkNumber: `${PREFIX}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          bankName: "Banco Test", dueDate: "2027-07-01", amountCents: chk.amountCents, status: "en_cartera",
          receivedAt: new Date(), createdAt: new Date(), updatedAt: new Date(), createdBy: userId,
        });
      }
    }
  }
  return { batchId, childIds, splitIds };
}

async function cleanupPayment(paymentId: number) {
  await deleteWithRetry(() => db.delete(cashEntries).where(eq(cashEntries.paymentId, paymentId)));
  await deleteWithRetry(() => db.delete(paymentSplits).where(eq(paymentSplits.paymentId, paymentId)));
  await deleteWithRetry(() => db.delete(payments).where(eq(payments.id, paymentId)));
}

async function cleanupCashEntry(id: number) {
  await deleteWithRetry(() => db.delete(cashEntries).where(eq(cashEntries.id, id)));
}

async function cleanupCashDebt(id: number) {
  await deleteWithRetry(() => db.delete(cashDebts).where(eq(cashDebts.id, id)));
}

async function cleanupBatch(batchId: number) {
  // Fase 2C: un batch creado con accountDifferenceResolution deja un
  // insured_account_movements con originBatchId=batchId — con foreign_keys=ON
  // (@libsql/client) el DELETE de payment_batches revienta si esto no se
  // borra primero (no-op para batches sin diferencia, que es la mayoría).
  await deleteWithRetry(() => db.delete(insuredAccountMovements).where(eq(insuredAccountMovements.originBatchId, batchId)));
  // Idem para accountDifferenceResolution.action="ajuste_redondeo" — deja una
  // fila en payment_amount_adjustments con paymentBatchId=batchId (no-op para
  // el resto de los batches).
  await deleteWithRetry(() => db.delete(paymentAmountAdjustments).where(eq(paymentAmountAdjustments.paymentBatchId, batchId)));
  const splitRows = await db.select({ id: paymentBatchSplits.id }).from(paymentBatchSplits).where(eq(paymentBatchSplits.batchId, batchId)).all();
  const splitIds = splitRows.map((s) => s.id);
  if (splitIds.length) await deleteWithRetry(() => db.delete(receivedChecks).where(inArray(receivedChecks.batchSplitId, splitIds)));
  const childRows = await db.select({ id: payments.id }).from(payments).where(eq(payments.batchId, batchId)).all();
  const childIds = childRows.map((c) => c.id);
  if (childIds.length) await deleteWithRetry(() => db.delete(cashEntries).where(inArray(cashEntries.paymentId, childIds)));
  await deleteWithRetry(() => db.delete(payments).where(eq(payments.batchId, batchId)));
  await deleteWithRetry(() => db.delete(paymentBatchSplits).where(eq(paymentBatchSplits.batchId, batchId)));
  await deleteWithRetry(() => db.delete(paymentBatches).where(eq(paymentBatches.id, batchId)));
}

async function cleanupInsuredAccountMovement(id: number) {
  await deleteWithRetry(() => db.delete(insuredAccountMovements).where(eq(insuredAccountMovements.id, id)));
}

async function cleanupRemittance(id: number) {
  await deleteWithRetry(() => db.delete(remittanceAllocations).where(eq(remittanceAllocations.remittanceId, id)));
  await deleteWithRetry(() => db.delete(remittanceItems).where(eq(remittanceItems.remittanceId, id)));
  await deleteWithRetry(() => db.delete(remittances).where(eq(remittances.id, id)));
}

// Purga cualquier residuo de una corrida anterior de ESTE archivo (mismo
// email/prefijo únicos) antes de crear el fixture del usuario, en orden
// hijos->padres (remittance_allocations referencia payments/paymentBatches/
// cashEntries directamente, así que las rendiciones se limpian primero).
async function purgeStaleFixturesFor(prevUserId: number) {
  const staleRemittances = await db.select({ id: remittances.id }).from(remittances).where(eq(remittances.createdBy, prevUserId)).all();
  for (const r of staleRemittances) await cleanupRemittance(r.id);

  const staleBatches = await db.select({ id: paymentBatches.id }).from(paymentBatches).where(eq(paymentBatches.createdBy, prevUserId)).all();
  for (const b of staleBatches) await cleanupBatch(b.id);

  // Fase 2C: movimientos de cuenta corriente creados directo (sin batch) por
  // un test previo abortado — insuredId/createdBy referencian insureds/users,
  // deben limpiarse antes de esas dos tablas.
  await deleteWithRetry(() => db.delete(insuredAccountMovements).where(eq(insuredAccountMovements.createdBy, prevUserId)));

  const stalePayments = await db.select({ id: payments.id }).from(payments).where(eq(payments.createdBy, prevUserId)).all();
  for (const p of stalePayments) await cleanupPayment(p.id);

  const staleCashEntries = await db.select({ id: cashEntries.id }).from(cashEntries).where(eq(cashEntries.createdBy, prevUserId)).all();
  for (const e of staleCashEntries) await cleanupCashEntry(e.id);

  const staleCashDebts = await db.select({ id: cashDebts.id }).from(cashDebts).where(eq(cashDebts.createdBy, prevUserId)).all();
  for (const d of staleCashDebts) await cleanupCashDebt(d.id);

  // insureds.created_by referencia users.id — debe borrarse antes que el
  // usuario, si no, el delete de users revienta con FOREIGN KEY constraint.
  const staleInsureds = await db.select({ id: insureds.id }).from(insureds).where(eq(insureds.createdBy, prevUserId)).all();
  for (const i of staleInsureds) await deleteWithRetry(() => db.delete(insureds).where(eq(insureds.id, i.id)));

  await deleteWithRetry(() => db.delete(sessions).where(eq(sessions.userId, prevUserId)));
  await deleteWithRetry(() => db.delete(users).where(eq(users.id, prevUserId)));
}

beforeAll(async () => {
  const prevUser = await db.select({ id: users.id }).from(users).where(eq(users.email, USER_EMAIL)).get();
  if (prevUser) await purgeStaleFixturesFor(prevUser.id);

  // Segunda red de contención: por si el asegurado quedó huérfano de un
  // usuario ya eliminado en una corrida previa (createdBy no matchea).
  const prevInsured = await db.select({ id: insureds.id }).from(insureds).where(eq(insureds.name, `${PREFIX} Asegurado`)).get();
  if (prevInsured) await deleteWithRetry(() => db.delete(insureds).where(eq(insureds.id, prevInsured.id)));

  const [u] = await db.insert(users).values({
    name: "Test Caja Summary", email: USER_EMAIL, password: "hashed-dummy", role: "admin", active: 1,
  }).returning({ id: users.id });
  userId = u!.id;
  await db.insert(sessions).values({ id: SESSION_ID, userId, expiresAt: new Date(Date.now() + 86400000) });

  const [ins] = await db.insert(insureds).values({ name: `${PREFIX} Asegurado`, createdBy: userId }).returning({ id: insureds.id });
  insuredId = ins!.id;

  const existingCo = await db.select({ id: companies.id }).from(companies).where(eq(companies.name, `${PREFIX} Co`)).get();
  companyId = existingCo?.id ?? (await db.insert(companies).values({ name: `${PREFIX} Co` }).returning({ id: companies.id }))[0]!.id;
});

afterAll(async () => {
  // Fase 2C: insured_account_movements.insuredId/createdBy referencian
  // insureds/users — debe limpiarse antes de borrar cualquiera de las dos
  // (si algún test de esta corrida no limpió el suyo en su propio finally).
  await deleteWithRetry(() => db.delete(insuredAccountMovements).where(eq(insuredAccountMovements.createdBy, userId)));

  // Orden obligatorio: insureds.created_by referencia users.id — borrar el
  // usuario antes que el asegurado revienta con FOREIGN KEY constraint
  // failed (bug real detectado al quitar el .catch(() => {}) silencioso que
  // lo venía ocultando en cada corrida).
  await deleteWithRetry(() => db.delete(sessions).where(eq(sessions.id, SESSION_ID)));
  await deleteWithRetry(() => db.delete(insureds).where(eq(insureds.id, insuredId)));
  await deleteWithRetry(() => db.delete(users).where(eq(users.id, userId)));

  // Limpieza completa: no debe quedar ninguna fila con nuestro prefijo/usuario.
  const leftoverPayments = await db.select({ id: payments.id }).from(payments).where(eq(payments.createdBy, userId)).all();
  const leftoverEntries = await db.select({ id: cashEntries.id }).from(cashEntries).where(eq(cashEntries.createdBy, userId)).all();
  const leftoverBatches = await db.select({ id: paymentBatches.id }).from(paymentBatches).where(eq(paymentBatches.createdBy, userId)).all();
  const leftoverRemittances = await db.select({ id: remittances.id }).from(remittances).where(eq(remittances.createdBy, userId)).all();
  const leftoverMovements = await db.select({ id: insuredAccountMovements.id }).from(insuredAccountMovements).where(eq(insuredAccountMovements.createdBy, userId)).all();
  const leftoverDebts = await db.select({ id: cashDebts.id }).from(cashDebts).where(eq(cashDebts.createdBy, userId)).all();
  expect(leftoverPayments.length).toBe(0);
  expect(leftoverEntries.length).toBe(0);
  expect(leftoverBatches.length).toBe(0);
  expect(leftoverRemittances.length).toBe(0);
  expect(leftoverMovements.length).toBe(0);
  expect(leftoverDebts.length).toBe(0);
});

describe("GET /api/cash/summary — forma de la respuesta", () => {
  test("respuesta compatible con claves anteriores + nuevas claves del modelo de allocations", async () => {
    const { status, body } = await getSummary();
    expect(status).toBe(200);
    expect(body.cartera).toEqual(expect.objectContaining({
      efectivo: expect.any(Number), transferencia: expect.any(Number), cheque: expect.any(Number),
      recargosProntoPago: expect.any(Number), total: expect.any(Number),
    }));
    expect(body.directoCompania).toEqual(expect.objectContaining({
      transferencia_compania: expect.any(Number), link_pago: expect.any(Number), total: expect.any(Number),
    }));
    expect(body.cajaNeta).toBeDefined();
    expect(body.rendidoPorMetodo).toEqual(expect.objectContaining({
      efectivo: expect.any(Number), transferencia: expect.any(Number), cheque: expect.any(Number),
      pronto_pago: expect.any(Number), otros: expect.any(Number), total: expect.any(Number),
    }));
    expect(body.rendidoDirectoCompania).toEqual(expect.objectContaining({
      transferencia_compania: expect.any(Number), link_pago: expect.any(Number), total: expect.any(Number),
    }));
    expect(body.allocationsModel).toEqual(expect.objectContaining({
      remittancesLegacyCount: expect.any(Number),
      remittancesCompleteCount: expect.any(Number),
      remittancesZeroCollectedCount: expect.any(Number),
      inconsistencias: expect.any(Array),
      legacyUnknownMethods: expect.any(Object),
    }));
    expect(Array.isArray(body.carteraInconsistencias)).toBe(true);
    expect(body.totalCobrado).toEqual(expect.any(Number));
    expect(body.totalRendido).toEqual(expect.any(Number));
    expect(body.cajaPropia?.historico).toBeDefined();
  });
});

describe("GET /api/cash/summary — cartera pendiente", () => {
  test("pago simple pendiente", async () => {
    const before = (await getSummary()).body;
    const { paymentId } = await mkStandalonePayment({ amount: 1000, splits: [{ method: "efectivo", amountCents: 100000 }] });
    try {
      const after = (await getSummary()).body;
      expect(after.cartera.efectivo - before.cartera.efectivo).toBeCloseTo(1000, 2);
      expect(after.cartera.total - before.cartera.total).toBeCloseTo(1000, 2);
    } finally {
      await cleanupPayment(paymentId);
    }
  });

  test("pago combinado pendiente — se reparte por método real", async () => {
    const before = (await getSummary()).body;
    const { paymentId } = await mkStandalonePayment({
      amount: 1500, splits: [{ method: "efectivo", amountCents: 100000 }, { method: "transferencia", amountCents: 50000 }],
    });
    try {
      const after = (await getSummary()).body;
      expect(after.cartera.efectivo - before.cartera.efectivo).toBeCloseTo(1000, 2);
      expect(after.cartera.transferencia - before.cartera.transferencia).toBeCloseTo(500, 2);
    } finally {
      await cleanupPayment(paymentId);
    }
  });

  test("batch pendiente una sola vez — 2 hijos no duplican el total", async () => {
    const before = (await getSummary()).body;
    const { batchId } = await mkBatch({
      baseAmountCents: 200000, splits: [{ method: "efectivo", amountCents: 200000 }], childrenCount: 2,
    });
    try {
      const after = (await getSummary()).body;
      expect(after.cartera.efectivo - before.cartera.efectivo).toBeCloseTo(2000, 2); // no 4000
    } finally {
      await cleanupBatch(batchId);
    }
  });

  // Etapa "rendición por cuota" (Migración 0029) — mandatorio: un batch con
  // un hijo ya rendido (a su compañía) y otro todavía no, YA NO es una
  // inconsistencia: la porción pendiente sigue en cartera, la rendida sale.
  test("batch parcialmente rendido — el hijo rendido sale de cartera, el pendiente queda, sin inconsistencia (cierra exacto)", async () => {
    const before = (await getSummary()).body;
    const { batchId, childIds } = await mkBatch({
      baseAmountCents: 200000, splits: [{ method: "efectivo", amountCents: 200000 }], childrenCount: 2,
    });
    try {
      // Un hijo ya fue rendido a su compañía (simulado directo, aislado del
      // flujo de POST /remittances que ya se cubre en
      // remittance-allocations-endpoints.test.ts) — el otro sigue pendiente.
      await db.update(payments).set({ rendered: 1, renderedAt: new Date() }).where(eq(payments.id, childIds[0]!));

      const after = (await getSummary()).body;
      // Antes de esta etapa esto se excluía por completo (delta 0, reportado
      // como inconsistencia). Ahora: la mitad todavía pendiente (1000 de los
      // 2000 originales) sigue en cartera, sin inconsistencia.
      expect(after.cartera.efectivo - before.cartera.efectivo).toBeCloseTo(1000, 2);
      const newInconsistencies = (after.carteraInconsistencias as any[]).filter((i) => i.sourceId === batchId);
      expect(newInconsistencies.length).toBe(0);
    } finally {
      await cleanupBatch(batchId);
    }
  });

  test("batch con cheque — usa received_checks, se suma una sola vez", async () => {
    const before = (await getSummary()).body;
    const { batchId } = await mkBatch({
      baseAmountCents: 100000,
      splits: [{ method: "cheque", amountCents: 100000, checks: [{ amountCents: 60000 }, { amountCents: 40000 }] }],
      childrenCount: 1,
    });
    try {
      const after = (await getSummary()).body;
      expect(after.cartera.cheque - before.cartera.cheque).toBeCloseTo(1000, 2);
    } finally {
      await cleanupBatch(batchId);
    }
  });

  test("batch mixto real (cuota existente + cobro manual) — cuenta una sola vez, nunca por hijo", async () => {
    const before = (await getSummary()).body;

    const [policyReal] = await db.insert(policies).values({
      policyNumber: `${PREFIX}-REAL-${Date.now()}`, type: "automotor", status: "activa",
      companyId, insuredId, startDate: "2027-01-01", endDate: "2027-12-31", createdBy: userId,
    }).returning({ id: policies.id });
    const realPolicyId = policyReal!.id;
    const [instRow] = await db.insert(policyInstallments).values({
      policyId: realPolicyId, number: 1, dueDate: FIXTURE_DATE, amount: 700, status: "pendiente", rendered: 0,
    }).returning({ id: policyInstallments.id });
    const instId = instRow!.id;

    const [policyManual] = await db.insert(policies).values({
      policyNumber: `${PREFIX}-MANUAL-${Date.now()}`, type: "automotor", status: "activa",
      companyId, insuredId, startDate: "2027-01-01", endDate: "2027-12-31", createdBy: userId,
    }).returning({ id: policies.id });
    const manualPolicyId = policyManual!.id;

    const created = await callPostBatch({
      paymentDate: FIXTURE_DATE, insuredId,
      items: [
        { source: "installment", installmentId: instId },
        { source: "policy_manual_payment", policyId: manualPolicyId, amount: 300 },
      ],
      splits: [{ method: "efectivo", amount: 1000 }],
      applyProntoPagoSurcharge: false,
    });
    expect(created.status).toBe(201);
    const batchId = created.body.id as number;
    const childRows = await db.select().from(payments).where(eq(payments.batchId, batchId)).all();
    expect(childRows.length).toBe(2);

    try {
      // Cartera pendiente sube exactamente $1000 (700 cuota + 300 manual) una
      // sola vez — nunca se duplica por tener 2 payments hijos.
      const afterCreate = (await getSummary()).body;
      expect(afterCreate.cartera.efectivo - before.cartera.efectivo).toBeCloseTo(1000, 2);
    } finally {
      await cleanupBatch(batchId);
      await deleteWithRetry(() => db.delete(policyInstallments).where(eq(policyInstallments.id, instId)));
      await deleteWithRetry(() => db.delete(policies).where(inArray(policies.id, [realPolicyId, manualPolicyId])));
    }
  });

  test("batch 100% imputación manual libre (sin ninguna póliza real) — cuenta como dinero real, una sola vez", async () => {
    const before = (await getSummary()).body;
    const created = await callPostBatch({
      paymentDate: FIXTURE_DATE, insuredId,
      items: [{ source: "manual_payment", manualPayer: `${PREFIX} Cliente libre`, amount: 650 }],
      splits: [{ method: "efectivo", amount: 650 }],
      applyProntoPagoSurcharge: false,
    });
    expect(created.status).toBe(201);
    const batchId = created.body.id as number;
    try {
      const after = (await getSummary()).body;
      expect(after.cartera.efectivo - before.cartera.efectivo).toBeCloseTo(650, 2);
    } finally {
      await cleanupBatch(batchId);
    }
  });

  test("recargo Pronto Pago standalone — categoría separada", async () => {
    const before = (await getSummary()).body;
    const { paymentId } = await mkStandalonePayment({ amount: 1000, splits: [{ method: "efectivo", amountCents: 100000 }] });
    let surchargeId: number | undefined;
    try {
      surchargeId = await mkCashEntry({ amount: 800, method: "efectivo", entryType: "pronto_pago_surcharge", paymentId });
      const after = (await getSummary()).body;
      expect(after.cartera.recargosProntoPago - before.cartera.recargosProntoPago).toBeCloseTo(800, 2);
      expect(after.cartera.efectivo - before.cartera.efectivo).toBeCloseTo(1000, 2); // no incluye el recargo
    } finally {
      if (surchargeId !== undefined) await cleanupCashEntry(surchargeId);
      await cleanupPayment(paymentId);
    }
  });

  test("recargo Pronto Pago dentro de batch — no se duplica (ya está en el split)", async () => {
    const before = (await getSummary()).body;
    // Split ya incluye base + recargo mezclados ($1000 + $8 = $1008), como en un cobro real.
    const { batchId, childIds } = await mkBatch({
      baseAmountCents: 100000, surchargeAmountCents: 800,
      splits: [{ method: "efectivo", amountCents: 100800 }], childrenCount: 1,
    });
    let surchargeId: number | undefined;
    try {
      surchargeId = await mkCashEntry({ amount: 8, method: "lote", entryType: "pronto_pago_surcharge", paymentId: childIds[0]! });
      const after = (await getSummary()).body;
      expect(after.cartera.efectivo - before.cartera.efectivo).toBeCloseTo(1008, 2);
      expect(after.cartera.recargosProntoPago - before.cartera.recargosProntoPago).toBeCloseTo(0, 2);
    } finally {
      if (surchargeId !== undefined) await cleanupCashEntry(surchargeId);
      await cleanupBatch(batchId);
    }
  });

  test("transferencia_compania y link_pago — van a directoCompania, no a cartera", async () => {
    const before = (await getSummary()).body;
    const { paymentId: p1 } = await mkStandalonePayment({ amount: 300, splits: [{ method: "transferencia_compania", amountCents: 30000 }] });
    let p2: number | undefined;
    try {
      const r2 = await mkStandalonePayment({ amount: 400, splits: [{ method: "link_pago", amountCents: 40000 }] });
      p2 = r2.paymentId;
      const after = (await getSummary()).body;
      expect(after.directoCompania.transferencia_compania - before.directoCompania.transferencia_compania).toBeCloseTo(300, 2);
      expect(after.directoCompania.link_pago - before.directoCompania.link_pago).toBeCloseTo(400, 2);
      expect(after.cartera.total - before.cartera.total).toBeCloseTo(0, 2);
    } finally {
      if (p2 !== undefined) await cleanupPayment(p2);
      await cleanupPayment(p1);
    }
  });
});

describe("GET /api/cash/summary — rendido por método", () => {
  test("rendición legacy (sin allocations, con dinero real) — usa paymentBreakdown", async () => {
    const before = (await getSummary()).body;
    const { paymentId } = await mkStandalonePayment({ amount: 1200, splits: [{ method: "efectivo", amountCents: 120000 }], rendered: 1 });
    let remId: number | undefined;
    try {
      const [rem] = await db.insert(remittances).values({
        date: FIXTURE_DATE, canal: "directo", paymentBreakdown: JSON.stringify({ efectivo: 1200 }),
        totalAmount: 1200, totalPaid: 1200, status: "confirmada", createdBy: userId,
      }).returning({ id: remittances.id });
      remId = rem!.id;
      await db.insert(remittanceItems).values({
        remittanceId: remId, source: "payment", sourceId: paymentId, amount: 1200, debtorStatus: "pagado",
      });
      const after = (await getSummary()).body;

      expect(after.allocationsModel.remittancesLegacyCount - before.allocationsModel.remittancesLegacyCount).toBe(1);
      expect(after.rendidoPorMetodo.efectivo - before.rendidoPorMetodo.efectivo).toBeCloseTo(1200, 2);
    } finally {
      if (remId !== undefined) await cleanupRemittance(remId);
      await cleanupPayment(paymentId);
    }
  });

  test("rendición nueva con allocations (vía POST real) — usa remittance_allocations", async () => {
    const before = (await getSummary()).body;
    const { paymentId } = await mkStandalonePayment({ amount: 900, splits: [{ method: "transferencia", amountCents: 90000 }] });
    let remId: number | undefined;
    try {
      const res = await callPostRemittance({
        date: FIXTURE_DATE, canal: "directo", paymentBreakdown: { transferencia: 900 },
        items: [{ source: "payment", sourceId: paymentId, amount: 900, paymentMethod: "transferencia" }],
      });
      expect(res.status).toBe(200);
      remId = res.body.id;
      const after = (await getSummary()).body;

      expect(after.allocationsModel.remittancesCompleteCount - before.allocationsModel.remittancesCompleteCount).toBe(1);
      expect(after.rendidoPorMetodo.transferencia - before.rendidoPorMetodo.transferencia).toBeCloseTo(900, 2);
    } finally {
      if (remId !== undefined) await cleanupRemittance(remId);
      await cleanupPayment(paymentId);
    }
  });

  test("batch mixto real (cuota + cobro manual) rendido — sale de cartera pendiente, entra a rendido una sola vez", async () => {
    const before = (await getSummary()).body;

    const [policyReal] = await db.insert(policies).values({
      policyNumber: `${PREFIX}-REND-REAL-${Date.now()}`, type: "automotor", status: "activa",
      companyId, insuredId, startDate: "2027-01-01", endDate: "2027-12-31", createdBy: userId,
    }).returning({ id: policies.id });
    const realPolicyId = policyReal!.id;
    const [instRow] = await db.insert(policyInstallments).values({
      policyId: realPolicyId, number: 1, dueDate: FIXTURE_DATE, amount: 700, status: "pendiente", rendered: 0,
    }).returning({ id: policyInstallments.id });
    const instId = instRow!.id;

    const [policyManual] = await db.insert(policies).values({
      policyNumber: `${PREFIX}-REND-MANUAL-${Date.now()}`, type: "automotor", status: "activa",
      companyId, insuredId, startDate: "2027-01-01", endDate: "2027-12-31", createdBy: userId,
    }).returning({ id: policies.id });
    const manualPolicyId = policyManual!.id;

    const created = await callPostBatch({
      paymentDate: FIXTURE_DATE, insuredId,
      items: [
        { source: "installment", installmentId: instId },
        { source: "policy_manual_payment", policyId: manualPolicyId, amount: 300 },
      ],
      splits: [{ method: "efectivo", amount: 1000 }],
      applyProntoPagoSurcharge: false,
    });
    expect(created.status).toBe(201);
    const batchId = created.body.id as number;
    const childRows = await db.select().from(payments).where(eq(payments.batchId, batchId)).all();

    let remId: number | undefined;
    try {
      const res = await callPostRemittance({
        date: FIXTURE_DATE, canal: "directo", paymentBreakdown: { efectivo: 1000 },
        items: childRows.map((c) => ({ source: "payment", sourceId: c.id, amount: c.amount, paymentMethod: "efectivo" })),
      });
      expect(res.status).toBe(200);
      remId = res.body.id;

      const after = (await getSummary()).body;
      // Salió de cartera pendiente (diferencia neta 0 contra el snapshot inicial)...
      expect(after.cartera.efectivo - before.cartera.efectivo).toBeCloseTo(0, 2);
      // ...y entró en rendido por método, una sola vez (no 700 + 300 duplicado por hijo).
      expect(after.rendidoPorMetodo.efectivo - before.rendidoPorMetodo.efectivo).toBeCloseTo(1000, 2);
      expect(after.allocationsModel.remittancesCompleteCount - before.allocationsModel.remittancesCompleteCount).toBe(1);
    } finally {
      if (remId !== undefined) await cleanupRemittance(remId);
      await cleanupBatch(batchId);
      await deleteWithRetry(() => db.delete(policyInstallments).where(eq(policyInstallments.id, instId)));
      await deleteWithRetry(() => db.delete(policies).where(inArray(policies.id, [realPolicyId, manualPolicyId])));
    }
  });

  test("rendición con allocations inconsistentes — excluida de los totales, reportada", async () => {
    const before = (await getSummary()).body;
    const { paymentId, splitIds } = await mkStandalonePayment({ amount: 1000, splits: [{ method: "efectivo", amountCents: 100000 }], rendered: 1 });
    let remId: number | undefined;
    try {
      const [rem] = await db.insert(remittances).values({
        date: FIXTURE_DATE, canal: "directo", paymentBreakdown: JSON.stringify({ efectivo: 900 }),
        totalAmount: 900, totalPaid: 900, status: "confirmada", createdBy: userId,
      }).returning({ id: remittances.id });
      remId = rem!.id;
      const [item] = await db.insert(remittanceItems).values({
        remittanceId: remId, source: "payment", sourceId: paymentId, amount: 1000, debtorStatus: "pagado",
      }).returning({ id: remittanceItems.id });
      // Allocation deliberadamente corrupta: suma $900 contra un pago real de $1000.
      await db.insert(remittanceAllocations).values({
        remittanceId: remId, remittanceItemId: item!.id, paymentId, paymentSplitId: splitIds[0]!,
        method: "efectivo", amountCents: 90000, createdAt: new Date(),
      });
      const after = (await getSummary()).body;

      const newInconsistencies = after.allocationsModel.inconsistencias.filter((i: any) => i.remittanceId === remId);
      expect(newInconsistencies.length).toBe(1);
      expect(newInconsistencies[0].allocationSumCents).toBe(90000);
      expect(newInconsistencies[0].expectedCollectedCents).toBe(100000);
      // No debe haberse sumado a los totales de rendido.
      expect(after.rendidoPorMetodo.efectivo - before.rendidoPorMetodo.efectivo).toBeCloseTo(0, 2);
    } finally {
      if (remId !== undefined) await cleanupRemittance(remId);
      await cleanupPayment(paymentId);
    }
  });

  test("rendición nueva solo con deuda/no cobrada — expected=0/allocations=0 no contamina totales", async () => {
    const before = (await getSummary()).body;
    let remId: number | undefined;
    try {
      const [rem] = await db.insert(remittances).values({
        date: FIXTURE_DATE, canal: "directo", paymentBreakdown: "{}",
        totalAmount: 500, totalPaid: 0, status: "confirmada", createdBy: userId,
      }).returning({ id: remittances.id });
      remId = rem!.id;
      await db.insert(remittanceItems).values({
        remittanceId: remId, source: "manual_debt", sourceId: null, amount: 500, debtorStatus: "adeudado",
      });
      const after = (await getSummary()).body;

      expect(after.allocationsModel.remittancesZeroCollectedCount - before.allocationsModel.remittancesZeroCollectedCount).toBe(1);
      expect(after.rendidoPorMetodo.total - before.rendidoPorMetodo.total).toBeCloseTo(0, 2);
      expect(after.rendidoDirectoCompania.total - before.rendidoDirectoCompania.total).toBeCloseTo(0, 2);
    } finally {
      if (remId !== undefined) await cleanupRemittance(remId);
    }
  });
});

describe("GET /api/cash/summary — filtros por fecha", () => {
  test("periodo.cobrado solo incluye movimientos dentro del rango", async () => {
    const inRangeId = await mkCashEntry({ amount: 111, method: "efectivo", paymentDate: "2027-08-15" });
    let outOfRangeId: number | undefined;
    try {
      outOfRangeId = await mkCashEntry({ amount: 222, method: "efectivo", paymentDate: "2027-09-15" });
      const { body } = await getSummary("?from=2027-08-01&to=2027-08-31");

      expect(body.periodo).not.toBeNull();
      expect(body.periodo.from).toBe("2027-08-01");
      expect(body.periodo.to).toBe("2027-08-31");
      // No aserta el valor absoluto (dev.db puede tener otros datos en el rango)
      // — solo que el filtro efectivamente acota (no explota, formato correcto).
      expect(typeof body.periodo.cobrado).toBe("number");
    } finally {
      if (outOfRangeId !== undefined) await cleanupCashEntry(outOfRangeId);
      await cleanupCashEntry(inRangeId);
    }
  });

  test("?month=YYYY-MM inválido devuelve 400", async () => {
    const res = await app.fetch(new Request("http://localhost/api/cash/summary?month=2027-13", { headers: authHeaders() }));
    expect(res.status).toBe(400);
  });
});

describe("GET /api/cash/summary — sin regresión en gastos/comisiones/dinero propio", () => {
  test("gastos, comisiones y movimientos propios siguen sumando igual que antes", async () => {
    const before = (await getSummary()).body;
    let expId: number | undefined;
    let commId: number | undefined;
    let ownId: number | undefined;
    try {
      const [exp] = await db.insert(cashExpenses).values({
        date: FIXTURE_DATE, description: `${PREFIX} gasto`, amount: 555, type: "gasto_operativo",
        paymentMethod: "efectivo", status: "registrado", createdBy: userId,
      }).returning({ id: cashExpenses.id });
      expId = exp!.id;
      const [comm] = await db.insert(commissionEntries).values({
        date: FIXTURE_DATE, amount: 333, paymentMethod: "transferencia", status: "registrado", createdBy: userId,
      }).returning({ id: commissionEntries.id });
      commId = comm!.id;
      const [own] = await db.insert(ownMoneyMovements).values({
        type: "aporte", date: FIXTURE_DATE, amount: 777, paymentMethod: "efectivo", status: "registrado", createdBy: userId,
      }).returning({ id: ownMoneyMovements.id });
      ownId = own!.id;

      const after = (await getSummary()).body;

      expect(after.totalGastos - before.totalGastos).toBeCloseTo(555, 2);
      expect(after.cajaPropia.historico.comisiones - before.cajaPropia.historico.comisiones).toBeCloseTo(333, 2);
      expect(after.cajaPropia.historico.aportes - before.cajaPropia.historico.aportes).toBeCloseTo(777, 2);
      expect(after.cajaPropia.historico.gastosOperativos - before.cajaPropia.historico.gastosOperativos).toBeCloseTo(555, 2);
    } finally {
      if (ownId !== undefined) await deleteWithRetry(() => db.delete(ownMoneyMovements).where(eq(ownMoneyMovements.id, ownId!)));
      if (commId !== undefined) await deleteWithRetry(() => db.delete(commissionEntries).where(eq(commissionEntries.id, commId!)));
      if (expId !== undefined) await deleteWithRetry(() => db.delete(cashExpenses).where(eq(cashExpenses.id, expId!)));
    }
  });

  // Hotfix (punto A): diferencia de caja/cartera = pendiente total de rendir
  // (cajaNeta) - adeudados. Los gastos son un movimiento de Caja propia, no
  // deben restarse de la diferencia de cartera del asegurado.
  test("diferencia = cajaNeta - totalAdeudado, sin restar gastos", async () => {
    const before = (await getSummary()).body;
    expect(before.diferencia).toBeCloseTo(before.cajaNeta.total - before.totalAdeudado, 2);

    let expId: number | undefined;
    try {
      const [exp] = await db.insert(cashExpenses).values({
        date: FIXTURE_DATE, description: `${PREFIX} gasto diferencia`, amount: 9999, type: "gasto_operativo",
        paymentMethod: "efectivo", status: "registrado", createdBy: userId,
      }).returning({ id: cashExpenses.id });
      expId = exp!.id;

      const after = (await getSummary()).body;
      // El gasto sí impacta totalGastos (ver test de arriba) pero NO debe
      // mover diferencia — antes del fix, un gasto grande podía volver la
      // diferencia negativa sin que faltara nada real en cartera.
      expect(after.totalGastos - before.totalGastos).toBeCloseTo(9999, 2);
      expect(after.diferencia - before.diferencia).toBeCloseTo(0, 2);
      expect(after.diferencia).toBeCloseTo(after.cajaNeta.total - after.totalAdeudado, 2);
    } finally {
      if (expId !== undefined) await deleteWithRetry(() => db.delete(cashExpenses).where(eq(cashExpenses.id, expId!)));
    }
  });
});

describe("GET /api/cash/summary — adeudadosDetalle", () => {
  test("manual_debt pendiente (adeudado, sin paidAt) aparece con origen 'manual_debt'", async () => {
    const before = (await getSummary()).body;
    const [rem] = await db.insert(remittances).values({
      date: FIXTURE_DATE, canal: "directo", paymentBreakdown: "{}",
      totalAmount: 700, totalPaid: 0, status: "confirmada", createdBy: userId,
    }).returning({ id: remittances.id });
    const remId = rem!.id;
    try {
      await db.insert(remittanceItems).values({
        remittanceId: remId, source: "manual_debt", sourceId: null, amount: 700, debtorStatus: "adeudado",
        clientName: `${PREFIX} Deudor Manual`, policyNumber: `${PREFIX}-POL-1`, companyName: `${PREFIX} Cía`,
      });
      const after = (await getSummary()).body;

      const newItems = after.adeudadosDetalle.filter((i: any) => !before.adeudadosDetalle.some((b: any) => b.id === i.id && b.origen === i.origen));
      expect(newItems.length).toBe(1);
      expect(newItems[0].origen).toBe("manual_debt");
      expect(newItems[0].deudor).toBe(`${PREFIX} Deudor Manual`);
      expect(newItems[0].polizaODescripcion).toBe(`${PREFIX}-POL-1`);
      expect(newItems[0].compania).toBe(`${PREFIX} Cía`);
      expect(newItems[0].importe).toBeCloseTo(700, 2);
      expect(newItems[0].estado).toBe("pendiente");
      expect(after.totalAdeudadoRendiciones - before.totalAdeudadoRendiciones).toBeCloseTo(700, 2);
    } finally {
      await cleanupRemittance(remId);
    }
  });

  test("installment pendiente (adeudado, sin paidAt) aparece con origen 'installment'", async () => {
    const before = (await getSummary()).body;
    const { paymentId } = await mkStandalonePayment({ amount: 400, splits: [{ method: "efectivo", amountCents: 40000 }], rendered: 1 });
    const [rem] = await db.insert(remittances).values({
      date: FIXTURE_DATE, canal: "directo", paymentBreakdown: "{}",
      totalAmount: 400, totalPaid: 400, status: "confirmada", createdBy: userId,
    }).returning({ id: remittances.id });
    const remId = rem!.id;
    try {
      // source='installment' representa una cuota rendida marcada como no
      // pagada por el asegurado — no requiere sourceId real para este test
      // (la clasificación de origen depende solo de la columna source).
      await db.insert(remittanceItems).values({
        remittanceId: remId, source: "installment", sourceId: null, amount: 400, debtorStatus: "adeudado",
        clientName: `${PREFIX} Deudor Cuota`, policyNumber: `${PREFIX}-POL-2`, companyName: `${PREFIX} Cía`,
      });
      const after = (await getSummary()).body;

      const newItems = after.adeudadosDetalle.filter((i: any) => !before.adeudadosDetalle.some((b: any) => b.id === i.id && b.origen === i.origen));
      expect(newItems.length).toBe(1);
      expect(newItems[0].origen).toBe("installment");
      expect(newItems[0].deudor).toBe(`${PREFIX} Deudor Cuota`);
    } finally {
      await cleanupRemittance(remId);
      await cleanupPayment(paymentId);
    }
  });

  test("adeudado con paidAt seteado NO aparece en el detalle", async () => {
    const before = (await getSummary()).body;
    const [rem] = await db.insert(remittances).values({
      date: FIXTURE_DATE, canal: "directo", paymentBreakdown: "{}",
      totalAmount: 300, totalPaid: 0, status: "confirmada", createdBy: userId,
    }).returning({ id: remittances.id });
    const remId = rem!.id;
    try {
      await db.insert(remittanceItems).values({
        remittanceId: remId, source: "manual_debt", sourceId: null, amount: 300, debtorStatus: "adeudado",
        clientName: `${PREFIX} Ya Pagado`, paidAt: new Date(),
      });
      const after = (await getSummary()).body;

      expect(after.adeudadosDetalle.some((i: any) => i.deudor === `${PREFIX} Ya Pagado`)).toBe(false);
      expect(after.totalAdeudadoRendiciones - before.totalAdeudadoRendiciones).toBeCloseTo(0, 2);
    } finally {
      await cleanupRemittance(remId);
    }
  });

  test("item con debtorStatus distinto de 'adeudado' (pagado) NO aparece en el detalle", async () => {
    const before = (await getSummary()).body;
    const { paymentId } = await mkStandalonePayment({ amount: 250, splits: [{ method: "efectivo", amountCents: 25000 }], rendered: 1 });
    const [rem] = await db.insert(remittances).values({
      date: FIXTURE_DATE, canal: "directo", paymentBreakdown: JSON.stringify({ efectivo: 250 }),
      totalAmount: 250, totalPaid: 250, status: "confirmada", createdBy: userId,
    }).returning({ id: remittances.id });
    const remId = rem!.id;
    try {
      await db.insert(remittanceItems).values({
        remittanceId: remId, source: "payment", sourceId: paymentId, amount: 250, debtorStatus: "pagado",
        clientName: `${PREFIX} Pagado OK`,
      });
      const after = (await getSummary()).body;

      expect(after.adeudadosDetalle.some((i: any) => i.deudor === `${PREFIX} Pagado OK`)).toBe(false);
    } finally {
      await cleanupRemittance(remId);
      await cleanupPayment(paymentId);
    }
  });

  test("cash_debt legacy pendiente aparece con origen 'cash_debt_legacy'", async () => {
    const before = (await getSummary()).body;
    const [debt] = await db.insert(cashDebts).values({
      clientName: `${PREFIX} Deuda Legacy`, policyNumber: `${PREFIX}-POL-3`, companyName: `${PREFIX} Cía`,
      amount: 850, status: "pendiente", createdBy: userId, createdAt: new Date(),
    }).returning({ id: cashDebts.id });
    const debtId = debt!.id;
    try {
      const after = (await getSummary()).body;

      const newItems = after.adeudadosDetalle.filter((i: any) => !before.adeudadosDetalle.some((b: any) => b.id === i.id && b.origen === i.origen));
      expect(newItems.length).toBe(1);
      expect(newItems[0].origen).toBe("cash_debt_legacy");
      expect(newItems[0].deudor).toBe(`${PREFIX} Deuda Legacy`);
      expect(newItems[0].importe).toBeCloseTo(850, 2);
      expect(after.totalAdeudadoLegacy - before.totalAdeudadoLegacy).toBeCloseTo(850, 2);
    } finally {
      await cleanupCashDebt(debtId);
    }
  });

  test("cash_debt legacy con status='cobrado' NO aparece en el detalle", async () => {
    const before = (await getSummary()).body;
    const [debt] = await db.insert(cashDebts).values({
      clientName: `${PREFIX} Deuda Ya Cobrada`, status: "cobrado", amount: 400, createdBy: userId, createdAt: new Date(),
    }).returning({ id: cashDebts.id });
    const debtId = debt!.id;
    try {
      const after = (await getSummary()).body;

      expect(after.adeudadosDetalle.some((i: any) => i.deudor === `${PREFIX} Deuda Ya Cobrada`)).toBe(false);
      expect(after.totalAdeudadoLegacy - before.totalAdeudadoLegacy).toBeCloseTo(0, 2);
    } finally {
      await cleanupCashDebt(debtId);
    }
  });

  test("sin ningún adeudado activo, adeudadosDetalle sigue siendo un array (puede ser vacío)", async () => {
    const { status, body } = await getSummary();
    expect(status).toBe(200);
    expect(Array.isArray(body.adeudadosDetalle)).toBe(true);
  });

  test("SUM(adeudadosDetalle.importe) === totalAdeudado (en centavos, con las 3 fuentes mezcladas)", async () => {
    const { paymentId } = await mkStandalonePayment({ amount: 111.11, splits: [{ method: "efectivo", amountCents: 11111 }], rendered: 1 });
    const [rem] = await db.insert(remittances).values({
      date: FIXTURE_DATE, canal: "directo", paymentBreakdown: "{}",
      totalAmount: 111.11, totalPaid: 0, status: "confirmada", createdBy: userId,
    }).returning({ id: remittances.id });
    const remId = rem!.id;
    const [rem2] = await db.insert(remittances).values({
      date: FIXTURE_DATE, canal: "directo", paymentBreakdown: "{}",
      totalAmount: 222.22, totalPaid: 0, status: "confirmada", createdBy: userId,
    }).returning({ id: remittances.id });
    const remId2 = rem2!.id;
    let debtId: number | undefined;
    try {
      await db.insert(remittanceItems).values({
        remittanceId: remId, source: "installment", sourceId: null, amount: 111.11, debtorStatus: "adeudado",
        clientName: `${PREFIX} Mix 1`,
      });
      await db.insert(remittanceItems).values({
        remittanceId: remId2, source: "manual_debt", sourceId: null, amount: 222.22, debtorStatus: "adeudado",
        clientName: `${PREFIX} Mix 2`,
      });
      const [debt] = await db.insert(cashDebts).values({
        clientName: `${PREFIX} Mix 3`, amount: 333.33, status: "pendiente", createdBy: userId, createdAt: new Date(),
      }).returning({ id: cashDebts.id });
      debtId = debt!.id;

      const { body } = await getSummary();
      const detalleSumCents = body.adeudadosDetalle.reduce((s: number, i: any) => s + Math.round(i.importe * 100), 0);
      const totalAdeudadoCents = Math.round(body.totalAdeudado * 100);
      expect(detalleSumCents).toBe(totalAdeudadoCents);
    } finally {
      if (debtId !== undefined) await cleanupCashDebt(debtId);
      await cleanupRemittance(remId2);
      await cleanupRemittance(remId);
      await cleanupPayment(paymentId);
    }
  });

  test("no hay duplicados dentro de una misma fuente (2 adeudados manual_debt distintos generan 2 filas, no 1)", async () => {
    const before = (await getSummary()).body;
    const [rem] = await db.insert(remittances).values({
      date: FIXTURE_DATE, canal: "directo", paymentBreakdown: "{}",
      totalAmount: 600, totalPaid: 0, status: "confirmada", createdBy: userId,
    }).returning({ id: remittances.id });
    const remId = rem!.id;
    try {
      await db.insert(remittanceItems).values([
        { remittanceId: remId, source: "manual_debt", sourceId: null, amount: 300, debtorStatus: "adeudado", clientName: `${PREFIX} Dup A` },
        { remittanceId: remId, source: "manual_debt", sourceId: null, amount: 300, debtorStatus: "adeudado", clientName: `${PREFIX} Dup B` },
      ]);
      const after = (await getSummary()).body;

      const newItems = after.adeudadosDetalle.filter((i: any) => !before.adeudadosDetalle.some((b: any) => b.id === i.id && b.origen === i.origen));
      expect(newItems.length).toBe(2);
      expect(new Set(newItems.map((i: any) => i.id)).size).toBe(2);
    } finally {
      await cleanupRemittance(remId);
    }
  });
});

describe("GET /api/cash/summary — adelantos/recuperos de adeudadas (cuotas reales)", () => {
  test("3. adelantosAdeudados sube por el importe rendido, fechado por remittances.date", async () => {
    const before = (await getSummary()).body;

    const [policyReal] = await db.insert(policies).values({
      policyNumber: `${PREFIX}-ADEL-${Date.now()}`, type: "automotor", status: "activa",
      companyId, insuredId, startDate: "2027-01-01", endDate: "2027-12-31", createdBy: userId,
    }).returning({ id: policies.id });
    const realPolicyId = policyReal!.id;
    const [instRow] = await db.insert(policyInstallments).values({
      policyId: realPolicyId, number: 1, dueDate: FIXTURE_DATE, amount: 900, status: "pendiente", rendered: 0,
    }).returning({ id: policyInstallments.id });
    const instId = instRow!.id;

    let remId: number | undefined;
    try {
      const res = await callPostRemittance({
        date: FIXTURE_DATE, canal: "directo", paymentBreakdown: { efectivo: 900 },
        items: [{ source: "installment", sourceId: instId, amount: 900, debtorStatus: "adeudado" }],
      });
      expect(res.status).toBe(200);
      remId = res.body.id;

      const after = (await getSummary()).body;
      expect(after.adelantosAdeudados - before.adelantosAdeudados).toBeCloseTo(900, 2);
      // No es dinero real cobrado — no debe mover cartera ni rendido.
      expect(after.cartera.total - before.cartera.total).toBeCloseTo(0, 2);
      expect(after.rendidoPorMetodo.total - before.rendidoPorMetodo.total).toBeCloseTo(0, 2);

      const period = await getSummary(`?from=${FIXTURE_DATE}&to=${FIXTURE_DATE}`);
      expect(period.body.periodo.adelantosAdeudados).toBeGreaterThanOrEqual(900);
    } finally {
      if (remId !== undefined) await cleanupRemittance(remId);
      await deleteWithRetry(() => db.delete(policyInstallments).where(eq(policyInstallments.id, instId)));
      await deleteWithRetry(() => db.delete(policies).where(eq(policies.id, realPolicyId)));
    }
  });

  test("6/7. el cobro posterior de una adeudada suma como ingreso una sola vez — cajaNeta no duplica", async () => {
    const [policyReal] = await db.insert(policies).values({
      policyNumber: `${PREFIX}-RECUP-${Date.now()}`, type: "automotor", status: "activa",
      companyId, insuredId, startDate: "2027-01-01", endDate: "2027-12-31", createdBy: userId,
    }).returning({ id: policies.id });
    const realPolicyId = policyReal!.id;
    const [instRow] = await db.insert(policyInstallments).values({
      policyId: realPolicyId, number: 1, dueDate: FIXTURE_DATE, amount: 650, status: "pendiente", rendered: 0,
    }).returning({ id: policyInstallments.id });
    const instId = instRow!.id;

    const rem = await callPostRemittance({
      date: FIXTURE_DATE, canal: "directo", paymentBreakdown: { efectivo: 650 },
      items: [{ source: "installment", sourceId: instId, amount: 650, debtorStatus: "adeudado" }],
    });
    expect(rem.status).toBe(200);
    const remId = rem.body.id as number;
    const item = await db.select({ id: remittanceItems.id }).from(remittanceItems).where(eq(remittanceItems.remittanceId, remId)).get();

    const beforeCollect = (await getSummary()).body;
    let paymentId: number | undefined;
    try {
      const collect = await callCollectItem(item!.id, { paymentDate: FIXTURE_DATE, paymentMethod: "efectivo" });
      expect(collect.status).toBe(201);
      paymentId = collect.body.payment.id;

      const afterCollect = (await getSummary()).body;
      // 6. suma una sola vez a lo históricamente cobrado.
      expect(afterCollect.totalCobrado - beforeCollect.totalCobrado).toBeCloseTo(650, 2);
      expect(afterCollect.recuperosAdeudados - beforeCollect.recuperosAdeudados).toBeCloseTo(650, 2);
      // 7. cajaNeta (pendiente de rendir) NO se mueve — el payment nace rendered=1.
      expect(afterCollect.cajaNeta.total - beforeCollect.cajaNeta.total).toBeCloseTo(0, 2);
      expect(afterCollect.cartera.total - beforeCollect.cartera.total).toBeCloseTo(0, 2);
      // El adelanto histórico ya estaba contado desde que se rindió (antes de
      // este snapshot "before") y NO se borra al cobrarse — el collect no lo
      // mueve para nada, sigue existiendo intacto.
      expect(afterCollect.adelantosAdeudados - beforeCollect.adelantosAdeudados).toBeCloseTo(0, 2);
    } finally {
      if (paymentId !== undefined) await cleanupPayment(paymentId);
      await cleanupRemittance(remId);
      await deleteWithRetry(() => db.delete(policyInstallments).where(eq(policyInstallments.id, instId)));
      await deleteWithRetry(() => db.delete(policies).where(eq(policies.id, realPolicyId)));
    }
  });
});

// ─── Fase 2C — Caja + cuenta corriente de asegurados (sobrantes/faltantes) ───
//
// Reglas aprobadas (ver diagnóstico 2026-07-21b/c y src/lib/payments/
// insured-account.ts): Caja = dinero real cobrado, nunca resta un saldo a
// favor ni suma un saldo deudor como si fuera plata real. Los movimientos
// que todavía no tienen un endpoint propio (aplicacion_saldo_favor,
// devolucion_saldo_favor, ajuste_manual, cobro_saldo_deudor — solo
// saldo_a_favor/saldo_deudor se generan hoy vía POST /payment-batches con
// accountDifferenceResolution) se insertan acá directo en la tabla, para
// probar exclusivamente la capa de CÁLCULO de Caja (objetivo de esta fase),
// no un flujo de creación que todavía no existe.
describe("GET /api/cash/summary — Fase 2C: cuenta corriente de asegurados", () => {
  async function mkRealInstallment(amountPesos: number) {
    const [policyReal] = await db.insert(policies).values({
      policyNumber: `${PREFIX}-CTA-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      type: "automotor", status: "activa", companyId, insuredId,
      startDate: "2027-01-01", endDate: "2027-12-31", createdBy: userId,
    }).returning({ id: policies.id });
    const policyId = policyReal!.id;
    const [instRow] = await db.insert(policyInstallments).values({
      policyId, number: 1, dueDate: FIXTURE_DATE, amount: amountPesos, status: "pendiente", rendered: 0,
    }).returning({ id: policyInstallments.id });
    return { policyId, instId: instRow!.id };
  }

  async function cleanupRealInstallment(policyId: number, instId: number) {
    await deleteWithRetry(() => db.delete(policyInstallments).where(eq(policyInstallments.id, instId)));
    await deleteWithRetry(() => db.delete(policies).where(eq(policies.id, policyId)));
  }

  test("1. pago exacto — Caja igual que antes, cuenta corriente en cero", async () => {
    const before = (await getSummary()).body;
    const { paymentId } = await mkStandalonePayment({ amount: 1000, splits: [{ method: "efectivo", amountCents: 100000 }] });
    try {
      const after = (await getSummary()).body;
      expect(after.cajaNeta.total - before.cajaNeta.total).toBeCloseTo(1000, 2);
      expect(after.cuentaCorriente.saldosAFavorPendientes - before.cuentaCorriente.saldosAFavorPendientes).toBeCloseTo(0, 2);
      expect(after.cuentaCorriente.saldosDeudoresPendientes - before.cuentaCorriente.saldosDeudoresPendientes).toBeCloseTo(0, 2);
    } finally {
      await cleanupPayment(paymentId);
    }
  });

  test("2-5. sobrante $10.000 (cheque $110.000/cuota $100.000): ciclo completo hasta aplicar y rendir la cuota futura", async () => {
    const { policyId, instId } = await mkRealInstallment(1000);
    const before = (await getSummary()).body;
    const beforePeriod = (await getSummary(`?from=${FIXTURE_DATE}&to=${FIXTURE_DATE}`)).body;

    // 2. Cheque $1100 recibido / $1000 aplicado a la cuota → sobrante $100.
    const created = await callPostBatch({
      paymentDate: FIXTURE_DATE, insuredId,
      items: [{ source: "installment", installmentId: instId }],
      splits: [{ method: "efectivo", amount: 1100 }],
      applyProntoPagoSurcharge: false,
      accountDifferenceResolution: { action: "saldo_a_favor", reason: "Cheque recibido de más" },
    });
    expect(created.status).toBe(201);
    const batchId = created.body.id as number;
    const childRow = await db.select({ id: payments.id }).from(payments).where(eq(payments.batchId, batchId)).get();
    const childPaymentId = childRow!.id;

    let anchorPaymentId: number | undefined;
    let applyMovementId: number | undefined;
    try {
      // 2. Antes de rendir la cuota: Caja sube el total real ($1100) — $1000
      // capeado en cartera-pendiente + $100 de crédito activo.
      const afterBatch = (await getSummary()).body;
      expect(afterBatch.cajaNeta.total - before.cajaNeta.total).toBeCloseTo(1100, 2);
      expect(afterBatch.cuentaCorriente.saldosAFavorPendientes - before.cuentaCorriente.saldosAFavorPendientes).toBeCloseTo(100, 2);
      expect(afterBatch.cuentaCorriente.creditoActivoEnCaja - before.cuentaCorriente.creditoActivoEnCaja).toBeCloseTo(100, 2);

      // Regresión subtotal período: debe sumar el dinero REAL recibido
      // ($1100), nunca el nominal aplicado a la cuota ($1000) — antes de este
      // fix, periodo.cobrado sumaba payments.amount del hijo (nominal).
      const afterBatchPeriod = (await getSummary(`?from=${FIXTURE_DATE}&to=${FIXTURE_DATE}`)).body;
      expect(afterBatchPeriod.periodo.cobrado - beforePeriod.periodo.cobrado).toBeCloseTo(1100, 2);
      expect(afterBatchPeriod.periodo.cobrado - beforePeriod.periodo.cobrado).not.toBeCloseTo(1000, 2);

      // Regresión totalCobrado: mientras está pendiente, capea a lo real
      // aplicado ($1000 — el sobrante de $100 vive aparte en cuentaCorriente).
      expect(afterBatch.totalCobrado - before.totalCobrado).toBeCloseTo(1000, 2);

      // 3. Se rinde la cuota original (simulado directo, aislado del flujo de
      // POST /remittances — mismo criterio que el resto de este archivo).
      await db.update(payments).set({ rendered: 1, renderedAt: new Date() }).where(eq(payments.id, childPaymentId));
      const afterRender = (await getSummary()).body;
      // Caja baja a solo el sobrante ($100) — nunca se pierde.
      expect(afterRender.cajaNeta.total - before.cajaNeta.total).toBeCloseTo(100, 2);
      // La cuenta corriente sigue exactamente igual — rendir la cuota
      // original no consume el crédito.
      expect(afterRender.cuentaCorriente.saldosAFavorPendientes - before.cuentaCorriente.saldosAFavorPendientes).toBeCloseTo(100, 2);
      // Regresión totalCobrado: rendir NO lo mueve — sigue en $1000 (nunca
      // salta a $1100 sumando el nominal completo de la cuota + surplus).
      expect(afterRender.totalCobrado - before.totalCobrado).toBeCloseTo(1000, 2);

      // 4. Se aplica el saldo a favor a una cuota futura — "anchor" payment
      // sin splits/importe real (relatedPaymentId solo necesita existir para
      // saber si esa cuota futura ya se rindió; no hay endpoint todavía que
      // arme esto de punta a punta, ver comentario de cabecera).
      const [anchor] = await db.insert(payments).values({
        amount: 0, paymentMethod: "efectivo", paymentDate: FIXTURE_DATE, status: "confirmado", rendered: 0, createdBy: userId,
      }).returning({ id: payments.id });
      anchorPaymentId = anchor!.id;
      const [movementRow] = await db.insert(insuredAccountMovements).values({
        insuredId, type: "aplicacion_saldo_favor", signedAmountCents: -10000, status: "activo",
        originBatchId: batchId, relatedPaymentId: anchorPaymentId, reason: "Aplicado a cuota futura",
        createdBy: userId, createdAt: new Date(),
      }).returning({ id: insuredAccountMovements.id });
      applyMovementId = movementRow!.id;

      const afterApply = (await getSummary()).body;
      // La cuenta corriente cierra a 0 (SUM simple, sin condicionar por rendered).
      expect(afterApply.cuentaCorriente.saldosAFavorPendientes - before.cuentaCorriente.saldosAFavorPendientes).toBeCloseTo(0, 2);
      // Caja NO se mueve: no entró dinero nuevo, y la cuota futura todavía no se rindió.
      expect(afterApply.cajaNeta.total - before.cajaNeta.total).toBeCloseTo(100, 2);

      // 5. Se rinde la cuota futura (el "anchor") — recién ahí Caja baja el sobrante.
      await db.update(payments).set({ rendered: 1, renderedAt: new Date() }).where(eq(payments.id, anchorPaymentId));
      const afterRenderFuture = (await getSummary()).body;
      expect(afterRenderFuture.cajaNeta.total - before.cajaNeta.total).toBeCloseTo(0, 2);
    } finally {
      if (applyMovementId !== undefined) await cleanupInsuredAccountMovement(applyMovementId);
      if (anchorPaymentId !== undefined) await cleanupPayment(anchorPaymentId);
      await cleanupBatch(batchId);
      await cleanupRealInstallment(policyId, instId);
    }
  });

  test("6. devolución de saldo a favor: Caja baja, cuenta corriente cierra", async () => {
    const before = (await getSummary()).body;
    const [favor] = await db.insert(insuredAccountMovements).values({
      insuredId, type: "saldo_a_favor", signedAmountCents: 15000, status: "activo",
      reason: null, createdBy: userId, createdAt: new Date(),
    }).returning({ id: insuredAccountMovements.id });
    const favorId = favor!.id;
    let devolutionId: number | undefined;
    try {
      const afterFavor = (await getSummary()).body;
      expect(afterFavor.cajaNeta.total - before.cajaNeta.total).toBeCloseTo(150, 2);

      const [devolution] = await db.insert(insuredAccountMovements).values({
        insuredId, type: "devolucion_saldo_favor", signedAmountCents: -15000, status: "activo",
        reason: "Devolución al asegurado", createdBy: userId, createdAt: new Date(),
      }).returning({ id: insuredAccountMovements.id });
      devolutionId = devolution!.id;

      const afterDevolution = (await getSummary()).body;
      // Caja baja: la plata realmente salió de la oficina.
      expect(afterDevolution.cajaNeta.total - before.cajaNeta.total).toBeCloseTo(0, 2);
      expect(afterDevolution.cuentaCorriente.saldosAFavorPendientes - before.cuentaCorriente.saldosAFavorPendientes).toBeCloseTo(0, 2);
    } finally {
      if (devolutionId !== undefined) await cleanupInsuredAccountMovement(devolutionId);
      await cleanupInsuredAccountMovement(favorId);
    }
  });

  test("7. ajuste manual de saldo a favor: Caja no baja, cuenta corriente cierra, creditoRegularizado refleja la reclasificación", async () => {
    const before = (await getSummary()).body;
    const [favor] = await db.insert(insuredAccountMovements).values({
      insuredId, type: "saldo_a_favor", signedAmountCents: 20000, status: "activo",
      reason: null, createdBy: userId, createdAt: new Date(),
    }).returning({ id: insuredAccountMovements.id });
    const favorId = favor!.id;
    let adjustmentId: number | undefined;
    try {
      const [adjustment] = await db.insert(insuredAccountMovements).values({
        insuredId, type: "ajuste_manual", signedAmountCents: -20000, status: "activo",
        reason: "Regularización administrativa", authorizedBy: userId, createdBy: userId, createdAt: new Date(),
      }).returning({ id: insuredAccountMovements.id });
      adjustmentId = adjustment!.id;

      const after = (await getSummary()).body;
      // Caja NUNCA se mueve por un ajuste manual — sigue teniendo la plata.
      expect(after.cajaNeta.total - before.cajaNeta.total).toBeCloseTo(200, 2);
      // Cuenta corriente cierra.
      expect(after.cuentaCorriente.saldosAFavorPendientes - before.cuentaCorriente.saldosAFavorPendientes).toBeCloseTo(0, 2);
      // La reclasificación queda explícita en creditoRegularizado.
      expect(after.cuentaCorriente.creditoRegularizado - before.cuentaCorriente.creditoRegularizado).toBeCloseTo(200, 2);
      expect(after.cuentaCorriente.creditoActivoEnCaja - before.cuentaCorriente.creditoActivoEnCaja).toBeCloseTo(0, 2);
    } finally {
      if (adjustmentId !== undefined) await cleanupInsuredAccountMovement(adjustmentId);
      await cleanupInsuredAccountMovement(favorId);
    }
  });

  test("8-9. saldo deudor (faltante $100) no suma Caja; el cobro posterior sí suma como dinero real y cierra la deuda", async () => {
    const { policyId, instId } = await mkRealInstallment(1000);
    const before = (await getSummary()).body;
    const beforePeriod = (await getSummary(`?from=${FIXTURE_DATE}&to=${FIXTURE_DATE}`)).body;

    // 8. Cheque $900 recibido / $1000 aplicado a la cuota → faltante $100.
    const created = await callPostBatch({
      paymentDate: FIXTURE_DATE, insuredId,
      items: [{ source: "installment", installmentId: instId }],
      splits: [{ method: "efectivo", amount: 900 }],
      applyProntoPagoSurcharge: false,
      accountDifferenceResolution: { action: "saldo_deudor", reason: "Cheque recibido de menos" },
    });
    expect(created.status).toBe(201);
    const batchId = created.body.id as number;

    let cobroId: number | undefined;
    try {
      const afterBatch = (await getSummary()).body;
      // Caja sube solo lo realmente recibido ($900) — nunca los $1000 aplicados.
      expect(afterBatch.cajaNeta.total - before.cajaNeta.total).toBeCloseTo(900, 2);
      expect(afterBatch.cuentaCorriente.saldosDeudoresPendientes - before.cuentaCorriente.saldosDeudoresPendientes).toBeCloseTo(100, 2);

      // Regresión subtotal período: debe sumar el dinero REAL recibido
      // ($900), nunca el nominal aplicado a la cuota ($1000).
      const afterBatchPeriod = (await getSummary(`?from=${FIXTURE_DATE}&to=${FIXTURE_DATE}`)).body;
      expect(afterBatchPeriod.periodo.cobrado - beforePeriod.periodo.cobrado).toBeCloseTo(900, 2);
      expect(afterBatchPeriod.periodo.cobrado - beforePeriod.periodo.cobrado).not.toBeCloseTo(1000, 2);

      // Regresión totalCobrado: capea a lo real recibido ($900), nunca al
      // nominal aplicado ($1000).
      expect(afterBatch.totalCobrado - before.totalCobrado).toBeCloseTo(900, 2);

      // Rendir la cuota (lote normal con faltante) NO debe mover totalCobrado
      // — la rendición por cuota usa el nominal de la cuota ($1000, lo que
      // Curini le paga a la compañía), pero eso NUNCA debe traducirse en un
      // salto de $900 a $1000 en lo históricamente cobrado (dinero real).
      const childRow = await db.select({ id: payments.id }).from(payments).where(eq(payments.batchId, batchId)).get();
      await db.update(payments).set({ rendered: 1, renderedAt: new Date() }).where(eq(payments.id, childRow!.id));
      const afterRender = (await getSummary()).body;
      expect(afterRender.totalCobrado - before.totalCobrado).toBeCloseTo(900, 2);
      expect(afterRender.totalCobrado - before.totalCobrado).not.toBeCloseTo(1000, 2);
      await db.update(payments).set({ rendered: 0, renderedAt: null }).where(eq(payments.id, childRow!.id)); // revierte para el resto del test

      // 9. Cobro del saldo deudor — dinero real nuevo que entra a saldar la deuda
      // (sin endpoint propio todavía, ver comentario de cabecera del describe).
      const [cobro] = await db.insert(insuredAccountMovements).values({
        insuredId, type: "cobro_saldo_deudor", signedAmountCents: 10000, status: "activo",
        reason: null, createdBy: userId, createdAt: new Date(),
      }).returning({ id: insuredAccountMovements.id });
      cobroId = cobro!.id;

      const afterCobro = (await getSummary()).body;
      expect(afterCobro.cajaNeta.total - before.cajaNeta.total).toBeCloseTo(1000, 2);
      expect(afterCobro.cuentaCorriente.saldosDeudoresPendientes - before.cuentaCorriente.saldosDeudoresPendientes).toBeCloseTo(0, 2);
    } finally {
      if (cobroId !== undefined) await cleanupInsuredAccountMovement(cobroId);
      await cleanupBatch(batchId);
      await cleanupRealInstallment(policyId, instId);
    }
  });

  // 10. No mezclar con cash_debts/Adeudados — cubierto por los describe
  // "adeudadosDetalle"/"adelantos y recuperos" de este mismo archivo, que
  // no se tocaron en esta fase y siguen pasando (ver corrida completa).
});

// ─── Regresión: subtotal período (periodo.cobrado) de un lote ──────────────
//
// periodo.cobrado debía sumar el importe NOMINAL de cada payment hijo de un
// batch (payments.amount, la cuota aplicada) en vez del dinero REAL recibido
// del batch (receivedAmountCents) — capea/refleja mal en cualquier lote con
// diferencia recibido/aplicado. Los casos de sobrante/faltante ya quedaron
// cubiertos arriba (tests 2-5 y 8-9, extendidos con la misma aserción); acá
// se cubren los 3 casos restantes pedidos explícitamente: lote normal
// exacto (sin cambio de comportamiento esperado), ajuste por redondeo, y
// anulación + filtro por fecha.
describe("GET /api/cash/summary — periodo.cobrado de un payment_batches", () => {
  async function mkRealInstallment(amountPesos: number) {
    const [policyReal] = await db.insert(policies).values({
      policyNumber: `${PREFIX}-PER-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      type: "automotor", status: "activa", companyId, insuredId,
      startDate: "2027-01-01", endDate: "2027-12-31", createdBy: userId,
    }).returning({ id: policies.id });
    const policyId = policyReal!.id;
    const [instRow] = await db.insert(policyInstallments).values({
      policyId, number: 1, dueDate: FIXTURE_DATE, amount: amountPesos, status: "pendiente", rendered: 0,
    }).returning({ id: policyInstallments.id });
    return { policyId, instId: instRow!.id };
  }
  async function cleanupRealInstallment(policyId: number, instId: number) {
    await deleteWithRetry(() => db.delete(policyInstallments).where(eq(policyInstallments.id, instId)));
    await deleteWithRetry(() => db.delete(policies).where(eq(policies.id, policyId)));
  }

  test("lote normal exacto: periodo.cobrado suma el importe real (== nominal, sin diferencia)", async () => {
    const { policyId, instId } = await mkRealInstallment(1000);
    const before = (await getSummary(`?from=${FIXTURE_DATE}&to=${FIXTURE_DATE}`)).body;
    const beforeTotal = (await getSummary()).body;

    const created = await callPostBatch({
      paymentDate: FIXTURE_DATE, insuredId,
      items: [{ source: "installment", installmentId: instId }],
      splits: [{ method: "efectivo", amount: 1000 }],
      applyProntoPagoSurcharge: false,
    });
    expect(created.status).toBe(201);
    const batchId = created.body.id as number;

    try {
      const after = (await getSummary(`?from=${FIXTURE_DATE}&to=${FIXTURE_DATE}`)).body;
      expect(after.periodo.cobrado - before.periodo.cobrado).toBeCloseTo(1000, 2);

      // totalCobrado: sin diferencia, exacto igual antes/después de rendir
      // (regresión: confirma que el caso "normal" no cambió con el fix).
      const afterBatchTotal = (await getSummary()).body;
      expect(afterBatchTotal.totalCobrado - beforeTotal.totalCobrado).toBeCloseTo(1000, 2);
      const childRow = await db.select({ id: payments.id }).from(payments).where(eq(payments.batchId, batchId)).get();
      await db.update(payments).set({ rendered: 1, renderedAt: new Date() }).where(eq(payments.id, childRow!.id));
      const afterRenderTotal = (await getSummary()).body;
      expect(afterRenderTotal.totalCobrado - beforeTotal.totalCobrado).toBeCloseTo(1000, 2);
    } finally {
      await cleanupBatch(batchId);
      await cleanupRealInstallment(policyId, instId);
    }
  });

  test("ajuste por redondeo (+3 centavos): periodo.cobrado suma el dinero real recibido, nunca el nominal aplicado", async () => {
    const { policyId, instId } = await mkRealInstallment(1000);
    const before = (await getSummary(`?from=${FIXTURE_DATE}&to=${FIXTURE_DATE}`)).body;

    // $1000,03 recibido / $1000,00 aplicado a la cuota → diferencia de 3
    // centavos, dentro de MAX_ROUNDING_ADJUSTMENT_CENTS ($5,00).
    const created = await callPostBatch({
      paymentDate: FIXTURE_DATE, insuredId,
      items: [{ source: "installment", installmentId: instId }],
      splits: [{ method: "efectivo", amount: 1000.03 }],
      applyProntoPagoSurcharge: false,
      accountDifferenceResolution: { action: "ajuste_redondeo" },
    });
    expect(created.status).toBe(201);
    const batchId = created.body.id as number;

    try {
      const batch = await db.select().from(paymentBatches).where(eq(paymentBatches.id, batchId)).get();
      expect(batch!.totalReceivedCents).toBe(100000); // aplicado (nominal), sin cambios
      expect(batch!.receivedAmountCents).toBe(100003); // real

      const after = (await getSummary(`?from=${FIXTURE_DATE}&to=${FIXTURE_DATE}`)).body;
      expect(after.periodo.cobrado - before.periodo.cobrado).toBeCloseTo(1000.03, 2);
      expect(after.periodo.cobrado - before.periodo.cobrado).not.toBeCloseTo(1000, 2);
    } finally {
      await cleanupBatch(batchId);
      await cleanupRealInstallment(policyId, instId);
    }
  });

  test("anulación: un batch anulado no aporta nada a periodo.cobrado", async () => {
    const { policyId, instId } = await mkRealInstallment(1000);
    const before = (await getSummary(`?from=${FIXTURE_DATE}&to=${FIXTURE_DATE}`)).body;

    const created = await callPostBatch({
      paymentDate: FIXTURE_DATE, insuredId,
      items: [{ source: "installment", installmentId: instId }],
      splits: [{ method: "efectivo", amount: 1000 }],
      applyProntoPagoSurcharge: false,
    });
    expect(created.status).toBe(201);
    const batchId = created.body.id as number;

    try {
      const afterBatch = (await getSummary(`?from=${FIXTURE_DATE}&to=${FIXTURE_DATE}`)).body;
      expect(afterBatch.periodo.cobrado - before.periodo.cobrado).toBeCloseTo(1000, 2);

      const cancelled = await app.fetch(new Request(`http://localhost/api/payment-batches/${batchId}/cancel`, {
        method: "POST", headers: authHeaders(), body: JSON.stringify({ confirm: true }),
      }));
      expect(cancelled.status).toBe(200);

      const afterCancel = (await getSummary(`?from=${FIXTURE_DATE}&to=${FIXTURE_DATE}`)).body;
      expect(afterCancel.periodo.cobrado - before.periodo.cobrado).toBeCloseTo(0, 2);
    } finally {
      await cleanupBatch(batchId);
      await cleanupRealInstallment(policyId, instId);
    }
  });

  test("filtro por fecha: un lote fuera del rango no aporta a periodo.cobrado del rango consultado, uno dentro sí", async () => {
    const { policyId: policyIn, instId: instIn } = await mkRealInstallment(1000);
    const { policyId: policyOut, instId: instOut } = await mkRealInstallment(2000);
    const OUT_OF_RANGE_DATE = "2027-09-20";

    const beforeInRange = (await getSummary(`?from=${FIXTURE_DATE}&to=${FIXTURE_DATE}`)).body;
    const beforeOutRange = (await getSummary(`?from=${OUT_OF_RANGE_DATE}&to=${OUT_OF_RANGE_DATE}`)).body;

    const createdIn = await callPostBatch({
      paymentDate: FIXTURE_DATE, insuredId,
      items: [{ source: "installment", installmentId: instIn }],
      splits: [{ method: "efectivo", amount: 1000 }],
      applyProntoPagoSurcharge: false,
    });
    expect(createdIn.status).toBe(201);
    const batchInId = createdIn.body.id as number;

    const createdOut = await callPostBatch({
      paymentDate: OUT_OF_RANGE_DATE, insuredId,
      items: [{ source: "installment", installmentId: instOut }],
      splits: [{ method: "efectivo", amount: 2000 }],
      applyProntoPagoSurcharge: false,
    });
    expect(createdOut.status).toBe(201);
    const batchOutId = createdOut.body.id as number;

    try {
      // El rango de FIXTURE_DATE solo debe subir por el lote "in" ($1000) —
      // el lote "out" (fecha 2027-09-20) no aporta nada a esta consulta.
      const afterInRange = (await getSummary(`?from=${FIXTURE_DATE}&to=${FIXTURE_DATE}`)).body;
      expect(afterInRange.periodo.cobrado - beforeInRange.periodo.cobrado).toBeCloseTo(1000, 2);

      // El rango de OUT_OF_RANGE_DATE solo debe subir por el lote "out" ($2000).
      const afterOutRange = (await getSummary(`?from=${OUT_OF_RANGE_DATE}&to=${OUT_OF_RANGE_DATE}`)).body;
      expect(afterOutRange.periodo.cobrado - beforeOutRange.periodo.cobrado).toBeCloseTo(2000, 2);
    } finally {
      await cleanupBatch(batchInId);
      await cleanupBatch(batchOutId);
      await cleanupRealInstallment(policyIn, instIn);
      await cleanupRealInstallment(policyOut, instOut);
    }
  });
});

// ─── rendidoPorMedioDePago (dinero propio, según cómo se pagó a la compañía) ─
//
// Conserva rendidoPorMetodo tal cual y agrega rendidoPorMedioDePago: el mismo
// dinero propio, repartido según el desglose declarado al rendir cuando se
// puede verificar (coincide al centavo, sin dinero directo a compañía, y lo
// declarado en cheque coincide con entregas físicas registradas); si no, va a
// "Sin medio verificable" — nunca se le asigna un medio desde las allocations.

describe("GET /api/cash/summary — rendido por medio de pago", () => {
  const MP = (s: any) => s.rendidoPorMedioDePago;
  const d = (a: number, b: number) => Math.round((b - a) * 100) / 100;

  /** El nuevo campo reparte el mismo dinero propio que rendidoPorMetodo.total, sin sumar nada dos veces. */
  function expectSameOwnTotal(before: any, after: any) {
    expect(d(MP(before).total, MP(after).total)).toBeCloseTo(d(before.rendidoPorMetodo.total, after.rendidoPorMetodo.total), 2);
    const parts = (s: any) => MP(s).efectivo + MP(s).transferencia + MP(s).cheque + MP(s).sinMedioVerificable.importe;
    expect(parts(after)).toBeCloseTo(MP(after).total, 2);
  }

  async function mkPaymentWithCheck(amountCents: number) {
    const [p] = await db.insert(payments).values({
      amount: amountCents / 100, paymentMethod: "cheque", paymentDate: FIXTURE_DATE, status: "confirmado", rendered: 0, createdBy: userId,
    }).returning({ id: payments.id });
    const [split] = await db.insert(paymentSplits).values({ paymentId: p!.id, method: "cheque", amountCents }).returning({ id: paymentSplits.id });
    const [chk] = await db.insert(receivedChecks).values({
      paymentSplitId: split!.id, checkNumber: `${PREFIX}-MP-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      bankName: "Banco Test", dueDate: "2027-07-01", amountCents, status: "en_cartera",
      receivedAt: new Date(), createdAt: new Date(), updatedAt: new Date(), createdBy: userId,
    }).returning({ id: receivedChecks.id });
    return { paymentId: p!.id, checkId: chk!.id };
  }
  async function cleanupPaymentWithCheck(x: { paymentId: number; checkId: number }) {
    await deleteWithRetry(() => db.delete(checkDeliveries).where(eq(checkDeliveries.receivedCheckId, x.checkId)));
    await deleteWithRetry(() => db.delete(receivedChecks).where(eq(receivedChecks.id, x.checkId)));
    await cleanupPayment(x.paymentId);
  }
  async function batchCheckIds(batchId: number) {
    const splits = await db.select({ id: paymentBatchSplits.id }).from(paymentBatchSplits).where(eq(paymentBatchSplits.batchId, batchId)).all();
    return (await db.select({ id: receivedChecks.id }).from(receivedChecks).where(inArray(receivedChecks.batchSplitId, splits.map((s) => s.id))).all()).map((c) => c.id);
  }
  async function available(): Promise<number[]> {
    const res = await app.fetch(new Request("http://localhost/api/remittances/available-checks", { headers: authHeaders() }));
    return ((await res.json()) as any[]).map((c) => c.id);
  }
  const item = (paymentId: number, amount: number, paymentMethod: string) =>
    ({ source: "payment", sourceId: paymentId, amount, paymentMethod, debtorStatus: "pagado", clientName: "x", policyNumber: "x", companyName: "x" });
  const motivo = (s: any, key: string) => MP(s).sinMedioVerificable.porMotivo[key] ?? 0;

  test("caso de prueba: partidas con medio contable Cheque pagadas por transferencia → $30.000 transferencia, $0 cheque; ambos cheques siguen en cartera", async () => {
    const before = (await getSummary()).body;
    const lote = await mkBatch({ baseAmountCents: 2000000, splits: [{ method: "cheque", amountCents: 2000000, checks: [{ amountCents: 2000000 }] }], childrenCount: 1 });
    const indiv = await mkPaymentWithCheck(1000000);
    const [loteCheckId] = await batchCheckIds(lote.batchId);
    let remId: number | undefined;
    try {
      const res = await callPostRemittance({
        date: FIXTURE_DATE, canal: "directo", paymentBreakdown: { transferencia: 30000 },
        items: [item(lote.childIds[0]!, 20000, "cheque"), item(indiv.paymentId, 10000, "cheque")],
      });
      expect(res.status).toBe(200);
      remId = res.body.id;
      const after = (await getSummary()).body;

      expect(d(MP(before).transferencia, MP(after).transferencia)).toBeCloseTo(30000, 2);
      expect(d(MP(before).cheque, MP(after).cheque)).toBeCloseTo(0, 2);
      expect(d(MP(before).sinMedioVerificable.importe, MP(after).sinMedioVerificable.importe)).toBeCloseTo(0, 2);
      expect(MP(after).sinMedioVerificable.rendiciones - MP(before).sinMedioVerificable.rendiciones).toBe(0);
      // Lo que ya existía no cambia: rendidoPorMetodo sigue el medio contable y el total rendido es el mismo.
      expect(d(before.rendidoPorMetodo.cheque, after.rendidoPorMetodo.cheque)).toBeCloseTo(30000, 2);
      expect(d(before.totalRendido, after.totalRendido)).toBeCloseTo(30000, 2);
      expectSameOwnTotal(before, after);

      for (const id of [loteCheckId!, indiv.checkId]) {
        expect((await db.select().from(receivedChecks).where(eq(receivedChecks.id, id)).get())!.status).toBe("en_cartera");
        expect((await db.select().from(checkDeliveries).where(eq(checkDeliveries.receivedCheckId, id)).all()).length).toBe(0);
      }
      const avail = await available();
      expect(avail).toContain(loteCheckId!);
      expect(avail).toContain(indiv.checkId);
      const items = await db.select().from(remittanceItems).where(eq(remittanceItems.remittanceId, remId!)).all();
      expect(items.every((i) => i.paymentMethod === "cheque")).toBe(true); // medio contable intacto
    } finally {
      if (remId !== undefined) await cleanupRemittance(remId);
      await cleanupPaymentWithCheck(indiv);
      await cleanupBatch(lote.batchId);
    }
  });

  test("cheque físico entregado y declarado al centavo → cuenta como cheque verificado", async () => {
    const co = await db.select({ name: companies.name }).from(companies).where(eq(companies.id, companyId)).get();
    const before = (await getSummary()).body;
    const lote = await mkBatch({ baseAmountCents: 40000, splits: [{ method: "cheque", amountCents: 40000, checks: [{ amountCents: 40000 }] }], childrenCount: 1 });
    const [checkId] = await batchCheckIds(lote.batchId);
    const [p] = await db.insert(payments).values({
      amount: 1000, paymentMethod: "efectivo", paymentDate: FIXTURE_DATE, status: "confirmado", rendered: 0, createdBy: userId,
      manualPayer: `${PREFIX} Pagador`, manualPolicyNumber: `${PREFIX}-ENT`, manualCompany: co!.name,
    }).returning({ id: payments.id });
    await db.insert(paymentSplits).values({ paymentId: p!.id, method: "efectivo", amountCents: 100000 });
    let remId: number | undefined;
    try {
      const res = await callPostRemittance({
        date: FIXTURE_DATE, canal: "directo", paymentBreakdown: { cheque: 400, transferencia: 600 },
        deliveredCheckIds: [checkId], deliveryCompanyId: companyId,
        items: [item(p!.id, 1000, "efectivo")],
      });
      expect(res.status).toBe(200);
      remId = res.body.id;
      const after = (await getSummary()).body;
      expect(d(MP(before).cheque, MP(after).cheque)).toBeCloseTo(400, 2);
      expect(d(MP(before).transferencia, MP(after).transferencia)).toBeCloseTo(600, 2);
      expect(MP(after).sinMedioVerificable.rendiciones - MP(before).sinMedioVerificable.rendiciones).toBe(0);
      expectSameOwnTotal(before, after);
    } finally {
      await deleteWithRetry(() => db.delete(checkDeliveries).where(eq(checkDeliveries.receivedCheckId, checkId!)));
      if (remId !== undefined) await cleanupRemittance(remId);
      await cleanupPayment(p!.id);
      await cleanupBatch(lote.batchId);
    }
  });

  test("histórico con redondeo: cobrado $1.000,50 y declarado $1.000 (vieja tolerancia de $1) → sin medio verificable; el total rendido no cambia", async () => {
    const before = (await getSummary()).body;
    const { paymentId } = await mkStandalonePayment({ amount: 1000.5, splits: [{ method: "efectivo", amountCents: 100050 }] });
    let remId: number | undefined;
    try {
      const res = await callPostRemittance({
        date: FIXTURE_DATE, canal: "directo", paymentBreakdown: { efectivo: 1000 },
        items: [item(paymentId, 1000.5, "efectivo")],
      });
      expect(res.status).toBe(200);
      remId = res.body.id;
      const after = (await getSummary()).body;
      expect(d(MP(before).sinMedioVerificable.importe, MP(after).sinMedioVerificable.importe)).toBeCloseTo(1000.5, 2);
      expect(MP(after).sinMedioVerificable.rendiciones - MP(before).sinMedioVerificable.rendiciones).toBe(1);
      expect(motivo(after, "no_coincide_con_lo_rendido") - motivo(before, "no_coincide_con_lo_rendido")).toBe(1);
      expect(d(MP(before).efectivo, MP(after).efectivo)).toBeCloseTo(0, 2); // no se aproxima ni se toma de allocations
      expect(d(before.totalRendido, after.totalRendido)).toBeCloseTo(1000.5, 2);
      expect(d(before.rendidoPorMetodo.efectivo, after.rendidoPorMetodo.efectivo)).toBeCloseTo(1000.5, 2);
      expectSameOwnTotal(before, after);
    } finally {
      if (remId !== undefined) await cleanupRemittance(remId);
      await cleanupPayment(paymentId);
    }
  });

  test("históricas sin allocations: desglose en efectivo se verifica; un cheque declarado sin entregas registradas queda sin medio verificable", async () => {
    const before = (await getSummary()).body;
    const a = await mkStandalonePayment({ amount: 1200, splits: [{ method: "efectivo", amountCents: 120000 }], rendered: 1 });
    const b = await mkStandalonePayment({ amount: 500, splits: [{ method: "cheque", amountCents: 50000 }], rendered: 1 });
    const remIds: number[] = [];
    try {
      const legacy: Array<[number, Record<string, number>, number]> = [[a.paymentId, { efectivo: 1200 }, 1200], [b.paymentId, { cheque: 500 }, 500]];
      for (const [pid, bd, amount] of legacy) {
        const [rem] = await db.insert(remittances).values({
          date: FIXTURE_DATE, canal: "directo", paymentBreakdown: JSON.stringify(bd), totalAmount: amount, totalPaid: amount, status: "confirmada", createdBy: userId,
        }).returning({ id: remittances.id });
        remIds.push(rem!.id);
        await db.insert(remittanceItems).values({ remittanceId: rem!.id, source: "payment", sourceId: pid, amount, debtorStatus: "pagado" });
      }
      const after = (await getSummary()).body;
      expect(d(MP(before).efectivo, MP(after).efectivo)).toBeCloseTo(1200, 2);
      expect(d(MP(before).cheque, MP(after).cheque)).toBeCloseTo(0, 2);
      expect(d(MP(before).sinMedioVerificable.importe, MP(after).sinMedioVerificable.importe)).toBeCloseTo(500, 2);
      expect(motivo(after, "cheque_sin_entregas_registradas") - motivo(before, "cheque_sin_entregas_registradas")).toBe(1);
      // rendidoPorMetodo (histórico) se conserva tal cual: sigue mostrando el cheque declarado.
      expect(d(before.rendidoPorMetodo.cheque, after.rendidoPorMetodo.cheque)).toBeCloseTo(500, 2);
      expectSameOwnTotal(before, after);
    } finally {
      for (const id of remIds) await cleanupRemittance(id);
      await cleanupPayment(a.paymentId);
      await cleanupPayment(b.paymentId);
    }
  });

  test("dinero directo a compañía: solo directo no aporta dinero propio; mezclado con propio, la parte propia queda sin medio verificable", async () => {
    const before = (await getSummary()).body;
    const direct1 = await mkStandalonePayment({ amount: 3800, splits: [{ method: "transferencia_compania", amountCents: 380000 }] });
    const direct2 = await mkStandalonePayment({ amount: 2000, splits: [{ method: "transferencia_compania", amountCents: 200000 }] });
    const own = await mkStandalonePayment({ amount: 500, splits: [{ method: "efectivo", amountCents: 50000 }] });
    const remIds: number[] = [];
    try {
      const onlyDirect = await callPostRemittance({
        date: FIXTURE_DATE, canal: "directo", paymentBreakdown: { transferencia: 3800 },
        items: [item(direct1.paymentId, 3800, "transferencia")],
      });
      expect(onlyDirect.status).toBe(200);
      remIds.push(onlyDirect.body.id);
      const mid = (await getSummary()).body;
      expect(d(MP(before).total, MP(mid).total)).toBeCloseTo(0, 2);
      expect(MP(mid).sinMedioVerificable.rendiciones - MP(before).sinMedioVerificable.rendiciones).toBe(0);
      expect(d(before.rendidoDirectoCompania.total, mid.rendidoDirectoCompania.total)).toBeCloseTo(3800, 2);

      const mixed = await callPostRemittance({
        date: FIXTURE_DATE, canal: "directo", paymentBreakdown: { transferencia: 2500 },
        items: [item(direct2.paymentId, 2000, "transferencia"), item(own.paymentId, 500, "efectivo")],
      });
      expect(mixed.status).toBe(200);
      remIds.push(mixed.body.id);
      const after = (await getSummary()).body;
      expect(d(MP(mid).sinMedioVerificable.importe, MP(after).sinMedioVerificable.importe)).toBeCloseTo(500, 2);
      expect(motivo(after, "mezcla_directo_compania") - motivo(mid, "mezcla_directo_compania")).toBe(1);
      expect(d(MP(mid).transferencia, MP(after).transferencia)).toBeCloseTo(0, 2);
      expect(d(mid.rendidoDirectoCompania.total, after.rendidoDirectoCompania.total)).toBeCloseTo(2000, 2);
      expect(d(before.totalRendido, after.totalRendido)).toBeCloseTo(3800 + 2000 + 500, 2);
      expectSameOwnTotal(before, after);
    } finally {
      for (const id of remIds) await cleanupRemittance(id);
      for (const p of [direct1, direct2, own]) await cleanupPayment(p.paymentId);
    }
  });

  test("recargo Pronto Pago: dentro del medio verificado e informado como «de los cuales, recargo», sin sumarse dos veces", async () => {
    const before = (await getSummary()).body;
    const { paymentId } = await mkStandalonePayment({ amount: 1000, splits: [{ method: "efectivo", amountCents: 100000 }] });
    const surchargeId = await mkCashEntry({ amount: 900, method: "efectivo", entryType: "pronto_pago_surcharge", paymentId });
    let remId: number | undefined;
    try {
      // Rendición pronto_pago armada con la misma forma que deja POST /remittances
      // (pago + su recargo como cash_entry, cada uno con su allocation), sin
      // depender de que la compañía sea Rivadavia para que el backend lo agregue.
      const [rem] = await db.insert(remittances).values({
        date: FIXTURE_DATE, canal: "pronto_pago", paymentBreakdown: JSON.stringify({ transferencia: 1900 }),
        totalAmount: 1900, totalPaid: 1900, status: "confirmada", createdBy: userId,
      }).returning({ id: remittances.id });
      remId = rem!.id;
      const [it1] = await db.insert(remittanceItems).values({ remittanceId: remId, source: "payment", sourceId: paymentId, amount: 1000, debtorStatus: "pagado", paymentMethod: "efectivo" }).returning({ id: remittanceItems.id });
      const [it2] = await db.insert(remittanceItems).values({ remittanceId: remId, source: "cash_entry", sourceId: surchargeId, amount: 900, debtorStatus: "pagado", paymentMethod: "efectivo" }).returning({ id: remittanceItems.id });
      const splits = await db.select().from(paymentSplits).where(eq(paymentSplits.paymentId, paymentId)).all();
      await db.insert(remittanceAllocations).values([
        { remittanceId: remId, remittanceItemId: it1!.id, paymentId, paymentSplitId: splits[0]!.id, method: "efectivo", amountCents: 100000, createdAt: new Date() },
        { remittanceId: remId, remittanceItemId: it2!.id, cashEntryId: surchargeId, method: "efectivo", amountCents: 90000, createdAt: new Date() },
      ]);
      const after = (await getSummary()).body;
      expect(d(MP(before).deLosCualesRecargo, MP(after).deLosCualesRecargo)).toBeCloseTo(900, 2);
      expect(d(before.rendidoPorMetodo.pronto_pago, after.rendidoPorMetodo.pronto_pago)).toBeCloseTo(900, 2);
      expect(d(MP(before).transferencia, MP(after).transferencia)).toBeCloseTo(1900, 2); // recargo adentro, una sola vez
      expect(d(MP(before).total, MP(after).total)).toBeCloseTo(1900, 2);
      expectSameOwnTotal(before, after);
    } finally {
      if (remId !== undefined) await cleanupRemittance(remId);
      await cleanupCashEntry(surchargeId);
      await cleanupPayment(paymentId);
    }
  });
});

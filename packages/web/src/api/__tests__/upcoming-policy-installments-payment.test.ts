/**
 * Cuotas de la PRÓXIMA póliza (ya cargada, todavía sin iniciar) en
 * "Imputar pago" y "Cobro por lote", de punta a punta y con datos ficticios:
 *  - el selector de pólizas devuelve renewedFromId y fecha de inicio, y la UI
 *    puede armar "elegida + próxima inmediata" (resolveInstallmentSourcePolicies);
 *  - GET /installments/pending-for-payment trae policyStartDate y
 *    collectabilityVia="proxima_inmediata" para identificarla;
 *  - POST /api/payments (individual) y POST /api/payment-batches (lote) la imputan;
 *  - la póliza NO cambia de estado y nunca se ofrecen ni se cobran cuotas
 *    pagadas / no exigibles / duplicadas (anuladas).
 * Corre contra la base de DATABASE_URL (file:), nunca Turso.
 */
import { test, expect, beforeAll, afterAll, describe } from "bun:test";
import app from "../index";
import { database as db } from "../database/index";
import {
  users, sessions, policies, companies, insureds, policyInstallments, payments, paymentSplits,
  paymentBatches, paymentBatchSplits, cashEntries, paymentAmountAdjustments, insuredAccountMovements,
} from "../database/schema";
import { eq, inArray } from "drizzle-orm";
import {
  parseCollectablePoliciesResponse, resolveInstallmentSourcePolicies, groupPolicySelectorOptions,
} from "../../web/lib/payment-policy-selector";
import { toInstallmentOptions, buildPendingForPaymentQuery } from "../../web/lib/collectable-installments";
import { addInstallmentToCart, buildPaymentBatchPayload, createBatchSplitRow, upcomingPolicyStartDateOf } from "../../web/lib/payment-batch-form";

const SESSION_ID = "test-session-upcoming-policy-001";
const USER_EMAIL = "test-upcoming-policy@test.local";
const PREFIX = "TEST-UPCOMING-POLICY";
// La vigente termina el 15/12/2026 y la próxima (misma numeración) ya está cargada desde el 15/12.
const T = "2026-12-03";
const NEXT_START = "2026-12-15";

let userId: number;
let companyId: number;
const policyIdsToClean: number[] = [];
const insuredIdsToClean: number[] = [];

function headers() {
  return { "x-session-id": SESSION_ID, "Content-Type": "application/json" };
}
async function req(method: string, path: string, body?: unknown) {
  const res = await app.fetch(new Request(`http://localhost${path}`, { method, headers: headers(), body: body === undefined ? undefined : JSON.stringify(body) }));
  const json = await res.json().catch(() => null);
  return { status: res.status, body: json as any };
}

async function mkInsured(label: string): Promise<number> {
  const [ins] = await db.insert(insureds).values({ name: `${PREFIX} ${label} ${Date.now()}`, createdBy: userId }).returning({ id: insureds.id });
  insuredIdsToClean.push(ins!.id);
  return ins!.id;
}
async function mkPolicy(policyNumber: string, insuredId: number, startDate: string, endDate: string, o: { status?: string; renewedFromId?: number | null } = {}) {
  const [p] = await db.insert(policies).values({
    policyNumber, type: "automotor", status: o.status ?? "activa", companyId, insuredId, startDate, endDate, createdBy: userId,
    renewedFromId: o.renewedFromId ?? null,
  }).returning({ id: policies.id });
  policyIdsToClean.push(p!.id);
  return p!.id;
}
async function mkInst(policyId: number, number: number, dueDate: string, o: Record<string, any> = {}): Promise<number> {
  const [i] = await db.insert(policyInstallments).values({ policyId, number, dueDate, amount: 1000, status: "pendiente", rendered: 0, ...o })
    .returning({ id: policyInstallments.id });
  return i!.id;
}

/** Vigente V (renovada, con cuota pendiente) → próxima N (inicia 15/12) con cuotas pendientes, pagada, no exigible y duplicada. */
async function mkScenario(label: string) {
  const insuredId = await mkInsured(label);
  const number = `${PREFIX}-${label}-${Date.now()}`; // renovación con el MISMO número: se distingue por fecha de inicio
  const V = await mkPolicy(number, insuredId, "2026-06-15", "2026-12-15", { status: "renovada" });
  const N = await mkPolicy(number, insuredId, NEXT_START, "2027-06-15", { status: "activa", renewedFromId: V });
  const inst = {
    vigente: await mkInst(V, 6, "2026-11-15"),
    proxima1: await mkInst(N, 1, "2026-12-15"),
    proxima2: await mkInst(N, 2, "2027-01-15"),
    proximaPagada: await mkInst(N, 3, "2027-02-15", { status: "pagada" }),
    proximaNoExigible: await mkInst(N, 4, "2027-03-15", { status: "no_exigible" }),
    proximaDuplicada: await mkInst(N, 5, "2027-04-15", { status: "duplicada" }),
  };
  return { insuredId, number, V, N, inst };
}

async function policyStatus(id: number) {
  return (await db.select({ status: policies.status, startDate: policies.startDate, endDate: policies.endDate }).from(policies).where(eq(policies.id, id)).get())!;
}

beforeAll(async () => {
  const prev = await db.select({ id: users.id }).from(users).where(eq(users.email, USER_EMAIL)).get();
  if (prev) throw new Error(`Residuo de una corrida anterior (usuario ${USER_EMAIL}) — limpiar la base de test antes de correr.`);
  const [u] = await db.insert(users).values({ name: "Test Upcoming Policy", email: USER_EMAIL, password: "x", role: "admin", active: 1 }).returning({ id: users.id });
  userId = u!.id;
  await db.insert(sessions).values({ id: SESSION_ID, userId, expiresAt: new Date(Date.now() + 86400000) });
  const [co] = await db.insert(companies).values({ name: `${PREFIX} Co ${Date.now()}` }).returning({ id: companies.id });
  companyId = co!.id;
});

afterAll(async () => {
  const batchIds = (await db.select({ id: paymentBatches.id }).from(paymentBatches).where(eq(paymentBatches.createdBy, userId)).all()).map((b) => b.id);
  const payIds = (await db.select({ id: payments.id }).from(payments).where(eq(payments.createdBy, userId)).all()).map((p) => p.id);
  if (payIds.length) await db.delete(cashEntries).where(inArray(cashEntries.paymentId, payIds));
  await db.delete(paymentAmountAdjustments).where(eq(paymentAmountAdjustments.createdBy, userId));
  await db.delete(insuredAccountMovements).where(eq(insuredAccountMovements.createdBy, userId));
  if (payIds.length) {
    await db.delete(paymentSplits).where(inArray(paymentSplits.paymentId, payIds));
    await db.delete(payments).where(inArray(payments.id, payIds));
  }
  if (batchIds.length) {
    await db.delete(paymentBatchSplits).where(inArray(paymentBatchSplits.batchId, batchIds));
    await db.delete(paymentBatches).where(inArray(paymentBatches.id, batchIds));
  }
  if (policyIdsToClean.length) {
    await db.delete(policyInstallments).where(inArray(policyInstallments.policyId, policyIdsToClean));
    for (const id of [...policyIdsToClean].reverse()) await db.delete(policies).where(eq(policies.id, id));
  }
  if (insuredIdsToClean.length) await db.delete(insureds).where(inArray(insureds.id, insuredIdsToClean));
  await db.delete(companies).where(eq(companies.id, companyId));
  await db.delete(sessions).where(eq(sessions.userId, userId));
  await db.delete(users).where(eq(users.id, userId));
  const left = await db.select({ id: policies.id }).from(policies).where(eq(policies.createdBy, userId)).all();
  if (left.length) throw new Error(`upcoming-policy-installments-payment.test.ts dejó ${left.length} pólizas sin limpiar.`);
});

describe("Imputar pago individual — cuotas de la próxima póliza", () => {
  test("elegida la vigente, se ofrecen también las pendientes de la próxima (con fecha de inicio) y el servidor imputa", async () => {
    const s = await mkScenario("IND");
    const statusBefore = await policyStatus(s.N);
    const statusBeforeV = await policyStatus(s.V);

    // 1. Selector de pólizas (lo mismo que pide el modal).
    const sel = await req("GET", `/api/policies/collectable-for-payment?paymentDate=${T}`);
    expect(sel.status).toBe(200);
    const options = parseCollectablePoliciesResponse(sel.body)!;
    const optN = options.find((o) => o.policy.id === s.N)!;
    expect(optN.via).toBe("proxima_inmediata");
    expect(optN.policy.renewedFromId).toBe(s.V);
    expect(optN.policy.startDate).toBe(NEXT_START);
    const entries = groupPolicySelectorOptions(options, s.number);
    expect(entries.find((e) => e.option.policy.id === s.N)!.badges).toContain("Próxima — inicia 15/12/2026");

    // 2. Eligiendo la VIGENTE, la UI pide cuotas de la vigente y de su próxima.
    const sources = resolveInstallmentSourcePolicies(String(s.V), options);
    expect(sources.map((x) => [x.policyId, x.upcoming, x.startDate])).toEqual([[s.V, false, "2026-06-15"], [s.N, true, NEXT_START]]);
    // Simétrico: elegir una cuota de la próxima pasa el pago a N y la lista no cambia.
    expect(resolveInstallmentSourcePolicies(String(s.N), options).map((x) => x.policyId)).toEqual([s.V, s.N]);

    const rows = (await Promise.all(sources.map(async (src) => {
      const r = await req("GET", buildPendingForPaymentQuery({ policyId: src.policyId, paymentDate: T }));
      expect(r.status).toBe(200);
      return r.body as any[];
    }))).flat();
    const listed = toInstallmentOptions(rows);
    expect(listed.map((o) => o.id).sort((a, b) => a - b)).toEqual([s.inst.vigente, s.inst.proxima1, s.inst.proxima2].sort((a, b) => a - b));
    // Nunca pagadas, no exigibles ni duplicadas.
    for (const id of [s.inst.proximaPagada, s.inst.proximaNoExigible, s.inst.proximaDuplicada]) expect(listed.some((o) => o.id === id)).toBe(false);
    const chosen = listed.find((o) => o.id === s.inst.proxima1)!;
    expect(chosen.policyId).toBe(s.N);

    // 3. Mismo body que arma el modal al elegir la cuota de la próxima: policyId = póliza de la cuota.
    const ok = await req("POST", "/api/payments", {
      policyId: chosen.policyId, installmentId: chosen.id, amount: chosen.amount,
      splits: [{ method: "efectivo", amount: chosen.amount }], paymentDate: T, status: "confirmado",
    });
    expect(ok.status).toBe(201);
    const inst = await db.select({ status: policyInstallments.status }).from(policyInstallments).where(eq(policyInstallments.id, s.inst.proxima1)).get();
    expect(inst!.status).toBe("pagada");

    // 4. La cuota ya pagada deja de ofrecerse; las demás pendientes siguen.
    const after = (await req("GET", `/api/installments/pending-for-payment?policyId=${s.N}&paymentDate=${T}`)).body as any[];
    expect(after.map((r) => r.installmentId)).toEqual([s.inst.proxima2]);

    // 5. El estado y las fechas de ninguna póliza cambian.
    expect(await policyStatus(s.N)).toEqual(statusBefore);
    expect(await policyStatus(s.V)).toEqual(statusBeforeV);
  });

  test("el servidor sigue rechazando cuotas pagadas / no exigibles / duplicadas de la próxima, y una cuota imputada a otra póliza", async () => {
    const s = await mkScenario("IND-REJ");
    const body = (policyId: number, installmentId: number) => ({
      policyId, installmentId, amount: 1000, splits: [{ method: "efectivo", amount: 1000 }], paymentDate: T, status: "confirmado",
    });
    for (const id of [s.inst.proximaPagada, s.inst.proximaNoExigible, s.inst.proximaDuplicada]) {
      const r = await req("POST", "/api/payments", body(s.N, id));
      expect([400, 409]).toContain(r.status); // rechazada (409 = la cuota no está en estado cobrable)
    }
    // Por eso el modal cambia policyId a la póliza de la cuota: V + cuota de N se rechaza.
    const mismatch = await req("POST", "/api/payments", body(s.V, s.inst.proxima1));
    expect(mismatch.status).toBe(400);
    const paid = await db.select({ id: payments.id }).from(payments)
      .where(inArray(payments.installmentId, [s.inst.proximaPagada, s.inst.proximaNoExigible, s.inst.proximaDuplicada, s.inst.proxima1])).all();
    expect(paid).toEqual([]);
  });
});

describe("Cobro por lote — cuotas de la próxima póliza", () => {
  test("la búsqueda las identifica con su fecha de inicio y el lote las imputa junto con la vigente", async () => {
    const s = await mkScenario("LOTE");
    const statusBefore = await policyStatus(s.N);

    // Búsqueda del tab por número de póliza (con fecha fija para no depender del día real).
    {
      const r = await req("GET", `/api/installments/pending-for-payment?search=${encodeURIComponent(s.number)}&paymentDate=${T}`);
      expect(r.status).toBe(200);
      const rows = r.body as any[];
      const ids = rows.map((x) => x.installmentId);
      expect(ids.sort((a, b) => a - b)).toEqual([s.inst.vigente, s.inst.proxima1, s.inst.proxima2].sort((a, b) => a - b));
      const nRow = rows.find((x) => x.installmentId === s.inst.proxima1);
      expect(nRow.collectabilityVia).toBe("proxima_inmediata");
      expect(nRow.policyStartDate).toBe(NEXT_START);
      expect(upcomingPolicyStartDateOf(nRow)).toBe(NEXT_START);
      expect(upcomingPolicyStartDateOf(rows.find((x) => x.installmentId === s.inst.vigente))).toBeNull();
    }

    // Carrito → payload real del lote (mismas funciones que la UI).
    const rows = (await req("GET", `/api/installments/pending-for-payment?search=${encodeURIComponent(s.number)}&paymentDate=${T}`)).body as any[];
    let cart: any[] = [];
    for (const row of rows) {
      const r = addInstallmentToCart(cart, row);
      expect(r.error).toBeNull();
      cart = r.cart;
    }
    expect(cart.find((c) => c.installmentId === s.inst.proxima1).upcomingPolicyStartDate).toBe(NEXT_START);
    expect("upcomingPolicyStartDate" in cart.find((c) => c.installmentId === s.inst.vigente)).toBe(false);
    const payload = buildPaymentBatchPayload({ paymentDate: T, cart, splits: [createBatchSplitRow("efectivo", "3000")] });
    const created = await req("POST", "/api/payment-batches", payload);
    expect(created.status).toBe(201);
    const children = await db.select({ installmentId: payments.installmentId, policyId: payments.policyId }).from(payments)
      .where(eq(payments.batchId, created.body.id)).all();
    expect(children.map((c) => c.installmentId).sort((a, b) => a! - b!)).toEqual([s.inst.vigente, s.inst.proxima1, s.inst.proxima2].sort((a, b) => a - b));
    expect(children.find((c) => c.installmentId === s.inst.proxima1)!.policyId).toBe(s.N);

    expect(await policyStatus(s.N)).toEqual(statusBefore);
    expect((await req("GET", `/api/installments/pending-for-payment?search=${encodeURIComponent(s.number)}&paymentDate=${T}`)).body).toEqual([]);
  });

  test("el lote rechaza cuotas pagadas / no exigibles / duplicadas de la próxima", async () => {
    const s = await mkScenario("LOTE-REJ");
    for (const id of [s.inst.proximaPagada, s.inst.proximaNoExigible, s.inst.proximaDuplicada]) {
      const r = await req("POST", "/api/payment-batches", { paymentDate: T, items: [{ installmentId: id }], splits: [{ method: "efectivo", amount: 1000 }] });
      expect([400, 409]).toContain(r.status);
    }
    const paid = await db.select({ id: payments.id }).from(payments)
      .where(inArray(payments.installmentId, [s.inst.proximaPagada, s.inst.proximaNoExigible, s.inst.proximaDuplicada])).all();
    expect(paid).toEqual([]);
  });
});

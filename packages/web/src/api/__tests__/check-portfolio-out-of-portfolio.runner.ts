/**
 * Runner de PROCESO HIJO para check-portfolio-out-of-portfolio.test.ts —
 * acción masiva "Marcar como fuera de cartera" (Caja → Cartera de cheques →
 * A verificar, migración 0039).
 *
 * `app`/`database` se importan por primera vez en este proceso, apuntando a
 * una SQLite descartable creada acá con el bootstrap del repo
 * (support/disposable-db.ts: migraciones .sql — incluida la 0039 — + tablas
 * previas + aplicadores 0035-0038). Nunca dev.db ni Turso. Datos sintéticos
 * (prefijo TEST-FUERA).
 *
 * "Histórico" = cheque creado por la API y después alcanzado por el MISMO
 * backfill de la 0038, como los cheques que ya existían en producción.
 *
 * No matchea *.test.ts: solo lo lanza el wrapper vía Bun.spawn. Imprime
 * "RESULT_JSON:{...}" y termina con exit 0 solo si todo pasó.
 */
import { mkdtempSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { buildDisposableSchema } from "./support/disposable-db";

const SESSION_ID = "test-session-out-of-portfolio-001";
const SESSION_ID_NON_ADMIN = "test-session-out-of-portfolio-002";
const PREFIX = "TEST-FUERA";
const DATE = "2028-03-01";

const tmpDir = mkdtempSync(join(tmpdir(), "check-out-of-portfolio-"));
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
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`${label}: esperado ${JSON.stringify(expected)}, obtuve ${JSON.stringify(actual)}`);
  }
}
function assertTrue(cond: boolean, label: string): void {
  if (!cond) throw new Error(`${label}: esperado true`);
}

async function main(): Promise<void> {
  await buildDisposableSchema(dbPath);

  const { default: app } = await import("../index");
  const { database: db } = await import("../database/index");
  const schema = await import("../database/schema");
  const { eq, inArray } = await import("drizzle-orm");
  const { MIGRATION_0038_BACKFILL_SQL } = await import("../../lib/migrations/apply-0038-received-checks-custody");

  const [admin] = await db.insert(schema.users).values({
    name: "QA Fuera Admin", email: "test-fuera-admin@test.local", password: "hashed-dummy", role: "admin", active: 1,
  }).returning({ id: schema.users.id });
  const [staff] = await db.insert(schema.users).values({
    name: "QA Fuera Staff", email: "test-fuera-staff@test.local", password: "hashed-dummy", role: "user", active: 1,
  }).returning({ id: schema.users.id });
  const adminId = admin!.id;
  await db.insert(schema.sessions).values({ id: SESSION_ID, userId: adminId, expiresAt: new Date(Date.now() + 86400000) });
  await db.insert(schema.sessions).values({ id: SESSION_ID_NON_ADMIN, userId: staff!.id, expiresAt: new Date(Date.now() + 86400000) });

  const [co] = await db.insert(schema.companies).values({ name: `${PREFIX} Compañía` }).returning({ id: schema.companies.id, name: schema.companies.name });
  const company = co!;

  let seq = 0;
  async function call(method: string, path: string, body?: unknown, session = SESSION_ID) {
    const res = await app.fetch(new Request(`http://localhost/api${path}`, {
      method, headers: { "x-session-id": session, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    }));
    const text = await res.text();
    let json: any = null;
    try { json = JSON.parse(text); } catch { json = text; }
    return { status: res.status, body: json };
  }
  let chequeSeq = 0;
  const cheque = (amount: number) => ({
    checkNumber: `${PREFIX}-CH-${++chequeSeq}`, bankName: `${PREFIX} Banco`, dueDate: `2028-04-${String(10 + (chequeSeq % 18)).padStart(2, "0")}`,
    amount, drawerName: `${PREFIX} Librador`,
  });
  async function batchWithCheque(amount: number): Promise<{ batchId: number; checkId: number }> {
    const [ins] = await db.insert(schema.insureds).values({ name: `${PREFIX} Asegurado ${++seq}`, createdBy: adminId }).returning({ id: schema.insureds.id });
    const [p] = await db.insert(schema.policies).values({
      policyNumber: `${PREFIX}-${++seq}`, type: "automotor", status: "activa",
      companyId: company.id, insuredId: ins!.id, startDate: "2028-01-01", endDate: "2028-12-31", isRebilling: 0, createdBy: adminId,
    }).returning({ id: schema.policies.id });
    const [inst] = await db.insert(schema.policyInstallments).values({
      policyId: p!.id, number: 1, dueDate: DATE, amount, status: "pendiente", rendered: 0,
    }).returning({ id: schema.policyInstallments.id });
    const r = await call("POST", "/payment-batches", {
      paymentDate: DATE, items: [{ source: "installment", installmentId: inst!.id }],
      splits: [{ method: "cheque", amount, checks: [cheque(amount)] }],
    });
    if (r.status !== 201) throw new Error(`POST /payment-batches -> ${r.status} ${JSON.stringify(r.body)}`);
    const splits = await db.select().from(schema.paymentBatchSplits).where(eq(schema.paymentBatchSplits.batchId, r.body.id)).all();
    const [chk] = await db.select().from(schema.receivedChecks).where(inArray(schema.receivedChecks.batchSplitId, splits.map((s: any) => s.id))).all();
    return { batchId: r.body.id, checkId: chk!.id };
  }
  async function payment(amount: number, method: "efectivo" | "cheque"): Promise<{ paymentId: number; checkId: number | null }> {
    const r = await call("POST", "/payments", {
      manualPayer: `${PREFIX} Pagador ${++seq}`, manualPolicyNumber: `${PREFIX}-M${seq}`, manualCompany: company.name,
      amount, paymentDate: DATE, splits: [method === "cheque" ? { method, amount, checks: [cheque(amount)] } : { method, amount }],
    });
    if (r.status !== 201) throw new Error(`POST /payments -> ${r.status} ${JSON.stringify(r.body)}`);
    let checkId: number | null = null;
    if (method === "cheque") {
      const splits = await db.select().from(schema.paymentSplits).where(eq(schema.paymentSplits.paymentId, r.body.id)).all();
      checkId = (await db.select().from(schema.receivedChecks).where(inArray(schema.receivedChecks.paymentSplitId, splits.map((s: any) => s.id))).all())[0]!.id;
    }
    return { paymentId: r.body.id, checkId };
  }
  async function portfolio() {
    const r = await call("GET", "/cash/check-portfolio");
    if (r.status !== 200) throw new Error(`GET /cash/check-portfolio -> ${r.status} ${JSON.stringify(r.body)}`);
    return r.body as { enCartera: any[]; aVerificar: any[]; utilizados: any[]; fueraDeCartera: any[]; totals: any };
  }
  const groupOf = (p: Awaited<ReturnType<typeof portfolio>>, id: number) =>
    p.enCartera.some((r) => r.id === id) ? "en_cartera"
      : p.aVerificar.some((r) => r.id === id) ? "a_verificar"
      : p.utilizados.some((r) => r.id === id) ? "utilizado"
      : p.fueraDeCartera.some((r) => r.id === id) ? "fuera_de_cartera" : null;
  const checkRow = async (id: number) => db.select().from(schema.receivedChecks).where(eq(schema.receivedChecks.id, id)).get() as Promise<any>;
  async function available() {
    const r = await call("GET", "/remittances/available-checks");
    if (r.status !== 200) throw new Error(`GET /remittances/available-checks -> ${r.status}`);
    return (r.body as any[]).map((x) => x.id as number);
  }
  /** Foto de lo que la acción NO debe tocar: Caja, entregas, rendiciones, cobros. */
  async function sideEffectsSnapshot() {
    const summary = await call("GET", "/cash/summary");
    if (summary.status !== 200) throw new Error(`GET /cash/summary -> ${summary.status}`);
    return {
      caja: JSON.stringify(summary.body.cartera),
      cashEntries: (await db.select().from(schema.cashEntries).all()).length,
      deliveries: (await db.select().from(schema.checkDeliveries).all()).length,
      remittances: (await db.select().from(schema.remittances).all()).length,
      payments: (await db.select().from(schema.payments).all()).length,
    };
  }
  const mark = (checkIds: unknown[], expectedCount: unknown = checkIds.length, session = SESSION_ID) =>
    call("POST", "/cash/check-portfolio/mark-out-of-portfolio", { checkIds, expectedCount }, session);

  // ─── Datos "históricos": existen antes del backfill de la 0038 ──
  const histA = await batchWithCheque(11000);
  const histB = await payment(12000, "cheque");
  const histC = await batchWithCheque(13000);
  const histD = await payment(14000, "cheque");
  const histE = await batchWithCheque(15000);
  const histF = await batchWithCheque(16000);
  const histG = await batchWithCheque(17000);
  const histH = await batchWithCheque(18000);
  const histLegacyCancelled = await batchWithCheque(19000);
  const histDelivered = await payment(20000, "cheque");
  const histToCancel = await batchWithCheque(21000);
  // Para F13 (UPDATE parcial → rollback): dos históricos comunes y uno de cobro anulado legacy.
  const histI = await batchWithCheque(22000);
  const histJ = await payment(23000, "cheque");
  const histLegacy2 = await batchWithCheque(24000);
  // Dato legacy anterior a 0028: lote anulado pero el cheque quedó 'en_cartera'.
  await db.update(schema.paymentBatches).set({ status: "anulado" }).where(inArray(schema.paymentBatches.id, [histLegacyCancelled.batchId, histLegacy2.batchId]));
  // Un cheque que ya figuraba entregado.
  await db.update(schema.receivedChecks).set({ status: "entregado_compania", deliveredAt: new Date() }).where(eq(schema.receivedChecks.id, histDelivered.checkId!));

  // Backfill real de la migración 0038 sobre esos datos.
  await db.run(MIGRATION_0038_BACKFILL_SQL as any);

  // ─── Cheques nuevos (después de la 0038) ──
  const fresh = await batchWithCheque(30000);

  await check("F1. un admin marca dos históricos A verificar: pasan a Fuera de cartera (histórico) con quién y cuándo", async () => {
    const p0 = await portfolio();
    assertEqual(groupOf(p0, histA.checkId), "a_verificar", "A antes");
    assertEqual(p0.aVerificar.find((r) => r.id === histA.checkId).canMarkOutOfPortfolio, true, "A elegible");
    assertEqual(p0.enCartera.find((r) => r.id === fresh.checkId).canMarkOutOfPortfolio, false, "nuevo no elegible");
    const r = await mark([histA.checkId, histB.checkId!]);
    assertEqual(r.status, 200, `marcar (${JSON.stringify(r.body)})`);
    assertEqual(r.body.moved, 2, "movidos");
    const p = await portfolio();
    assertEqual(groupOf(p, histA.checkId), "fuera_de_cartera", "A");
    assertEqual(groupOf(p, histB.checkId!), "fuera_de_cartera", "B");
    const item = p.fueraDeCartera.find((x) => x.id === histA.checkId);
    assertEqual(item.outOfPortfolioByName, "QA Fuera Admin", "quién");
    assertTrue(item.outOfPortfolioAt != null, "cuándo");
    assertEqual(item.canMarkOutOfPortfolio, false, "no se vuelve a marcar");
    assertEqual(item.canConfirmCustody, false, "no se confirma");
    assertEqual(p.totals.fueraDeCartera, { count: 2, amountCents: (11000 + 12000) * 100 }, "total Fuera de cartera");
  });

  await check("F2. no se marcan como entregados ni cobrados: status 'en_cartera' y custodia 'pendiente' sin cambios", async () => {
    for (const id of [histA.checkId, histB.checkId!]) {
      const row = await checkRow(id);
      assertEqual(row.status, "en_cartera", `status ${id}`);
      assertEqual(row.custodyVerification, "pendiente", `custodia ${id}`);
      assertEqual(row.deliveredAt, null, `deliveredAt ${id}`);
      assertEqual(row.clearedAt, null, `clearedAt ${id}`);
      assertEqual(row.outOfPortfolioBy, adminId, `out_of_portfolio_by ${id}`);
    }
  });

  await check("F3. sin entregas, rendiciones, cobros ni movimientos de Caja", async () => {
    const before = await sideEffectsSnapshot();
    const r = await mark([histE.checkId]);
    assertEqual(r.status, 200, `marcar E (${JSON.stringify(r.body)})`);
    const after = await sideEffectsSnapshot();
    assertEqual(after, before, "Caja / entregas / rendiciones / cobros");
  });

  await check("F4. los marcados no aparecen en el selector de Rendiciones y una rendición con uno de ellos se rechaza", async () => {
    const ids = await available();
    for (const id of [histA.checkId, histB.checkId!, histE.checkId]) assertTrue(!ids.includes(id), `cheque ${id} fuera del selector`);
    assertTrue(ids.includes(fresh.checkId), "el cheque nuevo sigue disponible");
    const pay = await payment(11000, "efectivo");
    const remBefore = (await db.select().from(schema.remittances).all()).length;
    const rem = await call("POST", "/remittances", {
      date: DATE, canal: "directo", paymentBreakdown: { cheque: 11000 },
      deliveredCheckIds: [histA.checkId], deliveryCompanyId: company.id,
      items: [{ source: "payment", sourceId: pay.paymentId, amount: 11000, paymentMethod: "transferencia", debtorStatus: "pagado", clientName: "x", policyNumber: "x", companyName: company.name }],
    });
    assertTrue(rem.status >= 400 && rem.status < 500, `rendición rechazada (${rem.status} ${JSON.stringify(rem.body)})`);
    assertTrue(String(rem.body?.error ?? "").includes("fuera de cartera"), `motivo (${JSON.stringify(rem.body)})`);
    assertEqual((await db.select().from(schema.remittances).all()).length, remBefore, "sin rendición nueva");
    assertEqual((await checkRow(histA.checkId)).status, "en_cartera", "el cheque no se entregó");
  });

  await check("F5. todo o nada: si uno de los elegidos ya no está pendiente se rechaza toda la operación sin marcar ninguno", async () => {
    // D se confirma en la oficina "mientras tanto".
    const conf = await call("POST", `/cash/check-portfolio/${histD.checkId}/confirm-custody`, {});
    assertEqual(conf.status, 200, "confirmar D");
    const r = await mark([histC.checkId, histD.checkId!]);
    assertEqual(r.status, 409, `rechazo (${JSON.stringify(r.body)})`);
    assertEqual(r.body.code, "CHECKS_NO_LONGER_PENDING", "código");
    assertEqual(r.body.changedIds, [histD.checkId], "cuál cambió");
    assertEqual((await checkRow(histC.checkId)).outOfPortfolioAt, null, "C sin marcar");
    assertEqual(groupOf(await portfolio(), histC.checkId), "a_verificar", "C sigue A verificar");
  });

  await check("F6. rechaza (409) nuevos, verificados, usados, anulados, ya marcados e inexistentes, sin escribir", async () => {
    const cancel = await call("POST", `/payment-batches/${histToCancel.batchId}/cancel`, { confirm: true, reason: null });
    assertEqual(cancel.status, 200, "anular cobro");
    const cases: Array<[string, number]> = [
      ["nuevo", fresh.checkId], ["verificado", histD.checkId!], ["entregado", histDelivered.checkId!],
      ["anulado", histToCancel.checkId], ["ya marcado", histA.checkId], ["inexistente", 999999],
    ];
    for (const [label, id] of cases) {
      const r = await mark([histF.checkId, id]);
      assertEqual(r.status, 409, `${label} (${JSON.stringify(r.body)})`);
      assertEqual(r.body.changedIds, [id], `${label}: changedIds`);
    }
    assertEqual((await checkRow(histF.checkId)).outOfPortfolioAt, null, "F nunca se marcó");
    assertEqual((await checkRow(fresh.checkId)).outOfPortfolioAt, null, "el nuevo nunca se marcó");
  });

  await check("F7. histórico con cobro anulado legacy (A verificar) también se puede marcar", async () => {
    const p = await portfolio();
    const it = p.aVerificar.find((r) => r.id === histLegacyCancelled.checkId);
    assertEqual(it.originCancelled, true, "cobro anulado");
    assertEqual(it.canMarkOutOfPortfolio, true, "elegible");
    const r = await mark([histLegacyCancelled.checkId]);
    assertEqual(r.status, 200, `marcar (${JSON.stringify(r.body)})`);
    assertEqual(groupOf(await portfolio(), histLegacyCancelled.checkId), "fuera_de_cartera", "grupo");
  });

  await check("F8. pedidos inválidos → 400 sin escribir (vacío, repetidos, ids inválidos, cantidad confirmada distinta)", async () => {
    assertEqual((await mark([])).status, 400, "vacío");
    assertEqual((await call("POST", "/cash/check-portfolio/mark-out-of-portfolio", {})).status, 400, "sin checkIds");
    assertEqual((await mark([histF.checkId, histF.checkId])).status, 400, "repetido");
    assertEqual((await mark(["abc"])).status, 400, "no numérico");
    assertEqual((await mark([-3])).status, 400, "negativo");
    const mismatch = await mark([histF.checkId], 2);
    assertEqual(mismatch.status, 400, "expectedCount distinto");
    assertEqual(mismatch.body.code, "COUNT_MISMATCH", "código");
    assertEqual((await checkRow(histF.checkId)).outOfPortfolioAt, null, "F sin marcar");
  });

  await check("F9. solo administradores: usuario común 403 y sin sesión 401, sin cambios", async () => {
    assertEqual((await mark([histF.checkId], 1, SESSION_ID_NON_ADMIN)).status, 403, "no admin");
    assertEqual((await mark([histF.checkId], 1, "sesion-inexistente")).status, 401, "sin sesión");
    assertEqual((await checkRow(histF.checkId)).outOfPortfolioAt, null, "F sin marcar");
  });

  await check("F10. dos pedidos simultáneos que se superponen: uno pasa y el otro se rechaza completo", async () => {
    const [r1, r2] = await Promise.all([mark([histF.checkId, histG.checkId]), mark([histG.checkId, histH.checkId])]);
    const statuses = [r1.status, r2.status].sort();
    assertEqual(statuses, [200, 409], `estados (${JSON.stringify([r1.body, r2.body])})`);
    const loser = r1.status === 409 ? [histG.checkId, histH.checkId] : [histF.checkId, histG.checkId];
    const winner = r1.status === 200 ? [histF.checkId, histG.checkId] : [histG.checkId, histH.checkId];
    const onlyLoser = loser.filter((id) => !winner.includes(id));
    for (const id of winner) assertTrue((await checkRow(id)).outOfPortfolioAt != null, `ganador ${id} marcado`);
    for (const id of onlyLoser) assertEqual((await checkRow(id)).outOfPortfolioAt, null, `perdedor ${id} sin marcar`);
  });

  await check("F11. un marcado ya no se confirma en la oficina; cheques nuevos siguen igual (En cartera y entregables)", async () => {
    const markedBefore = await checkRow(histA.checkId);
    // Llamada directa al servidor, también para un marcado de cobro anulado legacy.
    for (const id of [histA.checkId, histLegacyCancelled.checkId]) {
      const r = await call("POST", `/cash/check-portfolio/${id}/confirm-custody`, {});
      assertEqual(r.status, 409, `confirmar marcado ${id}`);
      assertTrue(["CHECK_NOT_PENDING_VERIFICATION", "CHECK_ORIGIN_CANCELLED"].includes(r.body.code), `código ${id} (${JSON.stringify(r.body)})`);
      assertEqual((await checkRow(id)).custodyVerification, "pendiente", `custodia sin cambios ${id}`);
      assertEqual((await checkRow(id)).custodyVerifiedAt, null, `sin verificado_at ${id}`);
    }
    assertEqual((await call("POST", `/cash/check-portfolio/${histA.checkId}/confirm-custody`, {})).body.code, "CHECK_NOT_PENDING_VERIFICATION", "código del marcado común");
    const markedAfter = await checkRow(histA.checkId);
    assertEqual(String(markedAfter.outOfPortfolioAt), String(markedBefore.outOfPortfolioAt), "la marca no cambia");
    const pAfterConfirm = await portfolio();
    assertEqual(groupOf(pAfterConfirm, histA.checkId), "fuera_de_cartera", "sigue Fuera de cartera");
    assertEqual(groupOf(pAfterConfirm, histLegacyCancelled.checkId), "fuera_de_cartera", "el legacy sigue Fuera de cartera");
    const newer = await payment(9000, "cheque");
    const p = await portfolio();
    assertEqual(groupOf(p, newer.checkId!), "en_cartera", "cheque recibido ahora");
    assertEqual((await checkRow(newer.checkId!)).custodyVerification, null, "sin verificación pendiente");
    assertTrue((await available()).includes(newer.checkId!), "disponible en Rendiciones");
  });

  await check("F12. cada cheque aparece en un solo grupo y los totales cuadran con las filas", async () => {
    const p = await portfolio();
    const all = [...p.enCartera, ...p.aVerificar, ...p.utilizados, ...p.fueraDeCartera].map((r) => r.id);
    assertEqual(new Set(all).size, all.length, "sin repetidos entre grupos");
    for (const key of ["enCartera", "aVerificar", "utilizados", "fueraDeCartera"] as const) {
      const rows = (p as any)[key] as any[];
      assertEqual(p.totals[key], { count: rows.length, amountCents: rows.reduce((s, r) => s + r.amountCents, 0) }, `${key}: totales`);
    }
    const active = await db.select().from(schema.receivedChecks).where(inArray(schema.receivedChecks.status, ["en_cartera", "entregado_compania"])).all();
    assertEqual(all.length, active.length, "todos los no anulados están listados");
  });

  await check("F13. si el UPDATE marca menos cheques de los pedidos, se revierte todo: ninguno marcado, sin Caja ni entregas", async () => {
    const ids = [histI.checkId, histJ.checkId!, histLegacy2.checkId];
    const p0 = await portfolio();
    for (const id of ids) assertEqual(p0.aVerificar.find((r) => r.id === id)?.canMarkOutOfPortfolio, true, `elegible antes ${id}`);
    assertEqual(p0.aVerificar.find((r) => r.id === histLegacy2.checkId).originCancelled, true, "incluye un histórico de cobro anulado legacy");
    const before = await sideEffectsSnapshot();
    // Trigger SOLO en la base descartable: la escritura de histJ se ignora en
    // silencio, así la verificación previa pasa pero el UPDATE devuelve 2 de 3.
    await db.run(`CREATE TRIGGER test_skip_out_of_portfolio BEFORE UPDATE OF out_of_portfolio_at ON received_checks
      WHEN NEW.id = ${histJ.checkId} AND NEW.out_of_portfolio_at IS NOT NULL BEGIN SELECT RAISE(IGNORE); END` as any);
    let r: Awaited<ReturnType<typeof call>>;
    try {
      r = await mark(ids);
    } finally {
      await db.run("DROP TRIGGER IF EXISTS test_skip_out_of_portfolio" as any);
    }
    assertEqual(r!.status, 409, `rechazo (${JSON.stringify(r!.body)})`);
    assertEqual(r!.body.code, "CHECKS_NO_LONGER_PENDING", "código");
    assertEqual(r!.body.changedIds, [histJ.checkId], "el que no se actualizó");
    // Rollback completo: tampoco quedaron marcados los dos que el UPDATE sí había alcanzado.
    for (const id of ids) {
      const row = await checkRow(id);
      assertEqual(row.outOfPortfolioAt, null, `out_of_portfolio_at ${id}`);
      assertEqual(row.outOfPortfolioBy, null, `out_of_portfolio_by ${id}`);
      assertEqual(row.status, "en_cartera", `status ${id}`);
      assertEqual(row.custodyVerification, "pendiente", `custodia ${id}`);
    }
    const p1 = await portfolio();
    for (const id of ids) assertEqual(groupOf(p1, id), "a_verificar", `sigue A verificar ${id}`);
    assertEqual(await sideEffectsSnapshot(), before, "sin movimientos de Caja, entregas, rendiciones ni cobros");
    // Control: sin el trigger, la misma operación pasa completa (incluido el legacy).
    const ok = await mark(ids);
    assertEqual(ok.status, 200, `reintento sin trigger (${JSON.stringify(ok.body)})`);
    assertEqual(ok.body.moved, 3, "movidos");
    const p2 = await portfolio();
    for (const id of ids) assertEqual(groupOf(p2, id), "fuera_de_cartera", `marcado ${id}`);
    assertEqual(await sideEffectsSnapshot(), before, "tampoco al marcar de verdad");
  });
}

main()
  .catch((e) => results.push({ name: "setup", pass: false, message: String(e?.stack ?? e) }))
  .finally(() => {
    console.log(`RESULT_JSON:${JSON.stringify({ results })}`);
    process.exit(results.length > 0 && results.every((r) => r.pass) ? 0 : 1);
  });

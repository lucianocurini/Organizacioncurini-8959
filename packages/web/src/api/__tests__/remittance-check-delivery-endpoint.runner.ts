/**
 * Runner de PROCESO HIJO para remittance-check-delivery-endpoint.test.ts —
 * entrega de cheques de cartera al rendir (Etapa 2, bloque 2 — Migración 0038).
 *
 * Mismo aislamiento que check-portfolio-endpoint.runner.ts: SQLite
 * descartable en el directorio temporal con el esquema real (migraciones .sql
 * + aplicadores 0035-0038). Nunca dev.db ni Turso. Datos sintéticos
 * (prefijo TEST-REN). Imprime "RESULT_JSON:{...}" y sale con 0 solo si todo pasó.
 */
import { Database } from "bun:sqlite";
import { mkdtempSync, readFileSync, readdirSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

const SESSION_ID = "test-session-remittance-checks-001";
const SESSION_ID_NON_ADMIN = "test-session-remittance-checks-002";
const PREFIX = "TEST-REN";
const DATE = "2028-05-02";

const tmpDir = mkdtempSync(join(tmpdir(), "remittance-checks-"));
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

async function buildDisposableSchema(path: string): Promise<void> {
  const { applyMigration0035TraceableDuplicateInvalidation } = await import("../../lib/migrations/apply-0035-traceable-duplicate-invalidation");
  const { applyMigration0036AccountHolderFunding } = await import("../../lib/migrations/apply-0036-account-holder-funding");
  const { applyMigration0037CashPeriodPaymentChildren } = await import("../../lib/migrations/apply-0037-cash-period-payment-children");
  const { applyMigration0038ReceivedChecksCustody } = await import("../../lib/migrations/apply-0038-received-checks-custody");
  const sqlite = new Database(path);
  try {
    sqlite.run("PRAGMA foreign_keys=ON");
    sqlite.run(`CREATE TABLE policy_installments (
      id integer PRIMARY KEY AUTOINCREMENT NOT NULL, policy_id integer NOT NULL, number integer NOT NULL,
      due_date text NOT NULL, amount real NOT NULL, status text NOT NULL DEFAULT 'pendiente', notes text, created_at integer,
      FOREIGN KEY (policy_id) REFERENCES policies(id) ON UPDATE no action ON DELETE no action
    )`);
    sqlite.run(`CREATE TABLE task_templates (
      id integer PRIMARY KEY AUTOINCREMENT NOT NULL, title text NOT NULL, description text, day_of_month integer,
      "order" integer NOT NULL DEFAULT 0, active integer NOT NULL DEFAULT 1, is_admin_only integer NOT NULL DEFAULT 0,
      created_by integer, created_at integer,
      FOREIGN KEY (created_by) REFERENCES users(id) ON UPDATE no action ON DELETE no action
    )`);
    sqlite.run(`CREATE TABLE tasks (
      id integer PRIMARY KEY AUTOINCREMENT NOT NULL, template_id integer, month_year text NOT NULL, title text NOT NULL,
      description text, due_date text, status text NOT NULL DEFAULT 'pendiente', is_recurring integer NOT NULL DEFAULT 0,
      is_admin_only integer NOT NULL DEFAULT 0, created_by integer, created_at integer, completed_at integer,
      FOREIGN KEY (template_id) REFERENCES task_templates(id) ON UPDATE no action ON DELETE no action,
      FOREIGN KEY (created_by) REFERENCES users(id) ON UPDATE no action ON DELETE no action
    )`);
    const migrationsDir = join(import.meta.dir, "..", "migrations");
    const excluded = new Set([
      "0035_traceable_duplicate_invalidation.sql", "0036_account_holder_funding.sql",
      "0037_cash_period_payment_children.sql", "0038_received_checks_custody.sql",
    ]);
    for (const file of readdirSync(migrationsDir).filter((f) => f.endsWith(".sql") && !excluded.has(f)).sort()) {
      const sql = readFileSync(join(migrationsDir, file), "utf8");
      for (const stmt of sql.split("--> statement-breakpoint").map((s) => s.trim()).filter(Boolean)) sqlite.run(stmt);
    }
    sqlite.run(`ALTER TABLE policies ADD COLUMN is_fleet integer NOT NULL DEFAULT 0`);
    sqlite.run(`ALTER TABLE policies ADD COLUMN is_rebilling integer NOT NULL DEFAULT 0`);
    sqlite.run(`ALTER TABLE policies ADD COLUMN renewed_from_id integer`);
    sqlite.run(`ALTER TABLE policies ADD COLUMN parent_policy_id integer`);
    sqlite.run(`ALTER TABLE insureds ADD COLUMN created_by integer REFERENCES users(id)`);
    sqlite.run(`ALTER TABLE payments ADD COLUMN installment_id integer REFERENCES policy_installments(id)`);
    const client = {
      async execute(sql: string, params: unknown[] = []) {
        const stmt = sqlite.prepare(sql);
        try {
          const upper = sql.trim().toUpperCase();
          if (upper.startsWith("SELECT") || upper.startsWith("PRAGMA")) return { rows: stmt.all(...(params as any[])) as any[] };
          stmt.run(...(params as any[]));
          return { rows: [] };
        } finally {
          stmt.finalize();
        }
      },
    };
    await applyMigration0035TraceableDuplicateInvalidation(client as any);
    await applyMigration0036AccountHolderFunding(client as any);
    await applyMigration0037CashPeriodPaymentChildren(client as any);
    await applyMigration0038ReceivedChecksCustody(client as any);
  } finally {
    sqlite.close();
  }
}

async function main(): Promise<void> {
  await buildDisposableSchema(dbPath);

  const { default: app } = await import("../index");
  const { database: db } = await import("../database/index");
  const schema = await import("../database/schema");
  const { eq, inArray } = await import("drizzle-orm");

  const [admin] = await db.insert(schema.users).values({
    name: "QA Rendición Admin", email: "test-ren-admin@test.local", password: "hashed-dummy", role: "admin", active: 1,
  }).returning({ id: schema.users.id });
  const [staff] = await db.insert(schema.users).values({
    name: "QA Rendición Staff", email: "test-ren-staff@test.local", password: "hashed-dummy", role: "user", active: 1,
  }).returning({ id: schema.users.id });
  const adminId = admin!.id;
  await db.insert(schema.sessions).values({ id: SESSION_ID, userId: adminId, expiresAt: new Date(Date.now() + 86400000) });
  await db.insert(schema.sessions).values({ id: SESSION_ID_NON_ADMIN, userId: staff!.id, expiresAt: new Date(Date.now() + 86400000) });

  const [coA] = await db.insert(schema.companies).values({ name: `${PREFIX} Compañía A` }).returning({ id: schema.companies.id, name: schema.companies.name });
  const [coB] = await db.insert(schema.companies).values({ name: `${PREFIX} Compañía B` }).returning({ id: schema.companies.id, name: schema.companies.name });
  const A = coA!, B = coB!;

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

  let seq = 0;
  let chequeSeq = 0;
  const cheque = (amount: number) => ({
    checkNumber: `${PREFIX}-CH-${++chequeSeq}`, bankName: `${PREFIX} Banco`, dueDate: "2028-06-15", amount, drawerName: `${PREFIX} Librador`,
  });

  /** Cobro por lote (compañía dada) pagado con un cheque; devuelve el id del cheque. */
  async function batchWithCheque(company: { id: number }, amount: number) {
    const [ins] = await db.insert(schema.insureds).values({ name: `${PREFIX} Asegurado ${++seq}`, createdBy: adminId }).returning({ id: schema.insureds.id });
    const [pol] = await db.insert(schema.policies).values({
      policyNumber: `${PREFIX}-${++seq}`, type: "automotor", status: "activa", companyId: company.id, insuredId: ins!.id,
      startDate: "2028-01-01", endDate: "2028-12-31", isRebilling: 0, createdBy: adminId,
    }).returning({ id: schema.policies.id });
    const [inst] = await db.insert(schema.policyInstallments).values({
      policyId: pol!.id, number: 1, dueDate: DATE, amount, status: "pendiente", rendered: 0,
    }).returning({ id: schema.policyInstallments.id });
    const r = await call("POST", "/payment-batches", {
      paymentDate: DATE, items: [{ source: "installment", installmentId: inst!.id }],
      splits: [{ method: "cheque", amount, checks: [cheque(amount)] }],
    });
    if (r.status !== 201) throw new Error(`POST /payment-batches -> ${r.status} ${JSON.stringify(r.body)}`);
    const splits = await db.select().from(schema.paymentBatchSplits).where(eq(schema.paymentBatchSplits.batchId, r.body.id)).all();
    const [chk] = await db.select().from(schema.receivedChecks).where(inArray(schema.receivedChecks.batchSplitId, splits.map((s: any) => s.id))).all();
    const [child] = await db.select().from(schema.payments).where(eq(schema.payments.batchId, r.body.id)).all();
    return { batchId: r.body.id as number, checkId: chk!.id as number, childPaymentId: child!.id as number };
  }
  /** Pago individual (manual, compañía dada) cobrado con un medio dado. */
  async function payment(company: { name: string }, amount: number, method: "efectivo" | "cheque" = "efectivo") {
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
    return { paymentId: r.body.id as number, checkId };
  }
  function rendir(opts: {
    items: Array<{ paymentId: number; amount: number; company?: string }>;
    breakdown: Record<string, number>;
    checks?: number[];
    companyId?: number | null;
  }, session = SESSION_ID) {
    return call("POST", "/remittances", {
      date: DATE, canal: "directo", paymentBreakdown: opts.breakdown,
      deliveredCheckIds: opts.checks, deliveryCompanyId: opts.companyId ?? undefined,
      items: opts.items.map((i) => ({
        source: "payment", sourceId: i.paymentId, amount: i.amount, paymentMethod: "transferencia",
        debtorStatus: "pagado", clientName: "x", policyNumber: "x", companyName: i.company ?? "x",
      })),
    }, session);
  }
  const checkRow = (id: number) => db.select().from(schema.receivedChecks).where(eq(schema.receivedChecks.id, id)).get() as Promise<any>;
  const deliveriesOf = (id: number) => db.select().from(schema.checkDeliveries).where(eq(schema.checkDeliveries.receivedCheckId, id)).all() as Promise<any[]>;
  const paymentRow = (id: number) => db.select().from(schema.payments).where(eq(schema.payments.id, id)).get() as Promise<any>;
  const countRemittances = async () => (await db.select().from(schema.remittances).all()).length;
  async function available(session = SESSION_ID) {
    const r = await call("GET", "/remittances/available-checks", undefined, session);
    if (r.status !== 200) throw new Error(`GET /remittances/available-checks -> ${r.status}`);
    return (r.body as any[]).map((x) => x.id as number);
  }
  async function portfolio() {
    const r = await call("GET", "/cash/check-portfolio");
    if (r.status !== 200) throw new Error(`GET /cash/check-portfolio -> ${r.status}`);
    return r.body as any;
  }
  async function assertUntouched(checkId: number, paymentIds: number[], remittancesBefore: number, label: string) {
    assertEqual((await checkRow(checkId)).status, "en_cartera", `${label}: el cheque sigue en cartera`);
    assertEqual((await deliveriesOf(checkId)).length, 0, `${label}: sin entregas`);
    for (const pid of paymentIds) assertEqual((await paymentRow(pid)).rendered, 0, `${label}: el pago ${pid} sigue sin rendir`);
    assertEqual(await countRemittances(), remittancesBefore, `${label}: no se creó ninguna rendición`);
  }

  // ─── D1 ───────────────────────────────────────────────────────────────────
  const x = await batchWithCheque(B, 30000); // cheque de OTRO cobro (lote, compañía B)
  const p1 = await payment(A, 50000); // pago individual en efectivo, compañía A
  let d1RemittanceId = 0;
  await check("D1. un cheque recibido en otro cobro (lote de otra compañía) rinde un pago individual: cheque completo + transferencia por el faltante", async () => {
    assertTrue((await available()).includes(x.checkId), "el cheque del lote figura disponible");
    const port0 = await portfolio();
    const res = await rendir({ items: [{ paymentId: p1.paymentId, amount: 50000 }], breakdown: { cheque: 30000, transferencia: 20000 }, checks: [x.checkId], companyId: A.id });
    assertEqual(res.status, 200, `rendir (${JSON.stringify(res.body)})`);
    d1RemittanceId = res.body.id;
    const chk = await checkRow(x.checkId);
    assertEqual(chk.status, "entregado_compania", "cheque entregado");
    assertTrue(chk.deliveredAt != null, "fecha de entrega en el cheque");
    const [d] = await deliveriesOf(x.checkId);
    assertEqual(d.remittanceId, d1RemittanceId, "vinculado a la rendición");
    assertEqual(d.remittanceNumber, d1RemittanceId, "número de rendición");
    assertEqual(d.companyId, A.id, "compañía destino");
    assertEqual(d.companyName, A.name, "nombre de la compañía");
    assertEqual(d.deliveredOn, DATE, "fecha de entrega = fecha de la rendición");
    assertEqual(d.amountCents, 3000000, "importe completo");
    assertEqual(d.status, "entregado", "estado de la entrega");
    assertEqual((await paymentRow(p1.paymentId)).rendered, 1, "el pago quedó rendido");
    assertEqual((await paymentRow(x.childPaymentId)).rendered, 0, "el cobro de origen del cheque no se tocó");
    assertTrue(!(await available()).includes(x.checkId), "ya no figura disponible");
    const port1 = await portfolio();
    assertEqual(port0.totals.enCartera.amountCents - port1.totals.enCartera.amountCents, 3000000, "la cartera física baja el importe completo");
    const used = port1.utilizados.find((r: any) => r.id === x.checkId);
    assertEqual(used.delivery.companyName, A.name, "Utilizados: compañía");
    assertEqual(used.delivery.remittanceNumber, d1RemittanceId, "Utilizados: rendición");
    assertEqual(used.delivery.deliveredOn, DATE, "Utilizados: fecha");
    const list = await call("GET", "/remittances");
    const rem = (list.body as any[]).find((r) => r.id === d1RemittanceId);
    assertEqual(rem.deliveredChecks.length, 1, "la rendición lista el cheque entregado");
    assertEqual(rem.deliveredChecks[0].checkId, x.checkId, "id del cheque");
    const cancel = await call("POST", `/payment-batches/${x.batchId}/cancel`, { confirm: true, reason: null });
    assertTrue(cancel.status !== 200, `el cobro de origen ya no se puede anular con su cheque entregado (status ${cancel.status})`);
    assertEqual((await checkRow(x.checkId)).status, "entregado_compania", "el cheque sigue entregado");
  });

  // ─── D2 ───────────────────────────────────────────────────────────────────
  await check("D2. reglas de importes: no se parte un cheque, no se genera sobrante y los medios deben sumar el total (todo se rechaza sin escribir nada)", async () => {
    const pa = await payment(A, 10000);
    const pb = await payment(B, 20000);
    const ch = await payment(B, 25000, "cheque"); // cheque de $25.000 en cartera
    const before = await countRemittances();
    const items = [{ paymentId: pa.paymentId, amount: 10000 }, { paymentId: pb.paymentId, amount: 20000 }];
    const ids = [pa.paymentId, pb.paymentId];
    const cases: Array<[string, any, number]> = [
      ["supera lo que se rinde a A ($10.000)", { items, breakdown: { cheque: 25000, transferencia: 5000 }, checks: [ch.checkId], companyId: A.id }, 400],
      ["supera lo que se rinde a B ($20.000)", { items, breakdown: { cheque: 25000, transferencia: 5000 }, checks: [ch.checkId], companyId: B.id }, 400],
      ["partir el cheque (declarar $15.000 de uno de $25.000)", { items, breakdown: { cheque: 15000, transferencia: 15000 }, checks: [ch.checkId], companyId: B.id }, 400],
      ["los medios no suman el total", { items: [items[1]!], breakdown: { cheque: 25000 }, checks: [ch.checkId], companyId: B.id }, 400],
      ["cheque declarado sin elegir cheques", { items, breakdown: { cheque: 25000, transferencia: 5000 } }, 400],
      ["cheques sin compañía de destino", { items, breakdown: { cheque: 25000, transferencia: 5000 }, checks: [ch.checkId] }, 400],
      ["el mismo cheque dos veces", { items, breakdown: { cheque: 50000 }, checks: [ch.checkId, ch.checkId], companyId: B.id }, 400],
    ];
    for (const [label, body, expected] of cases) {
      const r = await rendir(body);
      assertEqual(r.status, expected, `${label} (${JSON.stringify(r.body)})`);
      await assertUntouched(ch.checkId, ids, before, label);
    }
    // Con dos compañías en la rendición, el tope es lo de la compañía elegida.
    const ok = await rendir({ items: [items[0]!, { paymentId: pb.paymentId, amount: 20000 }], breakdown: { cheque: 25000, transferencia: 5000 }, checks: [ch.checkId], companyId: B.id });
    assertEqual(ok.status, 400, "B: $25.000 > $20.000 sigue rechazado");
  });

  // ─── D3 ───────────────────────────────────────────────────────────────────
  await check("D3. solo cheques En cartera: un histórico A verificar no se puede elegir hasta verificarlo; uno anulado nunca", async () => {
    const hist = await payment(A, 12000, "cheque");
    await db.update(schema.receivedChecks).set({ custodyVerification: "pendiente" }).where(eq(schema.receivedChecks.id, hist.checkId!));
    const pz = await payment(A, 12000);
    assertTrue(!(await available()).includes(hist.checkId!), "A verificar no figura disponible");
    const before = await countRemittances();
    const r1 = await rendir({ items: [{ paymentId: pz.paymentId, amount: 12000 }], breakdown: { cheque: 12000 }, checks: [hist.checkId!], companyId: A.id });
    assertEqual(r1.status, 409, `A verificar rechazado (${JSON.stringify(r1.body)})`);
    assertTrue(String(r1.body.error).includes("verificar"), "el mensaje explica que falta verificarlo");
    assertEqual(await countRemittances(), before, "sin rendición");
    assertEqual((await call("POST", `/cash/check-portfolio/${hist.checkId}/confirm-custody`, {})).status, 200, "se verifica");
    assertTrue((await available()).includes(hist.checkId!), "verificado: ahora disponible");
    const r2 = await rendir({ items: [{ paymentId: pz.paymentId, amount: 12000 }], breakdown: { cheque: 12000 }, checks: [hist.checkId!], companyId: A.id });
    assertEqual(r2.status, 200, `verificado se puede rendir (${JSON.stringify(r2.body)})`);

    const cancelled = await batchWithCheque(A, 7000);
    assertEqual((await call("POST", `/payment-batches/${cancelled.batchId}/cancel`, { confirm: true, reason: null })).status, 200, "anular cobro");
    const pw = await payment(A, 7000);
    const r3 = await rendir({ items: [{ paymentId: pw.paymentId, amount: 7000 }], breakdown: { cheque: 7000 }, checks: [cancelled.checkId], companyId: A.id });
    assertEqual(r3.status, 409, "cheque anulado rechazado");
    assertEqual((await paymentRow(pw.paymentId)).rendered, 0, "el pago sigue sin rendir");
  });

  // ─── D4 ───────────────────────────────────────────────────────────────────
  await check("D4. dos rendiciones simultáneas con el mismo cheque: una sola se guarda; la otra se rechaza sin escribir nada", async () => {
    const shared = await batchWithCheque(A, 15000);
    const q1 = await payment(A, 15000);
    const q2 = await payment(A, 15000);
    const before = await countRemittances();
    const [r1, r2] = await Promise.all([
      rendir({ items: [{ paymentId: q1.paymentId, amount: 15000 }], breakdown: { cheque: 15000 }, checks: [shared.checkId], companyId: A.id }),
      rendir({ items: [{ paymentId: q2.paymentId, amount: 15000 }], breakdown: { cheque: 15000 }, checks: [shared.checkId], companyId: A.id }),
    ]);
    const statuses = [r1.status, r2.status].sort();
    assertEqual(JSON.stringify(statuses), JSON.stringify([200, 409]), `una 200 y una 409 (${JSON.stringify([r1.body, r2.body])})`);
    const deliveries = await deliveriesOf(shared.checkId);
    assertEqual(deliveries.length, 1, "una sola entrega");
    assertEqual(await countRemittances(), before + 1, "una sola rendición nueva");
    const winner = r1.status === 200 ? q1 : q2;
    const loser = r1.status === 200 ? q2 : q1;
    assertEqual(deliveries[0].remittanceId, (r1.status === 200 ? r1 : r2).body.id, "la entrega es de la rendición que se guardó");
    assertEqual((await paymentRow(winner.paymentId)).rendered, 1, "el pago ganador quedó rendido");
    assertEqual((await paymentRow(loser.paymentId)).rendered, 0, "el otro pago sigue sin rendir");
    // Y un intento posterior, ya en serie, también se rechaza.
    const r3 = await rendir({ items: [{ paymentId: loser.paymentId, amount: 15000 }], breakdown: { cheque: 15000 }, checks: [shared.checkId], companyId: A.id });
    assertEqual(r3.status, 409, "reutilizar un cheque ya entregado");
    assertEqual((await deliveriesOf(shared.checkId)).length, 1, "sigue habiendo una sola entrega");
  });

  // ─── D5 ───────────────────────────────────────────────────────────────────
  await check("D5. si la rendición falla por otra partida, el cheque no queda entregado (todo en la misma transacción)", async () => {
    const ch = await batchWithCheque(A, 9000);
    const ok = await payment(A, 1000);
    const already = await payment(A, 8000);
    assertEqual((await rendir({ items: [{ paymentId: already.paymentId, amount: 8000 }], breakdown: { efectivo: 8000 } })).status, 200, "rendir una partida antes");
    const before = await countRemittances();
    const r = await rendir({
      items: [{ paymentId: ok.paymentId, amount: 1000 }, { paymentId: already.paymentId, amount: 8000 }],
      breakdown: { cheque: 9000 }, checks: [ch.checkId], companyId: A.id,
    });
    assertEqual(r.status, 409, `partida ya rendida (${JSON.stringify(r.body)})`);
    await assertUntouched(ch.checkId, [ok.paymentId], before, "rollback");
  });

  // ─── D6 ───────────────────────────────────────────────────────────────────
  await check("D6. anular la rendición NO devuelve el cheque a cartera: queda con devolución pendiente hasta confirmarla; después se puede volver a usar", async () => {
    const del = await call("DELETE", `/remittances/${d1RemittanceId}`);
    assertEqual(del.status, 200, `anular (${JSON.stringify(del.body)})`);
    assertEqual(del.body.checksPendingReturn, 1, "informa un cheque pendiente de devolución");
    assertEqual((await checkRow(x.checkId)).status, "entregado_compania", "el cheque sigue fuera de cartera");
    const [d] = await deliveriesOf(x.checkId);
    assertEqual(d.status, "devolucion_pendiente", "entrega en devolución pendiente");
    assertEqual(d.remittanceId, null, "sin vínculo a la rendición eliminada");
    assertEqual(d.remittanceNumber, d1RemittanceId, "conserva el número de rendición");
    assertEqual(d.companyName, A.name, "conserva la compañía");
    assertEqual((await paymentRow(p1.paymentId)).rendered, 0, "el pago vuelve a pendiente de rendir");
    assertTrue(!(await available()).includes(x.checkId), "no figura disponible");
    const port = await portfolio();
    const row = port.utilizados.find((r: any) => r.id === x.checkId);
    assertEqual(row.canConfirmReturn, true, "Utilizados: ofrece confirmar devolución");
    const reuse = await rendir({ items: [{ paymentId: p1.paymentId, amount: 50000 }], breakdown: { cheque: 30000, transferencia: 20000 }, checks: [x.checkId], companyId: A.id });
    assertEqual(reuse.status, 409, "no se puede usar antes de confirmar la devolución");

    const ret = await call("POST", `/cash/check-portfolio/${x.checkId}/confirm-return`, {});
    assertEqual(ret.status, 200, `confirmar devolución (${JSON.stringify(ret.body)})`);
    assertEqual(ret.body.group, "en_cartera", "vuelve a En cartera");
    const chk = await checkRow(x.checkId);
    assertEqual(chk.status, "en_cartera", "status en cartera");
    assertEqual(chk.deliveredAt, null, "sin fecha de entrega vigente");
    const [d2] = await deliveriesOf(x.checkId);
    assertEqual(d2.status, "devuelto", "entrega devuelta");
    assertEqual(d2.returnedBy, adminId, "quién confirmó");
    assertEqual((await call("POST", `/cash/check-portfolio/${x.checkId}/confirm-return`, {})).status, 409, "confirmar dos veces");
    assertTrue((await available()).includes(x.checkId), "vuelve a estar disponible");
    const again = await rendir({ items: [{ paymentId: p1.paymentId, amount: 50000 }], breakdown: { cheque: 30000, transferencia: 20000 }, checks: [x.checkId], companyId: A.id });
    assertEqual(again.status, 200, `se vuelve a usar (${JSON.stringify(again.body)})`);
    const all = await deliveriesOf(x.checkId);
    assertEqual(all.length, 2, "historial: dos entregas");
    assertEqual(all.filter((r: any) => r.status === "entregado").length, 1, "una sola activa");
  });

  // ─── D7 ───────────────────────────────────────────────────────────────────
  await check("D7. rendición con partidas de dos compañías: el cheque entra si no supera lo de la compañía elegida", async () => {
    const pa = await payment(A, 10000);
    const pb = await payment(B, 20000);
    const ch = await batchWithCheque(B, 8000);
    const r = await rendir({
      items: [{ paymentId: pa.paymentId, amount: 10000 }, { paymentId: pb.paymentId, amount: 20000 }],
      breakdown: { cheque: 8000, transferencia: 22000 }, checks: [ch.checkId], companyId: A.id,
    });
    assertEqual(r.status, 200, `rendir (${JSON.stringify(r.body)})`);
    assertEqual((await deliveriesOf(ch.checkId))[0].companyId, A.id, "entregado a A");
  });

  // ─── D8 ───────────────────────────────────────────────────────────────────
  await check("D8. una rendición sin cheques funciona igual que antes y no registra entregas", async () => {
    const pe = await payment(A, 4000);
    const deliveriesBefore = (await db.select().from(schema.checkDeliveries).all()).length;
    const r = await rendir({ items: [{ paymentId: pe.paymentId, amount: 4000 }], breakdown: { efectivo: 2500, transferencia: 1500 } });
    assertEqual(r.status, 200, `rendir (${JSON.stringify(r.body)})`);
    assertEqual((await db.select().from(schema.checkDeliveries).all()).length, deliveriesBefore, "sin entregas nuevas");
  });

  // ─── D10 ──────────────────────────────────────────────────────────────────
  await check("D10. partida con medio contable «Cheque» pagada por transferencia sin elegir cheques: el comprobante dice Cheque en la partida y Transferencia en los medios; los cheques recibidos siguen en cartera", async () => {
    const lote = await batchWithCheque(A, 20000); // hijo de lote cobrado con cheque
    const indiv = await payment(A, 10000, "cheque"); // pago individual cobrado con cheque
    const summary0 = (await call("GET", "/cash/summary")).body;
    const port0 = await portfolio();
    const res = await call("POST", "/remittances", {
      date: DATE, canal: "directo", paymentBreakdown: { transferencia: 30000 },
      items: [
        { source: "payment", sourceId: lote.childPaymentId, amount: 20000, paymentMethod: "cheque", debtorStatus: "pagado", clientName: "x", policyNumber: "x", companyName: A.name },
        { source: "payment", sourceId: indiv.paymentId, amount: 10000, paymentMethod: "cheque", debtorStatus: "pagado", clientName: "x", policyNumber: "x", companyName: A.name },
      ],
    });
    assertEqual(res.status, 200, `rendir (${JSON.stringify(res.body)})`);
    const remId = res.body.id as number;

    // Los cheques físicos no se movieron.
    for (const id of [lote.checkId, indiv.checkId!]) {
      assertEqual((await checkRow(id)).status, "en_cartera", `cheque ${id} sigue en cartera`);
      assertEqual((await deliveriesOf(id)).length, 0, `cheque ${id} sin entregas`);
      assertTrue((await available()).includes(id), `cheque ${id} sigue disponible para rendir`);
    }
    const port1 = await portfolio();
    assertEqual(port1.totals.enCartera.amountCents, port0.totals.enCartera.amountCents, "cartera física sin cambios");

    // Comprobante y totales.
    const rem = ((await call("GET", "/remittances")).body as any[]).find((r) => r.id === remId);
    const items = (await call("GET", `/remittances/${remId}/items`)).body as any[];
    const allocs = await db.select().from(schema.remittanceAllocations).where(eq(schema.remittanceAllocations.remittanceId, remId)).all();
    const summary1 = (await call("GET", "/cash/summary")).body;
    assertEqual(JSON.stringify(rem.paymentBreakdown), JSON.stringify({ transferencia: 30000 }), "medios: solo transferencia");
    assertEqual(rem.deliveredChecks.length, 0, "sin cheques entregados");
    assertTrue(items.every((i) => i.paymentMethod === "cheque"), "las partidas conservan el medio contable Cheque");
    const diff = (a: number, b: number) => Math.round((b - a) * 100) / 100;
    // Dinero propio por medio de pago: lo que recibió la compañía, no el medio contable.
    assertEqual(diff(summary0.rendidoPorMedioDePago.transferencia, summary1.rendidoPorMedioDePago.transferencia), 30000, "medio de pago: transferencia");
    assertEqual(diff(summary0.rendidoPorMedioDePago.cheque, summary1.rendidoPorMedioDePago.cheque), 0, "medio de pago: cheque");
    assertEqual(summary1.rendidoPorMedioDePago.sinMedioVerificable.rendiciones, summary0.rendidoPorMedioDePago.sinMedioVerificable.rendiciones, "sin rendiciones sin medio verificable nuevas");
    console.log("DEMO_D10:" + JSON.stringify({
      rendicion: { totalAmount: rem.totalAmount, totalPaid: rem.totalPaid, paymentBreakdown: rem.paymentBreakdown, deliveredChecks: rem.deliveredChecks },
      partidas: items.map((i) => ({ source: i.source, amount: i.amount, paymentMethod: i.paymentMethod })),
      allocations: allocs.map((a: any) => ({ method: a.method, amountCents: a.amountCents, receivedCheckId: a.receivedCheckId == null ? null : (a.receivedCheckId === indiv.checkId ? "cheque del pago individual" : a.receivedCheckId) })),
      caja: {
        totalRendido: diff(summary0.totalRendido, summary1.totalRendido),
        rendidoPorMetodo: {
          cheque: diff(summary0.rendidoPorMetodo.cheque, summary1.rendidoPorMetodo.cheque),
          transferencia: diff(summary0.rendidoPorMetodo.transferencia, summary1.rendidoPorMetodo.transferencia),
        },
        rendidoPorMedioDePago: {
          cheque: diff(summary0.rendidoPorMedioDePago.cheque, summary1.rendidoPorMedioDePago.cheque),
          transferencia: diff(summary0.rendidoPorMedioDePago.transferencia, summary1.rendidoPorMedioDePago.transferencia),
          sinMedioVerificable: diff(summary0.rendidoPorMedioDePago.sinMedioVerificable.importe, summary1.rendidoPorMedioDePago.sinMedioVerificable.importe),
        },
        pendienteChequeSinRendir: diff(summary0.cartera.cheque, summary1.cartera.cheque),
        pendienteTotal: diff(summary0.cartera.total, summary1.cartera.total),
      },
      carteraFisica: { antes: port0.totals.enCartera, despues: port1.totals.enCartera },
      cheques: { lote: (await checkRow(lote.checkId)).status, individual: (await checkRow(indiv.checkId!)).status },
    }));
  });

  // ─── D9 ───────────────────────────────────────────────────────────────────
  await check("D9. permisos: cualquier usuario ve los cheques disponibles al rendir; confirmar devolución es solo de administradores", async () => {
    assertEqual((await call("GET", "/remittances/available-checks", undefined, SESSION_ID_NON_ADMIN)).status, 200, "disponibles (usuario común)");
    assertEqual((await call("POST", `/cash/check-portfolio/${x.checkId}/confirm-return`, {}, SESSION_ID_NON_ADMIN)).status, 403, "devolución (usuario común)");
    assertEqual((await call("GET", "/remittances/available-checks", undefined, "sesion-inexistente")).status, 401, "sin sesión");
  });
}

main()
  .catch((e) => results.push({ name: "setup", pass: false, message: String(e?.stack ?? e) }))
  .finally(() => {
    console.log(`RESULT_JSON:${JSON.stringify({ results })}`);
    process.exit(results.length > 0 && results.every((r) => r.pass) ? 0 : 1);
  });

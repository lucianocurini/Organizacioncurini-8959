/**
 * Runner de PROCESO HIJO para check-portfolio-endpoint.test.ts — cartera
 * física de cheques (Migración 0038, Etapa 2 bloque 1).
 *
 * Mismo aislamiento que mixed-batch-cash-period-endpoint.runner.ts:
 * `app`/`database` se importan por primera vez en este proceso, apuntando a
 * una SQLite descartable creada acá con el esquema real (migraciones .sql +
 * aplicadores 0035/0036/0037/0038). Nunca dev.db ni Turso. Datos sintéticos
 * (prefijo TEST-CART).
 *
 * "Histórico" = cheque creado por la API y después alcanzado por el MISMO
 * backfill de la 0038 (MIGRATION_0038_BACKFILL_SQL), tal como pasaría con los
 * cheques que ya existen en producción al aplicar la migración.
 *
 * No matchea *.test.ts: solo lo lanza el wrapper vía Bun.spawn. Imprime
 * "RESULT_JSON:{...}" y termina con exit 0 solo si todo pasó.
 */
import { Database } from "bun:sqlite";
import { mkdtempSync, readFileSync, readdirSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

const SESSION_ID = "test-session-check-portfolio-001";
const SESSION_ID_NON_ADMIN = "test-session-check-portfolio-002";
const PREFIX = "TEST-CART";
const PAYMENT_DATE = "2028-03-01";

const tmpDir = mkdtempSync(join(tmpdir(), "check-portfolio-"));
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

function makeSqlClient(sqlite: Database) {
  return {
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
    const client = makeSqlClient(sqlite);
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
  const { MIGRATION_0038_BACKFILL_SQL } = await import("../../lib/migrations/apply-0038-received-checks-custody");

  const [admin] = await db.insert(schema.users).values({
    name: "QA Cartera Admin", email: "test-cartera-admin@test.local", password: "hashed-dummy", role: "admin", active: 1,
  }).returning({ id: schema.users.id });
  const [staff] = await db.insert(schema.users).values({
    name: "QA Cartera Staff", email: "test-cartera-staff@test.local", password: "hashed-dummy", role: "user", active: 1,
  }).returning({ id: schema.users.id });
  const adminId = admin!.id;
  await db.insert(schema.sessions).values({ id: SESSION_ID, userId: adminId, expiresAt: new Date(Date.now() + 86400000) });
  await db.insert(schema.sessions).values({ id: SESSION_ID_NON_ADMIN, userId: staff!.id, expiresAt: new Date(Date.now() + 86400000) });

  const [co] = await db.insert(schema.companies).values({ name: `${PREFIX} Compañía` }).returning({ id: schema.companies.id });
  const companyId = co!.id;

  let seq = 0;
  async function mkInstallments(n: number, amount: number): Promise<number[]> {
    const [ins] = await db.insert(schema.insureds).values({ name: `${PREFIX} Asegurado ${++seq}`, createdBy: adminId }).returning({ id: schema.insureds.id });
    const [p] = await db.insert(schema.policies).values({
      policyNumber: `${PREFIX}-${++seq}`, type: "automotor", status: "activa",
      companyId, insuredId: ins!.id, startDate: "2028-01-01", endDate: "2028-12-31", isRebilling: 0, createdBy: adminId,
    }).returning({ id: schema.policies.id });
    const ids: number[] = [];
    for (let i = 0; i < n; i++) {
      const [row] = await db.insert(schema.policyInstallments).values({
        policyId: p!.id, number: i + 1, dueDate: PAYMENT_DATE, amount, status: "pendiente", rendered: 0,
      }).returning({ id: schema.policyInstallments.id });
      ids.push(row!.id);
    }
    return ids;
  }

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
    checkNumber: `${PREFIX}-CH-${++chequeSeq}`, bankName: `${PREFIX} Banco`, dueDate: `2028-04-${String(10 + chequeSeq).padStart(2, "0")}`,
    amount, drawerName: `${PREFIX} Librador`,
  });
  async function batchWithCheque(amount: number, nInstallments = 1): Promise<{ batchId: number; checkIds: number[] }> {
    const ids = await mkInstallments(nInstallments, amount / nInstallments);
    const r = await call("POST", "/payment-batches", {
      paymentDate: PAYMENT_DATE, items: ids.map((installmentId) => ({ source: "installment", installmentId })),
      splits: [{ method: "cheque", amount, checks: [cheque(amount)] }],
    });
    if (r.status !== 201) throw new Error(`POST /payment-batches -> ${r.status} ${JSON.stringify(r.body)}`);
    const splits = await db.select().from(schema.paymentBatchSplits).where(eq(schema.paymentBatchSplits.batchId, r.body.id)).all();
    const checks = await db.select().from(schema.receivedChecks).where(inArray(schema.receivedChecks.batchSplitId, splits.map((s: any) => s.id))).all();
    return { batchId: r.body.id, checkIds: checks.map((c: any) => c.id) };
  }
  async function paymentWithCheque(amount: number): Promise<{ paymentId: number; checkId: number }> {
    const r = await call("POST", "/payments", {
      manualPayer: `${PREFIX} Pagador ${++seq}`, manualPolicyNumber: `${PREFIX}-M${seq}`, manualCompany: `${PREFIX} Compañía`,
      amount, paymentDate: PAYMENT_DATE, splits: [{ method: "cheque", amount, checks: [cheque(amount)] }],
    });
    if (r.status !== 201) throw new Error(`POST /payments -> ${r.status} ${JSON.stringify(r.body)}`);
    const splits = await db.select().from(schema.paymentSplits).where(eq(schema.paymentSplits.paymentId, r.body.id)).all();
    const checks = await db.select().from(schema.receivedChecks).where(inArray(schema.receivedChecks.paymentSplitId, splits.map((s: any) => s.id))).all();
    return { paymentId: r.body.id, checkId: checks[0]!.id };
  }
  async function portfolio() {
    const r = await call("GET", "/cash/check-portfolio");
    if (r.status !== 200) throw new Error(`GET /cash/check-portfolio -> ${r.status} ${JSON.stringify(r.body)}`);
    return r.body as { enCartera: any[]; aVerificar: any[]; utilizados: any[]; totals: any };
  }
  const idsOf = (rows: any[]) => rows.map((r) => r.id).sort((a, b) => a - b);
  const groupOf = (p: Awaited<ReturnType<typeof portfolio>>, id: number) =>
    p.enCartera.some((r) => r.id === id) ? "en_cartera" : p.aVerificar.some((r) => r.id === id) ? "a_verificar" : p.utilizados.some((r) => r.id === id) ? "utilizado" : null;
  const checkRow = async (id: number) => db.select().from(schema.receivedChecks).where(eq(schema.receivedChecks.id, id)).get() as Promise<any>;
  async function cajaCheque() {
    const r = await call("GET", "/cash/summary");
    if (r.status !== 200) throw new Error(`GET /cash/summary -> ${r.status}`);
    return { cheque: Math.round(r.body.cartera.cheque * 100), total: Math.round(r.body.cartera.total * 100) };
  }

  // ─── Datos "históricos": existen antes de aplicar el backfill de la 0038 ──
  const histBatch = await batchWithCheque(50000);
  const histPayment = await paymentWithCheque(20000);
  const histRendered = await paymentWithCheque(30000);
  const histCancelledLater = await batchWithCheque(15000);
  const histStale = await batchWithCheque(12000);
  const alreadyCancelled = await batchWithCheque(8000);
  const histDelivered = await paymentWithCheque(9000);

  // Rendición vieja que incluye el cheque de histRendered (el cheque nunca se
  // movió): la allocation del pago individual arrastra su propio cheque como
  // dato de origen, igual que las rendiciones históricas. Se declara en el
  // desglose como transferencia porque, desde el bloque 2, el medio Cheque
  // exige elegir cheques de cartera (no se registra ninguna entrega acá).
  const rem = await call("POST", "/remittances", {
    date: PAYMENT_DATE, canal: "directo", paymentBreakdown: { transferencia: 30000 },
    items: [{ source: "payment", sourceId: histRendered.paymentId, amount: 30000, paymentMethod: "cheque", debtorStatus: "pagado", clientName: "x", policyNumber: "x", companyName: "x" }],
  });
  const oldRemittanceId = rem.body?.id as number;
  // Cobro anulado con el circuito actual (el cheque pasa a 'anulado').
  const cancelRes = await call("POST", `/payment-batches/${alreadyCancelled.batchId}/cancel`, { confirm: true, reason: null });
  // Dato legacy anterior a 0028: lote anulado pero su cheque quedó 'en_cartera'.
  await db.update(schema.paymentBatches).set({ status: "anulado" }).where(eq(schema.paymentBatches.id, histStale.batchId));
  // Un cheque que ya figuraba entregado (ningún circuito actual lo hace; se fuerza para probar el grupo).
  await db.update(schema.receivedChecks).set({ status: "entregado_compania", deliveredAt: new Date() }).where(eq(schema.receivedChecks.id, histDelivered.checkId));

  // Backfill real de la migración 0038 sobre esos datos.
  await db.run(MIGRATION_0038_BACKFILL_SQL as any);

  const historicalInCartera = [histBatch.checkIds[0]!, histPayment.checkId, histRendered.checkId, histCancelledLater.checkIds[0]!, histStale.checkIds[0]!];

  await check("K1. los cheques históricos que figuraban en cartera quedan A verificar; ninguno En cartera", async () => {
    assertEqual(rem.status, 200, `rendición vieja (${JSON.stringify(rem.body)})`);
    assertEqual(cancelRes.status, 200, `anulación (${JSON.stringify(cancelRes.body)})`);
    const p = await portfolio();
    assertEqual(JSON.stringify(idsOf(p.aVerificar)), JSON.stringify([...historicalInCartera].sort((a, b) => a - b)), "A verificar = los 5 históricos en cartera");
    assertEqual(p.enCartera.length, 0, "En cartera vacía");
    for (const id of historicalInCartera) assertEqual((await checkRow(id)).status, "en_cartera", `status del cheque ${id} sin cambios`);
    assertEqual(p.totals.aVerificar.count, 5, "total A verificar (cantidad)");
    assertEqual(p.totals.aVerificar.amountCents, (50000 + 20000 + 30000 + 15000 + 12000) * 100, "total A verificar (importe)");
  });

  await check("K2. un cheque de una rendición vieja NO pasa a Utilizados: sigue A verificar y muestra la rendición como dato", async () => {
    const alloc = await db.select().from(schema.remittanceAllocations).where(eq(schema.remittanceAllocations.receivedCheckId, histRendered.checkId)).all();
    assertEqual(alloc.length, 1, "la rendición vieja tiene una allocation con este cheque");
    const p = await portfolio();
    assertEqual(groupOf(p, histRendered.checkId), "a_verificar", "grupo");
    const item = p.aVerificar.find((r) => r.id === histRendered.checkId);
    assertEqual(item.historicalRemittances.length, 1, "una rendición informada");
    assertEqual(item.historicalRemittances[0].remittanceId, oldRemittanceId, "id de la rendición");
    assertEqual(item.canConfirmCustody, true, "se puede confirmar si se lo encuentra");
    assertEqual((await checkRow(histRendered.checkId)).deliveredAt, null, "sin fecha de entrega inventada");
  });

  await check("K3. anulados no se listan; un cheque entregado aparece solo en Utilizados", async () => {
    const p = await portfolio();
    assertEqual(groupOf(p, alreadyCancelled.checkIds[0]!), null, "cheque anulado fuera de la cartera");
    assertEqual((await checkRow(alreadyCancelled.checkIds[0]!)).custodyVerification, null, "el backfill no marcó el anulado");
    assertEqual(JSON.stringify(idsOf(p.utilizados)), JSON.stringify([histDelivered.checkId]), "Utilizados");
    assertEqual((await checkRow(histDelivered.checkId)).custodyVerification, null, "el backfill no marcó el entregado");
  });

  await check("K4. cheques nuevos (lote y pago individual) recibidos después de la 0038 aparecen directo En cartera", async () => {
    const nb = await batchWithCheque(40000, 2);
    const np = await paymentWithCheque(7000);
    const p = await portfolio();
    assertEqual(groupOf(p, nb.checkIds[0]!), "en_cartera", "cheque nuevo de lote");
    assertEqual(groupOf(p, np.checkId), "en_cartera", "cheque nuevo de pago individual");
    const item = p.enCartera.find((r) => r.id === np.checkId);
    assertEqual(item.custodyVerification, null, "sin verificación pendiente");
    assertEqual(item.canConfirmCustody, false, "no hay nada que confirmar");
    assertEqual(item.origin.type, "payment", "origen pago");
    assertEqual(p.enCartera.find((r) => r.id === nb.checkIds[0]).origin.type, "batch", "origen lote");
    assertEqual(p.totals.enCartera.amountCents, (40000 + 7000) * 100, "total En cartera");
  });

  await check("K5. confirmar un histórico lo pasa a En cartera con quién y cuándo; sin cambiar status ni Caja", async () => {
    const caja0 = await cajaCheque();
    const r = await call("POST", `/cash/check-portfolio/${histBatch.checkIds[0]}/confirm-custody`, {});
    assertEqual(r.status, 200, `confirmar (${JSON.stringify(r.body)})`);
    assertEqual(r.body.group, "en_cartera", "grupo devuelto");
    assertEqual(r.body.check.custodyVerifiedByName, "QA Cartera Admin", "quién");
    assertTrue(r.body.check.custodyVerifiedAt != null, "cuándo");
    const row = await checkRow(histBatch.checkIds[0]!);
    assertEqual(row.status, "en_cartera", "status sin cambios");
    assertEqual(row.custodyVerification, "verificado", "verificado");
    assertEqual(row.custodyVerifiedBy, adminId, "verified_by");
    const p = await portfolio();
    assertEqual(groupOf(p, histBatch.checkIds[0]!), "en_cartera", "ahora En cartera");
    const caja1 = await cajaCheque();
    assertEqual(caja1.cheque, caja0.cheque, "Caja: cobrado con cheque sin rendir no cambia");
    assertEqual(caja1.total, caja0.total, "Caja: total pendiente no cambia");
  });

  await check("K6. confirmar dos veces, un cheque nuevo, uno entregado, uno anulado o inexistente → rechazado sin cambios", async () => {
    const again = await call("POST", `/cash/check-portfolio/${histBatch.checkIds[0]}/confirm-custody`, {});
    assertEqual(again.status, 409, "segunda confirmación");
    assertEqual(again.body.code, "CHECK_NOT_PENDING_VERIFICATION", "código");
    const p = await portfolio();
    const newId = p.enCartera.find((r) => r.custodyVerification == null).id;
    assertEqual((await call("POST", `/cash/check-portfolio/${newId}/confirm-custody`, {})).status, 409, "cheque nuevo");
    assertEqual((await call("POST", `/cash/check-portfolio/${histDelivered.checkId}/confirm-custody`, {})).status, 409, "utilizado");
    assertEqual((await call("POST", `/cash/check-portfolio/${alreadyCancelled.checkIds[0]}/confirm-custody`, {})).status, 409, "anulado");
    assertEqual((await call("POST", `/cash/check-portfolio/999999/confirm-custody`, {})).status, 404, "inexistente");
    assertEqual((await call("POST", `/cash/check-portfolio/abc/confirm-custody`, {})).status, 400, "id inválido");
    assertEqual((await checkRow(histDelivered.checkId)).custodyVerification, null, "el entregado sigue igual");
  });

  await check("K7. cheque en_cartera con el cobro anulado (dato legacy): A verificar marcado y no se puede confirmar", async () => {
    const p = await portfolio();
    const item = p.aVerificar.find((r) => r.id === histStale.checkIds[0]);
    assertTrue(!!item, "listado en A verificar");
    assertEqual(item.originCancelled, true, "marcado como cobro anulado");
    assertEqual(item.canConfirmCustody, false, "sin botón de confirmar");
    const r = await call("POST", `/cash/check-portfolio/${histStale.checkIds[0]}/confirm-custody`, {});
    assertEqual(r.status, 409, "confirmar rechazado");
    assertEqual(r.body.code, "CHECK_ORIGIN_CANCELLED", "código");
    assertEqual((await checkRow(histStale.checkIds[0]!)).custodyVerification, "pendiente", "sigue pendiente");
  });

  await check("K8. anular el cobro de un cheque A verificar sigue funcionando: el cheque pasa a anulado y sale de la cartera", async () => {
    const r = await call("POST", `/payment-batches/${histCancelledLater.batchId}/cancel`, { confirm: true, reason: null });
    assertEqual(r.status, 200, `anular (${JSON.stringify(r.body)})`);
    assertEqual((await checkRow(histCancelledLater.checkIds[0]!)).status, "anulado", "cheque anulado");
    assertEqual(groupOf(await portfolio(), histCancelledLater.checkIds[0]!), null, "fuera de la cartera");
    const conf = await call("POST", `/cash/check-portfolio/${histCancelledLater.checkIds[0]}/confirm-custody`, {});
    assertEqual(conf.status, 409, "ya no se puede confirmar");
  });

  await check("K9. solo administradores: un usuario común recibe 403 en el listado y al confirmar", async () => {
    assertEqual((await call("GET", "/cash/check-portfolio", undefined, SESSION_ID_NON_ADMIN)).status, 403, "listado");
    const r = await call("POST", `/cash/check-portfolio/${histPayment.checkId}/confirm-custody`, {}, SESSION_ID_NON_ADMIN);
    assertEqual(r.status, 403, "confirmar");
    assertEqual((await checkRow(histPayment.checkId)).custodyVerification, "pendiente", "sin cambios");
    assertEqual((await call("GET", "/cash/check-portfolio", undefined, "sesion-inexistente")).status, 401, "sin sesión");
  });

  await check("K10. cada cheque aparece en un solo grupo y los totales cuadran con las filas", async () => {
    const p = await portfolio();
    const all = [...p.enCartera, ...p.aVerificar, ...p.utilizados].map((r) => r.id);
    assertEqual(new Set(all).size, all.length, "sin repetidos entre grupos");
    for (const [key, rows] of [["enCartera", p.enCartera], ["aVerificar", p.aVerificar], ["utilizados", p.utilizados]] as const) {
      assertEqual(p.totals[key].count, rows.length, `${key}: cantidad`);
      assertEqual(p.totals[key].amountCents, rows.reduce((s: number, r: any) => s + r.amountCents, 0), `${key}: importe`);
    }
    const active = await db.select().from(schema.receivedChecks).where(inArray(schema.receivedChecks.status, ["en_cartera", "entregado_compania"])).all();
    assertEqual(all.length, active.length, "todos los cheques no anulados están listados");
  });
}

main()
  .catch((e) => results.push({ name: "setup", pass: false, message: String(e?.stack ?? e) }))
  .finally(() => {
    console.log(`RESULT_JSON:${JSON.stringify({ results })}`);
    process.exit(results.length > 0 && results.every((r) => r.pass) ? 0 : 1);
  });

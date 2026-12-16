/**
 * Runner de PROCESO HIJO para payment-reimputation.test.ts — reimputación
 * puntual de un pago hijo de lote con registro de auditoría (migración 0041).
 *
 * Reproduce el caso real con la API real (app.fetch): un lote del 17/11 con el
 * pago de la cuota de DICIEMBRE y otro pago, rendido con ítem y asignación
 * propios; NOVIEMBRE en «pagada» sin respaldo (estado cambiado con el lápiz);
 * importe 95.138,01. La corrección mueve el pago a noviembre.
 *
 * SQLite descartable creada acá (support/disposable-db.ts, incluye la 0041).
 * Nunca dev.db ni Turso. Datos 100% ficticios. Imprime "RESULT_JSON:{...}" y
 * sale 0 solo si todo pasó.
 */
import { Database } from "bun:sqlite";
import { mkdtempSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { buildDisposableSchema } from "./support/disposable-db";

const dbPath = join(mkdtempSync(join(tmpdir(), "payment-reimputation-")), "disposable.db");
if (!dbPath.toLowerCase().startsWith(tmpdir().toLowerCase()) || /dev\.db$/i.test(dbPath)) {
  console.error("REFUSED: la base no es un archivo descartable del directorio temporal.");
  process.exit(1);
}
process.env.NODE_ENV = "test";
process.env.DATABASE_URL = `file:${dbPath}`;
process.env.DATABASE_AUTH_TOKEN = "local-test-disposable";
const RUN_CLI = join(import.meta.dir, "..", "..", "lib", "corrections", "run-reimputacion-pago.ts");
const WEB_ROOT = join(import.meta.dir, "..", "..", "..");

interface CheckResult { name: string; pass: boolean; message?: string; detail?: unknown }
const results: CheckResult[] = [];
async function check(name: string, fn: () => Promise<unknown>): Promise<void> {
  try { const detail = await fn(); results.push({ name, pass: true, ...(detail !== undefined ? { detail } : {}) }); }
  catch (e: any) { results.push({ name, pass: false, message: String(e?.stack ?? e?.message ?? e) }); }
}
function eqv(a: unknown, b: unknown, label: string) { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${label}: esperado ${JSON.stringify(b)}, obtuve ${JSON.stringify(a)}`); }
function assert(c: unknown, label: string) { if (!c) throw new Error(label); }

/** Huella de TODA la base (salvo sesiones), para probar "sin cambios". */
function dbHash(): string {
  const d = new Database(dbPath, { readonly: true });
  try {
    const tables = d.query("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name <> 'sessions' ORDER BY name").all() as any[];
    return JSON.stringify(tables.map((t) => [t.name, d.query(`SELECT * FROM "${t.name}" ORDER BY rowid`).all()]));
  } finally { d.close(); }
}
function rawWrite(sql: string): void { const d = new Database(dbPath); try { d.run(sql); } finally { d.close(); } }
function raw<T = any>(sql: string, ...params: any[]): T[] { const d = new Database(dbPath, { readonly: true }); try { return d.query(sql).all(...params) as T[]; } finally { d.close(); } }

async function main(): Promise<void> {
  await buildDisposableSchema(dbPath);
  const { default: app } = await import("../index");
  const { database: db } = await import("../database/index");
  const s = await import("../database/schema");
  const { eq } = await import("drizzle-orm");
  const { createClient } = await import("@libsql/client");
  const { recalculateInstallmentPaymentStatus } = await import("../../lib/payments/installment-status");
  const { evaluateInstallmentsCollectability } = await import("../installment-collectability-loader");
  const { toArgentinaCalendarDay } = await import("../../lib/dates/argentina-date");
  const { recalculateInstallmentStatusSql, validateReimputation, ReimputationRejected } = await import("../../lib/corrections/payment-reimputation");
  const { runReimputationInTransaction } = await import("../../lib/corrections/run-reimputacion-pago");
  const { runAuditReimputation, assessReimputationAgainstPrevious } = await import("../../lib/corrections/audit-reimputacion-pago");
  const today = toArgentinaCalendarDay();
  const libsql = createClient({ url: `file:${dbPath}` });
  const sqlClient = {
    async execute(sql: string, args: any[] = []) { const rs = await libsql.execute({ sql, args }); return { rows: rs.rows as any[] }; },
  };

  const SESSION = "fict-reimp-admin-session";
  const mkUser = async (role: string, active: number, n: string) => (await db.insert(s.users).values({ name: `FICT ${n}`, email: `fict-reimp-${n}@test.local`, password: "x", role, active }).returning({ id: s.users.id }))[0]!.id;
  const adminId = await mkUser("admin", 1, "admin");
  const plainUserId = await mkUser("user", 1, "usuario");
  const inactiveAdminId = await mkUser("admin", 0, "admin-inactivo");
  await db.insert(s.sessions).values({ id: SESSION, userId: adminId, expiresAt: new Date(Date.now() + 86400000) });
  const [co] = await db.insert(s.companies).values({ name: "FICT Compañía" }).returning({ id: s.companies.id });

  async function call(method: string, path: string, body?: unknown) {
    const res = await app.fetch(new Request(`http://localhost/api${path}`, {
      method, headers: { "Content-Type": "application/json", "x-session-id": SESSION }, body: body === undefined ? undefined : JSON.stringify(body),
    }));
    const text = await res.text(); let json: any = text; try { json = JSON.parse(text); } catch { /* texto */ }
    return { status: res.status, body: json };
  }
  const ok = (r: any, what: string) => { if (r.status >= 300) throw new Error(`${what} -> ${r.status} ${JSON.stringify(r.body)}`); return r.body; };

  const AMOUNT = 95138.01;
  const AMOUNT_CENTS = 9513801;
  let seq = 0;
  async function policy(amount = AMOUNT) {
    const n = ++seq;
    const [ins] = await db.insert(s.insureds).values({ name: `FICT Asegurado ${n}`, createdBy: adminId }).returning({ id: s.insureds.id });
    const [p] = await db.insert(s.policies).values({
      policyNumber: `FICT-REIMP-${n}`, type: "automotor", status: "activa", companyId: co!.id, insuredId: ins!.id,
      startDate: "2026-08-09", endDate: "2027-02-09", isRebilling: 0, createdBy: adminId,
    }).returning({ id: s.policies.id, policyNumber: s.policies.policyNumber });
    const mk = async (number: number, dueDate: string, status: string) => (await db.insert(s.policyInstallments).values({
      policyId: p!.id, number, dueDate, amount, status, rendered: 0,
    }).returning({ id: s.policyInstallments.id }))[0]!.id;
    return { policyId: p!.id, policyNumber: p!.policyNumber, nov: await mk(3, "2026-11-09", "vencida"), dic: await mk(4, "2026-12-09", "pendiente"), ene: await mk(5, "2027-01-09", "pendiente") };
  }
  async function realCase(opts: { novAmount?: number } = {}) {
    const P = await policy();
    if (opts.novAmount != null) ok(await call("PUT", `/installments/${P.nov}`, { amount: opts.novAmount }), "importe nov");
    const Q = await policy(50000);
    const batch = ok(await call("POST", "/payment-batches", {
      paymentDate: "2026-11-17",
      items: [{ source: "installment", installmentId: P.dic }, { source: "installment", installmentId: Q.nov }],
      splits: [{ method: "efectivo", amount: AMOUNT + 50000 }],
    }), "crear lote");
    const children = await db.select().from(s.payments).where(eq(s.payments.batchId, batch.id)).all();
    const payP = children.find((c: any) => c.installmentId === P.dic)!;
    const payQ = children.find((c: any) => c.installmentId === Q.nov)!;
    const rem = ok(await call("POST", "/remittances", {
      date: "2026-11-20", canal: "directo", paymentBreakdown: { efectivo: AMOUNT + 50000 },
      items: [
        { source: "payment", sourceId: payP.id, amount: AMOUNT, paymentMethod: "efectivo", debtorStatus: "pagado", clientName: "x", policyNumber: P.policyNumber, companyName: "x" },
        { source: "payment", sourceId: payQ.id, amount: 50000, paymentMethod: "efectivo", debtorStatus: "pagado", clientName: "x", policyNumber: Q.policyNumber, companyName: "x" },
      ],
    }), "rendir");
    ok(await call("PUT", `/installments/${P.nov}`, { status: "pagada" }), "nov pagada con el lápiz");
    return { P, Q, batchId: batch.id as number, paymentId: payP.id as number, remittanceId: rem.id as number };
  }
  const REASON = "La compañía aplicó el pago a noviembre; quedó vinculado a diciembre por error (caso ficticio).";
  const params = (c: any, extra: Record<string, unknown> = {}) => ({
    paymentId: c.paymentId, batchId: c.batchId, policyId: c.P.policyId, fromInstallmentId: c.P.dic, toInstallmentId: c.P.nov,
    expectedAmountCents: AMOUNT_CENTS, authorizedBy: adminId, reason: REASON, ...extra,
  });
  const ids = (c: any) => ({ paymentId: c.paymentId, batchId: c.batchId, policyId: c.P.policyId, fromInstallmentId: c.P.dic, toInstallmentId: c.P.nov });
  const run = (p: any, commit = true) => runReimputationInTransaction(libsql, p, { commit });
  async function rejected(p: any): Promise<string[]> {
    try { await run(p); } catch (e) { if (e instanceof ReimputationRejected) return (e as any).failures; throw e; }
    throw new Error("se esperaba rechazo y se aplicó");
  }
  const inst = async (id: number) => db.select().from(s.policyInstallments).where(eq(s.policyInstallments.id, id)).get();
  const offered = async (policyId: number, policyNumber: string) => {
    const ind = ok(await call("GET", `/installments/pending-for-payment?policyId=${policyId}&paymentDate=${today}`), "pendientes individual");
    const lote = ok(await call("GET", `/installments/pending-for-payment?search=${encodeURIComponent(policyNumber)}`), "pendientes lote");
    return { individual: ind.map((x: any) => x.installmentId).sort(), lote: lote.filter((x: any) => x.policyId === policyId).map((x: any) => x.installmentId).sort() };
  };
  const reasonFile = join(mkdtempSync(join(tmpdir(), "reimp-motivo-")), "motivo.txt");
  writeFileSync(reasonFile, REASON, "utf8");
  async function cli(args: string[], url = `file:${dbPath}`) {
    const env = { ...process.env }; delete env.DATABASE_AUTH_TOKEN;
    env.DATABASE_URL = url;
    const proc = Bun.spawn([process.execPath, "--no-env-file", RUN_CLI, ...args], { env, cwd: WEB_ROOT, stdout: "pipe", stderr: "pipe" });
    const [out, , code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    const i = out.lastIndexOf("RESULT_JSON:");
    return { code, json: i >= 0 ? JSON.parse(out.slice(i + 12).trim()) : null, out };
  }
  const cliArgs = (c: any, extra: string[] = []) => [
    "--payment", String(c.paymentId), "--batch", String(c.batchId), "--policy", String(c.P.policyId),
    "--from", String(c.P.dic), "--to", String(c.P.nov), "--amount-cents", String(AMOUNT_CENTS),
    "--authorized-by", String(adminId), "--reason-file", reasonFile, ...extra,
  ];

  // ═══ Caso principal ═══
  const C = await realCase();
  const before = {
    caja: ok(await call("GET", "/cash/summary"), "caja antes"),
    remItems: ok(await call("GET", `/remittances/${C.remittanceId}/items`), "items antes"),
    rems: ok(await call("GET", "/remittances"), "rendiciones antes"),
    batch: ok(await call("GET", `/payment-batches/${C.batchId}`), "lote antes"),
    pay: await db.select().from(s.payments).where(eq(s.payments.id, C.paymentId)).get(),
    audit: await runAuditReimputation(sqlClient, ids(C)),
  };

  await check("R0. punto de partida = caso real: pago en dic, rendido con ítem y asignación propios; nov «pagada» sin respaldo; auditoría «pendiente»", async () => {
    eqv([before.pay.installmentId, before.pay.rendered, before.pay.batchId, before.pay.periodMonth, before.pay.dueDate], [C.P.dic, 1, C.batchId, null, null], "pago");
    eqv(raw("SELECT source FROM remittance_items WHERE source_id = ? AND source = 'payment'", C.paymentId).length, 1, "ítem propio");
    eqv(raw("SELECT id FROM remittance_allocations WHERE payment_id = ?", C.paymentId).length, 1, "asignación propia");
    eqv([(await inst(C.P.nov))!.status, (await inst(C.P.dic))!.status], ["pagada", "pagada"], "estados");
    eqv([before.audit.phase, before.audit.alerts], ["pendiente", []], "auditoría");
  });

  await check("R1. ensayo por la línea de comandos (sin --commit): exit 0, valida todo, revierte; base idéntica y auditoría «no_aplicada»", async () => {
    const h = dbHash();
    const r = await cli(cliArgs(C));
    eqv([r.code, r.json?.mode, r.json?.outcome], [0, "dry-run", "rolled_back"], `cli ${r.out.slice(-500)}`);
    eqv([r.json.report.to.statusAfter, r.json.report.from.statusAfter], ["pagada", today > "2026-12-09" ? "vencida" : "pendiente"], "resultado simulado");
    assert(!JSON.stringify(r.json).includes(REASON), "el motivo no se imprime");
    eqv(dbHash() === h, true, "base sin cambios");
    eqv(assessReimputationAgainstPrevious(before.audit, await runAuditReimputation(sqlClient, ids(C))).verdict, "no_aplicada", "veredicto");
  });

  await check("R2. la regla general no se relaja: PUT /payments sigue rechazando cambiar la cuota del pago (409)", async () => {
    eqv((await call("PUT", `/payments/${C.paymentId}`, { installmentId: C.P.nov })).status, 409, "status");
    eqv((await db.select().from(s.payments).where(eq(s.payments.id, C.paymentId)).get())!.installmentId, C.P.dic, "sin cambio");
  });

  await check("A1. si falla el registro de auditoría, tampoco se mueve el pago: todo revertido y sin evento", async () => {
    rawWrite("CREATE TRIGGER test_falla_registro BEFORE INSERT ON payment_imputation_corrections BEGIN SELECT RAISE(ABORT, 'falla simulada del registro'); END");
    try {
      const h = dbHash();
      let error = "";
      try { await run(params(C)); } catch (e: any) { error = String(e?.message ?? e); }
      assert(/falla simulada del registro/.test(error), `debía fallar por el registro: ${error}`);
      eqv((await db.select().from(s.payments).where(eq(s.payments.id, C.paymentId)).get())!.installmentId, C.P.dic, "el pago sigue en dic");
      eqv([(await inst(C.P.nov))!.status, (await inst(C.P.dic))!.status], ["pagada", "pagada"], "estados sin cambios");
      eqv(raw("SELECT id FROM payment_imputation_corrections").length, 0, "sin evento");
      eqv(dbHash() === h, true, "base idéntica");
      const r = await cli([...cliArgs(C), "--commit"]);
      eqv([r.code, r.json?.outcome], [1, "aborted"], "la línea de comandos también aborta (exit 1)");
      eqv(dbHash() === h, true, "base idéntica tras la línea de comandos");
    } finally { rawWrite("DROP TRIGGER test_falla_registro"); }
  });

  await check("R3. --commit por la línea de comandos: el pago queda en nov; nov «pagada» con ese respaldo; dic vuelve a pendiente/vencida", async () => {
    const r = await cli([...cliArgs(C), "--commit"]);
    eqv([r.code, r.json?.mode, r.json?.outcome], [0, "commit", "committed"], `cli ${r.out.slice(-500)}`);
    eqv((await db.select().from(s.payments).where(eq(s.payments.id, C.paymentId)).get())!.installmentId, C.P.nov, "pago → nov");
    eqv((await inst(C.P.nov))!.status, "pagada", "nov");
    eqv(raw("SELECT id, status FROM payments WHERE installment_id = ?", C.P.nov).map((p: any) => [p.id, p.status]), [[C.paymentId, "confirmado"]], "respaldo de nov");
    eqv((await inst(C.P.dic))!.status, today > "2026-12-09" ? "vencida" : "pendiente", "dic");
    eqv([raw("SELECT id FROM payments WHERE installment_id = ?", C.P.dic).length, (await inst(C.P.dic))!.rendered], [0, 0], "dic sin pagos ni rendición");
    return r.json.report;
  });

  await check("E1. el evento registra quién autorizó, cuándo, el motivo, el pago, el lote, la póliza, las cuotas, el importe y los estados", async () => {
    const ev = raw("SELECT * FROM payment_imputation_corrections")[0] as any;
    eqv(raw("SELECT id FROM payment_imputation_corrections").length, 1, "un evento");
    eqv([ev.payment_id, ev.payment_batch_id, ev.policy_id, ev.from_installment_id, ev.to_installment_id, ev.amount_cents],
      [C.paymentId, C.batchId, C.P.policyId, C.P.dic, C.P.nov, AMOUNT_CENTS], "vínculos e importe");
    eqv([ev.from_status_before, ev.from_status_after, ev.to_status_before, ev.to_status_after],
      ["pagada", today > "2026-12-09" ? "vencida" : "pendiente", "pagada", "pagada"], "estados antes/después");
    eqv([ev.authorized_by, ev.reason], [adminId, REASON], "quién y por qué");
    assert(Math.abs(Number(ev.created_at) - Date.now() / 1000) < 600, `cuándo (${ev.created_at})`);
  });

  await check("E2. el registro es de solo alta: el evento no se edita ni se borra", async () => {
    let u = "", d = "";
    try { rawWrite("UPDATE payment_imputation_corrections SET reason = 'otro'"); } catch (e: any) { u = String(e?.message); }
    try { rawWrite("DELETE FROM payment_imputation_corrections"); } catch (e: any) { d = String(e?.message); }
    assert(/solo alta/.test(u) && /solo alta/.test(d), `${u} / ${d}`);
    eqv((raw("SELECT reason FROM payment_imputation_corrections")[0] as any).reason, REASON, "sin cambios");
  });

  await check("E3. auditoría: «aplicada» y, contra la anterior, «coincide_con_aplicada»", async () => {
    const post = await runAuditReimputation(sqlClient, ids(C));
    eqv([post.phase, post.alerts, post.events.length], ["aplicada", [], 1], "fase");
    eqv(assessReimputationAgainstPrevious(before.audit, post).verdict, "coincide_con_aplicada", "veredicto");
  });

  await check("R4. el pago conserva importe, fecha, lote, estado y rendido; ninguna otra columna cambió", async () => {
    const after = await db.select().from(s.payments).where(eq(s.payments.id, C.paymentId)).get();
    const { installmentId: _a, ...b } = before.pay as any; const { installmentId: _b, ...a } = after as any;
    eqv(a, b, "resto del pago");
    eqv([after!.amount, after!.paymentDate, after!.batchId, after!.status, after!.rendered], [AMOUNT, "2026-11-17", C.batchId, "confirmado", 1], "valores clave");
  });

  await check("R5. pago, lote y rendición no guardan aparte período, vencimiento ni n.º de cuota: nada queda contradictorio", async () => {
    const pay = await db.select().from(s.payments).where(eq(s.payments.id, C.paymentId)).get();
    eqv([pay!.periodMonth, pay!.dueDate], [null, null], "payments.period_month / due_date");
    const forbidden = /installment|due_date|period|cuota|^number$/;
    for (const t of ["remittance_items", "remittance_allocations", "payment_batches", "payment_batch_splits"]) {
      eqv(raw(`PRAGMA table_info(${t})`).map((c: any) => c.name).filter((n: string) => forbidden.test(n)), [], `columnas de cuota/período en ${t}`);
    }
  });

  await check("R6. Caja idéntica (GET /cash/summary antes = después)", async () => {
    eqv(ok(await call("GET", "/cash/summary"), "caja después"), before.caja, "resumen de Caja");
  });

  await check("R7. la rendición conserva su historial: mismos ítems, asignaciones, importes y listado", async () => {
    eqv(ok(await call("GET", `/remittances/${C.remittanceId}/items`), "items después"), before.remItems, "ítems");
    eqv(ok(await call("GET", "/remittances"), "rendiciones después"), before.rems, "listado");
    eqv(raw("SELECT id FROM remittance_allocations WHERE payment_id = ?", C.paymentId).length, 1, "asignación del pago");
  });

  await check("R8. el lote conserva encabezado, medios e integridad; su detalle muestra la cuota de nov", async () => {
    const after = ok(await call("GET", `/payment-batches/${C.batchId}`), "lote después");
    eqv([after.batch, after.splits, after.integrity], [before.batch.batch, before.batch.splits, before.batch.integrity], "encabezado, medios e integridad");
    eqv([before.batch.items.find((i: any) => i.payment.id === C.paymentId).installment.number, after.items.find((i: any) => i.payment.id === C.paymentId).installment.number], [4, 3], "cuota mostrada");
  });

  await check("R9. dic vuelve a ofrecerse para cobrar (individual y lote) y es cobrable; nov no se ofrece", async () => {
    const o = await offered(C.P.policyId, C.P.policyNumber);
    assert(o.individual.includes(C.P.dic) && o.lote.includes(C.P.dic), `dic ofrecida ${JSON.stringify(o)}`);
    assert(!o.individual.includes(C.P.nov) && !o.lote.includes(C.P.nov), "nov no ofrecida");
    const { results: r } = await evaluateInstallmentsCollectability(db, [C.P.dic], today);
    assert(r.get(C.P.dic)?.collectable, `dic cobrable: ${JSON.stringify(r.get(C.P.dic))}`);
  });

  await check("R10. cobrar dic después funciona y no duplica: un pago por cuota", async () => {
    ok(await call("POST", "/payments", { policyId: C.P.policyId, installmentId: C.P.dic, amount: AMOUNT, paymentDate: today, status: "confirmado", splits: [{ method: "efectivo", amount: AMOUNT }] }), "cobrar dic");
    eqv([(await inst(C.P.nov))!.status, (await inst(C.P.dic))!.status], ["pagada", "pagada"], "estados");
    eqv([raw("SELECT id FROM payments WHERE installment_id = ?", C.P.nov).length, raw("SELECT id FROM payments WHERE installment_id = ?", C.P.dic).length], [1, 1], "pagos por cuota");
  });

  await check("R11. repetir la corrección se rechaza (el pago ya no está en dic) sin cambios ni evento nuevo", async () => {
    const h = dbHash();
    const f = await rejected(params(C));
    assert(f.includes("pago_vinculado_a_cuota_origen"), JSON.stringify(f));
    eqv(dbHash() === h, true, "sin cambios");
  });

  await check("R12. revertir con la misma herramienta en sentido inverso: el vínculo vuelve a dic, quedan ambos eventos, Caja y la rendición no cambian", async () => {
    const C2 = await realCase();
    const caja0 = ok(await call("GET", "/cash/summary"), "caja inicial");
    const remItems0 = ok(await call("GET", `/remittances/${C2.remittanceId}/items`), "items iniciales");
    const rems0 = ok(await call("GET", "/remittances"), "rendiciones iniciales");
    const batch0 = ok(await call("GET", `/payment-batches/${C2.batchId}`), "lote inicial");
    const pay0 = await db.select().from(s.payments).where(eq(s.payments.id, C2.paymentId)).get();
    const audit0 = await runAuditReimputation(sqlClient, ids(C2));
    eqv(audit0.phase, "pendiente", "auditoría inicial");

    // Ida (dic → nov) y auditoría intermedia.
    const fwd = await cli([...cliArgs(C2), "--commit"]);
    eqv([fwd.code, fwd.json?.outcome], [0, "committed"], `ida ${fwd.out.slice(-300)}`);
    const audit1 = await runAuditReimputation(sqlClient, ids(C2));
    eqv([audit1.phase, assessReimputationAgainstPrevious(audit0, audit1).verdict], ["aplicada", "coincide_con_aplicada"], "auditoría tras la ida");

    // Vuelta (nov → dic) con la MISMA herramienta, ids invertidos y su propio motivo.
    const backReason = join(mkdtempSync(join(tmpdir(), "reimp-motivo-vuelta-")), "motivo.txt");
    writeFileSync(backReason, "Reversión de la corrección anterior (caso ficticio).", "utf8");
    const backArgs = [
      "--payment", String(C2.paymentId), "--batch", String(C2.batchId), "--policy", String(C2.P.policyId),
      "--from", String(C2.P.nov), "--to", String(C2.P.dic), "--amount-cents", String(AMOUNT_CENTS),
      "--authorized-by", String(adminId), "--reason-file", backReason,
    ];
    const dry = await cli(backArgs);
    eqv([dry.code, dry.json?.outcome], [0, "rolled_back"], "ensayo de la vuelta");
    const back = await cli([...backArgs, "--commit"]);
    eqv([back.code, back.json?.outcome], [0, "committed"], `vuelta ${back.out.slice(-300)}`);

    // El vínculo se restaura; el resto del pago no cambió.
    const pay2 = await db.select().from(s.payments).where(eq(s.payments.id, C2.paymentId)).get();
    eqv(pay2!.installmentId, C2.P.dic, "pago de vuelta en dic");
    const { installmentId: _x, ...p0 } = pay0 as any; const { installmentId: _y, ...p2 } = pay2 as any;
    eqv(p2, p0, "resto del pago idéntico");
    eqv((await inst(C2.P.dic))!.status, "pagada", "dic pagada con su pago");
    // Nov NO vuelve a su «pagada» manual: el recálculo la deja vencida/pendiente (documentado en la guía).
    eqv((await inst(C2.P.nov))!.status, today > "2026-11-09" ? "vencida" : "pendiente", "nov recalculada");

    // Ambos eventos, en orden, con sus estados y quién los autorizó.
    const evs = raw("SELECT * FROM payment_imputation_corrections WHERE payment_id = ? ORDER BY id", C2.paymentId) as any[];
    eqv(evs.map((e) => [e.from_installment_id, e.to_installment_id, e.from_status_before, e.from_status_after, e.to_status_before, e.to_status_after, e.authorized_by]), [
      [C2.P.dic, C2.P.nov, "pagada", today > "2026-12-09" ? "vencida" : "pendiente", "pagada", "pagada", adminId],
      [C2.P.nov, C2.P.dic, "pagada", today > "2026-11-09" ? "vencida" : "pendiente", today > "2026-12-09" ? "vencida" : "pendiente", "pagada", adminId],
    ], "dos eventos");
    assert(evs[0].reason !== evs[1].reason, "cada evento con su motivo");

    // Caja, rendición y lote idénticos a antes de la ida.
    eqv(ok(await call("GET", "/cash/summary"), "caja final"), caja0, "Caja");
    eqv(ok(await call("GET", `/remittances/${C2.remittanceId}/items`), "items finales"), remItems0, "ítems de la rendición");
    eqv(ok(await call("GET", "/remittances"), "rendiciones finales"), rems0, "listado de rendiciones");
    const batch2 = ok(await call("GET", `/payment-batches/${C2.batchId}`), "lote final");
    eqv([batch2.batch, batch2.splits, batch2.integrity, batch2.items.map((i: any) => i.installment?.id)],
      [batch0.batch, batch0.splits, batch0.integrity, batch0.items.map((i: any) => i.installment?.id)], "lote");

    // Auditoría: «pendiente» de nuevo; contra la intermedia y contra la inicial, «coincide_con_revertida».
    const audit2 = await runAuditReimputation(sqlClient, ids(C2));
    eqv([audit2.phase, audit2.alerts, audit2.events.length], ["pendiente", [], 2], "auditoría final");
    eqv(assessReimputationAgainstPrevious(audit1, audit2).verdict, "coincide_con_revertida", "contra la intermedia");
    eqv(assessReimputationAgainstPrevious(audit0, audit2).verdict, "coincide_con_revertida", "contra la inicial");

    // Una segunda ida vuelve a ser posible y queda como tercer evento.
    const again = await run(params(C2));
    eqv([again.outcome, again.report.to.statusAfter], ["committed", "pagada"], "segunda ida");
    eqv(raw("SELECT id FROM payment_imputation_corrections WHERE payment_id = ?", C2.paymentId).length, 3, "tres eventos");
    eqv((await runAuditReimputation(sqlClient, ids(C2))).phase, "aplicada", "auditoría tras la segunda ida");
  });

  // ═══ Validaciones de autorización y motivo ═══
  const negative = async (name: string, prepare: (c: any) => Promise<any>, expected: string, opts: any = {}) => {
    await check(name, async () => {
      const c = await realCase(opts);
      const extra = (await prepare(c)) ?? {};
      const h = dbHash();
      const f = await rejected(params(c, extra));
      assert(f.includes(expected), `fallas ${JSON.stringify(f)}`);
      eqv(dbHash() === h, true, "sin cambios");
      return f;
    });
  };
  await negative("V1. autoriza un usuario que no es administrador → rechaza", async () => ({ authorizedBy: plainUserId }), "autoriza_un_administrador_activo");
  await negative("V2. autoriza un administrador suspendido → rechaza", async () => ({ authorizedBy: inactiveAdminId }), "autoriza_un_administrador_activo");
  await negative("V3. autoriza un usuario inexistente → rechaza", async () => ({ authorizedBy: 999999 }), "autoriza_un_administrador_activo");
  await negative("V4. motivo vacío → rechaza", async () => ({ reason: "   " }), "motivo_obligatorio");

  // ═══ Resguardos del ensayo ═══
  await negative("N1. nov con un pago propio confirmado → rechaza", async (c) => {
    await call("PUT", `/installments/${c.P.nov}`, { status: "vencida" });
    ok(await call("POST", "/payments", { policyId: c.P.policyId, installmentId: c.P.nov, amount: AMOUNT, paymentDate: "2026-11-10", status: "confirmado", splits: [{ method: "efectivo", amount: AMOUNT }] }), "pago nov");
  }, "destino_sin_pagos");
  await negative("N2. nov con un pago confirmado por OTRO importe → rechaza (no se trata como «sin pago»)", async (c) => {
    await db.insert(s.payments).values({ policyId: c.P.policyId, installmentId: c.P.nov, amount: 90000, paymentMethod: "efectivo", paymentDate: "2026-11-10", status: "confirmado" });
  }, "destino_sin_pagos");
  await negative("N3. nov con marca «Pagada (histórico)» → rechaza", async (c) => {
    await call("PUT", `/installments/${c.P.nov}`, { status: "vencida" });
    ok(await call("POST", `/policies/${c.P.policyId}/installments/historical-paid/mark`, { installmentIds: [c.P.nov], reason: "FICT" }), "marcar");
  }, "destino_sin_marca_historica");
  await negative("N4. nov rendida como adeudada → rechaza", async (c) => {
    await call("PUT", `/installments/${c.P.nov}`, { status: "vencida" });
    ok(await call("POST", "/remittances", { date: "2026-11-21", canal: "efectivo", paymentBreakdown: { efectivo: AMOUNT },
      items: [{ source: "installment", sourceId: c.P.nov, amount: AMOUNT, debtorStatus: "adeudado", clientName: "x", policyNumber: c.P.policyNumber, companyName: "x" }] }), "rendir adeudada");
  }, "destino_no_rendida_ni_en_rendicion");
  await negative("N5. importes distintos entre cuotas → rechaza", async () => {}, "importe_cuota_destino_igual", { novAmount: 95000 });
  await negative("N6. el pago tiene recargo Pronto Pago → rechaza", async (c) => {
    await db.insert(s.cashEntries).values({ clientName: "x", amount: 800, paymentMethod: "lote", paymentDate: "2026-11-17", entryType: "pronto_pago_surcharge", paymentId: c.paymentId, rendered: 0 });
  }, "sin_recargo_pronto_pago");
  await negative("N7. póliza equivocada en los parámetros → rechaza", async (c) => ({ policyId: c.Q.policyId }), "pago_de_la_poliza");
  await negative("N8. el pago guarda un período propio → rechaza (quedaría contradictorio)", async (c) => {
    await db.update(s.payments).set({ periodMonth: "2026-12" }).where(eq(s.payments.id, c.paymentId));
  }, "pago_sin_periodo_ni_vencimiento_propios");

  await check("D1. destinos de la línea de comandos: ensayo contra URL remota → exit 2 sin conectar; motivo faltante → exit 2", async () => {
    const remote = await cli(cliArgs(C), "libsql://ejemplo-ficticio.invalid");
    eqv([remote.code, remote.json?.outcome], [2, "refused"], "remota");
    const noReason = await cli(cliArgs(C).filter((a, i, arr) => a !== "--reason-file" && arr[i - 1] !== "--reason-file"));
    eqv(noReason.code, 2, "sin motivo");
  });

  await check("D2. sin la migración 0041 la corrección se rechaza («falta_migracion_0041»)", async () => {
    const pre = join(mkdtempSync(join(tmpdir(), "reimp-sin-0041-")), "disposable.db");
    await buildDisposableSchema(pre, { excludeSql: ["0041_payment_imputation_corrections.sql"] });
    const d = new Database(pre);
    try {
      const c2 = { async execute(sql: string, p: any[] = []) { const st = d.prepare(sql); try { return { rows: st.all(...p) as any[] }; } finally { st.finalize(); } } };
      let f: string[] = [];
      try { await validateReimputation(c2, params(C)); } catch (e: any) { f = e.failures ?? []; }
      eqv(f, ["falta_migracion_0041"], "fallas");
    } finally { d.close(); }
  });

  await check("P1. el recálculo en SQL de la herramienta da el mismo estado que el de la aplicación en todos los casos", async () => {
    const P = await policy(1000);
    const cases: Array<{ due: string; status: string; pays: Array<[number, string]>; mark?: boolean }> = [
      { due: "2026-11-01", status: "pagada", pays: [] },
      { due: "2099-01-01", status: "pagada", pays: [] },
      { due: "2026-11-01", status: "vencida", pays: [[1000, "confirmado"]] },
      { due: "2026-11-01", status: "pendiente", pays: [[999, "confirmado"]] },
      { due: "2026-11-01", status: "pagada", pays: [[1000, "anulado"]] },
      { due: "2026-11-01", status: "no_exigible", pays: [] },
      { due: "2026-11-01", status: "duplicada", pays: [] },
      { due: "2026-11-01", status: "vencida", pays: [], mark: true },
    ];
    const out: string[] = [];
    let n = 100;
    for (const c of cases) {
      const pair: number[] = [];
      for (let k = 0; k < 2; k++) {
        const [row] = await db.insert(s.policyInstallments).values({ policyId: P.policyId, number: ++n, dueDate: c.due, amount: 1000, status: c.status === "duplicada" ? "pendiente" : c.status, rendered: 0 }).returning({ id: s.policyInstallments.id });
        const id = row!.id;
        if (c.status === "duplicada") rawWrite(`UPDATE policy_installments SET status = 'duplicada', duplicate_of_installment_id = ${P.nov}, invalidated_at = 1, invalidated_by = ${adminId}, invalidation_reason = 'FICT' WHERE id = ${id}`);
        for (const [amt, st] of c.pays) await db.insert(s.payments).values({ policyId: P.policyId, installmentId: id, amount: amt, paymentMethod: "efectivo", paymentDate: "2026-11-01", status: st });
        if (c.mark) ok(await call("POST", `/policies/${P.policyId}/installments/historical-paid/mark`, { installmentIds: [id], reason: "FICT" }), "marcar");
        pair.push(id);
      }
      await recalculateInstallmentPaymentStatus(db, pair[0]!);
      await recalculateInstallmentStatusSql(sqlClient, pair[1]!, today);
      const [a, b] = [(await inst(pair[0]!))!.status, (await inst(pair[1]!))!.status];
      eqv(b, a, `caso ${JSON.stringify(c)}`);
      out.push(a);
    }
    return out;
  });

  libsql.close();
}

main()
  .catch((e) => results.push({ name: "setup", pass: false, message: String(e?.stack ?? e) }))
  .finally(() => {
    console.log(`RESULT_JSON:${JSON.stringify({ results })}`);
    process.exit(results.every((r) => r.pass) ? 0 : 1);
  });

/**
 * Runner de PROCESO HIJO para installment-historical-paid.test.ts — cuotas
 * "Pagada (histórico)" (Migración 0040): marcar y revertir en lote desde el
 * detalle de póliza, todo o nada, solo administradores, y concurrencia con
 * cobros y rendiciones.
 *
 * SQLite descartable creada acá con el bootstrap del repo
 * (support/disposable-db.ts, incluye la 0040). Nunca dev.db ni Turso. Datos
 * 100% ficticios (prefijo FICT-HIST). Imprime "RESULT_JSON:{...}" y sale 0
 * solo si todo pasó.
 */
import { Database } from "bun:sqlite";
import { mkdtempSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { buildDisposableSchema } from "./support/disposable-db";

const ADMIN_SESSION = "test-session-hist-admin-001";
const USER_SESSION = "test-session-hist-user-001";
const SUSPENDED_SESSION = "test-session-hist-suspended-001";
const PAYMENT_DATE = "2026-12-10";
const RUNNER_PATH = import.meta.path;

// Modo "trabajador de carrera": un proceso aparte, con su propia conexión a la
// MISMA base descartable, que ejecuta UNA operación HTTP en un instante
// acordado (H12–H14: dos personas operando a la vez desde dos pantallas).
const workerIdx = process.argv.indexOf("--race-worker");
const workerPayload = workerIdx >= 0 ? JSON.parse(process.argv[workerIdx + 1]!) : null;

const dbPath: string = workerPayload ? workerPayload.dbPath : join(mkdtempSync(join(tmpdir(), "installment-historical-paid-")), "disposable.db");
if (!dbPath.toLowerCase().startsWith(tmpdir().toLowerCase()) || /dev\.db$/i.test(dbPath)) {
  console.error("REFUSED: la base no es un archivo descartable del directorio temporal.");
  process.exit(1);
}
process.env.NODE_ENV = "test";
process.env.DATABASE_URL = `file:${dbPath}`;
process.env.DATABASE_AUTH_TOKEN = "local-test-disposable";
if (process.env.DATABASE_URL !== `file:${dbPath}` || process.env.DATABASE_URL.toLowerCase().includes("dev.db")) {
  console.error("REFUSED: DATABASE_URL no apunta exactamente al archivo temporal de este runner.");
  process.exit(1);
}

interface CheckResult { name: string; pass: boolean; message?: string; detail?: unknown }
const results: CheckResult[] = [];
async function check(name: string, fn: () => Promise<unknown>): Promise<void> {
  try { const detail = await fn(); results.push({ name, pass: true, ...(detail !== undefined ? { detail } : {}) }); }
  catch (e: any) { results.push({ name, pass: false, message: String(e?.stack ?? e?.message ?? e) }); }
}
function eqv(actual: unknown, expected: unknown, label: string): void {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error(`${label}: esperado ${JSON.stringify(expected)}, obtuve ${JSON.stringify(actual)}`);
}
function assert(cond: unknown, label: string): void { if (!cond) throw new Error(label); }

/** Lectura directa (solo lectura) de la base descartable, para huellas e invariantes. */
function raw<T = any>(sql: string, ...params: any[]): T[] {
  const db = new Database(dbPath, { readonly: true });
  try { return db.query(sql).all(...params) as T[]; } finally { db.close(); }
}
/** Tablas que marcar/revertir NUNCA deben tocar. */
const UNTOUCHED_TABLES = [
  "payments", "payment_splits", "payment_batches", "payment_batch_splits", "cash_entries", "cash_expenses",
  "remittances", "remittance_items", "remittance_allocations", "insured_account_movements", "received_checks",
];
function sideTablesFingerprint(): Record<string, number> {
  return Object.fromEntries(UNTOUCHED_TABLES.map((t) => [t, (raw<{ c: number }>(`SELECT COUNT(*) AS c FROM ${t}`)[0]!).c]));
}
function installmentRow(id: number) {
  return raw("SELECT id, status, amount, due_date AS dueDate, notes, rendered, historical_paid_event_id AS mark FROM policy_installments WHERE id = ?", id)[0];
}
function eventsOf(id: number) {
  return raw("SELECT id, operation_id AS op, action, previous_status AS prev, new_status AS next, reason, reverts_event_id AS reverts, created_by AS by FROM installment_historical_paid_events WHERE installment_id = ? ORDER BY id", id);
}
const activePayments = (id: number) => raw("SELECT id FROM payments WHERE installment_id = ? AND status <> 'anulado'", id).length;

/** Trabajador de carrera: espera el instante acordado, hace UNA llamada y reporta status/cuerpo. */
async function raceWorker(): Promise<void> {
  const { default: app } = await import("../index");
  const { method, path, body, startAt } = workerPayload;
  const wait = startAt - Date.now();
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  const res = await app.fetch(new Request(`http://localhost/api${path}`, {
    method, headers: { "Content-Type": "application/json", "x-session-id": ADMIN_SESSION }, body: JSON.stringify(body),
  }));
  const text = await res.text();
  let json: any = text; try { json = JSON.parse(text); } catch { /* texto plano */ }
  console.log(`RACE_JSON:${JSON.stringify({ status: res.status, code: json?.code ?? null, error: typeof json === "string" ? json.slice(0, 120) : String(json?.error ?? "").slice(0, 160) })}`);
}

/** Lanza dos trabajadores que hacen su llamada en el mismo instante. */
async function race(a: { method: string; path: string; body: unknown }, b: { method: string; path: string; body: unknown }) {
  const startAt = Date.now() + 2500; // margen para que ambos procesos terminen de cargar la app
  const spawn = (op: typeof a) => {
    const env = { ...process.env };
    delete env.DATABASE_URL;
    delete env.DATABASE_AUTH_TOKEN;
    const proc = Bun.spawn([process.execPath, "--no-env-file", RUNNER_PATH, "--race-worker", JSON.stringify({ ...op, dbPath, startAt })], { env, stdout: "pipe", stderr: "pipe" });
    return Promise.all([new Response(proc.stdout).text(), proc.exited]).then(([out]) => {
      const i = out.lastIndexOf("RACE_JSON:");
      if (i === -1) throw new Error(`trabajador sin resultado: ${out.slice(-300)}`);
      return JSON.parse(out.slice(i + "RACE_JSON:".length).trim()) as { status: number; code: string | null; error: string };
    });
  };
  return Promise.all([spawn(a), spawn(b)]);
}

/** Ejecuta SQL en la base descartable con una conexión aparte (solo para preparar escenarios de prueba). */
function rawWrite(sql: string): void {
  const db = new Database(dbPath);
  try { db.run(sql); } finally { db.close(); }
}

async function main(): Promise<void> {
  await buildDisposableSchema(dbPath);
  const { default: app } = await import("../index");
  const { database: db } = await import("../database/index");
  const schema = await import("../database/schema");
  const { eq } = await import("drizzle-orm");
  const { recalculateInstallmentPaymentStatus } = await import("../../lib/payments/installment-status");
  const { toArgentinaCalendarDay } = await import("../../lib/dates/argentina-date");
  const today = toArgentinaCalendarDay();

  const [admin] = await db.insert(schema.users).values({ name: "FICT-HIST Admin", email: "fict-hist-admin@test.local", password: "x", role: "admin", active: 1 }).returning({ id: schema.users.id });
  const [plain] = await db.insert(schema.users).values({ name: "FICT-HIST Usuario", email: "fict-hist-user@test.local", password: "x", role: "user", active: 1 }).returning({ id: schema.users.id });
  await db.insert(schema.sessions).values({ id: ADMIN_SESSION, userId: admin!.id, expiresAt: new Date(Date.now() + 86400000) });
  await db.insert(schema.sessions).values({ id: USER_SESSION, userId: plain!.id, expiresAt: new Date(Date.now() + 86400000) });
  const [suspended] = await db.insert(schema.users).values({ name: "FICT-HIST Suspendido", email: "fict-hist-susp@test.local", password: "x", role: "user", active: 0 }).returning({ id: schema.users.id });
  await db.insert(schema.sessions).values({ id: SUSPENDED_SESSION, userId: suspended!.id, expiresAt: new Date(Date.now() + 86400000) });
  const [co] = await db.insert(schema.companies).values({ name: "FICT-HIST Compañía" }).returning({ id: schema.companies.id, name: schema.companies.name });

  async function call(method: string, path: string, body?: unknown, session: string | null = ADMIN_SESSION) {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (session) headers["x-session-id"] = session;
    const res = await app.fetch(new Request(`http://localhost/api${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }));
    const text = await res.text(); let json: any = null; try { json = JSON.parse(text); } catch { json = text; }
    return { status: res.status, body: json };
  }
  const ok = (r: { status: number; body: any }, codes: number[], what: string) => {
    if (!codes.includes(r.status)) throw new Error(`${what} -> ${r.status} ${JSON.stringify(r.body)}`);
    return r;
  };

  let seq = 0;
  /** Póliza vigente con cuotas (vencimientos >= fecha operativa mínima, para que sean cobrables). */
  async function policyWith(defs: Array<{ due: string; status?: string; amount?: number; notes?: string | null; rendered?: number }>) {
    const [ins] = await db.insert(schema.insureds).values({ name: `FICT-HIST Asegurado ${++seq}`, createdBy: admin!.id }).returning({ id: schema.insureds.id });
    const [p] = await db.insert(schema.policies).values({
      policyNumber: `FICT-HIST-${++seq}`, type: "automotor", status: "activa", companyId: co!.id, insuredId: ins!.id,
      startDate: "2026-07-01", endDate: "2027-06-30", isRebilling: 0, createdBy: admin!.id,
    }).returning({ id: schema.policies.id, policyNumber: schema.policies.policyNumber });
    const ids: number[] = [];
    let n = 0;
    for (const d of defs) {
      const [i] = await db.insert(schema.policyInstallments).values({
        policyId: p!.id, number: ++n, dueDate: d.due, amount: d.amount ?? 1000, status: d.status ?? "vencida",
        notes: d.notes ?? null, rendered: d.rendered ?? 0,
      }).returning({ id: schema.policyInstallments.id });
      ids.push(i!.id);
    }
    return { policyId: p!.id, policyNumber: p!.policyNumber, ids };
  }
  const mark = (policyId: number, installmentIds: number[], reason = "Pagó directamente en la compañía (comprobante)", session: string | null = ADMIN_SESSION) =>
    call("POST", `/policies/${policyId}/installments/historical-paid/mark`, { installmentIds, reason }, session);
  const revert = (policyId: number, installmentIds: number[], reason = "Se marcó por error", session: string | null = ADMIN_SESSION) =>
    call("POST", `/policies/${policyId}/installments/historical-paid/revert`, { installmentIds, reason }, session);
  const collect = (policyId: number, installmentId: number, amount = 1000) =>
    call("POST", "/payments", { policyId, installmentId, amount, paymentDate: PAYMENT_DATE, status: "confirmado", splits: [{ method: "efectivo", amount }] });
  const renderAsDebt = (installmentId: number, policyNumber: string, amount = 1000) =>
    call("POST", "/remittances", {
      date: PAYMENT_DATE, canal: "efectivo", paymentBreakdown: { efectivo: amount },
      items: [{ source: "installment", sourceId: installmentId, amount, debtorStatus: "adeudado", clientName: "FICT-HIST", policyNumber, companyName: co!.name, paymentMethod: "efectivo" }],
    });
  const pendingForPayment = async (policyId: number) =>
    (ok(await call("GET", `/installments/pending-for-payment?policyId=${policyId}&paymentDate=${PAYMENT_DATE}`), [200], "pendientes de cobro").body as any[]).map((r) => r.installmentId);
  const uncollected = async () => (ok(await call("GET", "/remittances/uncollected"), [200], "adeudables").body as any[]).map((r) => r.id);

  // ── Marcar ────────────────────────────────────────────────────────────────
  await check("H1. marcar en lote: quedan 'pagada' con marca y un evento por cuota; nada más cambia", async () => {
    const pol = await policyWith([{ due: "2026-08-10", notes: "nota original" }, { due: "2026-09-10" }, { due: "2027-03-10", status: "pendiente", amount: 1234.56 }]);
    const before = pol.ids.map(installmentRow);
    const side = sideTablesFingerprint();
    const r = ok(await mark(pol.policyId, pol.ids, "  Pagó en la compañía antes de usar el sistema  "), [200], "marcar");
    eqv(r.body.installments.map((x: any) => x.status), ["pagada", "pagada", "pagada"], "estados devueltos");
    for (const [k, id] of pol.ids.entries()) {
      const after = installmentRow(id);
      eqv({ ...after, status: undefined, mark: undefined }, { ...before[k], status: undefined, mark: undefined }, `cuota ${id}: importe/vencimiento/nota/rendida sin cambios`);
      eqv(after.status, "pagada", `cuota ${id}: estado`);
      const ev = eventsOf(id);
      eqv(ev.length, 1, `cuota ${id}: un evento`);
      eqv([ev[0].action, ev[0].prev, ev[0].next, ev[0].reason, ev[0].op, ev[0].by], ["marcar", before[k].status, "pagada", "Pagó en la compañía antes de usar el sistema", r.body.operationId, admin!.id], `cuota ${id}: evento`);
      eqv(after.mark, ev[0].id, `cuota ${id}: la marca apunta a su evento`);
    }
    eqv(sideTablesFingerprint(), side, "pagos, Caja, cuenta corriente, rendiciones y cheques sin filas nuevas");
  });

  await check("H2. permisos: un usuario común marca (queda a su nombre) pero no revierte; sin sesión 401 y suspendido 403", async () => {
    const pol = await policyWith([{ due: "2026-08-10" }, { due: "2026-09-10" }]);
    const [first, second] = pol.ids as [number, number];
    // Sin sesión y usuario suspendido: rechazados, nada cambia.
    eqv((await mark(pol.policyId, pol.ids, "Pagó en la compañía", null)).status, 401, "marcar sin sesión");
    eqv((await revert(pol.policyId, pol.ids, "Error", null)).status, 401, "revertir sin sesión");
    eqv((await mark(pol.policyId, pol.ids, "Pagó en la compañía", SUSPENDED_SESSION)).status, 403, "marcar con usuario suspendido");
    eqv(pol.ids.map((id) => [installmentRow(id).status, installmentRow(id).mark, eventsOf(id).length]), [["vencida", null, 0], ["vencida", null, 0]], "sin cambios");
    // Usuario común: marca con las mismas validaciones y auditoría, sin crear nada en otras tablas.
    const side = sideTablesFingerprint();
    const r = ok(await mark(pol.policyId, [first], "Pagó en la compañía (usuario común)", USER_SESSION), [200], "marcar como usuario común");
    eqv([installmentRow(first).status, installmentRow(first).mark != null], ["pagada", true], "marcada");
    const ev = eventsOf(first);
    eqv([ev.length, ev[0].action, ev[0].by, ev[0].reason, ev[0].op], [1, "marcar", plain!.id, "Pagó en la compañía (usuario común)", r.body.operationId], "evento a nombre del usuario común");
    eqv(sideTablesFingerprint(), side, "sin pagos, Caja, cuenta corriente ni rendiciones nuevas");
    // Usuario común: las validaciones del lote siguen igual (motivo obligatorio, todo o nada).
    eqv((await mark(pol.policyId, [second], "   ", USER_SESSION)).status, 400, "motivo vacío");
    const mixed = await mark(pol.policyId, [first, second], "Pagó", USER_SESSION);
    eqv([mixed.status, mixed.body.code], [409, "HISTORICAL_PAID_NOT_ELIGIBLE"], "lote con una ya marcada");
    eqv([installmentRow(second).status, eventsOf(second).length], ["vencida", 0], "todo o nada");
    // Usuario común: NO puede revertir; la marca y su evento quedan intactos.
    const rev = await revert(pol.policyId, [first], "Quiero revertir", USER_SESSION);
    eqv(rev.status, 403, "revertir como usuario común");
    assert(/administrador/.test(String(rev.body?.error)), `mensaje: ${JSON.stringify(rev.body)}`);
    eqv([installmentRow(first).status, installmentRow(first).mark != null, eventsOf(first).length], ["pagada", true, 1], "sigue marcada, sin evento de reversión");
    // Administrador: revierte normalmente.
    ok(await revert(pol.policyId, [first], "Revisado por administración"), [200], "revertir como admin");
    eqv([installmentRow(first).mark, eventsOf(first).map((e: any) => [e.action, e.by])], [null, [["marcar", plain!.id], ["revertir", admin!.id]]], "revertida por el admin");
  });

  await check("H3. entrada inválida: motivo vacío, sin cuotas o repetidas → 400 sin cambios", async () => {
    const pol = await policyWith([{ due: "2026-08-10" }, { due: "2026-09-10" }]);
    eqv((await mark(pol.policyId, pol.ids, "   ")).status, 400, "motivo vacío");
    eqv((await mark(pol.policyId, [])).status, 400, "sin cuotas");
    eqv((await mark(pol.policyId, [pol.ids[0]!, pol.ids[0]!])).status, 400, "repetida");
    eqv((await mark(999999, pol.ids)).status, 404, "póliza inexistente");
    eqv(pol.ids.map((id) => installmentRow(id).status), ["vencida", "vencida"], "sin cambios");
    eqv(raw("SELECT COUNT(*) AS c FROM installment_historical_paid_events WHERE installment_id IN (?, ?)", ...pol.ids)[0].c, 0, "sin eventos");
  });

  await check("H4. todo o nada: si una cuota no es elegible no se marca ninguna y se explica cuál y por qué", async () => {
    const pol = await policyWith([
      { due: "2026-08-10" },                                 // elegible
      { due: "2026-09-10" },                                 // se cobra en la oficina
      { due: "2026-10-10", rendered: 1 },                    // rendida
      { due: "2026-11-10", status: "no_exigible" },          // póliza anulada antes del vencimiento
      { due: "2026-12-01", status: "pagada" },               // marcada "pagada" a mano antes de la 0040
    ]);
    const other = await policyWith([{ due: "2026-08-10" }]);
    ok(await collect(pol.policyId, pol.ids[1]!), [201], "cobro en la oficina");
    const side = sideTablesFingerprint();
    const r = await mark(pol.policyId, [...pol.ids, other.ids[0]!]);
    eqv(r.status, 409, "status");
    eqv(r.body.code, "HISTORICAL_PAID_NOT_ELIGIBLE", "code");
    const byId = Object.fromEntries((r.body.problems as any[]).map((p) => [p.installmentId, p.reasons.join(" | ")]));
    eqv(Object.keys(byId).map(Number).sort((a, b) => a - b), [...pol.ids.slice(1), other.ids[0]!].sort((a, b) => a - b), "cuotas señaladas (todas salvo la elegible)");
    assert(/pagada|pago registrado/.test(byId[pol.ids[1]!]), `cobrada: ${byId[pol.ids[1]!]}`);
    assert(/rendida/.test(byId[pol.ids[2]!]), `rendida: ${byId[pol.ids[2]!]}`);
    assert(/No exigible/.test(byId[pol.ids[3]!]), `no exigible: ${byId[pol.ids[3]!]}`);
    assert(/Pagada/.test(byId[pol.ids[4]!]), `pagada a mano: ${byId[pol.ids[4]!]}`);
    assert(/no pertenece a esta póliza/.test(byId[other.ids[0]!]), `otra póliza: ${byId[other.ids[0]!]}`);
    eqv(installmentRow(pol.ids[0]!).status, "vencida", "la elegible tampoco se marcó");
    eqv(raw(`SELECT COUNT(*) AS c FROM installment_historical_paid_events WHERE policy_id IN (?, ?)`, pol.policyId, other.policyId)[0].c, 0, "sin eventos");
    eqv(sideTablesFingerprint(), side, "sin filas nuevas en otras tablas");
    return { problems: r.body.problems };
  });

  // ── Efectos sobre cobranzas y rendiciones ───────────────────────────────────
  await check("H5. una cuota marcada deja de ofrecerse para cobrar o rendir, y cobrarla o rendirla se rechaza", async () => {
    const pol = await policyWith([{ due: "2026-08-10" }, { due: "2026-09-10" }]);
    assert((await pendingForPayment(pol.policyId)).includes(pol.ids[0]!), "antes figura para cobrar");
    assert((await uncollected()).includes(pol.ids[0]!), "antes figura para rendir como adeudada");
    ok(await mark(pol.policyId, [pol.ids[0]!]), [200], "marcar");
    assert(!(await pendingForPayment(pol.policyId)).includes(pol.ids[0]!), "ya no figura para cobrar");
    assert((await pendingForPayment(pol.policyId)).includes(pol.ids[1]!), "la no marcada sigue para cobrar");
    assert(!(await uncollected()).includes(pol.ids[0]!), "ya no figura para rendir");
    const pay = await collect(pol.policyId, pol.ids[0]!);
    assert(pay.status >= 400 && pay.status < 500, `cobrar la marcada: ${pay.status} ${JSON.stringify(pay.body)}`);
    const batch = await call("POST", "/payment-batches", { paymentDate: PAYMENT_DATE, items: [{ source: "installment", installmentId: pol.ids[0]! }], splits: [{ method: "efectivo", amount: 1000 }] });
    assert(batch.status >= 400 && batch.status < 500, `cobrar en lote la marcada: ${batch.status}`);
    const rem = await renderAsDebt(pol.ids[0]!, pol.policyNumber);
    assert(rem.status >= 400 && rem.status < 500, `rendir la marcada: ${rem.status}`);
    eqv(activePayments(pol.ids[0]!), 0, "sin pagos");
    eqv(raw("SELECT COUNT(*) AS c FROM remittance_items WHERE source = 'installment' AND source_id = ?", pol.ids[0]!)[0].c, 0, "sin ítems de rendición");
    return { cobrar: pay.status, cobrarEnLote: batch.status, rendir: rem.status };
  });

  await check("H6. no se confunde con un pago de la oficina: la cobrada no tiene marca; detalle y auditoría lo muestran", async () => {
    const pol = await policyWith([{ due: "2026-08-10" }, { due: "2026-09-10" }]);
    ok(await collect(pol.policyId, pol.ids[0]!), [201], "cobro en la oficina");
    ok(await mark(pol.policyId, [pol.ids[1]!], "Pagó en la compañía"), [200], "marcar");
    const det = ok(await call("GET", `/policies/${pol.policyId}`), [200], "detalle").body;
    const rows = Object.fromEntries((det.installments as any[]).map((i) => [i.id, i]));
    eqv([rows[pol.ids[0]!].status, rows[pol.ids[0]!].historicalPaidEventId], ["pagada", null], "cobrada en la oficina: sin marca");
    eqv(rows[pol.ids[1]!].status, "pagada", "histórica: pagada");
    assert(rows[pol.ids[1]!].historicalPaidEventId != null, "histórica: con marca");
    eqv([activePayments(pol.ids[0]!), activePayments(pol.ids[1]!)], [1, 0], "solo la cobrada tiene pago");
    const events = ok(await call("GET", `/policies/${pol.policyId}/installments/historical-paid/events`, undefined, USER_SESSION), [200], "auditoría").body as any[];
    eqv(events.map((e) => [e.installmentId, e.action, e.reason, e.createdByName]), [[pol.ids[1]!, "marcar", "Pagó en la compañía", "FICT-HIST Admin"]], "auditoría");
  });

  await check("H7. el lápiz no puede cambiar el estado de una marcada; reenviar el mismo estado sí se acepta", async () => {
    const pol = await policyWith([{ due: "2026-08-10", notes: "n" }]);
    ok(await mark(pol.policyId, pol.ids), [200], "marcar");
    const id = pol.ids[0]!;
    for (const status of ["pendiente", "vencida"]) {
      const r = await call("PUT", `/installments/${id}`, { dueDate: "2026-08-10", amount: 1000, notes: "n", status });
      eqv([r.status, r.body.code], [409, "INSTALLMENT_HISTORICAL_PAID"], `lápiz → ${status}`);
    }
    eqv(installmentRow(id).status, "pagada", "sigue pagada");
    const same = await call("PUT", `/installments/${id}`, { dueDate: "2026-08-10", amount: 1000, notes: "n", status: "pagada" });
    eqv(same.status, 200, "mismo estado (la pantalla manda todos los campos)");
    eqv([installmentRow(id).status, installmentRow(id).mark != null], ["pagada", true], "marca intacta");
  });

  await check("H8. el recálculo de estado respeta la marca (y no toca las pagadas a mano, que siguen como antes)", async () => {
    const pol = await policyWith([{ due: "2026-08-10" }, { due: "2026-09-10", status: "pagada" }]);
    ok(await mark(pol.policyId, [pol.ids[0]!]), [200], "marcar");
    await db.transaction(async (tx: any) => { await recalculateInstallmentPaymentStatus(tx, pol.ids[0]!); });
    eqv([installmentRow(pol.ids[0]!).status, installmentRow(pol.ids[0]!).mark != null], ["pagada", true], "marcada: sigue pagada con marca");
    // Comportamiento previo, sin cambios: una "pagada" a mano sin pago ni marca vuelve a vencida al recalcular.
    await db.transaction(async (tx: any) => { await recalculateInstallmentPaymentStatus(tx, pol.ids[1]!); });
    eqv([installmentRow(pol.ids[1]!).status, installmentRow(pol.ids[1]!).mark], ["vencida", null], "pagada a mano: comportamiento previo");
  });

  // ── Revertir ──────────────────────────────────────────────────────────────
  await check("H9. revertir: vuelve a pendiente/vencida, queda disponible para cobrar y se puede cobrar; el evento original sigue intacto", async () => {
    const pol = await policyWith([{ due: "2026-08-10" }, { due: "2027-03-10", status: "pendiente" }]);
    const m = ok(await mark(pol.policyId, pol.ids, "Pagó en la compañía"), [200], "marcar").body;
    const originals = pol.ids.map((id) => eventsOf(id)[0]);
    const side = sideTablesFingerprint();
    const r = ok(await revert(pol.policyId, pol.ids, "Se marcó por error: no había comprobante"), [200], "revertir").body;
    const expected = pol.ids.map((id) => (installmentRow(id).dueDate < today ? "vencida" : "pendiente"));
    eqv(r.installments.map((x: any) => x.status), expected, "estados devueltos");
    for (const [k, id] of pol.ids.entries()) {
      eqv([installmentRow(id).status, installmentRow(id).mark], [expected[k], null], `cuota ${id}: estado y marca`);
      const ev = eventsOf(id);
      eqv(ev.length, 2, `cuota ${id}: dos eventos`);
      eqv(ev[0], originals[k], `cuota ${id}: evento original intacto`);
      eqv([ev[1].action, ev[1].prev, ev[1].next, ev[1].reason, ev[1].reverts, ev[1].op], ["revertir", "pagada", expected[k], "Se marcó por error: no había comprobante", ev[0].id, r.operationId], `cuota ${id}: evento de reversión`);
      assert(ev[1].op !== m.operationId, "otra operación");
    }
    eqv(sideTablesFingerprint(), side, "revertir no crea filas en otras tablas");
    const pending = await pendingForPayment(pol.policyId);
    assert(pol.ids.every((id) => pending.includes(id)), "vuelven a figurar para cobrar");
    ok(await collect(pol.policyId, pol.ids[0]!), [201], "y se cobra normalmente");
    eqv([installmentRow(pol.ids[0]!).status, activePayments(pol.ids[0]!)], ["pagada", 1], "cobrada en la oficina");
    return { estadosTrasRevertir: expected };
  });

  await check("H10. revertir es todo o nada: con una cuota sin marca no se revierte ninguna", async () => {
    const pol = await policyWith([{ due: "2026-08-10" }, { due: "2026-09-10", status: "pagada" }, { due: "2026-10-10" }]);
    ok(await mark(pol.policyId, [pol.ids[0]!]), [200], "marcar");
    ok(await collect(pol.policyId, pol.ids[2]!), [201], "cobrar la tercera");
    const r = await revert(pol.policyId, pol.ids);
    eqv([r.status, r.body.code], [409, "HISTORICAL_PAID_NOT_ELIGIBLE"], "status");
    eqv((r.body.problems as any[]).map((p) => p.installmentId).sort((a, b) => a - b), [pol.ids[1]!, pol.ids[2]!].sort((a, b) => a - b), "señala las dos sin marca");
    assert((r.body.problems as any[]).every((p) => /sin la marca|no tiene la marca|pagó en la oficina|se marcó a mano/.test(p.reasons.join(" "))), JSON.stringify(r.body.problems));
    eqv([installmentRow(pol.ids[0]!).status, installmentRow(pol.ids[0]!).mark != null], ["pagada", true], "la marcada sigue marcada");
    eqv(eventsOf(pol.ids[0]!).length, 1, "sin evento de reversión");
  });

  await check("H11. no reclasifica: las 'pagada' cargadas a mano antes quedan sin marca y no se pueden marcar ni revertir", async () => {
    const pol = await policyWith([{ due: "2026-08-10", status: "pagada" }]);
    eqv(installmentRow(pol.ids[0]!).mark, null, "sin marca");
    eqv((await mark(pol.policyId, pol.ids)).status, 409, "marcar");
    eqv((await revert(pol.policyId, pol.ids)).status, 409, "revertir");
    eqv([installmentRow(pol.ids[0]!).status, installmentRow(pol.ids[0]!).mark], ["pagada", null], "sin cambios");
  });

  await check("H17. lápiz: una cuota SIN marca se edita igual que antes (incluido 'Pagada'); con marca, el estado queda protegido en la base sin cambios parciales", async () => {
    const pol = await policyWith([{ due: "2026-08-10", notes: "n0" }, { due: "2026-09-10", notes: "n1" }]);
    const [free, marked] = pol.ids as [number, number];
    for (const [status, amount, notes] of [["pagada", 1000, "pagada a mano"], ["pendiente", 1500, "corregida"], ["vencida", 1500, "otra vez"]] as const) {
      ok(await call("PUT", `/installments/${free}`, { dueDate: "2026-08-10", amount, notes, status }), [200], `lápiz sin marca → ${status}`);
      eqv([installmentRow(free).status, installmentRow(free).amount, installmentRow(free).notes, installmentRow(free).mark], [status, amount, notes, null], `sin marca → ${status}`);
    }
    ok(await mark(pol.policyId, [marked]), [200], "marcar");
    const before = installmentRow(marked);
    // El mismo UPDATE de un solo paso que hace el lápiz (todos los campos): la base lo rechaza entero.
    let rejected = "";
    try { rawWrite(`UPDATE policy_installments SET due_date = '2026-09-11', amount = 7777, status = 'vencida', notes = 'pisado' WHERE id = ${marked}`); }
    catch (e: any) { rejected = String(e?.message ?? e).slice(0, 60); }
    assert(rejected.includes("CUOTA_PAGADA_HISTORICA"), `UPDATE directo: ${rejected || "aceptado"}`);
    eqv(installmentRow(marked), before, "sin cambios parciales (fecha, importe, nota y estado intactos)");
    // Desde la app nueva, además, el lápiz responde 409 antes de llegar a la base.
    eqv((await call("PUT", `/installments/${marked}`, { dueDate: "2026-09-11", amount: 7777, notes: "pisado", status: "pendiente" })).status, 409, "lápiz nuevo");
    eqv(installmentRow(marked), before, "sigue intacta");
    // La reversión oficial limpia la marca y devuelve el estado en la misma operación, dejando la auditoría.
    ok(await revert(pol.policyId, [marked], "Se marcó por error"), [200], "revertir");
    eqv([installmentRow(marked).status, installmentRow(marked).mark, eventsOf(marked).map((e: any) => e.action)], ["vencida", null, ["marcar", "revertir"]], "revertida");
    return { rechazoUpdateDirecto: rejected };
  });

  // ── Concurrencia real: dos procesos, dos conexiones, mismo instante ─────────
  // Cada ronda lanza dos procesos aparte (como dos pantallas) que hacen su
  // llamada en el mismo milisegundo contra la misma base. Se exige que nunca
  // prosperen las dos y que el estado final sea coherente con quién ganó.
  const ROUNDS = 6;
  const markOp = (policyId: number, ids: number[]) => ({ method: "POST", path: `/policies/${policyId}/installments/historical-paid/mark`, body: { installmentIds: ids, reason: "Pagó en la compañía" } });
  const collectOp = (policyId: number, id: number) => ({ method: "POST", path: "/payments", body: { policyId, installmentId: id, amount: 1000, paymentDate: PAYMENT_DATE, status: "confirmado", splits: [{ method: "efectivo", amount: 1000 }] } });
  const renderOp = (id: number, policyNumber: string) => ({ method: "POST", path: "/remittances", body: {
    date: PAYMENT_DATE, canal: "efectivo", paymentBreakdown: { efectivo: 1000 },
    items: [{ source: "installment", sourceId: id, amount: 1000, debtorStatus: "adeudado", clientName: "FICT-HIST", policyNumber, companyName: co!.name, paymentMethod: "efectivo" }],
  } });
  const loserOk = (s: number) => s === 409 || s === 400 || s === 500; // 500 = SQLITE_BUSY de la otra conexión: tampoco prospera

  await check("H12. concurrencia real marcar ↔ cobrar (dos procesos): nunca prosperan las dos; el estado final es coherente", async () => {
    const tally: Record<string, number> = {};
    for (let i = 0; i < ROUNDS; i++) {
      const pol = await policyWith([{ due: "2026-08-10" }]);
      const id = pol.ids[0]!;
      const [m, p] = await race(markOp(pol.policyId, [id]), collectOp(pol.policyId, id));
      const mOk = m.status === 200, pOk = p.status === 201;
      assert(!(mOk && pOk), `ronda ${i}: prosperaron las dos (marcar ${m.status}, cobrar ${p.status})`);
      assert(mOk || loserOk(m.status), `ronda ${i}: marcar respondió ${m.status} ${m.error}`);
      assert(pOk || loserOk(p.status), `ronda ${i}: cobrar respondió ${p.status} ${p.error}`);
      const row = installmentRow(id);
      if (mOk) eqv([row.status, row.mark != null, activePayments(id), eventsOf(id).length], ["pagada", true, 0, 1], `ronda ${i}: ganó marcar`);
      else if (pOk) eqv([row.status, row.mark, activePayments(id), eventsOf(id).length], ["pagada", null, 1, 0], `ronda ${i}: ganó cobrar`);
      else eqv([row.status, row.mark, activePayments(id), eventsOf(id).length], ["vencida", null, 0, 0], `ronda ${i}: ninguna`);
      const key = `marcar ${m.status}${m.code ? ` (${m.code})` : ""} / cobrar ${p.status}${p.code ? ` (${p.code})` : ""}`;
      tally[key] = (tally[key] ?? 0) + 1;
    }
    return tally;
  });

  await check("H13. concurrencia real marcar ↔ rendir como adeudada (dos procesos): nunca prosperan las dos; el estado final es coherente", async () => {
    const tally: Record<string, number> = {};
    for (let i = 0; i < ROUNDS; i++) {
      const pol = await policyWith([{ due: "2026-08-10" }]);
      const id = pol.ids[0]!;
      const [m, r] = await race(markOp(pol.policyId, [id]), renderOp(id, pol.policyNumber));
      const mOk = m.status === 200, rOk = r.status === 200 || r.status === 201;
      assert(!(mOk && rOk), `ronda ${i}: prosperaron las dos (marcar ${m.status}, rendir ${r.status})`);
      assert(mOk || loserOk(m.status), `ronda ${i}: marcar respondió ${m.status} ${m.error}`);
      assert(rOk || loserOk(r.status), `ronda ${i}: rendir respondió ${r.status} ${r.error}`);
      const row = installmentRow(id);
      const items = raw("SELECT COUNT(*) AS c FROM remittance_items WHERE source = 'installment' AND source_id = ?", id)[0].c;
      if (mOk) eqv([row.status, row.mark != null, row.rendered, items], ["pagada", true, 0, 0], `ronda ${i}: ganó marcar`);
      else if (rOk) eqv([row.mark, row.rendered, items, eventsOf(id).length], [null, 1, 1, 0], `ronda ${i}: ganó rendir`);
      else eqv([row.status, row.mark, row.rendered, items], ["vencida", null, 0, 0], `ronda ${i}: ninguna`);
      const key = `marcar ${m.status}${m.code ? ` (${m.code})` : ""} / rendir ${r.status}${r.code ? ` (${r.code})` : ""}`;
      tally[key] = (tally[key] ?? 0) + 1;
    }
    return tally;
  });

  await check("H14. concurrencia real marcar ↔ marcar (doble envío, dos procesos): una sola marca y un solo evento por cuota", async () => {
    const tally: Record<string, number> = {};
    for (let i = 0; i < ROUNDS; i++) {
      const pol = await policyWith([{ due: "2026-08-10" }, { due: "2026-09-10" }]);
      const [a, b] = await race(markOp(pol.policyId, pol.ids), markOp(pol.policyId, pol.ids));
      assert([a.status, b.status].filter((s) => s === 200).length <= 1, `ronda ${i}: dos marcados (${a.status}, ${b.status})`);
      for (const id of pol.ids) assert(eventsOf(id).filter((e: any) => e.action === "marcar").length <= 1, `ronda ${i}: cuota ${id} con más de un evento`);
      const marked = pol.ids.map((id) => installmentRow(id).mark != null);
      assert(marked.every(Boolean) || marked.every((x) => !x), `ronda ${i}: lote aplicado a medias ${JSON.stringify(marked)}`);
      const key = [a, b].map((x) => `${x.status}${x.code ? ` (${x.code})` : ""}`).sort().join(" / ");
      tally[key] = (tally[key] ?? 0) + 1;
    }
    return tally;
  });

  // ── Intercalados determinísticos del caso más delicado ───────────────────
  await check("H15. otra operación cobra o rinde ENTRE la validación y la escritura del marcado: 409 y el lote entero se revierte", async () => {
    const out: Record<string, unknown> = {};
    for (const scenario of ["cobro", "rendición"] as const) {
      const pol = await policyWith([{ due: "2026-08-10" }, { due: "2026-09-10" }]);
      const [first, second] = pol.ids as [number, number];
      // Trigger SOLO de esta prueba: al registrarse el evento de la 2.ª cuota (ya validada, aún sin escribir),
      // "otra persona" la cobra o la rinde. Simula exactamente la carrera más ajustada.
      const action = scenario === "cobro"
        ? `INSERT INTO payments (policy_id, installment_id, amount, payment_method, payment_date, status, rendered, created_by) VALUES (${pol.policyId}, ${second}, 1000, 'efectivo', '${PAYMENT_DATE}', 'confirmado', 0, ${admin!.id});`
        : `UPDATE policy_installments SET rendered = 1 WHERE id = ${second};`;
      rawWrite(`CREATE TRIGGER test_race_between_validation_and_write AFTER INSERT ON installment_historical_paid_events
        WHEN NEW.installment_id = ${second} BEGIN ${action} END`);
      try {
        const side = sideTablesFingerprint();
        const r = await mark(pol.policyId, [first, second]);
        eqv([r.status, r.body.code, r.body.installmentId], [409, "HISTORICAL_PAID_CONFLICT", second], `${scenario}: conflicto`);
        eqv([installmentRow(first).status, installmentRow(first).mark], ["vencida", null], `${scenario}: la 1.ª cuota (ya escrita) también se revirtió`);
        eqv([eventsOf(first).length, eventsOf(second).length], [0, 0], `${scenario}: sin eventos`);
        eqv(sideTablesFingerprint(), side, `${scenario}: sin filas nuevas (la operación simulada quedó dentro de la transacción revertida)`);
        out[scenario] = r.body.error;
      } finally {
        rawWrite("DROP TRIGGER test_race_between_validation_and_write");
      }
    }
    return out;
  });

  await check("H16. el marcado se confirma ENTRE la validación y la escritura de un cobro o rendición: la base lo rechaza", async () => {
    const pol = await policyWith([{ due: "2026-08-10" }]);
    const id = pol.ids[0]!;
    ok(await mark(pol.policyId, [id]), [200], "marcar");
    // Escrituras directas, como las haría un cobro/rendición que validó ANTES del marcado (se saltea la validación de la app).
    const errors: string[] = [];
    for (const write of [
      () => db.insert(schema.payments).values({ policyId: pol.policyId, installmentId: id, amount: 1000, paymentMethod: "efectivo", paymentDate: PAYMENT_DATE, status: "confirmado", createdBy: admin!.id }),
      () => db.insert(schema.payments).values({ policyId: pol.policyId, installmentId: id, amount: 1000, paymentMethod: "efectivo", paymentDate: PAYMENT_DATE, status: "pendiente", createdBy: admin!.id }),
    ]) {
      try { await write(); errors.push("ACEPTADO"); } catch (e: any) { errors.push(String(e?.cause?.message ?? e?.message).slice(0, 60)); }
    }
    const [rem] = await db.insert(schema.remittances).values({ date: PAYMENT_DATE, canal: "efectivo", totalAmount: 1000, totalPaid: 1000, status: "confirmada", createdBy: admin!.id } as any).returning({ id: schema.remittances.id });
    try {
      await db.insert(schema.remittanceItems).values({ remittanceId: rem!.id, source: "installment", sourceId: id, amount: 1000, debtorStatus: "adeudado" } as any);
      errors.push("ACEPTADO");
    } catch (e: any) { errors.push(String(e?.cause?.message ?? e?.message).slice(0, 60)); }
    assert(errors.every((m) => m.includes("CUOTA_PAGADA_HISTORICA")), JSON.stringify(errors));
    eqv([activePayments(id), raw("SELECT COUNT(*) AS c FROM remittance_items WHERE source = 'installment' AND source_id = ?", id)[0].c], [0, 0], "nada se escribió");
    return errors;
  });

  void eq;
}

if (workerPayload) {
  raceWorker()
    .catch((e) => console.log(`RACE_JSON:${JSON.stringify({ status: -1, code: null, error: String(e?.message ?? e).slice(0, 200) })}`))
    .finally(() => process.exit(0));
} else {
  main()
    .catch((e) => { results.push({ name: "setup", pass: false, message: String(e?.stack ?? e) }); })
    .finally(() => {
      console.log(`RESULT_JSON:${JSON.stringify({ results })}`);
      process.exit(results.every((r) => r.pass) ? 0 : 1);
    });
}

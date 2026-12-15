// Pólizas → Detalle → Cuotas: <HistoricalPaidBar> y <HistoricalPaidAudit> reales
// montados con react-dom/client sobre jsdom, con un cliente falso (sin red ni
// base). Datos sintéticos.
import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { JSDOM } from "jsdom";

const inst = (id: number, over: Record<string, any> = {}) => ({ id, number: id, dueDate: "2026-08-10", amount: 1000.5, status: "vencida", rendered: 0, historicalPaidEventId: null, ...over });

let dom: JSDOM;
const originalGlobals: Record<string, any> = {};
beforeAll(() => {
  dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost/" });
  for (const key of ["window", "document", "navigator", "HTMLElement", "HTMLInputElement", "HTMLTextAreaElement", "Event", "MouseEvent", "Node"] as const) {
    originalGlobals[key] = (globalThis as any)[key];
    (globalThis as any)[key] = (dom.window as any)[key];
  }
  originalGlobals.IS_REACT_ACT_ENVIRONMENT = (globalThis as any).IS_REACT_ACT_ENVIRONMENT;
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
});
afterAll(() => {
  for (const key of Object.keys(originalGlobals)) {
    if (originalGlobals[key] === undefined) delete (globalThis as any)[key];
    else (globalThis as any)[key] = originalGlobals[key];
  }
  dom.window.close();
});

async function mountBar(selected: any[], client: any, canRevert = true) {
  const React = await import("react");
  const { act } = React;
  const { createRoot } = await import("react-dom/client");
  const { HistoricalPaidBar } = await import("../HistoricalPaidControls");
  const container = dom.window.document.createElement("div");
  dom.window.document.body.appendChild(container);
  const root = createRoot(container as any);
  const calls = { cleared: 0, done: [] as string[] };
  await act(async () => {
    root.render(React.createElement(HistoricalPaidBar, {
      client, policyId: 42, canRevert, selected, onClear: () => { calls.cleared++; }, onDone: (m: string) => { calls.done.push(m); },
    }));
  });
  const q = (id: string) => container.querySelector(`[data-testid="${id}"]`) as HTMLElement | null;
  const click = async (id: string) => { await act(async () => { q(id)!.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); }); };
  const type = async (id: string, value: string) => {
    await act(async () => {
      const el = q(id) as HTMLTextAreaElement;
      Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, "value")!.set!.call(el, value);
      el.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    });
  };
  return { q, click, type, calls, text: (id: string) => (q(id)?.textContent ?? "").replace(/\s+/g, " "), unmount: () => act(async () => root.unmount()) };
}

describe("HistoricalPaidBar", () => {
  test("sin selección solo muestra la ayuda; con mezcla de tipos no ofrece ninguna acción", async () => {
    const empty = await mountBar([], { post: async () => ({}) });
    expect(empty.q("hist-paid-hint")).not.toBeNull();
    expect(empty.q("hist-paid-bar")).toBeNull();
    await empty.unmount();
    const mixed = await mountBar([inst(1), inst(2, { status: "pagada", historicalPaidEventId: 7 })], { post: async () => ({}) });
    expect(mixed.q("hist-paid-mixed")).not.toBeNull();
    expect(mixed.q("hist-paid-open-mark")).toBeNull();
    expect(mixed.q("hist-paid-open-revert")).toBeNull();
    await mixed.unmount();
  });

  test("marcar: una sola confirmación con lista, total, motivo obligatorio y aviso; envía todas las cuotas juntas", async () => {
    const posts: Array<{ path: string; body: any }> = [];
    const ui = await mountBar([inst(1), inst(2, { status: "pendiente", amount: 2000 })], {
      post: async (path: string, body: any) => { posts.push({ path, body }); return { ok: true, installments: [{}, {}] }; },
    });
    await ui.click("hist-paid-open-mark");
    expect(ui.text("hist-paid-modal-list")).toContain("10/08/2026");
    expect(ui.text("hist-paid-modal-total")).toContain("3.000,50");
    expect(ui.text("hist-paid-modal")).toContain("No se registra ningún cobro ni movimiento de Caja");
    const confirm = () => ui.q("hist-paid-confirm") as HTMLButtonElement;
    expect(confirm().disabled).toBe(true);                       // sin motivo ni aviso
    await ui.type("hist-paid-reason", "   ");
    await ui.click("hist-paid-ack");
    expect(confirm().disabled).toBe(true);                       // motivo en blanco
    await ui.type("hist-paid-reason", "  Pagó en la compañía  ");
    expect(confirm().disabled).toBe(false);
    await ui.click("hist-paid-confirm");
    expect(posts).toEqual([{ path: "/api/policies/42/installments/historical-paid/mark", body: { installmentIds: [1, 2], reason: "Pagó en la compañía" } }]);
    expect(ui.calls.cleared).toBe(1);
    expect(ui.calls.done[0]).toContain("2 cuotas marcadas como pagadas (histórico)");
    expect(ui.q("hist-paid-modal")).toBeNull();
    await ui.unmount();
  });

  test("rechazo del servidor (todo o nada): muestra cuál cuota y por qué, sin limpiar ni recargar", async () => {
    const err: any = new Error("Hay cuotas que no se pueden procesar. No se aplicó ningún cambio.");
    err.status = 409;
    err.body = { code: "HISTORICAL_PAID_NOT_ELIGIBLE", problems: [{ installmentId: 2, number: 2, reasons: ["tiene un pago registrado en la oficina"] }] };
    const ui = await mountBar([inst(1), inst(2)], { post: async () => { throw err; } });
    await ui.click("hist-paid-open-mark");
    await ui.type("hist-paid-reason", "Pagó en la compañía");
    await ui.click("hist-paid-ack");
    await ui.click("hist-paid-confirm");
    expect(ui.text("hist-paid-error")).toContain("No se aplicó ningún cambio");
    expect(ui.text("hist-paid-problems")).toContain("Cuota #2: tiene un pago registrado en la oficina");
    expect(ui.calls.cleared).toBe(0);
    expect(ui.calls.done).toEqual([]);
    expect(ui.q("hist-paid-modal")).not.toBeNull();
    await ui.unmount();
  });

  test("revertir: usa la ruta de reversión con motivo y avisa que vuelven a estar disponibles para cobrar", async () => {
    const posts: Array<{ path: string; body: any }> = [];
    const ui = await mountBar([inst(5, { status: "pagada", historicalPaidEventId: 11 })], {
      post: async (path: string, body: any) => { posts.push({ path, body }); return { ok: true, installments: [{}] }; },
    });
    await ui.click("hist-paid-open-revert");
    expect(ui.text("hist-paid-modal")).toContain("quedan disponibles para cobrar");
    await ui.type("hist-paid-reason", "Se marcó por error");
    await ui.click("hist-paid-ack");
    await ui.click("hist-paid-confirm");
    expect(posts).toEqual([{ path: "/api/policies/42/installments/historical-paid/revert", body: { installmentIds: [5], reason: "Se marcó por error" } }]);
    expect(ui.calls.done[0]).toContain("vuelven a estar disponibles para cobrar");
    await ui.unmount();
  });
});

describe("HistoricalPaidBar — usuario común (sin permiso de revertir)", () => {
  test("marca igual que un administrador (motivo, aviso y una sola confirmación)", async () => {
    const posts: Array<{ path: string; body: any }> = [];
    const ui = await mountBar([inst(1)], {
      post: async (path: string, body: any) => { posts.push({ path, body }); return { ok: true, installments: [{}] }; },
    }, false);
    expect(ui.text("hist-paid-bar")).not.toContain("administrador");
    await ui.click("hist-paid-open-mark");
    expect((ui.q("hist-paid-confirm") as HTMLButtonElement).disabled).toBe(true);
    await ui.type("hist-paid-reason", "Pagó en la compañía");
    await ui.click("hist-paid-ack");
    await ui.click("hist-paid-confirm");
    expect(posts).toEqual([{ path: "/api/policies/42/installments/historical-paid/mark", body: { installmentIds: [1], reason: "Pagó en la compañía" } }]);
    await ui.unmount();
  });

  test("con cuotas ya marcadas no ofrece revertir: avisa que lo hace un administrador y no llama a la API", async () => {
    const posts: string[] = [];
    const ui = await mountBar([inst(5, { status: "pagada", historicalPaidEventId: 11 })], { post: async (p: string) => { posts.push(p); return {}; } }, false);
    expect(ui.q("hist-paid-open-revert")).toBeNull();
    expect(ui.text("hist-paid-revert-admin-only")).toContain("Solo un administrador puede revertir");
    expect(ui.q("hist-paid-modal")).toBeNull();
    expect(posts).toEqual([]);
    await ui.unmount();
  });

  test("la ayuda sin selección aclara que revertir es de un administrador", async () => {
    const ui = await mountBar([], { post: async () => ({}) }, false);
    expect(ui.text("hist-paid-hint")).toContain("Revertir una marca lo hace un administrador");
    await ui.unmount();
  });
});

describe("HistoricalPaidAudit", () => {
  test("lista marcas y reversiones con usuario y motivo; sin eventos no muestra nada", async () => {
    const React = await import("react");
    const { act } = React;
    const { createRoot } = await import("react-dom/client");
    const { HistoricalPaidAudit } = await import("../HistoricalPaidControls");
    const container = dom.window.document.createElement("div");
    dom.window.document.body.appendChild(container);
    const root = createRoot(container as any);
    const events = [
      { id: 2, operationId: "op-2", installmentId: 5, installmentNumber: 3, installmentDueDate: "2026-08-10", action: "revertir", previousStatus: "pagada", newStatus: "vencida", reason: "Se marcó por error", revertsEventId: 1, createdAt: "2026-12-14T15:00:00.000Z", createdByName: "QA Admin" },
      { id: 1, operationId: "op-1", installmentId: 5, installmentNumber: 3, installmentDueDate: "2026-08-10", action: "marcar", previousStatus: "vencida", newStatus: "pagada", reason: "Pagó en la compañía", revertsEventId: null, createdAt: "2026-12-13T15:00:00.000Z", createdByName: "QA Admin" },
    ];
    await act(async () => { root.render(React.createElement(HistoricalPaidAudit, { events })); });
    const text = (container.textContent ?? "").replace(/\s+/g, " ");
    expect(text).toContain("auditoría (2)");
    expect(text).toContain("Marca revertida");
    expect(text).toContain("Marcada pagada (histórico)");
    expect(text).toContain("Pagó en la compañía");
    expect(text).toContain("QA Admin");
    await act(async () => { root.render(React.createElement(HistoricalPaidAudit, { events: [] })); });
    expect(container.querySelector("[data-testid=hist-paid-audit]")).toBeNull();
    await act(async () => root.unmount());
  });
});

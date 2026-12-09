// Caja → "Cartera de cheques": <CheckPortfolioPanel> real montado con
// react-dom/client sobre jsdom, con un cliente falso (sin red ni base).
// Datos sintéticos.
import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { JSDOM } from "jsdom";

function item(id: number, overrides: Record<string, any> = {}) {
  return {
    id, checkNumber: `QA-${id}`, bankName: "QA Banco", drawerName: "QA Librador", dueDate: "2028-04-15", amountCents: 100000 * id,
    status: "en_cartera", receivedAt: "2028-03-01T12:00:00.000Z", deliveredAt: null,
    custodyVerification: null, custodyVerifiedAt: null, custodyVerifiedByName: null,
    origin: { type: "batch", id: 10 + id, status: "confirmado", date: "2028-03-01" }, insuredDisplay: `QA Asegurado ${id}`,
    originCancelled: false, canConfirmCustody: false, historicalRemittances: [],
    ...overrides,
  };
}
function portfolio(enCartera: any[], aVerificar: any[], utilizados: any[]) {
  const t = (rows: any[]) => ({ count: rows.length, amountCents: rows.reduce((s, r) => s + r.amountCents, 0) });
  return { enCartera, aVerificar, utilizados, totals: { enCartera: t(enCartera), aVerificar: t(aVerificar), utilizados: t(utilizados) } };
}

let dom: JSDOM;
const originalGlobals: Record<string, any> = {};
beforeAll(() => {
  dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost/" });
  for (const key of ["window", "document", "navigator", "HTMLElement", "Event", "MouseEvent", "Node"] as const) {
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

async function mount(client: any) {
  const React = await import("react");
  const { act } = React;
  const { createRoot } = await import("react-dom/client");
  const { CheckPortfolioPanel } = await import("../CheckPortfolio");
  const container = dom.window.document.createElement("div");
  dom.window.document.body.appendChild(container);
  const root = createRoot(container as any);
  await act(async () => { root.render(React.createElement(CheckPortfolioPanel, { client })); });
  const q = (sel: string) => container.querySelector(sel) as HTMLElement | null;
  const click = async (sel: string) => { await act(async () => { q(sel)!.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); }); };
  return { container, q, click, unmount: () => act(async () => root.unmount()) };
}

describe("CheckPortfolioPanel", () => {
  test("muestra los tres grupos con cantidad e importe; cheque nuevo en cartera sin botón", async () => {
    const data = portfolio([item(1)], [item(2, { custodyVerification: "pendiente", canConfirmCustody: true })], [item(3, { status: "entregado_compania" })]);
    const ui = await mount({ get: async () => data, post: async () => ({}) });
    expect(ui.q("[data-testid=check-portfolio-tab-enCartera]")!.textContent).toContain("En cartera (1)");
    expect(ui.q("[data-testid=check-portfolio-tab-aVerificar]")!.textContent).toContain("A verificar (1)");
    expect(ui.q("[data-testid=check-portfolio-tab-utilizados]")!.textContent).toContain("Utilizados (1)");
    expect(ui.q("[data-testid=check-row-1]")).not.toBeNull();
    expect(ui.q("[data-testid=check-row-1-confirm]")).toBeNull();
    await ui.click("[data-testid=check-portfolio-tab-utilizados]");
    expect(ui.q("[data-testid=check-row-3]")!.textContent).toContain("Entregado a compañía");
    await ui.unmount();
  });

  test("A verificar: muestra la rendición vieja solo como dato y confirma el cheque contra la API", async () => {
    let state = portfolio([], [
      item(2, { custodyVerification: "pendiente", canConfirmCustody: true, historicalRemittances: [{ remittanceId: 77, date: "2027-11-02", status: "confirmada" }] }),
      item(4, { custodyVerification: "pendiente", originCancelled: true, origin: { type: "batch", id: 14, status: "anulado", date: "2027-10-01" } }),
    ], []);
    const posts: string[] = [];
    (dom.window as any).confirm = () => true;
    const client = {
      get: async () => state,
      post: async (path: string) => {
        posts.push(path);
        state = portfolio([item(2, { custodyVerification: "verificado", custodyVerifiedByName: "QA Admin", custodyVerifiedAt: "2028-03-05T10:00:00.000Z" })], [state.aVerificar[1]], []);
        return {};
      },
    };
    const ui = await mount(client);
    await ui.click("[data-testid=check-portfolio-tab-aVerificar]");
    expect(ui.q("[data-testid=check-portfolio-verify-note]")!.textContent).toContain("no prueban que se haya entregado");
    expect(ui.q("[data-testid=check-row-2-remittances]")!.textContent).toContain("#77 (02/11/2027)");
    expect(ui.q("[data-testid=check-row-4-confirm]")).toBeNull();
    expect(ui.q("[data-testid=check-row-4-origin-cancelled]")!.textContent).toContain("Cobro anulado");

    await ui.click("[data-testid=check-row-2-confirm]");
    expect(posts).toEqual(["/api/cash/check-portfolio/2/confirm-custody"]);
    expect(ui.q("[data-testid=check-row-2]")).toBeNull(); // sigue en la pestaña A verificar, ya sin ese cheque
    await ui.click("[data-testid=check-portfolio-tab-enCartera]");
    expect(ui.q("[data-testid=check-row-2-verified]")!.textContent).toContain("Verificado por QA Admin");
    await ui.unmount();
  });

  test("si se cancela la confirmación no llama a la API; un error de la API se muestra", async () => {
    const data = portfolio([], [item(2, { custodyVerification: "pendiente", canConfirmCustody: true })], []);
    const posts: string[] = [];
    (dom.window as any).confirm = () => false;
    const ui = await mount({ get: async () => data, post: async (p: string) => { posts.push(p); throw new Error("Este cheque no está pendiente de verificación."); } });
    await ui.click("[data-testid=check-portfolio-tab-aVerificar]");
    await ui.click("[data-testid=check-row-2-confirm]");
    expect(posts.length).toBe(0);
    (dom.window as any).confirm = () => true;
    await ui.click("[data-testid=check-row-2-confirm]");
    expect(posts.length).toBe(1);
    expect(ui.q("[data-testid=check-portfolio-error]")!.textContent).toContain("no está pendiente");
    await ui.unmount();
  });

  test("Utilizados: fecha, compañía y rendición; con la rendición anulada ofrece confirmar la devolución", async () => {
    const delivered = (id: number, status: string) => item(id, {
      status: "entregado_compania", deliveredAt: "2028-05-02T12:00:00.000Z",
      delivery: { id: 90 + id, status, remittanceId: status === "entregado" ? 41 : null, remittanceNumber: 41, companyName: "QA Seguros", deliveredOn: "2028-05-02", remittanceCancelledAt: null, returnedAt: null },
      canConfirmReturn: status === "devolucion_pendiente",
    });
    let state = portfolio([], [], [delivered(5, "entregado"), delivered(6, "devolucion_pendiente")]);
    const posts: string[] = [];
    (dom.window as any).confirm = () => true;
    const ui = await mount({
      get: async () => state,
      post: async (path: string) => { posts.push(path); state = portfolio([item(6)], [], [delivered(5, "entregado")]); return {}; },
    });
    await ui.click("[data-testid=check-portfolio-tab-utilizados]");
    expect(ui.q("[data-testid=check-row-5-delivered-on]")!.textContent).toBe("02/05/2028");
    expect(ui.q("[data-testid=check-row-5-company]")!.textContent).toBe("QA Seguros");
    expect(ui.q("[data-testid=check-row-5-remittance]")!.textContent).toBe("#41");
    expect(ui.q("[data-testid=check-row-5-confirm-return]")).toBeNull(); // entregado normal: sin botón
    expect(ui.q("[data-testid=check-row-6-return-pending]")!.textContent).toContain("devolución pendiente");
    await ui.click("[data-testid=check-row-6-confirm-return]");
    expect(posts).toEqual(["/api/cash/check-portfolio/6/confirm-return"]);
    expect(ui.q("[data-testid=check-row-6]")).toBeNull();
    await ui.click("[data-testid=check-portfolio-tab-enCartera]");
    expect(ui.q("[data-testid=check-row-6]")).not.toBeNull();
    await ui.unmount();
  });

  test("Fuera de cartera: selección en A verificar, confirmación con la cantidad, POST con los ids y pestaña nueva", async () => {
    const hist = (id: number, extra: Record<string, any> = {}) =>
      item(id, { custodyVerification: "pendiente", canConfirmCustody: true, canMarkOutOfPortfolio: true, ...extra });
    let state: any = portfolio([item(1)], [hist(2), hist(3), hist(4), item(5, { status: "depositado" })], []);
    state.fueraDeCartera = [];
    state.totals.fueraDeCartera = { count: 0, amountCents: 0 };
    const posts: Array<{ path: string; body: any }> = [];
    const ui = await mount({
      get: async () => state,
      post: async (path: string, body: any) => {
        posts.push({ path, body });
        const moved = state.aVerificar.filter((r: any) => body.checkIds.includes(r.id))
          .map((r: any) => ({ ...r, canMarkOutOfPortfolio: false, canConfirmCustody: false, outOfPortfolioAt: "2028-03-06T10:00:00.000Z", outOfPortfolioByName: "QA Admin" }));
        const rest = state.aVerificar.filter((r: any) => !body.checkIds.includes(r.id));
        state = { ...portfolio([item(1)], rest, []), fueraDeCartera: moved };
        state.totals.fueraDeCartera = { count: moved.length, amountCents: moved.reduce((s: number, r: any) => s + r.amountCents, 0) };
        return { moved: moved.length };
      },
    });
    expect(ui.q("[data-testid=check-portfolio-tab-fueraDeCartera]")!.textContent).toContain("Fuera de cartera (histórico) (0)");
    await ui.click("[data-testid=check-portfolio-tab-aVerificar]");
    // Solo los elegibles tienen casilla; sin selección el botón está deshabilitado.
    expect(ui.q("[data-testid=check-row-5-select]")).toBeNull();
    expect((ui.q("[data-testid=check-portfolio-mark-out]") as HTMLButtonElement).disabled).toBe(true);

    await ui.click("[data-testid=check-row-2-select]");
    await ui.click("[data-testid=check-row-4-select]");
    expect(ui.q("[data-testid=check-portfolio-selected-count]")!.textContent).toBe("2 seleccionados");
    await ui.click("[data-testid=check-portfolio-mark-out]");
    // Antes de confirmar: cuántos y cuánto, sin llamar a la API.
    expect(ui.q("[data-testid=check-portfolio-mark-confirm-count]")!.textContent).toContain("Se van a mover 2 cheques");
    expect(ui.q("[data-testid=check-portfolio-mark-confirm-count]")!.textContent).toContain("6.000,00"); // 200.000 + 400.000 centavos (el "$" lleva espacio duro)
    expect(posts.length).toBe(0);

    await ui.click("[data-testid=check-portfolio-mark-confirm-yes]");
    expect(posts).toEqual([{ path: "/api/cash/check-portfolio/mark-out-of-portfolio", body: { checkIds: [2, 4], expectedCount: 2 } }]);
    expect(ui.q("[data-testid=check-row-2]")).toBeNull();
    expect(ui.q("[data-testid=check-row-3]")).not.toBeNull();
    expect(ui.q("[data-testid=check-portfolio-mark-confirm]")).toBeNull();
    await ui.click("[data-testid=check-portfolio-tab-fueraDeCartera]");
    expect(ui.q("[data-testid=check-portfolio-tab-fueraDeCartera]")!.textContent).toContain("Fuera de cartera (histórico) (2)");
    expect(ui.q("[data-testid=check-row-4-out]")!.textContent).toContain("Marcado fuera de cartera por QA Admin · 06/03/2028");
    expect(ui.q("[data-testid=check-row-4-select]")).toBeNull();
    await ui.unmount();
  });

  test("Fuera de cartera: cancelar no llama a la API; seleccionar todos; un rechazo del servidor se muestra y no queda nada marcado", async () => {
    const hist = (id: number) => item(id, { custodyVerification: "pendiente", canConfirmCustody: true, canMarkOutOfPortfolio: true });
    const data = portfolio([], [hist(2), hist(3)], []);
    const posts: any[] = [];
    const ui = await mount({
      get: async () => data,
      post: async (_p: string, body: any) => { posts.push(body); throw new Error("1 de los 2 cheques elegidos ya no están pendientes de verificación. No se marcó ninguno: actualizá la lista y volvé a intentar."); },
    });
    await ui.click("[data-testid=check-portfolio-tab-aVerificar]");
    await ui.click("[data-testid=check-portfolio-select-all]");
    expect(ui.q("[data-testid=check-portfolio-selected-count]")!.textContent).toBe("2 seleccionados");
    await ui.click("[data-testid=check-portfolio-mark-out]");
    await ui.click("[data-testid=check-portfolio-mark-confirm-no]");
    expect(ui.q("[data-testid=check-portfolio-mark-confirm]")).toBeNull();
    expect(posts.length).toBe(0);

    await ui.click("[data-testid=check-portfolio-mark-out]");
    await ui.click("[data-testid=check-portfolio-mark-confirm-yes]");
    expect(posts).toEqual([{ checkIds: [2, 3], expectedCount: 2 }]);
    expect(ui.q("[data-testid=check-portfolio-error]")!.textContent).toContain("No se marcó ninguno");
    expect(ui.q("[data-testid=check-row-2]")).not.toBeNull();
    await ui.unmount();
  });

  test("Fuera de cartera: desde Caja un cheque marcado no ofrece «Está en la oficina» en ninguna pestaña", async () => {
    // Defensivo: aunque llegara con canConfirmCustody=true, en «Fuera de cartera» no hay botón.
    const marked = item(7, {
      custodyVerification: "pendiente", canConfirmCustody: true, canMarkOutOfPortfolio: false,
      outOfPortfolioAt: "2028-03-06T10:00:00.000Z", outOfPortfolioByName: "QA Admin",
    });
    const data: any = { ...portfolio([], [item(8, { custodyVerification: "pendiente", canConfirmCustody: true, canMarkOutOfPortfolio: true })], []), fueraDeCartera: [marked] };
    data.totals.fueraDeCartera = { count: 1, amountCents: marked.amountCents };
    const posts: string[] = [];
    (dom.window as any).confirm = () => true;
    const ui = await mount({ get: async () => data, post: async (p: string) => { posts.push(p); return {}; } });
    for (const t of ["enCartera", "aVerificar", "utilizados", "fueraDeCartera"]) {
      await ui.click(`[data-testid=check-portfolio-tab-${t}]`);
      expect(ui.q("[data-testid=check-row-7-confirm]")).toBeNull();
      expect(ui.q("[data-testid=check-row-7-select]")).toBeNull();
    }
    // Sigue visible en su pestaña, con quién y cuándo, y nunca se llamó a confirm-custody.
    expect(ui.q("[data-testid=check-row-7-out]")!.textContent).toContain("Marcado fuera de cartera por QA Admin");
    expect(ui.container.textContent).not.toContain("Está en la oficina");
    expect(posts.filter((p) => p.includes("/7/confirm-custody"))).toEqual([]);
    // Control: el histórico que sigue A verificar sí ofrece el botón.
    await ui.click("[data-testid=check-portfolio-tab-aVerificar]");
    expect(ui.q("[data-testid=check-row-8-confirm]")).not.toBeNull();
    await ui.unmount();
  });

  test("error de carga: mensaje con reintento", async () => {
    const ui = await mount({ get: async () => { throw new Error("x"); }, post: async () => ({}) });
    expect(ui.q("[data-testid=check-portfolio-load-error]")).not.toBeNull();
    await ui.unmount();
  });
});

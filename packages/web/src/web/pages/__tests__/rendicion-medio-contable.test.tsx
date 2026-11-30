// Rendiciones: «Medio contable de la partida» ≠ «Cheques de cartera a
// entregar». Caso: la partida dice Cheque, la compañía cobra por
// transferencia y no se elige ningún cheque físico.
//   - Modal: aviso «Esto no mueve cheques de cartera»; el pedido lleva la
//     partida con Cheque, solo transferencia en los medios y ningún cheque.
//   - Comprobante (detalle de la rendición): partida «Cheque», medios
//     «Transferencia», nota de que no se entregaron cheques de cartera.
// <NuevaRendicionModal> y <RendicionesTab> reales sobre jsdom con fetch
// simulado. Datos ficticios.
import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { JSDOM } from "jsdom";

const LOTE_CHILD = {
  source: "payment", sourceId: 902, batchId: 77, amount: 20000, paymentMethod: "lote", entryType: null,
  dueDate: null, clientName: "Cliente Ficticio", policyNumber: "POL-FICT-1", companyName: "Aseguradora Ejemplo", notes: null,
  hasSurcharge: false, splits: [{ method: "cheque", amountCents: 2000000, notes: null }], paymentGroup: "own",
};
const AVAILABLE = [{
  id: 31, checkNumber: "00012345", bankName: "Banco Ficticio", drawerName: "Librador Ejemplo", dueDate: "2027-08-10", amountCents: 2000000,
  origin: { type: "batch", id: 77, status: "confirmado", date: "2027-07-01" }, insuredDisplay: "Cliente Ficticio",
}];
const REMITTANCE = {
  id: 41, date: "2027-07-15", canal: "directo", notes: null, paymentBreakdown: { transferencia: 20000 },
  totalAmount: 20000, totalPaid: 20000, status: "confirmada", itemCount: 1, adeudadoCount: 0, adeudadoTotal: 0, deliveredChecks: [],
};
const REMITTANCE_ITEMS = [{
  id: 501, remittanceId: 41, source: "payment", sourceId: 902, amount: 20000, debtorStatus: "pagado",
  clientName: "Cliente Ficticio", policyNumber: "POL-FICT-1", companyName: "Aseguradora Ejemplo", paymentMethod: "cheque", paidAt: null,
}];

let dom: JSDOM;
const originalGlobals: Record<string, any> = {};
const calls: Array<{ url: string; method: string; body: any }> = [];

function installFetch() {
  (globalThis as any).fetch = async (input: any, init?: any) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    calls.push({ url, method, body: init?.body ? JSON.parse(init.body) : null });
    const json = (body: any) => ({ ok: true, status: 200, json: async () => body }) as any;
    if (url === "/api/auth/me") return json({ user: { id: 1, name: "Admin Ficticio", email: "x@example.test", role: "admin" } });
    if (url === "/api/remittances/pending") return json([LOTE_CHILD]);
    if (url === "/api/remittances/available-checks") return json(AVAILABLE);
    if (url === "/api/companies") return json([{ id: 7, name: "Aseguradora Ejemplo" }]);
    if (url === "/api/remittances" && method === "POST") return json({ ok: true, id: 41 });
    if (url === "/api/remittances") return json([REMITTANCE]);
    if (url === "/api/remittances/41/items") return json(REMITTANCE_ITEMS);
    throw new Error(`Unmocked fetch in test: ${method} ${url}`);
  };
}

beforeAll(async () => {
  dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost/" });
  for (const key of ["window", "document", "navigator", "localStorage", "HTMLElement", "HTMLInputElement", "HTMLSelectElement", "Event", "MouseEvent", "Node", "customElements"] as const) {
    originalGlobals[key] = (globalThis as any)[key];
    (globalThis as any)[key] = (dom.window as any)[key];
  }
  originalGlobals.fetch = (globalThis as any).fetch;
  originalGlobals.IS_REACT_ACT_ENVIRONMENT = (globalThis as any).IS_REACT_ACT_ENVIRONMENT;
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  dom.window.localStorage.setItem("session_id", "sesion-ficticia");
  installFetch();
  await import("react-dom/client");
  await import("../cobranzas");
}, 120_000);

afterAll(() => {
  for (const key of Object.keys(originalGlobals)) {
    if (originalGlobals[key] === undefined) delete (globalThis as any)[key];
    else (globalThis as any)[key] = originalGlobals[key];
  }
  dom.window.close();
});

async function flush(ticks = 8) {
  for (let i = 0; i < ticks; i++) await new Promise((r) => setTimeout(r, 0));
}

async function mount(element: (React: any, mod: any, auth: any) => any) {
  const React = await import("react");
  const { act } = React;
  const { createRoot } = await import("react-dom/client");
  const mod = await import("../cobranzas");
  const auth = await import("../../lib/auth");
  const container = dom.window.document.createElement("div");
  dom.window.document.body.appendChild(container);
  const root = createRoot(container as any);
  await act(async () => { root.render(element(React, mod, auth)); await flush(); });
  const inputSetter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")!.set!;
  const selectSetter = Object.getOwnPropertyDescriptor(dom.window.HTMLSelectElement.prototype, "value")!.set!;
  return {
    container,
    click: async (el: Element) => { await act(async () => { (el as HTMLElement).click(); await flush(); }); },
    setInput: async (el: HTMLInputElement, v: string) => { await act(async () => { inputSetter.call(el, v); el.dispatchEvent(new dom.window.Event("input", { bubbles: true })); await flush(); }); },
    setSelect: async (el: HTMLSelectElement, v: string) => { await act(async () => { selectSetter.call(el, v); el.dispatchEvent(new dom.window.Event("change", { bubbles: true })); await flush(); }); },
    unmount: async () => { await act(async () => root.unmount()); container.remove(); },
  };
}

const byText = (root: Element, tag: string, text: string) =>
  Array.from(root.querySelectorAll(tag)).find((el) => el.textContent?.trim().startsWith(text)) as HTMLElement | undefined;

describe("Medio contable de la partida vs. cheques de cartera a entregar", () => {
  test("modal: partida Cheque pagada por transferencia, sin elegir cheques → el pedido no mueve cheques", async () => {
    calls.length = 0;
    const ui = await mount((React, mod) => React.createElement(mod.NuevaRendicionModal, { onClose: () => {}, onSaved: () => {} }));
    try {
      const row = Array.from(ui.container.querySelectorAll("div.cursor-pointer")).find((d) => d.querySelector("p")?.textContent === "Cliente Ficticio")!;
      await ui.click(row);
      await ui.click(byText(ui.container, "button", "Siguiente")!);

      const block = ui.container.querySelector('[data-testid="rendicion-medio-contable"]')!;
      expect(block.querySelector("label")!.textContent).toContain("Medio contable de la partida");
      expect(ui.container.querySelector('[data-testid="rendicion-medio-contable-aviso"]')!.textContent).toContain("Esto no mueve cheques de cartera");
      expect(ui.container.querySelector('[data-testid="rendicion-cheques-picker"]')!.textContent).toContain("Cheques de cartera a entregar");
      // La opción Cheque sigue disponible para la partida.
      const select = block.querySelector("select") as HTMLSelectElement;
      expect(Array.from(select.options).map((o) => o.value)).toContain("cheque");
      await ui.setSelect(select, "cheque");

      const transferencia = Array.from(ui.container.querySelectorAll("label"))
        .find((l) => l.textContent?.trim() === "Transferencia")!.nextElementSibling!.querySelector("input") as HTMLInputElement;
      await ui.setInput(transferencia, "20000");
      expect((ui.container.querySelector('[data-testid="rendicion-cheque-31-check"]') as HTMLInputElement).checked).toBe(false);
      await ui.click(byText(ui.container, "button", "Confirmar Rendición")!);

      const post = calls.find((c) => c.url === "/api/remittances" && c.method === "POST")!;
      expect(post.body.items.map((i: any) => i.paymentMethod)).toEqual(["cheque"]);
      expect(post.body.paymentBreakdown).toEqual({ transferencia: 20000 });
      expect(post.body.deliveredCheckIds).toBeUndefined();
      expect(post.body.deliveryCompanyId).toBeUndefined();
    } finally {
      await ui.unmount();
    }
  }, 30_000);

  test("comprobante: la partida dice Cheque (medio contable), los medios dicen Transferencia y se aclara que no se entregaron cheques", async () => {
    const ui = await mount((React, mod, auth) => React.createElement(auth.AuthProvider, null, React.createElement(mod.RendicionesTab)));
    try {
      expect(ui.container.textContent).toContain("Transferencia: $");
      expect(ui.container.querySelector('[data-testid="rendicion-41-delivered-checks"]')).toBeNull();
      const header = Array.from(ui.container.querySelectorAll("div.cursor-pointer")).find((d) => d.textContent?.includes("2027-07-15"))!;
      await ui.click(header);
      const note = ui.container.querySelector('[data-testid="rendicion-41-no-physical-checks"]')!;
      expect(note.textContent).toContain("No se entregaron cheques de cartera");
      expect(note.textContent).toContain("Transferencia");
      expect(ui.container.textContent).toContain("Medio contable");
      const badge = Array.from(ui.container.querySelectorAll("span")).find((s) => s.textContent === "Cheque");
      expect(badge).toBeDefined();
    } finally {
      await ui.unmount();
    }
  }, 30_000);
});

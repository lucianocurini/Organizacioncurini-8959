// "Imputar pago": al elegir la póliza vigente, el selector de cuota también
// ofrece las cuotas pendientes de su PRÓXIMA póliza (ya cargada, todavía sin
// iniciar), agrupadas e identificadas con su fecha de inicio. Elegir una de
// esas cuotas imputa el pago a la próxima póliza (policyId de la cuota).
//
// Mismo arnés que payment-modal-policy-selector.test.tsx (datos ficticios).
import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { JSDOM } from "jsdom";
import { asCollectableSelectorRows, COLLECTABLE_POLICIES_PATH } from "./policy-selector-fixtures";

const DATE = "2026-12-03";
const NUMBER = "UPC-0001"; // renovación con el mismo número

const P_VIGENTE = { policy: { id: 9301, policyNumber: NUMBER, startDate: "2026-06-15", endDate: "2026-12-15", status: "renovada" }, insured: { id: 1, name: "Ana Ficticia" }, company: { id: 4, name: "Compañía Demo" } };
const P_PROXIMA = { policy: { id: 9302, policyNumber: NUMBER, startDate: "2026-12-15", endDate: "2027-06-15", renewedFromId: 9301 }, insured: { id: 1, name: "Ana Ficticia" }, company: { id: 4, name: "Compañía Demo" }, via: "proxima_inmediata" };
const P_OTRA = { policy: { id: 9303, policyNumber: "UPC-OTRA" }, insured: { id: 2, name: "Beto Ficticio" }, company: { id: 4, name: "Compañía Demo" } };

const row = (installmentId: number, policyId: number, installmentNumber: number, dueDate: string) =>
  ({ installmentId, installmentNumber, dueDate, amount: 1000 + installmentNumber, status: "pendiente", policyId });
const PENDING: Record<number, any[]> = {
  9301: [row(401, 9301, 6, "2026-11-15")],
  9302: [row(411, 9302, 1, "2026-12-15"), row(412, 9302, 2, "2027-01-15")],
  9303: [row(421, 9303, 1, "2026-11-20")],
};

let dom: JSDOM;
const originalGlobals: Record<string, any> = {};
function installJsdomGlobals() {
  dom = new JSDOM("<!doctype html><html><body><div id=\"root\"></div></body></html>", { url: "http://localhost/" });
  const keys = ["window", "document", "navigator", "localStorage", "HTMLInputElement", "HTMLElement", "Event", "MouseEvent", "Node", "customElements"] as const;
  for (const key of keys) {
    originalGlobals[key] = (globalThis as any)[key];
    (globalThis as any)[key] = (dom.window as any)[key];
  }
  originalGlobals.fetch = (globalThis as any).fetch;
  originalGlobals.IS_REACT_ACT_ENVIRONMENT = (globalThis as any).IS_REACT_ACT_ENVIRONMENT;
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
}
function restoreGlobals() {
  for (const key of Object.keys(originalGlobals)) {
    if (originalGlobals[key] === undefined) delete (globalThis as any)[key];
    else (globalThis as any)[key] = originalGlobals[key];
  }
  dom.window.close();
}

function mockFetch() {
  const calls: Array<{ url: string; method: string; body: any }> = [];
  (globalThis as any).fetch = async (input: any, init?: any) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    calls.push({ url, method, body: init?.body ? JSON.parse(init.body) : null });
    const json = (body: any) => ({ ok: true, status: 200, json: async () => body }) as any;
    if (url.startsWith(COLLECTABLE_POLICIES_PATH)) return json(asCollectableSelectorRows([P_VIGENTE, P_PROXIMA, P_OTRA]));
    if (url.startsWith("/api/installments/pending-for-payment")) {
      const policyId = Number(new URL(url, "http://localhost").searchParams.get("policyId"));
      return json(PENDING[policyId] ?? []);
    }
    if (url.startsWith("/api/policies/cash-period-search")) return json([]);
    if (url === "/api/payments" && method === "POST") return json({ id: 5001 });
    throw new Error(`Unmocked fetch in test: ${method} ${url}`);
  };
  return {
    pendingPolicyIds: () => calls.filter((c) => c.url.startsWith("/api/installments/pending-for-payment"))
      .map((c) => Number(new URL(c.url, "http://localhost").searchParams.get("policyId"))),
    paymentPost: () => calls.find((c) => c.url === "/api/payments" && c.method === "POST"),
  };
}

async function flush(ticks = 6) {
  for (let i = 0; i < ticks; i++) await new Promise((resolve) => setTimeout(resolve, 0));
}
function buttonByText(container: Element, text: string): HTMLButtonElement | undefined {
  return Array.from(container.querySelectorAll("button")).find((b) => b.textContent?.trim().startsWith(text)) as HTMLButtonElement | undefined;
}
function elementAfterLabel(container: Element, labelText: string): Element {
  const label = Array.from(container.querySelectorAll("label")).find((l) => l.textContent?.trim() === labelText);
  if (!label) throw new Error(`Label no encontrado: ${labelText}`);
  return label.nextElementSibling!;
}
const installmentSelect = (c: Element) => elementAfterLabel(c, "Cuota (opcional)") as HTMLSelectElement;
const paymentDateInput = (c: Element) => elementAfterLabel(c, "Fecha de pago *") as HTMLInputElement;

const MODULE_LOAD_TIMEOUT_MS = 120_000;
const TEST_TIMEOUT_MS = 30_000;

async function render(selectPolicyId: number) {
  const React = await import("react");
  const { act } = React;
  const { createRoot } = await import("react-dom/client");
  const { PaymentModal } = await import("../cobranzas");
  const container = dom.window.document.createElement("div");
  dom.window.document.body.appendChild(container);
  const root = createRoot(container as any);
  const inputSetter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")!.set!;
  const selectSetter = Object.getOwnPropertyDescriptor(dom.window.HTMLSelectElement.prototype, "value")!.set!;
  await act(async () => {
    root.render(React.createElement(PaymentModal, { open: true, onClose: () => {}, onSaved: () => {}, editing: null }));
    await flush();
  });
  await act(async () => {
    inputSetter.call(paymentDateInput(container), DATE);
    paymentDateInput(container).dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    await flush();
  });
  await act(async () => {
    buttonByText(container, "Seleccionar póliza...")!.click();
    await flush(1);
    (container.querySelector(`[data-testid="policy-option-${selectPolicyId}"]`) as HTMLButtonElement).click();
    await flush();
  });
  async function selectInstallment(value: string) {
    await act(async () => {
      const select = installmentSelect(container);
      selectSetter.call(select, value);
      select.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
      await flush();
    });
  }
  async function click(el: HTMLElement) { await act(async () => { el.click(); await flush(); }); }
  async function unmount() { await act(async () => { root.unmount(); }); container.remove(); }
  return { container, selectInstallment, click, unmount };
}

describe("PaymentModal — cuotas de la próxima póliza", () => {
  beforeAll(async () => {
    installJsdomGlobals();
    await import("react-dom/client");
    await import("../cobranzas");
  }, MODULE_LOAD_TIMEOUT_MS);
  afterAll(() => { restoreGlobals(); });

  test("el selector de pólizas identifica la próxima con su fecha de inicio", async () => {
    mockFetch();
    const ui = await render(P_OTRA.policy.id);
    try {
      await ui.click(Array.from(ui.container.querySelectorAll("button")).find((b) => b.textContent?.includes("UPC-OTRA —"))!);
      const text = ui.container.querySelector(`[data-testid="policy-option-${P_PROXIMA.policy.id}"]`)!.textContent!;
      expect(text).toContain("Próxima — inicia 15/12/2026");
    } finally {
      await ui.unmount();
    }
  }, TEST_TIMEOUT_MS);

  test("elegida la vigente: ofrece sus cuotas y las de la próxima (agrupadas, con fecha de inicio); elegir una de la próxima imputa a esa póliza", async () => {
    const f = mockFetch();
    const ui = await render(P_VIGENTE.policy.id);
    try {
      expect(new Set(f.pendingPolicyIds())).toEqual(new Set([9301, 9302]));
      const select = installmentSelect(ui.container);
      expect(Array.from(select.options).map((o) => o.value)).toEqual(["", "401", "411", "412"]);
      const upcomingGroup = ui.container.querySelector('[data-testid="installment-group-9302"]') as HTMLOptGroupElement;
      expect(upcomingGroup.label).toBe(`Póliza ${NUMBER} · Próxima — inicia 15/12/2026`);
      expect((ui.container.querySelector('[data-testid="installment-group-9301"]') as HTMLOptGroupElement).label).toBe(`Póliza ${NUMBER}`);
      expect(upcomingGroup.textContent).toContain("próxima póliza (inicia 15/12/2026)");

      await ui.selectInstallment("411");
      expect(installmentSelect(ui.container).value).toBe("411");
      // La lista no cambia al pasar el pago a la próxima (conjunto simétrico, sin nueva consulta).
      expect(Array.from(installmentSelect(ui.container).options).map((o) => o.value)).toEqual(["", "401", "411", "412"]);
      expect(f.pendingPolicyIds().length).toBe(2);
      expect(ui.container.querySelector('[data-testid="upcoming-installment-note"]')!.textContent).toContain("inicia el 15/12/2026");

      await ui.click(buttonByText(ui.container, "Imputar pago")!);
      const post = f.paymentPost();
      expect(post?.body).toMatchObject({ policyId: 9302, installmentId: 411, amount: 1001, paymentDate: DATE });

    } finally {
      await ui.unmount();
    }
  }, TEST_TIMEOUT_MS);

  test("una cuota de la vigente se sigue imputando a la vigente; una póliza sin próxima muestra la lista simple", async () => {
    const f = mockFetch();
    const ui = await render(P_VIGENTE.policy.id);
    try {
      await ui.selectInstallment("401");
      expect(ui.container.querySelector('[data-testid="upcoming-installment-note"]')).toBeNull();
      await ui.click(buttonByText(ui.container, "Imputar pago")!);
      expect(f.paymentPost()?.body).toMatchObject({ policyId: 9301, installmentId: 401 });
    } finally {
      await ui.unmount();
    }
    const f2 = mockFetch();
    const ui2 = await render(P_OTRA.policy.id);
    try {
      expect(f2.pendingPolicyIds()).toEqual([9303]);
      expect(installmentSelect(ui2.container).querySelectorAll("optgroup").length).toBe(0);
      expect(Array.from(installmentSelect(ui2.container).options).map((o) => o.value)).toEqual(["", "421"]);
    } finally {
      await ui2.unmount();
    }
  }, TEST_TIMEOUT_MS);
});

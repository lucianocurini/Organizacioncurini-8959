// "Nueva Rendición" con un pago de contado cobrado con redondeo positivo
// autorizado: muestra el excedente y el total a entregar, deja entregar el
// cheque completo a la compañía del contado y aplica las mismas reglas de
// importes y cheques que POST /api/remittances (regla definitiva: medios =
// contractual + excedente exacto, con o sin cheques). Redondeo negativo y
// contados sin excedente, sin cambios.
//
// Mismo arnés que nueva-rendicion-modal-cash-period.test.tsx.
import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { JSDOM } from "jsdom";

const CASH_CENTS = 121252979;
const CHECK_CENTS = 121253000;

function cashItem(overrides: Record<string, any>, cpp: Record<string, any> = {}) {
  return {
    source: "payment_batch", sourceId: 801, paymentBatchId: 801, amount: CASH_CENTS / 100, paymentMethod: "cheque",
    paymentDate: "2026-12-18", dueDate: null, clientName: "QA Contado Redondeo", policyNumber: "POL-RED-1", companyName: "Compañía QA",
    notes: null, hasSurcharge: false, splits: [{ method: "cheque", amountCents: CHECK_CENTS, notes: null }],
    paymentGroup: "own", isCashPeriodPayment: true, concept: "Pago de contado",
    cashPeriodPayment: {
      id: 81, policyId: 1, rebillingId: null, periodStart: "2026-01-01", periodEnd: "2026-12-31",
      installmentCount: 4, nominalAmountCents: 130000000, discountAmountCents: 130000000 - CASH_CENTS,
      cashAmountCents: CASH_CENTS, receivedAmountCents: CHECK_CENTS, hasChecks: true, mixedBatch: false,
      authorizedRoundingExcessCents: 21, ...cpp,
    },
    blocked: false, blockedCode: null, blockedReason: null,
    ...overrides,
  };
}
const OTHER_COMPANY_PAYMENT = {
  source: "payment", sourceId: 991, amount: CASH_CENTS / 100, paymentMethod: "transferencia", batchId: null, paymentDate: "2026-12-18",
  dueDate: null, clientName: "QA Pago Otra", policyNumber: "POL-OTRA", companyName: "Otra Compañía QA", notes: null,
  hasSurcharge: false, splits: [{ method: "transferencia", amountCents: CASH_CENTS, notes: null }], paymentGroup: "own",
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

const COMPANIES_LIST = [{ id: 7, name: "Compañía QA" }, { id: 8, name: "Otra Compañía QA" }];
function availableCheck(id: number, amountCents: number) {
  return {
    id, checkNumber: `CH-${id}`, bankName: "Banco QA", drawerName: "Librador QA", dueDate: "2027-01-10", amountCents,
    origin: { type: "batch", id: 801, status: "confirmado", date: "2026-12-18" }, insuredDisplay: "Asegurado QA",
  };
}
function mockFetch(pending: any[], availableChecks: any[] = []) {
  const calls: Array<{ url: string; method: string; body: any }> = [];
  (globalThis as any).fetch = async (input: any, init?: any) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    calls.push({ url, method, body: init?.body ? JSON.parse(init.body) : null });
    const json = (body: any) => ({ ok: true, status: 200, json: async () => body }) as any;
    if (url === "/api/remittances/pending") return json(pending);
    if (url === "/api/remittances/available-checks") return json(availableChecks);
    if (url === "/api/companies") return json(COMPANIES_LIST);
    if (url === "/api/remittances" && method === "POST") return json({ ok: true, id: 4243 });
    throw new Error(`Unmocked fetch in test: ${method} ${url}`);
  };
  return { remittancePost: () => calls.find((c) => c.url === "/api/remittances" && c.method === "POST") };
}
async function flush(ticks = 6) {
  for (let i = 0; i < ticks; i++) await new Promise((resolve) => setTimeout(resolve, 0));
}
function buttonByText(container: Element, text: string): HTMLButtonElement | undefined {
  return Array.from(container.querySelectorAll("button")).find((b) => b.textContent?.trim().startsWith(text)) as HTMLButtonElement | undefined;
}
function selectableRow(container: Element, clientName: string): HTMLElement | undefined {
  return Array.from(container.querySelectorAll("div.cursor-pointer"))
    .find((d) => d.querySelector("p")?.textContent === clientName) as HTMLElement | undefined;
}
const byTestId = (c: Element, id: string) => c.querySelector(`[data-testid="${id}"]`) as HTMLElement | null;

const MODULE_LOAD_TIMEOUT_MS = 120_000;
const TEST_TIMEOUT_MS = 30_000;

async function renderModal() {
  const React = await import("react");
  const { act } = React;
  const { createRoot } = await import("react-dom/client");
  const { NuevaRendicionModal } = await import("../cobranzas");
  const container = dom.window.document.createElement("div");
  dom.window.document.body.appendChild(container);
  const root = createRoot(container as any);
  const inputSetter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")!.set!;
  const selectSetter = Object.getOwnPropertyDescriptor(dom.window.HTMLSelectElement.prototype, "value")!.set!;
  await act(async () => {
    root.render(React.createElement(NuevaRendicionModal, { onClose: () => {}, onSaved: () => {} }));
    await flush();
  });
  async function click(el: HTMLElement) { await act(async () => { el.click(); await flush(); }); }
  async function setInput(input: HTMLInputElement, value: string) {
    await act(async () => {
      inputSetter.call(input, value);
      input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
      await flush();
    });
  }
  async function setSelect(select: HTMLSelectElement, value: string) {
    await act(async () => {
      selectSetter.call(select, value);
      select.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
      await flush();
    });
  }
  async function unmount() { await act(async () => { root.unmount(); }); container.remove(); }
  const efectivoInput = () => Array.from(container.querySelectorAll("label"))
    .find((l) => l.textContent?.trim() === "Efectivo")!.nextElementSibling!.querySelector("input") as HTMLInputElement;
  return { container, click, setInput, setSelect, unmount, efectivoInput };
}

describe("NuevaRendicionModal — redondeo positivo autorizado", () => {
  beforeAll(async () => {
    installJsdomGlobals();
    await import("react-dom/client");
    await import("../cobranzas");
  }, MODULE_LOAD_TIMEOUT_MS);
  afterAll(() => { restoreGlobals(); });

  test("el pendiente muestra el redondeo autorizado y el total a entregar; el contractual no cambia", async () => {
    mockFetch([cashItem({})]);
    const ui = await renderModal();
    try {
      const row = selectableRow(ui.container, "QA Contado Redondeo")!;
      expect(row.textContent).toMatch(/Total a rendir\s*\$\s*1\.212\.529,79/);
      const excess = row.querySelector('[data-testid="cash-period-authorized-excess"]')!;
      expect(excess.textContent).toMatch(/Redondeo autorizado \+\$\s*0,21: se entrega a la compañía/);
      expect(excess.textContent).toMatch(/Total a entregar \$\s*1\.212\.530/);
    } finally {
      await ui.unmount();
    }
  }, TEST_TIMEOUT_MS);

  test("cheque completo ($1.212.530) a la compañía del contado: sin error, resumen visible y payload con el contractual", async () => {
    const fetchMock = mockFetch([cashItem({})], [availableCheck(21, CHECK_CENTS)]);
    const ui = await renderModal();
    try {
      await ui.click(selectableRow(ui.container, "QA Contado Redondeo")!);
      await ui.click(buttonByText(ui.container, "Siguiente")!);
      await ui.click(byTestId(ui.container, "rendicion-cheque-21-check")!);
      expect(byTestId(ui.container, "rendicion-cheques-error")).toBeNull();
      expect(byTestId(ui.container, "rendicion-contractual-total")!.textContent).toMatch(/\$\s*1\.212\.529,79/);
      expect(byTestId(ui.container, "rendicion-authorized-excess")!.textContent).toMatch(/\+\$\s*0,21/);
      expect(byTestId(ui.container, "rendicion-total-to-deliver")!.textContent).toMatch(/\$\s*1\.212\.530/);
      const total = byTestId(ui.container, "rendicion-breakdown-total")!;
      expect(total.className).toContain("text-green-400");
      const confirm = byTestId(ui.container, "rendicion-confirm") as HTMLButtonElement;
      expect(confirm.disabled).toBe(false);
      await ui.click(confirm);
      const post = fetchMock.remittancePost()!;
      expect(post.body.paymentBreakdown).toEqual({ cheque: CHECK_CENTS / 100 });
      expect(post.body.deliveredCheckIds).toEqual([21]);
      expect(post.body.deliveryCompanyId).toBe(7);
      expect(post.body.items).toEqual([expect.objectContaining({ source: "payment_batch", sourceId: 801, amount: CASH_CENTS / 100, debtorStatus: "pagado" })]);
    } finally {
      await ui.unmount();
    }
  }, TEST_TIMEOUT_MS);

  test("sin excedente autorizado, el mismo cheque sigue rechazado (igual que hoy)", async () => {
    const fetchMock = mockFetch([cashItem({}, { authorizedRoundingExcessCents: 0 })], [availableCheck(21, CHECK_CENTS)]);
    const ui = await renderModal();
    try {
      await ui.click(selectableRow(ui.container, "QA Contado Redondeo")!);
      await ui.click(buttonByText(ui.container, "Siguiente")!);
      await ui.click(byTestId(ui.container, "rendicion-cheque-21-check")!);
      expect(byTestId(ui.container, "rendicion-cheques-error")!.textContent).toContain("superan lo que se rinde a Compañía QA");
      expect(byTestId(ui.container, "rendicion-rounding-summary")).toBeNull();
      const confirm = byTestId(ui.container, "rendicion-confirm") as HTMLButtonElement;
      expect(confirm.disabled).toBe(true);
      await ui.click(confirm);
      expect(fetchMock.remittancePost()).toBeUndefined();
    } finally {
      await ui.unmount();
    }
  }, TEST_TIMEOUT_MS);

  test("medios por encima del excedente (cheque + $0,10): no deja confirmar", async () => {
    const fetchMock = mockFetch([cashItem({})], [availableCheck(21, CHECK_CENTS)]);
    const ui = await renderModal();
    try {
      await ui.click(selectableRow(ui.container, "QA Contado Redondeo")!);
      await ui.click(buttonByText(ui.container, "Siguiente")!);
      await ui.click(byTestId(ui.container, "rendicion-cheque-21-check")!);
      await ui.setInput(ui.efectivoInput(), "0.10");
      expect(byTestId(ui.container, "rendicion-breakdown-total")!.className).toContain("text-red-400");
      expect(byTestId(ui.container, "rendicion-breakdown-total")!.textContent).toContain("con el excedente autorizado");
      expect((byTestId(ui.container, "rendicion-confirm") as HTMLButtonElement).disabled).toBe(true);
      await ui.click(byTestId(ui.container, "rendicion-confirm")!);
      expect(fetchMock.remittancePost()).toBeUndefined();
    } finally {
      await ui.unmount();
    }
  }, TEST_TIMEOUT_MS);

  test("con cheques, un cheque por solo el contractual no alcanza: falta el excedente y no deja confirmar", async () => {
    const fetchMock = mockFetch([cashItem({})], [availableCheck(23, CASH_CENTS)]);
    const ui = await renderModal();
    try {
      await ui.click(selectableRow(ui.container, "QA Contado Redondeo")!);
      await ui.click(buttonByText(ui.container, "Siguiente")!);
      await ui.click(byTestId(ui.container, "rendicion-cheque-23-check")!);
      expect(byTestId(ui.container, "rendicion-breakdown-total")!.className).toContain("text-red-400");
      expect((byTestId(ui.container, "rendicion-confirm") as HTMLButtonElement).disabled).toBe(true);
      // Completando los $0,21 en efectivo, sí.
      await ui.setInput(ui.efectivoInput(), "0.21");
      expect((byTestId(ui.container, "rendicion-confirm") as HTMLButtonElement).disabled).toBe(false);
      await ui.click(byTestId(ui.container, "rendicion-confirm")!);
      expect(fetchMock.remittancePost()!.body.paymentBreakdown).toEqual({ efectivo: 0.21, cheque: CASH_CENTS / 100 });
    } finally {
      await ui.unmount();
    }
  }, TEST_TIMEOUT_MS);

  test("el excedente de una compañía no habilita entregar el cheque a otra", async () => {
    const fetchMock = mockFetch([cashItem({}), OTHER_COMPANY_PAYMENT], [availableCheck(21, CHECK_CENTS)]);
    const ui = await renderModal();
    try {
      await ui.click(selectableRow(ui.container, "QA Contado Redondeo")!);
      await ui.click(selectableRow(ui.container, "QA Pago Otra")!);
      await ui.click(buttonByText(ui.container, "Siguiente")!);
      await ui.click(byTestId(ui.container, "rendicion-cheque-21-check")!);
      await ui.setSelect(byTestId(ui.container, "rendicion-cheques-company") as HTMLSelectElement, "8");
      const transferInput = Array.from(ui.container.querySelectorAll("label"))
        .find((l) => l.textContent?.trim() === "Transferencia")!.nextElementSibling!.querySelector("input") as HTMLInputElement;
      await ui.setInput(transferInput, String(CASH_CENTS / 100));
      expect(byTestId(ui.container, "rendicion-cheques-error")!.textContent).toContain("superan lo que se rinde a Otra Compañía QA");
      expect((byTestId(ui.container, "rendicion-confirm") as HTMLButtonElement).disabled).toBe(true);
      // A la compañía del contado, el mismo armado sí se puede confirmar.
      await ui.setSelect(byTestId(ui.container, "rendicion-cheques-company") as HTMLSelectElement, "7");
      expect(byTestId(ui.container, "rendicion-cheques-error")).toBeNull();
      expect((byTestId(ui.container, "rendicion-confirm") as HTMLButtonElement).disabled).toBe(false);
      expect(fetchMock.remittancePost()).toBeUndefined();
    } finally {
      await ui.unmount();
    }
  }, TEST_TIMEOUT_MS);

  test("sin cheques: solo contractual + excedente exacto; el contractual solo o $0,01 de diferencia no dejan confirmar (sin tolerancia de $1)", async () => {
    const fetchMock = mockFetch([cashItem({ paymentMethod: "efectivo", splits: [{ method: "efectivo", amountCents: CHECK_CENTS, notes: null }] }, { hasChecks: false })]);
    const ui = await renderModal();
    try {
      await ui.click(selectableRow(ui.container, "QA Contado Redondeo")!);
      await ui.click(buttonByText(ui.container, "Siguiente")!);
      const confirm = () => byTestId(ui.container, "rendicion-confirm") as HTMLButtonElement;
      for (const value of [CASH_CENTS, CHECK_CENTS - 1, CHECK_CENTS + 1]) {
        await ui.setInput(ui.efectivoInput(), String(value / 100));
        expect(byTestId(ui.container, "rendicion-breakdown-total")!.className).toContain("text-red-400");
        expect(byTestId(ui.container, "rendicion-breakdown-total")!.textContent).toMatch(/esperado: \$\s*1\.212\.530 con el excedente autorizado/);
        expect(confirm().disabled).toBe(true);
        await ui.click(confirm());
        expect(fetchMock.remittancePost()).toBeUndefined();
      }
      await ui.setInput(ui.efectivoInput(), String(CHECK_CENTS / 100));
      expect(byTestId(ui.container, "rendicion-breakdown-total")!.className).toContain("text-green-400");
      expect(confirm().disabled).toBe(false);
      await ui.click(confirm());
      expect(fetchMock.remittancePost()!.body.paymentBreakdown).toEqual({ efectivo: CHECK_CENTS / 100 });
    } finally {
      await ui.unmount();
    }
  }, TEST_TIMEOUT_MS);

  test("redondeo negativo (−$0,79): sin completar no deja confirmar; con $0,79 en efectivo sí (igual que hoy)", async () => {
    const neg = cashItem(
      { splits: [{ method: "cheque", amountCents: CASH_CENTS - 79, notes: null }] },
      { receivedAmountCents: CASH_CENTS - 79, authorizedRoundingExcessCents: 0 },
    );
    const fetchMock = mockFetch([neg], [availableCheck(22, CASH_CENTS - 79)]);
    const ui = await renderModal();
    try {
      expect(selectableRow(ui.container, "QA Contado Redondeo")!.querySelector('[data-testid="cash-period-authorized-excess"]')).toBeNull();
      await ui.click(selectableRow(ui.container, "QA Contado Redondeo")!);
      await ui.click(buttonByText(ui.container, "Siguiente")!);
      await ui.click(byTestId(ui.container, "rendicion-cheque-22-check")!);
      expect((byTestId(ui.container, "rendicion-confirm") as HTMLButtonElement).disabled).toBe(true);
      await ui.setInput(ui.efectivoInput(), "0.79");
      expect((byTestId(ui.container, "rendicion-confirm") as HTMLButtonElement).disabled).toBe(false);
      await ui.click(byTestId(ui.container, "rendicion-confirm")!);
      expect(fetchMock.remittancePost()!.body.paymentBreakdown).toEqual({ efectivo: 0.79, cheque: (CASH_CENTS - 79) / 100 });
    } finally {
      await ui.unmount();
    }
  }, TEST_TIMEOUT_MS);
});

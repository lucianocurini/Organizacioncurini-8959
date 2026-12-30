// "Cobrar en lote" con titular SIN dinero nuevo: saldo a favor del titular
// (total) o saldo + deuda autorizada (parcial), con cuotas de otros
// asegurados. Muestra saldo anterior, crédito aplicado, dinero nuevo ($0),
// deuda y saldo restante; nunca descarta medios reales cargados por el
// operador; sin redondeo sin dinero. Mismo arnés que
// batch-payment-modal-titular-credit.test.tsx.
import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { JSDOM } from "jsdom";
import type { BatchCartItem } from "@/lib/payment-batch-form";

const HOLDER_ID = 4800;
const OTHER_A = 4801, OTHER_B = 4802;

const CART_ONE_OTHER: BatchCartItem[] = [{
  kind: "installment", installmentId: 1, policyId: 10, policyNumber: "POL-A",
  policyType: "automotor", parentPolicyId: null, parentPolicyNumber: null,
  insuredId: OTHER_A, insuredName: "QA Otro Asegurado", companyId: 200, companyName: "Compañía A",
  installmentNumber: 1, dueDate: "2026-10-01", amount: 100000, status: "pendiente",
}];
const CART_MULTI: BatchCartItem[] = [
  CART_ONE_OTHER[0]!,
  {
    kind: "installment", installmentId: 2, policyId: 11, policyNumber: "POL-B",
    policyType: "motovehiculo", parentPolicyId: null, parentPolicyNumber: null,
    insuredId: OTHER_B, insuredName: "QA Otro B", companyId: 201, companyName: "Rivadavia Seguros",
    installmentNumber: 3, dueDate: "2026-10-06", amount: 23744, status: "pendiente",
  },
  {
    kind: "installment", installmentId: 3, policyId: 12, policyNumber: "POL-T",
    policyType: "automotor", parentPolicyId: null, parentPolicyNumber: null,
    insuredId: HOLDER_ID, insuredName: "QA Titular", companyId: 200, companyName: "Compañía A",
    installmentNumber: 2, dueDate: "2026-10-08", amount: 10000, status: "pendiente",
  },
];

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
function mockFetch(balanceCents: number) {
  const posts: any[] = [];
  (globalThis as any).fetch = async (input: any, init?: any) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const json = (body: any, status = 200) => ({ ok: status < 400, status, json: async () => body }) as any;
    if (url.startsWith("/api/installments/pending-for-payment")) return json([{ installmentId: 1 }, { installmentId: 2 }, { installmentId: 3 }]);
    if (url.startsWith("/api/insureds?q=")) return json([{ id: HOLDER_ID, name: "QA Titular" }]);
    if (url.startsWith(`/api/insureds/${HOLDER_ID}/account-holder-balance`)) {
      return json({ insuredId: HOLDER_ID, balanceCents, availableCreditCents: Math.max(0, balanceCents) });
    }
    if (url === "/api/payment-batches" && method === "POST") { posts.push(JSON.parse(init.body)); return json({ id: 88 }, 201); }
    throw new Error(`Unmocked fetch in test: ${method} ${url}`);
  };
  return { posts };
}
async function flush(ticks = 6) { for (let i = 0; i < ticks; i++) await new Promise((r) => setTimeout(r, 0)); }

const MODULE_LOAD_TIMEOUT_MS = 120_000;
const TEST_TIMEOUT_MS = 30_000;

async function renderModal(cart: BatchCartItem[]) {
  const React = await import("react");
  const { act } = React;
  const { createRoot } = await import("react-dom/client");
  const { BatchPaymentModal } = await import("../PendingInstallmentsBatchTab");
  const container = dom.window.document.createElement("div");
  dom.window.document.body.appendChild(container);
  const root = createRoot(container as any);
  await act(async () => { root.render(React.createElement(BatchPaymentModal, { cart, onClose: () => {}, onCreated: () => {} })); await flush(); });
  const inputSetter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")!.set!;
  const areaSetter = Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, "value")!.set!;
  const setInput = async (el: HTMLInputElement | HTMLTextAreaElement, value: string) => {
    await act(async () => {
      (el.tagName === "TEXTAREA" ? areaSetter : inputSetter).call(el, value);
      el.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
      await flush();
    });
  };
  const click = async (el: HTMLElement) => { await act(async () => { el.click(); await flush(); }); };
  const button = (label: string) => Array.from(container.querySelectorAll("button")).find((b) => b.textContent?.trim() === label) as HTMLButtonElement;
  const splitInputs = () => Array.from(container.querySelectorAll("select.payment-method-select + input")) as HTMLInputElement[];
  const labeled = (text: string) => Array.from(container.querySelectorAll("label")).find((l) => l.textContent?.trim() === text)!.nextElementSibling as HTMLInputElement;
  const checkboxStarting = (text: string) => Array.from(container.querySelectorAll('input[type="checkbox"]')).find((c) => c.parentElement?.textContent?.trim().startsWith(text)) as HTMLInputElement | undefined;
  const byId = (id: string) => container.querySelector(`[data-testid="${id}"]`) as HTMLElement | null;
  const money = (id: string) => (byId(id)?.textContent ?? "").replace(/ /g, " ");
  async function selectHolder() {
    const search = container.querySelector('input[placeholder^="Buscar asegurado para usar como titular"]') as HTMLInputElement;
    await setInput(search, "QA");
    await click(button("QA Titular"));
  }
  return {
    container, setInput, click, button, splitInputs, labeled, checkboxStarting, byId, money, selectHolder,
    async unmount() { await act(async () => { root.unmount(); }); container.remove(); },
  };
}

describe("BatchPaymentModal — cobro con titular sin dinero nuevo", () => {
  beforeAll(async () => { installJsdomGlobals(); await import("react-dom/client"); await import("../PendingInstallmentsBatchTab"); }, MODULE_LOAD_TIMEOUT_MS);
  afterAll(() => { restoreGlobals(); });

  test("F1. una cuota de otro asegurado, 100% con saldo del titular: muestra saldo anterior, crédito, dinero nuevo $0 y saldo restante; envía splits: []", async () => {
    const m = mockFetch(15000000);
    const ui = await renderModal(CART_ONE_OTHER);
    try {
      await ui.selectHolder();
      await ui.setInput(ui.labeled("Crédito aplicado"), "100000");
      expect(ui.splitInputs().map((i) => i.value)).toEqual(["0.00"]);
      expect(ui.byId("titular-zero-money-notice")).not.toBeNull();
      expect(ui.money("titular-account-prior")).toMatch(/\$\s*150\.000/);
      expect(ui.money("titular-account-credit")).toMatch(/\$\s*100\.000/);
      expect(ui.money("titular-account-new-money")).toMatch(/\$\s*0/);
      expect(ui.money("titular-account-debt")).toMatch(/\$\s*0/);
      expect(ui.money("titular-account-remaining")).toMatch(/\$\s*50\.000/);
      await ui.click(ui.checkboxStarting("Confirmo el cobro")!);
      expect(ui.button("Confirmar cobro").disabled).toBe(false);
      await ui.click(ui.button("Confirmar cobro"));
      expect(m.posts.length).toBe(1);
      expect(m.posts[0]).toMatchObject({ accountHolderInsuredId: HOLDER_ID, splits: [], creditAppliedCents: 10000000, roundingCoverageCents: 0, debtAuthorized: false });
      expect(m.posts[0].items).toEqual([{ source: "installment", installmentId: 1 }]);
    } finally { await ui.unmount(); }
  }, TEST_TIMEOUT_MS);

  test("F2. saldo insuficiente sin dinero nuevo: sin autorizar deuda no deja confirmar; con deuda + motivo cierra exacto (0 + crédito + deuda = total)", async () => {
    const m = mockFetch(3500000);
    const ui = await renderModal(CART_ONE_OTHER);
    try {
      await ui.selectHolder();
      await ui.setInput(ui.labeled("Crédito aplicado"), "35000");
      await ui.setInput(ui.splitInputs()[0]!, "0");
      expect(ui.byId("titular-zero-money-notice")).not.toBeNull();
      expect(ui.button("Confirmar cobro").disabled).toBe(true);
      await ui.click(ui.button("Confirmar cobro"));
      expect(m.posts.length).toBe(0);
      await ui.click(ui.checkboxStarting("Autorizar deuda nueva")!);
      const reason = ui.container.querySelector('textarea[placeholder^="Motivo de la deuda"]') as HTMLTextAreaElement;
      await ui.setInput(reason, "El titular abona la diferencia el mes próximo");
      expect(ui.money("titular-account-new-money")).toMatch(/\$\s*0/);
      expect(ui.money("titular-account-debt")).toMatch(/\$\s*65\.000/);
      expect(ui.money("titular-account-remaining")).toMatch(/-\s*\$\s*65\.000|\$\s*-\s*65\.000|−/);
      await ui.click(ui.checkboxStarting("Confirmo el cobro")!);
      expect(ui.button("Confirmar cobro").disabled).toBe(false);
      await ui.click(ui.button("Confirmar cobro"));
      expect(m.posts.length).toBe(1);
      const body = m.posts[0];
      expect(body).toMatchObject({ splits: [], creditAppliedCents: 3500000, debtAuthorized: true, debtReason: "El titular abona la diferencia el mes próximo", roundingCoverageCents: 0 });
    } finally { await ui.unmount(); }
  }, TEST_TIMEOUT_MS);

  test("F3. medios reales cargados por el operador nunca se descartan: viajan en el payload y la deuda cubre solo el resto", async () => {
    const m = mockFetch(3500000);
    const ui = await renderModal(CART_ONE_OTHER);
    try {
      await ui.selectHolder();
      await ui.click(ui.checkboxStarting("Autorizar deuda nueva")!);
      await ui.setInput(ui.container.querySelector('textarea[placeholder^="Motivo de la deuda"]') as HTMLTextAreaElement, "Resto a cuenta");
      await ui.setInput(ui.labeled("Crédito aplicado"), "35000");
      await ui.setInput(ui.splitInputs()[0]!, "50000");
      expect(ui.byId("titular-zero-money-notice")).toBeNull();
      expect(ui.money("titular-account-new-money")).toMatch(/\$\s*50\.000/);
      expect(ui.money("titular-account-debt")).toMatch(/\$\s*15\.000/);
      await ui.click(ui.checkboxStarting("Confirmo el cobro")!);
      await ui.click(ui.button("Confirmar cobro"));
      expect(m.posts.length).toBe(1);
      expect(m.posts[0].splits).toEqual([{ method: "efectivo", amount: 50000 }]);
    } finally { await ui.unmount(); }
  }, TEST_TIMEOUT_MS);

  test("F4. sin dinero nuevo no se admite redondeo: aviso y confirmar deshabilitado", async () => {
    const m = mockFetch(9999000);
    const ui = await renderModal(CART_ONE_OTHER);
    try {
      await ui.selectHolder();
      await ui.setInput(ui.labeled("Crédito aplicado"), "99990");
      await ui.setInput(ui.splitInputs()[0]!, "0");
      await ui.setInput(ui.labeled("Redondeo cubierto por oficina"), "10");
      expect(ui.byId("titular-zero-money-rounding-error")).not.toBeNull();
      const confirm = ui.checkboxStarting("Confirmo el cobro");
      if (confirm) await ui.click(confirm);
      expect(ui.button("Confirmar cobro").disabled).toBe(true);
      await ui.click(ui.button("Confirmar cobro"));
      expect(m.posts.length).toBe(0);
    } finally { await ui.unmount(); }
  }, TEST_TIMEOUT_MS);

  test("F5. sin titular (modo legacy) un medio en $0 sigue siendo inválido y no se envía", async () => {
    const m = mockFetch(0);
    const ui = await renderModal(CART_ONE_OTHER);
    try {
      await ui.setInput(ui.splitInputs()[0]!, "0");
      expect(ui.byId("titular-zero-money-notice")).toBeNull();
      expect(ui.button("Confirmar cobro").disabled).toBe(true);
      await ui.click(ui.button("Confirmar cobro"));
      expect(m.posts.length).toBe(0);
    } finally { await ui.unmount(); }
  }, TEST_TIMEOUT_MS);

  test("F6. lote con varias pólizas y asegurados (incluye recargo Rivadavia): 100% con saldo, splits: [] y crédito = total con recargo", async () => {
    const totalCents = 13374400 + 90000;
    const m = mockFetch(totalCents + 500);
    const ui = await renderModal(CART_MULTI);
    try {
      await ui.selectHolder();
      await ui.setInput(ui.labeled("Crédito aplicado"), String(totalCents / 100));
      expect(ui.splitInputs().map((i) => i.value)).toEqual(["0.00"]);
      expect(ui.money("titular-account-remaining")).toMatch(/\$\s*5(,00)?$/);
      await ui.click(ui.checkboxStarting("Confirmo el cobro")!);
      await ui.click(ui.button("Confirmar cobro"));
      expect(m.posts.length).toBe(1);
      expect(m.posts[0].splits).toEqual([]);
      expect(m.posts[0].creditAppliedCents).toBe(totalCents);
      expect(m.posts[0].items.length).toBe(3);
    } finally { await ui.unmount(); }
  }, TEST_TIMEOUT_MS);
});

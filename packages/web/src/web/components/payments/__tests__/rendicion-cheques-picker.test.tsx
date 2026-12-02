// Nueva rendición → medio Cheque: <RendicionChequesPicker> real sobre jsdom +
// helpers de rendicion-checks.ts. Datos sintéticos, sin red ni base.
import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { JSDOM } from "jsdom";
import {
  chequeSelectionError, defaultDeliveryCompanyId, destinationAmountCents, sumCheckCents,
} from "../../../lib/rendicion-checks";

const COMPANIES = [{ id: 1, name: "QA Seguros" }, { id: 2, name: "Rivadavia QA" }];
const check = (id: number, amountCents: number, origin: "batch" | "payment" = "batch") => ({
  id, checkNumber: `N${id}`, bankName: "QA Banco", drawerName: "QA Librador", dueDate: "2028-06-15", amountCents,
  origin: { type: origin, id: 50 + id, status: "confirmado", date: "2028-05-01" }, insuredDisplay: `QA Asegurado ${id}`,
});

describe("helpers de rendicion-checks", () => {
  const items = [
    { amount: 100, companyName: "QA Seguros" },
    { amount: 50.5, companyName: " qa  seguros " },
    { amount: 200, companyName: "Rivadavia QA" },
  ];
  test("destino: suma solo las partidas de esa compañía (y el recargo si es Rivadavia)", () => {
    expect(destinationAmountCents(items, "QA Seguros", 900)).toBe(15050);
    expect(destinationAmountCents(items, "Rivadavia QA", 900)).toBe(110000);
    expect(destinationAmountCents(items, null)).toBe(0);
  });
  test("compañía propuesta solo si todas las partidas son de la misma", () => {
    expect(defaultDeliveryCompanyId(items.slice(0, 2), COMPANIES)).toBe(1);
    expect(defaultDeliveryCompanyId(items, COMPANIES)).toBeNull();
    expect(defaultDeliveryCompanyId([{ companyName: "Otra" }], COMPANIES)).toBeNull();
  });
  test("errores: falta compañía o el cheque supera lo del destino", () => {
    expect(chequeSelectionError({ selectedTotalCents: 0, companyId: null, companyName: null, destinationCents: 0 })).toBeNull();
    expect(chequeSelectionError({ selectedTotalCents: 100, companyId: null, companyName: null, destinationCents: 500 })).toContain("Elegí la compañía");
    expect(chequeSelectionError({ selectedTotalCents: 600, companyId: 1, companyName: "QA Seguros", destinationCents: 500 })).toContain("superan lo que se rinde a QA Seguros");
    expect(chequeSelectionError({ selectedTotalCents: 500, companyId: 1, companyName: "QA Seguros", destinationCents: 500 })).toBeNull();
    expect(sumCheckCents([check(1, 100), check(2, 250)])).toBe(350);
  });
});

let dom: JSDOM;
const originalGlobals: Record<string, any> = {};
beforeAll(() => {
  dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost/" });
  for (const key of ["window", "document", "navigator", "HTMLElement", "HTMLInputElement", "HTMLSelectElement", "Event", "MouseEvent", "Node"] as const) {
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

async function mount(initial: { available: any[] | null; companyId: number | null; destinationCents: number; loadError?: boolean }) {
  const React = await import("react");
  const { act } = React;
  const { createRoot } = await import("react-dom/client");
  const { RendicionChequesPicker } = await import("../RendicionChequesPicker");
  const container = dom.window.document.createElement("div");
  dom.window.document.body.appendChild(container);
  const root = createRoot(container as any);
  const state = { selectedIds: [] as number[], companyId: initial.companyId };
  const render = async () => {
    await act(async () => {
      root.render(React.createElement(RendicionChequesPicker, {
        available: initial.available, loadError: initial.loadError, selectedIds: state.selectedIds,
        onChangeSelected: (ids: number[]) => { state.selectedIds = ids; render(); },
        companies: COMPANIES, companyId: state.companyId,
        onChangeCompany: (id: number | null) => { state.companyId = id; render(); },
        destinationCents: initial.destinationCents,
      }));
    });
  };
  await render();
  const q = (sel: string) => container.querySelector(sel) as HTMLElement | null;
  const click = async (sel: string) => { await act(async () => { q(sel)!.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); }); await render(); };
  return { q, click, state, unmount: () => act(async () => root.unmount()) };
}

describe("RendicionChequesPicker", () => {
  test("lista cheques de lotes y de pagos individuales; elegir suma el importe completo y pide compañía", async () => {
    const ui = await mount({ available: [check(1, 3000000, "batch"), check(2, 1500000, "payment")], companyId: null, destinationCents: 5000000 });
    expect(ui.q("[data-testid=rendicion-cheque-1]")).not.toBeNull();
    expect(ui.q("[data-testid=rendicion-cheque-2]")).not.toBeNull();
    expect(ui.q("[data-testid=rendicion-cheques-company]")).toBeNull(); // sin cheques elegidos, no pide compañía
    await ui.click("[data-testid=rendicion-cheque-1-check]");
    expect(ui.state.selectedIds).toEqual([1]);
    expect(ui.q("[data-testid=rendicion-cheques-total]")!.textContent).toContain("30.000,00");
    expect(ui.q("[data-testid=rendicion-cheques-error]")!.textContent).toContain("Elegí la compañía");
    await ui.click("[data-testid=rendicion-cheque-1-check]");
    expect(ui.state.selectedIds).toEqual([]);
    await ui.unmount();
  });

  test("si los cheques superan lo que se rinde a la compañía elegida, muestra el error", async () => {
    const ui = await mount({ available: [check(1, 3000000)], companyId: 1, destinationCents: 2000000 });
    await ui.click("[data-testid=rendicion-cheque-1-check]");
    expect(ui.q("[data-testid=rendicion-cheques-destination]")!.textContent).toContain("QA Seguros");
    expect(ui.q("[data-testid=rendicion-cheques-error]")!.textContent).toContain("superan lo que se rinde a QA Seguros");
    await ui.unmount();
  });

  test("sin cheques disponibles o con error de carga, lo dice", async () => {
    const empty = await mount({ available: [], companyId: null, destinationCents: 0 });
    expect(empty.q("[data-testid=rendicion-cheques-empty]")).not.toBeNull();
    await empty.unmount();
    const failed = await mount({ available: [], companyId: null, destinationCents: 0, loadError: true });
    expect(failed.q("[data-testid=rendicion-cheques-load-error]")).not.toBeNull();
    await failed.unmount();
  });
});

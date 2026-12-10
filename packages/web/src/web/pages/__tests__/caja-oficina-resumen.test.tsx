// Caja → "Resumen — Caja de oficina": solo indicadores de cobranzas y
// rendiciones. <CajaOficinaSummaryCards> y <CajaOficinaPeriodCards> reales,
// montados con react-dom/client sobre jsdom, con un resumen FICTICIO (los
// importes de diciembre del caso real). Las tarjetas de gastos, ganancia y
// flujo neto ya no se muestran acá; el resumen recibido sigue teniendo esos
// campos (solo cambia la presentación).
import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { JSDOM } from "jsdom";

const SUMMARY: any = {
  diferencia: 123456.78,
  totalCobrado: 9876543.21,
  totalRendido: 9000000,
  cajaNeta: { total: 345678.9 },
  totalAdeudado: 222222.22,
  // Campos que siguen viniendo de la API pero ya no se muestran en Caja de oficina:
  totalGastos: 987654,
  gananciaNeta: -55555.55,
  periodo: {
    from: "2026-12-01", to: "2026-12-31",
    cobrado: 4938727.71, rendido: 4781204.93, gastos: 187106, adelantosAdeudados: 159460, flujoNeto: -189043.22,
  },
};

let dom: JSDOM;
const originalGlobals: Record<string, any> = {};
beforeAll(async () => {
  dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost/" });
  for (const key of ["window", "document", "navigator", "localStorage", "HTMLInputElement", "HTMLElement", "Event", "MouseEvent", "Node", "customElements"] as const) {
    originalGlobals[key] = (globalThis as any)[key];
    (globalThis as any)[key] = (dom.window as any)[key];
  }
  originalGlobals.IS_REACT_ACT_ENVIRONMENT = (globalThis as any).IS_REACT_ACT_ENVIRONMENT;
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  await import("react-dom/client");
  await import("../caja");
}, 120_000);
afterAll(() => {
  for (const key of Object.keys(originalGlobals)) {
    if (originalGlobals[key] === undefined) delete (globalThis as any)[key];
    else (globalThis as any)[key] = originalGlobals[key];
  }
  dom.window.close();
});

async function mount() {
  const React = await import("react");
  const { act } = React;
  const { createRoot } = await import("react-dom/client");
  const { CajaOficinaSummaryCards, CajaOficinaPeriodCards } = await import("../caja");
  const container = dom.window.document.createElement("div");
  dom.window.document.body.appendChild(container);
  const root = createRoot(container as any);
  await act(async () => {
    root.render(React.createElement("div", null,
      React.createElement(CajaOficinaSummaryCards, { summary: SUMMARY }),
      React.createElement(CajaOficinaPeriodCards, { periodo: SUMMARY.periodo })));
  });
  const norm = (s: string | null | undefined) => (s ?? "").replace(/\s+/g, " ");
  const q = (id: string) => container.querySelector(`[data-testid="${id}"]`) as HTMLElement | null;
  return { container, q, text: () => norm(container.textContent), norm, unmount: () => act(async () => root.unmount()) };
}

describe("Resumen — Caja de oficina", () => {
  test("muestra solo indicadores de cobranzas y rendiciones", async () => {
    const ui = await mount();
    try {
      const cards = ui.norm(ui.q("caja-oficina-cards")!.textContent);
      for (const label of ["Diferencia de caja", "Total cobrado", "Rendido", "Pendiente total de rendir", "Adeudados"]) {
        expect(cards).toContain(label);
      }
      expect(cards).toContain("9.876.543,21");
      expect(cards).toContain("9.000.000,00");
    } finally { await ui.unmount(); }
  });

  test("período: Cobrado y Rendido de diciembre visibles", async () => {
    const ui = await mount();
    try {
      const periodo = ui.norm(ui.q("caja-oficina-periodo")!.textContent);
      expect(periodo).toContain("Período: 2026-12-01 → 2026-12-31");
      expect(periodo).toContain("Cobrado en el período");
      expect(periodo).toContain("4.938.727,71");
      expect(periodo).toContain("Rendido en el período");
      expect(periodo).toContain("4.781.204,93");
    } finally { await ui.unmount(); }
  });

  test("no muestra ganancia, gastos ni flujo neto (ni sus importes)", async () => {
    const ui = await mount();
    try {
      const t = ui.text();
      for (const label of ["Gastos registrados", "Ganancia neta", "Gastos en el período", "Flujo neto"]) expect(t).not.toContain(label);
      for (const amount of ["987.654,00", "55.555,55", "187.106,00", "189.043,22", "159.460,00"]) expect(t).not.toContain(amount);
    } finally { await ui.unmount(); }
  });

  test("'Pendiente total de rendir' sigue siendo acumulado: va en las tarjetas generales, no en el período", async () => {
    const ui = await mount();
    try {
      const pend = ui.norm(ui.q("caja-oficina-pendiente-total")!.textContent);
      expect(pend).toContain("345.678,90");
      expect(pend).toContain("Saldo acumulado de cuentas propias aún no rendido");
      expect(ui.q("caja-oficina-periodo")!.textContent).not.toContain("Pendiente total de rendir");
    } finally { await ui.unmount(); }
  });
});

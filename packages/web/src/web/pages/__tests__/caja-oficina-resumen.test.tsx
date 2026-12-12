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
  // Escenario de la última consulta real: todo el adeudado viene de
  // Rendiciones y el módulo anterior da cero.
  totalAdeudado: 222222.22,
  totalAdeudadoRendiciones: 222222.22,
  totalAdeudadoLegacy: 0,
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

async function mount(summary: any = SUMMARY) {
  const React = await import("react");
  const { act } = React;
  const { createRoot } = await import("react-dom/client");
  const { CajaOficinaSummaryCards, CajaOficinaPeriodCards } = await import("../caja");
  const container = dom.window.document.createElement("div");
  dom.window.document.body.appendChild(container);
  const root = createRoot(container as any);
  await act(async () => {
    root.render(React.createElement("div", null,
      React.createElement(CajaOficinaSummaryCards, { summary }),
      React.createElement(CajaOficinaPeriodCards, { periodo: summary.periodo })));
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
      for (const label of ["Fondos esperados en oficina", "Total cobrado", "Rendido", "Pendiente total de rendir", "Adelantos por recuperar"]) {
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

  test("'Fondos esperados en oficina' conserva el importe de `diferencia` y aclara que no es un arqueo", async () => {
    const ui = await mount();
    try {
      const fondos = ui.norm(ui.q("caja-oficina-fondos-esperados")!.textContent);
      expect(fondos).toContain("Fondos esperados en oficina");
      expect(fondos).toContain("123.456,78");
      expect(fondos).toContain("Fondos de cobranzas registrados menos adelantos pendientes de recuperar. No es un arqueo.");
      const t = ui.text();
      expect(t).not.toContain("Diferencia de caja");
      expect(t).not.toContain("Diferencia de arqueo");
      expect(t).not.toContain("En cartera − Adeudados");
    } finally { await ui.unmount(); }
  });

  test("'Adelantos por recuperar' muestra solo lo pendiente de Rendiciones; sin módulo anterior no hay nada a revisar", async () => {
    const ui = await mount();
    try {
      const adel = ui.norm(ui.q("caja-oficina-adelantos")!.textContent);
      expect(adel).toContain("Adelantos por recuperar");
      expect(adel).toContain("222.222,22");
      expect(adel).toContain("Solo lo que sigue pendiente de recuperar; no incluye lo ya cobrado.");
      expect(ui.norm(ui.q("caja-oficina-cards")!.textContent)).not.toMatch(/\bAdeudados\b/);
      expect(ui.q("caja-oficina-legacy-revisar")).toBeNull();
      expect(ui.q("caja-oficina-fondos-legacy-note")).toBeNull();
    } finally { await ui.unmount(); }
  });

  test("con saldo en el módulo anterior: va aparte como importe a revisar, no como adelanto, y el cálculo no cambia", async () => {
    const conLegacy = { ...SUMMARY, totalAdeudado: 250000, totalAdeudadoRendiciones: 200000, totalAdeudadoLegacy: 50000 };
    const ui = await mount(conLegacy);
    try {
      // Adelantos: solo Rendiciones, nunca el total con el módulo anterior.
      const adel = ui.norm(ui.q("caja-oficina-adelantos")!.textContent);
      expect(adel).toContain("200.000,00");
      expect(adel).not.toContain("250.000,00");
      // Módulo anterior: tarjeta propia, marcada como a revisar.
      const legacy = ui.norm(ui.q("caja-oficina-legacy-revisar")!.textContent);
      expect(legacy).toContain("Módulo anterior — a revisar");
      expect(legacy).toContain("50.000,00");
      expect(legacy).toContain("no confirmados como adelanto");
      // Fondos esperados: mismo importe del backend, y avisa que esa resta sigue incluida.
      const fondos = ui.norm(ui.q("caja-oficina-fondos-esperados")!.textContent);
      expect(fondos).toContain("123.456,78");
      expect(ui.norm(ui.q("caja-oficina-fondos-legacy-note")!.textContent)).toContain("50.000,00 del módulo anterior, a revisar");
    } finally { await ui.unmount(); }
  });
});

// Caja → "Gastos y Sueldos": encabezado con filtro por mes y año
// (<CajaGastosMonthHeader> real montado con react-dom/client sobre jsdom).
// Un envoltorio de prueba guarda el mes elegido y filtra un historial
// FICTICIO con los mismos helpers que usa la página, para probar el cambio de
// diciembre a enero: contadores e importes acompañan el mes; el historial no
// se pierde ("Todos los meses").
import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { JSDOM } from "jsdom";

const ROWS = [
  { id: 1, type: "gasto_operativo", date: "2026-12-01", amount: 1000, status: "registrado" },
  { id: 2, type: "sueldo", date: "2026-12-31", amount: 50000, status: "conciliado" },
  { id: 3, type: "gasto_operativo", date: "2026-12-31", amount: 250.5, status: "anulado" },
  { id: 4, type: "gasto_operativo", date: "2027-01-01", amount: 700, status: "registrado" },
  { id: 5, type: "sueldo", date: "2027-01-05", amount: 52000, status: "registrado" },
];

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

async function mount(currentMonth: string) {
  const React = await import("react");
  const { act } = React;
  const { createRoot } = await import("react-dom/client");
  const { CajaGastosMonthHeader } = await import("../caja");
  const { filterCajaExpensesByMonth, summarizeCajaExpenses } = await import("@/lib/caja-gastos-month");
  function Harness() {
    const [selection, setSelection] = React.useState<string>(currentMonth);
    const visible = filterCajaExpensesByMonth(ROWS, selection);
    return React.createElement("div", null,
      React.createElement(CajaGastosMonthHeader, { selection, onChange: setSelection, summary: summarizeCajaExpenses(visible), currentMonth }),
      React.createElement("ul", { "data-testid": "rows" }, visible.map((r) => React.createElement("li", { key: r.id }, String(r.id)))));
  }
  const container = dom.window.document.createElement("div");
  dom.window.document.body.appendChild(container);
  const root = createRoot(container as any);
  await act(async () => { root.render(React.createElement(Harness)); });
  const q = (id: string) => container.querySelector(`[data-testid="${id}"]`) as HTMLElement | null;
  const text = (id: string) => (q(id)?.textContent ?? "").replace(/\s+/g, " ");
  const click = async (id: string) => { await act(async () => { q(id)!.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); }); };
  const rows = () => Array.from(container.querySelectorAll('[data-testid="rows"] li')).map((li) => Number(li.textContent));
  return { q, text, click, rows, unmount: () => act(async () => root.unmount()) };
}

describe("CajaGastosMonthHeader — filtro por mes y año", () => {
  test("arranca en el mes actual (diciembre): listado, contadores e importes de diciembre", async () => {
    const ui = await mount("2026-12");
    try {
      expect(ui.text("caja-gastos-month-label")).toBe("Diciembre 2026");
      expect((ui.q("caja-gastos-month-input") as HTMLInputElement).value).toBe("2026-12");
      expect(ui.rows()).toEqual([1, 2, 3]);
      expect(ui.text("caja-gastos-chip-gastos")).toContain("Gastos: 1");
      expect(ui.text("caja-gastos-chip-gastos")).toContain("1.000,00");
      expect(ui.text("caja-gastos-chip-sueldos")).toContain("Sueldos: 1");
      expect(ui.text("caja-gastos-chip-sueldos")).toContain("50.000,00");
      expect(ui.text("caja-gastos-chip-conciliados")).toBe("Conciliados: 1");
      expect(ui.text("caja-gastos-chip-anulados")).toBe("Anulados: 1");
    } finally { await ui.unmount(); }
  });

  test("de diciembre a enero con 'Mes siguiente': cambia de año y los números acompañan", async () => {
    const ui = await mount("2026-12");
    try {
      await ui.click("caja-gastos-next");
      expect(ui.text("caja-gastos-month-label")).toBe("Enero 2027");
      expect((ui.q("caja-gastos-month-input") as HTMLInputElement).value).toBe("2027-01");
      expect(ui.rows()).toEqual([4, 5]);
      expect(ui.text("caja-gastos-chip-gastos")).toContain("Gastos: 1");
      expect(ui.text("caja-gastos-chip-gastos")).toContain("700,00");
      expect(ui.text("caja-gastos-chip-sueldos")).toContain("52.000,00");
      expect(ui.q("caja-gastos-chip-conciliados")).toBeNull();
      expect(ui.q("caja-gastos-chip-anulados")).toBeNull();
      // Y de vuelta a diciembre con 'Mes anterior'.
      await ui.click("caja-gastos-prev");
      expect(ui.text("caja-gastos-month-label")).toBe("Diciembre 2026");
      expect(ui.rows()).toEqual([1, 2, 3]);
    } finally { await ui.unmount(); }
  });

  test("con el mes actual en enero (1/1), diciembre sigue disponible con 'Mes anterior'", async () => {
    const ui = await mount("2027-01");
    try {
      expect(ui.rows()).toEqual([4, 5]);
      await ui.click("caja-gastos-prev");
      expect(ui.text("caja-gastos-month-label")).toBe("Diciembre 2026");
      expect(ui.rows()).toEqual([1, 2, 3]);
    } finally { await ui.unmount(); }
  });

  test("'Todos los meses' muestra el historial completo y 'Volver al mes actual' lo restablece", async () => {
    const ui = await mount("2026-12");
    try {
      await ui.click("caja-gastos-all");
      expect(ui.text("caja-gastos-month-label")).toBe("Todos los meses");
      expect(ui.rows()).toEqual([1, 2, 3, 4, 5]);
      expect(ui.text("caja-gastos-chip-gastos")).toContain("Gastos: 2");
      expect(ui.text("caja-gastos-chip-sueldos")).toContain("Sueldos: 2");
      expect((ui.q("caja-gastos-prev") as HTMLButtonElement).disabled).toBe(true);
      await ui.click("caja-gastos-all");
      expect(ui.text("caja-gastos-month-label")).toBe("Diciembre 2026");
      expect(ui.rows()).toEqual([1, 2, 3]);
    } finally { await ui.unmount(); }
  });
});

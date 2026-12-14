// Caja → "Arqueo de Caja de oficina" (simulador). <CajaArqueoSimulator> real,
// montado con react-dom/client sobre jsdom, con un resumen FICTICIO. Comprueba
// que usa "Fondos esperados en oficina" tal cual (summary.diferencia), que no
// precarga nada desde el desglose por medio, que vacío no es $0 y que el
// resultado es Faltante / Sobrante / Cuadra según esperados − reales.
import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { JSDOM } from "jsdom";

const SUMMARY: any = {
  // Fondos esperados en oficina (ya es pendiente total − adelantos por recuperar).
  diferencia: 1840915.36,
  cajaNeta: { total: 1962132.52 },
  totalAdeudado: 121217.16,
  totalAdeudadoRendiciones: 121217.16,
  totalAdeudadoLegacy: 0,
  // Desglose por medio: NO debe precargar ningún campo del arqueo.
  cartera: { efectivo: 900000, transferencia: 0, cheque: 743252.85, recargosProntoPago: 0, total: 1643252.85 },
};
const CORTE = new Date("2026-12-13T18:05:09Z");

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

async function mount(summary: any = SUMMARY, fetchedAt: Date | null = CORTE) {
  const React = await import("react");
  const { act } = React;
  const { createRoot } = await import("react-dom/client");
  const { CajaArqueoSimulator } = await import("../caja");
  const container = dom.window.document.createElement("div");
  dom.window.document.body.appendChild(container);
  const root = createRoot(container as any);
  await act(async () => { root.render(React.createElement(CajaArqueoSimulator, { summary, fetchedAt })); });
  const q = (id: string) => container.querySelector(`[data-testid="${id}"]`) as HTMLElement | null;
  const text = (id: string) => (q(id)?.textContent ?? "").replace(/\s+/g, " ");
  const input = (key: string) => q(`caja-arqueo-input-${key}`) as HTMLInputElement;
  const type = async (key: string, value: string) => {
    await act(async () => {
      const el = input(key);
      const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")!.set!;
      setter.call(el, value);
      el.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    });
  };
  const status = () => q("caja-arqueo-resultado")!.getAttribute("data-status");
  return { q, text, input, type, status, unmount: () => act(async () => root.unmount()) };
}

describe("Arqueo de Caja de oficina (simulador)", () => {
  test("muestra los fondos esperados tal cual, el corte de la consulta y campos vacíos (sin precarga)", async () => {
    const ui = await mount();
    try {
      const esperado = ui.text("caja-arqueo-esperado");
      expect(esperado).toContain("Fondos esperados en oficina");
      expect(esperado).toContain("1.840.915,36");
      expect(ui.text("caja-arqueo-corte")).toBe("Resumen consultado a las 15:05:09 del 13/12/2026 (hora de Argentina).");
      expect(esperado).toContain("El efectivo, los cheques y el saldo de Mercado Pago tienen que corresponder a ese mismo momento.");
      // No se recalcula: no aparece el pendiente total ni una nueva resta de adelantos.
      expect(esperado).not.toContain("1.962.132,52");
      expect(esperado).not.toContain("121.217,16");
      // Ningún campo precargado (ni con "Transferencias" ni con "Cobrado con cheque, sin rendir").
      for (const key of ["efectivo", "cheques", "mercadoPago"]) expect(ui.input(key).value).toBe("");
      expect(ui.status()).toBe("incompleto");
      expect(ui.q("caja-arqueo-legacy-warning")).toBeNull();
    } finally { await ui.unmount(); }
  });

  test("faltante: esperados − reales > 0", async () => {
    const ui = await mount();
    try {
      await ui.type("efectivo", "1.000.000");
      await ui.type("cheques", "500.000");
      await ui.type("mercadoPago", "300.000");
      expect(ui.status()).toBe("faltante");
      expect(ui.text("caja-arqueo-veredicto")).toBe("Faltante: $ 40.915,36");
      expect(ui.text("caja-arqueo-resultado")).toContain("Fondos reales: $ 1.800.000,00");
    } finally { await ui.unmount(); }
  });

  test("sobrante: esperados − reales < 0", async () => {
    const ui = await mount();
    try {
      await ui.type("efectivo", "1.000.000");
      await ui.type("cheques", "600.000");
      await ui.type("mercadoPago", "300.000");
      expect(ui.status()).toBe("sobrante");
      expect(ui.text("caja-arqueo-veredicto")).toBe("Sobrante: $ 59.084,64");
    } finally { await ui.unmount(); }
  });

  test("cuadra: diferencia exacta de cero en centavos", async () => {
    const ui = await mount();
    try {
      await ui.type("efectivo", "1.000.000,10");
      await ui.type("cheques", "500.000,20");
      await ui.type("mercadoPago", "340.915,06");
      expect(ui.status()).toBe("cuadra");
      expect(ui.text("caja-arqueo-veredicto")).toBe("Cuadra");
    } finally { await ui.unmount(); }
  });

  test("incompleto: un campo vacío no cuenta como $0; con $0 explícito sí hay resultado", async () => {
    const ui = await mount();
    try {
      await ui.type("efectivo", "1.840.915,36");
      await ui.type("cheques", "0");
      expect(ui.status()).toBe("incompleto");
      expect(ui.text("caja-arqueo-resultado")).toContain("Un campo vacío no cuenta como $0");
      expect(ui.text("caja-arqueo-resultado")).toContain("Saldo de Mercado Pago que corresponde a cobranzas");
      expect(ui.q("caja-arqueo-veredicto")).toBeNull();
      await ui.type("mercadoPago", "0");
      expect(ui.status()).toBe("cuadra");
      // Volver a vaciar un campo quita el resultado.
      await ui.type("cheques", "");
      expect(ui.status()).toBe("incompleto");
    } finally { await ui.unmount(); }
  });

  test("importe inválido: avisa en el campo y no calcula", async () => {
    const ui = await mount();
    try {
      await ui.type("efectivo", "1234.56");
      await ui.type("cheques", "0");
      await ui.type("mercadoPago", "0");
      expect(ui.status()).toBe("incompleto");
      expect(ui.text("caja-arqueo-error-efectivo")).toContain("1.234,56");
      expect(ui.q("caja-arqueo-veredicto")).toBeNull();
    } finally { await ui.unmount(); }
  });

  test("con saldo del módulo anterior: advierte que el esperado incluye esa resta, sin cambiar el importe", async () => {
    const ui = await mount({ ...SUMMARY, totalAdeudado: 171217.16, totalAdeudadoLegacy: 50000 });
    try {
      expect(ui.text("caja-arqueo-esperado")).toContain("1.840.915,36");
      expect(ui.text("caja-arqueo-legacy-warning")).toContain("50.000,00 del módulo anterior, pendiente de revisión");
    } finally { await ui.unmount(); }
  });
});

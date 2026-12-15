// Ficha de póliza → Cuotas: "Pagadas (histórico)" (Migración 0040).
// Monta el componente REAL (react-dom/client sobre jsdom, mismo patrón que
// poliza-detail-effective-status.test.tsx), fetch mockeado. Datos sintéticos.
// Verifica: solo un administrador ve la selección; la cuota marcada se ve
// distinta de una pagada en la oficina; el lápiz no permite cambiar su estado.
import { describe, test, expect, beforeAll, afterAll, mock } from "bun:test";
import { JSDOM } from "jsdom";

const POLICY_ID = 91;
const TEST_TIMEOUT_MS = 120_000;

const basePolicy = {
  id: POLICY_ID, policyNumber: "SINT-HIST", type: "automotor", status: "activa", companyId: 1, insuredId: 1, premium: 30000,
  sumInsured: null, coverageType: null, monthlyFee: 1000, deductible: null, billingCycle: null, installments: 4,
  vigencyPeriod: null, paymentMethod: "manual", startDate: "2026-07-01", endDate: "2027-06-30", nextRebillingDate: null,
  notes: null, vehicleBrand: null, vehicleModel: null, vehicleYear: null, vehiclePlate: null, isFleet: 0, propertyAddress: null,
  motoBrand: null, motoModel: null, motoYear: null, motoPlate: null, motoEngine: null, businessName: null, businessActivity: null,
  isRebilling: 0, renewedFromId: null, parentPolicyId: null, createdBy: 1, createdAt: "2026-07-01T12:00:00.000Z", updatedAt: null,
  cancelledAt: null, cancellationEffectiveDate: null, cancellationReason: null, cancellationNotes: null, cancelledBy: null,
  cancellationSource: null, cashPaymentAmountCents: null,
};
const instRow = (id: number, number: number, status: string, over: Record<string, any> = {}) => ({
  id, policyId: POLICY_ID, number, dueDate: `2026-0${6 + number}-10`, amount: 1000, status, notes: null, rendered: 0,
  rebillingId: null, createdAt: null, duplicateOfInstallmentId: null, invalidatedAt: null, invalidatedBy: null, invalidationReason: null,
  historicalPaidEventId: null, ...over,
});
const detail = {
  policy: basePolicy,
  company: { id: 1, name: "Compañía QA", cuit: null, phone: null, email: null, createdAt: "2026-01-01T12:00:00.000Z" },
  insured: { id: 1, name: "Asegurado Sintético", dni: null, phone: null, email: null, address: null, createdBy: 1, createdAt: "2026-01-01T12:00:00.000Z" },
  rebillings: [], subPolicies: [], cancelledByName: null, invalidatedByNames: {}, effectiveStatus: "activa", parentPolicy: null, accessoryLink: null,
  installments: [
    instRow(201, 1, "pagada"),                                  // cobrada en la oficina (sin marca)
    instRow(202, 2, "pagada", { historicalPaidEventId: 31 }),   // pagada (histórico)
    instRow(203, 3, "vencida"),
    instRow(204, 4, "pendiente"),
  ],
};
const events = [{ id: 31, operationId: "op-31", installmentId: 202, installmentNumber: 2, installmentDueDate: "2026-08-10", action: "marcar", previousStatus: "vencida", newStatus: "pagada", reason: "Pagó en la compañía", revertsEventId: null, createdAt: "2026-12-13T15:00:00.000Z", createdByName: "QA Admin" }];

let dom: JSDOM;
const originalGlobals: Record<string, any> = {};
let routes: Record<string, any> = {};

function installFetch() {
  (globalThis as any).fetch = async (input: any, init?: any) => {
    const key = `${init?.method ?? "GET"} ${String(input)}`;
    if (!(key in routes)) throw new Error(`Unmocked fetch in test: ${key}`);
    return { ok: true, status: 200, json: async () => routes[key] } as any;
  };
}
async function flush(ticks = 15) {
  for (let i = 0; i < ticks; i++) await new Promise((resolve) => setTimeout(resolve, 0));
}

const actualWouter = await import("wouter");
mock.module("wouter", () => ({ ...actualWouter, useParams: () => ({ id: String(POLICY_ID) }) }));

async function render(role: "admin" | "user") {
  dom.window.localStorage.setItem("session_id", "sesion-sintetica");
  routes = {
    [`GET /api/policies/${POLICY_ID}`]: detail,
    [`GET /api/policies/${POLICY_ID}/installments/historical-paid/events`]: events,
    ["GET /api/auth/me"]: { user: { id: 1, name: "QA", email: "qa@test.local", role } },
  };
  installFetch();
  const React = await import("react");
  const { act } = React;
  const { createRoot } = await import("react-dom/client");
  const { default: PolizaDetail } = await import("../poliza-detail");
  const { AuthProvider } = await import("../../lib/auth");
  const container = dom.window.document.getElementById("root")!;
  const root = createRoot(container as any);
  await act(async () => { root.render(React.createElement(AuthProvider, null, React.createElement(PolizaDetail))); await flush(); });
  const q = (id: string) => container.querySelector(`[data-testid="${id}"]`) as HTMLElement | null;
  const click = async (el: Element) => { await act(async () => { el.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); await flush(3); }); };
  return { container, q, click, unmount: async () => { await act(async () => root.unmount()); } };
}

describe("Ficha — Cuotas «Pagadas (histórico)»", () => {
  beforeAll(() => {
    dom = new JSDOM("<!doctype html><html><body><div id=\"root\"></div></body></html>", { url: `http://localhost/polizas/${POLICY_ID}` });
    const keys = ["window", "document", "navigator", "localStorage", "HTMLInputElement", "HTMLElement", "HTMLSelectElement", "HTMLFormElement", "HTMLTextAreaElement", "Event", "MouseEvent", "Node", "customElements", "location", "history"] as const;
    for (const key of keys) {
      originalGlobals[key] = (globalThis as any)[key];
      (globalThis as any)[key] = (dom.window as any)[key];
    }
    originalGlobals.fetch = (globalThis as any).fetch;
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

  test("administrador: casillas solo en cuotas marcables o con marca; la histórica se distingue de la cobrada; auditoría visible", async () => {
    const ui = await render("admin");
    try {
      expect(ui.q("hist-paid-select-201")).toBeNull();          // cobrada en la oficina: no se marca ni se revierte
      expect(ui.q("hist-paid-select-202")).not.toBeNull();      // histórica: se puede revertir
      expect(ui.q("hist-paid-select-203")).not.toBeNull();
      expect(ui.q("hist-paid-select-204")).not.toBeNull();
      expect(ui.q("hist-paid-badge-202")!.textContent).toContain("Pagada · histórico");
      expect(ui.q("hist-paid-badge-201")).toBeNull();
      expect(ui.container.textContent).toContain("2 pagadas (1 histórico)");
      expect(ui.q("hist-paid-audit")!.textContent).toContain("Pagó en la compañía");
      expect(ui.q("hist-paid-hint")).not.toBeNull();
      await ui.click(ui.q("hist-paid-select-203")!);
      await ui.click(ui.q("hist-paid-select-204")!);
      expect(ui.q("hist-paid-open-mark")).not.toBeNull();
      await ui.click(ui.q("hist-paid-select-202")!);
      expect(ui.q("hist-paid-mixed")).not.toBeNull();         // mezcla marcar/revertir: ninguna acción
    } finally {
      await ui.unmount();
    }
  }, TEST_TIMEOUT_MS);

  test("usuario común: puede seleccionar y marcar cuotas pendientes o vencidas, pero no seleccionar ni revertir la histórica", async () => {
    const ui = await render("user");
    try {
      expect(ui.q("hist-paid-select-201")).toBeNull();          // cobrada en la oficina
      expect(ui.q("hist-paid-select-202")).toBeNull();          // histórica: revertir es solo de administradores
      expect(ui.q("hist-paid-select-203")).not.toBeNull();
      expect(ui.q("hist-paid-select-204")).not.toBeNull();
      expect(ui.q("hist-paid-badge-202")).not.toBeNull();
      expect(ui.q("hist-paid-hint")!.textContent).toContain("Revertir una marca lo hace un administrador");
      await ui.click(ui.q("hist-paid-select-203")!);
      await ui.click(ui.q("hist-paid-select-204")!);
      expect(ui.q("hist-paid-open-mark")).not.toBeNull();
      expect(ui.q("hist-paid-open-revert")).toBeNull();
    } finally {
      await ui.unmount();
    }
  }, TEST_TIMEOUT_MS);

  test("lápiz: en una cuota histórica el estado queda bloqueado (sin selector); en las demás sigue igual que antes", async () => {
    const ui = await render("admin");
    try {
      const rowOf = (id: number) => ui.q(`hist-paid-select-${id}`)?.closest("tr") ?? ui.q(`hist-paid-badge-${id}`)!.closest("tr")!;
      await ui.click(rowOf(202).querySelector("button[title=Editar]")!);
      expect(ui.q("hist-paid-locked-202")).not.toBeNull();
      expect(rowOf(202).querySelector("select")).toBeNull();
      const cancel = Array.from(rowOf(202).querySelectorAll("button")).find((b) => b.textContent === "Cancelar")!;
      await ui.click(cancel);
      await ui.click(rowOf(203).querySelector("button[title=Editar]")!);
      const opts = Array.from(rowOf(203).querySelectorAll("select option")).map((o) => (o as HTMLOptionElement).value);
      expect(opts).toEqual(["pendiente", "pagada", "vencida"]);  // el lápiz no se retira en este cambio
    } finally {
      await ui.unmount();
    }
  }, TEST_TIMEOUT_MS);
});

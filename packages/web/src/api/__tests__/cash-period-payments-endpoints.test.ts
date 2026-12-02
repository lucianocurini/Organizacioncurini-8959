/**
 * Wrapper de cash-period-payments-endpoints.suite.ts: crea una SQLite descartable en el directorio
 * temporal (esquema real, datos 100% sintéticos) y corre la suite en un
 * PROCESO HIJO apuntando a ella. Nunca dev.db ni Turso. Ver
 * support/disposable-db.ts.
 */
import { test, expect, beforeAll } from "bun:test";
import { join } from "path";
import { runSuiteInDisposableDb, type SuiteRunResult } from "./support/disposable-db";

const SUITE = join(import.meta.dir, "cash-period-payments-endpoints.suite.ts");
let result: SuiteRunResult;

beforeAll(async () => {
  result = await runSuiteInDisposableDb(SUITE);
}, 330_000);

test("cash-period-payments-endpoints.suite.ts pasa completa contra una SQLite descartable", () => {
  if (result.timedOut || result.exitCode !== 0 || result.fail > 0 || result.pass === 0) {
    throw new Error(
      `exit=${result.exitCode} pass=${result.pass} fail=${result.fail}${result.timedOut ? " (tiempo agotado)" : ""}\n` +
      `Fallidos:\n${result.failures.map((f) => "  - " + f).join("\n")}\n--- final de la salida ---\n${result.output.slice(-8000)}`
    );
  }
  expect(result.pass).toBeGreaterThan(0);
});

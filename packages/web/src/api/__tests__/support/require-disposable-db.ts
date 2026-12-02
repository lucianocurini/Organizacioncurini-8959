/**
 * Guard para las suites *.suite.ts: debe ser el PRIMER import de la suite
 * (los imports se evalúan en orden, así corre antes de que se importe
 * `app`/`database`). Si la suite no está corriendo contra la SQLite
 * descartable que creó runSuiteInDisposableDb (support/disposable-db.ts),
 * aborta antes de abrir ninguna conexión: nunca dev.db, nunca Turso.
 */
import { realpathSync } from "fs";
import { tmpdir } from "os";
import { basename, resolve, sep } from "path";

const dbPath = process.env.DISPOSABLE_TEST_DB ?? "";
const url = process.env.DATABASE_URL ?? "";
const tmp = realpathSync(tmpdir()).toLowerCase() + sep;
const resolved = dbPath ? resolve(dbPath).toLowerCase() : "";

const ok = dbPath !== ""
  && process.env.NODE_ENV === "test"
  && url === `file:${dbPath}`
  && resolved.startsWith(tmp)
  && basename(resolved) !== "dev.db";

if (!ok) {
  throw new Error(
    "Esta suite solo corre contra una SQLite descartable creada por su wrapper (*.test.ts). " +
    "Correla con `bun test <nombre>.test.ts`, nunca directo contra dev.db."
  );
}

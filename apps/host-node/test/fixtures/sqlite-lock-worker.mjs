import { DatabaseSync } from "node:sqlite";
import { parentPort, workerData } from "node:worker_threads";

const db = new DatabaseSync(workerData.dbPath);
try {
  db.exec("PRAGMA busy_timeout = 10000");
  db.exec("BEGIN IMMEDIATE");
  parentPort.postMessage({ locked: true });
  await new Promise((resolve) => setTimeout(resolve, workerData.holdMs));
  db.exec("COMMIT");
  db.close();
  parentPort.postMessage({ released: true });
} catch (error) {
  parentPort.postMessage({ error: error instanceof Error ? error.stack ?? error.message : String(error) });
  process.exitCode = 1;
  try { db.close(); } catch { /* preserve worker error */ }
}

import { parentPort, workerData } from "node:worker_threads";
import { MessageStore } from "../../dist/store.js";

const store = MessageStore.open(workerData.dbPath);
try {
  const shared = new Int32Array(workerData.shared);
  parentPort.postMessage({ ready: true });
  while (Atomics.load(shared, 1) === 0) Atomics.wait(shared, 1, 0, 100);

  for (let index = 0; index < workerData.iterations; index += 1) {
    const id = "worker-" + workerData.workerId + "-" + index;
    store.recordDeletion(id);
    if (index % 2 === 0) store.forgetDeletion(id);
  }

  const state = store.deletionLedgerState();
  if (!store.markDeletionEventsDelivered(workerData.deviceId, state.generation, state.currentSequence)) {
    throw new Error("worker could not record delivered deletion cursor");
  }
  if (!store.acknowledgeDeletionCursor(workerData.deviceId, state.generation, state.currentSequence)) {
    throw new Error("worker could not acknowledge delivered deletion cursor");
  }
  parentPort.postMessage({ done: true });
} catch (error) {
  parentPort.postMessage({ error: error instanceof Error ? error.stack ?? error.message : String(error) });
  process.exitCode = 1;
} finally {
  store.close();
}

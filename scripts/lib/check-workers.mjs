import { availableParallelism, totalmem } from "node:os";

// Leave room for the largest state graph or an isolated journey in each worker.
const memory = Math.min(totalmem(), process.constrainedMemory() || Infinity);
export const checkWorkers = Math.max(1, Math.min(4, availableParallelism(), Math.floor(memory / (2560 * 1024 ** 2))));

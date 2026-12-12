/** Capture native exit before Vitest replaces process.exit with its test guard. Only a lost parent ends the fork here. */
const preload = `--import=${import.meta.url}`;
export const vitestWorkerArgs = ["--conditions=pi-source", preload];

if (process.execArgv.includes(preload) && typeof process.send === "function") {
	const exit = process.exit.bind(process);
	const stop = () => exit(1);
	process.once("disconnect", stop);
	setInterval(() => {
		if (!process.connected) stop();
	}, 1000).unref();
}

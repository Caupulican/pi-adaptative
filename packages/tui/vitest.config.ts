import { defineConfig } from "vitest/config";
import { vitestWorkerArgs } from "../../scripts/vitest-worker-parent-exit.ts";

export default defineConfig({
	test: {
		execArgv: vitestWorkerArgs,
		experimental: { viteModuleRunner: false },
	},
});

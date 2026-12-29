import { defineConfig } from 'vitest/config';
import { vitestWorkerArgs } from '../../scripts/vitest-worker-parent-exit.ts';

export default defineConfig({
	test: {
		globals: true,
		environment: 'node',
		testTimeout: 30000, // 30 seconds for API calls
		execArgv: vitestWorkerArgs,
		experimental: {
			// Node 24 executes this repository's erasable TypeScript directly. Keep Vitest's loader
			// for vi.mock/import.meta.vitest, but skip the whole-graph Vite transform pass.
			viteModuleRunner: false,
		},
	}
});

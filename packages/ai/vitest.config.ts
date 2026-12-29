import { defineConfig } from 'vitest/config';
import { vitestWorkerArgs } from '../../scripts/vitest-worker-parent-exit.ts';

export default defineConfig({
	test: {
		globals: true,
		environment: 'node',
		testTimeout: 30000, // 30 seconds for API calls
		execArgv: vitestWorkerArgs,
	}
});

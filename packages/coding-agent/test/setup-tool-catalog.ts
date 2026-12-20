/** Registers L0/L3/L5 runtime ports and the default ToolCatalogPort after per-file vi.mock() hoisting. */

import { beforeAll } from "vitest";

// Cold Windows forks load the runtime and tool graph here after mock hoisting.
// Give only this bootstrap the suite's 30s test budget. Other hooks retain Vitest's default.
const bootstrapTimeout = process.platform === "win32" ? 30_000 : undefined;

beforeAll(async () => {
	await import("../src/entry/register-runtime-ports.ts");
	const [{ registerDefaultToolCatalog }, { createToolCatalog }] = await Promise.all([
		import("../src/core/execution/lane-tool-surface.ts"),
		import("../src/core/tools/surface-builder.ts"),
	]);
	registerDefaultToolCatalog(createToolCatalog());
}, bootstrapTimeout);

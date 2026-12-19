/** Registers L0/L3/L5 runtime ports and the default ToolCatalogPort after per-file vi.mock() hoisting. */

import { beforeAll } from "vitest";

beforeAll(async () => {
	await import("../src/entry/register-runtime-ports.ts");
	const [{ registerDefaultToolCatalog }, { createToolCatalog }] = await Promise.all([
		import("../src/core/execution/lane-tool-surface.ts"),
		import("../src/core/tools/surface-builder.ts"),
	]);
	registerDefaultToolCatalog(createToolCatalog());
});

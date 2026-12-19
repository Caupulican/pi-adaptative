/** Registers the default Layer 5 ToolCatalogPort and L0 runtime ports for all Vitest tests. */

import "../src/entry/register-runtime-ports.ts";
import { registerDefaultToolCatalog } from "../src/core/execution/lane-tool-surface.ts";
import { createToolCatalog } from "../src/core/tools/surface-builder.ts";

registerDefaultToolCatalog(createToolCatalog());

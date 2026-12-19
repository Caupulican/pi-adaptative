/** Registers the default Layer 5 ToolCatalogPort so tests calling autonomy helpers resolve tools. */

import { registerDefaultToolCatalog } from "../src/core/autonomy/lane-tool-surface.ts";
import { createToolCatalog } from "../src/core/tools/surface-builder.ts";

registerDefaultToolCatalog(createToolCatalog());

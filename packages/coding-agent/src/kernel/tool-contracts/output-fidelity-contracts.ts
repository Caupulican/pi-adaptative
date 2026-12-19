/** Pure Layer 0 contracts for producer clipping and output-reduction metadata. Lifted verbatim from `core/tools/tool-output-fidelity.ts` (which re-exports them). */

import type { OutputReductionDetails } from "./output-reduction-types.ts";

export type ReductionReceipt = Pick<
	OutputReductionDetails,
	"inputBytes" | "outputBytes" | "omittedLines" | "rawPath" | "omittedItems" | "clippedStrings"
>;

export interface ToolOutputFidelity {
	clipped?: true;
	artifactId?: string;
	artifactIds?: readonly string[];
	outputReduction?: ReductionReceipt;
	stderrReduction?: ReductionReceipt;
}

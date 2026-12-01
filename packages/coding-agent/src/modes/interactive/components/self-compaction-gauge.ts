import type { SelfCompactionPhase, SelfCompactionView } from "../../../core/compaction/self-compaction-controller.ts";
import { interfaceText } from "../../../core/language/interface-text.ts";

import { theme } from "../../../presentation/theme-model.ts";

export const SELF_COMPACTION_GAUGE_CELLS = 20;

export const SELF_COMPACTION_GAUGE_GLYPHS = {
	cached: "█",
	used: "▓",
	free: "░",
	notice: "+",
	warning: "!",
	forced: "|",
} as const;

const GAUGE_TONES: Readonly<Record<string, "accent" | "text" | "dim" | "muted" | "warning" | "error">> = {
	[SELF_COMPACTION_GAUGE_GLYPHS.cached]: "accent",
	[SELF_COMPACTION_GAUGE_GLYPHS.used]: "text",
	[SELF_COMPACTION_GAUGE_GLYPHS.free]: "dim",
	[SELF_COMPACTION_GAUGE_GLYPHS.notice]: "muted",
	[SELF_COMPACTION_GAUGE_GLYPHS.warning]: "warning",
	[SELF_COMPACTION_GAUGE_GLYPHS.forced]: "error",
};

/** The gauge's glyphs in their own tones: cached and used fill, free recedes, the trigger marks warn. */
export function paintGauge(bar: string): string {
	return [...bar].map((glyph) => theme.fg(GAUGE_TONES[glyph] ?? "dim", glyph)).join("");
}

export type SelfCompactionGaugeTone = "accent" | "warning" | "error";

export interface SelfCompactionGauge {
	readonly bar: string;
	readonly percent: string;
	readonly tag: string | null;
	readonly tone: SelfCompactionGaugeTone | null;
	readonly cycle: string | null;
}

const PHASE_TONES: Readonly<Record<SelfCompactionPhase, SelfCompactionGaugeTone | null>> = {
	off: null,
	clear: null,
	notice: "accent",
	warning: "warning",
	forced: "error",
	compacting: "accent",
	compacted: "accent",
	resuming: "accent",
};

function cellIndex(share: number, cells: number): number {
	return Math.min(cells - 1, Math.max(0, Math.ceil(share * cells) - 1));
}

/**
 * The context window as a bar: cached and used fill, free recedes, and the marks sit where compaction acts.
 * With self-compaction on, notice, warning and forced all show; otherwise the one automatic-compaction
 * trigger the session is configured with shows as the forced mark. No window known, no gauge.
 */
export function selfCompactionGauge(
	view: SelfCompactionView,
	cells = SELF_COMPACTION_GAUGE_CELLS,
): SelfCompactionGauge | null {
	const text = interfaceText().conversation;
	const thresholds = view.thresholds;
	const window = thresholds?.contextWindow ?? view.contextWindow ?? 0;
	if (window <= 0) return null;
	const out: string[] = new Array(cells).fill(SELF_COMPACTION_GAUGE_GLYPHS.free);
	if (view.usedTokens !== null) {
		const used = Math.min(cells, Math.max(0, Math.ceil((view.usedTokens / window) * cells)));
		const cached = Math.min(used, Math.max(0, Math.ceil(((view.cachedTokens ?? 0) / window) * cells)));
		for (let index = 0; index < used; index++) {
			out[index] = index < cached ? SELF_COMPACTION_GAUGE_GLYPHS.cached : SELF_COMPACTION_GAUGE_GLYPHS.used;
		}
	}
	if (thresholds) {
		out[cellIndex(thresholds.noticeTokens / window, cells)] = SELF_COMPACTION_GAUGE_GLYPHS.notice;
		out[cellIndex(thresholds.warningTokens / window, cells)] = SELF_COMPACTION_GAUGE_GLYPHS.warning;
		out[cellIndex(thresholds.forcedTokens / window, cells)] = SELF_COMPACTION_GAUGE_GLYPHS.forced;
	} else if (view.hardTriggerTokens !== null) {
		out[cellIndex(view.hardTriggerTokens / window, cells)] = SELF_COMPACTION_GAUGE_GLYPHS.forced;
	}
	return {
		bar: `[${out.join("")}]`,
		percent: view.usedTokens === null ? "?%" : `${((view.usedTokens / window) * 100).toFixed(1)}%`,
		tag: interfaceText().conversation.phaseTag(view.phase),
		tone: PHASE_TONES[view.phase],
		cycle: view.cycles > 0 ? text.cycle(view.cycles) : null,
	};
}

/** Formats extension and autonomy text for the footer and the Workbench operator row. */
import { interfaceText } from "../../../core/language/interface-text.ts";
import { theme } from "../../../presentation/theme-model.ts";
import { stripAnsi, stripAnsiExceptSgr } from "../../../utils/ansi.ts";

/** Keep SGR styling while fitting extension and autonomy text onto a single terminal row. */
export function sanitizeStatusText(text: string): string {
	return stripAnsiExceptSgr(text)
		.replace(/(?:\x1b\[|\x9b)[\d;:]*m|\p{Cc}/gu, (part) => (part.length === 1 ? " " : part))
		.replace(/\s+/g, " ")
		.trim();
}

function normalizeLearningPhase(phase: string): string {
	const normalized = phase
		.toLowerCase()
		.replace(/[^a-z0-9_-]+/g, "")
		.replace(/[_-]+/g, " ")
		.trim();
	if (!normalized) return "active";
	if (normalized === "starting") return "start";
	if (normalized === "mapping") return "map";
	if (normalized === "scanning") return "scan";
	if (normalized === "auditing") return "audit";
	if (normalized === "learning") return "run";
	if (normalized === "pruning") return "prune";
	return normalized.slice(0, 16);
}

export function formatExtensionStatuses(statuses: ReadonlyMap<string, string>): string[] {
	const regularStatuses: string[] = [];
	const learningPhases = new Set<string>();
	let sawLearningStatus = false;

	for (const [key, rawText] of Array.from(statuses.entries()).sort(([a], [b]) => a.localeCompare(b))) {
		const text = sanitizeStatusText(rawText);
		const plain = stripAnsi(text).trim();
		if (!plain) continue;
		const plainLower = plain.toLowerCase();
		let phase: string | undefined;

		if (plainLower.startsWith("(learning)")) {
			phase = plain.slice("(learning)".length).trim();
		} else if (plainLower === "learning") {
			phase = "active";
		} else if (/^learn(?:ing)?\s*[: ]/.test(plainLower)) {
			phase = plain.replace(/^learn(?:ing)?\s*[: ]/i, "").trim();
		}

		if (phase !== undefined) {
			sawLearningStatus = true;
			learningPhases.add(normalizeLearningPhase(phase));
			continue;
		}

		if (key === "auto-learn" || key === "continuous-learning") {
			sawLearningStatus = true;
			learningPhases.add("active");
			continue;
		}

		regularStatuses.push(text);
	}

	if (!sawLearningStatus) return regularStatuses;
	const phases = Array.from(learningPhases).filter((phase) => phase !== "active");
	const phaseText = phases.length > 0 ? phases.join("/") : "active";
	return [
		theme.fg("warning", interfaceText().frame.footer.learning) + theme.fg("dim", `:${phaseText}`),
		...regularStatuses,
	];
}

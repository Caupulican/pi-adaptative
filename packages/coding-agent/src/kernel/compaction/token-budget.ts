/** Plan by character count until measured provider usage can calibrate the live context window. */
import type { AgentContextWire, SettledProviderTurn } from "../loop-config.ts";

const MIN_CHARS_PER_TOKEN = 2.2;
const MAX_CHARS_PER_TOKEN = 6;
const DEFAULT_CHARS_PER_TOKEN = 4;

export function estimateTokensFromChars(chars: number): number {
	return Math.ceil(Math.max(0, chars) / DEFAULT_CHARS_PER_TOKEN);
}

export function estimateStringTokens(text: string): number {
	return estimateTokensFromChars(text.length);
}

/** The same bounded ratio prices a live delta and a replay of that reading. */
export function estimateCalibratedTokens(chars: number, ratio: number): number {
	return Number.isFinite(chars) && chars > 0 && Number.isFinite(ratio) && ratio > 0
		? Math.ceil(chars / clampRatio(ratio))
		: 0;
}

/** Character allowance that fits within whole estimated tokens. */
export function charsWithinEstimatedTokens(tokens: number): number {
	return Math.max(0, Math.floor(tokens)) * DEFAULT_CHARS_PER_TOKEN;
}

interface ReadingSource {
	readonly checkpointId: string;
	readonly timestamp: number;
}

export class TokenBudget {
	private reading?: {
		source?: ReadingSource;
		inputTokens: number;
		coveredChars: number;
		ratio: number;
		recentAbsError: number;
	};

	get ratio(): number {
		return this.reading?.ratio ?? DEFAULT_CHARS_PER_TOKEN;
	}

	get calibrated(): boolean {
		return this.reading !== undefined;
	}

	/** Only the exact provider reading can supply an absolute base. The learned ratio can still estimate a delta. */
	covers(checkpointId: string, timestamp: number, inputTokens: number): boolean {
		const sample = this.reading;
		return (
			sample?.source?.checkpointId === checkpointId &&
			sample.source.timestamp === timestamp &&
			sample.inputTokens === inputTokens
		);
	}

	anchor(inputTokens: number, coveredChars: number, source?: ReadingSource): void {
		if (!Number.isFinite(inputTokens) || !Number.isFinite(coveredChars) || inputTokens <= 0 || coveredChars <= 0)
			return;
		const previous = this.reading;
		if (
			source &&
			previous?.coveredChars === coveredChars &&
			this.covers(source.checkpointId, source.timestamp, inputTokens)
		)
			return;
		const observed = clampRatio(coveredChars / inputTokens);
		this.reading = {
			source: source && { ...source },
			inputTokens,
			coveredChars,
			ratio: previous ? clampRatio(previous.ratio + (observed - previous.ratio) * 0.5) : observed,
			recentAbsError: previous
				? previous.recentAbsError * 0.5 + Math.abs(this.estimateDelta(coveredChars) - inputTokens) * 0.5
				: 0,
		};
	}

	estimateDelta(chars: number): number {
		return estimateCalibratedTokens(chars, this.ratio);
	}

	current(deltaChars: number, window: number): number {
		const delta = this.estimateDelta(deltaChars);
		if (!this.reading) return delta;
		const marginByWindow = Number.isFinite(window) && window > 0 ? Math.ceil(0.02 * window) : 0;
		const marginByError = Math.ceil(2 * this.reading.recentAbsError);
		return Math.ceil(this.reading.inputTokens) + delta + Math.max(marginByWindow, marginByError);
	}
}

/** One text-request calibration per lane. A preview can read a matching ratio but never replace it. */
export class ModelTokenBudget {
	private model?: AgentContextWire["model"];
	private budget?: TokenBudget;

	forModel(model: AgentContextWire["model"]): Pick<TokenBudget, "calibrated" | "ratio" | "estimateDelta"> | undefined {
		return model && this.model?.provider === model.provider && this.model.id === model.id ? this.budget : undefined;
	}

	observe({ assistant, requestChars }: SettledProviderTurn, model: AgentContextWire["model"]): void {
		if (
			!model?.provider ||
			!model.id ||
			assistant.provider !== model.provider ||
			assistant.model !== model.id ||
			assistant.stopReason === "error" ||
			assistant.stopReason === "aborted" ||
			!requestChars ||
			!Number.isSafeInteger(requestChars) ||
			requestChars < 0
		)
			return;
		const { input, cacheRead, cacheWrite } = assistant.usage;
		// The measured frame includes the cached prefix. Output and reasoning tokens price no input bytes.
		if (![input, cacheRead, cacheWrite].every((value) => Number.isSafeInteger(value) && value >= 0)) return;
		const promptTokens = input + cacheRead + cacheWrite;
		if (!Number.isSafeInteger(promptTokens) || promptTokens <= 0) return;
		if (!this.forModel(model)) {
			this.model = { provider: model.provider, id: model.id };
			this.budget = new TokenBudget();
		}
		this.budget!.anchor(promptTokens, requestChars);
	}
}

function clampRatio(ratio: number): number {
	return Math.min(MAX_CHARS_PER_TOKEN, Math.max(MIN_CHARS_PER_TOKEN, ratio));
}

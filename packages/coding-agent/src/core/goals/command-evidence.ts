/** Command identity shared by CodeMode producers, pending citations and durable branch evidence. */
import { shellWord } from "../../kernel/tool-contracts/shell-command-parser.ts";
import { sha256Json } from "../../kernel/utils/sha256.ts";
import type { CodeModeTraceEntry } from "../codemode/receipt.ts";

interface CommandCall {
	readonly name: string;
	readonly arguments?: Readonly<Record<string, unknown>>;
}

/** The command a bash/python/run_process call actually ran, or undefined for any other call. */
export function producingCommand(call: CommandCall): string | undefined {
	if (call.name === "bash") {
		const command = call.arguments?.command;
		return typeof command === "string" ? command : undefined;
	}
	if (call.name === "run_process") {
		// The tool runs its argv without a shell (`executable` and `args`): the same program written as one command line.
		const executable = call.arguments?.executable;
		if (typeof executable !== "string" || executable.length === 0) return undefined;
		const args: unknown = call.arguments?.args;
		if (args !== undefined && (!Array.isArray(args) || !args.every((arg): arg is string => typeof arg === "string")))
			return undefined;
		const words = (args ?? []) as string[];
		return [shellWord(executable), ...words.map(shellWord)].join(" ");
	}
	if (call.name === "python") {
		const code = call.arguments?.code ?? call.arguments?.scriptPath;
		return typeof code === "string" ? code : undefined;
	}
	return undefined;
}

/** Language of a python call's recorded command (`python` for inline `code`, `python-file` for `scriptPath`). */
export function pythonCallLanguage(call: CommandCall): "python" | "python-file" | undefined {
	if (call.name !== "python") return undefined;
	return typeof call.arguments?.code === "string" ? "python" : "python-file";
}

/** Only unquoted shell words have layout-insensitive separators; source and quoted bytes remain exact. */
function commandIdentity(value: string, python: boolean): string {
	if (python) return value;
	const command = value
		.replace(/[ \t]+/g, " ")
		.replace(/^ | $/g, "")
		.replace(/ ?;$/, "");
	return command.split(" ").every((word) => shellWord(word) === word) ? command : value;
}

export function matchesCommand(produced: string | undefined, citation: string, python: boolean): boolean {
	return (
		typeof produced === "string" &&
		(produced === citation || commandIdentity(produced, python) === commandIdentity(citation, python))
	);
}

export function commandWithoutLabel(uri: string): string {
	return uri.replace(/^[ \t]*(?:command|cmd|run|shell|tool)[ \t]*[:=][ \t]*/i, "");
}

export function matchesTraceCommand(entry: CodeModeTraceEntry, citation: string, labeled = false): boolean {
	const python = entry.tool === "python" || entry.pythonLang !== undefined;
	return !(labeled && python) && matchesCommand(entry.command, citation, python);
}

function commandKey(command: string, python: boolean): string {
	return sha256Json([python, commandIdentity(command, python)]);
}

/** At most two digests per admitted call (requested and prepared), independent of the bounded display trace. */
export class PendingGoalEvidence {
	private readonly calls = new Map<string, number>();

	record(n: number, call: CommandCall): string | undefined {
		const command = producingCommand(call);
		if (command) {
			const key = commandKey(command, call.name === "python");
			this.calls.set(key, Math.max(this.calls.get(key) ?? 0, n));
		}
		return command;
	}

	find(parentId: string, uri: string): string | undefined {
		const locator = uri.trim();
		if (
			locator === parentId ||
			(locator.startsWith(`${parentId}#`) && /^[1-9]\d*$/u.test(locator.slice(parentId.length + 1)))
		)
			return locator;
		const shell = (value: string) => this.calls.get(commandKey(value, false)) ?? 0;
		const literal = Math.max(shell(uri), this.calls.get(commandKey(uri, true)) ?? 0);
		const labeled = commandWithoutLabel(uri);
		const n = literal || (labeled !== uri && shell(labeled));
		return n ? `${parentId}#${n}` : undefined;
	}
}

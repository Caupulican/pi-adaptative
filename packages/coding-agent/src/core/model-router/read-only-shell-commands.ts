/** Shell builtin and verification command rules used by the read-only policy walk. */
import type { ShellCommandDialect } from "../tools/shell-command-parser.ts";

const SAFE_SET_LONG_OPTIONS = new Set(["errexit", "nounset", "pipefail"]);
const POSIX_TYPE_FLAGS_RE = /^-[afpPt]+$/u;

const READ_ONLY_GIT_SUBCOMMANDS = new Set([
	"blame",
	"cat-file",
	"check-ignore",
	"cherry",
	"count-objects",
	"describe",
	"diff",
	"diff-files",
	"diff-index",
	"diff-tree",
	"for-each-ref",
	"grep",
	"log",
	"ls-files",
	"ls-tree",
	"merge-base",
	"name-rev",
	"rev-list",
	"rev-parse",
	"shortlog",
	"show",
	"show-ref",
	"status",
	"version",
	"whatchanged",
]);
/** `git branch` and `git tag` list refs, but a positional name or a ref-changing flag creates, moves or deletes one. */
const GIT_REF_LISTING_SUBCOMMANDS = new Set(["branch", "tag"]);
const GIT_REF_MUTATING_FLAG_RE =
	/^(?:-[dDmMcCfu]|--delete|--move|--copy|--force|--set-upstream-to(?:=.*)?|--unset-upstream|--edit-description|-a|--annotate|-s|--sign|-F|--file(?:=.*)?)$/u;
/** Ref-listing options that take the next word as their value (a commit, a sort key, a format). */
const GIT_REF_LISTING_VALUE_OPTIONS = new Set([
	"--contains",
	"--no-contains",
	"--merged",
	"--no-merged",
	"--points-at",
	"--sort",
	"--format",
]);
const GIT_CONFIG_READ_OPTIONS = new Set(["--get", "--get-all", "--get-regexp", "--get-urlmatch", "-l", "--list"]);
const GIT_CONFIG_WRITE_OPTION_RE =
	/^(?:--add|--replace-all|--unset|--unset-all|--rename-section|--remove-section|-e|--edit|--fixed-value)$/u;

function gitRefListingViolation(subcommand: string, rest: readonly string[]): string | undefined {
	let listing = false;
	let positionals = 0;
	for (let index = 0; index < rest.length; index++) {
		const arg = rest[index]!;
		if (arg === "-l" || arg === "--list") listing = true;
		else if (subcommand === "branch" && (arg === "-a" || arg === "--all")) continue;
		else if (GIT_REF_MUTATING_FLAG_RE.test(arg)) return `git ${subcommand} ${arg} creates, moves or deletes a ref`;
		else if (GIT_REF_LISTING_VALUE_OPTIONS.has(arg)) {
			if (!/^--(?:sort|format)$/u.test(arg)) listing = true;
			const value = rest[index + 1];
			if (value !== undefined && !value.startsWith("-")) index++;
		} else if (arg.startsWith("-")) {
			if (/^--(?:contains|no-contains|merged|no-merged|points-at)=/u.test(arg)) listing = true;
		} else positionals++;
	}
	return positionals === 0 || listing ? undefined : `git ${subcommand} with a name creates a ref`;
}

/** Why a git subcommand and its arguments may change the repository; undefined for a read. */
export function gitSubcommandViolation(subcommand: string, rest: readonly string[]): string | undefined {
	if (READ_ONLY_GIT_SUBCOMMANDS.has(subcommand)) return undefined;
	if (GIT_REF_LISTING_SUBCOMMANDS.has(subcommand)) return gitRefListingViolation(subcommand, rest);
	const action = rest.find((arg) => !arg.startsWith("-"));
	switch (subcommand) {
		case "ls-remote": {
			let endOfOptions = false;
			for (const arg of rest) {
				if (!endOfOptions && arg === "--") {
					endOfOptions = true;
					continue;
				}
				if (
					!endOfOptions &&
					/^--(?:u(?:p(?:l(?:o(?:a(?:d(?:-p(?:a(?:c(?:k)?)?)?)?)?)?)?)?)?|exe(?:c)?|receive-p(?:a(?:c(?:k)?)?)?)(?:=|$)/u.test(
						arg,
					)
				) {
					return `git ls-remote ${arg} runs another program`;
				}
				if ((endOfOptions || !arg.startsWith("-")) && /^[A-Za-z0-9._-]+::/u.test(arg) && !/^https?::/iu.test(arg)) {
					return "git ls-remote remote helper runs another program";
				}
			}
			return undefined;
		}
		case "reflog":
			return action === "expire" || action === "delete" || action === "write"
				? `git reflog ${action} changes the reflog`
				: undefined;
		case "remote":
			return action === undefined || action === "get-url"
				? undefined
				: `git remote ${action} changes or contacts a remote`;
		case "submodule":
			return action === undefined || action === "status"
				? undefined
				: `git submodule ${action} changes or runs commands across submodules`;
		case "worktree":
			return action === "list" ? undefined : `git worktree ${action ?? ""} changes worktrees`.trimEnd();
		case "stash":
			return action === "list" || action === "show"
				? undefined
				: `git stash ${action ?? ""} changes the stash`.trimEnd();
		case "config": {
			const write = rest.find((arg) => GIT_CONFIG_WRITE_OPTION_RE.test(arg));
			if (write) return `git config ${write} changes configuration`;
			if (
				rest.some((arg) => GIT_CONFIG_READ_OPTIONS.has(arg.replace(/=.*$/su, ""))) ||
				action === "get" ||
				action === "list"
			)
				return undefined;
			return "git config without --get, --list or a get/list subcommand may change configuration";
		}
		default:
			return `git ${subcommand} is not a read-only git subcommand`;
	}
}

function safePosixType(args: readonly string[]): string | null {
	let pastDoubleDash = false;
	let names = 0;
	for (const arg of args) {
		if (!pastDoubleDash && arg === "--") {
			pastDoubleDash = true;
			continue;
		}
		if (!pastDoubleDash && arg.startsWith("-")) {
			if (!POSIX_TYPE_FLAGS_RE.test(arg)) return "type only accepts -a, -f, -p, -P, or -t flags";
			continue;
		}
		names++;
	}
	return names > 0 ? null : "type requires a command name";
}

/** POSIX shell error-handling options only. Bare `set` and `set -o` print shell state. */
function safeShellSet(args: readonly string[]): boolean {
	if (args.length === 0) return false;
	for (let index = 0; index < args.length; index++) {
		const flags = args[index]!;
		if (/^-[eu]+$/u.test(flags)) continue;
		if (!/^-[eu]*o$/u.test(flags) || !SAFE_SET_LONG_OPTIONS.has(args[++index] ?? "")) return false;
	}
	return true;
}

/**
 * A type check a requirement check may run: `tsc --noEmit` emits nothing but may write its own incremental build
 * cache, as a test run writes its runner's caches. Options that create files, build projects or never finish are not.
 */
const TSC_CHECK_EFFECT_RE = /^(?:--init|--build|-b|--watch|-w|--generateTrace|--tsBuildInfoFile)(?:=|$)/u;

/** Undefined leaves the command to the general rules. Null admits this specialized command. */
export function limitedShellCommand(
	name: string,
	args: readonly string[],
	context: { dialect: ShellCommandDialect; admitVerificationChecks?: boolean; admitTestRuns: boolean },
): string | null | undefined {
	if (name === "set")
		return context.dialect === "posix" && args[0] === "set" && safeShellSet(args.slice(1))
			? null
			: "set may only enable errexit, nounset or pipefail";
	if (name === "type" && context.dialect === "posix") return safePosixType(args.slice(1));
	if (context.admitVerificationChecks && (name === "tsc" || name === "biome")) {
		const expected = name === "tsc" ? "--noEmit" : "check";
		return args.length === 2 && args[0] === name && args[1] === expected
			? null
			: `${name} has unverified options for local evidence collection`;
	}
	if (name === "tsc" && context.admitTestRuns) {
		const option = args.find((arg) => TSC_CHECK_EFFECT_RE.test(arg));
		if (option) return `tsc ${option} writes files or never finishes`;
		return args.includes("--noEmit") ? null : "tsc without --noEmit writes compiled files";
	}
	return undefined;
}

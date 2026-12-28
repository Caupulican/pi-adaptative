/** Shell builtin and verification command rules used by the read-only policy walk. */
import type { ShellCommandDialect } from "./shell-command-parser.ts";

export const gitNames = Object.freeze({
	builtins:
		"add am annotate apply archive bisect blame branch bundle cat-file check-attr check-ignore check-mailmap check-ref-format checkout cherry cherry-pick clean column commit commit-tree config count-objects credential describe diff diff-files diff-index diff-tree fast-export fast-import fmt-merge-msg for-each-ref format-patch fsck gc grep hash-object help init interpret-trailers log ls-files ls-remote ls-tree mailinfo mailsplit maintenance merge merge-base merge-file merge-index merge-octopus merge-one-file merge-ours merge-recursive merge-resolve merge-subtree merge-tree mktag mktree multi-pack-index mv name-rev notes pack-objects pack-redundant pack-refs patch-id prune prune-packed range-diff read-tree rebase receive-pack reflog remote repack replace rerere reset restore rev-list rev-parse revert rm send-pack shortlog show show-branch show-index show-ref sparse-checkout stage stash status stripspace submodule switch symbolic-ref tag unpack-file unpack-objects update-index update-ref upload-archive upload-pack var verify-commit verify-pack verify-tag version whatchanged worktree write-tree",
	network: "clone fetch fetch-pack ls-remote pull push request-pull send-pack",
});

const SAFE_SET_LONG_OPTIONS = new Set(["errexit", "nounset", "pipefail"]);
const POSIX_TYPE_FLAGS_RE = /^-[afpPt]+$/u;

const READ_ONLY_GIT_SUBCOMMANDS = new Set(
	"blame cat-file check-ignore cherry count-objects describe diff diff-files diff-index diff-tree for-each-ref grep log ls-files ls-tree merge-base name-rev rev-list rev-parse shortlog show show-ref status version whatchanged".split(
		" ",
	),
);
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
				if (!endOfOptions && arg === "--") endOfOptions = true;
				else if (
					!endOfOptions &&
					/^--(?:u(?:p(?:l(?:o(?:a(?:d(?:-p(?:a(?:c(?:k)?)?)?)?)?)?)?)?)?|exe(?:c)?|receive-p(?:a(?:c(?:k)?)?)?)(?:=|$)/u.test(
						arg,
					)
				)
					return `git ls-remote ${arg} runs another program`;
				else if (
					(endOfOptions || !arg.startsWith("-")) &&
					/^[A-Za-z0-9._-]+::/u.test(arg) &&
					!/^https?::/iu.test(arg)
				)
					return "git ls-remote remote helper runs another program";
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
			return rest.some((arg) => GIT_CONFIG_READ_OPTIONS.has(arg.replace(/=.*$/su, ""))) ||
				action === "get" ||
				action === "list"
				? undefined
				: "git config without --get, --list or a get/list subcommand may change configuration";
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

/** `tsc --noEmit` options that create files, build projects, or never finish are rejected. */
const TSC_CHECK_EFFECT_RE = /^(?:--init|--build|-b|--watch|-w|--generateTrace|--tsBuildInfoFile)(?:=|$)/u;
const TSC_SAFE_FLAGS = new Set(["--noEmit", "--noErrorTruncation", "--skipLibCheck", "--pretty"]);
const BIOME_CHECK_SUBCOMMANDS = new Set(["check", "lint", "ci"]);
const BIOME_MUTATING_FLAG_RE =
	/^(?:--write|--unsafe|--apply|--apply-unsafe|--fix|--stdin-file-path|--log-file)(?:=|$)/u;
const BIOME_SAFE_FLAGS = new Set([
	"--no-errors-on-unmatched",
	"--error-on-warnings",
	"--verbose",
	"--json-pretty",
	"--changed",
	"--staged",
]);
const BIOME_SAFE_PREFIX_RE =
	/^--(?:files-ignore-unknown|reporter|diagnostic-level|max-diagnostics|config-path|vcs-enabled|formatter-enabled|linter-enabled|assist-enabled|since|skip|only|colors)=/u;
const BIOME_SAFE_VALUE_OPTIONS = new Set([
	"--reporter",
	"--diagnostic-level",
	"--max-diagnostics",
	"--config-path",
	"--since",
	"--skip",
	"--only",
	"--colors",
]);
const CARGO_CHECK_SUBCOMMANDS = new Set(["check", "clippy"]);
const CARGO_MUTATING_FLAG_RE = /^(?:--fix|--allow-dirty|--allow-staged|--allow-no-vcs)(?:=|$)/u;
const CARGO_SAFE_FLAGS = new Set([
	"--workspace",
	"--all-targets",
	"--all-features",
	"--no-default-features",
	"--locked",
	"--offline",
	"--frozen",
	"--quiet",
	"-q",
	"--keep-going",
	"--release",
	"--no-deps",
	"--lib",
	"--tests",
	"--examples",
	"--benches",
]);
const CARGO_SAFE_VALUE_OPTIONS = new Set([
	"--message-format",
	"--features",
	"-F",
	"-p",
	"--package",
	"--bin",
	"--target",
	"--manifest-path",
]);
const CARGO_SAFE_PREFIX_RE = /^--(?:message-format|features|package|bin|target|manifest-path)=/u;
const CLIPPY_LINT_FLAGS = new Set(["-D", "-W", "-A", "-F"]);

function tscVerificationViolation(args: readonly string[]): string | null {
	const rest = args.slice(1);
	if (!rest.includes("--noEmit")) return "tsc has unverified options for local evidence collection";
	for (let index = 0; index < rest.length; index++) {
		const arg = rest[index]!;
		if (TSC_CHECK_EFFECT_RE.test(arg)) return `tsc ${arg} writes files or never finishes`;
		if (arg === "-p" || arg === "--project") {
			if (!rest[index + 1] || rest[index + 1]!.startsWith("-"))
				return "tsc has unverified options for local evidence collection";
			index++;
			continue;
		}
		if (arg.startsWith("--project=") || arg.startsWith("--pretty=")) continue;
		if (!TSC_SAFE_FLAGS.has(arg)) return "tsc has unverified options for local evidence collection";
	}
	return null;
}

function checkVerificationArgs(
	args: readonly string[],
	label: string,
	start: number,
	opts: {
		safeFlags: ReadonlySet<string>;
		safePrefix: RegExp;
		safeValueOptions: ReadonlySet<string>;
		mutatingRe: RegExp;
		mutatingMsg: string;
		allowBare?: boolean;
		checkPostDoubleDash?: boolean;
		clippyLints?: ReadonlySet<string>;
	},
): string | null {
	let pastDoubleDash = false;
	for (let index = start; index < args.length; index++) {
		const arg = args[index]!;
		if (!pastDoubleDash && arg === "--") {
			pastDoubleDash = true;
			continue;
		}
		if (pastDoubleDash) {
			if (!opts.checkPostDoubleDash) continue;
			if (opts.mutatingRe.test(arg)) return opts.mutatingMsg.replace("{arg}", arg);
			if (opts.clippyLints?.has(arg)) {
				if (args[index + 1] === undefined) return `${label} has unverified options for local evidence collection`;
				index++;
				continue;
			}
			if (arg.startsWith("-") && arg !== "--no-deps")
				return `${label} has unverified options for local evidence collection`;
			continue;
		}
		if (!arg.startsWith("-")) {
			if (opts.allowBare) continue;
			return `${label} has unverified options for local evidence collection`;
		}
		if (opts.mutatingRe.test(arg)) return opts.mutatingMsg.replace("{arg}", arg);
		if (opts.safeFlags.has(arg) || opts.safePrefix.test(arg)) continue;
		if (opts.safeValueOptions.has(arg)) {
			if (args[index + 1] === undefined) return `${label} has unverified options for local evidence collection`;
			index++;
			continue;
		}
		return `${label} has unverified options for local evidence collection`;
	}
	return null;
}

function biomeVerificationViolation(args: readonly string[]): string | null {
	const subcommand = args[1];
	if (!subcommand || !BIOME_CHECK_SUBCOMMANDS.has(subcommand))
		return "biome has unverified options for local evidence collection";
	return checkVerificationArgs(args, "biome", 2, {
		safeFlags: BIOME_SAFE_FLAGS,
		safePrefix: BIOME_SAFE_PREFIX_RE,
		safeValueOptions: BIOME_SAFE_VALUE_OPTIONS,
		mutatingRe: BIOME_MUTATING_FLAG_RE,
		mutatingMsg: "biome {arg} modifies files or writes output",
		allowBare: true,
	});
}

function cargoVerificationViolation(args: readonly string[]): string | null | undefined {
	const subcommand = args[1];
	if (!subcommand || !CARGO_CHECK_SUBCOMMANDS.has(subcommand)) return undefined;
	return checkVerificationArgs(args, `cargo ${subcommand}`, 2, {
		safeFlags: CARGO_SAFE_FLAGS,
		safePrefix: CARGO_SAFE_PREFIX_RE,
		safeValueOptions: CARGO_SAFE_VALUE_OPTIONS,
		mutatingRe: CARGO_MUTATING_FLAG_RE,
		mutatingMsg: `cargo ${subcommand} {arg} modifies files`,
		checkPostDoubleDash: true,
		clippyLints: subcommand === "clippy" ? CLIPPY_LINT_FLAGS : undefined,
	});
}

const LOCAL_VERIFICATION_BIN_RE = /^(?:\.[\\/])?node_modules[\\/]\.bin[\\/](biome|tsc)(?:\.cmd)?$/iu;

/** Matches exact repo-local `node_modules/.bin/{biome,tsc}` (optional `./` prefix and `.cmd` suffix). */
export function isLocalBinCheck(program: string, tool?: "biome" | "tsc"): boolean {
	const match = LOCAL_VERIFICATION_BIN_RE.exec(program);
	return match !== null && (tool === undefined || match[1]!.toLowerCase() === tool);
}

const GH_READ_ACTIONS: Readonly<Record<string, ReadonlySet<string>>> = {
	run: new Set(["view", "list"]),
	pr: new Set(["view", "list", "checks", "diff", "status"]),
	issue: new Set(["view", "list", "status"]),
	release: new Set(["view", "list"]),
	workflow: new Set(["list", "view"]),
	repo: new Set(["view", "list"]),
};
const GH_API_BOOL_LONG = new Set(["--include", "--silent", "--verbose", "--paginate", "--slurp"]);
const GH_API_VALUE_LONG = new Set(["--method", "--header", "--jq", "--template", "--preview", "--cache"]);
const GH_API_VALUE_SHORT = new Set(["X", "H", "q", "t", "p"]);
const GH_JQ_UNSAFE_RE = /\b(?:import|include|env)\b|\$ENV\b/u;
const GH_GRAPHQL_ENDPOINT_RE = /^\/?graphql(?:[/?#]|$)/iu;
const GH_SCHEME_URL_RE = /^[A-Za-z][A-Za-z0-9+.-]*:/u;

/** Returns an error string if a `gh api` invocation is not a single GET/HEAD relative REST call. */
function ghApiViolation(rest: readonly string[]): string | null {
	let positionals = 0;
	const checkEndpoint = (ep: string): string | null => {
		if (positionals++ >= 1) return "gh api accepts exactly one REST endpoint";
		if (!ep || ep.startsWith("//") || GH_SCHEME_URL_RE.test(ep)) return "gh api requires a relative REST endpoint";
		const segs: string[] = [];
		for (const s of ep.split(/[?#]/u, 1)[0]!.split("/")) {
			if (s === "..") return "gh api endpoint must not traverse parent directories";
			if (s && s !== ".") segs.push(s);
		}
		const norm = segs.join("/");
		return !norm || GH_GRAPHQL_ENDPOINT_RE.test(norm) || GH_SCHEME_URL_RE.test(norm)
			? "gh api only admits a single relative REST endpoint"
			: null;
	};
	const checkVal = (flag: string, val: string | undefined): string | null =>
		val === undefined
			? `gh api ${flag} requires a value`
			: (flag === "-X" || flag === "--method") && !/^(?:GET|HEAD)$/iu.test(val)
				? "gh api only allows GET or HEAD methods"
				: (flag === "-q" || flag === "--jq") && GH_JQ_UNSAFE_RE.test(val)
					? "gh api --jq must not use import, include, env, or $ENV"
					: null;
	for (let i = 0; i < rest.length; i++) {
		const arg = rest[i]!;
		if (arg === "--") {
			for (const tail of rest.slice(i + 1)) {
				const err = checkEndpoint(tail);
				if (err) return err;
			}
			break;
		}
		if (arg.startsWith("--")) {
			const eq = arg.indexOf("=");
			const flag = eq >= 0 ? arg.slice(0, eq) : arg;
			if (GH_API_BOOL_LONG.has(arg)) continue;
			const err = !GH_API_VALUE_LONG.has(flag)
				? `gh api ${arg} is not allowed`
				: checkVal(flag, eq >= 0 ? arg.slice(eq + 1) : rest[++i]);
			if (err) return err;
		} else if (arg.startsWith("-")) {
			if (arg.length === 1) return "gh api - is not allowed";
			for (let k = 1; k < arg.length; k++) {
				const ch = arg[k]!;
				if (ch === "i") continue;
				const err = !GH_API_VALUE_SHORT.has(ch)
					? `gh api -${ch} is not allowed`
					: checkVal(`-${ch}`, k + 1 < arg.length ? arg.slice(k + 1) : rest[++i]);
				if (err) return err;
				break;
			}
		} else {
			const err = checkEndpoint(arg);
			if (err) return err;
		}
	}
	return positionals === 1 ? null : "gh api requires one relative REST endpoint";
}

function ghReadOnlyViolation(args: readonly string[]): string | null {
	const rest = args.slice(1);
	let i = 0;
	while (i < rest.length && /^(?:-R|--repo(?:=.*)?)$/u.test(rest[i]!))
		i += rest[i] === "-R" || rest[i] === "--repo" ? 2 : 1;
	const head = rest[i];
	if (!head) return "gh requires a read-only subcommand";
	const tail = rest.slice(i + 1);
	if (head === "api") return ghApiViolation(tail);
	for (const arg of tail) {
		if (arg === "--") break;
		const bad = arg.startsWith("--")
			? /^--(?:web|watch)(?:=|$)/u.test(arg) || (head === "auth" && /^--show-token(?:=|$)/u.test(arg))
			: arg.startsWith("-") && [...arg.slice(1)].some((ch) => ch === "w" || (head === "auth" && ch === "t"));
		if (bad) return `gh ${head} ${arg} is not allowed`;
	}
	if (head === "--version" || head === "-v") return tail.length === 0 ? null : `gh ${head} takes no extra arguments`;
	if (head === "version" || head === "status") return null;
	if (head === "auth") return tail[0] !== "status" ? "gh auth only allows status" : null;
	const allowed = GH_READ_ACTIONS[head];
	if (!allowed) return `gh ${head} is not a read-only subcommand`;
	return tail[0] && allowed.has(tail[0])
		? null
		: `gh ${head} ${tail[0] ?? ""} is not a read-only subcommand`.trimEnd();
}

/** Undefined leaves the command to the general rules. Null admits this specialized command. */
export function limitedShellCommand(
	name: string,
	args: readonly string[],
	context: {
		dialect: ShellCommandDialect;
		admitVerificationChecks?: boolean;
		admitTestRuns: boolean;
		lane?: { readonly confined: boolean };
	},
): string | null | undefined {
	if (name === "set")
		return context.dialect === "posix" && args[0] === "set" && safeShellSet(args.slice(1))
			? null
			: "set may only enable errexit, nounset or pipefail";
	if (name === "type" && context.dialect === "posix") return safePosixType(args.slice(1));
	if (name === "gh") {
		if (context.lane?.confined)
			return "gh contacts the network or reads GitHub credentials, which a confined worker does not do";
		return ghReadOnlyViolation(args);
	}
	if (context.admitVerificationChecks) {
		const base = name.replace(/\.cmd$/u, "");
		if (base === "tsc" && (args[0] === "tsc" || isLocalBinCheck(args[0] ?? "", "tsc")))
			return tscVerificationViolation(args);
		if (base === "biome" && (args[0] === "biome" || isLocalBinCheck(args[0] ?? "", "biome")))
			return biomeVerificationViolation(args);
		if (name === "cargo" && args[0] === "cargo") return cargoVerificationViolation(args);
	}
	if (name === "tsc" && context.admitTestRuns) {
		const option = args.find((arg) => TSC_CHECK_EFFECT_RE.test(arg));
		if (option) return `tsc ${option} writes files or never finishes`;
		return args.includes("--noEmit") ? null : "tsc without --noEmit writes compiled files";
	}
	return undefined;
}

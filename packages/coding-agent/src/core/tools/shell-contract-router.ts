import { hasWindowsPathPrefix } from "../../kernel/tool-contracts/shell-command-parser.ts";

export type ShellContractRoute =
	| { kind: "passthrough"; command: string }
	| { kind: "powershell"; command: string; argv: readonly string[] }
	| { kind: "python-engine"; command: string }
	| { kind: "unsupported"; error: string };

const ENGINE_OWNED_BUILTINS = new Set(["cd", "export", "unset", "exit", "break", "continue"]);
const ENGINE_ONLY_BUILTINS = new Set([
	"printf",
	"basename",
	"dirname",
	"test",
	"[",
	"sed",
	"wc",
	"sort",
	"uniq",
	"cut",
	"tr",
	"xargs",
]);

interface TokenizeResult {
	ok: boolean;
	argv?: string[];
	error?: string;
}

const BLOCKED_NESTED_SHELLS = new Set([
	"bash",
	"sh",
	"zsh",
	"fish",
	"cmd",
	"cmd.exe",
	"powershell",
	"powershell.exe",
	"pwsh",
	"pwsh.exe",
	"wsl",
	"wsl.exe",
]);
const UNSUPPORTED_OPERATOR_MESSAGE =
	"Unsupported Bash construct on Windows. Use one simple command per call; pipelines, redirection, command substitution, variable expansion, shell chaining, and nested shells are not translated.";
const COMMAND_LIST_MESSAGE =
	"Multi-line command lists require the Windows Python shell engine. The PowerShell floor runs one simple command per call; a line break is a command separator, never argument whitespace.";

function tokenizePortableCommand(command: string): TokenizeResult {
	const argv: string[] = [];
	let token = "";
	let tokenStarted = false;
	let quote: "single" | "double" | undefined;
	let escaping = false;

	const finishToken = () => {
		if (!tokenStarted) return;
		argv.push(token);
		token = "";
		tokenStarted = false;
	};

	const source = command.trim();
	for (let index = 0; index < source.length; index++) {
		const character = source[index];
		const nextCharacter = source[index + 1];
		if (escaping) {
			token += character;
			tokenStarted = true;
			escaping = false;
			continue;
		}
		if (quote === "single") {
			if (character === "'") quote = undefined;
			else token += character;
			tokenStarted = true;
			continue;
		}
		if (quote === "double") {
			if (character === '"') {
				quote = undefined;
				continue;
			}
			if (character === "\\") {
				if (nextCharacter && '"$`\\'.includes(nextCharacter)) {
					token += nextCharacter;
					tokenStarted = true;
					index++;
				} else {
					token += character;
					tokenStarted = true;
				}
				continue;
			}
			if (character === "$" || character === "`") {
				return { ok: false, error: UNSUPPORTED_OPERATOR_MESSAGE };
			}
			token += character;
			tokenStarted = true;
			continue;
		}

		if (character === "'") {
			quote = "single";
			tokenStarted = true;
			continue;
		}
		if (character === '"') {
			quote = "double";
			tokenStarted = true;
			continue;
		}
		if (character === "\\") {
			if (hasWindowsPathPrefix(token)) {
				token += character;
				tokenStarted = true;
				continue;
			}
			if (token === "" && nextCharacter === "\\") {
				token = "\\\\";
				tokenStarted = true;
				index++;
				continue;
			}
			escaping = true;
			tokenStarted = true;
			continue;
		}
		// A line break separates commands. Folding it into whitespace would hand every later line to
		// the first command as arguments, which is exactly what the engine-owned command list prevents.
		if (character === "\n" || character === "\r") return { ok: false, error: COMMAND_LIST_MESSAGE };
		if (/\s/u.test(character)) {
			finishToken();
			continue;
		}
		if ("|><&;$`(){}*?[]".includes(character) || character === "#" || (character === "~" && token === "")) {
			return { ok: false, error: UNSUPPORTED_OPERATOR_MESSAGE };
		}
		token += character;
		tokenStarted = true;
	}

	if (escaping) return { ok: false, error: "Unsupported trailing escape in Bash-like command." };
	if (quote) return { ok: false, error: "Unclosed quote in Bash-like command." };
	finishToken();
	return argv.length > 0 ? { ok: true, argv } : { ok: false, error: "Shell command is empty." };
}

function quotePowerShell(value: string): string {
	return `'${value.replaceAll("'", "''")}'`;
}

function powershellArray(values: readonly string[]): string {
	return `@(${values.map(quotePowerShell).join(", ")})`;
}

const POWERSHELL_STATUS_FUNCTION = "__pi_complete_status";

/** Keep persistent sessions alive; fall back to a real process exit for one-shot/custom hosts. */
function completePowerShellStatus(code: string): string {
	return `if (Test-Path -LiteralPath 'Function:\\${POWERSHELL_STATUS_FUNCTION}') { ${POWERSHELL_STATUS_FUNCTION} ${code} } else { exit ${code} }`;
}

/**
 * Models trained on Linux write `/c/Program Files/...` (Git Bash) and `/mnt/c/...` (WSL) for
 * Windows drives. Neither form means anything to PowerShell or to a Windows executable, so a token
 * that starts with such a drive root is rewritten to `C:/...`. Forward slashes are kept: every
 * Windows API and PowerShell accept them, and the rest of the token stays byte-identical. `/c`
 * alone (a `cmd /c` switch) and `/usr/bin` never match.
 */
const POSIX_DRIVE_ROOT = /^\/(?:mnt\/)?([A-Za-z])\/(.*)$/u;

export function translatePosixDrivePath(token: string): string {
	const match = POSIX_DRIVE_ROOT.exec(token);
	if (!match) return token;
	return `${match[1].toUpperCase()}:/${match[2]}`;
}

function translatePosixDrivePaths(argv: readonly string[]): string[] {
	return argv.map(translatePosixDrivePath);
}

function externalCommand(argv: readonly string[]): string {
	const invocation = `& ${argv.map(quotePowerShell).join(" ")}`;
	return `$global:LASTEXITCODE = $null\n${invocation}\n$__pi_external_succeeded = $?\n$__pi_external_code = if ($null -ne $global:LASTEXITCODE) { [int]$global:LASTEXITCODE } elseif ($__pi_external_succeeded) { 0 } else { 1 }\n${completePowerShellStatus("$__pi_external_code")}`;
}

function parseFlags(
	argv: readonly string[],
	allowedFlags: ReadonlySet<string>,
): { flags: Set<string>; operands: string[] } | undefined {
	const flags = new Set<string>();
	const operands: string[] = [];
	let optionsEnded = false;
	for (const value of argv) {
		if (!optionsEnded && value === "--") {
			optionsEnded = true;
			continue;
		}
		if (!optionsEnded && value.startsWith("-") && value !== "-") {
			if (!allowedFlags.has(value)) return undefined;
			flags.add(value);
			continue;
		}
		operands.push(value);
	}
	return { flags, operands };
}

function routeLs(argv: readonly string[]): string | undefined {
	const parsed = parseFlags(argv.slice(1), new Set(["-a", "-A", "-l", "-1", "-la", "-al"]));
	if (!parsed || parsed.operands.length > 1) return undefined;
	const target = parsed.operands[0] ?? ".";
	const includeHidden = [...parsed.flags].some((flag) => flag.includes("a") || flag.includes("A"));
	const hiddenFilter = includeHidden ? "" : " | Where-Object { -not $_.Name.StartsWith('.') }";
	return `[string[]]$items = @(Get-ChildItem -LiteralPath ${quotePowerShell(target)}${includeHidden ? " -Force" : ""} -ErrorAction Stop${hiddenFilter} | ForEach-Object { if ($_.PSIsContainer) { $_.Name + '/' } else { $_.Name } }); [Array]::Sort($items, [StringComparer]::Ordinal); $items`;
}

function routeCat(argv: readonly string[]): string | undefined {
	const parsed = parseFlags(argv.slice(1), new Set(["--"]));
	if (!parsed || parsed.operands.length === 0) return undefined;
	return `foreach ($path in ${powershellArray(parsed.operands)}) { [Console]::Out.Write([IO.File]::ReadAllText($path)) }`;
}

function routeHeadOrTail(argv: readonly string[], tail: boolean): string | undefined {
	let count = 10;
	let operands = argv.slice(1);
	if (operands[0] === "-n") {
		const parsedCount = Number(operands[1]);
		if (!Number.isInteger(parsedCount) || parsedCount < 0) return undefined;
		count = parsedCount;
		operands = operands.slice(2);
	}
	if (operands.length !== 1 || operands[0].startsWith("-")) return undefined;
	return `Get-Content -LiteralPath ${quotePowerShell(operands[0])} ${tail ? "-Tail" : "-TotalCount"} ${count} -ErrorAction Stop`;
}

function routeGrep(argv: readonly string[]): string | undefined {
	if (argv.length !== 3 || argv[1].startsWith("-") || argv[2].startsWith("-")) return undefined;
	return `$__pi_grep_code = 0; try { [string[]]$matches = @(Select-String -LiteralPath ${quotePowerShell(argv[2])} -Pattern ${quotePowerShell(argv[1])} -CaseSensitive -ErrorAction Stop | ForEach-Object { $_.Line }); if ($matches.Count -eq 0) { $__pi_grep_code = 1 } else { $matches } } catch { [Console]::Error.WriteLine($_.Exception.Message); $__pi_grep_code = 2 }; ${completePowerShellStatus("$__pi_grep_code")}`;
}

function routeFind(argv: readonly string[]): string | undefined {
	let searchPath = ".";
	let type: "File" | "Directory" | undefined;
	let filter: string | undefined;
	let index = 1;
	if (argv[index] && !argv[index].startsWith("-")) searchPath = argv[index++];
	while (index < argv.length) {
		const option = argv[index++];
		if (option === "-type" && (argv[index] === "f" || argv[index] === "d")) {
			type = argv[index++] === "f" ? "File" : "Directory";
			continue;
		}
		if (option === "-name" && argv[index]) {
			filter = argv[index++];
			continue;
		}
		return undefined;
	}
	const typeFlag = type ? ` -${type}` : "";
	const filterFlag = filter ? ` -Filter ${quotePowerShell(filter)}` : "";
	return `[string[]]$paths = @(Get-ChildItem -LiteralPath ${quotePowerShell(searchPath)} -Recurse -Force${typeFlag}${filterFlag} -ErrorAction Stop | ForEach-Object { $_.FullName.Replace('\\', '/') }); [Array]::Sort($paths, [StringComparer]::Ordinal); $paths`;
}

function routeRemove(argv: readonly string[]): string | undefined {
	const parsed = parseFlags(argv.slice(1), new Set(["-f", "-r", "-rf", "-fr"]));
	if (!parsed || parsed.operands.length === 0) return undefined;
	const recursive = [...parsed.flags].some((flag) => flag.includes("r"));
	const force = [...parsed.flags].some((flag) => flag.includes("f"));
	return `foreach ($path in ${powershellArray(parsed.operands)}) { if (Test-Path -LiteralPath $path) { Remove-Item -LiteralPath $path -Force${recursive ? " -Recurse" : ""} -ErrorAction Stop }${force ? "" : ' else { throw "rm: path not found: $path" }'} }`;
}

function routeCopyOrMove(argv: readonly string[], move: boolean): string | undefined {
	const parsed = parseFlags(argv.slice(1), move ? new Set<string>() : new Set(["-r", "-R"]));
	if (parsed?.operands.length !== 2) return undefined;
	const [source, destination] = parsed.operands;
	const recurse = !move && parsed.flags.size > 0 ? " -Recurse" : "";
	const rejectDirectoryWithoutRecursion =
		!move && parsed.flags.size === 0
			? `$sourceItem = Get-Item -LiteralPath ${quotePowerShell(source)} -Force -ErrorAction Stop; if ($sourceItem.PSIsContainer) { throw 'cp: source is a directory; use -r' }; `
			: "";
	return `${rejectDirectoryWithoutRecursion}${move ? "Move-Item" : "Copy-Item"} -LiteralPath ${quotePowerShell(source)} -Destination ${quotePowerShell(destination)}${recurse} -ErrorAction Stop`;
}

function routeMkdir(argv: readonly string[]): string | undefined {
	const parsed = parseFlags(argv.slice(1), new Set(["-p"]));
	if (!parsed || parsed.operands.length === 0) return undefined;
	return `${powershellArray(parsed.operands)} | ForEach-Object { New-Item -ItemType Directory -Path $_${parsed.flags.has("-p") ? " -Force" : ""} -ErrorAction Stop | Out-Null }`;
}

function routeTouch(argv: readonly string[]): string | undefined {
	const parsed = parseFlags(argv.slice(1), new Set());
	if (!parsed || parsed.operands.length === 0) return undefined;
	return `${powershellArray(parsed.operands)} | ForEach-Object { if (Test-Path -LiteralPath $_) { (Get-Item -LiteralPath $_ -ErrorAction Stop).LastWriteTime = Get-Date } else { New-Item -ItemType File -Path $_ -ErrorAction Stop | Out-Null } }`;
}

function routeBuiltIn(argv: readonly string[]): string | undefined {
	const command = argv[0].toLowerCase();
	if (command === "pwd" && argv.length === 1) return "(Get-Location).Path";
	if (command === "echo") {
		let valueIndex = 1;
		while (/^-n+$/u.test(argv[valueIndex] ?? "")) valueIndex++;
		if (/^-[neE]+$/u.test(argv[valueIndex] ?? "") && /[eE]/u.test(argv[valueIndex] ?? "")) return undefined;
		const method = valueIndex > 1 ? "Write" : "WriteLine";
		return `[Console]::Out.${method}((${powershellArray(argv.slice(valueIndex))} -join ' '))`;
	}
	if (command === "true" && argv.length === 1) return completePowerShellStatus("0");
	if (command === "false" && argv.length === 1) return completePowerShellStatus("1");
	if (command === "which" && argv.length === 2) {
		return `(Get-Command -Name ${quotePowerShell(argv[1])} -CommandType Application -ErrorAction Stop).Source`;
	}
	if (command === "ls") return routeLs(argv);
	if (command === "cat") return routeCat(argv);
	if (command === "head") return routeHeadOrTail(argv, false);
	if (command === "tail") return routeHeadOrTail(argv, true);
	if (command === "grep") return routeGrep(argv);
	if (command === "find") return routeFind(argv);
	if (command === "rm") return routeRemove(argv);
	if (command === "cp") return routeCopyOrMove(argv, false);
	if (command === "mv") return routeCopyOrMove(argv, true);
	if (command === "mkdir") return routeMkdir(argv);
	if (command === "touch") return routeTouch(argv);
	return undefined;
}

const ROUTED_BUILTIN_NAMES = new Set([
	"pwd",
	"echo",
	"true",
	"false",
	"which",
	"ls",
	"cat",
	"head",
	"tail",
	"grep",
	"find",
	"rm",
	"cp",
	"mv",
	"mkdir",
	"touch",
]);

/**
 * Classify one bash-tool call on Windows.
 *
 * With the engine enabled (the default) there is ONE executor: every non-empty command goes to the
 * Python shell engine, which parses the full supported grammar, dispatches coreutils names to the
 * real GNU binaries when the host has them, and spawns everything else as an external process. The
 * PowerShell floor below only exists for `windowsShell.pythonEngine: false` and for the moment the
 * engine's runtime is unavailable; splitting simple commands to PowerShell and everything else to
 * Python gave two partial reimplementations with two flag matrices, and every live Windows outage
 * came from the seam between them.
 */
export function routeShellContract(
	command: string,
	platform: NodeJS.Platform = process.platform,
	options?: { pythonEngine?: boolean },
): ShellContractRoute {
	if (platform !== "win32") return { kind: "passthrough", command };
	// A CRLF script is an accident of the host, never a meaning: a `\r` that reaches a coreutil as
	// part of an argument fails it (`sort: cannot read: /r`). Bash grammar is LF.
	const normalized = command.replace(/\r\n?/g, "\n");
	if (options?.pythonEngine === true) {
		if (normalized.trim() === "") return { kind: "unsupported", error: "Shell command is empty." };
		return { kind: "python-engine", command: normalized };
	}
	return routeOnPowerShellFloor(normalized);
}

/** The degraded, simple-command-only tier: a bounded set of builtin conversions or a quoted external argv. */
function routeOnPowerShellFloor(command: string): ShellContractRoute {
	const tokenized = tokenizePortableCommand(command);

	// Complex constructs (pipelines, redirection, expansion, quoting the tokenizer refuses, …) are
	// exactly the grammar the Python engine owns; the floor fails closed by name.
	if (!tokenized.ok || !tokenized.argv) {
		return { kind: "unsupported", error: tokenized.error ?? UNSUPPORTED_OPERATOR_MESSAGE };
	}

	// The floor receives argv, never the raw string, so drive-root translation belongs here; the
	// engine receives the raw command and applies the same rule in its own path resolver.
	const argv = translatePosixDrivePaths(tokenized.argv);
	const commandName = argv[0].toLowerCase();

	// Inline env assignments (`NAME=value [cmd]`) are a state-mutating/expansion form only the
	// engine supports (§2.1).
	if (/^[A-Za-z_][A-Za-z0-9_]*=/u.test(argv[0])) {
		return {
			kind: "unsupported",
			error: "Inline environment assignments are not supported. Configure the environment outside the shell command.",
		};
	}

	// The engine is the sole state owner and must frame `exit` instead of terminating the PS backend.
	if (ENGINE_OWNED_BUILTINS.has(commandName) && commandName === "exit") {
		return {
			kind: "unsupported",
			error: "The Bash-like 'exit' builtin requires the Windows Python shell engine so Pi can preserve its terminal result protocol.",
		};
	}
	if (ENGINE_ONLY_BUILTINS.has(commandName)) {
		return {
			kind: "unsupported",
			error: `The Bash-like '${argv[0]}' builtin requires the Windows Python shell engine. Enable windowsShell.pythonEngine to use it portably.`,
		};
	}

	if (BLOCKED_NESTED_SHELLS.has(commandName)) {
		// The Python engine spawns a nested shell as an ordinary external process; only the
		// PowerShell-only floor has to refuse it.
		const powershellGuidance = ["powershell", "powershell.exe", "pwsh", "pwsh.exe"].includes(commandName)
			? " Invoke the .ps1 path directly with its arguments, without powershell.exe -File or pwsh -File."
			: " Invoke the target executable or supported script directly.";
		return {
			kind: "unsupported",
			error: `Nested shell execution is not supported by the Windows shell contract router.${powershellGuidance}`,
		};
	}
	const builtIn = routeBuiltIn(argv);
	if (builtIn) return { kind: "powershell", command: builtIn, argv };
	if (ROUTED_BUILTIN_NAMES.has(commandName)) {
		// The PS floor rejected the FORM (flags/argument shape); the engine supports the fuller
		// flag set for the same builtin (§2.2).
		return {
			kind: "unsupported",
			error: `Unsupported ${argv[0]} form on Windows. Use a simpler Bash-like form or Pi's dedicated read/search/edit tools.`,
		};
	}
	// A POSIX script target (`./build.sh`, `/usr/bin/env`, `/bin/sh`): a Windows path that merely
	// contains a `bin` folder (`C:/Program Files/Git/bin/git.exe`, drive roots already translated
	// above) is an ordinary external program.
	if (commandName.endsWith(".sh") || (commandName.startsWith("/") && commandName.includes("/bin/"))) {
		return {
			kind: "unsupported",
			error: "POSIX shell scripts are not supported by the Windows shell contract router.",
		};
	}
	return { kind: "powershell", command: externalCommand(argv), argv };
}

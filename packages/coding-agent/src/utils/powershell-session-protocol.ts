/** Native PowerShell cold starts can cross five seconds under loaded Windows/WSL hosts. */
export const POWERSHELL_STARTUP_PROBE_TIMEOUT_MS = 15_000;
export const POWERSHELL_ARGS = ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command"] as const;
export const POWERSHELL_7_GUARD =
	"if ($PSVersionTable.PSVersion.Major -lt 7) { throw 'Pi requires PowerShell 7 or newer.' }\n";
export const POWERSHELL_SESSION_READY_MARKER = "\x1epi-shell-ready\x1e";
export const POWERSHELL_SESSION_STDERR_READY_MARKER = "\x1epi-shell-stderr-ready\x1e\n";
export const POWERSHELL_STDERR_BARRIER_LABEL = "stderr";
export const POWERSHELL_ENV_ACK_LABEL = "env-ok";

export const MAX_STARTUP_DIAGNOSTIC_BYTES = 16 * 1024;
const READY_MARKERS = { stdout: POWERSHELL_SESSION_READY_MARKER, stderr: POWERSHELL_SESSION_STDERR_READY_MARKER };

/** Both streams must signal readiness, in either order, even when a marker spans chunks. */
export class PowerShellReadiness {
	private readonly output: Record<"stdout" | "stderr", Buffer> = { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
	private readonly ready = { stdout: false, stderr: false };

	accept(stream: "stdout" | "stderr", data: Buffer): boolean {
		const previous = this.output[stream];
		const combined = previous.length ? Buffer.concat([previous, data]) : data;
		this.ready[stream] ||= combined.includes(READY_MARKERS[stream]);
		this.output[stream] =
			combined.length > MAX_STARTUP_DIAGNOSTIC_BYTES
				? Buffer.from(combined.subarray(-MAX_STARTUP_DIAGNOSTIC_BYTES))
				: combined;
		return this.ready.stdout && this.ready.stderr;
	}

	diagnostic(): string {
		const text = Buffer.concat([this.output.stdout, this.output.stderr]).toString("utf8").trim();
		return text ? `: ${text}` : "";
	}
}

const POWERSHELL_HEADLESS_ENVIRONMENT = {
	NO_COLOR: "1",
	POWERSHELL_DIAGNOSTICS_OPTOUT: "1",
	POWERSHELL_TELEMETRY_OPTOUT: "1",
	POWERSHELL_UPDATECHECK: "Off",
} as const;
const POWERSHELL_HEADLESS_ENVIRONMENT_NAMES = new Set(
	Object.keys(POWERSHELL_HEADLESS_ENVIRONMENT).map((name) => name.toLowerCase()),
);

/** Deterministic process-only settings for Pi's non-interactive PowerShell host. */
export function createPowerShellHostEnvironment(environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	const resolved: NodeJS.ProcessEnv = {};
	for (const [name, value] of Object.entries(environment)) {
		if (!POWERSHELL_HEADLESS_ENVIRONMENT_NAMES.has(name.toLowerCase())) resolved[name] = value;
	}
	return { ...resolved, ...POWERSHELL_HEADLESS_ENVIRONMENT };
}

/**
 * PowerShell 7 persistent REPL bootstrap. The stdout/stderr readiness markers let the process that
 * actually serves commands double as its own availability probe and prime both pipes. Command I/O
 * encoding remains owned by PowerShell and the invoked program; only Pi's base64 wire is UTF-8.
 */
export const POWERSHELL_BOOTSTRAP = [
	POWERSHELL_7_GUARD.trimEnd(),
	"$ProgressPreference = 'SilentlyContinue'",
	"$__pi_stdout = [System.IO.StreamWriter]::new([Console]::OpenStandardOutput(), [System.Text.UTF8Encoding]::new($false))",
	"$__pi_stdout.AutoFlush = $true",
	"[Console]::SetOut($__pi_stdout)",
	"$__pi_stderr = [System.IO.StreamWriter]::new([Console]::OpenStandardError(), [System.Text.UTF8Encoding]::new($false))",
	"$__pi_stderr.AutoFlush = $true",
	"[Console]::SetError($__pi_stderr)",
	"$null = Invoke-Expression \"Write-Output '__pi_warmup'\"",
	"[Console]::Error.Write(([char]30) + 'pi-shell-stderr-ready' + ([char]30) + ([char]10))",
	"[Console]::Error.Flush()",
	"[Console]::Out.Write(([char]30) + 'pi-shell-ready' + ([char]30))",
	"function global:__pi_complete_status([int]$Code) { $global:LASTEXITCODE = $Code }",
	"$__pi_in = [Console]::In",
	"while ($true) {",
	"\t$__pi_line = $__pi_in.ReadLine()",
	"\tif ($null -eq $__pi_line) { break }",
	"\t$__pi_sp = $__pi_line.IndexOf(' ')",
	"\tif ($__pi_sp -lt 1) { continue }",
	"\t$__pi_nonce = $__pi_line.Substring(0, $__pi_sp)",
	"\t$__pi_cmd = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($__pi_line.Substring($__pi_sp + 1)))",
	"\t$global:LASTEXITCODE = $null",
	"\t$__pi_thrown = $false",
	"\t$__pi_succeeded = $false",
	"\ttry { Invoke-Expression $__pi_cmd; $__pi_succeeded = $? } catch { $__pi_thrown = $true; $__pi_msg = ($_ | Out-String).TrimEnd(); if ($__pi_msg) { [Console]::Out.WriteLine($__pi_msg) } }",
	"\t$__pi_code = $global:LASTEXITCODE",
	"\tif ($null -eq $__pi_code) { $__pi_code = if ($__pi_succeeded) { 0 } else { 1 } }",
	"\tif ($__pi_thrown -and ($__pi_code -eq 0)) { $__pi_code = 1 }",
	`\t[Console]::Error.Write(('{0}{1}:${POWERSHELL_STDERR_BARRIER_LABEL}{0}{2}' -f [char]30, $__pi_nonce, [char]10))`,
	"\t[Console]::Error.Flush()",
	"\t$__pi_cwd = ''",
	"\ttry { $__pi_cwd = (Get-Location).Path } catch {}",
	"\t$__pi_cwd_len = [System.Text.Encoding]::UTF8.GetByteCount($__pi_cwd)",
	"\t[Console]::Out.Write([string]::Format([System.Globalization.CultureInfo]::InvariantCulture, '{0}{1}{2}:v1:{3}:{4}:{5}{1}', [object[]]@([char]10, [char]30, $__pi_nonce, $__pi_code, $__pi_cwd_len, $__pi_cwd)))",
	"}",
].join("\n");

function escapeSingleQuotesPowerShell(value: string): string {
	return value.replace(/'/g, "''");
}

/** One protocol line: `<nonce> <base64(utf8 command)>`. Base64 keeps arbitrary multi-line commands line-safe. */
export function buildPowerShellWire(
	command: string,
	nonce: string,
	cdTo: string | null,
	environmentPrelude?: string | null,
): string {
	const parts: string[] = [];
	if (environmentPrelude) parts.push(environmentPrelude);
	if (cdTo) parts.push(`Set-Location -LiteralPath '${escapeSingleQuotesPowerShell(cdTo)}' -ErrorAction Stop`);
	parts.push(command);
	return `${nonce} ${Buffer.from(parts.join("\n"), "utf8").toString("base64")}\n`;
}

/**
 * Emit PowerShell process environment updates followed by a per-nonce stderr acknowledgement marker
 * so host caching only advances if every assignment succeeded.
 */
export function buildPowerShellEnvironmentPrelude(
	current: NodeJS.ProcessEnv,
	desired: NodeJS.ProcessEnv,
	nonce: string,
): string | null {
	const currentByName = new Map(
		Object.entries(current)
			.filter((entry): entry is [string, string] => entry[1] !== undefined)
			.map(([name, value]) => [name.toLowerCase(), { name, value }]),
	);
	const desiredByName = new Map(
		Object.entries(desired)
			.filter((entry): entry is [string, string] => entry[1] !== undefined)
			.map(([name, value]) => [name.toLowerCase(), { name, value }]),
	);
	const setValues = [...desiredByName.entries()].flatMap(([identity, entry]) =>
		currentByName.get(identity)?.value === entry.value ? [] : [entry],
	);
	const removeNames = [...currentByName.entries()].flatMap(([identity, entry]) =>
		desiredByName.has(identity) ? [] : [entry.name],
	);
	if (setValues.length === 0 && removeNames.length === 0) return null;
	if (
		setValues.some((entry) => entry.name.includes("\0") || entry.value.includes("\0")) ||
		removeNames.some((name) => name.includes("\0"))
	) {
		throw new Error("Shell environment cannot contain NUL bytes.");
	}
	const encoded = Buffer.from(JSON.stringify({ setValues, removeNames }), "utf8").toString("base64");
	return [
		`$__pi_env_doc = [System.Text.Json.JsonDocument]::Parse([System.Convert]::FromBase64String('${encoded}'))`,
		"try {",
		"\t$__pi_env_root = $__pi_env_doc.RootElement",
		"\tforeach ($__pi_env_item in $__pi_env_root.GetProperty('setValues').EnumerateArray()) { [System.Environment]::SetEnvironmentVariable($__pi_env_item.GetProperty('name').GetString(), $__pi_env_item.GetProperty('value').GetString(), 'Process') }",
		"\tforeach ($__pi_env_item in $__pi_env_root.GetProperty('removeNames').EnumerateArray()) { [System.Environment]::SetEnvironmentVariable($__pi_env_item.GetString(), [NullString]::Value, 'Process') }",
		"\t$__pi_env_actual = [System.Environment]::GetEnvironmentVariables('Process')",
		"\t$__pi_env_map = [System.Collections.Generic.Dictionary[string,string]]::new([System.StringComparer]::OrdinalIgnoreCase)",
		"\tforeach ($__pi_env_entry in $__pi_env_actual.GetEnumerator()) { $__pi_env_map[[string]$__pi_env_entry.Key] = [string]$__pi_env_entry.Value }",
		"\tforeach ($__pi_env_item in $__pi_env_root.GetProperty('setValues').EnumerateArray()) { $__pi_env_k = $__pi_env_item.GetProperty('name').GetString(); $__pi_env_v = $__pi_env_item.GetProperty('value').GetString(); if (-not $__pi_env_map.ContainsKey($__pi_env_k) -or ($__pi_env_map[$__pi_env_k] -cne $__pi_env_v)) { throw \"Failed to apply environment variable '$__pi_env_k'.\" } }",
		"\tforeach ($__pi_env_item in $__pi_env_root.GetProperty('removeNames').EnumerateArray()) { $__pi_env_k = $__pi_env_item.GetString(); if ($__pi_env_map.ContainsKey($__pi_env_k)) { throw \"Failed to remove environment variable '$__pi_env_k'.\" } }",
		"} finally {",
		"\t$__pi_env_doc.Dispose()",
		"\tRemove-Variable -Name __pi_env_doc,__pi_env_root,__pi_env_item,__pi_env_actual,__pi_env_map,__pi_env_entry,__pi_env_k,__pi_env_v -ErrorAction SilentlyContinue",
		"}",
		`[Console]::Error.Write(('{0}${nonce}:${POWERSHELL_ENV_ACK_LABEL}{0}{1}' -f [char]30, [char]10))`,
		"[Console]::Error.Flush()",
	].join("\n");
}

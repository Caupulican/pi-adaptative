/** Private Windows state is granted to the process token's SID and verified against the actual access rules. */
import { spawnSync } from "node:child_process";
import { join } from "node:path";

const POWERSHELL = join(
	process.env.SystemRoot ?? "C:\\Windows",
	"System32",
	"WindowsPowerShell",
	"v1.0",
	"powershell.exe",
);

// Windows PowerShell exposes the native .NET security descriptor APIs. Keep the script constant and the
// literal path out of the command line. One process applies a protected grant and reads it back by SID.
const ACCESS_RULES = [
	"$ErrorActionPreference = 'Stop'",
	"$path = $env:PI_ACL_TARGET",
	"$mode = $env:PI_ACL_MODE",
	"$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User",
	"$attributes = [IO.File]::GetAttributes($path)",
	"if ($attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Invalid private path' }",
	"$directory = [bool]($attributes -band [IO.FileAttributes]::Directory)",
	"if ($mode -ne 'check') {",
	"  if ($directory -ne ($mode -eq 'directory')) { throw 'Wrong private path kind' }",
	"  $acl = if ($directory) { [Security.AccessControl.DirectorySecurity]::new() } else { [Security.AccessControl.FileSecurity]::new() }",
	"  $inherit = if ($directory) { 'ContainerInherit, ObjectInherit' } else { 'None' }",
	"  $acl.SetAccessRuleProtection($true, $false)",
	"  $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid, 'FullControl', $inherit, 'None', 'Allow'))",
	"  if ($directory) { [IO.Directory]::SetAccessControl($path, $acl) } else { [IO.File]::SetAccessControl($path, $acl) }",
	"}",
	"$acl = if ($directory) { [IO.Directory]::GetAccessControl($path) } else { [IO.File]::GetAccessControl($path) }",
	"$descriptor = [Security.AccessControl.RawSecurityDescriptor]::new($acl.GetSecurityDescriptorBinaryForm(), 0)",
	"$sid.Value",
	"foreach ($entry in $descriptor.DiscretionaryAcl) {",
	"  [string]$entry.AceType + ' ' + $entry.SecurityIdentifier.Value",
	"}",
].join("\n");

function enforcePrivateAccess(path: string, mode: "check" | "file" | "directory"): void {
	const result = spawnSync(POWERSHELL, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", ACCESS_RULES], {
		encoding: "utf8",
		env: { ...process.env, PI_ACL_TARGET: path, PI_ACL_MODE: mode },
		timeout: 5000,
		windowsHide: true,
		stdio: ["ignore", "pipe", "pipe"],
	});
	if (result.error || result.status !== 0) throw new Error(`Windows could not check private access to ${path}.`);
	const [user, ...entries] = result.stdout.trim().split(/\r?\n/);
	if (!user || !/^S-\d+(?:-\d+)+$/.test(user) || !entries.includes(`AccessAllowed ${user}`))
		throw new Error(`No current-account grant could be verified for ${path}.`);
	for (const entry of entries) {
		if (/^AccessDenied S-\d+(?:-\d+)+$/.test(entry)) continue;
		if (entry !== `AccessAllowed ${user}`) throw new Error(`${path} grants access to another principal.`);
	}
}

/** Existing paths are checked without changing their access list. */
export function assertWindowsCurrentUserOnly(path: string): void {
	enforcePrivateAccess(path, "check");
}

/** Set a protected grant. Newly created children of a private directory inherit that grant. */
export function restrictWindowsToCurrentUser(path: string, directory: boolean): void {
	enforcePrivateAccess(path, directory ? "directory" : "file");
}

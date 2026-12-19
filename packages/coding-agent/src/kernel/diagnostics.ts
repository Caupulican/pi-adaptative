/** Resource loading diagnostics and first-wins name collisions. */

export interface ResourceCollision {
	resourceType: "extension" | "skill" | "prompt" | "theme";
	name: string; // skill name, command/tool/flag name, prompt name, theme name
	winnerPath: string;
	loserPath: string;
	winnerSource?: string; // e.g., "npm:foo", "git:...", "local"
	loserSource?: string;
}

export interface ResourceDiagnostic {
	type: "warning" | "error" | "collision";
	message: string;
	path?: string;
	collision?: ResourceCollision;
}

/** Keep the first definition and identify both sources on every later collision. */
export function admitNamedResource<T extends { name?: string; filePath?: string; sourcePath?: string }>(
	resourceType: "skill" | "prompt" | "theme",
	winners: Map<string, T>,
	resource: T,
	diagnostics: ResourceDiagnostic[],
): boolean {
	const name = resource.name ?? "unnamed";
	const existing = winners.get(name);
	if (!existing) {
		winners.set(name, resource);
		return true;
	}
	const path = resourceType === "theme" ? resource.sourcePath : resource.filePath;
	const winnerPath = resourceType === "theme" ? existing.sourcePath : existing.filePath;
	diagnostics.push({
		type: "collision",
		message: `name "${resourceType === "prompt" ? "/" : ""}${name}" collision`,
		path,
		collision: { resourceType, name, winnerPath: winnerPath ?? "<builtin>", loserPath: path ?? "<builtin>" },
	});
	return false;
}

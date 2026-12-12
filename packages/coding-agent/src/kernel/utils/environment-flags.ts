/** Launch flags have a narrower vocabulary than tool switches and npm configuration. */
export function isTruthyEnvFlag(value: string | undefined): boolean {
	const flag = value?.toLowerCase();
	return flag === "1" || flag === "true" || flag === "yes";
}

export function isEnabledSwitch(value: string | undefined): boolean {
	const flag = value?.trim();
	return flag?.toLowerCase() === "on" || isTruthyEnvFlag(flag);
}

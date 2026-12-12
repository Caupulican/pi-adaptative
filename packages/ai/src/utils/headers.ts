export function hasAuthorizationHeader(...headerSources: (Record<string, string> | undefined)[]): boolean {
	return headerSources.some((headers) =>
		Object.entries(headers ?? {}).some(
			([name, value]) => name.toLowerCase() === "authorization" && value.trim().length > 0,
		),
	);
}

export function headersToRecord(headers: Headers): Record<string, string> {
	const result: Record<string, string> = {};
	for (const [key, value] of headers.entries()) {
		result[key] = value;
	}
	return result;
}

/** Retain the most recently recorded keys, refreshing a key's position whenever it is written. */
export function rememberBoundedValue<T>(map: Map<string, T>, key: string, value: T, maxSize: number): void {
	map.delete(key);
	map.set(key, value);
	if (map.size > maxSize) map.delete(map.keys().next().value!);
}

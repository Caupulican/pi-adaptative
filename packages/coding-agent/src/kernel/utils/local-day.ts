/** Host-local day shared by prompt caching, fleet spend and session statistics. */
export function localDayKey(now: Date): string {
	const month = String(now.getMonth() + 1).padStart(2, "0");
	const day = String(now.getDate()).padStart(2, "0");
	return `${now.getFullYear()}-${month}-${day}`;
}

/** Construct the next local date directly so a clock change at midnight cannot shift tomorrow's hour. */
export function nextLocalMidnight(now: Date): Date {
	return new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
}

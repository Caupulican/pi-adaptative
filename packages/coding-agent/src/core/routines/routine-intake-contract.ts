/** The identity and owner-stated context of one intake creation. */
export interface RoutineIntakeOrigin {
	/** Digest of the session, source, source digest and grounded original offsets; repeat extraction meets the same key. */
	readonly key: string;
	readonly sourceId: string;
	/** Host-chosen timing defaults, not part of the identity. */
	readonly defaults?: readonly string[];
	/** The owner's stated end, not part of the identity. */
	readonly endCondition?: string;
}

/** An extracted request that could not be compiled and must be reported to its owner. */
export interface RoutineIntakeDrop {
	readonly key: string;
	readonly sourceId: string;
	readonly excerpt: string;
	readonly reason: string;
}

/** A decided request retained until its notice reaches the owner's transcript. */
export interface RoutineIntakeNoticeRecord {
	readonly key: string;
	readonly sourceId: string;
	/** The owner's words for the work, bounded for display. */
	readonly prompt: string;
	/** Timing parts the host chose, told with a creation. */
	readonly defaults?: readonly string[];
	readonly outcome:
		| {
				readonly kind: "created";
				readonly routineId: string;
				readonly cadence: string;
				readonly wakeSession?: true;
				readonly recipient?: "bot" | "team" | "unknown";
				readonly recipientId?: string;
		  }
		| { readonly kind: "refused" | "dropped"; readonly reason: string };
}

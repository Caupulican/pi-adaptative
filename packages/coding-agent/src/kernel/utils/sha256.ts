/** SHA-256 digests for byte sequences, insertion-ordered JSON and domain-separated keys. */
import { createHash } from "node:crypto";

function sha256(value: string | Uint8Array) {
	return createHash("sha256").update(value);
}

/** Strings use UTF-8. A byte view contributes just its selected bytes. */
export function sha256Hex(value: string | Uint8Array): string {
	return sha256(value).digest("hex");
}

export function sha256Base64Url(value: string | Uint8Array): string {
	return sha256(value).digest("base64url");
}

/** Read a big-endian prefix that fits in an exact JavaScript integer. */
export function sha256Prefix(value: string, bytes: 4 | 6): number {
	return sha256(value).digest().readUIntBE(0, bytes);
}

/** The stored formats using this digest depend on insertion order, including the order of object keys. */
export function sha256Json(value: unknown): string {
	return sha256Hex(JSON.stringify(value));
}

/** Domain-separated identities use a NUL before each field, with no trailing separator. */
export function domainSha256(domain: string, ...fields: (string | Uint8Array)[]): string {
	const hash = sha256(domain);
	for (const field of fields) hash.update("\0").update(field);
	return hash.digest("hex");
}

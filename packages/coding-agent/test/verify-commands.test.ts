import { expect, it, vi } from "vitest";
import { VERIFICATION_OVERFLOW_ID } from "../src/kernel/verification-obligations.ts";
import { handleVerifyCommand, type VerifyHost } from "../src/modes/interactive/verify-commands.ts";

function verifyHost(...ids: string[]) {
	return {
		getVerificationObligations: () => ids.map((id) => ({ id })),
		dismissVerificationObligations: vi.fn(async (targets: readonly string[], _note?: string) => [...targets]),
		showStatus: vi.fn(),
		showError: vi.fn(),
		showText: vi.fn(),
	} satisfies VerifyHost;
}

const acknowledge = `/verify dismiss ${VERIFICATION_OVERFLOW_ID}`;

it("explains how to acknowledge lost IDs on list, show and bulk dismissal", async () => {
	const host = verifyHost(VERIFICATION_OVERFLOW_ID);
	for (const command of ["/verify", `/verify show ${VERIFICATION_OVERFLOW_ID}`, "/verify dismiss all"]) {
		host.showText.mockClear();
		await handleVerifyCommand(host, command);
		expect(host.showText).toHaveBeenCalledWith(expect.stringContaining(acknowledge));
	}
	expect(host.dismissVerificationObligations).not.toHaveBeenCalled();
	expect(host.showError).not.toHaveBeenCalled();
	expect(host.showStatus).not.toHaveBeenCalled();
});

it("keeps bulk dismissal and explicit overflow acknowledgment separate", async () => {
	const host = verifyHost("first", VERIFICATION_OVERFLOW_ID, "second");
	await handleVerifyCommand(host, "/verify dismiss all offline");
	expect(host.dismissVerificationObligations).toHaveBeenCalledWith(["first", "second"], "offline");
	expect(host.showText).toHaveBeenCalledWith(expect.stringContaining(acknowledge));

	await handleVerifyCommand(host, `${acknowledge} reviewed the log`);
	expect(host.dismissVerificationObligations).toHaveBeenLastCalledWith([VERIFICATION_OVERFLOW_ID], "reviewed the log");
	expect(host.dismissVerificationObligations).toHaveBeenCalledTimes(2);
});

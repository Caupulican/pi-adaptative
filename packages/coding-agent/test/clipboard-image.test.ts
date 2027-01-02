import { beforeEach, expect, it, vi } from "vitest";
import { readClipboardImage } from "../src/utils/clipboard-image.ts";

const ports = vi.hoisted(() => ({
	spawn: vi.fn(),
	native: vi.fn(),
	photon: vi.fn(),
	read: vi.fn(),
	unlink: vi.fn(),
}));

vi.mock("child_process", () => ({ spawnSync: ports.spawn }));
vi.mock("node:os", () => ({ release: () => "Linux" }));
vi.mock("fs", () => ({ readFileSync: ports.read, unlinkSync: ports.unlink }));
vi.mock("../src/core/storage/runtime-config.ts", () => ({ getAgentDir: () => "/agent" }));
vi.mock("../src/utils/work-directory.ts", () => ({ getProcessWorkRun: () => ({ path: "/clipboard" }) }));
vi.mock("../src/utils/clipboard-native.ts", () => ({
	clipboard: { hasImage: () => true, getImageBinary: ports.native },
}));
vi.mock("../src/utils/photon.ts", () => ({ loadPhoton: ports.photon }));

const wayland = { platform: "linux", env: { WAYLAND_DISPLAY: "wayland-0" } } as const;
const data = Buffer.from([0, 255, 10]);
const output = (stdout: string | Buffer, status = 0) => ({ stdout, status });
const xclip = (type: string) => ["-selection", "clipboard", "-t", type, "-o"];
const limits = (timeout: number) => expect.objectContaining({ timeout, maxBuffer: 50 * 1024 * 1024 });

beforeEach(() => {
	vi.resetAllMocks();
	ports.spawn.mockReturnValue(output("", 1));
	ports.native.mockResolvedValue([1, 2]);
});

it("requests the original preferred Wayland type and returns normalized MIME with unmodified binary data", async () => {
	const type = "IMAGE/PNG; profile=RGB";
	ports.spawn.mockReturnValueOnce(output(`image/jpeg\r\n  ${type}  \r\n`)).mockReturnValueOnce(output(data));
	await expect(readClipboardImage(wayland)).resolves.toEqual({ mimeType: "image/png", bytes: data });
	expect(ports.spawn.mock.calls).toEqual([
		["wl-paste", ["--list-types"], limits(1000)],
		["wl-paste", ["--type", type, "--no-newline"], limits(3000)],
	]);
});

it("leaves Wayland after one empty read and retries an advertised Xclip type in the fallback list", async () => {
	ports.spawn
		.mockReturnValueOnce(output("image/png\nimage/jpeg"))
		.mockReturnValueOnce(output(""))
		.mockReturnValueOnce(output("text/plain\nimage/jpeg"))
		.mockReturnValueOnce({ ...output(data), error: new Error("timeout") })
		.mockReturnValueOnce(output(data, 1))
		.mockReturnValueOnce(output(data));
	await expect(readClipboardImage(wayland)).resolves.toEqual({ mimeType: "image/jpeg", bytes: data });
	expect(ports.spawn.mock.calls.slice(2)).toEqual([
		["xclip", xclip("TARGETS"), limits(1000)],
		["xclip", xclip("image/jpeg"), limits(3000)],
		["xclip", xclip("image/png"), limits(3000)],
		["xclip", xclip("image/jpeg"), limits(3000)],
	]);
});

it("tries every supported Xclip target when discovery fails and skips native clipboard on Wayland", async () => {
	await expect(readClipboardImage(wayland)).resolves.toBeNull();
	expect(ports.spawn.mock.calls.map(([command, args]) => [command, args])).toEqual([
		["wl-paste", ["--list-types"]],
		...["TARGETS", "image/png", "image/jpeg", "image/webp", "image/gif"].map((type) => ["xclip", xclip(type)]),
	]);
	expect(ports.native).not.toHaveBeenCalled();
});

it("converts an unsupported advertised image once and frees the decoder", async () => {
	ports.spawn.mockReturnValueOnce(output("image/bmp")).mockReturnValueOnce(output(data));
	const free = vi.fn();
	const decode = vi.fn(() => ({ get_bytes: () => Uint8Array.of(42), free }));
	ports.photon.mockResolvedValue({ PhotonImage: { new_from_byteslice: decode } });
	await expect(readClipboardImage(wayland)).resolves.toEqual({ mimeType: "image/png", bytes: Uint8Array.of(42) });
	expect(decode).toHaveBeenCalledExactlyOnceWith(data);
	expect(free).toHaveBeenCalledOnce();
});

it("falls back to Windows on WSL after Linux readers fail and cleans up the same temporary image", async () => {
	ports.spawn.mockImplementation((command) => {
		if (command === "wslpath") return output("C:\\clip.png\r\n");
		if (command === "powershell.exe") return output("ok\r\n");
		return output("", 1);
	});
	ports.read.mockReturnValue(data);
	await expect(readClipboardImage({ platform: "linux", env: { WSL_DISTRO_NAME: "fixture" } })).resolves.toEqual({
		mimeType: "image/png",
		bytes: new Uint8Array(data),
	});
	expect(ports.spawn.mock.calls.slice(0, -2).map(([command]) => command)).toEqual([
		"wl-paste",
		...Array(5).fill("xclip"),
	]);
	const path = ports.read.mock.calls[0][0];
	expect(ports.spawn.mock.calls.slice(-2)).toEqual([
		["wslpath", ["-w", path], limits(1000)],
		["powershell.exe", ["-NoProfile", "-Command", expect.stringContaining("C:\\clip.png")], limits(5000)],
	]);
	expect(ports.unlink).toHaveBeenCalledExactlyOnceWith(path);
	expect(ports.native).not.toHaveBeenCalled();
});

it.each(["linux", "win32", "darwin"] as const)(
	"uses the native reader directly on %s without Wayland or WSL",
	async (platform) => {
		await expect(readClipboardImage({ platform, env: {} })).resolves.toEqual({
			mimeType: "image/png",
			bytes: Uint8Array.of(1, 2),
		});
		expect(ports.spawn).not.toHaveBeenCalled();
	},
);

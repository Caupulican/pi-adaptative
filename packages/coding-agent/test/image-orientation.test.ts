import { expect, it, vi } from "vitest";
import { convertToPng } from "../src/utils/image-convert.ts";
import { resizeImageInProcess } from "../src/utils/image-resize-core.ts";

const load = vi.hoisted(() => vi.fn());
vi.mock("../src/utils/photon.ts", () => ({ loadPhoton: load }));

// A JPEG APP1 segment with one little-endian TIFF orientation entry.
function oriented(orientation: number) {
	return Buffer.from(`ffd8ffe1001e45786966000049492a0008000000010012010300010000000${orientation}000000`, "hex");
}

it("releases a raw image when orientation throws in either consumer", async () => {
	const free = vi.fn();
	load.mockResolvedValue({
		PhotonImage: { new_from_byteslice: () => ({ free }) },
		fliph: () => {
			throw new Error("flip failed");
		},
	});
	const bytes = oriented(2);
	expect(await convertToPng(bytes.toString("base64"), "image/jpeg")).toBeNull();
	expect(free).toHaveBeenCalledTimes(1);
	expect(await resizeImageInProcess(bytes, "image/jpeg")).toBeNull();
	expect(free).toHaveBeenCalledTimes(2);
});

it.each([
	[5, [1, 3, 5, 2, 4, 6]],
	[7, [6, 4, 2, 5, 3, 1]],
] as const)("transposes EXIF %i once and releases both images", async (orientation, expected) => {
	const raw = vi.fn();
	const rotated = vi.fn();
	class PhotonImage {
		readonly pixels: Uint8Array;
		constructor(pixels: Uint8Array) {
			this.pixels = pixels;
		}
		static new_from_byteslice() {
			return {
				get_width: () => 2,
				get_height: () => 3,
				get_raw_pixels: () => Uint8Array.from([1, 2, 3, 4, 5, 6].flatMap((n) => [n, 0, 0, 255])),
				free: raw,
			};
		}
		get_bytes() {
			return this.pixels.filter((_, i) => i % 4 === 0);
		}
		free = rotated;
	}
	load.mockResolvedValue({ PhotonImage });
	const png = await convertToPng(oriented(orientation).toString("base64"), "image/jpeg");
	expect(png?.data).toBe(Buffer.from(expected).toString("base64"));
	expect(raw).toHaveBeenCalledOnce();
	expect(rotated).toHaveBeenCalledOnce();
});

import { join } from "node:path";
import { expect, it } from "vitest";
import { VirtualFileSystem, type VirtualWindowsAcl } from "./fixtures/harness/virtual-io.ts";

const privateAcl: VirtualWindowsAcl = { principal: "HOST\\owner", flags: "(OI)(CI)", perm: "(F)" };

it("retains private staging inheritance through an atomic replacement", () => {
	const io = new VirtualFileSystem();
	const staging = join(io.cwd, "private-staging");
	const destination = join(io.cwd, "config.json");
	io.mkdirSync(staging);
	io.setWindowsAcl(staging, privateAcl);
	io.seed(destination, "old");
	const temporary = join(staging, "config.tmp");
	io.seed(temporary, "new");
	const acl = io.readWindowsAcl(temporary);
	expect(acl).toEqual({ principal: "HOST\\owner", flags: "", perm: "(F)", inherited: true });
	io.renameSync(temporary, destination);
	expect(io.readWindowsAcl(destination)).toEqual(acl);
	expect(io.readFileSync(destination, "utf8")).toBe("new");
});

it("does not transfer the old destination grant to a replacement or a recreated name", () => {
	const io = new VirtualFileSystem();
	const destination = join(io.cwd, "private.json");
	const replacement = join(io.cwd, "public.tmp");
	io.seed(destination, "old");
	io.setWindowsAcl(destination, { principal: "HOST\\owner", flags: "", perm: "(F)" });
	io.seed(replacement, "new");
	io.renameSync(replacement, destination);
	expect(io.readWindowsAcl(destination).principal).toBe("BUILTIN\\Users");
	io.setWindowsAcl(destination, { principal: "HOST\\owner", flags: "", perm: "(F)" });
	io.unlinkSync(destination);
	io.seed(destination, "recreated");
	expect(io.readWindowsAcl(destination).principal).toBe("BUILTIN\\Users");
});

it("shares explicit grants through hard links and retains them after a parent changes", () => {
	const io = new VirtualFileSystem();
	const file = join(io.cwd, "original");
	const linked = join(io.cwd, "linked");
	io.seed(file, "value");
	io.linkSync(file, linked);
	io.setWindowsAcl(linked, { principal: "HOST\\different", flags: "", perm: "(R)" });
	io.setWindowsAcl(io.cwd, privateAcl);
	expect(io.readWindowsAcl(file)).toEqual(io.readWindowsAcl(linked));
	expect(io.readWindowsAcl(file)).toEqual({
		principal: "HOST\\different",
		flags: "",
		perm: "(R)",
		inherited: false,
	});
});

it("propagates a narrowed directory grant only through inheriting descendants", () => {
	const io = new VirtualFileSystem();
	const inherited = join(io.cwd, "nested", "inherited");
	const explicit = join(io.cwd, "nested", "explicit");
	io.seed(inherited, "value");
	io.seed(explicit, "value");
	io.setWindowsAcl(explicit, { principal: "HOST\\different", flags: "", perm: "(R)" });
	io.setWindowsAcl(io.cwd, privateAcl);
	expect(io.readWindowsAcl(inherited)).toEqual({
		principal: "HOST\\owner",
		flags: "",
		perm: "(F)",
		inherited: true,
	});
	expect(io.readWindowsAcl(explicit).principal).toBe("HOST\\different");
});

it("does not invent a broad grant when a parent has no inheritable entry", () => {
	const io = new VirtualFileSystem();
	io.setWindowsAcl(io.cwd, { principal: "HOST\\owner", flags: "", perm: "(F)" });
	const child = join(io.cwd, "ungranted");
	io.seed(child, "value");
	expect(io.readWindowsAcl(child)).toEqual({ principal: "", flags: "", perm: "", inherited: true });
});

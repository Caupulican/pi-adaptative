/** Reuses child output only while its width and render revision still match. */

import type { Component } from "./tui.ts";

export class RenderRevision {
	private keys: readonly unknown[] = [];
	private revision = 0;

	read(keys: readonly unknown[]): number {
		if (keys.length !== this.keys.length || keys.some((key, index) => !Object.is(key, this.keys[index]))) {
			this.keys = keys;
			this.revision++;
		}
		return this.revision;
	}

	invalidate(): void {
		this.keys = [];
		this.revision++;
	}
}

type ChildOutput = { width: number; revision: number; lines: readonly string[] };

export class ContainerRenderCache {
	private outputs = new WeakMap<Component, ChildOutput>();
	private readonly revision = new RenderRevision();
	private joined?: { width: number; revision: number; lines: string[] };

	readRevision(children: readonly Component[], ...surface: unknown[]): number | undefined {
		const keys = surface;
		for (const child of children) {
			const revision = child.renderRevision;
			if (revision === undefined) {
				this.revision.invalidate();
				return undefined;
			}
			keys.push(child, revision);
		}
		return this.revision.read(keys);
	}

	invalidate(): void {
		this.outputs = new WeakMap();
		this.joined = undefined;
		this.revision.invalidate();
	}

	render(children: readonly Component[], width: number): string[] {
		const revision = this.readRevision(children);
		if (revision !== undefined && this.joined?.width === width && this.joined.revision === revision) {
			return this.joined.lines.slice();
		}
		const lines: string[] = [];
		let stable = revision !== undefined;
		for (const child of children) {
			const before = child.renderRevision;
			const previous = this.outputs.get(child);
			if (before !== undefined && previous?.width === width && previous.revision === before) {
				for (const line of previous.lines) lines.push(line);
				continue;
			}
			const rendered = child.render(width);
			const after = child.renderRevision;
			// An adapter can discover state during paint. Only a revision stable throughout paint is cacheable.
			if (before !== undefined && before === after)
				this.outputs.set(child, { width, revision: before, lines: rendered.slice() });
			else {
				this.outputs.delete(child);
				stable = false;
			}
			for (const line of rendered) lines.push(line);
		}
		this.joined = stable && revision !== undefined ? { width, revision, lines } : undefined;
		return this.joined ? lines.slice() : lines;
	}
}

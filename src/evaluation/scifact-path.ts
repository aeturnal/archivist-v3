import { lstatSync, realpathSync } from "node:fs";
import { relative, resolve } from "node:path";

export function canonicalNearestPath(path: string): string {
	const resolved = resolve(path);
	let ancestor = resolved;
	for (;;) {
		try {
			lstatSync(ancestor);
			return resolve(realpathSync(ancestor), relative(ancestor, resolved));
		} catch (error) {
			if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
			const parent = resolve(ancestor, "..");
			if (parent === ancestor) throw error;
			ancestor = parent;
		}
	}
}

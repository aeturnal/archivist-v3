import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { onTestFinished } from "vitest";
import { createFingerprint } from "../src/config/fingerprint.js";
import { createLayout, type ArchivistLayout } from "../src/config/layout.js";
import type { IndexFingerprint } from "../src/domain/contracts.js";

export async function temporaryDirectory(
	prefix = "archivist-",
	parent = tmpdir(),
): Promise<string> {
	const directory = await mkdtemp(join(parent, prefix));
	onTestFinished(() => rm(directory, { recursive: true, force: true }));
	return directory;
}

export async function temporaryLayout(): Promise<
	ArchivistLayout & { readonly fingerprint: IndexFingerprint }
> {
	const layout = await createLayout(await temporaryDirectory());
	return Object.assign(layout, { fingerprint: createFingerprint() });
}

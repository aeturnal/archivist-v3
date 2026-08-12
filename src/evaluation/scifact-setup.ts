import { resolve } from "node:path";
import type { ArchivistContainer } from "../app/container.js";
import { canonicalNearestPath } from "./scifact-path.js";
import {
	assertSameFingerprint,
	createLayer2Fingerprint,
} from "../config/fingerprint.js";
import { resolveHome } from "../config/layout.js";
import type {
	ReadyDocumentVersion,
	VersionId,
} from "../domain/contracts.js";
import type { SciFactCorpusSource } from "./scifact-source.js";

export interface SciFactCorpusMatch {
	readonly missingPaths: readonly string[];
	readonly sourceIdByVersionId: ReadonlyMap<VersionId, string>;
}

export function assertDedicatedEvaluationHome(
	home: string,
	env?: NodeJS.ProcessEnv,
): string {
	const resolvedHome = canonicalNearestPath(home);
	if (resolvedHome === canonicalNearestPath(resolveHome({})) || resolvedHome === canonicalNearestPath(resolveHome(env ?? process.env))) {
		throw new Error("SciFact evaluation requires a dedicated Archivist home.");
	}
	return resolvedHome;
}

export function matchSciFactCorpus(
	source: SciFactCorpusSource,
	active: readonly ReadyDocumentVersion[],
	requireComplete: boolean,
): SciFactCorpusMatch {
	const documentsByName = new Map(source.documents.map((document) => [
		document.normalizedName,
		document,
	]));
	const documentsByContentHash = new Map(source.documents.map((document) => [
		document.contentHash,
		document,
	]));
	const matchedNames = new Set<string>();
	const sourceIdByVersionId = new Map<VersionId, string>();
	const expectedIndexFingerprint = createLayer2Fingerprint().value;

	for (const version of active) {
		if (version.indexFingerprint !== expectedIndexFingerprint) {
			throw new Error(`SciFact corpus has a stale active-version fingerprint: ${version.normalizedName}.`);
		}
		const document = documentsByName.get(version.normalizedName);
		if (document === undefined) {
			if (documentsByContentHash.has(version.contentHash)) {
				throw new Error(`SciFact content hash has a conflicting active name: ${version.normalizedName}.`);
			}
			throw new Error(`SciFact corpus has an unrelated active document: ${version.normalizedName}.`);
		}
		if (document.contentHash !== version.contentHash) {
			throw new Error(`SciFact corpus has conflicting content for: ${version.normalizedName}.`);
		}
		if (matchedNames.has(document.normalizedName)) {
			throw new Error(`SciFact corpus has duplicate active document: ${version.normalizedName}.`);
		}
		matchedNames.add(document.normalizedName);
		sourceIdByVersionId.set(version.versionId, document.sourceId);
	}

	const missingPaths = source.documents
		.filter((document) => !matchedNames.has(document.normalizedName))
		.map((document) => document.absolutePath);
	if (requireComplete && missingPaths.length > 0) {
		throw new Error("SciFact corpus is incomplete.");
	}
	return { missingPaths, sourceIdByVersionId };
}

export async function setupSciFactCorpus(input: {
	readonly source: SciFactCorpusSource;
	readonly app: Pick<ArchivistContainer, "registry" | "imports">;
	readonly home: string;
	readonly env?: NodeJS.ProcessEnv;
	readonly confirmProviderCost: boolean;
}): Promise<{ readonly missingBefore: number; readonly activeAfter: number }> {
	assertDedicatedEvaluationHome(input.home, input.env);
	const activeBefore = await input.app.registry.listManagedActiveVersions();
	const match = matchSciFactCorpus(input.source, activeBefore, false);
	assertSameFingerprint(await input.app.registry.readFingerprint(), createLayer2Fingerprint());
	const missingBefore = match.missingPaths.length;

	if (!input.confirmProviderCost) {
		return { missingBefore, activeAfter: activeBefore.length };
	}

	const missingPaths = new Set(match.missingPaths);
	for (const batch of input.source.batches) {
		const missingBatch = batch.filter((path) => missingPaths.has(path));
		if (missingBatch.length === 0) continue;
		const report = await input.app.imports.import({
			paths: missingBatch,
			confirmReplacement: false,
			confirmBatch: true,
		});
		if (report.items.some((item) => item.outcome !== "imported" && item.outcome !== "skipped")) {
			throw new Error("SciFact import did not complete.");
		}
	}

	const activeAfter = await input.app.registry.listManagedActiveVersions();
	matchSciFactCorpus(input.source, activeAfter, true);
	return { missingBefore, activeAfter: activeAfter.length };
}

import { createHash } from "node:crypto";
import { mkdir, readFile, symlink } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import type { ArchivistContainer } from "../../src/app/container.js";
import { createLayer2Fingerprint } from "../../src/config/fingerprint.js";
import { resolveHome } from "../../src/config/layout.js";
import type { ImportReport } from "../../src/documents/import-service.js";
import type {
	ImportRequest,
	ReadyDocumentVersion,
} from "../../src/domain/contracts.js";
import type { SciFactCorpusSource } from "../../src/evaluation/scifact-source.js";
import {
	assertDedicatedEvaluationHome,
	matchSciFactCorpus,
	setupSciFactCorpus,
} from "../../src/evaluation/scifact-setup.js";
import { makeOfflineContainer, temporaryDirectory, writeFixture } from "../helpers.js";

function readyVersion(
	versionId: string,
	normalizedName: string,
	contentHash: string,
): ReadyDocumentVersion {
	return {
		batchLabel: "Fixture",
		documentId: `document-${versionId}`,
		versionId,
		mnemonic: `mnemonic-${versionId}`,
		normalizedName,
		displayName: normalizedName,
		contentHash,
		mediaType: "text/markdown",
		expectedChunkCount: 1,
		indexFingerprint: createLayer2Fingerprint().value,
		state: "ready",
		actualChunkCount: 1,
	};
}

async function sourceFixture(): Promise<SciFactCorpusSource> {
	const root = await temporaryDirectory("scifact-setup-");
	const firstPath = await writeFixture(root, "corpus/1.md", "First fixture document.\n");
	const secondPath = await writeFixture(root, "corpus/2.md", "Second fixture document.\n");
	return {
		root,
		documents: [
			{ sourceId: "1", normalizedName: "1.md", absolutePath: firstPath, contentHash: "hash-one" },
			{ sourceId: "2", normalizedName: "2.md", absolutePath: secondPath, contentHash: "hash-two" },
		],
		batches: [[secondPath, firstPath]],
		manifestSha256: "manifest-hash",
	};
}

function dedicatedHome(source: SciFactCorpusSource): string {
	return join(source.root, "evaluation-home");
}

function fakeApp(
	source: SciFactCorpusSource,
	active: ReadyDocumentVersion[],
	options: {
		readonly fingerprint?: ReturnType<typeof createLayer2Fingerprint>;
		readonly importOutcome?: "imported" | "replacement_confirmation_required";
	} = {},
) {
	const importRequests: ImportRequest[] = [];
	let fingerprintReads = 0;
	const byPath = new Map(source.documents.map((document) => [document.absolutePath, document]));
	const app = {
		registry: {
			readFingerprint: async () => {
				fingerprintReads += 1;
				return options.fingerprint ?? createLayer2Fingerprint();
			},
			listManagedActiveVersions: async () => active,
		},
		imports: {
			import: async (request: ImportRequest): Promise<ImportReport> => {
				importRequests.push(request);
				if (options.importOutcome === "replacement_confirmation_required") {
					return {
						items: request.paths.map((path) => ({
							normalizedName: byPath.get(path)?.normalizedName ?? "unknown.md",
							mnemonic: "fixture-mnemonic",
							displayName: byPath.get(path)?.normalizedName ?? "unknown.md",
							previewRef: "2365ccd2-a328-4e7b-b437-4c72ad4fea5d",
							outcome: "replacement_confirmation_required" as const,
						})),
					};
				}
				for (const path of request.paths) {
					const document = byPath.get(path);
					if (document === undefined) throw new Error(`Unexpected import path: ${path}`);
					active.push(readyVersion(`version-${document.sourceId}`, document.normalizedName, document.contentHash));
				}
				return {
					items: request.paths.map((path) => ({
						normalizedName: byPath.get(path)?.normalizedName ?? "unknown.md",
						mnemonic: "fixture-mnemonic",
						outcome: "imported" as const,
					})),
				};
			},
		},
	};
	return {
		app: app as unknown as Pick<ArchivistContainer, "registry" | "imports">,
		importRequests,
		fingerprintReads: () => fingerprintReads,
	};
}

it("rejects the default and configured Archivist homes", async () => {
	const dedicatedHome = await temporaryDirectory("scifact-evaluation-");

	expect(() => assertDedicatedEvaluationHome(join(dedicatedHome, "evaluation"), {})).not.toThrow();
	expect(() => assertDedicatedEvaluationHome(join(dedicatedHome, "evaluation"), { ARCHIVIST_HOME: join(dedicatedHome, "archivist") })).not.toThrow();
	expect(() => assertDedicatedEvaluationHome(resolveHome({}), {})).toThrow();
	expect(() => assertDedicatedEvaluationHome(resolveHome({ ARCHIVIST_HOME: join(dedicatedHome, "archivist") }), { ARCHIVIST_HOME: join(dedicatedHome, "archivist") })).toThrow();
});

it("rejects symlink aliases of default and configured personal homes", async () => {
	const root = await temporaryDirectory("scifact-evaluation-");
	const defaultHome = join(root, "default"); const configuredHome = join(root, "configured");
	await Promise.all([mkdir(defaultHome), mkdir(configuredHome)]);
	const defaultAlias = join(root, "default-alias"); const configuredAlias = join(root, "configured-alias");
	await Promise.all([symlink(defaultHome, defaultAlias), symlink(configuredHome, configuredAlias)]);
	expect(() => assertDedicatedEvaluationHome(defaultAlias, { ARCHIVIST_HOME: defaultHome })).toThrow();
	expect(() => assertDedicatedEvaluationHome(configuredAlias, { ARCHIVIST_HOME: configuredHome })).toThrow();
});

it("matches ready versions by normalized name and content hash", async () => {
	const source = await sourceFixture();
	const first = readyVersion("version-one", "1.md", "hash-one");
	const second = readyVersion("version-two", "2.md", "hash-two");
	const active = [first];

	expect(matchSciFactCorpus(source, active, false)).toEqual({
		missingPaths: [source.documents[1]!.absolutePath],
		sourceIdByVersionId: new Map([["version-one", "1"]]),
	});
	expect(() => matchSciFactCorpus(source, active, true)).toThrow();
	expect(() => matchSciFactCorpus(source, [first, { ...first, versionId: "duplicate" }], false))
		.toThrow("SciFact corpus has duplicate active document: 1.md.");
	expect(() => matchSciFactCorpus(source, [readyVersion("unexpected", "unexpected.md", "hash-unexpected")], false))
		.toThrow("SciFact corpus has an unrelated active document: unexpected.md.");
	expect(matchSciFactCorpus(source, [first, second], true)).toEqual({
		missingPaths: [],
		sourceIdByVersionId: new Map([[first.versionId, "1"], [second.versionId, "2"]]),
	});
});

it("rejects ambiguous same-name imports before SciFact setup", async () => {
	const source = await sourceFixture();
	const contentHash = async (path: string) => createHash("sha256").update(await readFile(path)).digest("hex");
	const documents = await Promise.all(source.documents.map(async (document) => ({
		...document,
		contentHash: await contentHash(document.absolutePath),
	})));
	const fixtureSource = { ...source, documents };
	const app = await makeOfflineContainer();
	const original = fixtureSource.documents[0]!;
	const imported = await writeFixture(app.layout.home, "fixture/1.md", await readFile(original.absolutePath, "utf8"));
	const alias = await writeFixture(app.layout.home, "fixture/other/1.md", "Different fixture document.\n");
	const seedReport = await app.imports.import({ paths: [imported, alias] });
	expect(seedReport.items.map((item) => item.outcome)).toEqual(["imported", "imported"]);
	expect(seedReport.items.map((item) => item.normalizedName)).toEqual(["1.md", "1.md"]);
	const sameNameActive = (await app.registry.listManagedActiveVersions())
		.filter((version) => version.normalizedName === "1.md");
	expect(sameNameActive).toHaveLength(2);
	expect(new Set(sameNameActive.map((version) => version.versionId)).size).toBe(2);
	const importSpy = vi.spyOn(app.imports, "import");

	await expect(setupSciFactCorpus({
		source: fixtureSource,
		app,
		home: dedicatedHome(source),
		env: {},
		confirmProviderCost: true,
	})).rejects.toThrow("SciFact corpus has conflicting content for: 1.md.");
	expect(importSpy).not.toHaveBeenCalled();
});

it("previews without provider cost and then resumes only missing prepared paths", async () => {
	const source = await sourceFixture();
	const active = [readyVersion("version-one", "1.md", "hash-one")];
	const { app, importRequests } = fakeApp(source, active);

	const preview = await setupSciFactCorpus({
		source,
		app,
		home: dedicatedHome(source),
		confirmProviderCost: false,
	});
	expect(preview).toEqual({ missingBefore: 1, activeAfter: 1 });
	expect(importRequests).toEqual([]);

	await expect(setupSciFactCorpus({
		source,
		app,
		home: dedicatedHome(source),
		confirmProviderCost: true,
	})).resolves.toEqual({
		missingBefore: 1,
		activeAfter: 2,
	});
	expect(importRequests).toEqual([{
		paths: [source.documents[1]!.absolutePath],
		confirmBatch: true,
	}]);

	await expect(setupSciFactCorpus({
		source,
		app,
		home: dedicatedHome(source),
		confirmProviderCost: true,
	})).resolves.toEqual({
		missingBefore: 0,
		activeAfter: 2,
	});
	expect(importRequests).toHaveLength(1);
});

it("rejects an import outcome other than imported or skipped without changing active documents", async () => {
	const source = await sourceFixture();
	const active: ReadyDocumentVersion[] = [];
	const { app } = fakeApp(source, active, { importOutcome: "replacement_confirmation_required" });

	await expect(setupSciFactCorpus({
		source,
		app,
		home: dedicatedHome(source),
		confirmProviderCost: true,
	})).rejects.toThrow("SciFact import did not complete.");
	expect(active).toEqual([]);
});

it("rejects a stale active-version fingerprint before importing", async () => {
	const source = await sourceFixture();
	const active = [{
		...readyVersion("version-one", "1.md", "hash-one"),
		indexFingerprint: "stale-fingerprint",
	}];
	const { app, importRequests } = fakeApp(source, active);

	await expect(setupSciFactCorpus({
		source,
		app,
		home: dedicatedHome(source),
		confirmProviderCost: true,
	})).rejects.toThrow();
	expect(importRequests).toEqual([]);
});

it("checks the current Layer 2 fingerprint before importing", async () => {
	const source = await sourceFixture();
	const { app, importRequests } = fakeApp(source, [], {
		fingerprint: { ...createLayer2Fingerprint(), value: "wrong-fingerprint" },
	});

	await expect(setupSciFactCorpus({
		source,
		app,
		home: dedicatedHome(source),
		confirmProviderCost: true,
	})).rejects.toThrow();
	expect(importRequests).toEqual([]);
});

it.each([
	["the default Archivist home", resolveHome({}), {}],
	["an injected configured Archivist home", "/tmp/scifact-configured-home", {
		ARCHIVIST_HOME: "/tmp/scifact-configured-home",
	}],
] as const)("rejects setup with %s before reading the fingerprint or importing", async (_label, home, env) => {
	const source = await sourceFixture();
	const { app, importRequests, fingerprintReads } = fakeApp(source, []);

	await expect(setupSciFactCorpus({
		source,
		app,
		home,
		env,
		confirmProviderCost: true,
	})).rejects.toThrow();
	expect(fingerprintReads()).toBe(0);
	expect(importRequests).toEqual([]);
});

it.each([
	["conflicting normalized name", [readyVersion("version-one", "1.md", "wrong-hash")]],
	["conflicting content hash", [readyVersion("version-one", "other.md", "hash-one")]],
	["unrelated active document", [readyVersion("version-one", "other.md", "other-hash")]],
] as const)("rejects a %s", async (_label, active) => {
	const source = await sourceFixture();
	const { app, importRequests } = fakeApp(source, [...active]);

	await expect(setupSciFactCorpus({
		source,
		app,
		home: dedicatedHome(source),
		confirmProviderCost: false,
	})).rejects.toThrow();
	expect(importRequests).toEqual([]);
});

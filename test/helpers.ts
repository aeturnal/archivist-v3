import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { onTestFinished } from "vitest";
import type { AgentToolResult } from "@earendil-works/pi-coding-agent";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import {
	createArchivistContainer,
	type ArchivistContainer,
} from "../src/app/container.js";
import { createFingerprint } from "../src/config/fingerprint.js";
import { createLayout, type ArchivistLayout } from "../src/config/layout.js";
import type {
	EmbeddingProvider,
	GroundedAnswer,
	IndexFingerprint,
} from "../src/domain/contracts.js";
import { ImportService } from "../src/documents/import-service.js";
import { ManagedSourceStore } from "../src/documents/managed-source.js";
import { DeterministicFakeEmbeddingProvider } from "../src/embeddings/fake.js";
import { AnswerPublicationService } from "../src/evidence/publication.js";
import { RunEvidenceStore } from "../src/evidence/run-store.js";
import { SearchService } from "../src/retrieval/search-service.js";
import { LanceChunkIndex } from "../src/storage/lance-index.js";
import { SqliteCorpusRegistry } from "../src/storage/registry.js";
import { ProcessTraceStore } from "../src/trace/trace.js";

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

export async function makeOfflineContainer(options: {
	readonly embeddings?: EmbeddingProvider;
} = {}): Promise<ArchivistContainer> {
	const layout = await temporaryLayout();
	const app = await createArchivistContainer({
		home: layout.home,
		...(options.embeddings === undefined
			? {}
			: { embeddingProvider: options.embeddings }),
	});
	onTestFinished(() => app.dispose());
	return app;
}

export interface OfflineImportService {
	readonly layout: ArchivistLayout & { readonly fingerprint: IndexFingerprint };
	readonly registry: SqliteCorpusRegistry;
	readonly sources: ManagedSourceStore;
	readonly embeddings: EmbeddingProvider;
	readonly index: LanceChunkIndex;
	readonly imports: ImportService;
}

export async function makeOfflineImportService(options: {
	readonly embeddings?: EmbeddingProvider;
} = {}): Promise<OfflineImportService> {
	const layout = await temporaryLayout();
	const registry = await SqliteCorpusRegistry.open(
		layout.registryPath,
		layout.fingerprint,
	);
	const sources = new ManagedSourceStore(layout.sourcesDir);
	const embeddings = options.embeddings ?? new DeterministicFakeEmbeddingProvider();
	const index = await LanceChunkIndex.open(layout.lanceDbDir, layout.fingerprint);
	const imports = new ImportService({
		registry,
		sources,
		embeddings,
		index,
		fingerprint: layout.fingerprint,
	});
	onTestFinished(() => {
		index.close();
		registry.close();
	});
	return { layout, registry, sources, embeddings, index, imports };
}

export interface OfflineSearchService extends OfflineImportService {
	readonly evidence: RunEvidenceStore;
	readonly traces: ProcessTraceStore;
	readonly search: SearchService;
}

export async function makeOfflineSearchService(): Promise<OfflineSearchService> {
	const app = await makeOfflineImportService();
	const evidence = new RunEvidenceStore();
	const traces = new ProcessTraceStore();
	const search = new SearchService({
		registry: app.registry,
		embeddings: app.embeddings,
		index: app.index,
		evidence,
		traces,
		fingerprint: app.layout.fingerprint,
	});
	return { ...app, evidence, traces, search };
}

export interface OfflinePublicationServices extends OfflineSearchService {
	readonly answers: AnswerPublicationService;
}

export async function makeOfflinePublicationServices(): Promise<OfflinePublicationServices> {
	const app = await makeOfflineSearchService();
	const answers = new AnswerPublicationService({
		evidence: app.evidence,
		traces: app.traces,
	});
	return { ...app, answers };
}

export async function importGuide(
	app: OfflineImportService,
	text: string,
): Promise<void> {
	const path = await writeFixture(app.layout.home, "guide.md", text);
	await app.imports.import({ paths: [path], confirmReplacement: false });
}

export async function executeTool(
	tools: readonly ToolDefinition[],
	name: string,
	input: unknown,
	signal?: AbortSignal,
): Promise<AgentToolResult<unknown>> {
	const tool = tools.find((candidate) => candidate.name === name);
	if (tool === undefined) throw new Error(`Tool ${name} is not registered.`);
	return tool.execute("test-call", input, signal, undefined, undefined as never);
}

export async function validSubmissionFixture(app: ArchivistContainer): Promise<{
	readonly queryRunId: string;
	readonly answer: GroundedAnswer;
}> {
	const path = await writeFixture(
		app.layout.home,
		"submission-fixture.md",
		"# Fixture\nExact fixture evidence.",
	);
	await app.imports.import({ paths: [path], confirmReplacement: false });
	const search = await app.search.search("fixture evidence");
	if (search.kind !== "success" || search.results[0] === undefined) {
		throw new Error("Expected fixture search evidence.");
	}
	const evidence = search.results[0];
	return {
		queryRunId: search.queryRunId,
		answer: {
			status: "grounded",
			sections: [{
				heading: "Answer",
				claims: [{
					text: "Exact fixture evidence.",
					citations: [{ evidenceId: evidence.evidenceId, quote: "Exact fixture evidence." }],
				}],
			}],
			limitations: [],
		},
	};
}

export async function writeFixture(
	root: string,
	relativePath: string,
	contents: string | Uint8Array,
): Promise<string> {
	const path = join(root, relativePath);
	await mkdir(dirname(path), { recursive: true });
	await writeFile(path, contents);
	return path;
}

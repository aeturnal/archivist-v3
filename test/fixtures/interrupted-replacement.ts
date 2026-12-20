import { createArchivistContainer } from "../../src/app/container.js";
import { DeterministicFakeEmbeddingProvider } from "../../src/embeddings/fake.js";
import { SqliteCorpusRegistry } from "../../src/storage/registry.js";
import { FixedDocumentChunker } from "./fixed-document-chunker.js";

const [home, source, pauseAt] = process.argv.slice(2);
const app = await createArchivistContainer({
	home,
	embeddingProvider: new DeterministicFakeEmbeddingProvider(),
	documentChunker: new FixedDocumentChunker(),
});
const markState = SqliteCorpusRegistry.prototype.markState;
SqliteCorpusRegistry.prototype.markState = async function (versionId, state, patch) {
	await markState.call(this, versionId, state, patch);
	if (state === pauseAt) {
		// Block at the durable state boundary until the parent kills this process.
		await new Promise<never>(() => {
			process.on("message", () => {});
			process.send!({ versionId, state });
		});
	}
};
try {
	const report = await app.imports.import({ paths: [source!], confirmReplacement: true });
	throw new Error(`Replacement returned before interruption: ${JSON.stringify(report)}`);
} finally {
	await app.dispose();
}

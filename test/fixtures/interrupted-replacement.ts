import { createArchivistContainer } from "../../src/app/container.js";
import { DeterministicFakeEmbeddingProvider } from "../../src/embeddings/fake.js";
import { SqliteCorpusRegistry } from "../../src/storage/registry.js";
import { FixedDocumentChunker } from "./fixed-document-chunker.js";

const [home, source, mnemonic, pauseAt] = process.argv.slice(2);
if (!home || !source || !mnemonic || !pauseAt) throw new Error("Expected replacement fixture arguments.");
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
	const request = { paths: [source], batchLabel: "Revision", replacement: { mnemonic: app.mnemonics.normalize(mnemonic) } };
	const [preview] = (await app.imports.import(request)).items;
	if (preview?.outcome !== "replacement_confirmation_required") throw new Error("Expected a replacement preview.");
	const report = await app.imports.import({ ...request, replacement: { ...request.replacement, previewRef: preview.previewRef } });
	throw new Error(`Replacement returned before interruption: ${JSON.stringify(report)}`);
} finally {
	await app.dispose();
}

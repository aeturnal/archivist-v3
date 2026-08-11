import { connect } from "@lancedb/lancedb";
import type { VersionId } from "../domain/contracts.js";
import type { RankedSciFactDocument } from "./scifact-ranking.js";
import type { SciFactReasoningClaim } from "./scifact-reasoning-source.js";

export interface SciFactReasoningPassage extends RankedSciFactDocument {
	readonly headingPath: readonly string[];
	readonly text: string;
}

interface StoredPassage {
	readonly versionId: VersionId;
	readonly chunkId: string;
	readonly text: string;
	readonly headingPath: readonly string[];
	readonly indexFingerprint: string;
}

function inputError(): Error {
	return new Error("Invalid SciFact reasoning evidence input.");
}

function storedError(): Error {
	return new Error("Invalid SciFact reasoning evidence storage.");
}

function record(value: unknown): Record<string, unknown> {
	if (typeof value !== "object" || value === null || Array.isArray(value)) throw storedError();
	return value as Record<string, unknown>;
}

function storedString(row: Record<string, unknown>, field: string): string {
	const value = row[field];
	if (typeof value !== "string" || value.length === 0) throw storedError();
	return value;
}

function storedPassage(value: unknown): StoredPassage {
	const row = record(value);
	let headingPath: unknown;
	try {
		headingPath = JSON.parse(storedString(row, "heading_path_json"));
	} catch {
		throw storedError();
	}
	if (!Array.isArray(headingPath) || headingPath.some((part) => typeof part !== "string")) {
		throw storedError();
	}
	return {
		versionId: storedString(row, "version_id") as VersionId,
		chunkId: storedString(row, "chunk_id"),
		text: storedString(row, "text"),
		headingPath,
		indexFingerprint: storedString(row, "index_fingerprint"),
	};
}

function requestedDocuments(
	documents: readonly RankedSciFactDocument[],
): Map<string, RankedSciFactDocument> {
	if (documents.length !== 10) throw inputError();
	const byChunkId = new Map<string, RankedSciFactDocument>();
	for (const document of documents) {
		if (
			typeof document.documentId !== "string" || document.documentId.length === 0 ||
			typeof document.bestChunkId !== "string" || document.bestChunkId.length === 0 ||
			!Number.isSafeInteger(document.rank) || document.rank < 1 || document.rank > 10 ||
			!Number.isFinite(document.score) || byChunkId.has(document.bestChunkId)
		) throw inputError();
		byChunkId.set(document.bestChunkId, document);
	}
	if (![...documents].every((document, index) => document.rank === index + 1)) throw inputError();
	return byChunkId;
}

export async function loadSciFactReasoningPassages(input: {
	readonly lanceDbDirectory: string;
	readonly documents: readonly RankedSciFactDocument[];
	readonly sourceIdByVersionId: ReadonlyMap<VersionId, string>;
	readonly indexFingerprint: string;
}): Promise<readonly SciFactReasoningPassage[]> {
	if (typeof input.lanceDbDirectory !== "string" || input.lanceDbDirectory.length === 0 ||
		typeof input.indexFingerprint !== "string" || input.indexFingerprint.length === 0) throw inputError();
	const requested = requestedDocuments(input.documents);
	const connection = await connect(input.lanceDbDirectory);
	let table: Awaited<ReturnType<typeof connection.openTable>> | undefined;
	try {
		table = await connection.openTable("chunks");
		// ponytail: the SciFact corpus has about 5,200 chunks; add a quoted ID predicate only if this scan becomes measurable.
		const rows = await table.query().select([
			"version_id", "chunk_id", "text", "heading_path_json", "index_fingerprint",
		]).toArray();
		const found = new Map<string, StoredPassage>();
		for (const row of rows) {
			const raw = record(row);
			if (!requested.has(typeof raw.chunk_id === "string" ? raw.chunk_id : "")) continue;
			const passage = storedPassage(raw);
			if (passage.indexFingerprint !== input.indexFingerprint ||
				input.sourceIdByVersionId.get(passage.versionId) !== requested.get(passage.chunkId)?.documentId ||
				found.has(passage.chunkId)) throw storedError();
			found.set(passage.chunkId, passage);
		}
		if (found.size !== requested.size) throw storedError();
		return input.documents.map((document) => {
			const passage = found.get(document.bestChunkId);
			if (passage === undefined) throw storedError();
			return { ...document, headingPath: passage.headingPath, text: passage.text };
		});
	} finally {
		table?.close();
		connection.close();
	}
}

export function formatSciFactReasoningPrompt(
	claim: Pick<SciFactReasoningClaim, "claimId" | "text">,
	passages: readonly SciFactReasoningPassage[],
): string {
	return [
		`Claim ID: ${claim.claimId}`,
		`Claim: ${claim.text}`,
		...passages.flatMap((passage) => [
			"",
			`Rank: ${passage.rank}`,
			`Document ID: ${passage.documentId}`,
			`Chunk ID: ${passage.bestChunkId}`,
			`Heading: ${passage.headingPath.join(" > ")}`,
			`Text: ${passage.text}`,
		]),
	].join("\n");
}

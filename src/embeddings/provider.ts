import type { StableError } from "../domain/contracts.js";

export const EMBEDDING_DIMENSIONS = 1536 as const;
const INVALID_EMBEDDING_CODE = "ARCHIVIST_EMBEDDING_INVALID" as const;

function stableError(): StableError {
	return {
		code: INVALID_EMBEDDING_CODE,
		message: "The embedding input or vector is invalid.",
	};
}

export function normalizeVector(values: readonly number[]): Float32Array {
	if (!Array.isArray(values) || values.length !== EMBEDDING_DIMENSIONS) {
		throw stableError();
	}

	for (const value of values) {
		if (!Number.isFinite(value)) {
			throw stableError();
		}
	}

	const norm = Math.hypot(...values);
	if (!Number.isFinite(norm) || norm === 0) {
		throw stableError();
	}

	return Float32Array.from(values, (value) => value / norm);
}

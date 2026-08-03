export interface NormalizedText {
	readonly text: string;
}

export function normalizeText(bytes: Uint8Array): NormalizedText {
	return {
		text: new TextDecoder("utf-8", { fatal: false })
			.decode(bytes)
			.replace(/\r\n?|\n/g, "\n"),
	};
}

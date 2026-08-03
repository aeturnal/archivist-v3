#!/usr/bin/env node

export async function main(): Promise<void> {
	console.error("archivist: application wiring is unavailable");
	process.exitCode = 1;
}

await main();

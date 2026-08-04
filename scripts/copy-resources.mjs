import { existsSync } from "node:fs";
import { chmod, cp, mkdir } from "node:fs/promises";

await mkdir("dist/resources", { recursive: true });

if (existsSync("resources")) {
	await cp("resources", "dist/resources", { recursive: true });
}

if (process.platform !== "win32") {
	await chmod("dist/bin/archivist.js", 0o755);
}

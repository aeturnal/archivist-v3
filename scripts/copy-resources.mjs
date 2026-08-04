import { existsSync } from "node:fs";
import { cp, mkdir } from "node:fs/promises";

await mkdir("dist/resources", { recursive: true });

if (existsSync("resources")) {
	await cp("resources", "dist/resources", { recursive: true });
}

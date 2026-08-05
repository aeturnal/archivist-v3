import { expect, it } from "vitest";
import { ImportService } from "../../src/documents/import-service.js";
import { makeLayer2Container, writeFixture } from "../helpers.js";

function failOnce<Target extends object>(target: Target, method: PropertyKey): Target {
	let failed = false;
	return new Proxy(target, {
		get(source, property, receiver) {
			const value = Reflect.get(source, property, receiver);
			if (typeof value !== "function") return value;
			return (...arguments_: unknown[]) => {
				if (!failed && property === method) {
					failed = true;
					return Promise.reject(new Error("injected boundary failure"));
				}
				return Reflect.apply(value, source, arguments_);
			};
		},
	});
}

async function expectOldEvidenceToRemain(
	app: Awaited<ReturnType<typeof makeLayer2Container>>,
	oldVersionId: string,
): Promise<void> {
	expect((await app.registry.listActive())[0]?.activeVersionId).toBe(oldVersionId);
	expect((await app.search.search("old evidence")).kind).toBe("success");
}

it("keeps old active evidence until the replacement verifies and activates", async () => {
	const app = await makeLayer2Container();
	const first = await writeFixture(app.layout.home, "one/guide.md", "# Guide\nold evidence");
	const changed = await writeFixture(app.layout.home, "two/guide.md", "# Guide\nnew evidence");
	await app.imports.import({ paths: [first], confirmReplacement: false });
	const old = (await app.registry.listActive())[0];
	if (old === undefined) throw new Error("Expected an active document.");
	const imports = app.makeImportService({
		registry: failOnce(app.registry, "activateReady"),
	});

	const report = await imports.import({ paths: [changed], confirmReplacement: true });

	expect(report.items[0]).toMatchObject({ outcome: "failed" });
	await expectOldEvidenceToRemain(app, old.activeVersionId);
});

it("activates once then leaves durable cleanup when immediate cleanup fails", async () => {
	const app = await makeLayer2Container();
	await app.seedActive("guide.md", "# Guide\nold");
	const imports = app.makeImportService({
		cleanup: failOnce(app.cleanup, "run"),
	});
	const changed = await writeFixture(app.layout.home, "next/guide.md", "# Guide\nnew");

	const report = await imports.import({ paths: [changed], confirmReplacement: true });

	expect(report.items[0]).toMatchObject({
		outcome: "imported",
		cleanupPending: true,
	});
	expect((await app.registry.counts()).pendingCleanupCount).toBe(1);
	expect((await app.health.status()).health).toBe("recovering");
});

it.each([
	"stageFromOriginal",
	"createPending",
	"copied",
	"chunking",
	"recordExpectedChunks",
	"embedding",
	"embed",
	"index",
	"indexed",
	"verify",
	"finalize",
	"readFinal",
	"recordVerification",
	"activateReady",
] as const)("keeps old data authoritative across a %s failure", async (boundary) => {
	const app = await makeLayer2Container();
	const first = await writeFixture(app.layout.home, "old/guide.md", "# Guide\nold evidence");
	const changed = await writeFixture(app.layout.home, "new/guide.md", "# Guide\nnew evidence");
	await app.imports.import({ paths: [first], confirmReplacement: false });
	const old = (await app.registry.listActive())[0];
	if (old === undefined) throw new Error("Expected an active document.");

	const imports = app.makeImportService({
		registry: failOnce(
			app.registry,
			boundary === "copied" || boundary === "chunking" || boundary === "embedding" || boundary === "indexed"
				? "markState"
				: boundary,
		),
		sources: failOnce(app.sources, boundary),
		embeddings: failOnce(app.embeddings, boundary),
		index: failOnce(app.index, boundary),
	});

	const report = await imports.import({ paths: [changed], confirmReplacement: true });

	expect(report.items[0]).toMatchObject({ outcome: "failed" });
	await expectOldEvidenceToRemain(app, old.activeVersionId);
});

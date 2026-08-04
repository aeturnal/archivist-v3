import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { type FileHandle, lstat, mkdir, open, rmdir, unlink } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import {
	createAgentSessionFromServices,
	createAgentSessionRuntime,
	ModelRuntime,
	SessionManager,
	type AgentSession,
	type AgentSessionEvent,
	type AgentSessionRuntime,
	type AgentSessionServices,
	type CreateAgentSessionRuntimeFactory,
} from "@earendil-works/pi-coding-agent";
import type { ArchivistContainer } from "../app/container.js";
import { assertContained } from "../config/layout.js";
import type { QueryRunId, StableError } from "../domain/contracts.js";
import { createArchivistResourceLoader } from "./resources.js";
import { SearchTurnGate } from "./search-turn-gate.js";
import { createIsolatedPiSettingsManager } from "./isolated-config.js";
import { createArchivistTools } from "./tools.js";

export interface RuntimeSelection {
	readonly provider: string;
	readonly modelId: string;
	readonly thinking:
		| "off"
		| "minimal"
		| "low"
		| "medium"
		| "high"
		| "xhigh"
		| "max";
}

const BUNDLED_POLICY_ID = fileURLToPath(
	new URL("../../resources/main-agent/AGENTS.md", import.meta.url),
);
const TOOL_NAMES = [
	"ingest_documents",
	"list_documents",
	"inspect_document",
	"search_corpus",
	"read_evidence",
	"corpus_status",
	"submit_grounded_answer",
];
const THINKING_LEVELS: ReadonlySet<string> = new Set([
	"off",
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
]);
const CORRECTION =
	"Use submit_grounded_answer now. Do not reply with assistant prose.";
const MAX_AUTH_BYTES = 64 * 1024;
const MAX_MODELS_BYTES = 1024 * 1024;
const NO_FOLLOW = process.platform === "win32" ? 0 : constants.O_NOFOLLOW;
const NON_BLOCK = process.platform === "win32" ? 0 : constants.O_NONBLOCK;

type StoredCredential =
	| { readonly type: "api_key"; readonly key: string }
	| {
			readonly type: "oauth";
			readonly access: string;
			readonly refresh: string;
			readonly expires: number;
		};

type CredentialInfo = {
	readonly providerId: string;
	readonly type: StoredCredential["type"];
};

type ModelSnapshot = {
	readonly directory: string;
	readonly path: string;
	readonly storePath: string;
};

function stableError(code: string, message: string): StableError {
	return { code, message };
}

function validSelectionString(value: unknown): value is string {
	return (
		typeof value === "string" &&
		value.length > 0 &&
		value === value.trim() &&
		!/[\u0000-\u001f\u007f]/.test(value)
	);
}

function validateSelection(
	selection: unknown,
): asserts selection is RuntimeSelection {
	if (
		!isRecord(selection) ||
		!validSelectionString(selection.provider) ||
		!validSelectionString(selection.modelId)
	) {
		throw stableError(
			"ARCHIVIST_PI_SELECTION_INVALID",
			"The Archivist runtime selection is invalid.",
		);
	}
	if (
		typeof selection.thinking !== "string" ||
		!THINKING_LEVELS.has(selection.thinking)
	) {
		throw stableError(
			"ARCHIVIST_PI_THINKING_INVALID",
			"The Archivist thinking level is invalid.",
		);
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isLiteralApiKey(value: unknown): boolean {
	if (typeof value !== "string" || value.trim() === "") return false;
	if (value.startsWith("!") || value.includes("$")) return false;
	return true;
}

function isStoredCredential(value: unknown): value is StoredCredential {
	if (!isRecord(value)) return false;
	if (value.type === "api_key") return isLiteralApiKey(value.key);
	return (
		value.type === "oauth" &&
		typeof value.access === "string" &&
		value.access.trim() !== "" &&
		typeof value.refresh === "string" &&
		value.refresh.trim() !== "" &&
		typeof value.expires === "number" &&
		Number.isFinite(value.expires)
	);
}

function authRequired(): StableError {
	return stableError(
		"ARCHIVIST_PI_AUTH_REQUIRED",
		"A direct stored Archivist credential is required.",
	);
}

function modelsConfigInvalid(): StableError {
	return stableError(
		"ARCHIVIST_PI_MODELS_INVALID",
		"The isolated Pi model configuration is invalid.",
	);
}

function isMissing(error: unknown): boolean {
	return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

async function readBounded(handle: FileHandle): Promise<Uint8Array> {
	const buffer = Buffer.allocUnsafe(MAX_AUTH_BYTES + 1);
	let offset = 0;
	while (offset < buffer.length) {
		const { bytesRead } = await handle.read(
			buffer,
			offset,
			buffer.length - offset,
			null,
		);
		if (bytesRead === 0) break;
		offset += bytesRead;
	}
	if (offset > MAX_AUTH_BYTES) throw authRequired();
	return buffer.subarray(0, offset);
}

async function verifyPrivatePiDirectory(
	layout: ArchivistContainer["layout"],
): Promise<string> {
	const piDir = assertContained(layout, dirname(layout.piModels));
	let handle: FileHandle | undefined;
	try {
		handle = await open(
			piDir,
			constants.O_RDONLY | constants.O_DIRECTORY | NO_FOLLOW | NON_BLOCK,
		);
		const [openedDetails, pathDetails] = await Promise.all([
			handle.stat(),
			lstat(piDir),
		]);
		assertContained(layout, piDir);
		if (
			!openedDetails.isDirectory() ||
			!pathDetails.isDirectory() ||
			pathDetails.isSymbolicLink() ||
			openedDetails.dev !== pathDetails.dev ||
			openedDetails.ino !== pathDetails.ino ||
			(process.platform !== "win32" &&
				((openedDetails.mode & 0o777) !== 0o700 ||
					(typeof process.getuid === "function" &&
						openedDetails.uid !== process.getuid())))
		) throw modelsConfigInvalid();
		return piDir;
	} catch {
		throw modelsConfigInvalid();
	} finally {
		await handle?.close();
	}
}

async function readBoundedModels(handle: FileHandle): Promise<Uint8Array> {
	const buffer = Buffer.allocUnsafe(MAX_MODELS_BYTES + 1);
	let offset = 0;
	while (offset < buffer.length) {
		const { bytesRead } = await handle.read(
			buffer,
			offset,
			buffer.length - offset,
			null,
		);
		if (bytesRead === 0) break;
		offset += bytesRead;
	}
	if (offset > MAX_MODELS_BYTES) throw modelsConfigInvalid();
	return buffer.subarray(0, offset);
}

async function readVerifiedModels(
	layout: ArchivistContainer["layout"],
): Promise<Uint8Array | undefined> {
	let modelsPath: string;
	let handle: FileHandle;
	try {
		await verifyPrivatePiDirectory(layout);
		modelsPath = assertContained(layout, layout.piModels);
		handle = await open(modelsPath, constants.O_RDONLY | NO_FOLLOW | NON_BLOCK);
	} catch (error) {
		if (isMissing(error)) return undefined;
		throw modelsConfigInvalid();
	}

	try {
		const [openedDetails, pathDetails] = await Promise.all([
			handle.stat(),
			lstat(modelsPath),
		]);
		assertContained(layout, modelsPath);
		if (
			!openedDetails.isFile() ||
			!pathDetails.isFile() ||
			pathDetails.isSymbolicLink() ||
			openedDetails.dev !== pathDetails.dev ||
			openedDetails.ino !== pathDetails.ino ||
			openedDetails.size > MAX_MODELS_BYTES ||
			(process.platform !== "win32" &&
				((openedDetails.mode & 0o777) !== 0o600 ||
					(typeof process.getuid === "function" &&
						openedDetails.uid !== process.getuid())))
		) {
			throw modelsConfigInvalid();
		}
		const verified = await readBoundedModels(handle);
		const parsed: unknown = JSON.parse(
			new TextDecoder("utf-8", { fatal: true }).decode(verified),
		);
		if (!isRecord(parsed)) throw modelsConfigInvalid();
		return verified;
	} catch {
		throw modelsConfigInvalid();
	} finally {
		await handle.close();
	}
}

async function createModelSnapshot(
	layout: ArchivistContainer["layout"],
	bytes: Uint8Array,
): Promise<ModelSnapshot> {
	const piDir = await verifyPrivatePiDirectory(layout);
	let directory: string | undefined;
	let path: string | undefined;
	try {
		for (let attempts = 0; attempts < 10; attempts += 1) {
			const candidate = join(piDir, `.archivist-models-${randomBytes(16).toString("hex")}`);
			try {
				await mkdir(candidate, { mode: 0o700 });
				directory = candidate;
				break;
			} catch (error) {
				if (!isRecord(error) || error.code !== "EEXIST") throw error;
			}
		}
		if (directory === undefined) throw new Error("Could not create model snapshot.");
		const directoryDetails = await lstat(directory);
		assertContained(layout, directory);
		if (
			!directoryDetails.isDirectory() ||
			directoryDetails.isSymbolicLink() ||
			(process.platform !== "win32" &&
				((directoryDetails.mode & 0o777) !== 0o700 ||
					(typeof process.getuid === "function" && directoryDetails.uid !== process.getuid())))
		) throw new Error("Invalid model snapshot directory.");
		path = join(directory, "models.json");
		const handle = await open(
			path,
			constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NO_FOLLOW,
			0o600,
		);
		try {
			await handle.writeFile(bytes);
			await handle.chmod(0o600);
			await handle.sync();
		} finally {
			await handle.close();
		}
		return { directory, path, storePath: join(directory, "models-store.json") };
	} catch {
		if (path !== undefined) await unlink(path).catch(() => {});
		if (directory !== undefined) await rmdir(directory).catch(() => {});
		throw modelsConfigInvalid();
	}
}

async function disposeModelSnapshot(snapshot: ModelSnapshot): Promise<void> {
	await unlink(snapshot.path).catch(() => {});
	await unlink(snapshot.storePath).catch(() => {});
	await rmdir(snapshot.directory).catch(() => {});
}

function installModelSnapshotCleanup(
	runtime: AgentSessionRuntime,
	snapshot: ModelSnapshot | undefined,
): void {
	if (snapshot === undefined) return;
	const dispose = runtime.dispose.bind(runtime);
	let disposal: Promise<void> | undefined;
	runtime.dispose = () => {
		if (disposal === undefined) {
			disposal = (async () => {
				try {
					await dispose();
				} catch (error) {
					await disposeModelSnapshot(snapshot);
					throw error;
				}
				await disposeModelSnapshot(snapshot);
			})();
		}
		return disposal;
	};
}

async function readIsolatedCredentials(
	layout: ArchivistContainer["layout"],
): Promise<Map<string, StoredCredential>> {
	let authPath: string;
	let handle: FileHandle;
	try {
		authPath = assertContained(layout, layout.piAuth);
		handle = await open(authPath, constants.O_RDONLY | NO_FOLLOW | NON_BLOCK);
	} catch {
		throw authRequired();
	}

	try {
		const [openedDetails, pathDetails] = await Promise.all([
			handle.stat(),
			lstat(authPath),
		]);
		assertContained(layout, authPath);
		if (
			!openedDetails.isFile() ||
			!pathDetails.isFile() ||
			pathDetails.isSymbolicLink() ||
			openedDetails.dev !== pathDetails.dev ||
			openedDetails.ino !== pathDetails.ino ||
			openedDetails.size > MAX_AUTH_BYTES ||
			(process.platform !== "win32" &&
				((openedDetails.mode & 0o777) !== 0o600 ||
					(typeof process.getuid === "function" &&
						openedDetails.uid !== process.getuid())))
		) {
			throw authRequired();
		}
		const parsed: unknown = JSON.parse(
			new TextDecoder("utf-8", { fatal: true }).decode(
				await readBounded(handle),
			),
		);
		if (!isRecord(parsed)) throw authRequired();
		return new Map(
			Object.entries(parsed).flatMap(([provider, credential]) =>
				isStoredCredential(credential) ? [[provider, credential] as const] : [],
			),
		);
	} catch {
		throw authRequired();
	} finally {
		await handle.close();
	}
}

class InMemoryCredentialStore {
	private readonly credentials: Map<string, StoredCredential>;
	private readonly chains = new Map<string, Promise<void>>();

	constructor(credentials: Map<string, StoredCredential>) {
		this.credentials = new Map(credentials);
	}

	async read(providerId: string): Promise<StoredCredential | undefined> {
		return this.credentials.get(providerId);
	}

	async list(): Promise<readonly CredentialInfo[]> {
		return [...this.credentials].map(([providerId, credential]) => ({
			providerId,
			type: credential.type,
		}));
	}

	async modify(
		providerId: string,
		fn: (current: StoredCredential | undefined) => Promise<StoredCredential | undefined>,
	): Promise<StoredCredential | undefined> {
		return this.mutate(providerId, async () => {
			const current = this.credentials.get(providerId);
			const next = await fn(current);
			if (next !== undefined) this.credentials.set(providerId, next);
			return next ?? current;
		});
	}

	async delete(providerId: string): Promise<void> {
		await this.mutate(providerId, async () => {
			this.credentials.delete(providerId);
		});
	}

	private async mutate<T>(providerId: string, fn: () => Promise<T>): Promise<T> {
		const previous = this.chains.get(providerId) ?? Promise.resolve();
		let release: (() => void) | undefined;
		const current = new Promise<void>((resolve) => {
			release = resolve;
		});
		this.chains.set(providerId, previous.then(() => current, () => current));
		await previous;
		try {
			return await fn();
		} finally {
			release?.();
		}
	}
}

function resultDetails(event: AgentSessionEvent): Record<string, unknown> | undefined {
	if (event.type !== "tool_execution_end" || !isRecord(event.result)) {
		return undefined;
	}
	return isRecord(event.result.details) ? event.result.details : undefined;
}

function terminatingResult(event: AgentSessionEvent): boolean {
	return (
		event.type === "tool_execution_end" &&
		isRecord(event.result) &&
		event.result.terminate === true
	);
}

function isContainedPath(directory: string, candidate: string): boolean {
	const path = relative(resolve(directory), resolve(candidate));
	return path !== "" && !path.startsWith("..") && !isAbsolute(path);
}

function isArchivistSessionManager(
	sessionManager: SessionManager,
	layout: ArchivistContainer["layout"],
): boolean {
	try {
		const sessionsDir = assertContained(layout, layout.sessionsDir);
		if (assertContained(layout, sessionManager.getSessionDir()) !== sessionsDir) {
			return false;
		}
		const sessionFile = sessionManager.getSessionFile();
		return sessionFile === undefined || isContainedPath(
			sessionsDir,
			assertContained(layout, sessionFile),
		);
	} catch {
		return false;
	}
}

function assertSafeResume(
	sessionPath: string,
	cwdOverride: string | undefined,
	layout: ArchivistContainer["layout"],
): void {
	try {
		const sessionsDir = assertContained(layout, layout.sessionsDir);
		const sessionFile = assertContained(layout, sessionPath);
		if (dirname(sessionFile) !== sessionsDir) {
			throw new Error("Session file is outside the Archivist session directory.");
		}
	} catch {
		throw stableError(
			"ARCHIVIST_PI_SESSION_INVALID",
			"The Archivist session location is invalid.",
		);
	}

	let sessionManager: SessionManager;
	try {
		sessionManager = SessionManager.open(sessionPath, undefined, cwdOverride);
	} catch {
		throw stableError(
			"ARCHIVIST_PI_SESSION_INVALID",
			"The Archivist session location is invalid.",
		);
	}
	if (!isArchivistSessionManager(sessionManager, layout)) {
		throw stableError(
			"ARCHIVIST_PI_SESSION_INVALID",
			"The Archivist session location is invalid.",
		);
	}
	if (sessionManager.getCwd() !== layout.home) {
		throw stableError(
			"ARCHIVIST_PI_CWD_INVALID",
			"The Archivist session working directory cannot change.",
		);
	}
}

function installSessionBoundary(
	runtime: AgentSessionRuntime,
	layout: ArchivistContainer["layout"],
): void {
	const switchSession = runtime.switchSession.bind(runtime);
	runtime.switchSession = async (sessionPath, options) => {
		assertSafeResume(sessionPath, options?.cwdOverride, layout);
		return switchSession(sessionPath, options);
	};
	const importFromJsonl = runtime.importFromJsonl.bind(runtime);
	runtime.importFromJsonl = async (inputPath, cwdOverride) => {
		try {
			const sessionFile = assertContained(layout, inputPath);
			if (!isContainedPath(layout.sessionsDir, sessionFile)) {
				throw new Error("Session file is outside the Archivist session directory.");
			}
		} catch {
			throw stableError(
				"ARCHIVIST_PI_SESSION_INVALID",
				"The Archivist session location is invalid.",
			);
		}
		assertSafeResume(inputPath, cwdOverride, layout);
		return importFromJsonl(inputPath, cwdOverride);
	};
}

interface ActiveRun {
	readonly queryRunId: QueryRunId;
	correctionQueued: boolean;
	correctionPending: boolean;
	accepted: boolean;
	finished: boolean;
}

function userMessageText(event: AgentSessionEvent): string | undefined {
	if (event.type !== "message_start" || event.message.role !== "user") {
		return undefined;
	}
	if (!Array.isArray(event.message.content)) return undefined;
	return event.message.content
		.flatMap((part) =>
			isRecord(part) && part.type === "text" && typeof part.text === "string"
				? [part.text]
				: [],
		)
		.join("");
}

class ArchivistCoordinator {
	private session: AgentSession | undefined;
	private unsubscribe: (() => void) | undefined;
	private activeRun: ActiveRun | undefined;
	private readonly toolCalls = new Set<string>();
	private agentEnds = new WeakSet<object>();
	private pending = new Set<Promise<void>>();
	private generation = 0;

	constructor(
		private readonly container: ArchivistContainer,
		private readonly searchGate: SearchTurnGate,
	) {}

	bind(session: AgentSession): void {
		if (this.session === session) return;
		if (this.activeRun !== undefined && !this.activeRun.finished) {
			this.finishRun(this.activeRun);
		}
		this.unsubscribe?.();
		this.generation += 1;
		this.activeRun = undefined;
		this.toolCalls.clear();
		this.agentEnds = new WeakSet<object>();
		this.pending = new Set<Promise<void>>();
		this.searchGate.reset();
		this.session = session;
		this.unsubscribe = session.subscribe((event) => this.observe(event));
	}

	async settle(session: AgentSession): Promise<void> {
		const generation = this.generation;
		await session.waitForIdle();
		if (generation !== this.generation || this.session !== session) return;
		const pending = this.pending.values().next().value;
		if (pending !== undefined) await pending;
		if (generation !== this.generation || this.session !== session) return;
		await session.waitForIdle();
		if (generation !== this.generation || this.session !== session) return;
	}

	private observe(event: AgentSessionEvent): void {
		const message = userMessageText(event);
		if (message !== undefined) {
			const run = this.activeRun;
			if (run?.correctionPending === true && message === CORRECTION) {
				run.correctionPending = false;
				return;
			}
			if (run !== undefined && !run.finished) {
				this.finishRun(run);
			}
			this.activeRun = undefined;
			this.searchGate.reset();
			return;
		}
		if (event.type === "tool_execution_end") {
			if (this.toolCalls.has(event.toolCallId)) return;
			this.toolCalls.add(event.toolCallId);
			this.observeTool(event);
			return;
		}
		if (event.type !== "agent_end") return;
		if (this.agentEnds.has(event)) return;
		this.agentEnds.add(event);
		this.observeAgentEnd(event);
	}

	private observeTool(event: Extract<AgentSessionEvent, { type: "tool_execution_end" }>): void {
		if (event.isError) return;
		const details = resultDetails(event);
		const queryRunId = details?.queryRunId;
		if (!validSelectionString(queryRunId)) return;

		if (event.toolName === "search_corpus" && details?.kind === "search") {
			if (this.activeRun?.queryRunId !== queryRunId) {
				if (
					this.activeRun !== undefined &&
					!this.activeRun.finished
				) {
					this.finishRun(this.activeRun);
				}
				this.activeRun = {
					queryRunId: queryRunId as QueryRunId,
					correctionQueued: false,
					correctionPending: false,
					accepted: false,
					finished: false,
				};
			}
			return;
		}
		if (
			event.toolName === "submit_grounded_answer" &&
			details?.kind === "validated_final" &&
			terminatingResult(event) &&
			this.activeRun?.queryRunId === queryRunId
		) {
			this.activeRun.accepted = true;
		}
	}

	private observeAgentEnd(
		event: Extract<AgentSessionEvent, { type: "agent_end" }>,
	): void {
		if (event.willRetry) return;
		const run = this.activeRun;
		if (run === undefined || run.accepted || run.finished) return;
		if (this.hasTerminalAssistantFailure(event)) {
			this.finishRun(run);
			return;
		}
		if (!run.correctionQueued) {
			run.correctionQueued = true;
			run.correctionPending = true;
			const session = this.session;
			if (session === undefined) return;
			const generation = this.generation;
			let request: Promise<void>;
			try {
				request = Promise.resolve(session.followUp(CORRECTION));
			} catch {
				this.finishRun(run);
				return;
			}
			const pending = this.pending;
			pending.add(request);
			void request.then(
				() => pending.delete(request),
				() => {
					pending.delete(request);
					if (generation === this.generation && this.activeRun === run) {
						this.finishRun(run);
					}
				},
			);
			return;
		}

		this.finishRun(run);
	}

	private hasTerminalAssistantFailure(
		event: Extract<AgentSessionEvent, { type: "agent_end" }>,
	): boolean {
		for (let index = event.messages.length - 1; index >= 0; index -= 1) {
			const message = event.messages[index];
			if (message?.role === "assistant") {
				return message.stopReason === "error" || message.stopReason === "aborted";
			}
		}
		return false;
	}

	private finishRun(run: ActiveRun): void {
		run.finished = true;
		const trace = this.container.traces.get(run.queryRunId);
		if (trace?.status !== undefined) return;
		const elapsedMs = Math.max(
			trace?.events.reduce(
				(maximum, event) => Math.max(maximum, event.elapsedMs),
				0,
			) ?? 0,
			this.container.evidence.elapsedMs(run.queryRunId, Date.now()),
		);
		// A terminal failure without a validated final remains a redacted missing-final
		// outcome, so it uses the established public code rather than provider details.
		this.container.traces.finish(run.queryRunId, "weak_evidence", {
			type: "query_failed",
			elapsedMs,
			code: "ARCHIVIST_FINAL_SUBMISSION_REQUIRED",
			details: { correctionCount: run.correctionQueued ? 1 : 0, accepted: false },
		});
	}
}

const coordinators = new WeakMap<AgentSessionRuntime, ArchivistCoordinator>();

export async function createArchivistRuntime(
	container: ArchivistContainer,
	selection?: RuntimeSelection,
): Promise<AgentSessionRuntime> {
	const piDir = dirname(container.layout.piAuth);
	const settingsManager = await createIsolatedPiSettingsManager(container.layout);
	const resolvedSelection: unknown = selection ?? {
		provider: settingsManager.getDefaultProvider(),
		modelId: settingsManager.getDefaultModel(),
		thinking: settingsManager.getDefaultThinkingLevel(),
	};
	validateSelection(resolvedSelection);
	const storedCredentials = await readIsolatedCredentials(container.layout);
	const credential = storedCredentials.get(resolvedSelection.provider);
	if (credential === undefined) throw authRequired();
	const models = await readVerifiedModels(container.layout);
	let snapshot: ModelSnapshot | undefined;
	try {
		if (models !== undefined) {
			snapshot = await createModelSnapshot(container.layout, models);
		}
		const modelRuntime = await ModelRuntime.create({
			credentials: new InMemoryCredentialStore(storedCredentials),
			modelsPath: snapshot?.path ?? null,
			...(snapshot === undefined ? {} : { modelsStorePath: snapshot.storePath }),
			allowModelNetwork: false,
		});
	const model = modelRuntime.getModel(
		resolvedSelection.provider,
		resolvedSelection.modelId,
	);
	if (model === undefined) {
		throw stableError(
			"ARCHIVIST_PI_MODEL_UNAVAILABLE",
			"The selected Archivist model is unavailable.",
		);
	}
	const resourceLoader = await createArchivistResourceLoader(BUNDLED_POLICY_ID);
	const searchGate = new SearchTurnGate();
	const customTools = [...createArchivistTools(container, searchGate)];
	const coordinator = new ArchivistCoordinator(container, searchGate);
	const services: AgentSessionServices = {
		cwd: container.layout.home,
		agentDir: piDir,
		modelRuntime,
		settingsManager,
		resourceLoader,
		diagnostics: [],
	};
	const createRuntime: CreateAgentSessionRuntimeFactory = async ({
		cwd,
		agentDir,
		sessionManager,
		sessionStartEvent,
	}) => {
		if (
			cwd !== container.layout.home ||
			agentDir !== piDir ||
			sessionManager.getCwd() !== container.layout.home
		) {
			throw stableError(
				"ARCHIVIST_PI_CWD_INVALID",
				"The Archivist session working directory cannot change.",
			);
		}
		if (!isArchivistSessionManager(sessionManager, container.layout)) {
			throw stableError(
				"ARCHIVIST_PI_SESSION_INVALID",
				"The Archivist session location is invalid.",
			);
		}
		const created = await createAgentSessionFromServices({
			services,
			sessionManager,
			...(sessionStartEvent === undefined ? {} : { sessionStartEvent }),
			model,
			thinkingLevel: resolvedSelection.thinking,
			tools: [...TOOL_NAMES],
			customTools,
		});
		if (created.session.thinkingLevel !== resolvedSelection.thinking) {
			try {
				created.session.dispose();
			} finally {
				throw stableError(
					"ARCHIVIST_PI_THINKING_UNSUPPORTED",
					"The selected Archivist thinking level is unsupported.",
				);
			}
		}
		coordinator.bind(created.session);
		return { ...created, services, diagnostics: [] };
	};
	const sessionManager = SessionManager.create(
		container.layout.home,
		container.layout.sessionsDir,
	);
	const runtime = await createAgentSessionRuntime(createRuntime, {
		cwd: container.layout.home,
		agentDir: piDir,
		sessionManager,
	});
	coordinator.bind(runtime.session);
	installSessionBoundary(runtime, container.layout);
		installModelSnapshotCleanup(runtime, snapshot);
		coordinators.set(runtime, coordinator);
		return runtime;
	} catch (error) {
		if (snapshot !== undefined) await disposeModelSnapshot(snapshot);
		throw error;
	}
}

export async function runArchivistSession(
	runtime: AgentSessionRuntime,
): Promise<void> {
	const coordinator = coordinators.get(runtime);
	if (coordinator === undefined) {
		throw stableError(
			"ARCHIVIST_PI_RUNTIME_INVALID",
			"The Archivist runtime is not initialized.",
		);
	}
	coordinator.bind(runtime.session);
	await coordinator.settle(runtime.session);
}

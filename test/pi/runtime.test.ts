import { chmod, lstat, mkdir, readFile, symlink, unlink, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import type {
	AgentSession,
	AgentSessionEvent,
	AgentSessionServices,
	AgentToolResult,
	CreateAgentSessionRuntimeFactory,
	CreateModelRuntimeOptions,
	ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import {
	AgentSessionRuntime,
	createAgentSessionFromServices,
	createAgentSessionRuntime,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { afterEach, expect, it, vi } from "vitest";
import type { ArchivistContainer } from "../../src/app/container.js";
import { DeterministicFakeEmbeddingProvider } from "../../src/embeddings/fake.js";
import { IsolatedCredentialStore } from "../../src/pi/credential-store.js";
import { PublicationTurn } from "../../src/pi/publication-turn.js";
import {
	createArchivistRuntime,
	runArchivistSession,
	type RuntimeSelection,
} from "../../src/pi/runtime.js";
import { executeTool, makeOfflineContainer } from "../helpers.js";

vi.mock("@earendil-works/pi-coding-agent", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@earendil-works/pi-coding-agent")>();
	return {
		...actual,
		createAgentSessionFromServices: vi.fn(actual.createAgentSessionFromServices),
		createAgentSessionRuntime: vi.fn(actual.createAgentSessionRuntime),
	};
});

const selection = {
	provider: "openai",
	modelId: "gpt-5.2",
	thinking: "medium",
} satisfies RuntimeSelection;
const standardToolNames = ["read", "bash", "edit", "write"] as const;
const toolNames = [
	"ingest_documents",
	"list_documents",
	"inspect_document",
	"search_corpus",
	"read_evidence",
	"corpus_status",
	"remove_documents",
	"rebuild_corpus",
	"submit_grounded_answer",
];
const expectedToolNames = [...standardToolNames, ...toolNames];

async function appWithCredential(
	credential: unknown = { type: "api_key", key: "sk-offline-test" },
	provider = selection.provider,
): Promise<ArchivistContainer> {
	const app = await makeOfflineContainer({
		embeddings: new DeterministicFakeEmbeddingProvider(),
	});
	await writeFile(app.layout.piAuth, JSON.stringify({ [provider]: credential }), {
		mode: 0o600,
	});
	return app;
}

function code(error: unknown): unknown {
	return typeof error === "object" && error !== null && "code" in error
		? error.code
		: undefined;
}

function sessionJsonl(cwd: string): string {
	return `${JSON.stringify({
		type: "session",
		id: "session-id",
		timestamp: "2026-08-04T00:00:00.000Z",
		cwd,
	})}\n`;
}

class FakeSession {
	readonly listeners = new Set<(event: AgentSessionEvent) => void>();
	readonly followUps: string[] = [];
	readonly model = { provider: selection.provider, id: selection.modelId };
	readonly originalPrompt = vi.fn(async (_text: string, _options?: unknown) => {});
	prompt = this.originalPrompt;
	readonly waitForIdle = vi.fn(async () => {});
	readonly dispose = vi.fn(async () => {});
	readonly agent = {
		state: { tools: toolNames.map((name) => ({ name })) },
	};
	subscribeCount = 0;
	unsubscribeCount = 0;

	subscribe(listener: (event: AgentSessionEvent) => void): () => void {
		this.subscribeCount += 1;
		this.listeners.add(listener);
		return () => {
			if (this.listeners.delete(listener)) this.unsubscribeCount += 1;
		};
	}

	async followUp(text: string): Promise<void> {
		this.followUps.push(text);
	}

	emit(event: AgentSessionEvent): void {
		for (const listener of [...this.listeners]) listener(event);
	}
}

interface FakeRuntimeFixture {
	readonly runtime: AgentSessionRuntime;
	readonly session: FakeSession;
	readonly dispose: ReturnType<typeof vi.fn>;
	readonly switchSession: ReturnType<typeof vi.fn>;
	readonly importFromJsonl: ReturnType<typeof vi.fn>;
}

function fakeRuntimeFixture(): FakeRuntimeFixture {
	const session = new FakeSession();
	let rebind: ((session: AgentSession) => Promise<void>) | undefined;
	const dispose = vi.fn(async () => {
		for (const listener of [...session.listeners]) session.listeners.delete(listener);
	});
	const runtime = Object.create(AgentSessionRuntime.prototype) as AgentSessionRuntime;
	Object.defineProperty(runtime, "session", {
		get: () => session as unknown as AgentSession,
	});
	runtime.setRebindSession = (callback) => {
		rebind = callback;
	};
	runtime.dispose = dispose;
	const switchSession = vi.fn(async () => ({ cancelled: false }));
	const importFromJsonl = vi.fn(async () => ({ cancelled: false }));
	runtime.switchSession = switchSession;
	runtime.importFromJsonl = importFromJsonl;
	Object.defineProperty(runtime, "rebind", { get: () => rebind });
	return { runtime, session, dispose, switchSession, importFromJsonl };
}

async function createWithFakeRuntime(app: ArchivistContainer): Promise<FakeRuntimeFixture> {
	const fixture = fakeRuntimeFixture();
	vi.mocked(createAgentSessionRuntime).mockResolvedValueOnce(fixture.runtime);
	await createArchivistRuntime(app, app.layout.home, selection);
	return fixture;
}

function searchEvent(
	queryRunId: string,
	toolCallId = `${queryRunId}-search-call`,
): Extract<AgentSessionEvent, { type: "tool_execution_end" }> {
	return {
		type: "tool_execution_end",
		toolCallId,
		toolName: "search_corpus",
		result: {
			content: [],
			details: { kind: "search", outcome: "success", queryRunId, evidence: [] },
		},
		isError: false,
	};
}

function firstTextContent(result: AgentToolResult<unknown>): string {
	const content = result.content[0];
	if (content?.type !== "text") throw new Error("Expected text tool content.");
	return content.text;
}

function userMessageEvent(text: string): AgentSessionEvent {
	return {
		type: "message_start",
		message: {
			role: "user",
			content: [{ type: "text", text }],
			timestamp: 0,
		},
	};
}

type AssistantAgentEndEvent = Extract<AgentSessionEvent, { type: "agent_end" }> & {
	messages: [Extract<AgentSessionEvent, { type: "agent_end" }>["messages"][number] & {
		role: "assistant";
	}];
};

function agentEndEvent({
	willRetry = false,
	stopReason = "stop",
}: {
	willRetry?: boolean;
	stopReason?: "stop" | "error" | "aborted";
} = {}): AssistantAgentEndEvent {
	return {
		type: "agent_end",
		willRetry,
		messages: [{
			role: "assistant",
			content: [],
			api: "openai-responses",
			provider: "openai",
			model: selection.modelId,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason,
			timestamp: 0,
		}],
	};
}

function deferred<T>(): {
	readonly promise: Promise<T>;
	resolve(value: T): void;
	reject(error: unknown): void;
} {
	let resolvePromise: ((value: T) => void) | undefined;
	let rejectPromise: ((error: unknown) => void) | undefined;
	const promise = new Promise<T>((resolve, reject) => {
		resolvePromise = resolve;
		rejectPromise = reject;
	});
	return {
		promise,
		resolve(value) {
			if (resolvePromise === undefined) throw new Error("Deferred promise already resolved.");
			resolvePromise(value);
			resolvePromise = undefined;
			rejectPromise = undefined;
		},
		reject(error) {
			if (rejectPromise === undefined) throw new Error("Deferred promise already settled.");
			rejectPromise(error);
			resolvePromise = undefined;
			rejectPromise = undefined;
		},
	};
}

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
	vi.mocked(createAgentSessionFromServices).mockClear();
	vi.mocked(createAgentSessionRuntime).mockClear();
});

it("isolates Pi managers and resources while using the launch directory and Archivist tools", async () => {
	const app = await appWithCredential();
	const launchCwd = resolve(app.layout.home, "launch-workspace");
	await mkdir(launchCwd);
	const originalModelCreate = ModelRuntime.create.bind(ModelRuntime);
	const modelCreates: CreateModelRuntimeOptions[] = [];
	vi.spyOn(ModelRuntime, "create").mockImplementation(async (options) => {
		modelCreates.push(options ?? {});
		return originalModelCreate(options);
	});
	const originalSessionCreate = SessionManager.create.bind(SessionManager);
	const sessionCreates: unknown[][] = [];
	vi.spyOn(SessionManager, "create").mockImplementation((...args) => {
		sessionCreates.push(args);
		return originalSessionCreate(...args);
	});
	const settingsCreates = vi.spyOn(SettingsManager, "create");
	const settingsInMemory = vi.spyOn(SettingsManager, "inMemory");
	vi.spyOn(ModelRuntime.prototype, "getAvailable").mockRejectedValue(
		new Error("getAvailable must not be called"),
	);

	const runtime = await createArchivistRuntime(app, launchCwd, selection);
	try {
		const sessionOptions = vi.mocked(createAgentSessionFromServices).mock.calls[0]?.[0];
		expect(sessionOptions?.tools).toEqual(expectedToolNames);
		expect(sessionOptions?.tools).toHaveLength(13);
		expect(sessionOptions?.tools).toContain("submit_grounded_answer");
		expect(modelCreates).toEqual([expect.objectContaining({
			credentials: expect.any(Object),
			modelsPath: null,
			allowModelNetwork: false,
		})]);
		expect(modelCreates[0]).not.toHaveProperty("authPath");
		expect(sessionCreates).toEqual([[launchCwd, app.layout.sessionsDir]]);
		expect(settingsCreates).not.toHaveBeenCalled();
		expect(settingsInMemory).not.toHaveBeenCalled();
		expect(runtime.services.settingsManager.isProjectTrusted()).toBe(false);
		expect(runtime.cwd).toBe(launchCwd);
		expect(runtime.services.agentDir).toBe(dirname(app.layout.piAuth));
		expect(runtime.services.modelRuntime).toBe(runtime.session.modelRuntime);
		expect(runtime.session.model).toMatchObject({ provider: "openai", id: selection.modelId });
		expect(runtime.session.thinkingLevel).toBe("medium");
		expect(runtime.session.sessionManager.getCwd()).toBe(launchCwd);
		expect(runtime.session.sessionManager.getSessionDir()).toBe(app.layout.sessionsDir);
		expect(runtime.session.getActiveToolNames()).toEqual(
			expect.arrayContaining(expectedToolNames),
		);
		expect(runtime.session.getActiveToolNames()).toHaveLength(13);
		expect(runtime.session.agent.state.tools.map((tool) => tool.name)).toEqual(
			expect.arrayContaining(expectedToolNames),
		);
		expect(runtime.session.resourceLoader.getAgentsFiles().agentsFiles).toEqual([
			expect.objectContaining({
				path: resolve("resources/main-agent/AGENTS.md"),
			}),
		]);
		const policy = runtime.session.resourceLoader.getAgentsFiles().agentsFiles[0]?.content.replace(/\r\n/g, "\n");
		expect(policy).toContain("You are a closed-world Archivist agent. Use only these thirteen tools:");
		expect(policy).toContain("For a corpus question, search and read evidence as needed, then call\n`submit_grounded_answer` with structured claims and exact issued evidence\nquotes. After calling `search_corpus` or `read_evidence`, finish the request\nby calling `submit_grounded_answer`; use `no_evidence` if evidence is\ninsufficient or `retrieval_error` if retrieval failed. Do not end with ordinary\nprose. Do not write answer prose before that call. After validation, present\nonly the validated answer supplied by Archivist. Cite only evidence IDs\nissued for the current request. If a current search result points to passage\ntext shown earlier, quote that text and cite the ID from the current result.");
		const loadedExtensions = runtime.session.resourceLoader.getExtensions().extensions;
		expect(loadedExtensions).toHaveLength(3);
		const publicationGuard = loadedExtensions.find((extension) => extension.handlers.has("message_end"));
		expect(publicationGuard?.hidden).toBe(true);
		const messageEnd = publicationGuard?.handlers.get("message_end")?.[0];
		expect(messageEnd).toBeDefined();
		runtime.services.publicationTurn.recordSearch({
			kind: "success",
			queryRunId: "shared-turn" as never,
			results: [],
		});
		const guarded = await messageEnd?.({
			type: "message_end",
			message: {
				...agentEndEvent().messages[0],
				content: [{ type: "text", text: "Unvalidated answer." }],
			},
		}, { hasPendingMessages: () => false } as never);
		expect(guarded).toMatchObject({
			message: { content: [] },
		});
	} finally {
		await runtime.dispose();
	}
});

it("creates a fresh in-memory normal runtime for evaluation", async () => {
	const app = await appWithCredential();
	const launchCwd = resolve(app.layout.home, "launch-workspace");
	await mkdir(launchCwd);
	const sessionCreates = vi.spyOn(SessionManager, "create");
	const inMemorySessions = vi.spyOn(SessionManager, "inMemory");

	const first = await createArchivistRuntime(app, launchCwd, selection, { inMemory: true });
	const second = await createArchivistRuntime(app, launchCwd, selection, { inMemory: true });
	try {
		expect(sessionCreates).not.toHaveBeenCalled();
		expect(inMemorySessions).toHaveBeenNthCalledWith(1, launchCwd);
		expect(inMemorySessions).toHaveBeenNthCalledWith(2, launchCwd);
		expect(first.session.sessionManager.isPersisted()).toBe(false);
		expect(first.session.sessionManager.getSessionFile()).toBeUndefined();
		expect(first.services.settingsManager.getCompactionEnabled()).toBe(false);
		expect(first.services.settingsManager.getRetryEnabled()).toBe(false);
		expect(first.session.model).toMatchObject({ provider: "openai", id: selection.modelId });
		expect(first.session.thinkingLevel).toBe("medium");
		expect(first.session.getActiveToolNames()).toEqual(expect.arrayContaining(expectedToolNames));
		expect(first.session.resourceLoader.getAgentsFiles().agentsFiles).toEqual([
			expect.objectContaining({ path: resolve("resources/main-agent/AGENTS.md") }),
		]);
		const created = vi.mocked(createAgentSessionFromServices).mock.calls;
		const firstTools = created[0]?.[0].customTools;
		const secondTools = created[1]?.[0].customTools;
		if (firstTools === undefined || secondTools === undefined) {
			throw new Error("Expected normal Archivist tools.");
		}
		expect(second.services.publicationTurn).not.toBe(first.services.publicationTurn);
		expect(second.services.publicationTurn.searches()).toEqual([]);
		const firstSearches = await Promise.all([
			executeTool(firstTools, "search_corpus", { question: "first search" }),
			executeTool(firstTools, "search_corpus", { question: "second search" }),
			executeTool(firstTools, "search_corpus", { question: "third search" }),
		]);
		expect(firstSearches.map(firstTextContent)).toEqual([
			expect.stringMatching(/^Search 1 of 3/),
			expect.stringMatching(/^Search 2 of 3/),
			expect.stringMatching(/^Search 3 of 3/),
		]);
		expect((await executeTool(firstTools, "search_corpus", {
			question: "fourth search",
		})).details).toMatchObject({ code: "ARCHIVIST_SEARCH_LIMIT" });
		expect(firstTextContent(await executeTool(secondTools, "search_corpus", {
			question: "fresh search",
		}))).toMatch(/^Search 1 of 3/);
		first.services.publicationTurn.recordSearch({
			kind: "success",
			queryRunId: "first-evaluation-turn" as never,
			results: [],
		});
	} finally {
		await Promise.all([first.dispose(), second.dispose()]);
	}
});

it("keeps new, resumed, and forked sessions in the launch directory and private session directory", async () => {
	const app = await appWithCredential();
	const launchCwd = resolve(app.layout.home, "launch-workspace");
	await mkdir(launchCwd);
	const runtime = await createArchivistRuntime(app, launchCwd, selection);
	const expectPrivateLaunchSession = (): string => {
		const sessionManager = runtime.session.sessionManager;
		const sessionFile = sessionManager.getSessionFile();
		expect(runtime.cwd).toBe(launchCwd);
		expect(sessionManager.getCwd()).toBe(launchCwd);
		expect(sessionManager.getSessionDir()).toBe(app.layout.sessionsDir);
		expect(sessionFile).toEqual(expect.any(String));
		expect(dirname(sessionFile as string)).toBe(app.layout.sessionsDir);
		return sessionFile as string;
	};
	try {
		const expectEnabledTools = (): void => {
			expect(runtime.session.getActiveToolNames()).toEqual(
				expect.arrayContaining(expectedToolNames),
			);
			expect(runtime.session.getActiveToolNames()).toHaveLength(13);
		};
		const initialSession = expectPrivateLaunchSession();
		expectEnabledTools();

		await runtime.newSession();
		expectPrivateLaunchSession();
		expectEnabledTools();

		await runtime.switchSession(initialSession);
		expectPrivateLaunchSession();
		expectEnabledTools();

		const forkEntry = runtime.session.sessionManager.appendMessage(agentEndEvent().messages[0]);
		await runtime.fork(forkEntry, { position: "at" });
		expectPrivateLaunchSession();
		expectEnabledTools();
	} finally {
		await runtime.dispose();
	}
});

it("starts without configuration with the bundled policy and all thirteen tools", async () => {
	const app = await makeOfflineContainer({
		embeddings: new DeterministicFakeEmbeddingProvider(),
	});

	const runtime = await createArchivistRuntime(app, app.layout.home);
	try {
		expect(runtime.modelFallbackMessage).toBe(
			"No authenticated model is selected. Use /login, then /model. Corpus import and search require an OpenAI API key from /login openai.",
		);
		expect(runtime.session.getActiveToolNames()).toEqual(
			expect.arrayContaining(expectedToolNames),
		);
		expect(runtime.session.getActiveToolNames()).toHaveLength(13);
		expect(runtime.session.agent.state.tools.map((tool) => tool.name)).toEqual(
			expect.arrayContaining(expectedToolNames),
		);
		expect(runtime.session.resourceLoader.getAgentsFiles().agentsFiles).toEqual([
			expect.objectContaining({ path: resolve("resources/main-agent/AGENTS.md") }),
		]);
	} finally {
		await runtime.dispose();
	}
});

it("does not use ambient Pi files or environment credentials without configuration", async () => {
	const app = await makeOfflineContainer({
		embeddings: new DeterministicFakeEmbeddingProvider(),
	});
	const projectPi = resolve(app.layout.home, ".pi");
	const ambientHome = resolve(app.layout.home, "ambient-global-home");
	const ambientAgent = resolve(ambientHome, ".pi", "agent");
	await Promise.all([mkdir(projectPi), mkdir(ambientAgent, { recursive: true })]);
	await Promise.all([
		writeFile(resolve(projectPi, "settings.json"), JSON.stringify({
			defaultProvider: "anthropic",
			defaultModel: "claude-project",
			defaultThinkingLevel: "high",
		})),
		writeFile(resolve(ambientAgent, "settings.json"), JSON.stringify({
			defaultProvider: "openai",
			defaultModel: "gpt-global",
			defaultThinkingLevel: "low",
		})),
		writeFile(resolve(ambientAgent, "auth.json"), JSON.stringify({
			openai: { type: "api_key", key: "ambient-file-secret" },
		})),
		writeFile(resolve(ambientAgent, "models.json"), JSON.stringify({ providers: {} })),
		writeFile(resolve(app.layout.home, "AGENTS.md"), "ambient policy"),
	]);
	const oldHome = process.env.HOME;
	const oldOpenAiKey = process.env.OPENAI_API_KEY;
	const oldAnthropicKey = process.env.ANTHROPIC_API_KEY;
	process.env.HOME = ambientHome;
	process.env.OPENAI_API_KEY = "ambient-openai-secret";
	process.env.ANTHROPIC_API_KEY = "ambient-anthropic-secret";
	try {
		const runtime = await createArchivistRuntime(app, app.layout.home);
		try {
			expect(await runtime.services.modelRuntime.listCredentials()).toEqual([]);
			expect(runtime.session.resourceLoader.getAgentsFiles().agentsFiles).toEqual([
				expect.objectContaining({ path: resolve("resources/main-agent/AGENTS.md") }),
			]);
		} finally {
			await runtime.dispose();
		}
	} finally {
		if (oldHome === undefined) delete process.env.HOME;
		else process.env.HOME = oldHome;
		if (oldOpenAiKey === undefined) delete process.env.OPENAI_API_KEY;
		else process.env.OPENAI_API_KEY = oldOpenAiKey;
		if (oldAnthropicKey === undefined) delete process.env.ANTHROPIC_API_KEY;
		else process.env.ANTHROPIC_API_KEY = oldAnthropicKey;
	}
});

it("restores a complete built-in provider, model, and thinking selection", async () => {
	const app = await appWithCredential();
	await writeFile(app.layout.piSettings, JSON.stringify({
		defaultProvider: "openai",
		defaultModel: selection.modelId,
		defaultThinkingLevel: "medium",
		theme: "dark",
	}), { mode: 0o600 });
	await mkdir(resolve(app.layout.home, ".pi"));
	await writeFile(resolve(app.layout.home, ".pi", "settings.json"), JSON.stringify({
		defaultProvider: "foreign",
		defaultModel: "foreign-model",
		defaultThinkingLevel: "high",
	}));

	const runtime = await createArchivistRuntime(app, app.layout.home);
	try {
		expect(runtime.session.model).toMatchObject({ provider: "openai", id: selection.modelId });
		expect(runtime.session.thinkingLevel).toBe("medium");
		expect(runtime.services.settingsManager.getGlobalSettings()).toMatchObject({
			defaultProvider: "openai",
			defaultModel: selection.modelId,
			defaultThinkingLevel: "medium",
			theme: "dark",
		});
		expect(runtime.services.settingsManager.getProjectSettings()).toEqual({});
	} finally {
		await runtime.dispose();
	}
});

it("persists model selection before disposal and changes the current session immediately", async () => {
	const app = await appWithCredential();
	const runtime = await createArchivistRuntime(app, app.layout.home, selection);
	const selected = runtime.services.modelRuntime.getModel("openai", "gpt-5.5");
	if (selected === undefined) throw new Error("Expected a second authenticated model.");
	try {
		await runtime.session.setModel(selected, { persist: true });
		expect(runtime.session.model).toMatchObject({ provider: "openai", id: "gpt-5.5" });
	} finally {
		await runtime.dispose();
	}

	const restored = await createArchivistRuntime(app, app.layout.home);
	try {
		expect(restored.session.model).toMatchObject({ provider: "openai", id: "gpt-5.5" });
		expect(restored.services.settingsManager.getDefaultProvider()).toBe("openai");
		expect(restored.services.settingsManager.getDefaultModel()).toBe("gpt-5.5");
	} finally {
		await restored.dispose();
	}
});

it("uses the latest live model and thinking settings for a new blank session", async () => {
	const app = await appWithCredential();
	const runtime = await createArchivistRuntime(app, app.layout.home, selection);
	const selected = runtime.services.modelRuntime.getModel("openai", "gpt-5.5");
	if (selected === undefined) throw new Error("Expected a second authenticated model.");
	try {
		await runtime.session.setModel(selected, { persist: true });
		runtime.session.setThinkingLevel("low", { persist: true });

		await runtime.newSession();

		expect(runtime.session.model).toMatchObject({ provider: "openai", id: "gpt-5.5" });
		expect(runtime.session.thinkingLevel).toBe("low");
	} finally {
		await runtime.dispose();
	}
});

it("keeps runtime publication state private to the current session", async () => {
	const app = await appWithCredential();
	const runtime = await createArchivistRuntime(app, app.layout.home, selection);
	const publicationTurn = runtime.services.publicationTurn;
	const searched = await app.search.search("What does the corpus say?");
	try {
		publicationTurn.recordSearch(searched);
		expect(publicationTurn.searches()).toHaveLength(1);

		await runtime.newSession();

		expect(runtime.services.publicationTurn).toBe(publicationTurn);
		expect(runtime.services.publicationTurn.searches()).toEqual([]);
	} finally {
		await runtime.dispose();
	}
});

it("persists thinking selection before disposal and changes the current session immediately", async () => {
	const app = await appWithCredential();
	const runtime = await createArchivistRuntime(app, app.layout.home, selection);
	try {
		runtime.session.setThinkingLevel("low", { persist: true });
		expect(runtime.session.thinkingLevel).toBe("low");
	} finally {
		await runtime.dispose();
	}

	const restored = await createArchivistRuntime(app, app.layout.home);
	try {
		expect(restored.session.thinkingLevel).toBe("low");
		expect(restored.services.settingsManager.getDefaultThinkingLevel()).toBe("low");
	} finally {
		await restored.dispose();
	}
});

it("reports settings failure before provider use on the next ordinary prompt", async () => {
	const app = await appWithCredential();
	const runtime = await createArchivistRuntime(app, app.layout.home, selection);
	const settings = runtime.services.settingsManager;
	vi.spyOn(settings, "flush").mockResolvedValue();
	vi.spyOn(settings, "drainErrors").mockReturnValueOnce([{
		scope: "global",
		error: new Error("private write failure"),
	}]);

	try {
		await expect(runtime.session.prompt("ordinary question"))
			.rejects.toMatchObject({ code: "ARCHIVIST_PI_SETTINGS_INVALID" });
	} finally {
		await runtime.dispose();
	}
});

it("drains settings errors after a flush rejection before provider use", async () => {
	const app = await appWithCredential();
	const runtime = await createArchivistRuntime(app, app.layout.home, selection);
	const settings = runtime.services.settingsManager;
	const drainErrors = vi.spyOn(settings, "drainErrors").mockReturnValue([]);
	vi.spyOn(settings, "flush").mockRejectedValueOnce(new Error("private write failure"));

	try {
		await expect(runtime.session.prompt("ordinary question"))
			.rejects.toMatchObject({ code: "ARCHIVIST_PI_SETTINGS_INVALID" });
		expect(drainErrors).toHaveBeenCalledOnce();
	} finally {
		await runtime.dispose();
	}
});

it("reports settings failure during disposal while still cleaning snapshots and sharing concurrent callers", async () => {
	const app = await appWithCredential();
	await writeFile(app.layout.piModels, '{"providers":{}}', { mode: 0o600 });
	const runtime = await createArchivistRuntime(app, app.layout.home, selection);
	const settings = runtime.services.settingsManager;
	vi.spyOn(settings, "flush").mockResolvedValue();
	vi.spyOn(settings, "drainErrors").mockReturnValueOnce([{
		scope: "global",
		error: new Error("private write failure"),
	}]);

	const first = runtime.dispose();
	const second = runtime.dispose();
	await expect(first).rejects.toMatchObject({ code: "ARCHIVIST_PI_SETTINGS_INVALID" });
	await expect(second).rejects.toMatchObject({ code: "ARCHIVIST_PI_SETTINGS_INVALID" });
	expect(second).toBe(first);
});

it("keeps Pi disposal failure primary while draining settings errors and cleaning the model snapshot", async () => {
	const app = await appWithCredential();
	await writeFile(app.layout.piModels, '{"providers":{}}', { mode: 0o600 });
	let modelsPath: string | null | undefined;
	const originalCreate = ModelRuntime.create.bind(ModelRuntime);
	vi.spyOn(ModelRuntime, "create").mockImplementation(async (options) => {
		modelsPath = options?.modelsPath;
		return originalCreate(options);
	});
	const primary = Object.assign(new Error("Pi disposal failed"), {
		code: "ARCHIVIST_PI_DISPOSAL_FAILED",
	});
	vi.spyOn(AgentSessionRuntime.prototype, "dispose").mockRejectedValueOnce(primary);
	const runtime = await createArchivistRuntime(app, app.layout.home, selection);
	const settings = runtime.services.settingsManager;
	vi.spyOn(settings, "flush").mockResolvedValue();
	vi.spyOn(settings, "drainErrors").mockReturnValueOnce([{
		scope: "global",
		error: new Error("private write failure"),
	}]);

	await expect(runtime.dispose()).rejects.toBe(primary);
	if (modelsPath === null || modelsPath === undefined) throw new Error("Expected snapshot path.");
	await expect(lstat(modelsPath)).rejects.toMatchObject({ code: "ENOENT" });
	await expect(lstat(dirname(modelsPath))).rejects.toMatchObject({ code: "ENOENT" });
});

it("opens unconfigured for a partial selection", async () => {
	const app = await appWithCredential();
	await writeFile(app.layout.piSettings, JSON.stringify({
		defaultProvider: "partial-provider",
	}), { mode: 0o600 });

	const runtime = await createArchivistRuntime(app, app.layout.home);
	try {
		expect(runtime.session.model).not.toMatchObject({ provider: "partial-provider" });
	} finally {
		await runtime.dispose();
	}
});

it("opens unconfigured when a saved provider is not a string", async () => {
	const app = await appWithCredential();
	await writeFile(app.layout.piSettings, JSON.stringify({
		defaultProvider: 7,
		defaultModel: "gpt-5",
		defaultThinkingLevel: "medium",
	}), { mode: 0o600 });

	const runtime = await createArchivistRuntime(app, app.layout.home);
	await runtime.dispose();
});

it("opens unconfigured when a saved provider and model are unavailable", async () => {
	const app = await appWithCredential();
	await writeFile(app.layout.piSettings, JSON.stringify({
		defaultProvider: "openai",
		defaultModel: "not-a-real-model",
		defaultThinkingLevel: "medium",
	}), { mode: 0o600 });

	const runtime = await createArchivistRuntime(app, app.layout.home);
	try {
		expect(runtime.session.model).not.toMatchObject({
			provider: "openai",
			id: "not-a-real-model",
		});
	} finally {
		await runtime.dispose();
	}
});

async function expectSettingsFailureBeforeRuntime(
	app: ArchivistContainer,
	secret: string,
): Promise<void> {
	const modelCreate = vi.spyOn(ModelRuntime, "create");
	const failure = await createArchivistRuntime(app, app.layout.home, selection).catch((error) => error);
	expect(failure).toMatchObject({
		code: "ARCHIVIST_PI_SETTINGS_INVALID",
		message: "The isolated Pi settings are invalid.",
	});
	expect(JSON.stringify(failure)).not.toContain(secret);
	expect(JSON.stringify(failure)).not.toContain(app.layout.home);
	expect(modelCreate).not.toHaveBeenCalled();
	expect(createAgentSessionRuntime).not.toHaveBeenCalled();
}

it.skipIf(process.platform === "win32")(
	"rejects isolated settings symlinked to a normal ambient .pi settings file",
	async () => {
		const app = await appWithCredential();
		const ambientPi = resolve(app.layout.home, "..", "ambient-home", ".pi");
		await mkdir(ambientPi, { recursive: true });
		const target = resolve(ambientPi, "settings.json");
		await writeFile(target, '{"defaultProvider":"symlink-secret"}', { mode: 0o600 });
		await symlink(target, app.layout.piSettings);

		await expectSettingsFailureBeforeRuntime(app, "symlink-secret");
	},
);

it.skipIf(process.platform === "win32")(
	"rejects isolated settings whose mode is not exactly 0600",
	async () => {
		const app = await appWithCredential();
		await writeFile(app.layout.piSettings, "{}", { mode: 0o600 });
		await chmod(app.layout.piSettings, 0o640);

		await expectSettingsFailureBeforeRuntime(app, "mode-secret");
	},
);

it("rejects a nonregular isolated settings path", async () => {
	const app = await appWithCredential();
	await mkdir(app.layout.piSettings);

	await expectSettingsFailureBeforeRuntime(app, "nonregular-secret");
});

it.each([
	["malformed JSON", Buffer.from('{"private":"malformed-secret"', "utf8"), "malformed-secret"],
	["invalid UTF-8", Buffer.from([0x7b, 0x22, 0x78, 0x22, 0x3a, 0xff, 0x7d]), "invalid-utf8-secret"],
] as const)("rejects %s in isolated settings", async (_label, bytes, secret) => {
	const app = await appWithCredential();
	await writeFile(app.layout.piSettings, bytes, { mode: 0o600 });

	await expectSettingsFailureBeforeRuntime(app, secret);
});

it("rejects an oversized isolated settings file", async () => {
	const app = await appWithCredential();
	await writeFile(app.layout.piSettings, Buffer.alloc(1_048_577, 0x20), {
		mode: 0o600,
	});

	await expectSettingsFailureBeforeRuntime(app, "oversized-secret");
});

async function expectModelsFailureBeforeRuntime(
	app: ArchivistContainer,
	secret: string,
): Promise<void> {
	const modelCreate = vi.spyOn(ModelRuntime, "create");
	const failure = await createArchivistRuntime(app, app.layout.home, selection).catch((error) => error);
	expect(failure).toMatchObject({
		code: "ARCHIVIST_PI_MODELS_INVALID",
		message: "The isolated Pi model configuration is invalid.",
	});
	expect(JSON.stringify(failure)).not.toContain(secret);
	expect(JSON.stringify(failure)).not.toContain(app.layout.home);
	expect(modelCreate).not.toHaveBeenCalled();
	expect(createAgentSessionRuntime).not.toHaveBeenCalled();
}

it.skipIf(process.platform === "win32")(
	"rejects a models symlink substituted after container creation before ModelRuntime", async () => {
		const app = await appWithCredential();
		const target = resolve(app.layout.home, "ambient-models.json");
		await writeFile(target, '{"providers":{}}', { mode: 0o600 });
		await symlink(target, app.layout.piModels);

		await expectModelsFailureBeforeRuntime(app, "models-symlink-secret");
	},
);

it.skipIf(process.platform === "win32")(
	"rejects settings before models when their shared Pi parent is no longer private",
	async () => {
		const app = await appWithCredential();
		await writeFile(app.layout.piModels, '{"providers":{}}', { mode: 0o600 });
		await chmod(dirname(app.layout.piModels), 0o755);

		await expectSettingsFailureBeforeRuntime(app, "models-parent-secret");
	},
);

it.skipIf(process.platform === "win32")(
	"rejects wrong mode isolated models without exposing content",
	async () => {
		const app = await appWithCredential();
		const secret = "models-mode-secret";
		await writeFile(app.layout.piModels, JSON.stringify({ private: secret }), { mode: 0o600 });
		await chmod(app.layout.piModels, 0o640);

		await expectModelsFailureBeforeRuntime(app, secret);
	},
);

it.each([
	["nonregular path", async (path: string) => { await unlink(path); await mkdir(path); }, "models-directory-secret"],
	["malformed JSON", async (path: string) => writeFile(path, '{"private":"models-malformed-secret"', { mode: 0o600 }), "models-malformed-secret"],
	["invalid UTF-8", async (path: string) => writeFile(path, Buffer.from([0x7b, 0x22, 0x78, 0x22, 0x3a, 0xff, 0x7d]), { mode: 0o600 }), "models-invalid-utf8-secret"],
	["oversized content", async (path: string) => writeFile(path, `models-oversized-secret${" ".repeat(1_048_576)}`, { mode: 0o600 }), "models-oversized-secret"],
] as const)("rejects %s isolated models without exposing content", async (_label, alter, secret) => {
	const app = await appWithCredential();
	await writeFile(app.layout.piModels, JSON.stringify({ private: secret }), {
		mode: 0o600,
	});
	await alter(app.layout.piModels);

	await expectModelsFailureBeforeRuntime(app, secret);
});

it("restores a custom model from an isolated snapshot that survives original replacement", async () => {
	const source = '{"providers":{"openai":{"models":[{"id":"snapshot-model"}]}}}';
	const replacement = '{"providers":{"openai":{"models":[{"id":"replacement-model"}]}}}';
	const app = await appWithCredential({ type: "api_key", key: "snapshot-key" });
	await writeFile(app.layout.piSettings, JSON.stringify({
		defaultProvider: "openai",
		defaultModel: "snapshot-model",
		defaultThinkingLevel: "off",
	}), { mode: 0o600 });
	await writeFile(app.layout.piModels, source, { mode: 0o600 });
	const originalCreate = ModelRuntime.create.bind(ModelRuntime);
	let modelsPath: string | null | undefined;
	vi.spyOn(ModelRuntime, "create").mockImplementation(async (options) => {
		modelsPath = options?.modelsPath;
		return originalCreate(options);
	});

	const runtime = await createArchivistRuntime(app, app.layout.home);
	try {
		if (modelsPath === null || modelsPath === undefined) throw new Error("Expected snapshot path.");
		expect(runtime.session.model).toMatchObject({ provider: "openai", id: "snapshot-model" });
		expect(runtime.session.thinkingLevel).toBe("off");
		expect(modelsPath).not.toBe(app.layout.piModels);
		expect(await readFile(modelsPath, "utf8")).toBe(source);
		if (process.platform !== "win32") {
			expect((await lstat(modelsPath)).mode & 0o777).toBe(0o600);
			expect((await lstat(dirname(modelsPath))).mode & 0o777).toBe(0o700);
		}
		await writeFile(app.layout.piModels, replacement, { mode: 0o600 });
		await runtime.services.modelRuntime.refresh({ allowNetwork: false });
		expect(runtime.services.modelRuntime.getModel("openai", "snapshot-model")).toBeDefined();
		expect(runtime.services.modelRuntime.getModel("openai", "replacement-model")).toBeUndefined();
	} finally {
		const disposal = runtime.dispose();
		await disposal;
		expect(runtime.dispose()).toBe(disposal);
	}
});

it("cleans a model snapshot after runtime creation failure", async () => {
	const app = await appWithCredential();
	await writeFile(app.layout.piModels, '{"providers":{}}', { mode: 0o600 });
	let modelsPath: string | null | undefined;
	vi.spyOn(ModelRuntime, "create").mockImplementation(async (options) => {
		modelsPath = options?.modelsPath;
		throw new Error("model runtime creation failed");
	});

	await expect(createArchivistRuntime(app, app.layout.home, selection)).rejects.toThrow("model runtime creation failed");
	if (modelsPath === null || modelsPath === undefined) throw new Error("Expected snapshot path.");
	await expect(lstat(modelsPath)).rejects.toMatchObject({ code: "ENOENT" });
	await expect(lstat(dirname(modelsPath))).rejects.toMatchObject({ code: "ENOENT" });
});

it("cleans a model snapshot after Pi runtime creation failure", async () => {
	const app = await appWithCredential();
	await writeFile(app.layout.piModels, '{"providers":{}}', { mode: 0o600 });
	let modelsPath: string | null | undefined;
	const originalCreate = ModelRuntime.create.bind(ModelRuntime);
	vi.spyOn(ModelRuntime, "create").mockImplementation(async (options) => {
		modelsPath = options?.modelsPath;
		return originalCreate(options);
	});
	vi.mocked(createAgentSessionRuntime).mockRejectedValueOnce(
		new Error("Pi runtime creation failed"),
	);

	await expect(createArchivistRuntime(app, app.layout.home, selection)).rejects.toThrow("Pi runtime creation failed");
	if (modelsPath === null || modelsPath === undefined) throw new Error("Expected snapshot path.");
	await expect(lstat(modelsPath)).rejects.toMatchObject({ code: "ENOENT" });
	await expect(lstat(dirname(modelsPath))).rejects.toMatchObject({ code: "ENOENT" });
});

it("shares concurrent and subsequent disposal while preserving the primary error", async () => {
	const app = await appWithCredential();
	await writeFile(app.layout.piModels, '{"providers":{}}', { mode: 0o600 });
	const fixture = fakeRuntimeFixture();
	const disposal = deferred<void>();
	fixture.dispose.mockImplementation(() => disposal.promise);
	let modelsPath: string | null | undefined;
	const originalCreate = ModelRuntime.create.bind(ModelRuntime);
	vi.spyOn(ModelRuntime, "create").mockImplementation(async (options) => {
		modelsPath = options?.modelsPath;
		return originalCreate(options);
	});
	vi.mocked(createAgentSessionRuntime).mockResolvedValueOnce(fixture.runtime);

	await createArchivistRuntime(app, app.layout.home, selection);
	if (modelsPath === null || modelsPath === undefined) throw new Error("Expected snapshot path.");
	const first = fixture.runtime.dispose();
	let secondSettled = false;
	const second = fixture.runtime.dispose().then(
		() => { secondSettled = true; },
		(error) => { secondSettled = true; throw error; },
	);
	await Promise.resolve();
	const secondSettledBeforeRelease = secondSettled;
	const primary = Object.assign(new Error("Pi runtime disposal failed"), {
		code: "ARCHIVIST_PI_DISPOSAL_FAILED",
	});
	disposal.reject(primary);
	const [firstError, secondError] = await Promise.all([
		first.catch((error) => error),
		second.catch((error) => error),
	]);

	expect(secondSettledBeforeRelease).toBe(false);
	expect(firstError).toBe(primary);
	expect(secondError).toBe(primary);
	expect(code(firstError)).toBe("ARCHIVIST_PI_DISPOSAL_FAILED");
	await expect(lstat(modelsPath)).rejects.toMatchObject({ code: "ENOENT" });
	await expect(lstat(dirname(modelsPath))).rejects.toMatchObject({ code: "ENOENT" });
	expect(fixture.runtime.dispose()).toBe(first);
	expect(fixture.dispose).toHaveBeenCalledOnce();
});

it("cleans a model snapshot exactly once after Pi runtime disposal and preserves its error", async () => {
	const app = await appWithCredential();
	await writeFile(app.layout.piModels, '{"providers":{}}', { mode: 0o600 });
	const fixture = fakeRuntimeFixture();
	const primary = new Error("Pi runtime disposal failed");
	fixture.dispose.mockRejectedValueOnce(primary);
	let modelsPath: string | null | undefined;
	const originalCreate = ModelRuntime.create.bind(ModelRuntime);
	vi.spyOn(ModelRuntime, "create").mockImplementation(async (options) => {
		modelsPath = options?.modelsPath;
		return originalCreate(options);
	});
	vi.mocked(createAgentSessionRuntime).mockResolvedValueOnce(fixture.runtime);

	await createArchivistRuntime(app, app.layout.home, selection);
	if (modelsPath === null || modelsPath === undefined) throw new Error("Expected snapshot path.");
	await expect(fixture.runtime.dispose()).rejects.toBe(primary);
	await expect(lstat(modelsPath)).rejects.toMatchObject({ code: "ENOENT" });
	await expect(lstat(dirname(modelsPath))).rejects.toMatchObject({ code: "ENOENT" });
	await expect(fixture.runtime.dispose()).rejects.toBe(primary);
	expect(fixture.dispose).toHaveBeenCalledOnce();
});

async function expectAuthFailureBeforeRuntime(
	app: ArchivistContainer,
	secret: string,
): Promise<void> {
	const modelCreate = vi.spyOn(ModelRuntime, "create");
	const failure = await createArchivistRuntime(app, app.layout.home, selection).catch((error) => error);
	expect(failure).toMatchObject({
		code: "ARCHIVIST_PI_AUTH_INVALID",
	});
	expect(JSON.stringify(failure)).not.toContain(secret);
	expect(JSON.stringify(failure)).not.toContain(app.layout.home);
	expect(modelCreate).not.toHaveBeenCalled();
	expect(createAgentSessionRuntime).not.toHaveBeenCalled();
}

it("allows an explicit selection without an auth file", async () => {
	const app = await appWithCredential();
	await unlink(app.layout.piAuth);

	const runtime = await createArchivistRuntime(app, app.layout.home, selection);
	await runtime.dispose();
});

it.skipIf(process.platform === "win32")(
	"rejects an auth symlink substituted after container creation", async () => {
		const app = await appWithCredential();
		const target = resolve(app.layout.home, "ambient-auth.json");
		await writeFile(target, '{"openai":{"type":"api_key","key":"symlink-secret"}}', {
			mode: 0o600,
		});
		await unlink(app.layout.piAuth);
		await symlink(target, app.layout.piAuth);

		await expectAuthFailureBeforeRuntime(app, "symlink-secret");
	},
);

it.skipIf(process.platform === "win32")(
	"rejects an auth file whose mode is not exactly 0600",
	async () => {
		const app = await appWithCredential();
		await chmod(app.layout.piAuth, 0o640);

		await expectAuthFailureBeforeRuntime(app, "sk-offline-test");
	},
);

it("rejects a nonregular auth path", async () => {
	const app = await appWithCredential();
	await unlink(app.layout.piAuth);
	await mkdir(app.layout.piAuth);

	await expectAuthFailureBeforeRuntime(app, "nonregular-secret");
});

it.each([
	["malformed JSON", Buffer.from('{"openai":"malformed-secret"', "utf8"), "malformed-secret"],
	["invalid UTF-8", Buffer.from([0x7b, 0x22, 0x78, 0x22, 0x3a, 0xff, 0x7d]), "invalid-utf8-secret"],
] as const)("rejects %s in isolated auth", async (_label, bytes, secret) => {
	const app = await appWithCredential();
	await writeFile(app.layout.piAuth, bytes, { mode: 0o600 });

	await expectAuthFailureBeforeRuntime(app, secret);
});

it("rejects an oversized auth file without exposing its contents", async () => {
	const app = await appWithCredential();
	const secret = "oversized-auth-secret";
	await writeFile(app.layout.piAuth, `${secret}${" ".repeat(65_536)}`, {
		mode: 0o600,
	});

	await expectAuthFailureBeforeRuntime(app, secret);
});

it("persists selected OAuth credential refreshes in the isolated store", async () => {
	const app = await appWithCredential({
		type: "oauth",
		access: "old-access",
		refresh: "old-refresh",
		expires: 1,
	});
	const originalModelCreate = ModelRuntime.create.bind(ModelRuntime);
	let options: CreateModelRuntimeOptions | undefined;
	vi.spyOn(ModelRuntime, "create").mockImplementation(async (captured) => {
		options = captured;
		return originalModelCreate(captured);
	});

	const fixture = await createWithFakeRuntime(app);
	const credentials = options?.credentials;
	if (credentials === undefined) throw new Error("Expected isolated credentials.");
	await credentials.modify("openai", async (current) => ({
		...current,
		type: "oauth",
		access: "refreshed-access",
		refresh: "refreshed-refresh",
		expires: 2,
	}));

	expect(await credentials.read("openai")).toEqual({
		type: "oauth",
		access: "refreshed-access",
		refresh: "refreshed-refresh",
		expires: 2,
	});
	expect(JSON.parse(await readFile(app.layout.piAuth, "utf8"))).toEqual({
		openai: {
			type: "oauth",
			access: "refreshed-access",
			refresh: "refreshed-refresh",
			expires: 2,
		},
	});
	await credentials.delete("openai");
	expect(await credentials.read("openai")).toBeUndefined();
	expect(JSON.parse(await readFile(app.layout.piAuth, "utf8"))).toEqual({});
	expect(fixture.session.subscribeCount).toBe(1);
});

it.each([
	[{ type: "oauth", access: "", refresh: "refresh", expires: Date.now() + 60_000 }, "malformed OAuth"],
	[{ type: "unknown", key: "secret" }, "unknown type"],
] as const)("rejects a structurally invalid stored %s credential", async (credential, _label) => {
	const app = await appWithCredential(credential);
	await expect(createArchivistRuntime(app, app.layout.home, selection)).rejects.toMatchObject({
		code: "ARCHIVIST_PI_AUTH_INVALID",
	});
});

it.each([
	{ type: "api_key", key: "sk-literal-offline" },
	{ type: "oauth", access: "access", refresh: "refresh", expires: Date.now() + 60_000 },
] as const)("accepts a direct stored $type credential", async (credential) => {
	const app = await appWithCredential(credential);
	const fixture = await createWithFakeRuntime(app);
	expect(fixture.session.subscribeCount).toBe(1);
});

it.each([
	["command API key", { type: "api_key", key: "!security find-generic-password" }],
	["interpolated API key", { type: "api_key", key: "$OPENAI_API_KEY" }],
	["empty API key", { type: "api_key", key: "" }],
] as const)("prompt guard blocks ordinary text with an unusable isolated %s", async (_label, credential) => {
	const app = await appWithCredential(credential);
	const fixture = await createWithFakeRuntime(app);
	const preflightResult = vi.fn();
	const search = vi.spyOn(app.search, "search");
	const traceStart = vi.spyOn(app.traces, "start");

	let rejection: unknown;
	try {
		await (fixture.session as unknown as AgentSession).prompt("ordinary question", {
			preflightResult,
		});
	} catch (error) {
		rejection = error;
	}

	expect(rejection).toBeInstanceOf(Error);
	expect(rejection).toMatchObject({
		code: "ARCHIVIST_PI_AUTH_REQUIRED",
		message: "Sign in to the selected provider before sending a prompt.",
	});
	expect(preflightResult).toHaveBeenCalledExactlyOnceWith("handled");
	expect(fixture.session.originalPrompt).not.toHaveBeenCalled();
	expect(fixture.session.listeners.size).toBe(1);
	expect(search).not.toHaveBeenCalled();
	expect(traceStart).not.toHaveBeenCalled();
});

it("activates the same session's prompt guard after login through the live credential store", async () => {
	const app = await makeOfflineContainer({
		embeddings: new DeterministicFakeEmbeddingProvider(),
	});
	const originalModelCreate = ModelRuntime.create.bind(ModelRuntime);
	let credentials: CreateModelRuntimeOptions["credentials"] | undefined;
	vi.spyOn(ModelRuntime, "create").mockImplementation(async (options) => {
		credentials = options?.credentials;
		return originalModelCreate(options);
	});
	const fixture = await createWithFakeRuntime(app);
	if (credentials === undefined) throw new Error("Expected live isolated credentials.");

	await expect((fixture.session as unknown as AgentSession).prompt("before login")).rejects
		.toMatchObject({ code: "ARCHIVIST_PI_AUTH_REQUIRED" });
	await credentials.modify(selection.provider, async () => ({
		type: "api_key",
		key: "sk-live-login",
	}));
	await (fixture.session as unknown as AgentSession).prompt("after login");

	expect(fixture.session.originalPrompt).toHaveBeenCalledExactlyOnceWith("after login", undefined);
	expect(fixture.session.subscribeCount).toBe(1);
});

it("blocks the same session's next prompt after logout through the live credential store", async () => {
	const app = await appWithCredential();
	const originalModelCreate = ModelRuntime.create.bind(ModelRuntime);
	let credentials: CreateModelRuntimeOptions["credentials"] | undefined;
	vi.spyOn(ModelRuntime, "create").mockImplementation(async (options) => {
		credentials = options?.credentials;
		return originalModelCreate(options);
	});
	const fixture = await createWithFakeRuntime(app);
	if (credentials === undefined) throw new Error("Expected live isolated credentials.");

	await (fixture.session as unknown as AgentSession).prompt("before logout");
	await credentials.delete(selection.provider);
	await expect((fixture.session as unknown as AgentSession).prompt("after logout")).rejects
		.toMatchObject({ code: "ARCHIVIST_PI_AUTH_REQUIRED" });

	expect(fixture.session.originalPrompt).toHaveBeenCalledExactlyOnceWith("before logout", undefined);
	expect(fixture.session.subscribeCount).toBe(1);
});

it("keeps openai and openai-codex authorization independent during same-session login and logout", async () => {
	const app = await appWithCredential();
	const originalModelCreate = ModelRuntime.create.bind(ModelRuntime);
	let credentials: CreateModelRuntimeOptions["credentials"] | undefined;
	vi.spyOn(ModelRuntime, "create").mockImplementation(async (options) => {
		credentials = options?.credentials;
		return originalModelCreate(options);
	});
	const fixture = await createWithFakeRuntime(app);
	if (credentials === undefined) throw new Error("Expected live isolated credentials.");

	await (fixture.session as unknown as AgentSession).prompt("openai before codex login");
	await credentials.modify("openai-codex", async () => ({
		type: "oauth",
		access: "codex-access",
		refresh: "codex-refresh",
		expires: Date.now() + 60_000,
	}));
	await credentials.delete("openai");
	await expect((fixture.session as unknown as AgentSession).prompt("openai after logout")).rejects
		.toMatchObject({ code: "ARCHIVIST_PI_AUTH_REQUIRED" });
	fixture.session.model.provider = "openai-codex";
	await (fixture.session as unknown as AgentSession).prompt("codex after openai logout");
	await credentials.delete("openai-codex");
	await expect((fixture.session as unknown as AgentSession).prompt("codex after logout")).rejects
		.toMatchObject({ code: "ARCHIVIST_PI_AUTH_REQUIRED" });

	expect(fixture.session.originalPrompt).toHaveBeenCalledTimes(2);
	expect(fixture.session.originalPrompt).toHaveBeenNthCalledWith(1, "openai before codex login", undefined);
	expect(fixture.session.originalPrompt).toHaveBeenNthCalledWith(2, "codex after openai logout", undefined);
});

it("binds one live replacement prompt guard for new, resumed, and forked sessions", async () => {
	const app = await makeOfflineContainer({
		embeddings: new DeterministicFakeEmbeddingProvider(),
	});
	const originalModelCreate = ModelRuntime.create.bind(ModelRuntime);
	let credentials: CreateModelRuntimeOptions["credentials"] | undefined;
	vi.spyOn(ModelRuntime, "create").mockImplementation(async (options) => {
		credentials = options?.credentials;
		return originalModelCreate(options);
	});
	const fixture = fakeRuntimeFixture();
	let capturedFactory: CreateAgentSessionRuntimeFactory | undefined;
	vi.mocked(createAgentSessionRuntime).mockImplementationOnce(async (factory) => {
		capturedFactory = factory;
		return fixture.runtime;
	});
	await createArchivistRuntime(app, app.layout.home, selection);
	if (capturedFactory === undefined || !(credentials instanceof IsolatedCredentialStore)) {
		throw new Error("Expected runtime factory and live isolated credentials.");
	}
	const fresh = new FakeSession();
	const resumed = new FakeSession();
	const forked = new FakeSession();
	vi.mocked(createAgentSessionFromServices)
		.mockResolvedValueOnce({ session: fresh as unknown as AgentSession, extensionsResult: {} as never })
		.mockResolvedValueOnce({ session: resumed as unknown as AgentSession, extensionsResult: {} as never })
		.mockResolvedValueOnce({ session: forked as unknown as AgentSession, extensionsResult: {} as never })
		.mockResolvedValueOnce({ session: forked as unknown as AgentSession, extensionsResult: {} as never });
	const factoryOptions = {
		cwd: app.layout.home,
		agentDir: dirname(app.layout.piAuth),
		sessionManager: SessionManager.create(app.layout.home, app.layout.sessionsDir),
	};

	await capturedFactory({ ...factoryOptions, sessionStartEvent: { reason: "new" } as never });
	await capturedFactory({ ...factoryOptions, sessionStartEvent: { reason: "resume" } as never });
	await capturedFactory({ ...factoryOptions, sessionStartEvent: { reason: "fork" } as never });
	await capturedFactory({ ...factoryOptions, sessionStartEvent: { reason: "fork" } as never }); // rebind fork
	const replacementOptions = vi.mocked(createAgentSessionFromServices).mock.calls.slice(-4);
	for (const [options] of replacementOptions) {
		expect(options).not.toHaveProperty("model");
		expect(options).not.toHaveProperty("thinkingLevel");
	}
	await credentials.modify(selection.provider, async () => ({ type: "api_key", key: "sk-live-login" }));
	const usable = vi.spyOn(credentials, "hasUsableCredential");
	await (fresh as unknown as AgentSession).prompt("new prompt");
	await (resumed as unknown as AgentSession).prompt("resumed prompt");
	await (forked as unknown as AgentSession).prompt("forked prompt");
	await credentials.delete(selection.provider);
	await expect((forked as unknown as AgentSession).prompt("replacement logout")).rejects
		.toMatchObject({ code: "ARCHIVIST_PI_AUTH_REQUIRED" });

	expect(fresh.originalPrompt).toHaveBeenCalledExactlyOnceWith("new prompt", undefined);
	expect(resumed.originalPrompt).toHaveBeenCalledExactlyOnceWith("resumed prompt", undefined);
	expect(forked.originalPrompt).toHaveBeenCalledExactlyOnceWith("forked prompt", undefined);
	expect(usable).toHaveBeenCalledTimes(4);
	expect(fixture.session.unsubscribeCount).toBe(1);
	expect(fresh.unsubscribeCount).toBe(1);
	expect(resumed.unsubscribeCount).toBe(1);
});

it("keeps the replacement prompt guard independent from pending old-session authorization", async () => {
	const app = await makeOfflineContainer({
		embeddings: new DeterministicFakeEmbeddingProvider(),
	});
	const originalModelCreate = ModelRuntime.create.bind(ModelRuntime);
	let credentials: CreateModelRuntimeOptions["credentials"] | undefined;
	vi.spyOn(ModelRuntime, "create").mockImplementation(async (options) => {
		credentials = options?.credentials;
		return originalModelCreate(options);
	});
	const fixture = fakeRuntimeFixture();
	let capturedFactory: CreateAgentSessionRuntimeFactory | undefined;
	vi.mocked(createAgentSessionRuntime).mockImplementationOnce(async (factory) => {
		capturedFactory = factory;
		return fixture.runtime;
	});
	await createArchivistRuntime(app, app.layout.home, selection);
	if (capturedFactory === undefined || !(credentials instanceof IsolatedCredentialStore)) {
		throw new Error("Expected runtime factory and live isolated credentials.");
	}
	const oldAuthorization = deferred<boolean>();
	const hasUsableCredential = vi.spyOn(credentials, "hasUsableCredential")
		.mockImplementationOnce(async () => oldAuthorization.promise);
	const oldPrompt = (fixture.session as unknown as AgentSession).prompt("old pending prompt");
	await vi.waitFor(() => {
		expect(hasUsableCredential).toHaveBeenCalledExactlyOnceWith("openai");
	});

	const replacement = new FakeSession();
	vi.mocked(createAgentSessionFromServices).mockResolvedValueOnce({
		session: replacement as unknown as AgentSession,
		extensionsResult: {} as never,
	});
	await capturedFactory({
		cwd: app.layout.home,
		agentDir: dirname(app.layout.piAuth),
		sessionManager: SessionManager.create(app.layout.home, app.layout.sessionsDir),
		sessionStartEvent: { reason: "new" } as never,
	});
	await expect((replacement as unknown as AgentSession).prompt("replacement while old pending")).rejects
		.toMatchObject({ code: "ARCHIVIST_PI_AUTH_REQUIRED" });
	oldAuthorization.resolve(true);
	await oldPrompt;
	await expect((replacement as unknown as AgentSession).prompt("replacement after old completion")).rejects
		.toMatchObject({ code: "ARCHIVIST_PI_AUTH_REQUIRED" });

	expect(fixture.session.originalPrompt).toHaveBeenCalledExactlyOnceWith("old pending prompt", undefined);
	expect(replacement.originalPrompt).not.toHaveBeenCalled();
});

it("prompt guard delegates slash commands unchanged without isolated credentials", async () => {
	const app = await makeOfflineContainer({
		embeddings: new DeterministicFakeEmbeddingProvider(),
	});
	const fixture = await createWithFakeRuntime(app);
	const preflightResult = vi.fn();
	const options = { preflightResult };

	await (fixture.session as unknown as AgentSession).prompt("/login openai", options);

	expect(fixture.session.originalPrompt).toHaveBeenCalledExactlyOnceWith("/login openai", options);
});

it("keeps explicit unavailable models and invalid selections strict", async () => {
	const app = await appWithCredential();
	await expect(createArchivistRuntime(app, app.layout.home, {
		...selection,
		modelId: "not-a-real-model",
	})).rejects.toMatchObject({ code: "ARCHIVIST_PI_MODEL_UNAVAILABLE" });

	for (const candidate of [
		null as unknown as RuntimeSelection,
		{ ...selection, provider: "" },
		{ ...selection, modelId: " gpt-5" },
	] as RuntimeSelection[]) {
		await expect(createArchivistRuntime(app, app.layout.home, candidate)).rejects.toMatchObject({
			code: "ARCHIVIST_PI_SELECTION_INVALID",
		});
	}
	await expect(createArchivistRuntime(app, app.layout.home, {
		...selection,
		thinking: "extreme" as RuntimeSelection["thinking"],
	})).rejects.toMatchObject({ code: "ARCHIVIST_PI_THINKING_INVALID" });
});

it("rejects runtime factory cwd changes away from Archivist home", async () => {
	const app = await appWithCredential();
	let capturedFactory: CreateAgentSessionRuntimeFactory | undefined;
	vi.mocked(createAgentSessionRuntime).mockImplementationOnce(async (factory) => {
		capturedFactory = factory;
		return fakeRuntimeFixture().runtime;
	});
	await createArchivistRuntime(app, app.layout.home, selection);
	const foreignManager = SessionManager.inMemory(resolve(app.layout.home, "foreign"));
	await expect(capturedFactory?.({
		cwd: resolve(app.layout.home, "foreign"),
		agentDir: dirname(app.layout.piAuth),
		sessionManager: foreignManager,
	})).rejects.toMatchObject({ code: "ARCHIVIST_PI_CWD_INVALID" });
});

it("rejects external session managers despite an Archivist working directory", async () => {
	const app = await appWithCredential();
	let capturedFactory: CreateAgentSessionRuntimeFactory | undefined;
	vi.mocked(createAgentSessionRuntime).mockImplementationOnce(async (factory) => {
		capturedFactory = factory;
		return fakeRuntimeFixture().runtime;
	});
	await createArchivistRuntime(app, app.layout.home, selection);
	if (capturedFactory === undefined) throw new Error("Expected runtime factory.");

	const externalDir = SessionManager.create(
		app.layout.home,
		resolve(app.layout.home, "external-sessions"),
	);
	await expect(capturedFactory({
		cwd: app.layout.home,
		agentDir: dirname(app.layout.piAuth),
		sessionManager: externalDir,
	})).rejects.toMatchObject({ code: "ARCHIVIST_PI_SESSION_INVALID" });

	const externalFile = SessionManager.open(
		resolve(app.layout.home, "external-session.jsonl"),
		app.layout.sessionsDir,
		app.layout.home,
	);
	await expect(capturedFactory({
		cwd: app.layout.home,
		agentDir: dirname(app.layout.piAuth),
		sessionManager: externalFile,
	})).rejects.toMatchObject({ code: "ARCHIVIST_PI_SESSION_INVALID" });
});

it("rejects symlinked session files even when their lexical path is under the session directory", async () => {
	const app = await appWithCredential();
	let capturedFactory: CreateAgentSessionRuntimeFactory | undefined;
	vi.mocked(createAgentSessionRuntime).mockImplementationOnce(async (factory) => {
		capturedFactory = factory;
		return fakeRuntimeFixture().runtime;
	});
	await createArchivistRuntime(app, app.layout.home, selection);
	if (capturedFactory === undefined) throw new Error("Expected runtime factory.");
	const externalFile = resolve(app.layout.home, "external-session.jsonl");
	await writeFile(externalFile, sessionJsonl(app.layout.home));
	const sessionFile = resolve(app.layout.sessionsDir, "linked-session.jsonl");
	await symlink(externalFile, sessionFile);
	const linkedManager = {
		getCwd: () => app.layout.home,
		getSessionDir: () => app.layout.sessionsDir,
		getSessionFile: () => sessionFile,
	} as SessionManager;

	await expect(capturedFactory({
		cwd: app.layout.home,
		agentDir: dirname(app.layout.piAuth),
		sessionManager: linkedManager,
	})).rejects.toMatchObject({ code: "ARCHIVIST_PI_SESSION_INVALID" });
});

it("retains Pi's clamped thinking level after passing a valid saved level", async () => {
	const app = await appWithCredential();
	await writeFile(app.layout.piSettings, JSON.stringify({
		defaultProvider: "openai",
		defaultModel: selection.modelId,
		defaultThinkingLevel: "medium",
	}), { mode: 0o600 });
	let capturedFactory: CreateAgentSessionRuntimeFactory | undefined;
	vi.mocked(createAgentSessionRuntime).mockImplementationOnce(async (factory) => {
		capturedFactory = factory;
		return fakeRuntimeFixture().runtime;
	});
	await createArchivistRuntime(app, app.layout.home);
	if (capturedFactory === undefined) throw new Error("Expected runtime factory.");
	const created = fakeRuntimeFixture();
	Object.defineProperty(created.session, "thinkingLevel", { value: "low" });
	vi.mocked(createAgentSessionFromServices).mockResolvedValueOnce({
		session: created.session as unknown as AgentSession,
		extensionsResult: {} as never,
	});

	const rebound = await capturedFactory({
		cwd: app.layout.home,
		agentDir: dirname(app.layout.piAuth),
		sessionManager: SessionManager.create(app.layout.home, app.layout.sessionsDir),
	});
	expect(vi.mocked(createAgentSessionFromServices)).toHaveBeenLastCalledWith(
		expect.objectContaining({ thinkingLevel: "medium" }),
	);
	expect(rebound.session.thinkingLevel).toBe("low");
	expect(created.session.dispose).not.toHaveBeenCalled();
});

it("keeps the current session usable when runtime resume or import targets an external path", async () => {
	const app = await appWithCredential();
	const fixture = await createWithFakeRuntime(app);
	const currentSession = fixture.runtime.session;
	const externalFile = resolve(app.layout.home, "external-session.jsonl");
	await writeFile(externalFile, sessionJsonl(app.layout.home));

	await expect(fixture.runtime.switchSession(externalFile)).rejects.toMatchObject({
		code: "ARCHIVIST_PI_SESSION_INVALID",
	});
	await expect(fixture.runtime.importFromJsonl(externalFile)).rejects.toMatchObject({
		code: "ARCHIVIST_PI_SESSION_INVALID",
	});

	expect(fixture.switchSession).not.toHaveBeenCalled();
	expect(fixture.importFromJsonl).not.toHaveBeenCalled();
	expect(fixture.runtime.session).toBe(currentSession);
});

it("blocks persisted session transitions from an in-memory runtime", async () => {
	const app = await appWithCredential();
	const sessionFile = resolve(app.layout.sessionsDir, "persisted-session.jsonl");
	await writeFile(sessionFile, sessionJsonl(app.layout.home));
	const open = vi.spyOn(SessionManager, "open");
	const runtime = await createArchivistRuntime(app, app.layout.home, selection, {
		inMemory: true,
	});
	const session = runtime.session;
	const sessionManager = session.sessionManager;
	try {
		expect(sessionManager.getSessionFile()).toBeUndefined();
		await expect(runtime.switchSession(sessionFile)).rejects.toMatchObject({
			code: "ARCHIVIST_PI_SESSION_INVALID",
		});
		await expect(runtime.importFromJsonl(sessionFile)).rejects.toMatchObject({
			code: "ARCHIVIST_PI_SESSION_INVALID",
		});
		expect(open).not.toHaveBeenCalled();
		expect(runtime.session).toBe(session);
		expect(runtime.session.sessionManager).toBe(sessionManager);
		expect(sessionManager.getSessionFile()).toBeUndefined();
	} finally {
		await runtime.dispose();
	}
});

it("rejects a symlinked resume candidate before SessionManager can open its external target", async () => {
	const app = await appWithCredential();
	const fixture = await createWithFakeRuntime(app);
	const externalFile = resolve(app.layout.home, "external-session.jsonl");
	const externalContent = sessionJsonl(app.layout.home);
	await writeFile(externalFile, externalContent);
	const candidate = resolve(app.layout.sessionsDir, "linked-session.jsonl");
	await symlink(externalFile, candidate);
	const open = vi.spyOn(SessionManager, "open");

	await expect(fixture.runtime.switchSession(candidate)).rejects.toMatchObject({
		code: "ARCHIVIST_PI_SESSION_INVALID",
	});

	expect(open).not.toHaveBeenCalled();
	expect(await readFile(externalFile, "utf8")).toBe(externalContent);
	expect(fixture.switchSession).not.toHaveBeenCalled();
});

it("delegates physically contained resume and import but rejects a cwd override outside Archivist home", async () => {
	const app = await appWithCredential();
	const fixture = await createWithFakeRuntime(app);
	const sessionFile = resolve(app.layout.sessionsDir, "internal-session.jsonl");
	await writeFile(sessionFile, sessionJsonl(app.layout.home));

	await expect(fixture.runtime.switchSession(sessionFile)).resolves.toEqual({
		cancelled: false,
	});
	await expect(fixture.runtime.importFromJsonl(sessionFile)).resolves.toEqual({
		cancelled: false,
	});
	await expect(fixture.runtime.switchSession(sessionFile, {
		cwdOverride: resolve(app.layout.home, "other"),
	})).rejects.toMatchObject({ code: "ARCHIVIST_PI_CWD_INVALID" });

	expect(fixture.switchSession).toHaveBeenCalledTimes(1);
	expect(fixture.importFromJsonl).toHaveBeenCalledTimes(1);
});

it("accepts searched assistant prose without a synthetic follow-up", async () => {
	const app = await appWithCredential();
	const fixture = await createWithFakeRuntime(app);
	const searched = await app.search.search("What does the corpus say?");
	if (searched.kind !== "success") {
		throw new Error("Expected an offline successful search.");
	}
	fixture.session.emit(userMessageEvent("What does the corpus say?"));
	fixture.session.emit(searchEvent(searched.queryRunId));
	fixture.session.emit(agentEndEvent());

	await runArchivistSession(fixture.runtime);

	expect(fixture.session.followUps).toEqual([]);
});

it("resets search and publication state for consecutive questions and replacement sessions", async () => {
	const app = await appWithCredential();
	const fixture = fakeRuntimeFixture();
	let capturedFactory: CreateAgentSessionRuntimeFactory | undefined;
	vi.mocked(createAgentSessionRuntime).mockImplementationOnce(async (factory) => {
		capturedFactory = factory;
		return fixture.runtime;
	});
	await createArchivistRuntime(app, app.layout.home, selection);
	if (capturedFactory === undefined) throw new Error("Expected runtime factory.");

	const replacement = new FakeSession();
	let productionTools: ToolDefinition[] | undefined;
	let publicationTurn: PublicationTurn | undefined;
	const sessions = [fixture.session, replacement];
	vi.mocked(createAgentSessionFromServices).mockImplementation(async (options) => {
		productionTools = options.customTools;
		publicationTurn = (options.services as AgentSessionServices & {
			publicationTurn: PublicationTurn;
		}).publicationTurn;
		const session = sessions.shift();
		if (session === undefined) throw new Error("Unexpected session creation.");
		return { session: session as unknown as AgentSession, extensionsResult: {} as never };
	});
	const factoryOptions = {
		cwd: app.layout.home,
		agentDir: dirname(app.layout.piAuth),
		sessionManager: SessionManager.create(app.layout.home, app.layout.sessionsDir),
	};

	await capturedFactory(factoryOptions);
	if (productionTools === undefined) throw new Error("Expected production tools.");
	const search = vi.spyOn(app.search, "search");
	fixture.session.emit(userMessageEvent("first question"));
	const firstThree = await Promise.all([
		executeTool(productionTools, "search_corpus", { question: "first search" }),
		executeTool(productionTools, "search_corpus", { question: "second search" }),
		executeTool(productionTools, "search_corpus", { question: "third search" }),
	]);
	expect(firstThree.map(firstTextContent)).toEqual([
		expect.stringMatching(/^Search 1 of 3/),
		expect.stringMatching(/^Search 2 of 3/),
		expect.stringMatching(/^Search 3 of 3/),
	]);
	const fourth = await executeTool(productionTools, "search_corpus", {
		question: "fourth search",
	});
	expect(fourth.details).toMatchObject({
		kind: "error",
		code: "ARCHIVIST_SEARCH_LIMIT",
	});
	expect(search).toHaveBeenCalledTimes(3);
	if (publicationTurn === undefined) throw new Error("Expected runtime publication turn.");
	expect(publicationTurn.searches()).toHaveLength(3);
	publicationTurn.accept("First request pending rendering.");
	expect(publicationTurn.pendingRendering()).toBe("First request pending rendering.");

	fixture.session.emit(userMessageEvent("next question"));

	expect(publicationTurn.searches()).toEqual([]);
	expect(publicationTurn.pendingRendering()).toBeUndefined();
	const nextQuestion = await executeTool(productionTools, "search_corpus", {
		question: "next question search",
	});
	expect(firstTextContent(nextQuestion)).toMatch(/^Search 1 of 3/);

	await capturedFactory(factoryOptions);
	const replacementFirst = await executeTool(productionTools, "search_corpus", {
		question: "replacement search",
	});
	expect(firstTextContent(replacementFirst)).toMatch(/^Search 1 of 3/);
});

it("waits once per run without pending follow-up work", async () => {
	const app = await appWithCredential();
	const fixture = await createWithFakeRuntime(app);
	await runArchivistSession(fixture.runtime);
	await runArchivistSession(fixture.runtime);
	expect(fixture.session.subscribeCount).toBe(1);
	expect(fixture.session.waitForIdle).toHaveBeenCalledTimes(2);
	expect(fixture.session.followUps).toEqual([]);
	await fixture.runtime.dispose();
	expect(fixture.dispose).toHaveBeenCalledOnce();
	expect(fixture.session.listeners.size).toBe(0);
});

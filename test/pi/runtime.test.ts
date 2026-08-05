import { chmod, lstat, mkdir, readFile, symlink, unlink, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import type {
	AgentSession,
	AgentSessionEvent,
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
	modelId: "gpt-5",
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

function finalEvent(queryRunId: string, terminate = true): AgentSessionEvent {
	return {
		type: "tool_execution_end",
		toolCallId: `${queryRunId}-final-call`,
		toolName: "submit_grounded_answer",
		result: {
			content: [],
			details: { kind: "validated_final", queryRunId },
			...(terminate ? { terminate: true } : {}),
		},
		isError: false,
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
			model: "gpt-5",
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
		expect(runtime.session.model).toMatchObject({ provider: "openai", id: "gpt-5" });
		expect(runtime.session.thinkingLevel).toBe("medium");
		expect(runtime.session.sessionManager.getCwd()).toBe(launchCwd);
		expect(runtime.session.sessionManager.getSessionDir()).toBe(app.layout.sessionsDir);
		expect(runtime.session.getActiveToolNames()).toEqual(
			expect.arrayContaining(expectedToolNames),
		);
		expect(runtime.session.getActiveToolNames()).toHaveLength(11);
		expect(runtime.session.agent.state.tools.map((tool) => tool.name)).toEqual(
			expect.arrayContaining(expectedToolNames),
		);
		expect(runtime.session.resourceLoader.getAgentsFiles().agentsFiles).toEqual([
			expect.objectContaining({
				path: resolve("resources/main-agent/AGENTS.md"),
			}),
		]);
		expect(runtime.session.resourceLoader.getExtensions().extensions).toEqual([]);
	} finally {
		await runtime.dispose();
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
			expect(runtime.session.getActiveToolNames()).toHaveLength(11);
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

it("starts without configuration with the bundled policy and all eleven tools", async () => {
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
		expect(runtime.session.getActiveToolNames()).toHaveLength(11);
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
		defaultModel: "gpt-5",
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
		expect(runtime.session.model).toMatchObject({ provider: "openai", id: "gpt-5" });
		expect(runtime.session.thinkingLevel).toBe("medium");
		expect(runtime.services.settingsManager.getGlobalSettings()).toMatchObject({
			defaultProvider: "openai",
			defaultModel: "gpt-5",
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
		await runtime.session.setModel(selected);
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
		await runtime.session.setModel(selected);
		runtime.session.setThinkingLevel("low");

		await runtime.newSession();

		expect(runtime.session.model).toMatchObject({ provider: "openai", id: "gpt-5.5" });
		expect(runtime.session.thinkingLevel).toBe("low");
	} finally {
		await runtime.dispose();
	}
});

it("persists thinking selection before disposal and changes the current session immediately", async () => {
	const app = await appWithCredential();
	const runtime = await createArchivistRuntime(app, app.layout.home, selection);
	try {
		runtime.session.setThinkingLevel("low");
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
	expect(failure).toEqual({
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
	expect(failure).toEqual({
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

it("rejects settings before models when their shared Pi parent is no longer private", async () => {
	const app = await appWithCredential();
	await writeFile(app.layout.piModels, '{"providers":{}}', { mode: 0o600 });
	await chmod(dirname(app.layout.piModels), 0o755);

	await expectSettingsFailureBeforeRuntime(app, "models-parent-secret");
});

it.each([
	["wrong mode", async (path: string) => chmod(path, 0o640), "models-mode-secret"],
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
		expect((await lstat(modelsPath)).mode & 0o777).toBe(0o600);
		expect((await lstat(dirname(modelsPath))).mode & 0o777).toBe(0o700);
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

it("rejects an auth file whose mode is not exactly 0600", async () => {
	const app = await appWithCredential();
	await chmod(app.layout.piAuth, 0o640);

	await expectAuthFailureBeforeRuntime(app, "sk-offline-test");
});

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

	await expect((fixture.session as unknown as AgentSession).prompt("ordinary question", {
		preflightResult,
	})).rejects.toMatchObject({ code: "ARCHIVIST_PI_AUTH_REQUIRED" });

	expect(preflightResult).toHaveBeenCalledExactlyOnceWith(false);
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
		defaultModel: "gpt-5",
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

it("records query-relative elapsed time when an agent ends unretried", async () => {
	vi.useFakeTimers({ now: 1_000, toFake: ["Date"] });
	const app = await appWithCredential();
	const fixture = await createWithFakeRuntime(app);
	const searched = await app.search.search("delayed terminal error");
	if (searched.kind !== "success") throw new Error("Expected an offline successful search.");

	vi.advanceTimersByTime(10);
	fixture.session.emit(searchEvent(searched.queryRunId));
	vi.advanceTimersByTime(5_000);
	fixture.session.emit(agentEndEvent({ stopReason: "error" }));

	expect(app.traces.get(searched.queryRunId)?.events.at(-1)).toMatchObject({
		type: "query_failed",
		elapsedMs: 5_010,
	});
});

it("keeps terminal elapsed monotonic after correction when system time moves backward", async () => {
	vi.useFakeTimers({ now: 2_000, toFake: ["Date"] });
	const app = await appWithCredential();
	const fixture = await createWithFakeRuntime(app);
	const searched = await app.search.search("backward terminal clock");
	if (searched.kind !== "success") throw new Error("Expected an offline successful search.");

	app.traces.append(searched.queryRunId, {
		type: "search_completed",
		elapsedMs: 10,
		details: { evidenceCount: 0 },
	});
	fixture.session.emit(searchEvent(searched.queryRunId));
	fixture.session.emit(agentEndEvent());
	vi.setSystemTime(2_005);
	fixture.session.emit(agentEndEvent());

	expect(app.traces.get(searched.queryRunId)?.events.at(-1)).toMatchObject({
		type: "query_failed",
		elapsedMs: 10,
	});
});

it("queues one submit-only correction after search and finishes the next end as claim-free weak evidence", async () => {
	const app = await appWithCredential();
	const fixture = await createWithFakeRuntime(app);
	const searched = await app.search.search("question with no corpus evidence");
	if (searched.kind !== "success") throw new Error("Expected an offline successful search.");
	const search = searchEvent(searched.queryRunId);
	const firstEnd = agentEndEvent();
	fixture.session.emit(search);
	fixture.session.emit(search);
	fixture.session.emit(firstEnd);
	fixture.session.emit(firstEnd);
	await runArchivistSession(fixture.runtime);

	expect(fixture.session.followUps).toEqual([
		"Use submit_grounded_answer now. Do not reply with assistant prose.",
	]);
	expect(fixture.session.subscribeCount).toBe(1);
	fixture.session.emit(agentEndEvent());
	fixture.session.emit(agentEndEvent());
	await runArchivistSession(fixture.runtime);

	const trace = app.traces.get(searched.queryRunId);
	expect(trace?.status).toBe("weak_evidence");
	expect(trace?.events.at(-1)).toMatchObject({
		code: "ARCHIVIST_FINAL_SUBMISSION_REQUIRED",
		details: { correctionCount: 1, accepted: false },
	});
	expect(app.traces.render(searched.queryRunId)).toContain(
		"code=ARCHIVIST_FINAL_SUBMISSION_REQUIRED",
	);
	expect(fixture.session.followUps).toHaveLength(1);
});

it("keeps the search gate across the exact correction and closes the old run on a real user message", async () => {
	const app = await appWithCredential();
	const fixture = await createWithFakeRuntime(app);
	const searched = await app.search.search("first external question");
	if (searched.kind !== "success") throw new Error("Expected an offline successful search.");
	fixture.session.emit(searchEvent(searched.queryRunId));
	fixture.session.emit(agentEndEvent());
	await runArchivistSession(fixture.runtime);

	fixture.session.emit(userMessageEvent(
		"Use submit_grounded_answer now. Do not reply with assistant prose.",
	));
	expect(app.traces.get(searched.queryRunId)?.status).toBeUndefined();

	fixture.session.emit(userMessageEvent("second external question"));
	expect(app.traces.get(searched.queryRunId)?.status).toBe("weak_evidence");
	expect(app.traces.get(searched.queryRunId)?.events.at(-1)).toMatchObject({
		type: "query_failed",
		code: "ARCHIVIST_FINAL_SUBMISSION_REQUIRED",
	});
});

it("runs retrieval_error through production tools, correction, publication, and the shared turn gate", async () => {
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
	Object.defineProperty(replacement, "thinkingLevel", { value: selection.thinking });
	let productionTools: ToolDefinition[] | undefined;
	vi.mocked(createAgentSessionFromServices).mockImplementationOnce(async (options) => {
		productionTools = options.customTools;
		return {
			session: replacement as unknown as AgentSession,
			extensionsResult: {} as never,
		};
	});
	await capturedFactory({
		cwd: app.layout.home,
		agentDir: dirname(app.layout.piAuth),
		sessionManager: SessionManager.create(app.layout.home, app.layout.sessionsDir),
	});
	if (productionTools === undefined) throw new Error("Expected production tools.");

	const originalSearch = app.search.search.bind(app.search);
	let serviceCalls = 0;
	vi.spyOn(app.search, "search").mockImplementation(async (question) => {
		serviceCalls += 1;
		if (serviceCalls !== 1) return originalSearch(question);
		const run = app.evidence.begin(question, Date.now());
		app.traces.start(run.queryRunId, question);
		app.traces.append(run.queryRunId, {
			type: "search_failed",
			elapsedMs: 1,
			code: "ARCHIVIST_RETRIEVAL_FAILED",
			details: {},
		});
		return {
			kind: "retrieval_error",
			queryRunId: run.queryRunId,
			results: [],
			error: {
				code: "ARCHIVIST_RETRIEVAL_FAILED",
				message: "private dependency cause and /private/path",
			},
		};
	});

	replacement.emit(userMessageEvent("first external question"));
	const searched = await executeTool(productionTools, "search_corpus", {
		question: "first external question",
	});
	const queryRunId = (searched.details as { queryRunId: string }).queryRunId;
	expect(searched.details).toEqual({
		kind: "search",
		outcome: "retrieval_error",
		queryRunId,
		evidence: [],
		code: "ARCHIVIST_RETRIEVAL_FAILED",
	});
	expect(JSON.stringify(searched)).not.toMatch(/private dependency|private\/path/);
	replacement.emit({
		type: "tool_execution_end",
		toolCallId: "retrieval-search",
		toolName: "search_corpus",
		result: searched,
		isError: false,
	});

	replacement.emit(agentEndEvent({ willRetry: true, stopReason: "error" }));
	expect((await executeTool(productionTools, "search_corpus", {
		question: "automatic retry search",
	})).details).toEqual({ kind: "error", code: "ARCHIVIST_SEARCH_LIMIT" });
	expect(replacement.followUps).toEqual([]);
	replacement.emit(agentEndEvent());
	expect(replacement.followUps).toEqual([
		"Use submit_grounded_answer now. Do not reply with assistant prose.",
	]);
	replacement.emit(userMessageEvent(
		"Use submit_grounded_answer now. Do not reply with assistant prose.",
	));
	expect((await executeTool(productionTools, "search_corpus", {
		question: "correction retry",
	})).details).toEqual({ kind: "error", code: "ARCHIVIST_SEARCH_LIMIT" });
	expect(serviceCalls).toBe(1);

	const submitted = await executeTool(productionTools, "submit_grounded_answer", {
		queryRunId,
		answer: {
			status: "retrieval_error",
			sections: [],
			limitations: ["Try again later."],
		},
	});
	expect(submitted).toMatchObject({
		details: { kind: "validated_final", queryRunId },
		terminate: true,
	});
	replacement.emit({
		type: "tool_execution_end",
		toolCallId: "retrieval-final",
		toolName: "submit_grounded_answer",
		result: submitted,
		isError: false,
	});
	replacement.emit(agentEndEvent());
	expect(app.traces.get(queryRunId)?.status).toBe("retrieval_error");
	expect(replacement.followUps).toHaveLength(1);

	replacement.emit(userMessageEvent("second external question"));
	const next = await executeTool(productionTools, "search_corpus", {
		question: "second external question",
	});
	expect(next.details).toMatchObject({ kind: "search", outcome: "success" });
	expect(serviceCalls).toBe(2);
});

it("waits through a retry and accepts its terminating validated final without correction", async () => {
	const app = await appWithCredential();
	const fixture = await createWithFakeRuntime(app);
	const searched = await app.search.search("retry then validated final");
	if (searched.kind !== "success") throw new Error("Expected an offline successful search.");

	fixture.session.emit(searchEvent(searched.queryRunId));
	fixture.session.emit(agentEndEvent({ willRetry: true, stopReason: "error" }));
	fixture.session.emit(finalEvent(searched.queryRunId));
	fixture.session.emit(agentEndEvent());
	await runArchivistSession(fixture.runtime);

	expect(fixture.session.followUps).toEqual([]);
	expect(app.traces.get(searched.queryRunId)?.status).toBeUndefined();
});

it("waits through a retry and queues one correction only after its clean terminal end", async () => {
	const app = await appWithCredential();
	const fixture = await createWithFakeRuntime(app);
	const searched = await app.search.search("retry then clean end");
	if (searched.kind !== "success") throw new Error("Expected an offline successful search.");

	fixture.session.emit(searchEvent(searched.queryRunId));
	fixture.session.emit(agentEndEvent({ willRetry: true, stopReason: "error" }));
	fixture.session.emit(agentEndEvent());
	await runArchivistSession(fixture.runtime);

	expect(fixture.session.followUps).toEqual([
		"Use submit_grounded_answer now. Do not reply with assistant prose.",
	]);
	expect(app.traces.get(searched.queryRunId)?.status).toBeUndefined();
});

it("finishes an unretried assistant error without leaking a correction to a later prompt", async () => {
	const app = await appWithCredential();
	const fixture = await createWithFakeRuntime(app);
	const searched = await app.search.search("unretried error");
	if (searched.kind !== "success") throw new Error("Expected an offline successful search.");

	fixture.session.emit(searchEvent(searched.queryRunId));
	fixture.session.emit(agentEndEvent({ stopReason: "error" }));
	fixture.session.emit({ type: "agent_start" });
	fixture.session.emit(agentEndEvent());
	await runArchivistSession(fixture.runtime);

	expect(fixture.session.followUps).toEqual([]);
	expect(app.traces.get(searched.queryRunId)?.events.at(-1)).toMatchObject({
		code: "ARCHIVIST_FINAL_SUBMISSION_REQUIRED",
		details: { correctionCount: 0, accepted: false },
	});
});

it("finishes an unretried assistant abort without leaking a correction to a later prompt", async () => {
	const app = await appWithCredential();
	const fixture = await createWithFakeRuntime(app);
	const searched = await app.search.search("unretried abort");
	if (searched.kind !== "success") throw new Error("Expected an offline successful search.");

	fixture.session.emit(searchEvent(searched.queryRunId));
	fixture.session.emit(agentEndEvent({ stopReason: "aborted" }));
	fixture.session.emit({ type: "agent_start" });
	fixture.session.emit(agentEndEvent());
	await runArchivistSession(fixture.runtime);

	expect(fixture.session.followUps).toEqual([]);
	expect(app.traces.get(searched.queryRunId)?.events.at(-1)).toMatchObject({
		code: "ARCHIVIST_FINAL_SUBMISSION_REQUIRED",
		details: { correctionCount: 0, accepted: false },
	});
});

it("does not correct or publish anything without a successful search", async () => {
	const app = await appWithCredential();
	const fixture = await createWithFakeRuntime(app);
	fixture.session.emit(agentEndEvent());
	fixture.session.emit(agentEndEvent());
	await runArchivistSession(fixture.runtime);
	expect(fixture.session.followUps).toEqual([]);
});

it("finishes claim-free when correction enqueue rejects without leaking a rejection", async () => {
	const app = await appWithCredential();
	const fixture = await createWithFakeRuntime(app);
	const searched = await app.search.search("rejected correction");
	if (searched.kind !== "success") throw new Error("Expected an offline successful search.");
	fixture.session.followUp = vi.fn(async () => {
		throw new Error("enqueue failed");
	});
	fixture.session.emit(searchEvent(searched.queryRunId));
	fixture.session.emit(agentEndEvent());
	await expect(runArchivistSession(fixture.runtime)).resolves.toBeUndefined();

	expect(app.traces.get(searched.queryRunId)?.status).toBe("weak_evidence");
	expect(app.traces.get(searched.queryRunId)?.events.at(-1)).toMatchObject({
		code: "ARCHIVIST_FINAL_SUBMISSION_REQUIRED",
		details: { correctionCount: 1, accepted: false },
	});
});

it("resets coordinator state when a replacement session binds", async () => {
	const app = await appWithCredential();
	const fixture = fakeRuntimeFixture();
	let capturedFactory: CreateAgentSessionRuntimeFactory | undefined;
	vi.mocked(createAgentSessionRuntime).mockImplementationOnce(async (factory) => {
		capturedFactory = factory;
		return fixture.runtime;
	});
	await createArchivistRuntime(app, app.layout.home, selection);
	if (capturedFactory === undefined) throw new Error("Expected runtime factory.");
	const oldSearch = await app.search.search("old session search");
	const newSearch = await app.search.search("new session search");
	if (oldSearch.kind !== "success" || newSearch.kind !== "success") {
		throw new Error("Expected offline successful searches.");
	}
	fixture.session.emit(searchEvent(oldSearch.queryRunId));
	fixture.session.emit(agentEndEvent());
	const replacement = new FakeSession();
	Object.defineProperty(replacement, "thinkingLevel", { value: selection.thinking });
	vi.mocked(createAgentSessionFromServices).mockResolvedValueOnce({
		session: replacement as unknown as AgentSession,
		extensionsResult: {} as never,
	});
	await capturedFactory({
		cwd: app.layout.home,
		agentDir: dirname(app.layout.piAuth),
		sessionManager: SessionManager.create(app.layout.home, app.layout.sessionsDir),
	});

	replacement.emit(
		searchEvent(newSearch.queryRunId, `${oldSearch.queryRunId}-search-call`),
	);
	replacement.emit(agentEndEvent());

	expect(fixture.session.unsubscribeCount).toBe(1);
	expect(replacement.followUps).toEqual([
		"Use submit_grounded_answer now. Do not reply with assistant prose.",
	]);
	expect(fixture.session.followUps).toHaveLength(1);
	expect(app.traces.get(oldSearch.queryRunId)?.status).toBe("weak_evidence");
	expect(app.traces.get(newSearch.queryRunId)?.status).toBeUndefined();
});

it("resets the shared search gate only when a replacement session binds", async () => {
	const app = await appWithCredential();
	const fixture = fakeRuntimeFixture();
	Object.defineProperty(fixture.session, "thinkingLevel", { value: selection.thinking });
	let capturedFactory: CreateAgentSessionRuntimeFactory | undefined;
	vi.mocked(createAgentSessionRuntime).mockImplementationOnce(async (factory) => {
		capturedFactory = factory;
		return fixture.runtime;
	});
	await createArchivistRuntime(app, app.layout.home, selection);
	if (capturedFactory === undefined) throw new Error("Expected runtime factory.");

	const replacement = new FakeSession();
	Object.defineProperty(replacement, "thinkingLevel", { value: selection.thinking });
	let productionTools: ToolDefinition[] | undefined;
	let createdSessionCount = 0;
	vi.mocked(createAgentSessionFromServices).mockImplementation(async (options) => {
		productionTools = options.customTools;
		createdSessionCount += 1;
		const session = createdSessionCount <= 2 ? fixture.session : replacement;
		return { session: session as unknown as AgentSession, extensionsResult: {} as never };
	});
	const factoryOptions = {
		cwd: app.layout.home,
		agentDir: dirname(app.layout.piAuth),
		sessionManager: SessionManager.create(app.layout.home, app.layout.sessionsDir),
	};

	await capturedFactory(factoryOptions);
	if (productionTools === undefined) throw new Error("Expected production tools.");
	const originalSearch = app.search.search.bind(app.search);
	let serviceCalls = 0;
	vi.spyOn(app.search, "search").mockImplementation(async (question) => {
		serviceCalls += 1;
		return originalSearch(question);
	});
	const oldSearch = await executeTool(productionTools, "search_corpus", {
		question: "old session search",
	});
	expect(oldSearch.details).toMatchObject({ kind: "search", outcome: "success" });
	expect(serviceCalls).toBe(1);

	await capturedFactory(factoryOptions);
	const sameSessionSearch = await executeTool(productionTools, "search_corpus", {
		question: "duplicate same session search",
	});
	expect(sameSessionSearch.details).toEqual({ kind: "error", code: "ARCHIVIST_SEARCH_LIMIT" });
	expect(serviceCalls).toBe(1);

	await capturedFactory(factoryOptions);
	const replacementSearch = await executeTool(productionTools, "search_corpus", {
		question: "replacement session search",
	});
	expect(replacementSearch.details).toMatchObject({ kind: "search", outcome: "success" });
	expect(serviceCalls).toBe(2);

	await capturedFactory(factoryOptions);
	const duplicateReplacementSearch = await executeTool(productionTools, "search_corpus", {
		question: "duplicate replacement session search",
	});
	expect(duplicateReplacementSearch.details).toEqual({
		kind: "error",
		code: "ARCHIVIST_SEARCH_LIMIT",
	});
	expect(serviceCalls).toBe(2);
});

it("does not await replacement-session pending work after a concurrent rebind", async () => {
	const app = await appWithCredential();
	const fixture = fakeRuntimeFixture();
	let capturedFactory: CreateAgentSessionRuntimeFactory | undefined;
	vi.mocked(createAgentSessionRuntime).mockImplementationOnce(async (factory) => {
		capturedFactory = factory;
		return fixture.runtime;
	});
	await createArchivistRuntime(app, app.layout.home, selection);
	if (capturedFactory === undefined) throw new Error("Expected runtime factory.");
	const oldIdle = deferred<void>();
	fixture.session.waitForIdle.mockImplementationOnce(() => oldIdle.promise);
	let settled = false;
	const settling = runArchivistSession(fixture.runtime).then(() => {
		settled = true;
	});
	const replacement = new FakeSession();
	Object.defineProperty(replacement, "thinkingLevel", { value: selection.thinking });
	const replacementFollowUp = deferred<void>();
	replacement.followUp = vi.fn(() => replacementFollowUp.promise);
	vi.mocked(createAgentSessionFromServices).mockResolvedValueOnce({
		session: replacement as unknown as AgentSession,
		extensionsResult: {} as never,
	});
	await capturedFactory({
		cwd: app.layout.home,
		agentDir: dirname(app.layout.piAuth),
		sessionManager: SessionManager.create(app.layout.home, app.layout.sessionsDir),
	});
	const searched = await app.search.search("replacement pending work");
	if (searched.kind !== "success") throw new Error("Expected an offline successful search.");
	replacement.emit(searchEvent(searched.queryRunId));
	replacement.emit(agentEndEvent());
	oldIdle.resolve();
	await new Promise((resolve) => setTimeout(resolve, 10));

	expect(settled).toBe(true);
	replacementFollowUp.resolve();
	await settling;
});

it("accepts only a terminating validated final for the active search and prevents correction", async () => {
	const app = await appWithCredential();
	const fixture = await createWithFakeRuntime(app);
	const searched = await app.search.search("final answer question");
	if (searched.kind !== "success") throw new Error("Expected an offline successful search.");
	fixture.session.emit(searchEvent(searched.queryRunId));
	fixture.session.emit(finalEvent(searched.queryRunId, false));
	fixture.session.emit(agentEndEvent());
	expect(fixture.session.followUps).toHaveLength(1);

	const next = await app.search.search("accepted final question");
	if (next.kind !== "success") throw new Error("Expected an offline successful search.");
	fixture.session.emit(searchEvent(next.queryRunId));
	expect(app.traces.get(searched.queryRunId)?.status).toBe("weak_evidence");
	const accepted = finalEvent(next.queryRunId);
	fixture.session.emit(accepted);
	fixture.session.emit(accepted);
	fixture.session.emit(agentEndEvent());
	fixture.session.emit(agentEndEvent());
	await runArchivistSession(fixture.runtime);
	expect(fixture.session.followUps).toHaveLength(1);
	expect(app.traces.get(next.queryRunId)?.status).toBeUndefined();
});

it("closes an impossible accepted-but-unfinished trace before replacing the active run", async () => {
	const app = await appWithCredential();
	const fixture = await createWithFakeRuntime(app);
	const first = await app.search.search("impossible accepted run");
	const second = await app.search.search("replacement run");
	if (first.kind !== "success" || second.kind !== "success") {
		throw new Error("Expected offline successful searches.");
	}

	fixture.session.emit(searchEvent(first.queryRunId));
	fixture.session.emit(finalEvent(first.queryRunId));
	fixture.session.emit(searchEvent(second.queryRunId));

	expect(app.traces.get(first.queryRunId)?.status).toBe("weak_evidence");
	expect(app.traces.get(first.queryRunId)?.events.at(-1)).toMatchObject({
		type: "query_failed",
		code: "ARCHIVIST_FINAL_SUBMISSION_REQUIRED",
	});
});

it("installs one subscriber, waits for idle, and leaves subscription cleanup to runtime disposal", async () => {
	const app = await appWithCredential();
	const fixture = await createWithFakeRuntime(app);
	await runArchivistSession(fixture.runtime);
	await runArchivistSession(fixture.runtime);
	expect(fixture.session.subscribeCount).toBe(1);
	expect(fixture.session.waitForIdle).toHaveBeenCalledTimes(4);
	await fixture.runtime.dispose();
	expect(fixture.dispose).toHaveBeenCalledOnce();
	expect(fixture.session.listeners.size).toBe(0);
});

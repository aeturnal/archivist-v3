import { spawnSync } from "node:child_process";
import { expect, it, vi } from "vitest";
import { type CliDependencies, main } from "../../src/bin/archivist.js";

const health = {
	home: "archivist-home",
	embeddingProvider: "fake",
	embeddingModel: "archivist-fake-v1",
	registry: "ready",
	index: "ready",
	fingerprint: "public-fingerprint",
	credential: "not_required",
	embeddingCredential: "missing",
	conversationalSelection: "missing",
	conversationalCredential: "missing",
} as const;

type Signal = "SIGINT" | "SIGTERM";
type FakeContainer = {
	check: ReturnType<typeof vi.fn<() => Promise<typeof health>>>;
	dispose: ReturnType<typeof vi.fn<() => Promise<void>>>;
};
type FakeRuntime = {
	dispose: ReturnType<typeof vi.fn<() => Promise<void>>>;
};
type FakeDependencies = CliDependencies<FakeContainer, FakeRuntime>;

function dependencies(overrides: Partial<FakeDependencies> = {}) {
	const app: FakeContainer = {
		check: vi.fn(async () => health),
		dispose: vi.fn(async () => {}),
	};
	const originalRuntimeDispose = vi.fn(async () => {});
	const runtime: FakeRuntime = { dispose: originalRuntimeDispose };
	const output: string[] = [];
	const handlers = new Map<Signal, () => void>();
	let exitHandler: ((code: number) => void) | undefined;
	const events: string[] = [];
	const removeSignalListener = vi.fn();
	const removeExitListener = vi.fn();
	const values: FakeDependencies = {
		nodeVersion: "22.19.0",
		getWorkingDirectory: vi.fn(() => "/test-launch-directory"),
		createContainer: vi.fn(async () => app),
		createRuntime: vi.fn(async (_container, _launchCwd) => runtime),
		write: vi.fn((line: string) => output.push(line)),
		runInteractive: vi.fn(async (_runtime, _options, onReady) => {
			events.push("pi:init");
			onReady();
			events.push("pi:run");
		}),
		addSignalListener: vi.fn((signal, handler) => {
			events.push(`archivist:${signal}`);
			handlers.set(signal, handler);
			return () => {
				handlers.delete(signal);
				removeSignalListener(signal);
			};
		}),
		addExitListener: vi.fn((handler) => {
			events.push("archivist:exit");
			exitHandler = handler;
			return () => {
				exitHandler = undefined;
				removeExitListener();
			};
		}),
		requestSignal: vi.fn((signal) => handlers.get(signal)?.()),
		setExitCode: vi.fn(),
		...overrides,
	};
	return {
		app,
		runtime,
		originalRuntimeDispose,
		output,
		handlers,
		events,
		removeSignalListener,
		removeExitListener,
		emitExit: (code: number) => exitHandler?.(code),
		values,
	};
}

it("does not execute main when the bin module is imported", async () => {
	const originalExitCode = process.exitCode;
	process.exitCode = undefined;
	const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
	vi.resetModules();
	await import("../../src/bin/archivist.js");
	expect(stderr).not.toHaveBeenCalled();
	expect(process.exitCode).toBeUndefined();
	stderr.mockRestore();
	process.exitCode = originalExitCode;
});

it.each([
	["22.19.0", true],
	["22.19.1", true],
	["23.0.0-pre", true],
	["22.18.99", false],
	["22.19", false],
	["v22.19.0", false],
	["not-a-version", false],
])("gates Node version %s before container creation", async (nodeVersion, supported) => {
	const fixture = dependencies({ nodeVersion });
	if (supported) {
		await main(["--check"], fixture.values);
		expect(fixture.app.check).toHaveBeenCalledOnce();
	} else {
		await expect(main(["--check"], fixture.values)).rejects.toMatchObject({
			code: "ARCHIVIST_NODE_VERSION_UNSUPPORTED",
			message: "Archivist requires a supported Node.js version.",
		});
		expect(fixture.values.createContainer).not.toHaveBeenCalled();
	}
});

it("prints only the deterministic redacted health allowlist without creating Pi", async () => {
	const fixture = dependencies();
	await main(["--check"], fixture.values);

	expect(fixture.output).toEqual([JSON.stringify(health)]);
	expect(Object.keys(JSON.parse(fixture.output[0] ?? "{}"))).toEqual([
		"home", "embeddingProvider", "embeddingModel", "registry", "index", "fingerprint", "credential",
		"embeddingCredential", "conversationalSelection", "conversationalCredential",
	]);
	expect(fixture.values.createRuntime).not.toHaveBeenCalled();
	expect(fixture.values.runInteractive).not.toHaveBeenCalled();
	expect(fixture.app.dispose).toHaveBeenCalledOnce();
});

it.each([
	["check", "ARCHIVIST_CLI_INVALID"],
	["--check", "extra", "ARCHIVIST_CLI_INVALID"],
	["--model", "x", "ARCHIVIST_CLI_INVALID"],
])("rejects unsupported CLI arguments before storage", async (...args) => {
	const expectedCode = args.pop();
	const fixture = dependencies();
	await expect(main(args, fixture.values)).rejects.toMatchObject({ code: expectedCode });
	expect(fixture.values.createContainer).not.toHaveBeenCalled();
});

it("disposes the check container once and preserves the primary check failure", async () => {
	const fixture = dependencies();
	fixture.app.check.mockRejectedValueOnce(new Error("primary check failure"));
	fixture.app.dispose.mockRejectedValueOnce(new Error("secondary dispose failure"));
	await expect(main(["--check"], fixture.values)).rejects.toThrow("primary check failure");
	expect(fixture.app.dispose).toHaveBeenCalledOnce();
});

it("captures the launch directory once and passes it to runtime creation", async () => {
	const fixture = dependencies();
	const getWorkingDirectory = vi
		.fn<() => string>()
		.mockReturnValue("/workspace/from-launch");
	fixture.values.getWorkingDirectory = getWorkingDirectory;

	await main([], fixture.values);

	expect(getWorkingDirectory).toHaveBeenCalledOnce();
	expect(fixture.values.createRuntime).toHaveBeenCalledWith(
		fixture.app,
		"/workspace/from-launch",
	);
});

it("shows the setup notice in the first TUI launch before installing hooks and cleans up", async () => {
	const fixture = dependencies();
	Object.assign(fixture.runtime, {
		modelFallbackMessage: "No authenticated model is selected. Use /login, then /model. Corpus import and search require an OpenAI API key from /login openai.",
	});
	await main([], fixture.values);

	expect(fixture.values.createRuntime).toHaveBeenCalledWith(
		fixture.app,
		"/test-launch-directory",
	);
	expect(fixture.values.runInteractive).toHaveBeenCalledWith(
		fixture.runtime,
		{
			initialImages: [],
			initialMessages: [],
			modelFallbackMessage: "No authenticated model is selected. Use /login, then /model. Corpus import and search require an OpenAI API key from /login openai.",
		},
		expect.any(Function),
	);
	expect(fixture.events).toEqual([
		"pi:init",
		"archivist:SIGINT",
		"archivist:SIGTERM",
		"archivist:exit",
		"pi:run",
	]);
	expect(fixture.originalRuntimeDispose).toHaveBeenCalledOnce();
	expect(fixture.app.dispose).toHaveBeenCalledOnce();
	expect(fixture.removeSignalListener).toHaveBeenCalledTimes(2);
	expect(fixture.removeExitListener).toHaveBeenCalledOnce();
});

it("disposes the container when runtime creation fails and preserves that failure", async () => {
	const fixture = dependencies();
	vi.mocked(fixture.values.createRuntime).mockRejectedValueOnce(new Error("primary runtime failure"));
	fixture.app.dispose.mockRejectedValueOnce(new Error("secondary dispose failure"));
	await expect(main([], fixture.values)).rejects.toThrow("primary runtime failure");
	expect(fixture.app.dispose).toHaveBeenCalledOnce();
});

it("removes already-installed hooks when readiness setup fails", async () => {
	const fixture = dependencies();
	vi.mocked(fixture.values.addSignalListener).mockImplementationOnce((_signal, _handler) =>
		() => fixture.removeSignalListener("SIGINT"),
	).mockImplementationOnce(() => { throw new Error("primary hook failure"); });

	await expect(main([], fixture.values)).rejects.toThrow("primary hook failure");

	expect(fixture.removeSignalListener).toHaveBeenCalledOnce();
	expect(fixture.originalRuntimeDispose).toHaveBeenCalledOnce();
	expect(fixture.app.dispose).toHaveBeenCalledOnce();
});

it("uses the patched runtime disposal for Pi normal quit and concurrent final cleanup", async () => {
	const fixture = dependencies();
	vi.mocked(fixture.values.runInteractive).mockImplementationOnce(async (runtime, _options, onReady) => {
		fixture.events.push("pi:init");
		onReady();
		fixture.events.push("pi:run");
		await Promise.all([runtime.dispose(), runtime.dispose()]);
		fixture.emitExit(0);
	});

	await main([], fixture.values);

	expect(fixture.originalRuntimeDispose).toHaveBeenCalledOnce();
	expect(fixture.app.dispose).toHaveBeenCalledOnce();
	expect(fixture.values.setExitCode).not.toHaveBeenCalled();
});

it.each([
	["runtime", "SIGINT"],
	["runtime", "SIGTERM"],
	["container", "SIGINT"],
	["container", "SIGTERM"],
] as const)(
	"makes detached Pi shutdown safe when %s disposal fails during %s",
	async (failingResource, signal) => {
		const fixture = dependencies();
		const shutdownFailure = new Error(`${failingResource} shutdown failure`);
		if (failingResource === "runtime") {
			fixture.originalRuntimeDispose.mockRejectedValueOnce(shutdownFailure);
		} else {
			fixture.app.dispose.mockRejectedValueOnce(shutdownFailure);
		}
		vi.mocked(fixture.values.requestSignal).mockImplementation(() => {
			queueMicrotask(() => fixture.handlers.get("SIGTERM")?.());
		});
		const unhandledRejections: unknown[] = [];
		const onUnhandledRejection = (reason: unknown): void => {
			unhandledRejections.push(reason);
		};
		process.on("unhandledRejection", onUnhandledRejection);

		vi.mocked(fixture.values.runInteractive).mockImplementationOnce(
			async (runtime, _options, onReady) => {
				onReady();
				fixture.handlers.get(signal)?.();
				void runtime.dispose();
				await new Promise<void>((resolve) => setImmediate(resolve));
				await expect(runtime.dispose()).resolves.toBeUndefined();
				fixture.events.push("pi:continued-after-shutdown");
				fixture.emitExit(0);
			},
		);

		try {
			await expect(main([], fixture.values)).rejects.toBe(shutdownFailure);
		} finally {
			process.off("unhandledRejection", onUnhandledRejection);
		}

		expect(unhandledRejections).toEqual([]);
		expect(fixture.events).toContain("pi:continued-after-shutdown");
		expect(fixture.values.setExitCode).toHaveBeenCalledOnce();
		expect(fixture.values.setExitCode).toHaveBeenCalledWith(1);
		expect(fixture.originalRuntimeDispose).toHaveBeenCalledOnce();
		expect(fixture.app.dispose).toHaveBeenCalledOnce();
		expect(fixture.output).toEqual([]);
	},
);

it("rejects a strict shutdown failure after Pi returns from its safe shutdown", async () => {
	const fixture = dependencies();
	const shutdownFailure = new Error("strict runtime shutdown failure");
	fixture.originalRuntimeDispose.mockRejectedValueOnce(shutdownFailure);
	vi.mocked(fixture.values.runInteractive).mockImplementationOnce(async (runtime, _options, onReady) => {
		onReady();
		await expect(runtime.dispose()).resolves.toBeUndefined();
	});

	await expect(main([], fixture.values)).rejects.toBe(shutdownFailure);

	expect(fixture.originalRuntimeDispose).toHaveBeenCalledOnce();
	expect(fixture.app.dispose).toHaveBeenCalledOnce();
});

it("handles an initialization error with shared disposal before hooks exist", async () => {
	const fixture = dependencies({
		runInteractive: vi.fn(async () => { throw new Error("primary init failure"); }),
	});
	fixture.originalRuntimeDispose.mockRejectedValueOnce(new Error("secondary runtime dispose failure"));
	await expect(main([], fixture.values)).rejects.toThrow("primary init failure");
	expect(fixture.originalRuntimeDispose).toHaveBeenCalledOnce();
	expect(fixture.app.dispose).toHaveBeenCalledOnce();
	expect(fixture.values.addSignalListener).not.toHaveBeenCalled();
});

it("preserves an interactive error over shared runtime and container disposal failures", async () => {
	const fixture = dependencies({
		runInteractive: vi.fn(async (_runtime, _options, onReady) => {
			onReady();
			throw new Error("primary interactive failure");
		}),
	});
	fixture.originalRuntimeDispose.mockRejectedValueOnce(new Error("secondary runtime dispose failure"));
	fixture.app.dispose.mockRejectedValueOnce(new Error("tertiary container dispose failure"));
	await expect(main([], fixture.values)).rejects.toThrow("primary interactive failure");
	expect(fixture.originalRuntimeDispose).toHaveBeenCalledOnce();
	expect(fixture.app.dispose).toHaveBeenCalledOnce();
	expect(fixture.removeSignalListener).toHaveBeenCalledTimes(2);
	expect(fixture.removeExitListener).toHaveBeenCalledOnce();
});

it.each([
	["SIGINT", 130, true],
	["SIGTERM", 143, false],
] as const)("lets Pi gracefully finish %s while preserving status %i", async (signal, exitCode, requestsTerm) => {
	const fixture = dependencies();
	vi.mocked(fixture.values.runInteractive).mockImplementationOnce(async (runtime, _options, onReady) => {
		fixture.events.push("pi:init");
		onReady();
		fixture.events.push("pi:run");
		fixture.handlers.get(signal)?.();
		fixture.handlers.get(signal)?.();
		await Promise.all([runtime.dispose(), runtime.dispose()]);
		fixture.emitExit(0);
	});

	await main([], fixture.values);

	expect(fixture.originalRuntimeDispose).toHaveBeenCalledOnce();
	expect(fixture.app.dispose).toHaveBeenCalledOnce();
	expect(fixture.values.setExitCode).toHaveBeenCalledOnce();
	expect(fixture.values.setExitCode).toHaveBeenCalledWith(exitCode);
	expect(fixture.values.requestSignal).toHaveBeenCalledTimes(requestsTerm ? 1 : 0);
	if (requestsTerm) expect(fixture.values.requestSignal).toHaveBeenCalledWith("SIGTERM");
	expect(fixture.removeSignalListener).toHaveBeenCalledTimes(2);
	expect(fixture.removeExitListener).toHaveBeenCalledOnce();
});

it("keeps SIGINT status after its asynchronous requested SIGTERM reaches the listener", async () => {
	const fixture = dependencies();
	let requestedSignalHandled = false;
	vi.mocked(fixture.values.requestSignal).mockImplementation(() => {
		queueMicrotask(() => {
			fixture.handlers.get("SIGTERM")?.();
			requestedSignalHandled = true;
		});
	});
	vi.mocked(fixture.values.runInteractive).mockImplementationOnce(async (runtime, _options, onReady) => {
		onReady();
		fixture.handlers.get("SIGINT")?.();
		await new Promise<void>((resolve) => setImmediate(resolve));
		expect(requestedSignalHandled).toBe(true);
		await runtime.dispose();
		fixture.emitExit(0);
	});

	await main([], fixture.values);

	expect(fixture.values.requestSignal).toHaveBeenCalledWith("SIGTERM");
	expect(fixture.values.setExitCode).toHaveBeenCalledOnce();
	expect(fixture.values.setExitCode).toHaveBeenCalledWith(130);
});

it("Node honors an exit listener changing process.exit(0) to signal status", () => {
	const result = spawnSync(
		process.execPath,
		["-e", "process.on('exit',()=>{process.exitCode=130});process.exit(0)"],
		{ encoding: "utf8" },
	);
	expect(result.status).toBe(130);
});

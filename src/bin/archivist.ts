#!/usr/bin/env node

import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
	InteractiveMode,
	type AgentSessionRuntime,
} from "@earendil-works/pi-coding-agent";
import {
	createArchivistContainer,
	type ArchivistContainer,
	type HealthReport,
} from "../app/container.js";
import { createArchivistRuntime } from "../pi/runtime.js";

interface CliError {
	readonly code: string;
	readonly message: string;
}

interface CliContainer {
	check(): Promise<HealthReport>;
	dispose(): Promise<void>;
}

interface CliRuntime {
	readonly modelFallbackMessage?: string | undefined;
	dispose(): Promise<void>;
}

interface InteractiveLaunchOptions {
	readonly initialImages: readonly [];
	readonly initialMessages: readonly [];
	readonly modelFallbackMessage?: string;
}

export interface CliDependencies<
	Container extends CliContainer = ArchivistContainer,
	Runtime extends CliRuntime = AgentSessionRuntime,
> {
	readonly nodeVersion: string;
	getWorkingDirectory(): string;
	createContainer(): Promise<Container>;
	createRuntime(container: Container, launchCwd: string): Promise<Runtime>;
	write(line: string): void;
	runInteractive(
		runtime: Runtime,
		options: InteractiveLaunchOptions,
		onReady: () => void,
	): Promise<void>;
	addSignalListener(
		signal: "SIGINT" | "SIGTERM",
		listener: () => void,
	): () => void;
	addExitListener(listener: (code: number) => void): () => void;
	requestSignal(signal: "SIGTERM"): void;
	setExitCode(code: number): void;
}

function stableError(code: string, message: string): CliError {
	return { code, message };
}

function parseVersion(
	version: string,
): readonly [number, number, number] | undefined {
	const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version);
	if (match === null) return undefined;
	const major = Number(match[1]);
	const minor = Number(match[2]);
	const patch = Number(match[3]);
	if (![major, minor, patch].every(Number.isSafeInteger)) return undefined;
	return [major, minor, patch];
}

function isSupportedNodeVersion(version: string): boolean {
	const parsed = parseVersion(version);
	if (parsed === undefined) return false;
	const [major, minor, patch] = parsed;
	return (
		major > 22 || (major === 22 && (minor > 19 || (minor === 19 && patch >= 0)))
	);
}

function formatHealth(health: HealthReport): string {
	return JSON.stringify({
		home: health.home,
		embeddingProvider: health.embeddingProvider,
		embeddingModel: health.embeddingModel,
		registry: health.registry,
		index: health.index,
		fingerprint: health.fingerprint,
		credential: health.credential,
		embeddingCredential: health.embeddingCredential,
		conversationalSelection: health.conversationalSelection,
		conversationalCredential: health.conversationalCredential,
	});
}

async function dispose(
	runtime: CliRuntime | undefined,
	container: Pick<CliContainer, "dispose">,
): Promise<void> {
	let failure: unknown;
	if (runtime !== undefined) {
		try {
			await runtime.dispose();
		} catch (error) {
			failure = error;
		}
	}
	try {
		await container.dispose();
	} catch (error) {
		failure ??= error;
	}
	if (failure !== undefined) throw failure;
}

const interactiveOptions: InteractiveLaunchOptions = {
	initialImages: [],
	initialMessages: [],
};

const productionCliDependencies: CliDependencies = {
	nodeVersion: process.versions.node,
	getWorkingDirectory: () => process.cwd(),
	createContainer: createArchivistContainer,
	createRuntime: createArchivistRuntime,
	write(line) {
		process.stdout.write(`${line}\n`);
	},
	async runInteractive(runtime, options, onReady) {
		const mode = new InteractiveMode(runtime, {
			initialImages: [...options.initialImages],
			initialMessages: [...options.initialMessages],
			...(options.modelFallbackMessage === undefined
				? {}
				: { modelFallbackMessage: options.modelFallbackMessage }),
		});
		let primaryFailure: unknown;
		try {
			await mode.init();
			onReady();
			await mode.run();
		} catch (error) {
			primaryFailure = error;
		}
		try {
			mode.stop();
		} catch (error) {
			primaryFailure ??= error;
		}
		if (primaryFailure !== undefined) throw primaryFailure;
	},
	addSignalListener(signal, listener) {
		process.on(signal, listener);
		return () => process.off(signal, listener);
	},
	addExitListener(listener) {
		process.on("exit", listener);
		return () => process.off("exit", listener);
	},
	requestSignal(signal) {
		process.kill(process.pid, signal);
	},
	setExitCode(code) {
		process.exitCode = code;
	},
};

export async function main(
	argv: readonly string[] = process.argv.slice(2),
	dependencies: CliDependencies<
		CliContainer,
		CliRuntime
	> = productionCliDependencies,
): Promise<void> {
	if (!isSupportedNodeVersion(dependencies.nodeVersion)) {
		throw stableError(
			"ARCHIVIST_NODE_VERSION_UNSUPPORTED",
			"Archivist requires a supported Node.js version.",
		);
	}
	const checkOnly = argv.length === 1 && argv[0] === "--check";
	if (!(argv.length === 0 || checkOnly)) {
		throw stableError(
			"ARCHIVIST_CLI_INVALID",
			"Archivist received unsupported command arguments.",
		);
	}

	const launchCwd = dependencies.getWorkingDirectory();
	const container = await dependencies.createContainer();
	if (checkOnly) {
		let primaryFailure: unknown;
		try {
			dependencies.write(formatHealth(await container.check()));
		} catch (error) {
			primaryFailure = error;
		}
		try {
			await dispose(undefined, container);
		} catch (error) {
			if (primaryFailure === undefined) primaryFailure = error;
		}
		if (primaryFailure !== undefined) throw primaryFailure;
		return;
	}

	let runtime: CliRuntime;
	try {
		runtime = await dependencies.createRuntime(container, launchCwd);
	} catch (error) {
		try {
			await dispose(undefined, container);
		} catch {
			// The runtime startup failure is the primary error.
		}
		throw error;
	}

	const originalRuntimeDispose = runtime.dispose.bind(runtime);
	let shutdownPromise: Promise<void> | undefined;
	let shutdownFailure: unknown;
	const strictShutdown = (): Promise<void> =>
		(shutdownPromise ??= dispose(
			{ dispose: originalRuntimeDispose },
			container,
		));
	const piSafeShutdown = async (): Promise<void> => {
		try {
			await strictShutdown();
		} catch (error) {
			shutdownFailure ??= error;
		}
	};
	runtime.dispose = piSafeShutdown;

	let desiredExitCode: 130 | 143 | undefined;
	const removeHandlers: Array<() => void> = [];
	const onReady = (): void => {
		try {
			removeHandlers.push(
				dependencies.addSignalListener("SIGINT", () => {
					if (desiredExitCode !== undefined) return;
					desiredExitCode = 130;
					dependencies.requestSignal("SIGTERM");
				}),
			);
			removeHandlers.push(
				dependencies.addSignalListener("SIGTERM", () => {
					desiredExitCode ??= 143;
				}),
			);
			removeHandlers.push(
				dependencies.addExitListener(() => {
					if (shutdownFailure !== undefined) dependencies.setExitCode(1);
					else if (desiredExitCode !== undefined)
						dependencies.setExitCode(desiredExitCode);
				}),
			);
		} catch (error) {
			for (const remove of removeHandlers.splice(0)) remove();
			throw error;
		}
	};

	let primaryFailure: unknown;
	try {
		await dependencies.runInteractive(
			runtime,
			{
				...interactiveOptions,
				...(runtime.modelFallbackMessage === undefined
					? {}
					: { modelFallbackMessage: runtime.modelFallbackMessage }),
			},
			onReady,
		);
	} catch (error) {
		primaryFailure = error;
	} finally {
		for (const remove of removeHandlers.splice(0)) remove();
	}
	try {
		await strictShutdown();
	} catch (error) {
		if (primaryFailure === undefined) primaryFailure = error;
	}
	if (primaryFailure !== undefined) throw primaryFailure;
}

function isDirectExecution(): boolean {
	if (process.argv[1] === undefined) return false;
	try {
		return (
			realpathSync(fileURLToPath(import.meta.url)) ===
			realpathSync(process.argv[1])
		);
	} catch {
		return false;
	}
}

if (isDirectExecution()) {
	void main().catch(() => {
		process.stderr.write("archivist: ARCHIVIST_COMMAND_FAILED\n");
		process.exitCode = 1;
	});
}

import { dirname } from "node:path";
import type { ArchivistLayout } from "../config/layout.js";
import {
	readPrivateJsonObject,
	replacePrivateJsonObject,
	withPrivateLock,
	type PrivateJsonFile,
} from "./private-json.js";

export type IsolatedCredential =
	| {
			readonly type: "api_key";
			readonly key?: string;
			readonly env?: Readonly<Record<string, string>>;
	  }
	| ({
			readonly type: "oauth";
			readonly access: string;
			readonly refresh: string;
			readonly expires: number;
	  } & Readonly<Record<string, unknown>>);

type CredentialInfo = {
	readonly providerId: string;
	readonly type: "api_key" | "oauth";
};

function privateAuth(layout: ArchivistLayout): PrivateJsonFile {
	return {
		directory: dirname(layout.piAuth),
		path: layout.piAuth,
		maxBytes: 64 * 1024,
		invalidCode: "ARCHIVIST_PI_AUTH_INVALID",
	};
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function invalidAuth(): never {
	throw Object.assign(new Error("The isolated Pi credentials are invalid."), {
		code: "ARCHIVIST_PI_AUTH_INVALID",
	});
}

function validProviderId(value: string): boolean {
	return value.length > 0 && value === value.trim() && !/[\u0000-\u001f\u007f]/.test(value);
}

function requireProviderId(providerId: string): void {
	if (!validProviderId(providerId)) invalidAuth();
}

function isLiteralApiKey(value: unknown): value is string {
	return (
		typeof value === "string" &&
		value.trim() !== "" &&
		!value.startsWith("!") &&
		!value.includes("$")
	);
}

function copyAndFreeze(value: unknown): unknown {
	if (Array.isArray(value)) return Object.freeze(value.map(copyAndFreeze));
	if (isRecord(value)) {
		return Object.freeze(
			Object.fromEntries(
				Object.entries(value).map(([key, entry]) => [key, copyAndFreeze(entry)]),
			),
		);
	}
	return value;
}

function validateCredential(value: unknown): IsolatedCredential {
	if (!isRecord(value) || (value.type !== "api_key" && value.type !== "oauth")) {
		return invalidAuth();
	}

	if (value.type === "api_key") {
		if (
			Object.keys(value).some((key) => key !== "type" && key !== "key" && key !== "env") ||
			(value.key !== undefined && typeof value.key !== "string") ||
			(value.env !== undefined &&
				(!isRecord(value.env) || Object.values(value.env).some((entry) => typeof entry !== "string")))
		) {
			return invalidAuth();
		}
		const credential: { type: "api_key"; key?: string; env?: Readonly<Record<string, string>> } = {
			type: "api_key",
		};
		if (value.key !== undefined) credential.key = value.key;
		if (value.env !== undefined) {
			credential.env = copyAndFreeze(value.env) as Readonly<Record<string, string>>;
		}
		return Object.freeze(credential);
	}

	if (
		typeof value.access !== "string" ||
		value.access.trim() === "" ||
		typeof value.refresh !== "string" ||
		value.refresh.trim() === "" ||
		typeof value.expires !== "number" ||
		!Number.isFinite(value.expires)
	) {
		return invalidAuth();
	}
	return copyAndFreeze(value) as IsolatedCredential;
}

function loadCredentials(authFile: PrivateJsonFile): Map<string, IsolatedCredential> {
	const auth = readPrivateJsonObject(authFile) ?? {};
	const credentials = new Map<string, IsolatedCredential>();
	for (const [providerId, credential] of Object.entries(auth)) {
		requireProviderId(providerId);
		credentials.set(providerId, validateCredential(credential));
	}
	return credentials;
}

export class IsolatedCredentialStore {
	private constructor(
		private readonly authFile: PrivateJsonFile,
		private credentials: ReadonlyMap<string, IsolatedCredential>,
	) {}

	static load(layout: ArchivistLayout): IsolatedCredentialStore {
		const authFile = privateAuth(layout);
		return new IsolatedCredentialStore(authFile, loadCredentials(authFile));
	}

	async read(providerId: string): Promise<IsolatedCredential | undefined> {
		requireProviderId(providerId);
		return this.credentials.get(providerId);
	}

	private async mutate<T>(
		providerId: string,
		fn: (
			current: IsolatedCredential | undefined,
			credentials: Map<string, IsolatedCredential>,
		) => Promise<{ readonly changed: boolean; readonly result: T }>,
	): Promise<T> {
		requireProviderId(providerId);
		return withPrivateLock(this.authFile, async () => {
			const credentials = loadCredentials(this.authFile);
			const mutation = await fn(credentials.get(providerId), credentials);
			if (mutation.changed) {
				replacePrivateJsonObject(this.authFile, Object.fromEntries(credentials));
			}
			this.credentials = credentials;
			return mutation.result;
		});
	}

	async modify(
		providerId: string,
		fn: (current: IsolatedCredential | undefined) => Promise<IsolatedCredential | undefined>,
	): Promise<IsolatedCredential | undefined> {
		return this.mutate(providerId, async (current, credentials) => {
			const returned = await fn(current);
			if (returned === undefined) return { changed: false, result: current };

			const next = validateCredential(returned);
			credentials.set(providerId, next);
			return { changed: true, result: next };
		});
	}

	async delete(providerId: string): Promise<void> {
		await this.mutate(providerId, async (current, credentials) => {
			if (current === undefined) return { changed: false, result: undefined };
			credentials.delete(providerId);
			return { changed: true, result: undefined };
		});
	}

	async list(): Promise<readonly CredentialInfo[]> {
		return Object.freeze(
			[...this.credentials]
				.map(([providerId, credential]) => Object.freeze({ providerId, type: credential.type }))
				.sort((left, right) => (
					left.providerId < right.providerId ? -1 : left.providerId > right.providerId ? 1 : 0
				)),
		);
	}

	async hasUsableCredential(providerId: string): Promise<boolean> {
		requireProviderId(providerId);
		const credential = this.credentials.get(providerId);
		return credential?.type === "oauth" || isLiteralApiKey(credential?.key);
	}
}

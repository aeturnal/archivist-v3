import { constants, lstatSync, realpathSync } from "node:fs";
import { lstat, mkdir, open, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

export interface ArchivistLayout {
	readonly home: string;
	readonly registryPath: string;
	readonly profilePath: string;
	readonly sourcesDir: string;
	readonly lanceDbDir: string;
	readonly piAuth: string;
	readonly piModels: string;
	readonly piSettings: string;
	readonly sessionsDir: string;
}

const physicalHomes = new WeakMap<object, string>();

function isMissing(error: unknown): boolean {
	return (
		typeof error === "object" &&
		error !== null &&
		"code" in error &&
		error.code === "ENOENT"
	);
}

function relativeInside(root: string, candidate: string): string {
	const relativeCandidate = relative(root, candidate);
	if (
		relativeCandidate === ".." ||
		relativeCandidate.startsWith(`..${sep}`) ||
		isAbsolute(relativeCandidate)
	) {
		throw new Error(`Path is outside the Archivist home: ${candidate}`);
	}
	return relativeCandidate;
}

function rejectSymlink(path: string): void {
	let details;
	try {
		details = lstatSync(path);
	} catch (error) {
		if (isMissing(error)) {
			return;
		}
		throw error;
	}
	if (details.isSymbolicLink()) {
		throw new Error(`Archivist paths must not traverse a symlink: ${path}`);
	}
}

function verifyPhysicalContainment(
	layout: Pick<ArchivistLayout, "home">,
	relativeCandidate: string,
): void {
	let physicalHome = physicalHomes.get(layout);
	try {
		rejectSymlink(layout.home);
		const currentPhysicalHome = realpathSync(layout.home);
		if (physicalHome === undefined) {
			physicalHome = currentPhysicalHome;
			physicalHomes.set(layout, physicalHome);
		} else if (physicalHome !== currentPhysicalHome) {
			throw new Error("The physical Archivist home changed.");
		}
	} catch (error) {
		if (isMissing(error)) {
			return;
		}
		throw error;
	}

	let existingPath = layout.home;
	if (relativeCandidate !== "") {
		for (const segment of relativeCandidate.split(sep)) {
			existingPath = join(existingPath, segment);
			try {
				rejectSymlink(existingPath);
				lstatSync(existingPath);
			} catch (error) {
				if (isMissing(error)) {
					existingPath = resolve(existingPath, "..");
					break;
				}
				throw error;
			}
		}
	}

	const physicalExistingPath = realpathSync(existingPath);
	relativeInside(physicalHome, physicalExistingPath);
}

export function resolveHome(env: NodeJS.ProcessEnv): string {
	const configuredHome = env.ARCHIVIST_HOME;
	if (configuredHome !== undefined && configuredHome !== "") {
		if (!isAbsolute(configuredHome)) {
			throw new Error("ARCHIVIST_HOME must be an absolute path.");
		}
		return resolve(configuredHome);
	}

	return join(homedir(), ".archivist");
}

export function assertContained(
	layout: Pick<ArchivistLayout, "home">,
	candidate: string,
): string {
	const resolvedCandidate = resolve(candidate);
	const relativeCandidate = relativeInside(layout.home, resolvedCandidate);
	verifyPhysicalContainment(layout, relativeCandidate);
	return resolvedCandidate;
}

async function establishPhysicalHome(home: string): Promise<string> {
	rejectSymlink(home);
	await mkdir(home, { recursive: true, mode: 0o700 });
	const details = await lstat(home);
	if (details.isSymbolicLink()) {
		throw new Error(`Archivist paths must not traverse a symlink: ${home}`);
	}
	if (!details.isDirectory()) {
		throw new Error(`Archivist home is not a directory: ${home}`);
	}
	return realpath(home);
}

async function setPrivateDirectoryMode(
	layout: ArchivistLayout,
	directory: string,
): Promise<void> {
	assertContained(layout, directory);
	await mkdir(directory, { recursive: true, mode: 0o700 });
	assertContained(layout, directory);

	if (process.platform === "win32") {
		return;
	}

	const handle = await open(
		directory,
		constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
	);
	try {
		const [openedDetails, pathDetails] = await Promise.all([
			handle.stat(),
			lstat(directory),
		]);
		assertContained(layout, directory);
		if (
			pathDetails.isSymbolicLink() ||
			openedDetails.dev !== pathDetails.dev ||
			openedDetails.ino !== pathDetails.ino
		) {
			throw new Error(
				`Archivist directory changed while opening: ${directory}`,
			);
		}
		await handle.chmod(0o700);
	} finally {
		await handle.close();
	}
}

export async function createLayout(home: string): Promise<ArchivistLayout> {
	if (!isAbsolute(home)) {
		throw new Error("Archivist home must be an absolute path.");
	}

	const resolvedHome = resolve(home);
	const physicalHome = await establishPhysicalHome(resolvedHome);
	const base = { home: resolvedHome };
	physicalHomes.set(base, physicalHome);
	const layout: ArchivistLayout = {
		home: base.home,
		registryPath: assertContained(
			base,
			join(base.home, "data", "corpora", "default", "registry.sqlite3"),
		),
		profilePath: join(
			base.home,
			"data",
			"corpora",
			"default",
			"profile.json",
		),
		sourcesDir: assertContained(
			base,
			join(base.home, "data", "corpora", "default", "sources"),
		),
		lanceDbDir: assertContained(
			base,
			join(base.home, "data", "corpora", "default", "lancedb"),
		),
		piAuth: assertContained(base, join(base.home, "pi", "auth.json")),
		piModels: assertContained(base, join(base.home, "pi", "models.json")),
		piSettings: assertContained(base, join(base.home, "pi", "settings.json")),
		sessionsDir: assertContained(base, join(base.home, "pi", "sessions")),
	};
	physicalHomes.set(layout, physicalHome);

	const directories = [
		layout.home,
		join(layout.home, "pi"),
		layout.sessionsDir,
		join(layout.home, "data"),
		join(layout.home, "data", "corpora"),
		join(layout.home, "data", "corpora", "default"),
		layout.sourcesDir,
		layout.lanceDbDir,
	];
	for (const directory of directories) {
		await setPrivateDirectoryMode(layout, directory);
	}

	for (const managedPath of Object.values(layout)) {
		if (managedPath !== layout.profilePath) {
			assertContained(layout, managedPath);
		}
	}

	return layout;
}

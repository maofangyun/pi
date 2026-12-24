// Shared real Python 3 + PyMuPDF discovery helper (Section 3.5 & 4.3.2).
// Order: explicit config path -> `py -3` launcher -> PATH `python3`/`python` excluding Windows Store stub (`WindowsApps`).

import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { stripCredentialsFromEnv } from "../secrets/credential-store.ts";

export interface PythonCommandCandidate {
	command: string;
	argsPrefix: string[];
	label: string;
}

export interface PythonRuntimeDiscoveryResult {
	available: boolean;
	command: string | null;
	argsPrefix: string[];
	versionInfo?: string;
	reason?: string;
}

export interface PythonPymupdfRuntimeResult {
	available: boolean;
	pythonBin: string | null;
	argsPrefix: string[];
	versionInfo?: string;
	reason?: string;
}

export interface DiscoverPythonOptions {
	explicitPath?: string;
	env?: NodeJS.ProcessEnv;
	platform?: NodeJS.Platform;
	existsFn?: (p: string) => boolean;
	execFn?: (command: string, args: string[], timeoutMs: number) => string;
}

const WINDOWS_APPS_STUB_REGEX = /[\\/]microsoft[\\/]windowsapps[\\/]python(?:3(?:\.\d+)?)?\.exe$/i;

/** Check whether a candidate path points to the non-functional Microsoft Store Python alias stub. */
export function isWindowsStorePythonStub(candidatePath: string, env: NodeJS.ProcessEnv = process.env): boolean {
	const norm = candidatePath.trim().replace(/\//g, "\\").toLowerCase();
	if (WINDOWS_APPS_STUB_REGEX.test(norm)) {
		return true;
	}
	const localAppData = env.LOCALAPPDATA?.trim().replace(/\//g, "\\").toLowerCase();
	if (localAppData) {
		const stubDir = join(localAppData, "microsoft", "windowsapps").replace(/\//g, "\\").toLowerCase();
		if (norm.startsWith(stubDir) && /python[^\\]*\.exe$/i.test(norm)) {
			return true;
		}
	}
	return false;
}

function defaultExec(command: string, args: string[], timeoutMs: number): string {
	return execFileSync(command, args, {
		encoding: "utf8",
		timeout: timeoutMs,
		env: stripCredentialsFromEnv(process.env),
		stdio: ["ignore", "pipe", "pipe"],
	});
}

function findNonStubPathExecutables(
	names: readonly string[],
	env: NodeJS.ProcessEnv,
	platform: NodeJS.Platform,
	existsFn: (p: string) => boolean,
): string[] {
	const pathValue = env.PATH ?? env.Path ?? "";
	const sep = platform === "win32" ? ";" : ":";
	const dirs = pathValue
		.split(sep)
		.map((d) => d.trim())
		.filter(Boolean);
	const found: string[] = [];
	const seen = new Set<string>();

	for (const name of names) {
		for (const dir of dirs) {
			const candidate = join(dir, name);
			const key = platform === "win32" ? candidate.toLowerCase() : candidate;
			if (seen.has(key)) continue;
			if (!existsFn(candidate)) continue;
			if (platform === "win32" && isWindowsStorePythonStub(candidate, env)) continue;
			seen.add(key);
			found.push(candidate);
		}
	}
	return found;
}

/** Build ordered Python 3 discovery candidates: explicit path -> `py -3` -> non-stub PATH executables. */
export function buildPythonCandidates(options: DiscoverPythonOptions = {}): PythonCommandCandidate[] {
	const env = options.env ?? process.env;
	const platform = options.platform ?? process.platform;
	const existsFn = options.existsFn ?? existsSync;
	const candidates: PythonCommandCandidate[] = [];

	const explicit = options.explicitPath?.trim() || env.PI_PYTHON_PATH?.trim();
	if (explicit) {
		if (platform === "win32" && isWindowsStorePythonStub(explicit, env)) {
			// Skip explicit path only if it resolves to Windows Store stub.
		} else {
			candidates.push({ command: explicit, argsPrefix: [], label: explicit });
		}
	}

	if (platform === "win32") {
		candidates.push({ command: "py", argsPrefix: ["-3"], label: "py -3" });
		const pathBins = findNonStubPathExecutables(["python3.exe", "python.exe"], env, platform, existsFn);
		for (const bin of pathBins) {
			candidates.push({ command: bin, argsPrefix: [], label: bin });
		}
	} else {
		candidates.push({ command: "python3", argsPrefix: [], label: "python3" });
		candidates.push({ command: "python", argsPrefix: [], label: "python" });
	}

	return candidates;
}

/** Discover a working real Python 3 binary (`--version` exits 0, excludes Microsoft Store stub). */
export function discoverRealPythonBinary(options: DiscoverPythonOptions = {}): PythonRuntimeDiscoveryResult {
	const execFn = options.execFn ?? defaultExec;
	const candidates = buildPythonCandidates(options);

	for (const candidate of candidates) {
		try {
			const out = execFn(candidate.command, [...candidate.argsPrefix, "--version"], 5000).trim();
			if (/Python\s+3\./i.test(out) || out.length > 0) {
				// Reject Python 2.x binaries when falling back to bare `python`.
				if (/Python\s+2\./i.test(out)) continue;
				return {
					available: true,
					command: candidate.command,
					argsPrefix: candidate.argsPrefix,
					versionInfo: out.split(/\r?\n/)[0],
				};
			}
		} catch {
			// Try next candidate
		}
	}

	return {
		available: false,
		command: null,
		argsPrefix: [],
		reason: "未检测到可用的真实 Python 3 解释器（已排除 Windows Store 占位程序并尝试 py -3 回退）。",
	};
}

/** Check whether a real Python 3 runtime with `pymupdf` (`import fitz`) is available. */
export function detectPythonPymupdfRuntime(options: DiscoverPythonOptions = {}): PythonPymupdfRuntimeResult {
	const execFn = options.execFn ?? defaultExec;
	const candidates = buildPythonCandidates(options);
	let foundPythonWithoutFitz = false;
	let fallbackPythonLabel: string | undefined;

	for (const candidate of candidates) {
		try {
			const ver = execFn(candidate.command, [...candidate.argsPrefix, "--version"], 5000).trim();
			if (/Python\s+2\./i.test(ver)) continue;
			foundPythonWithoutFitz = true;
			fallbackPythonLabel = candidate.label;
		} catch {
			continue;
		}
		try {
			const out = execFn(
				candidate.command,
				[...candidate.argsPrefix, "-c", "import fitz; print(fitz.__doc__ or 'pymupdf-ok')"],
				5000,
			).trim();
			return {
				available: true,
				pythonBin: candidate.command,
				argsPrefix: candidate.argsPrefix,
				versionInfo: out.split(/\r?\n/)[0],
			};
		} catch {
			// Try next candidate (another Python install may have pymupdf).
		}
	}

	return {
		available: false,
		pythonBin: null,
		argsPrefix: [],
		reason: foundPythonWithoutFitz
			? `已发现 Python 3（${fallbackPythonLabel}），但未安装 pymupdf（请运行 pip install pymupdf）。`
			: "未检测到可用的真实 Python 3 解释器（已排除 Windows Store 占位程序并尝试 py -3 回退）。",
	};
}

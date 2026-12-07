#!/usr/bin/env node
// Self-contained local packager for @earendil-works/pi-personal-assistant:
// 1. Builds required workspace @earendil-works/pi-* dependencies (excluding unrelated chord/durable);
// 2. Builds @earendil-works/pi-personal-assistant (dist/);
// 3. Packs all 9 tarballs into .artifacts/personal-assistant-release/;
// 4. Generates Windows local installer scripts (install-local.ps1 / install-local.cmd).

import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const appDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = resolve(appDir, "..", "..");
const releaseDir = resolve(repoRoot, ".artifacts", "personal-assistant-release");

const WORKSPACE_DEPS = [
	{ dir: "packages/telemetry", buildScript: "build" },
	{ dir: "packages/schema", buildScript: "build" },
	{ dir: "packages/tui", buildScript: "build" },
	{ dir: "packages/codemode", buildScript: "build" },
	{ dir: "packages/mcp", buildScript: "build" },
	{ dir: "packages/ai", buildScript: "build:offline" },
	{ dir: "packages/agent", buildScript: "build" },
	{ dir: "packages/coding-agent", buildScript: "build" },
];

function runNpm(args, cwd, captureStdout = false) {
	const npmExecPath = process.env.npm_execpath;
	if (npmExecPath) {
		return execFileSync(process.execPath, [npmExecPath, ...args], {
			cwd,
			encoding: "utf8",
			stdio: captureStdout ? ["ignore", "pipe", "inherit"] : "inherit",
		});
	}
	const cmd = process.platform === "win32" ? "npm.cmd" : "npm";
	return execFileSync(cmd, args, {
		cwd,
		encoding: "utf8",
		shell: process.platform === "win32",
		stdio: captureStdout ? ["ignore", "pipe", "inherit"] : "inherit",
	});
}

function packTarball(pkgDir) {
	const pkgJson = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8"));
	const raw = runNpm(["pack", "--pack-destination", releaseDir, "--silent"], pkgDir, true).trim();
	const lines = raw
		.split(/\r?\n/)
		.map((l) => l.trim())
		.filter((l) => l.endsWith(".tgz"));
	const filename = lines[lines.length - 1];
	if (!filename || !existsSync(join(releaseDir, filename))) {
		throw new Error(`Unexpected npm pack output in ${pkgDir}: ${raw}`);
	}
	return { name: pkgJson.name, version: pkgJson.version, filename };
}

rmSync(releaseDir, { recursive: true, force: true });
mkdirSync(releaseDir, { recursive: true });

console.log("[1/4] Building required @earendil-works/pi-* workspace packages...");
for (const dep of WORKSPACE_DEPS) {
	const absDir = resolve(repoRoot, dep.dir);
	console.log(`  - Building ${dep.dir} (${dep.buildScript})...`);
	runNpm(["run", dep.buildScript], absDir);
}

console.log("[2/4] Building @earendil-works/pi-personal-assistant...");
runNpm(["run", "build"], appDir);

console.log("[3/4] Packing tarballs into .artifacts/personal-assistant-release/...");
const packageTarballs = {};
for (const dep of WORKSPACE_DEPS) {
	const packed = packTarball(resolve(repoRoot, dep.dir));
	packageTarballs[packed.name] = packed.filename;
	console.log(`  - Packed ${packed.filename}`);
}
const assistantPacked = packTarball(appDir);
packageTarballs[assistantPacked.name] = assistantPacked.filename;
console.log(`  - Packed ${assistantPacked.filename}`);

cpSync(join(appDir, "assistant.config.example.json"), join(releaseDir, "assistant.config.example.json"));
const docsOutDir = join(releaseDir, "docs");
if (existsSync(join(appDir, "docs"))) {
	cpSync(join(appDir, "docs"), docsOutDir, { recursive: true });
}

writeFileSync(
	join(releaseDir, "assistant-bundle.json"),
	JSON.stringify(
		{
			generatedAt: new Date().toISOString(),
			assistantPackage: assistantPacked.name,
			assistantVersion: assistantPacked.version,
			assistantTarball: assistantPacked.filename,
			tarballs: packageTarballs,
		},
		null,
		2,
	),
	"utf8",
);

console.log("[4/4] Generating Windows local installer scripts (install-local.ps1 / install-local.cmd)...");
const installPs1 = `param(
	[string]$InstallDir = "$env:LOCALAPPDATA\\pi-assistant-app",
	[switch]$AddToUserPath
)

$ErrorActionPreference = "Stop"
$BundleDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$BundleMeta = Get-Content (Join-Path $BundleDir "assistant-bundle.json") -Raw | ConvertFrom-Json

Write-Host "Installing pi-assistant into: $InstallDir"
New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null

$Overrides = @{}
foreach ($prop in $BundleMeta.tarballs.PSObject.Properties) {
	$tarPath = (Join-Path $BundleDir $prop.Value) -replace '\\\\', '/'
	$Overrides[$prop.Name] = "file:$tarPath"
}

$AssistantTar = (Join-Path $BundleDir $BundleMeta.assistantTarball) -replace '\\\\', '/'
$ConsumerPkg = [ordered]@{
	name = "pi-assistant-local-install"
	private = $true
	dependencies = [ordered]@{
		"@earendil-works/pi-personal-assistant" = "file:$AssistantTar"
	}
	overrides = $Overrides
}

$PkgPath = Join-Path $InstallDir "package.json"
$ConsumerPkg | ConvertTo-Json -Depth 6 | Set-Content -Path $PkgPath -Encoding UTF8

# Ensure updated local .tgz tarballs with unchanged semver are always unpacked on reinstall.
Remove-Item -Force (Join-Path $InstallDir "package-lock.json") -ErrorAction SilentlyContinue
Remove-Item -Recurse -Force (Join-Path $InstallDir "node_modules\\@earendil-works") -ErrorAction SilentlyContinue

Push-Location $InstallDir
try {
	npm install --ignore-scripts --no-audit --no-fund --prefer-offline
	if ($LASTEXITCODE -ne 0) { throw "npm install failed with exit code $LASTEXITCODE" }
} finally {
	Pop-Location
}

$CmdShim = "@ECHO off\`r\`nnode \`"%~dp0node_modules\\@earendil-works\\pi-personal-assistant\\dist\\src\\cli.js\`" %*\`r\`n"
$Ps1Shim = '& node "$PSScriptRoot/node_modules/@earendil-works/pi-personal-assistant/dist/src/cli.js" @args'
Set-Content -Path (Join-Path $InstallDir "pi-assistant.cmd") -Value $CmdShim -Encoding ASCII
Set-Content -Path (Join-Path $InstallDir "pi-assistant.ps1") -Value $Ps1Shim -Encoding UTF8

if (-not (Test-Path (Join-Path $InstallDir "assistant.config.json"))) {
	Copy-Item (Join-Path $BundleDir "assistant.config.example.json") (Join-Path $InstallDir "assistant.config.json")
}

if ($AddToUserPath) {
	$CurrentPath = [Environment]::GetEnvironmentVariable("Path", "User")
	if ($CurrentPath -notlike "*$InstallDir*") {
		$NewPath = if ($CurrentPath) { "$CurrentPath;$InstallDir" } else { $InstallDir }
		[Environment]::SetEnvironmentVariable("Path", $NewPath, "User")
		Write-Host "Added $InstallDir to User PATH (restart terminal to take effect)."
	}
}

Write-Host ""
Write-Host "Installation complete!"
Write-Host "Run help:   \`"$InstallDir\\pi-assistant.cmd\`" --assistant-help"
Write-Host "Run doctor: \`"$InstallDir\\pi-assistant.cmd\`" doctor"
Write-Host "Run init:   \`"$InstallDir\\pi-assistant.cmd\`" --init --workspace C:\\path\\to\\my-workspace"
Write-Host "Launch TUI: \`"$InstallDir\\pi-assistant.cmd\`" --workspace C:\\path\\to\\my-workspace"
`;

const installCmd = `@ECHO off
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0install-local.ps1" %*
`;

writeFileSync(join(releaseDir, "install-local.ps1"), installPs1, "utf8");
writeFileSync(join(releaseDir, "install-local.cmd"), installCmd, "utf8");

console.log(`\nLocal release bundle ready at: ${releaseDir}`);
console.log(`Assistant tarball: ${join(releaseDir, assistantPacked.filename)}`);
console.log(`Installer script:  ${join(releaseDir, "install-local.ps1")}`);

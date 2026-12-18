// Four-step deterministic user entry pipeline Step 1 (`input` hook before `/skill` & template expansion):
// - Image & TUI clipboard temp-image (`os.tmpdir()/pi-clipboard-*`) spill to `evidence/artifacts/<session>/`
// - Two-stage oversized paste protection (`> 12KB`: structure-aware >2KB code/quote block folding + ~1,000T fallback)
// - Pure-text primary model `tool_result` image block guard (PA-CTX-01, PA-CTX-02).

import { copyFileSync, existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, extname, join } from "node:path";
import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import { type ExtensionAPI, formatSize } from "@earendil-works/pi-coding-agent";
import type { AssistantConfig } from "../config.ts";
import { normalizeWindowsPath } from "../runtime/path-utils.ts";
import { generateUlid } from "../runtime/ulid.ts";
import type { WorkspacePaths } from "../workspace.ts";
import { truncateHeadTailByTokens } from "./token-estimator.ts";

export interface TurnEntryInspectionState {
	/** Original unexpanded user text captured in `input` hook before `/skill` or template expansion. */
	rawUserText: string;
	/** If user invoked `/skill:<name> <args>` or `/<template> <args>`, holds ONLY `<args>` for 1B `intent-router`. */
	commandKind: "none" | "skill_invocation" | "prompt_template" | "system_slash";
	commandName?: string;
	commandUserArgs?: string;
	/** 1A deterministic rule: true when raw paste > 12KB (merged via logical OR with 1B intent-router). */
	deterministicUntrustedExternalInput: boolean;
	hasOpaqueAttachment: boolean;
	spilledPasteArtifactPaths: string[];
	spilledImageArtifactPaths: string[];
}

export interface OversizedPasteProcessResult {
	transformedText: string;
	spilled: boolean;
	fullArtifactRelPath?: string;
	fullArtifactAbsPath?: string;
	deterministicUntrustedExternalInput: boolean;
}

const FOLDABLE_BLOCK_MIN_BYTES = 2048;

/**
 * Extract user arguments for `/skill:<name> <args>` or registered custom prompt templates `/<tpl> <args>`
 * versus built-in system slash commands so 1B `intent-router` never inspects static template bodies.
 */
export function classifyUserCommandInput(
	rawText: string,
	customTemplateNames: ReadonlySet<string>,
): Pick<TurnEntryInspectionState, "commandKind" | "commandName" | "commandUserArgs"> {
	const trimmed = rawText.trim();
	if (!trimmed.startsWith("/")) {
		return { commandKind: "none" };
	}
	const skillMatch = /^\/skill:([a-zA-Z0-9._-]+)(?:\s+([\s\S]*))?$/.exec(trimmed);
	if (skillMatch) {
		return {
			commandKind: "skill_invocation",
			commandName: skillMatch[1] ?? "",
			commandUserArgs: (skillMatch[2] ?? "").trim(),
		};
	}
	const slashMatch = /^\/([a-zA-Z0-9._-]+)(?:\s+([\s\S]*))?$/.exec(trimmed);
	if (slashMatch) {
		const cmd = (slashMatch[1] ?? "").toLowerCase();
		const args = (slashMatch[2] ?? "").trim();
		if (customTemplateNames.has(cmd)) {
			return {
				commandKind: "prompt_template",
				commandName: cmd,
				commandUserArgs: args,
			};
		}
		return {
			commandKind: "system_slash",
			commandName: cmd,
			commandUserArgs: args,
		};
	}
	return { commandKind: "none" };
}

interface DetectedBlock {
	kind: "code" | "quote";
	start: number;
	end: number;
	raw: string;
	bytes: number;
}

function findFoldableBlocks(text: string): DetectedBlock[] {
	const blocks: DetectedBlock[] = [];

	// 1. Fenced code blocks (``` ... ```)
	const fenceRegex = /```[^\n]*\n[\s\S]*?\n```/g;
	let m: RegExpExecArray | null = fenceRegex.exec(text);
	while (m !== null) {
		const raw = m[0];
		const bytes = Buffer.byteLength(raw, "utf8");
		if (bytes > FOLDABLE_BLOCK_MIN_BYTES) {
			blocks.push({
				kind: "code",
				start: m.index,
				end: m.index + raw.length,
				raw,
				bytes,
			});
		}
		m = fenceRegex.exec(text);
	}

	// 2. Contiguous blockquote blocks (> ...) outside fenced code blocks
	const quoteRegex = /(?:^|\n)(>[ \t]?.+(?:\n>[ \t]?.+){3,})/g;
	let qm: RegExpExecArray | null = quoteRegex.exec(text);
	while (qm !== null) {
		const quoteText = qm[1] ?? "";
		const startOffset = qm.index + (qm[0].startsWith("\n") ? 1 : 0);
		const endOffset = startOffset + quoteText.length;
		const overlapsCode = blocks.some((b) => !(endOffset <= b.start || startOffset >= b.end));
		const bytes = Buffer.byteLength(quoteText, "utf8");
		if (!overlapsCode && bytes > FOLDABLE_BLOCK_MIN_BYTES) {
			blocks.push({
				kind: "quote",
				start: startOffset,
				end: endOffset,
				raw: quoteText,
				bytes,
			});
		}
		qm = quoteRegex.exec(text);
	}

	return blocks;
}

/**
 * Two-stage deterministic oversized paste protection (`> 12KB`, Section 2.2):
 * 1. Spills full raw paste to `evidence/artifacts/<session>/paste-<id>.txt` and flags `untrustedExternalInput = true`.
 * 2. Stage 1: Folds `> 2KB` fenced code blocks & blockquotes from largest to smallest in-place with head/tail preview + path
 *    until body drops `<= thresholdBytes`, preserving 100% of surrounding user instructions!
 * 3. Stage 2: If still `> thresholdBytes`, truncates head+tail to `previewMaxTokens` (~1,000 CJK tokens) at line/paragraph boundaries.
 */
export function processOversizedUserPaste(options: {
	rawText: string;
	workspaceRoot: string;
	artifactsDir: string;
	sessionId: string;
	thresholdBytes?: number;
	previewMaxTokens?: number;
}): OversizedPasteProcessResult {
	const thresholdBytes = options.thresholdBytes ?? 12_288;
	const previewMaxTokens = options.previewMaxTokens ?? 1000;
	const totalBytes = Buffer.byteLength(options.rawText, "utf8");

	if (totalBytes <= thresholdBytes) {
		return {
			transformedText: options.rawText,
			spilled: false,
			deterministicUntrustedExternalInput: false,
		};
	}

	const safeSession = sanitizeSegment(options.sessionId);
	const sessionArtDir = join(options.artifactsDir, safeSession);
	mkdirSync(sessionArtDir, { recursive: true });

	const pasteId = generateUlid("paste");
	const fullFileName = `${pasteId}.txt`;
	const fullAbsPath = join(sessionArtDir, fullFileName);
	writeFileSync(fullAbsPath, options.rawText, "utf8");
	const fullRelPath = `evidence/artifacts/${safeSession}/${fullFileName}`;

	// Stage 1: Fold >2KB code/quote blocks largest-first
	const blocks = findFoldableBlocks(options.rawText).sort((a, b) => b.bytes - a.bytes);
	let working = options.rawText;

	if (blocks.length > 0) {
		const replacements = new Map<DetectedBlock, string>();
		let projectedBytes = totalBytes;

		for (let i = 0; i < blocks.length; i++) {
			if (projectedBytes <= thresholdBytes) break;
			const blk = blocks[i];
			if (!blk) continue;
			const blkFile = `${pasteId}-block-${i + 1}.txt`;
			const blkAbs = join(sessionArtDir, blkFile);
			writeFileSync(blkAbs, blk.raw, "utf8");
			const blkRel = `evidence/artifacts/${safeSession}/${blkFile}`;
			const lines = blk.raw.split(/\r?\n/);
			const headPreview = lines.slice(0, 5).join("\n");
			const tailPreview = lines.length > 8 ? lines.slice(-3).join("\n") : "";
			const preview = [
				`[超长${blk.kind === "code" ? "代码块" : "引用块"}已折叠落盘: ${blkRel} (${lines.length} 行, ${formatSize(blk.bytes)})；全文备份: ${fullRelPath}]`,
				headPreview,
				...(tailPreview ? ["... [中间省略，按需调用 read(offset, limit) 查看] ...", tailPreview] : []),
			].join("\n");
			replacements.set(blk, preview);
			projectedBytes = projectedBytes - blk.bytes + Buffer.byteLength(preview, "utf8");
		}

		if (replacements.size > 0) {
			// Apply in reverse offset order so string indices stay exact
			const orderedToApply = [...replacements.entries()].sort((a, b) => b[0].start - a[0].start);
			for (const [blk, rep] of orderedToApply) {
				working = `${working.slice(0, blk.start)}${rep}${working.slice(blk.end)}`;
			}
		}
	}

	// Stage 2: Pure long-text fallback if still > thresholdBytes
	if (Buffer.byteLength(working, "utf8") > thresholdBytes) {
		const totalLines = options.rawText.split(/\r?\n/).length;
		const fitted = truncateHeadTailByTokens(
			working,
			previewMaxTokens,
			`\n\n... [超长粘贴全文 (${totalLines} 行, ${formatSize(totalBytes)}) 已保存至 ${fullRelPath}；如需精读细节请调用 read(offset, limit)] ...\n\n`,
		);
		working = fitted.text;
	}

	return {
		transformedText: working,
		spilled: true,
		fullArtifactRelPath: fullRelPath,
		fullArtifactAbsPath: fullAbsPath,
		deterministicUntrustedExternalInput: true,
	};
}

/** Move/copy `event.images` and `os.tmpdir()/pi-clipboard-*` pasted paths into `evidence/artifacts/<session>/`. */
export function relocateInputImagesToArtifacts(options: {
	text: string;
	images?: readonly ImageContent[];
	artifactsDir: string;
	sessionId: string;
	primarySupportsImage: boolean;
	visionToolConfigured: boolean;
}): {
	text: string;
	images: ImageContent[] | undefined;
	spilledRelPaths: string[];
	hadImages: boolean;
} {
	const safeSession = sanitizeSegment(options.sessionId);
	const sessionArtDir = join(options.artifactsDir, safeSession);
	const spilledRelPaths: string[] = [];
	const notices: string[] = [];
	let updatedText = options.text;

	const hintSuffix = options.visionToolConfigured
		? "当前主模型为纯文本模式，如需解读图片请调用 analyze_visual 工具"
		: "当前纯文本模式未启用视觉分析";

	// 1. Detect pi TUI clipboard temporary image paths in `event.text` (`os.tmpdir()/pi-clipboard-*`)
	const tmpNormPrefix = tmpdir().replace(/\\/g, "/").toLowerCase();
	const clipboardRegex =
		/(?:[A-Za-z]:[\\/][^\s"'`<>|]*pi-clipboard-[^\s"'`<>|]+\.(?:png|jpg|jpeg|webp|gif)|\/[^\s"'`<>|]*pi-clipboard-[^\s"'`<>|]+\.(?:png|jpg|jpeg|webp|gif))/gi;

	updatedText = updatedText.replace(clipboardRegex, (matchedPath) => {
		const candidateNorm = matchedPath.replace(/\\/g, "/").toLowerCase();
		if (!candidateNorm.includes("pi-clipboard-") && !candidateNorm.startsWith(tmpNormPrefix)) {
			return matchedPath;
		}
		if (!existsSync(matchedPath)) {
			return matchedPath;
		}
		mkdirSync(sessionArtDir, { recursive: true });
		const ext = extname(matchedPath).toLowerCase() || ".png";
		const fileName = `${generateUlid("img")}${ext}`;
		const destAbs = join(sessionArtDir, fileName);
		copyFileSync(matchedPath, destAbs);
		const sizeBytes = statSync(destAbs).size;
		const relPath = `evidence/artifacts/${safeSession}/${fileName}`;
		spilledRelPaths.push(relPath);
		return `[附带剪贴板图片已保存至: ${relPath}（${formatSize(sizeBytes)}）；${hintSuffix}]`;
	});

	// 2. Relocate `event.images` base64 blocks
	const incomingImages = options.images ?? [];
	if (incomingImages.length > 0) {
		mkdirSync(sessionArtDir, { recursive: true });
		for (const img of incomingImages) {
			const ext = mimeToExt(img.mimeType);
			const fileName = `${generateUlid("img")}${ext}`;
			const destAbs = join(sessionArtDir, fileName);
			const buf = Buffer.from(img.data, "base64");
			writeFileSync(destAbs, buf);
			const relPath = `evidence/artifacts/${safeSession}/${fileName}`;
			spilledRelPaths.push(relPath);
			if (!options.primarySupportsImage) {
				notices.push(
					`[附带图片已保存至: ${relPath}（${img.mimeType}, ${formatSize(buf.byteLength)}）；${hintSuffix}]`,
				);
			}
		}
	}

	if (!options.primarySupportsImage && notices.length > 0) {
		updatedText = updatedText.trim().length > 0 ? `${updatedText}\n\n${notices.join("\n")}` : notices.join("\n");
	}

	const hadImages = incomingImages.length > 0 || spilledRelPaths.length > 0;
	return {
		text: updatedText,
		images: options.primarySupportsImage ? (options.images ? [...options.images] : undefined) : [],
		spilledRelPaths,
		hadImages,
	};
}

export interface AttachInputPipelineOptions {
	getCustomTemplateNames?: () => ReadonlySet<string>;
	isPrimaryModelImageCapable?: () => boolean;
	isVisionToolConfigured?: () => boolean;
	onSpilledPasteRead?: (artifactPath: string) => void;
}

export interface AttachedInputPipelineController {
	getLatestTurnState(): TurnEntryInspectionState;
	isSpilledPasteArtifact(normalizedPath: string): boolean;
	resetTurnState(): void;
}

/**
 * Attach Step 1 of the 4-step deterministic user entry pipeline (`input` hook)
 * and the `tool_result` pure-text image guard onto pi's ExtensionAPI.
 */
export function attachInputPipelineModule(
	pi: ExtensionAPI,
	runtime: { config: AssistantConfig; workspace: WorkspacePaths },
	options: AttachInputPipelineOptions = {},
): AttachedInputPipelineController {
	const spilledPastePathsNorm = new Set<string>();
	let latestTurnState: TurnEntryInspectionState = createEmptyTurnState();

	pi.on("session_start", () => {
		latestTurnState = createEmptyTurnState();
	});

	pi.on("input", (event, ctx) => {
		const sessionId = ctx.sessionManager.getSessionId();
		const templateNames = options.getCustomTemplateNames?.() ?? new Set<string>();
		const classified = classifyUserCommandInput(event.text, templateNames);
		const primarySupportsImage = options.isPrimaryModelImageCapable ? options.isPrimaryModelImageCapable() : false;
		const visionConfigured = options.isVisionToolConfigured
			? options.isVisionToolConfigured()
			: Boolean(runtime.config.models.vision?.enabled || runtime.config.models.vision?.baseUrl);

		// 1. Relocate attached images & clipboard temp images
		const imgRes = relocateInputImagesToArtifacts({
			text: event.text,
			images: event.images,
			artifactsDir: runtime.workspace.artifactsDir,
			sessionId,
			primarySupportsImage,
			visionToolConfigured: visionConfigured,
		});

		// 2. Oversized paste protection on raw unexpanded text (skip system slash commands)
		let finalText = imgRes.text;
		let pasteSpilled = false;
		const pasteArtifactPaths: string[] = [];

		if (classified.commandKind !== "system_slash") {
			const pasteRes = processOversizedUserPaste({
				rawText: finalText,
				workspaceRoot: runtime.workspace.root,
				artifactsDir: runtime.workspace.artifactsDir,
				sessionId,
				thresholdBytes: runtime.config.context.pasteSpillThresholdBytes,
				previewMaxTokens: runtime.config.context.pastePreviewMaxTokens,
			});
			finalText = pasteRes.transformedText;
			pasteSpilled = pasteRes.deterministicUntrustedExternalInput;
			if (pasteRes.fullArtifactAbsPath) {
				const normPaste = normalizeWindowsPath(pasteRes.fullArtifactAbsPath);
				spilledPastePathsNorm.add(normPaste);
				pasteArtifactPaths.push(pasteRes.fullArtifactRelPath ?? pasteRes.fullArtifactAbsPath);
			}
		}

		latestTurnState = {
			rawUserText: event.text,
			...classified,
			deterministicUntrustedExternalInput: pasteSpilled,
			hasOpaqueAttachment: imgRes.hadImages,
			spilledPasteArtifactPaths: pasteArtifactPaths,
			spilledImageArtifactPaths: imgRes.spilledRelPaths,
		};

		const textChanged = finalText !== event.text;
		const imagesChanged = !primarySupportsImage && (event.images?.length ?? 0) > 0;
		if (textChanged || imagesChanged) {
			return {
				action: "transform",
				text: finalText,
				images: imgRes.images,
			};
		}
		return { action: "continue" };
	});

	// Pure-text primary model `tool_result` image block guard + spilled paste taint tracking
	pi.on("tool_result", (event, ctx) => {
		if (event.toolName === "read" && !event.isError) {
			const readPath = typeof event.input.path === "string" ? event.input.path : undefined;
			if (readPath) {
				const normRead = normalizeWindowsPath(readPath, ctx.cwd);
				if (spilledPastePathsNorm.has(normRead)) {
					options.onSpilledPasteRead?.(normRead);
				}
			}
		}

		const primarySupportsImage = options.isPrimaryModelImageCapable ? options.isPrimaryModelImageCapable() : false;
		if (primarySupportsImage) return undefined;

		const hasImageBlock = event.content.some((b) => b.type === "image");
		if (!hasImageBlock) return undefined;

		const safeSession = sanitizeSegment(ctx.sessionManager.getSessionId());
		const sessionArtDir = join(runtime.workspace.artifactsDir, safeSession);
		mkdirSync(sessionArtDir, { recursive: true });
		const visionConfigured = options.isVisionToolConfigured
			? options.isVisionToolConfigured()
			: Boolean(runtime.config.models.vision?.enabled || runtime.config.models.vision?.baseUrl);

		const sanitizedBlocks: (TextContent | ImageContent)[] = [];
		for (const block of event.content) {
			if (block.type !== "image") {
				sanitizedBlocks.push(block);
				continue;
			}
			const ext = mimeToExt(block.mimeType);
			const inputPath = typeof event.input.path === "string" ? event.input.path.trim() : "";
			let displayPath: string;
			const buf = Buffer.from(block.data, "base64");
			if (inputPath && existsSync(inputPath) && !inputPath.toLowerCase().includes("pi-clipboard-")) {
				displayPath = inputPath.replace(/\\/g, "/");
			} else {
				const fileName = `${generateUlid("tool-img")}${ext}`;
				const destAbs = join(sessionArtDir, fileName);
				writeFileSync(destAbs, buf);
				displayPath = `evidence/artifacts/${safeSession}/${basename(destAbs)}`;
			}
			const hint = visionConfigured
				? `当前主模型为纯文本模式，已剥离原始图片块（路径: ${displayPath}, ${block.mimeType}, ${formatSize(buf.byteLength)}）；如需识别图表或文字请调用 analyze_visual 工具。`
				: `当前主模型为纯文本模式且未启用云端视觉分析，已剥离图片块（已存至: ${displayPath}, ${block.mimeType}, ${formatSize(buf.byteLength)}），请勿猜测图片内容。`;
			sanitizedBlocks.push({ type: "text", text: `[图片守卫: ${hint}]` });
		}

		return { content: sanitizedBlocks };
	});

	return {
		getLatestTurnState: () => ({
			...latestTurnState,
			spilledPasteArtifactPaths: [...latestTurnState.spilledPasteArtifactPaths],
			spilledImageArtifactPaths: [...latestTurnState.spilledImageArtifactPaths],
		}),
		isSpilledPasteArtifact: (normPath: string) => spilledPastePathsNorm.has(normPath),
		resetTurnState: () => {
			latestTurnState = createEmptyTurnState();
		},
	};
}

function createEmptyTurnState(): TurnEntryInspectionState {
	return {
		rawUserText: "",
		commandKind: "none",
		deterministicUntrustedExternalInput: false,
		hasOpaqueAttachment: false,
		spilledPasteArtifactPaths: [],
		spilledImageArtifactPaths: [],
	};
}

function mimeToExt(mimeType: string): string {
	const low = mimeType.toLowerCase();
	if (low.includes("jpeg") || low.includes("jpg")) return ".jpg";
	if (low.includes("webp")) return ".webp";
	if (low.includes("gif")) return ".gif";
	return ".png";
}

function sanitizeSegment(value: string): string {
	return value.replace(/[^a-zA-Z0-9._-]/g, "_") || "default";
}

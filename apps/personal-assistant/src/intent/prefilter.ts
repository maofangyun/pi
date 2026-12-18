// Narrow fast_path prefilter, template/Skill user-<args>-only extraction, code-block stripping + 500-char head/tail slice,
// and <= 1,750 Token client budget enforcement for [1B] intent-router (PA-RUN-07).

import type { TurnEntryInspectionState } from "../context/input-pipeline.ts";
import { estimateTextTokens, truncateHeadTailByTokens } from "../context/token-estimator.ts";
import { assertFixedIntentTemplateWithinBudget } from "./prompt.ts";

export const INTENT_TOTAL_CLIENT_MAX_TOKENS = 1750;
export const INTENT_SNAPSHOT_MAX_TOKENS = 150;
export const INTENT_USER_INPUT_MAX_TOKENS = 550;
export const INTENT_OUTPUT_RESERVE_TOKENS = 250;
export const INTENT_HEAD_TAIL_CHAR_CAP = 500;

export type PrefilterDecision =
	| {
			kind: "fast_path";
			reason:
				| "system_slash_command"
				| "empty_template_or_skill_args"
				| "pure_attachment_no_text"
				| "non_human_source";
	  }
	| {
			kind: "evaluate_llm";
			preparedPrompt: string;
			estimatedTotalInputTokens: number;
	  };

export interface PrefilterInput {
	turnState: TurnEntryInspectionState;
	fallbackPromptText: string;
	isNonHumanSource?: boolean;
	runtimeSnapshotText?: string;
	fixedTemplateTokens?: number;
}

/**
 * Strip fenced code blocks from raw user text and take at most head 500 chars + tail 500 chars
 * so oversized pastes cannot smuggle mid-body prompt injections into `qwen3-4b`.
 */
export function sanitizeAndSliceIntentUserText(rawText: string, headTailChars = INTENT_HEAD_TAIL_CHAR_CAP): string {
	const withoutFences = rawText.replace(/```[\s\S]*?```/g, "[代码块已剥离]").trim();
	const chars = Array.from(withoutFences);
	if (chars.length <= headTailChars * 2) {
		return withoutFences;
	}
	const head = chars.slice(0, headTailChars).join("");
	const tail = chars.slice(chars.length - headTailChars).join("");
	return `${head}\n...[中间 ${chars.length - headTailChars * 2} 字已截断]...\n${tail}`;
}

/**
 * Execute narrow `fast_path` gating and build budget-clamped (`<= 1,750 Tokens`) prompt for `qwen3-4b`:
 * - `fast_path` ONLY passes: extension/system slash commands, `/skill:<name>` or `/<template>` with NO user `<args>`,
 *   pure attachment inputs with zero natural-language text, and non-human sources!
 * - For `/skill:<name> <args>` and custom template commands `/<tpl> <args>`, inspects ONLY `<args>`!
 */
export function prefilterAndPrepareIntentInput(input: PrefilterInput): PrefilterDecision {
	if (input.isNonHumanSource) {
		return { kind: "fast_path", reason: "non_human_source" };
	}

	const st = input.turnState;
	if (st.commandKind === "system_slash") {
		return { kind: "fast_path", reason: "system_slash_command" };
	}

	let candidateText: string;
	if (st.commandKind === "skill_invocation" || st.commandKind === "prompt_template") {
		const userArgs = (st.commandUserArgs ?? "").trim();
		if (userArgs.length === 0) {
			return { kind: "fast_path", reason: "empty_template_or_skill_args" };
		}
		candidateText = userArgs;
	} else {
		candidateText = (st.rawUserText || input.fallbackPromptText).trim();
	}

	// Remove pure `[附带图片已保存至: ...]` placeholders when checking if there is any natural language text
	const strippedImagePlaceholders = candidateText.replace(/\[附带(?:剪贴板)?图片已保存至:[^\]]*\]/g, "").trim();
	if (strippedImagePlaceholders.length === 0) {
		return { kind: "fast_path", reason: "pure_attachment_no_text" };
	}

	const fixedTokens = input.fixedTemplateTokens ?? assertFixedIntentTemplateWithinBudget();

	// 1. Clamp runtime snapshot to <= 150 Tokens
	const rawSnap = [
		input.runtimeSnapshotText?.trim() ?? "",
		`hasOpaqueAttachment=${st.hasOpaqueAttachment}`,
		`deterministicPasteSpill=${st.deterministicUntrustedExternalInput}`,
	]
		.filter(Boolean)
		.join(" | ");
	const fittedSnap = truncateHeadTailByTokens(rawSnap, INTENT_SNAPSHOT_MAX_TOKENS);

	// 2. Strip code blocks, apply 500+500 char cap, then enforce <= 550 Token user budget
	//    AND total client budget `fixed + snap + user + 250 <= 1,750`!
	const slicedChars = sanitizeAndSliceIntentUserText(strippedImagePlaceholders, INTENT_HEAD_TAIL_CHAR_CAP);
	const remainingForUser = Math.min(
		INTENT_USER_INPUT_MAX_TOKENS,
		Math.max(
			40,
			INTENT_TOTAL_CLIENT_MAX_TOKENS - INTENT_OUTPUT_RESERVE_TOKENS - fixedTokens - fittedSnap.finalTokens,
		),
	);
	const fittedUser = truncateHeadTailByTokens(slicedChars, remainingForUser);

	const preparedPrompt = `<snapshot>${fittedSnap.text}</snapshot>\n<user_input>\n${fittedUser.text}\n</user_input>`;
	const totalInputTokens = fixedTokens + estimateTextTokens(preparedPrompt);

	return {
		kind: "evaluate_llm",
		preparedPrompt,
		estimatedTotalInputTokens: totalInputTokens,
	};
}

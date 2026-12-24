// Schema version registry, validation, and index_meta compatibility checks (PA-NFR-03).

import { AssistantError } from "../errors.ts";

export type SchemaEntityKind =
	| "config"
	| "profile"
	| "suppressed"
	| "profile_archive"
	| "events"
	| "checkpoint"
	| "approval"
	| "trace"
	| "index_meta"
	| "parsed_cache"
	| "index_manifest"
	| "cost_ledger"
	| "tool_idempotency_ledger"
	| "mcp_snapshot";

export const CURRENT_SCHEMA_VERSIONS: Readonly<Record<SchemaEntityKind, number>> = {
	config: 1,
	profile: 1,
	suppressed: 1,
	profile_archive: 1,
	events: 1,
	checkpoint: 1,
	approval: 1,
	trace: 1,
	index_meta: 1,
	parsed_cache: 1,
	index_manifest: 2,
	cost_ledger: 1,
	tool_idempotency_ledger: 1,
	mcp_snapshot: 1,
};

export interface IndexEmbeddingSignature {
	schemaVersion?: number;
	embedModel: string;
	embeddingDim?: number;
	rerankModel?: string;
	tokenizerVersion: string;
	chunkParamsVersion: string;
}

export const CURRENT_TOKENIZER_VERSION = "intl-zh-cn-word-v1";
export const CURRENT_CHUNK_PARAMS_VERSION = "struct-350-600-800-1200-15pct-v2";
export const DEFAULT_EMBEDDING_DIM = 1024;

export type SchemaCheckResult =
	| { kind: "current"; status: "current"; version: number }
	| {
			kind: "needs_migration";
			status: "needs_migration";
			foundVersion: number;
			expectedVersion: number;
			message: string;
	  };

export class SchemaVersionError extends AssistantError {
	readonly entity: SchemaEntityKind;
	readonly foundVersion: number;
	readonly expectedVersion: number;
	readonly reasonKind: "outdated" | "unsupported_future";

	constructor(
		entity: SchemaEntityKind,
		foundVersion: number,
		expectedVersion: number,
		reasonKind: "outdated" | "unsupported_future",
		message: string,
	) {
		super("SCHEMA_VERSION_MISMATCH", message, {
			details: { entity, foundVersion, expectedVersion, reasonKind },
		});
		this.name = "SchemaVersionError";
		this.entity = entity;
		this.foundVersion = foundVersion;
		this.expectedVersion = expectedVersion;
		this.reasonKind = reasonKind;
	}
}

/** Validate a persisted record's schema_version against the current runtime schema version. */
export function checkSchemaVersion(
	entity: SchemaEntityKind,
	foundVersion: number | undefined,
	options: { rejectOutdated?: boolean } = {},
): SchemaCheckResult {
	const expected = CURRENT_SCHEMA_VERSIONS[entity];
	const actual = typeof foundVersion === "number" && Number.isInteger(foundVersion) ? foundVersion : expected;

	if (actual === expected) {
		return { kind: "current", status: "current", version: actual };
	}

	if (actual > expected) {
		throw new SchemaVersionError(
			entity,
			actual,
			expected,
			"unsupported_future",
			`数据格式版本冲突（PA-NFR-03）：${entity} 的 schema_version=${actual} 高于当前程序支持的最高版本 ${expected}，已拒绝写入以防数据损坏，请先升级 pi-assistant。`,
		);
	}

	const message = `检测到旧版数据格式（${entity} schema_version=${actual} < ${expected}），请运行 /migrate 执行带备份的升级迁移。`;
	if (options.rejectOutdated) {
		throw new SchemaVersionError(entity, actual, expected, "outdated", message);
	}
	return {
		kind: "needs_migration",
		status: "needs_migration",
		foundVersion: actual,
		expectedVersion: expected,
		message,
	};
}

/** Check whether stored index_meta signature matches current embedding/dimension/tokenizer/chunking settings. */
export function checkIndexSignatureCompatibility(
	stored: Partial<IndexEmbeddingSignature> | undefined,
	current: IndexEmbeddingSignature,
): { compatible: true } | { compatible: false; changedFields: string[]; reason: string } {
	if (!stored) {
		return {
			compatible: false,
			changedFields: ["signature_missing"],
			reason: "index_meta 缺少嵌入模型与切分参数版本签名，索引已标记失效，请运行 /reindex 重建。",
		};
	}

	const changedFields: string[] = [];
	const expectedVer = current.schemaVersion ?? CURRENT_SCHEMA_VERSIONS.index_meta;
	if (stored.schemaVersion !== undefined && stored.schemaVersion !== expectedVer) {
		changedFields.push(`schema_version (${stored.schemaVersion} -> ${expectedVer})`);
	}
	if (stored.embedModel !== current.embedModel) {
		changedFields.push(`embedding_model (${stored.embedModel ?? "none"} -> ${current.embedModel})`);
	}
	if (
		current.embeddingDim !== undefined &&
		stored.embeddingDim !== undefined &&
		stored.embeddingDim !== current.embeddingDim
	) {
		changedFields.push(`embedding_dim (${stored.embeddingDim} -> ${current.embeddingDim})`);
	}
	if (
		current.rerankModel !== undefined &&
		stored.rerankModel !== undefined &&
		stored.rerankModel !== current.rerankModel
	) {
		changedFields.push(`rerank_model (${stored.rerankModel} -> ${current.rerankModel})`);
	}
	if (stored.tokenizerVersion !== current.tokenizerVersion) {
		changedFields.push(`tokenizer (${stored.tokenizerVersion ?? "none"} -> ${current.tokenizerVersion})`);
	}
	if (stored.chunkParamsVersion !== current.chunkParamsVersion) {
		changedFields.push(`chunk_params (${stored.chunkParamsVersion ?? "none"} -> ${current.chunkParamsVersion})`);
	}

	if (changedFields.length === 0) {
		return { compatible: true };
	}

	return {
		compatible: false,
		changedFields,
		reason: `索引元信息参数已变更（${changedFields.join(", ")}），严禁混用新旧向量，请运行 /reindex 重建索引。`,
	};
}

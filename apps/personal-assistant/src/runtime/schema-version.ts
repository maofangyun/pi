// Schema version registry, validation, and embedding/chunking signature checks (PA-NFR-03).

export type SchemaEntityKind =
	| "profile"
	| "events"
	| "checkpoint"
	| "approval"
	| "trace"
	| "index_manifest"
	| "cost_ledger";

export const CURRENT_SCHEMA_VERSIONS: Readonly<Record<SchemaEntityKind, number>> = {
	profile: 2,
	events: 2,
	checkpoint: 2,
	approval: 2,
	trace: 2,
	index_manifest: 2,
	cost_ledger: 1,
};

export interface IndexEmbeddingSignature {
	embedModel: string;
	rerankModel: string;
	tokenizerVersion: string;
	chunkParamsVersion: string;
}

export const CURRENT_TOKENIZER_VERSION = "intl-zh-cn-bigram-v1";
export const CURRENT_CHUNK_PARAMS_VERSION = "recursive-500-800-1200-15pct-v1";

export type SchemaCheckResult =
	| { status: "current"; version: number }
	| { status: "needs_migration"; foundVersion: number; expectedVersion: number; message: string };

export class SchemaVersionError extends Error {
	readonly entity: SchemaEntityKind;
	readonly foundVersion: number;
	readonly expectedVersion: number;
	readonly kind: "outdated" | "unsupported_future";

	constructor(
		entity: SchemaEntityKind,
		foundVersion: number,
		expectedVersion: number,
		kind: "outdated" | "unsupported_future",
		message: string,
	) {
		super(message);
		this.name = "SchemaVersionError";
		this.entity = entity;
		this.foundVersion = foundVersion;
		this.expectedVersion = expectedVersion;
		this.kind = kind;
	}
}

/** Validate a persisted record's schema_version against the current runtime schema version. */
export function checkSchemaVersion(
	entity: SchemaEntityKind,
	foundVersion: number | undefined,
	options: { rejectOutdated?: boolean } = {},
): SchemaCheckResult {
	const expected = CURRENT_SCHEMA_VERSIONS[entity];
	const actual = typeof foundVersion === "number" && Number.isInteger(foundVersion) ? foundVersion : 1;

	if (actual === expected) {
		return { status: "current", version: actual };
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
		status: "needs_migration",
		foundVersion: actual,
		expectedVersion: expected,
		message,
	};
}

/** Check whether stored vector index signature matches current embedding/reranker/tokenizer/chunking settings. */
export function checkIndexSignatureCompatibility(
	stored: Partial<IndexEmbeddingSignature> | undefined,
	current: IndexEmbeddingSignature,
): { compatible: true } | { compatible: false; changedFields: string[]; reason: string } {
	if (!stored) {
		return {
			compatible: false,
			changedFields: ["signature_missing"],
			reason:
				"旧版 manifest.json 缺少嵌入模型与切分参数版本签名，向量索引已标记失效，请运行 /reindex --full 全量重建。",
		};
	}

	const changedFields: string[] = [];
	if (stored.embedModel !== current.embedModel) {
		changedFields.push(`embedModel (${stored.embedModel ?? "none"} -> ${current.embedModel})`);
	}
	if (stored.rerankModel !== current.rerankModel) {
		changedFields.push(`rerankModel (${stored.rerankModel ?? "none"} -> ${current.rerankModel})`);
	}
	if (stored.tokenizerVersion !== current.tokenizerVersion) {
		changedFields.push(`tokenizerVersion (${stored.tokenizerVersion ?? "none"} -> ${current.tokenizerVersion})`);
	}
	if (stored.chunkParamsVersion !== current.chunkParamsVersion) {
		changedFields.push(
			`chunkParamsVersion (${stored.chunkParamsVersion ?? "none"} -> ${current.chunkParamsVersion})`,
		);
	}

	if (changedFields.length === 0) {
		return { compatible: true };
	}

	return {
		compatible: false,
		changedFields,
		reason: `索引参数版本已变更（${changedFields.join(", ")}），禁止混用新旧向量，请运行 /reindex --full 全量重建向量索引。`,
	};
}

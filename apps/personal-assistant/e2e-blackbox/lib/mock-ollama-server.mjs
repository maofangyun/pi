// Local loopback Ollama mock server supporting `/api/tags`, `/api/ps`, `/api/embed`, `/api/chat`, and `/api/generate`.
// Produces deterministic token-hash embeddings so real `sqlite-vec` similarity queries return meaningful rankings.

import { createHash } from "node:crypto";
import { createServer } from "node:http";

const EMBED_DIM = 1024;

function deterministicEmbed(text) {
	const vec = new Float32Array(EMBED_DIM);
	const raw = String(text ?? "").toLowerCase();
	const tokens = raw.match(/[\u4e00-\u9fff]+|[a-z0-9_]+/g) ?? [raw];
	for (const tok of tokens) {
		const units = /[\u4e00-\u9fff]/.test(tok) && tok.length > 2 ? [...tok].map((_, i) => tok.slice(i, i + 2)) : [tok];
		for (const u of units) {
			if (!u) continue;
			const digest = createHash("sha256").update(u).digest();
			const idx1 = digest.readUInt16BE(0) % EMBED_DIM;
			const idx2 = digest.readUInt16BE(2) % EMBED_DIM;
			const sign1 = (digest[4] & 1) === 0 ? 1 : -1;
			const sign2 = (digest[5] & 1) === 0 ? 1 : -1;
			vec[idx1] += sign1 * 1.0;
			vec[idx2] += sign2 * 0.5;
		}
	}
	let normSq = 0;
	for (let i = 0; i < EMBED_DIM; i++) normSq += vec[i] * vec[i];
	const norm = Math.sqrt(normSq) || 1;
	const out = new Array(EMBED_DIM);
	for (let i = 0; i < EMBED_DIM; i++) out[i] = Number((vec[i] / norm).toFixed(6));
	return out;
}

/**
 * Start a controllable local Ollama HTTP stub on `127.0.0.1:0`.
 */
export async function startMockOllamaServer() {
	const requests = [];
	const state = {
		online: true,
		delayMs: 0,
		chatFailStatus: 0,
		embedFailStatus: 0,
		sidecarDecision: { decision: "confirm", risk: "high", reason: "mock-ollama-requires-confirm" },
		intentResult: {
			intent: "general",
			confidence: 0.9,
			hasProfileWriteSignal: false,
			untrustedExternalInput: false,
			needsKnowledgeSearch: false,
			needsMemorySearch: false,
			riskLevel: "low",
			reason: "mock-default",
		},
	};

	const server = createServer(async (req, res) => {
		const url = req.url ?? "/";
		const chunks = [];
		for await (const chunk of req) chunks.push(chunk);
		const rawBody = Buffer.concat(chunks).toString("utf8");
		let body = null;
		if (rawBody) {
			try {
				body = JSON.parse(rawBody);
			} catch {
				body = { raw: rawBody };
			}
		}

		requests.push({
			method: req.method,
			url,
			body,
			timestamp: Date.now(),
		});

		if (!state.online) {
			req.socket.destroy();
			return;
		}

		if (state.delayMs > 0 && (url === "/api/chat" || url === "/api/generate")) {
			await new Promise((r) => setTimeout(r, state.delayMs));
		}

		if (req.method === "GET" && url === "/api/tags") {
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(
				JSON.stringify({
					models: [{ name: "qwen3-4b:latest" }, { name: "bge-m3:latest" }],
				}),
			);
			return;
		}

		if (req.method === "GET" && url === "/api/ps") {
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(
				JSON.stringify({
					models: [{ name: "qwen3-4b:latest" }, { name: "bge-m3:latest" }],
				}),
			);
			return;
		}

		if (req.method === "POST" && url === "/api/embed") {
			if (state.embedFailStatus > 0) {
				res.writeHead(state.embedFailStatus, { "Content-Type": "application/json" });
				res.end(JSON.stringify({ error: "mock embed failure" }));
				return;
			}
			const inputs = Array.isArray(body?.input) ? body.input : body?.input ? [body.input] : [];
			const embeddings = inputs.map((text) => deterministicEmbed(text));
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(JSON.stringify({ model: body?.model ?? "bge-m3", embeddings }));
			return;
		}

		if (req.method === "POST" && (url === "/api/chat" || url === "/api/generate")) {
			if (state.chatFailStatus > 0) {
				res.writeHead(state.chatFailStatus, { "Content-Type": "application/json" });
				res.end(JSON.stringify({ error: "mock chat failure" }));
				return;
			}

			// Handle explicit VRAM unload (`keep_alive: 0`)
			if (body?.keep_alive === 0) {
				res.writeHead(200, { "Content-Type": "application/json" });
				res.end(JSON.stringify({ done: true, response: "" }));
				return;
			}

			const sysText = Array.isArray(body?.messages)
				? body.messages.map((m) => String(m.content ?? "")).join("\n")
				: String(body?.prompt ?? "");
			const isSidecar =
				sysText.includes("target_scope") || sysText.includes("安全") || sysText.includes("decision");
			const isIntent = sysText.includes("hasProfileWriteSignal") || sysText.includes("untrustedExternalInput");
			const payloadObj = isIntent ? state.intentResult : isSidecar ? state.sidecarDecision : { ok: true };
			const content = JSON.stringify(payloadObj);

			res.writeHead(200, { "Content-Type": "application/json" });
			if (url === "/api/chat") {
				res.end(
					JSON.stringify({
						model: body?.model ?? "qwen3-4b",
						message: { role: "assistant", content },
						done: true,
					}),
				);
			} else {
				res.end(
					JSON.stringify({
						model: body?.model ?? "qwen3-4b",
						response: content,
						done: true,
					}),
				);
			}
			return;
		}

		res.writeHead(404, { "Content-Type": "application/json" });
		res.end(JSON.stringify({ error: `Unhandled ollama route: ${req.method} ${url}` }));
	});

	await new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => resolve());
	});

	const addr = server.address();
	const baseUrl = `http://127.0.0.1:${addr.port}`;

	return {
		baseUrl,
		port: addr.port,
		requests,
		state,
		setOnline(online) {
			state.online = online;
		},
		setDelayMs(ms) {
			state.delayMs = ms;
		},
		setSidecarDecision(decision) {
			state.sidecarDecision = decision;
		},
		clearRequests() {
			requests.length = 0;
		},
		async close() {
			await new Promise((resolve) => server.close(() => resolve()));
		},
	};
}

// Local loopback OpenAI Chat Completions SSE mock server for black-box E2E tests.
// Records every real HTTP request payload emitted by the installed `pi-assistant` binary.

import { createServer } from "node:http";

function extractSystemPrompt(messages) {
	if (!Array.isArray(messages)) return "";
	return messages
		.filter((m) => m && (m.role === "system" || m.role === "developer"))
		.map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)))
		.join("\n");
}

function writeSseChunk(res, obj) {
	res.write(`data: ${JSON.stringify(obj)}\n\n`);
}

function buildUsage(promptTokens = 120, completionTokens = 24, cachedTokens = 0) {
	return {
		prompt_tokens: promptTokens,
		completion_tokens: completionTokens,
		total_tokens: promptTokens + completionTokens,
		prompt_tokens_details: { cached_tokens: cachedTokens },
	};
}

/**
 * Start a controllable OpenAI-compatible SSE server bound to `127.0.0.1:0`.
 */
export async function startMockLlmServer() {
	const requests = [];
	const asyncRequests = [];
	const queue = [];
	let dynamicHandler = null;
	let asyncCloudHandler = null;
	let reqCounter = 0;

	const server = createServer(async (req, res) => {
		const url = req.url ?? "/";
		if (req.method === "GET" && url === "/health") {
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(JSON.stringify({ ok: true }));
			return;
		}
		if (req.method !== "POST" || !url.endsWith("/chat/completions")) {
			res.writeHead(404, { "Content-Type": "application/json" });
			res.end(JSON.stringify({ error: { message: `Unhandled route: ${req.method} ${url}` } }));
			return;
		}

		const chunks = [];
		for await (const chunk of req) chunks.push(chunk);
		const rawBody = Buffer.concat(chunks).toString("utf8");
		let body = {};
		try {
			body = JSON.parse(rawBody);
		} catch {
			res.writeHead(400, { "Content-Type": "application/json" });
			res.end(JSON.stringify({ error: { message: "Invalid JSON body" } }));
			return;
		}

		const isAsyncCloud = body.stream === false && body.model === "deepseek-chat";
		const record = {
			index: reqCounter,
			url,
			headers: { ...req.headers },
			body,
			model: body.model,
			messages: body.messages ?? [],
			tools: body.tools ?? [],
			systemPrompt: extractSystemPrompt(body.messages),
			timestamp: Date.now(),
		};

		let step;
		if (isAsyncCloud) {
			asyncRequests.push(record);
			if (asyncCloudHandler) {
				step = await asyncCloudHandler(record);
			}
			if (!step) {
				const sys = record.systemPrompt;
				const defaultJson = sys.includes("M1 核心用户画像") ? { signals: [] } : { op: "NOOP" };
				step = { kind: "text", text: JSON.stringify(defaultJson) };
			}
		} else {
			requests.push(record);
			step = queue.shift();
			if (!step && dynamicHandler) {
				step = await dynamicHandler(record);
			}
			if (!step) {
				step = {
					kind: "text",
					text: `[mock-llm #${reqCounter}] ok`,
				};
			}
		}

		if (step.delayMs) {
			await new Promise((r) => setTimeout(r, step.delayMs));
		}

		if (step.kind === "error") {
			res.writeHead(step.status ?? 500, { "Content-Type": "application/json" });
			res.end(JSON.stringify(step.body ?? { error: { message: step.message ?? "Mock LLM error" } }));
			return;
		}

		const id = `chatcmpl-e2e-${reqCounter}`;
		const created = Math.floor(Date.now() / 1000);
		const model = body.model ?? "deepseek-v4-pro";
		const usage = buildUsage(step.promptTokens ?? 120, step.completionTokens ?? 24, step.cachedTokens ?? 0);
		const isStream = body.stream !== false;

		if (!isStream) {
			const message = {
				role: "assistant",
				content: step.text ?? "",
				...(step.reasoning ? { reasoning_content: step.reasoning } : {}),
				...(step.kind === "tool_calls"
					? {
							tool_calls: step.calls.map((c, idx) => ({
								id: c.id ?? `call_e2e_${reqCounter}_${idx + 1}`,
								type: "function",
								function: {
									name: c.name,
									arguments: typeof c.arguments === "string" ? c.arguments : JSON.stringify(c.arguments ?? {}),
								},
							})),
						}
					: {}),
			};
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(
				JSON.stringify({
					id,
					object: "chat.completion",
					created,
					model,
					choices: [
						{
							index: 0,
							message,
							finish_reason: step.kind === "tool_calls" ? "tool_calls" : "stop",
						},
					],
					usage,
				}),
			);
			return;
		}

		res.writeHead(200, {
			"Content-Type": "text/event-stream; charset=utf-8",
			"Cache-Control": "no-cache",
			Connection: "keep-alive",
		});

		writeSseChunk(res, {
			id,
			object: "chat.completion.chunk",
			created,
			model,
			choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }],
		});

		if (step.reasoning) {
			writeSseChunk(res, {
				id,
				object: "chat.completion.chunk",
				created,
				model,
				choices: [{ index: 0, delta: { reasoning_content: step.reasoning }, finish_reason: null }],
			});
		}

		if (step.text) {
			writeSseChunk(res, {
				id,
				object: "chat.completion.chunk",
				created,
				model,
				choices: [{ index: 0, delta: { content: step.text }, finish_reason: null }],
			});
		}

		if (step.kind === "tool_calls") {
			step.calls.forEach((c, idx) => {
				const callId = c.id ?? `call_e2e_${reqCounter}_${idx + 1}`;
				const argsStr = typeof c.arguments === "string" ? c.arguments : JSON.stringify(c.arguments ?? {});
				writeSseChunk(res, {
					id,
					object: "chat.completion.chunk",
					created,
					model,
					choices: [
						{
							index: 0,
							delta: {
								tool_calls: [
									{
										index: idx,
										id: callId,
										type: "function",
										function: { name: c.name, arguments: argsStr },
									},
								],
							},
							finish_reason: null,
						},
					],
				});
			});
			writeSseChunk(res, {
				id,
				object: "chat.completion.chunk",
				created,
				model,
				choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
				usage,
			});
		} else {
			writeSseChunk(res, {
				id,
				object: "chat.completion.chunk",
				created,
				model,
				choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
				usage,
			});
		}

		res.write("data: [DONE]\n\n");
		res.end();
	});

	await new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => resolve());
	});

	const addr = server.address();
	const baseUrl = `http://127.0.0.1:${addr.port}/v1`;

	return {
		baseUrl,
		port: addr.port,
		requests,
		asyncRequests,
		enqueueText(text, opts = {}) {
			queue.push({ kind: "text", text, ...opts });
		},
		enqueueToolCalls(calls, opts = {}) {
			queue.push({ kind: "tool_calls", calls, ...opts });
		},
		enqueueError(status, message, opts = {}) {
			queue.push({ kind: "error", status, message, ...opts });
		},
		setDynamicHandler(fn) {
			dynamicHandler = fn;
		},
		setAsyncCloudHandler(fn) {
			asyncCloudHandler = fn;
		},
		clear() {
			queue.length = 0;
			requests.length = 0;
			asyncRequests.length = 0;
			dynamicHandler = null;
			asyncCloudHandler = null;
		},
		async close() {
			await new Promise((resolve) => server.close(() => resolve()));
		},
	};
}

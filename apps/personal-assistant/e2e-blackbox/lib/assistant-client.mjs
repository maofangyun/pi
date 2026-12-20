// Black-box process drivers for the installed `pi-assistant.cmd` shim and its `--mode rpc` JSONL protocol.

import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { delay, resolveInstalledAssistant } from "./env.mjs";

const installed = resolveInstalledAssistant();

export function getInstalledInfo() {
	return installed;
}

/** Run the installed `pi-assistant.cmd` through `cmd.exe` (exercises the real Windows shim). */
export function runInstalledCmd(args, { cwd, env, timeoutMs = 30_000, stdin } = {}) {
	const started = Date.now();
	return new Promise((resolve, reject) => {
		const quote = (a) => (/[ \t"&|<>^]/.test(a) ? `"${a.replace(/"/g, '""')}"` : a);
		const commandLine = `${quote(installed.cmdPath)} ${args.map(quote).join(" ")}`.trim();
		const child = spawn("cmd.exe", ["/d", "/s", "/c", commandLine], {
			cwd,
			env,
			windowsHide: true,
			windowsVerbatimArguments: true,
			stdio: ["pipe", "pipe", "pipe"],
		});

		let stdout = "";
		let stderr = "";
		let settled = false;

		const timer = setTimeout(() => {
			if (settled) return;
			settled = true;
			child.kill("SIGKILL");
			reject(new Error(`pi-assistant.cmd timed out after ${timeoutMs}ms: ${commandLine}\nstdout=${stdout}\nstderr=${stderr}`));
		}, timeoutMs);

		child.stdout.on("data", (d) => {
			stdout += d.toString("utf8");
		});
		child.stderr.on("data", (d) => {
			stderr += d.toString("utf8");
		});
		child.on("error", (err) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			reject(err);
		});
		child.on("close", (code) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			resolve({
				exitCode: code ?? -1,
				stdout,
				stderr,
				durationMs: Date.now() - started,
			});
		});

		if (stdin !== undefined) {
			child.stdin.write(stdin);
		}
		child.stdin.end();
	});
}

/** Run the installed `dist/src/cli.js` directly with Node for exact exit codes and faster startup. */
export function runInstalledCli(args, { cwd, env, timeoutMs = 30_000, stdin } = {}) {
	const started = Date.now();
	return new Promise((resolve, reject) => {
		const child = spawn(process.execPath, [installed.cliJsPath, ...args], {
			cwd,
			env,
			windowsHide: true,
			stdio: ["pipe", "pipe", "pipe"],
		});

		let stdout = "";
		let stderr = "";
		let settled = false;

		const timer = setTimeout(() => {
			if (settled) return;
			settled = true;
			child.kill("SIGKILL");
			reject(new Error(`cli.js timed out after ${timeoutMs}ms: ${args.join(" ")}\nstdout=${stdout}\nstderr=${stderr}`));
		}, timeoutMs);

		child.stdout.on("data", (d) => {
			stdout += d.toString("utf8");
		});
		child.stderr.on("data", (d) => {
			stderr += d.toString("utf8");
		});
		child.on("error", (err) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			reject(err);
		});
		child.on("close", (code) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			resolve({
				exitCode: code ?? -1,
				stdout,
				stderr,
				durationMs: Date.now() - started,
			});
		});

		if (stdin !== undefined) {
			child.stdin.write(stdin);
		}
		child.stdin.end();
	});
}

/**
 * Interactive black-box driver speaking `pi`'s `--mode rpc` JSONL protocol over stdin/stdout
 * against the installed `pi-assistant` binary.
 */
export class RpcAssistantSession {
	constructor(child, options = {}) {
		this.child = child;
		this.pid = child.pid;
		this.stderr = "";
		this.rawStdout = [];
		this.events = [];
		this.uiRequests = [];
		this.notifications = [];
		this.statuses = [];
		this.widgets = [];
		this.pendingResponses = new Map();
		this.agentEndWaiters = [];
		this.idCounter = 0;
		this.exited = false;
		this.exitCode = null;

		this.onConfirm = options.onConfirm ?? (() => false);
		this.onSelect = options.onSelect ?? (() => undefined);
		this.onInput = options.onInput ?? (() => undefined);

		this.exitPromise = new Promise((resolve) => {
			child.once("close", (code) => {
				this.exited = true;
				this.exitCode = code ?? -1;
				for (const pending of this.pendingResponses.values()) {
					pending.reject(new Error(`RPC process exited unexpectedly (code=${this.exitCode}). stderr=${this.stderr}`));
				}
				this.pendingResponses.clear();
				for (const waiter of this.agentEndWaiters) {
					waiter.reject(new Error(`RPC process exited before agent_end (code=${this.exitCode}). stderr=${this.stderr}`));
				}
				this.agentEndWaiters.length = 0;
				resolve(this.exitCode);
			});
		});

		child.stderr.on("data", (d) => {
			this.stderr += d.toString("utf8");
		});

		const rl = createInterface({ input: child.stdout });
		rl.on("line", (line) => this.#handleLine(line));
	}

	static async start({ configPath, workspaceDir, cwd, env, extraArgs = [], onConfirm, onSelect, onInput } = {}) {
		const args = [];
		if (configPath) args.push("--config", configPath);
		if (workspaceDir) args.push("--workspace", workspaceDir);
		args.push("--mode", "rpc", ...extraArgs);

		const child = spawn(process.execPath, [installed.cliJsPath, ...args], {
			cwd,
			env,
			windowsHide: true,
			stdio: ["pipe", "pipe", "pipe"],
		});

		const session = new RpcAssistantSession(child, { onConfirm, onSelect, onInput });
		// Wait until RPC loop responds to `get_state` (confirms extension loaded & `session_start` completed).
		const deadline = Date.now() + 25_000;
		let lastErr;
		while (Date.now() < deadline) {
			if (session.exited) {
				throw new Error(`pi-assistant RPC failed to start (exit=${session.exitCode}): ${session.stderr}`);
			}
			try {
				await session.getState({ timeoutMs: 8000 });
				return session;
			} catch (err) {
				lastErr = err;
				await delay(200);
			}
		}
		await session.kill();
		throw new Error(`Timed out starting pi-assistant RPC: ${lastErr?.message ?? ""}\nstderr=${session.stderr}`);
	}

	#handleLine(line) {
		const trimmed = line.trim();
		if (!trimmed) return;
		this.rawStdout.push(trimmed);

		let msg;
		try {
			msg = JSON.parse(trimmed);
		} catch {
			return;
		}

		if (msg.type === "response" && msg.id && this.pendingResponses.has(msg.id)) {
			const pending = this.pendingResponses.get(msg.id);
			this.pendingResponses.delete(msg.id);
			clearTimeout(pending.timer);
			pending.resolve(msg);
			return;
		}

		if (msg.type === "extension_ui_request") {
			this.uiRequests.push(msg);
			if (msg.method === "notify") {
				this.notifications.push({ message: msg.message, notifyType: msg.notifyType ?? "info", timestamp: Date.now() });
				return;
			}
			if (msg.method === "setStatus") {
				this.statuses.push({ statusKey: msg.statusKey, statusText: msg.statusText });
				return;
			}
			if (msg.method === "setWidget") {
				this.widgets.push({ widgetKey: msg.widgetKey, widgetLines: msg.widgetLines });
				return;
			}
			if (msg.method === "confirm") {
				Promise.resolve(this.onConfirm(msg)).then((confirmed) => {
					if (confirmed === null) {
						this.#write({ type: "extension_ui_response", id: msg.id, cancelled: true });
					} else {
						this.#write({ type: "extension_ui_response", id: msg.id, confirmed: Boolean(confirmed) });
					}
				});
				return;
			}
			if (msg.method === "select") {
				Promise.resolve(this.onSelect(msg)).then((value) => {
					if (value === undefined || value === null) {
						this.#write({ type: "extension_ui_response", id: msg.id, cancelled: true });
					} else {
						this.#write({ type: "extension_ui_response", id: msg.id, value: String(value) });
					}
				});
				return;
			}
			if (msg.method === "input" || msg.method === "editor") {
				Promise.resolve(this.onInput(msg)).then((value) => {
					if (value === undefined || value === null) {
						this.#write({ type: "extension_ui_response", id: msg.id, cancelled: true });
					} else {
						this.#write({ type: "extension_ui_response", id: msg.id, value: String(value) });
					}
				});
				return;
			}
			return;
		}

		this.events.push(msg);
		if (msg.type === "agent_end") {
			const waiters = this.agentEndWaiters.splice(0, this.agentEndWaiters.length);
			for (const w of waiters) {
				clearTimeout(w.timer);
				w.resolve(msg);
			}
		}
	}

	#write(obj) {
		if (this.exited || !this.child.stdin.writable) return;
		this.child.stdin.write(`${JSON.stringify(obj)}\n`);
	}

	send(command, { timeoutMs = 25_000 } = {}) {
		this.idCounter += 1;
		const id = `req-${this.idCounter}`;
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pendingResponses.delete(id);
				reject(new Error(`RPC command "${command.type}" timed out after ${timeoutMs}ms. stderr=${this.stderr}`));
			}, timeoutMs);
			this.pendingResponses.set(id, { resolve, reject, timer });
			this.#write({ ...command, id });
		});
	}

	async getState(opts) {
		const res = await this.send({ type: "get_state" }, opts);
		if (!res.success) throw new Error(`get_state failed: ${res.error}`);
		return res.data;
	}

	async getCommands(opts) {
		const res = await this.send({ type: "get_commands" }, opts);
		if (!res.success) throw new Error(`get_commands failed: ${res.error}`);
		return res.data.commands;
	}

	async getMessages(opts) {
		const res = await this.send({ type: "get_messages" }, opts);
		if (!res.success) throw new Error(`get_messages failed: ${res.error}`);
		return res.data.messages;
	}

	async getLastAssistantText(opts) {
		const res = await this.send({ type: "get_last_assistant_text" }, opts);
		if (!res.success) throw new Error(`get_last_assistant_text failed: ${res.error}`);
		return res.data.text;
	}

	async setThinkingLevel(level, opts) {
		const res = await this.send({ type: "set_thinking_level", level }, opts);
		if (!res.success) throw new Error(`set_thinking_level failed: ${res.error}`);
		return res;
	}

	async newSession(opts) {
		const res = await this.send({ type: "new_session" }, opts);
		if (!res.success) throw new Error(`new_session failed: ${res.error}`);
		return res.data;
	}

	/**
	 * Execute a slash command via RPC `prompt` and collect notifications emitted during execution.
	 */
	async runSlash(commandText, { timeoutMs = 25_000, settleMs = 180 } = {}) {
		const notifStart = this.notifications.length;
		const statusStart = this.statuses.length;
		const res = await this.send({ type: "prompt", message: commandText }, { timeoutMs });
		await delay(settleMs);
		return {
			response: res,
			notifications: this.notifications.slice(notifStart),
			notificationText: this.notifications
				.slice(notifStart)
				.map((n) => n.message)
				.join("\n"),
			statuses: this.statuses.slice(statusStart),
		};
	}

	/**
	 * Send a normal user message and wait for `agent_end` (or immediate `handled`/error disposition).
	 */
	async promptAndWait(message, { timeoutMs = 35_000, settleMs = 150, images } = {}) {
		const eventStart = this.events.length;
		const notifStart = this.notifications.length;

		let agentEndResolve;
		let agentEndReject;
		let agentEndTimer;
		const agentEndPromise = new Promise((resolve, reject) => {
			agentEndResolve = resolve;
			agentEndReject = reject;
			agentEndTimer = setTimeout(() => {
				const idx = this.agentEndWaiters.findIndex((w) => w.timer === agentEndTimer);
				if (idx >= 0) this.agentEndWaiters.splice(idx, 1);
				reject(new Error(`Timed out waiting for agent_end after ${timeoutMs}ms. msg="${message.slice(0, 80)}" stderr=${this.stderr}`));
			}, timeoutMs);
			this.agentEndWaiters.push({ resolve: agentEndResolve, reject: agentEndReject, timer: agentEndTimer });
		});

		const res = await this.send(
			{ type: "prompt", message, ...(images ? { images } : {}) },
			{ timeoutMs },
		);

		const disposition = res.success ? res.data?.disposition : undefined;
		if (!res.success || disposition === "handled" || disposition === "extension_command") {
			clearTimeout(agentEndTimer);
			const idx = this.agentEndWaiters.findIndex((w) => w.timer === agentEndTimer);
			if (idx >= 0) this.agentEndWaiters.splice(idx, 1);
			await delay(settleMs);
			return {
				response: res,
				disposition,
				events: this.events.slice(eventStart),
				notifications: this.notifications.slice(notifStart),
				notificationText: this.notifications
					.slice(notifStart)
					.map((n) => n.message)
					.join("\n"),
				lastAssistantText: await this.getLastAssistantText().catch(() => null),
			};
		}

		await agentEndPromise;
		await delay(settleMs);
		const lastAssistantText = await this.getLastAssistantText().catch(() => null);
		return {
			response: res,
			disposition,
			events: this.events.slice(eventStart),
			notifications: this.notifications.slice(notifStart),
			notificationText: this.notifications
				.slice(notifStart)
				.map((n) => n.message)
				.join("\n"),
			lastAssistantText,
		};
	}

	async close({ timeoutMs = 8000 } = {}) {
		if (this.exited) return this.exitCode;
		this.child.stdin.end();
		const closed = await Promise.race([
			this.exitPromise.then(() => true),
			delay(timeoutMs).then(() => false),
		]);
		if (!closed && !this.exited) {
			await this.kill();
		}
		return this.exitCode;
	}

	async kill() {
		if (this.exited) return this.exitCode;
		try {
			this.child.kill("SIGKILL");
		} catch {
			// Already exited
		}
		await Promise.race([this.exitPromise, delay(3000)]);
		return this.exitCode;
	}
}

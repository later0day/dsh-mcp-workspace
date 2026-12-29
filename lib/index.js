import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { McpServer, createMcpHandler } from "@modelcontextprotocol/server";
import { toNodeHandler } from "@modelcontextprotocol/node";
import { mkdir, open, readdir, realpath, stat } from "node:fs/promises";
import { z } from "zod";
import z$1 from "@deepseek-ai/schemastery";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
// src/extensions.ts
/** Runtime guard for an extension handler that returned a complete MCP result. */
function isMcpCallToolResult(value) {
	return value !== null && typeof value === "object" && Array.isArray(value.content);
}
/** Registry service provided as `ctx.mcpWorkspaceExtensions`. */
var McpWorkspaceExtensionRegistry = class {
	platformTools = /* @__PURE__ */ new Map();
	/**
	* Register one platform tool.
	* @returns a disposer that removes exactly this definition.
	*/
	registerPlatformTool(definition) {
		if (!/^[a-z][a-z0-9_]*$/u.test(definition.name)) throw new Error(`mcp-workspace: invalid extension tool name ${JSON.stringify(definition.name)}`);
		if (this.platformTools.has(definition.name)) throw new Error(`mcp-workspace: duplicate extension tool ${JSON.stringify(definition.name)}`);
		this.platformTools.set(definition.name, definition);
		return () => {
			if (this.platformTools.get(definition.name) === definition) this.platformTools.delete(definition.name);
		};
	}
	/** Immutable activation-order snapshot. */
	listPlatformTools() {
		return Object.freeze([...this.platformTools.values()]);
	}
};
// src/host.ts
/** A user-facing refusal (scope, missing service, bad argument). */
var ToolError = class extends Error {};
/** Host-service adapter shared by every endpoint. */
var Host = class {
	ctx;
	constructor(ctx) {
		this.ctx = ctx;
	}
	get workspaces() {
		return this.ctx.workspaceRegistry;
	}
	get sessions() {
		return this.ctx.sessionController;
	}
	optional(name, feature) {
		const service = this.ctx.get?.(name);
		if (service === void 0 || service === null) throw new ToolError(`${feature} is not available on this DSH profile (service '${name}' missing)`);
		return service;
	}
	get workspaceController() {
		return this.optional("workspaceController", "project rename");
	}
	get agentPresets() {
		return this.optional("agentPresets", "agent modes");
	}
	get permissionPresets() {
		return this.optional("permissionPresets", "permission presets");
	}
	get goals() {
		return this.optional("goals", "goal mode");
	}
	get commands() {
		return this.optional("commands", "slash commands");
	}
	get userQuestions() {
		return this.optional("userQuestions", "question answering");
	}
	get llm() {
		return this.optional("llm", "model selection");
	}
	/**
	* Read the deployment model catalog from alpha.4's models-domain service,
	* falling back to alpha.3's Session controller method.
	*/
	async modelCatalog() {
		const models = this.ctx.get?.("modelController");
		if (models !== void 0 && models !== null) return models.catalog();
		const legacy = this.sessions.modelCatalog;
		if (legacy !== void 0) return legacy.call(this.sessions);
		throw new ToolError("model discovery is not available on this DSH profile (service 'modelController' missing)");
	}
	/** The Workspace, or a refusal when it was deleted. */
	workspace(id) {
		const workspace = this.workspaces.get(id);
		if (workspace === void 0) throw new ToolError(`project ${id} no longer exists`);
		return workspace;
	}
	/** Resolve legacy paths or rc1 environments without hiding modern lookup errors. */
	workspacePath(workspace) {
		if (workspace.defaultEnvironmentId !== void 0) {
			const environments = this.workspaces.environments;
			if (environments === void 0) throw new ToolError(`workspace ${workspace.id} has a default environment but environment registry is unavailable`);
			return environments.mainDirectory(workspace.defaultEnvironmentId);
		}
		if (workspace.path !== void 0) return workspace.path;
		throw new ToolError(`workspace ${workspace.id} has no path or default environment`);
	}
	/** Refuse a session id outside the Workspace. */
	owned(workspaceId, sessionId) {
		if (!this.workspace(workspaceId).sessionIds.includes(sessionId)) throw new ToolError(`session ${sessionId} does not belong to this project`);
		return sessionId;
	}
	/** Live Agent of a session (resuming it when cold). */
	async agent(sessionId) {
		const result = await this.sessions.resolveAgent(sessionId);
		if ("agent" in result) return result.agent;
		const error = result.error;
		throw new ToolError(`session ${sessionId} has no live agent: ${typeof error === "string" ? error : error.message ?? error.code ?? "unavailable"}`);
	}
	/**
	* Select a model for ONE session. Unlike `session/selectModel`, this does
	* not save the host-wide default model (the web UI's choice stays intact).
	*/
	async selectModel(sessionId, selection) {
		const model = (await this.modelCatalog()).groups.find((group) => group.id === selection.provider)?.models.find((entry) => entry.id === selection.model);
		if (model === void 0) throw new ToolError(`model ${selection.provider}/${selection.model} is not in the catalog (see list_models)`);
		if (selection.reasoningEffort !== void 0 && !model.reasoning?.efforts.some((effort) => effort.id === selection.reasoningEffort)) throw new ToolError(`model ${selection.provider}/${selection.model} does not support reasoning effort '${selection.reasoningEffort}'`);
		const agent = await this.agent(sessionId);
		await this.llm.resolveCallConfig(selection);
		agent.model.select(selection);
		return selection;
	}
	/** Switch a session's permission preset (sandbox + approval policy). */
	async setPermission(sessionId, preset) {
		const known = this.permissionPresets.catalog().options.map((option) => option.value);
		if (!known.includes(preset)) throw new ToolError(`unknown permission preset '${preset}' (one of: ${known.join(", ")})`);
		await this.agent(sessionId);
		this.permissionPresets.setPreset({
			sessionId,
			preset
		});
	}
};
// src/files.ts
/**
* Read-only access to a project's files for MCP clients that want to look at
* the code without spending an agent turn. Every path is resolved inside the
* project directory after symlink resolution, so `..` or a link pointing out
* of the project is refused.
* @module dsh-mcp-workspace/files
*/
const SKIP_DIRS = /* @__PURE__ */ new Set([
	".git",
	"node_modules",
	".pnpm-store",
	".venv",
	"__pycache__",
	"target",
	"dist",
	"build",
	".next",
	".cache"
]);
/** Resolve a project-relative path to a real absolute path inside the project. */
async function insideProject(root, path) {
	if (isAbsolute(path)) throw new ToolError("path must be relative to the project directory");
	const realRoot = await realpath(root);
	const target = resolve(realRoot, path);
	let real;
	try {
		real = await realpath(target);
	} catch {
		throw new ToolError(`no such file or directory: ${path}`);
	}
	const rel = relative(realRoot, real);
	if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw new ToolError(`path escapes the project directory: ${path}`);
	return real;
}
/**
* List a directory of the project (optionally recursive), skipping VCS and
* dependency directories.
*/
async function listFiles(root, path, depth, limit) {
	const realRoot = await realpath(root);
	const start = await insideProject(root, path);
	if (!(await stat(start)).isDirectory()) throw new ToolError(`not a directory: ${path}`);
	const entries = [];
	let truncated = false;
	const walk = async (dir, level) => {
		const items = (await readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name));
		for (const item of items) {
			if (entries.length >= limit) {
				truncated = true;
				return;
			}
			const full = join(dir, item.name);
			const rel = relative(realRoot, full).split(sep).join("/");
			if (item.isDirectory()) {
				entries.push({
					path: `${rel}/`,
					type: "dir"
				});
				if (level < depth && !SKIP_DIRS.has(item.name)) await walk(full, level + 1);
			} else if (item.isFile()) entries.push({
				path: rel,
				type: "file",
				size: (await stat(full)).size
			});
		}
	};
	await walk(start, 1);
	return {
		entries,
		truncated
	};
}
/**
* Read a text file of the project by line range.
* @returns the selected lines and whether the file continues.
*/
async function readFile(root, path, offset, maxLines, maxBytes) {
	const file = await insideProject(root, path);
	const info = await stat(file);
	if (!info.isFile()) throw new ToolError(`not a file: ${path}`);
	const handle = await open(file, "r");
	try {
		const buffer = Buffer.alloc(Math.min(info.size, maxBytes));
		await handle.read(buffer, 0, buffer.length, 0);
		if (buffer.includes(0)) throw new ToolError(`${path} looks binary; only text files can be read`);
		const lines = buffer.toString("utf8").split("\n");
		const truncatedBytes = info.size > maxBytes;
		const selected = lines.slice(offset, offset + maxLines);
		return {
			path,
			size: info.size,
			fromLine: offset + 1,
			toLine: offset + selected.length,
			content: selected.join("\n"),
			hasMore: offset + selected.length < lines.length || truncatedBytes,
			...truncatedBytes ? { note: `only the first ${maxBytes} bytes are readable` } : {}
		};
	} finally {
		await handle.close();
	}
}
// src/transcript.ts
function textOf(content) {
	if (!Array.isArray(content)) return "";
	return content.filter((part) => part.type === "text" && typeof part.text === "string").map((part) => part.text).join("\n").trim();
}
function clip(text, max) {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}
/** Short human description of one tool call from its JSON arguments. */
function describeCall(data) {
	const name = String(data.name ?? "tool");
	let args = {};
	try {
		args = typeof data.arguments === "string" ? JSON.parse(data.arguments) : {};
	} catch {}
	const hint = args.description ?? args.command ?? args.path ?? args.query ?? args.url;
	return hint === void 0 ? name : `${name}: ${clip(String(hint), 160)}`;
}
/**
* Event envelopes in ascending sequence order.
* @param records - session history records in any order.
*/
function eventsOf(records) {
	return records.flatMap((record) => record.type === "event" && record.event ? [record.event] : []).sort((a, b) => a.seq - b.seq);
}
/**
* Human prompts (source kind `user`), assistant text answers and, with
* `includeTools`, one line per tool call (results flagged on error).
* @param records - session history records in any order.
* @param options - whether to include tool-call lines.
* @returns entries in ascending sequence order.
*/
function transcriptOf(records, options = {}) {
	const entries = [];
	const failedCalls = /* @__PURE__ */ new Set();
	const events = eventsOf(records);
	for (const event of events) {
		const data = event.data;
		if (event.type === "tool/result" && data !== null && typeof data === "object") {
			const message = data.message;
			if (message?.isError === true && typeof message.toolCallId === "string") failedCalls.add(message.toolCallId);
		}
	}
	for (const event of events) {
		const data = event.data;
		if (data === null || typeof data !== "object") continue;
		const time = new Date(event.time).toISOString();
		const turn = typeof data.turn === "number" ? data.turn : void 0;
		if (event.type === "user/message" && data.source?.kind === "user") {
			const text = textOf(data.content);
			if (text !== "") entries.push({
				seq: event.seq,
				role: "user",
				text,
				time
			});
		} else if (event.type === "assistant/message") {
			const text = textOf(data.message?.content);
			if (text !== "") entries.push({
				seq: event.seq,
				...turn === void 0 ? {} : { turn },
				role: "assistant",
				text,
				time
			});
		} else if (options.includeTools === true && event.type === "tool/call") {
			const failed = typeof data.callId === "string" && failedCalls.has(data.callId);
			entries.push({
				seq: event.seq,
				...turn === void 0 ? {} : { turn },
				role: "tool",
				text: describeCall(data),
				time,
				...failed ? { isError: true } : {}
			});
		}
	}
	return entries;
}
/**
* Per-turn outcomes found in the records (turns cut off by the page window
* may be partial).
* @param records - session history records in any order.
* @returns outcomes in ascending turn order.
*/
function turnsOf(records) {
	const turns = /* @__PURE__ */ new Map();
	const at = (turn) => {
		let entry = turns.get(turn);
		if (entry === void 0) {
			entry = {
				status: "running",
				answer: null,
				toolCalls: 0
			};
			turns.set(turn, entry);
		}
		return entry;
	};
	for (const event of eventsOf(records)) {
		const data = event.data;
		if (data === null || typeof data !== "object" || typeof data.turn !== "number") continue;
		const entry = at(data.turn);
		const time = new Date(event.time).toISOString();
		if (event.type === "turn/start") entry.startedAt = time;
		else if (event.type === "tool/call") entry.toolCalls += 1;
		else if (event.type === "assistant/message") {
			const text = textOf(data.message?.content);
			if (text !== "") entry.answer = text;
		} else if (event.type === "turn/end") {
			entry.status = String(data.reason?.kind ?? "ended");
			entry.endedAt = time;
		}
	}
	return [...turns.entries()].sort((a, b) => a[0] - b[0]).map(([turn, entry]) => ({
		turn,
		...entry
	}));
}
/**
* The last non-empty assistant answer among the records.
* @param records - session history records in any order.
*/
function finalAnswerOf(records) {
	return transcriptOf(records).filter((entry) => entry.role === "assistant").at(-1)?.text;
}
/**
* What a running session is doing: the newest tool call of the newest turn
* (still open when no tool/result for it has arrived yet).
* @param records - recent session history records.
*/
function currentActivityOf(records) {
	const events = eventsOf(records);
	const finished = /* @__PURE__ */ new Set();
	let latest = null;
	for (const event of events) {
		const data = event.data;
		if (data === null || typeof data !== "object") continue;
		if (event.type === "tool/call") latest = {
			tool: describeCall(data),
			since: new Date(event.time).toISOString(),
			...typeof data.callId === "string" ? { callId: data.callId } : {}
		};
		if (event.type === "tool/result") {
			const id = data.message?.toolCallId;
			if (typeof id === "string") finished.add(id);
		}
	}
	if (latest === null) return null;
	return {
		tool: latest.tool,
		since: latest.since,
		finished: latest.callId !== void 0 && finished.has(latest.callId)
	};
}
// src/tools.ts
/**
* The MCP surface of one Workspace (project): a fresh McpServer per request
* (stateless Streamable HTTP) whose tools drive that project's DSH sessions
* through in-process host services. Every session-addressed tool first checks
* the session belongs to the project, so a project token can never read or
* drive another project's sessions.
*
* DSH sessions are long-lived conversations with several modes, surfaced here:
*  - agent mode (agent preset: ptc / standard / minimal …) — fixed once the
*    first message is sent, so it is chosen at create time;
*  - permission preset (read-only / workspace-write / danger-full-access);
*  - model (per session; the web UI's default model is left untouched);
*  - delivery: `queue` (next turn) or `steer` (inject into the running turn);
*  - goal mode (autonomous multi-round objective) and slash commands.
* @module dsh-mcp-workspace/tools
*/
/** Wrap a tool body: JSON result, errors as `isError` text. */
function toolBody(name, log, run) {
	return async (args) => {
		try {
			const value = await run(args);
			if (isMcpCallToolResult(value)) return value;
			return {
				content: [{
					type: "text",
					text: JSON.stringify(value, null, 2)
				}],
				structuredContent: value
			};
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			if (!(error instanceof ToolError)) log(`${name} failed: ${message}`);
			return {
				isError: true,
				content: [{
					type: "text",
					text: message
				}]
			};
		}
	};
}
const timeout = (seconds) => AbortSignal.timeout(seconds * 1e3);
const modelSchema = z.object({
	provider: z.string().describe("provider id from list_models, e.g. \"qwen\""),
	model: z.string().describe("model id from list_models"),
	reasoningEffort: z.string().optional()
});
const sessionOptionsShape = {
	mode: z.string().optional().describe("agent mode (agent preset) for a NEW session: see project_info.modes; fixed after the first message"),
	permission: z.string().optional().describe("permission preset: read-only | workspace-write | danger-full-access (new sessions default to the endpoint's configured default)"),
	model: modelSchema.optional(),
	title: z.string().min(1).max(120).optional()
};
function statusOf(reason) {
	return reason === "idle" ? "completed" : reason === "timeout" ? "running" : "input-required";
}
/** Usage guidance shared by the project and platform endpoints. */
const SESSION_GUIDE = [
	"Each session is a long-lived DSH coding-agent conversation running in its project directory.",
	"Typical flow: send_message (optionally with mode/permission/model for a new session) → read the answer;",
	"a wait returns status \"running\" when the task outlasts it — keep calling wait_for_result (each call waits up to ~45s) or poll get_status / get_latest_result.",
	"status \"input-required\" means the agent waits for you: answer interactions with answer_approval / answer_question.",
	"Use delivery:\"steer\" to redirect a running task; cancel to stop it.",
	"goal sets an autonomous multi-round objective; run_command runs DSH slash commands such as /compact or /plan <task>."
].join(" ");
/**
* Build the MCP server for one project.
* @param deps - host adapter and the Workspace this endpoint is bound to.
*/
function createWorkspaceServer(deps) {
	const ws = deps.host.workspace(deps.workspaceId);
	const server = new McpServer({
		name: `dsh-project-${ws.title}`,
		version: "0.3.0"
	}, {
		capabilities: { tools: {} },
		instructions: `This MCP server is the DSH project "${ws.title}" (directory ${ws.path}). ${SESSION_GUIDE}`
	});
	defineProjectTools(deps, (name, config, handler) => {
		server.registerTool(name, config, handler);
	});
	return server;
}
/**
* Register the project tools for one Workspace.
* @param deps - host adapter and the Workspace the tools act on.
* @param register - where each tool goes.
*/
function defineProjectTools(deps, register) {
	const { host, workspaceId } = deps;
	const owned = (sessionId) => host.owned(workspaceId, sessionId);
	const tool = (name, run) => toolBody(name, deps.log, run);
	const waitSeconds = (requested) => Math.min(requested ?? deps.defaultWaitSeconds, deps.maxWaitSeconds);
	const projections = async (sessionId) => (await host.sessions.projections({ sessionId }, timeout(30)))?.values ?? {};
	const pendingQuestions = (values) => [...values.userQuestions?.active ?? []];
	/** Apply permission/model/title to a session (mode is create-time only). */
	const applyOptions = async (sessionId, options) => {
		if (options.permission !== void 0) await host.setPermission(sessionId, options.permission);
		if (options.model !== void 0) await host.selectModel(sessionId, options.model);
		if (options.title !== void 0) await host.sessions.rename({
			sessionId,
			title: options.title
		});
	};
	const createSession = async (options) => {
		if (options.mode !== void 0) {
			const modes = (await host.agentPresets.remoteExportList()).presets.map((preset) => preset.id);
			if (!modes.includes(options.mode)) throw new ToolError(`unknown mode '${options.mode}' (one of: ${modes.join(", ")})`);
		}
		const permission = options.permission ?? deps.defaultPermission;
		const permissions = host.permissionPresets.catalog().options.map((option) => option.value);
		if (!permissions.includes(permission)) throw new ToolError(`unknown permission preset '${permission}' (one of: ${permissions.join(", ")})`);
		if (options.model !== void 0) {
			const model = (await host.modelCatalog()).groups.find((group) => group.id === options.model.provider)?.models.find((entry) => entry.id === options.model.model);
			if (model === void 0) throw new ToolError(`model ${options.model.provider}/${options.model.model} is not in the catalog (see list_models)`);
			if (options.model.reasoningEffort !== void 0 && !model.reasoning?.efforts.some((effort) => effort.id === options.model.reasoningEffort)) throw new ToolError(`model ${options.model.provider}/${options.model.model} does not support reasoning effort '${options.model.reasoningEffort}'`);
		}
		const { sessionId, agentPreset } = await host.sessions.create({
			workspaceId,
			...options.mode === void 0 ? {} : { agentPreset: options.mode }
		});
		try {
			await applyOptions(sessionId, {
				...options,
				permission
			});
		} catch (error) {
			throw new ToolError(`session ${sessionId} was created but configuration failed: ${error instanceof Error ? error.message : String(error)}`);
		}
		deps.broker.drive(sessionId);
		deps.log(`created ${sessionId}${agentPreset ? ` mode=${agentPreset}` : ""}`);
		return {
			sessionId,
			mode: agentPreset ?? null,
			permission
		};
	};
	/** Whether the session's goal will get another automatic round. */
	const goalArmed = async (sessionId) => {
		try {
			const goal = host.goals.get(await host.agent(sessionId));
			return goal?.phase === "active" && goal.activation === "armed";
		} catch {
			return false;
		}
	};
	/** Poll until the session starts running (true) or `ms` pass (false). */
	const startsRunning = async (sessionId, ms) => {
		const until = Date.now() + ms;
		while (Date.now() < until) {
			if ((await host.sessions.state({ sessionId }, timeout(30))).running) return true;
			await new Promise((resolve) => setTimeout(resolve, 500));
		}
		return false;
	};
	/**
	* Wait for the session to settle. An armed goal is driven by the host in
	* further rounds that start asynchronously after each idle edge, so an idle
	* session with an armed goal is not finished: keep waiting for the next round.
	*/
	const waitFor = async (sessionId, afterSeq, seconds) => {
		const deadline = Date.now() + seconds * 1e3;
		for (;;) {
			const remaining = Math.max(1, Math.round((deadline - Date.now()) / 1e3));
			const result = await waitOnce(sessionId, afterSeq, remaining);
			if (result.status === "running" || result.status === "input-required") return result;
			if (!await goalArmed(sessionId)) return result;
			if (Date.now() > deadline - 3e3) return {
				...result,
				status: "running",
				goal: "continuing"
			};
			if (!await startsRunning(sessionId, 8e3)) return result;
		}
	};
	const waitOnce = async (sessionId, afterSeq, seconds) => {
		const parked = new AbortController();
		const settled = new AbortController();
		deps.broker.whenPending(sessionId, settled.signal).then(() => {
			if (!settled.signal.aborted) parked.abort();
		});
		let result;
		try {
			result = await host.sessions.wait({
				sessionId,
				timeoutMs: seconds * 1e3,
				...afterSeq === void 0 ? {} : { afterSeq }
			}, AbortSignal.any([timeout(seconds + 30), parked.signal]));
		} catch (error) {
			if (!parked.signal.aborted) throw error;
			return {
				sessionId,
				status: "input-required",
				answer: null,
				cursor: (await host.sessions.state({ sessionId }, timeout(30))).cursor,
				interactions: deps.broker.pending(sessionId)
			};
		} finally {
			settled.abort();
		}
		const values = result.reason === "input-required" ? await projections(sessionId) : void 0;
		let status = statusOf(result.reason);
		let turn;
		if (result.reason === "idle") {
			const latest = turnsOf((await host.sessions.events({
				address: {
					kind: "session",
					sessionId
				},
				maxMessages: 12
			}, timeout(30))).records).at(-1);
			if (latest !== void 0) {
				status = latest.status;
				turn = latest.turn;
			}
		}
		return {
			sessionId,
			status,
			...turn === void 0 ? {} : { turn },
			answer: finalAnswerOf(result.output.records) ?? null,
			cursor: result.state.cursor,
			...result.state.pendingInput.length > 0 ? { pendingInput: result.state.pendingInput } : {},
			...values !== void 0 && pendingQuestions(values).length > 0 ? { questions: pendingQuestions(values) } : {},
			...deps.broker.pending(sessionId).length > 0 ? { interactions: deps.broker.pending(sessionId) } : {}
		};
	};
	const summarizeState = (state) => ({
		running: state.running,
		active: state.active,
		cursor: state.cursor,
		pendingInput: state.pendingInput,
		queue: (state.queue ?? []).map((item) => ({
			id: item.id,
			placement: item.placement,
			text: transcriptText(item.content)
		}))
	});
	register("project_info", {
		description: "Describe this project: id, title, directory, session counts, and the available agent modes, permission presets and default model.",
		inputSchema: z.object({})
	}, tool("project_info", async () => {
		const current = host.workspace(workspaceId);
		const archived = new Set(host.workspaces.archivedSessionIds);
		const catalog = await host.modelCatalog();
		const modes = await host.agentPresets.remoteExportList().catch(() => ({ presets: [] }));
		const permissions = (() => {
			try {
				return host.permissionPresets.catalog();
			} catch {
				return;
			}
		})();
		return {
			id: current.id,
			title: current.title,
			path: current.path,
			sessions: current.sessionIds.filter((id) => !archived.has(id)).length,
			archivedSessions: current.sessionIds.filter((id) => archived.has(id)).length,
			modes: modes.presets.map((preset) => ({
				id: preset.id,
				default: preset.isDefault
			})),
			modeNote: "mode = agent preset, chosen when a session is created. Plan mode and goal mode are not presets: enter plan mode with run_command \"/plan <task>\", goal mode with the goal tool.",
			permissions: permissions?.options.map((option) => option.value) ?? [],
			defaultPermission: deps.defaultPermission,
			defaultModel: catalog.default
		};
	}));
	register("list_models", {
		description: "List models available for sessions (provider id, model id, reasoning efforts).",
		inputSchema: z.object({})
	}, tool("list_models", async () => {
		const catalog = await host.modelCatalog();
		return {
			default: catalog.default,
			providers: catalog.groups.map((group) => ({
				provider: group.id,
				name: group.name,
				models: group.models.map((model) => ({
					model: model.id,
					name: model.name,
					...model.reasoning ? { reasoningEfforts: model.reasoning.efforts.map((effort) => effort.id) } : {}
				}))
			}))
		};
	}));
	register("list_sessions", {
		description: "List this project's sessions, most recently active first. With query, full-text search within the project.",
		inputSchema: z.object({
			limit: z.number().int().min(1).max(200).optional(),
			includeArchived: z.boolean().optional(),
			query: z.string().min(1).optional()
		})
	}, tool("list_sessions", async ({ limit, includeArchived, query }) => {
		const ids = new Set(host.workspace(workspaceId).sessionIds);
		const archived = new Set(host.workspaces.archivedSessionIds);
		const { items } = await host.sessions.list({}, timeout(30));
		let rows = items.filter((item) => ids.has(item.sessionId) && (includeArchived === true || !archived.has(item.sessionId)));
		let snippets = /* @__PURE__ */ new Map();
		let searchMode;
		if (query !== void 0) {
			try {
				const hits = await host.sessions.search({ query }, timeout(30));
				snippets = new Map(hits.items.map((hit) => [hit.sessionId, hit.snippet]));
				searchMode = "index";
			} catch {
				searchMode = "scan";
				const needle = query.toLowerCase();
				for (const item of rows.slice().sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 60)) {
					const title = item.projections?.values?.title ?? "";
					if (title.toLowerCase().includes(needle)) {
						snippets.set(item.sessionId, title);
						continue;
					}
					const hit = transcriptOf((await host.sessions.events({
						address: {
							kind: "session",
							sessionId: item.sessionId
						},
						maxMessages: 200
					}, timeout(30))).records).find((entry) => entry.text.toLowerCase().includes(needle));
					if (hit) snippets.set(item.sessionId, hit.text.slice(0, 160));
				}
			}
			rows = rows.filter((item) => snippets.has(item.sessionId));
		}
		return {
			...searchMode === void 0 ? {} : { searchMode },
			sessions: rows.sort((a, b) => b.updatedAt - a.updatedAt).slice(0, limit ?? 50).map((item) => ({
				sessionId: item.sessionId,
				title: item.projections?.values?.title ?? null,
				mode: item.projections?.values?.agentPreset ?? null,
				running: item.running,
				blank: item.blank,
				archived: archived.has(item.sessionId),
				updatedAt: new Date(item.updatedAt).toISOString(),
				...snippets.get(item.sessionId) ? { snippet: snippets.get(item.sessionId) } : {}
			}))
		};
	}));
	register("list_files", {
		description: "List files of this project directory (read-only; .git / node_modules and similar are listed but not descended).",
		inputSchema: z.object({
			path: z.string().optional().describe("directory relative to the project root; default \".\""),
			depth: z.number().int().min(1).max(6).optional().describe("recursion depth, default 2"),
			limit: z.number().int().min(1).max(2e3).optional()
		})
	}, tool("list_files", async (args) => ({
		root: host.workspacePath(host.workspace(workspaceId)),
		...await listFiles(host.workspacePath(host.workspace(workspaceId)), args.path ?? ".", args.depth ?? 2, args.limit ?? 500)
	})));
	register("read_file", {
		description: "Read a text file of this project by line range (read-only). Use offset to continue when hasMore is true.",
		inputSchema: z.object({
			path: z.string().describe("file path relative to the project root"),
			offset: z.number().int().min(0).optional().describe("0-based first line"),
			maxLines: z.number().int().min(1).max(5e3).optional().describe("default 400")
		})
	}, tool("read_file", async (args) => readFile(host.workspacePath(host.workspace(workspaceId)), args.path, args.offset ?? 0, args.maxLines ?? 400, 1048576)));
	register("create_session", {
		description: "Start a new, empty session in this project, optionally choosing its agent mode, permission preset, model and title.",
		inputSchema: z.object(sessionOptionsShape)
	}, tool("create_session", async (options) => createSession(options)));
	register("update_session", {
		description: "Change an existing session's permission preset, model or title. (Agent mode cannot change after the first message.)",
		inputSchema: z.object({
			sessionId: z.string(),
			permission: z.string().optional(),
			model: modelSchema.optional(),
			title: z.string().min(1).max(120).optional()
		})
	}, tool("update_session", async (args) => {
		await applyOptions(owned(args.sessionId), args);
		return {
			sessionId: args.sessionId,
			updated: Object.keys(args).filter((key) => key !== "sessionId")
		};
	}));
	register("fork_session", {
		description: "Copy a session's conversation (up to the latest completed turn, or atSeq) into a new session in this project.",
		inputSchema: z.object({
			sessionId: z.string(),
			atSeq: z.number().int().min(0).optional()
		})
	}, tool("fork_session", async ({ sessionId, atSeq }) => {
		const forked = await host.sessions.fork({
			sessionId: owned(sessionId),
			...atSeq === void 0 ? {} : { atSeq }
		});
		deps.broker.drive(forked.sessionId);
		return {
			sessionId: forked.sessionId,
			forkedFrom: sessionId
		};
	}));
	register("archive_session", {
		description: "Archive (hide) or unarchive a session of this project. Archiving a running session stops it first.",
		inputSchema: z.object({
			sessionId: z.string(),
			archived: z.boolean().optional()
		})
	}, tool("archive_session", async ({ sessionId, archived }) => {
		owned(sessionId);
		if (archived === false) await host.workspaces.unarchiveSession(sessionId);
		else await host.workspaces.archiveSession(sessionId, { stopActivity: true });
		return {
			sessionId,
			archived: archived !== false
		};
	}));
	register("send_message", {
		description: "Send a message to a session (omit sessionId to start a new one, optionally with mode/permission/model/title) and by default wait for the agent to finish, returning its final answer. delivery \"queue\" (default) runs it as the next turn; \"steer\" injects it into the turn that is running now — it takes effect at the agent's next step, and in mode \"ptc\" one run_code step may bundle many tool calls, so for long work you may need to steer early, use mode \"standard\" (one tool per step) or cancel. status: completed | running (wait ended first; call wait_for_result again) | input-required (the agent waits for an approval or an answer) | the turn's other end reason (aborted, error, max-tokens …).",
		inputSchema: z.object({
			message: z.string().min(1),
			sessionId: z.string().optional(),
			delivery: z.enum(["queue", "steer"]).optional(),
			wait: z.boolean().optional().describe("default true"),
			waitSeconds: z.number().int().min(1).optional(),
			...sessionOptionsShape
		})
	}, tool("send_message", async (args) => {
		let sessionId;
		if (args.sessionId === void 0) sessionId = (await createSession(args)).sessionId;
		else {
			sessionId = owned(args.sessionId);
			if (args.mode !== void 0) throw new ToolError("mode can only be chosen for a new session (omit sessionId)");
			await applyOptions(sessionId, args);
		}
		deps.broker.drive(sessionId);
		const before = await host.sessions.state({ sessionId }, timeout(30));
		if (args.delivery === "steer" && !before.running) throw new ToolError("steer needs a running turn; the session is idle — send with delivery \"queue\"");
		await host.sessions.prompt({
			requestId: randomUUID(),
			sessionId,
			mode: args.delivery ?? "queue",
			content: [{
				type: "text",
				text: args.message
			}]
		}, timeout(30));
		deps.log(`send_message (${args.delivery ?? "queue"}) → ${sessionId}`);
		if (args.wait === false) return {
			sessionId,
			status: "accepted",
			cursor: before.cursor
		};
		return await waitFor(sessionId, before.cursor, waitSeconds(args.waitSeconds));
	}));
	register("wait_for_result", {
		description: "Wait until a session finishes its current work (or needs input, or the wait ends). answer is the latest assistant answer in the window; pass afterSeq (the cursor returned by send_message / an earlier wait) to ignore answers produced before it. status running → call again; input-required → answer the interactions (each says which tool to use).",
		inputSchema: z.object({
			sessionId: z.string(),
			waitSeconds: z.number().int().min(1).optional(),
			afterSeq: z.number().int().min(0).optional()
		})
	}, tool("wait_for_result", async ({ sessionId, waitSeconds: seconds, afterSeq }) => waitFor(owned(sessionId), afterSeq, waitSeconds(seconds))));
	register("get_status", {
		description: "Current state of a session: running or idle, what it is doing right now (currentActivity), pending approvals/questions, queued messages, agent mode, permission, model, goal, plan mode, token usage, and the latest turn outcome.",
		inputSchema: z.object({ sessionId: z.string() })
	}, tool("get_status", async ({ sessionId }) => {
		owned(sessionId);
		const [state, values, page] = await Promise.all([
			host.sessions.state({ sessionId }, timeout(30)),
			projections(sessionId),
			host.sessions.events({
				address: {
					kind: "session",
					sessionId
				},
				maxMessages: 8
			}, timeout(30))
		]);
		return {
			sessionId,
			title: values.title ?? null,
			...summarizeState(state),
			mode: values.agentPreset ?? null,
			permission: values.permissions?.currentValue ?? null,
			model: values.modelSelection?.next ?? values.modelSelection?.lastUsed ?? null,
			goal: values.goal ?? null,
			plan: values.plan ?? null,
			tokenUsage: values.tokenUsage ?? null,
			questions: pendingQuestions(values),
			interactions: deps.broker.pending(sessionId),
			team: values.agentTeam?.enabled ? { tasks: values.agentTeam.tasks?.length ?? 0 } : null,
			latestTurn: turnsOf(page.records).at(-1) ?? null,
			...state.running ? { currentActivity: currentActivityOf(page.records) } : {}
		};
	}));
	register("get_latest_result", {
		description: "The most recent turn of a session: its status (completed / aborted / error / running), final answer and how many tool calls it made.",
		inputSchema: z.object({ sessionId: z.string() })
	}, tool("get_latest_result", async ({ sessionId }) => {
		const latest = turnsOf((await host.sessions.events({
			address: {
				kind: "session",
				sessionId: owned(sessionId)
			},
			maxMessages: 12
		}, timeout(30))).records).at(-1);
		return latest === void 0 ? {
			sessionId,
			turn: null
		} : {
			sessionId,
			...latest
		};
	}));
	register("get_transcript", {
		description: "Read a session's conversation oldest-first: user prompts, assistant answers and (includeTools) one line per tool call. Long sessions are paged from the end: pass the returned nextBeforeSeq as beforeSeq to read earlier messages.",
		inputSchema: z.object({
			sessionId: z.string(),
			maxMessages: z.number().int().min(1).max(200).optional(),
			beforeSeq: z.number().int().min(0).optional(),
			includeTools: z.boolean().optional()
		})
	}, tool("get_transcript", async (args) => {
		const page = await host.sessions.events({
			address: {
				kind: "session",
				sessionId: owned(args.sessionId)
			},
			maxMessages: args.maxMessages ?? 40,
			...args.beforeSeq === void 0 ? {} : { beforeSeq: args.beforeSeq }
		}, timeout(30));
		const messages = transcriptOf(page.records, { includeTools: args.includeTools === true });
		const firstSeq = page.records.reduce((min, record) => Math.min(min, record.event?.seq ?? min), Number.POSITIVE_INFINITY);
		return {
			sessionId: args.sessionId,
			messages,
			turns: turnsOf(page.records).map(({ turn, status, toolCalls }) => ({
				turn,
				status,
				toolCalls
			})),
			hasMore: page.hasMore,
			...page.hasMore && Number.isFinite(firstSeq) ? { nextBeforeSeq: firstSeq } : {}
		};
	}));
	register("cancel", {
		description: "Stop the work a session is doing now. Queued messages are kept.",
		inputSchema: z.object({ sessionId: z.string() })
	}, tool("cancel", async ({ sessionId }) => {
		await host.sessions.cancel({ sessionId: owned(sessionId) });
		return {
			sessionId,
			cancelled: true
		};
	}));
	register("manage_queue", {
		description: "Act on a message still waiting in a session's queue (ids from get_status.queue): remove it, steer it into the running turn now, or edit its text.",
		inputSchema: z.object({
			sessionId: z.string(),
			itemId: z.string(),
			action: z.enum([
				"remove",
				"steer",
				"edit"
			]),
			text: z.string().min(1).optional()
		})
	}, tool("manage_queue", async (args) => {
		if (args.action === "edit" && args.text === void 0) throw new ToolError("edit needs text");
		await host.sessions.updateQueue({
			sessionId: owned(args.sessionId),
			itemId: args.itemId,
			action: args.action === "edit" ? {
				kind: "edit",
				content: [{
					type: "text",
					text: args.text
				}]
			} : { kind: args.action }
		});
		return {
			sessionId: args.sessionId,
			itemId: args.itemId,
			action: args.action
		};
	}));
	register("answer_approval", {
		description: "Allow or reject an operation the agent asked permission for — ONLY interactions of kind \"approval\". They appear when the agent itself requests an escalation beyond its sandbox (e.g. workspace-write / read-only sessions writing outside the project); a plain sandbox denial goes straight back to the agent as an error and asks nothing, and danger-full-access never asks. Questions, including plan reviews, use answer_question. Allow applies to this one operation only.",
		inputSchema: z.object({
			sessionId: z.string(),
			approvalId: z.string(),
			decision: z.enum(["allow", "reject"])
		})
	}, tool("answer_approval", async ({ sessionId, approvalId, decision }) => {
		if (!deps.broker.answerApproval(owned(sessionId), approvalId, decision === "allow")) throw new ToolError(`no pending approval ${approvalId} in this session (it may have been answered, withdrawn or handed to the web UI)`);
		deps.log(`approval ${approvalId} ${decision} for ${sessionId}`);
		return {
			sessionId,
			approvalId,
			decision
		};
	}));
	register("answer_question", {
		description: "Answer interactions of kind \"question\": questions the agent asked the user AND plan-mode plan reviews (question id \"plan-review\", options \"Approve\" / \"Keep planning\"). questionId is the interaction id; answers has one item per question id with the selected option labels and/or custom text.",
		inputSchema: z.object({
			sessionId: z.string(),
			questionId: z.string().describe("interaction id, or the tool callId of a question continued in the background"),
			answers: z.array(z.object({
				id: z.string(),
				selected: z.array(z.string()),
				custom: z.string().optional()
			}))
		})
	}, tool("answer_question", async (args) => {
		owned(args.sessionId);
		if (deps.broker.answerQuestion(args.sessionId, args.questionId, args.answers)) return {
			sessionId: args.sessionId,
			questionId: args.questionId,
			answered: true
		};
		const agent = await host.agent(args.sessionId);
		if (host.userQuestions.answer(agent, args.questionId, { answers: args.answers })) return {
			sessionId: args.sessionId,
			questionId: args.questionId,
			answered: true
		};
		throw new ToolError(`no pending question ${args.questionId} in this session`);
	}));
	register("goal", {
		description: "Goal mode: give a session an autonomous objective it keeps working on across rounds. action get | set (objective, maxGoalRounds) | edit | pause | resume | complete | clear. set/resume return once the first round runs; follow it with wait_for_result, which keeps waiting while the goal schedules further rounds. Each goal round is one session turn (roundsStarted counts rounds, not turns); the agent marks the goal complete itself.",
		inputSchema: z.object({
			sessionId: z.string(),
			action: z.enum([
				"get",
				"set",
				"edit",
				"pause",
				"resume",
				"complete",
				"clear"
			]),
			objective: z.string().min(1).optional(),
			maxGoalRounds: z.number().int().min(1).optional()
		})
	}, tool("goal", async (args) => {
		const agent = await host.agent(owned(args.sessionId));
		const goals = host.goals;
		const current = goals.get(agent);
		const ref = () => {
			if (current === void 0) throw new ToolError("this session has no goal; use action \"set\"");
			return {
				id: current.id,
				revision: current.revision
			};
		};
		const limits = args.maxGoalRounds === void 0 ? {} : { maxGoalRounds: args.maxGoalRounds };
		switch (args.action) {
			case "get": return {
				sessionId: args.sessionId,
				goal: current ?? null
			};
			case "set": {
				if (args.objective === void 0) throw new ToolError("set needs an objective");
				goals.remoteExportCreate(agent, {
					objective: args.objective,
					...limits
				});
				const running = await startsRunning(args.sessionId, 8e3);
				return {
					sessionId: args.sessionId,
					goal: goals.get(agent) ?? null,
					running,
					next: "call wait_for_result to follow the goal rounds"
				};
			}
			case "edit": return {
				sessionId: args.sessionId,
				goal: goals.edit(agent, ref(), {
					...args.objective === void 0 ? {} : { objective: args.objective },
					...limits
				})
			};
			case "pause": return {
				sessionId: args.sessionId,
				goal: goals.pause(agent, ref())
			};
			case "resume": {
				const goal = goals.resume(agent, ref());
				const running = await startsRunning(args.sessionId, 8e3);
				return {
					sessionId: args.sessionId,
					goal,
					running,
					next: "call wait_for_result to follow the goal rounds"
				};
			}
			case "complete": return {
				sessionId: args.sessionId,
				goal: goals.complete(agent, ref())
			};
			default:
				goals.clear(agent, ref());
				return {
					sessionId: args.sessionId,
					goal: null
				};
		}
	}));
	register("list_commands", {
		description: "List the DSH slash commands available in a session (e.g. compact).",
		inputSchema: z.object({ sessionId: z.string() })
	}, tool("list_commands", async ({ sessionId }) => {
		const agent = await host.agent(owned(sessionId));
		return {
			sessionId,
			commands: host.commands.list(agent).map((command) => ({
				name: `/${command.name}`,
				description: command.description
			}))
		};
	}));
	register("run_command", {
		description: "Run a DSH slash command in an idle session (see list_commands), e.g. \"/compact\" to compress a long conversation's context or \"/plan <task>\" for plan mode (\"/plan off\" leaves it). Browser-only commands such as /export do nothing useful here — read conversations with get_transcript.",
		inputSchema: z.object({
			sessionId: z.string(),
			command: z.string().regex(/^\//, "must start with /")
		})
	}, tool("run_command", async ({ sessionId, command }) => {
		const agent = await host.agent(owned(sessionId));
		const execution = await host.commands.execute(agent, command, [], timeout(300));
		if (execution === void 0) throw new ToolError(`not a command: ${command}`);
		const result = execution.result;
		if (result?.kind === "error") throw new ToolError(`${command} failed: ${String(result.text ?? "error")}`);
		const running = await startsRunning(sessionId, 3e3);
		return {
			sessionId,
			command,
			result: execution.result,
			running,
			...running ? { next: "the agent is working now — call wait_for_result; in plan mode the finished plan arrives as a plan-review question" } : {}
		};
	}));
}
function transcriptText(content) {
	return content.map((part) => part !== null && typeof part === "object" && part.type === "text" ? String(part.text ?? "") : "").join("\n").trim();
}
// src/admin.ts
/**
* The admin MCP endpoint (`<pathPrefix>/_admin`): list and create projects
* (DSH Workspaces) and mint / revoke the per-project tokens their endpoints
* accept. Reachable only with the configured admin token.
* @module dsh-mcp-workspace/admin
*/
function inside(root, path) {
	const rel = relative(root, path);
	return rel === "" || rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}
async function canonicalProjectPath(path, roots, createDirectory) {
	const canonicalRoots = await Promise.all(roots.map(async (root) => await realpath(root)));
	if (createDirectory) {
		let ancestor = resolve(path);
		for (;;) try {
			const existing = await realpath(ancestor);
			if (canonicalRoots.length > 0 && !canonicalRoots.some((root) => inside(root, existing))) throw new ToolError(`path must be under one of: ${roots.join(", ")}`);
			break;
		} catch (error) {
			if (error instanceof ToolError) throw error;
			if (error.code !== "ENOENT") throw error;
			const parent = dirname(ancestor);
			if (parent === ancestor) throw error;
			ancestor = parent;
		}
		await mkdir(path, { recursive: true });
	}
	const canonical = await realpath(path).catch((error) => {
		if (error.code === "ENOENT") throw new ToolError(`no such directory: ${path}`);
		throw error;
	});
	if (canonicalRoots.length > 0 && !canonicalRoots.some((root) => inside(root, canonical))) throw new ToolError(`path must be under one of: ${roots.join(", ")}`);
	return canonical;
}
/**
* Build the admin MCP server.
* @param deps - host adapter, token store and project-root policy.
*/
function createAdminServer(deps) {
	const { host, store } = deps;
	const tool = (name, run) => toolBody(name, deps.log, run);
	const resolveProject = async (projectId) => {
		const local = host.workspaces.get(projectId);
		if (local !== void 0) return {
			projectId,
			workspaceId: projectId,
			workspace: local,
			remote: void 0
		};
		const remote = await deps.remoteProjects?.getBackend(projectId);
		if (remote === void 0) throw new ToolError(`project ${projectId} no longer exists`);
		return {
			projectId,
			workspaceId: remote.view.workspaceId,
			workspace: host.workspace(remote.view.workspaceId),
			remote
		};
	};
	const server = new McpServer({
		name: "dsh-platform",
		version: "0.3.0"
	}, {
		capabilities: { tools: {} },
		instructions: "Platform endpoint for all DSH projects. Manage projects (list_projects, create_project, rename_project, delete_project) and per-project MCP tokens; every session tool of a project endpoint is also available here with a projectId argument (get ids from list_projects). " + SESSION_GUIDE
	});
	server.registerTool("list_projects", {
		description: "List DSH projects: local workspaces with directory, session count and MCP endpoint URL, plus any remote projects (kind \"remote\") with hostId, remotePath and connectionState.",
		inputSchema: z.object({})
	}, tool("list_projects", async () => {
		const archived = new Set(host.workspaces.archivedSessionIds);
		const remote = deps.remoteProjects === void 0 ? [] : await deps.remoteProjects.listProjects();
		const remoteWorkspaceIds = new Set(remote.map((project) => project.workspaceId));
		return { projects: [...host.workspaces.list().filter((workspace) => !remoteWorkspaceIds.has(workspace.id)).map((workspace) => ({
			id: workspace.id,
			kind: "local",
			title: workspace.title,
			path: host.workspacePath(workspace),
			sessions: workspace.sessionIds.filter((id) => !archived.has(id)).length,
			endpoint: deps.endpointBase(workspace.id),
			tokens: store.list().filter((token) => token.workspaceId === workspace.id).length
		})), ...remote] };
	}));
	server.registerTool("create_project", {
		description: "Register a directory as a DSH project (creating the directory if asked). With issueToken it also mints a project-scoped MCP token (shown only once). An already registered directory returns the existing project.",
		inputSchema: z.object({
			path: z.string().min(1).describe("absolute directory path"),
			title: z.string().min(1).max(80).optional(),
			createDirectory: z.boolean().optional(),
			issueToken: z.boolean().optional().describe("default false — only needed for clients restricted to this one project; this platform endpoint already reaches it")
		})
	}, tool("create_project", async (args) => {
		if (!isAbsolute(args.path)) throw new ToolError("path must be absolute");
		const path = await canonicalProjectPath(args.path, deps.projectRoots, args.createDirectory === true);
		const matches = host.workspaces.list().filter((workspace) => resolve(host.workspacePath(workspace)) === path);
		if (matches.length > 1) throw new ToolError("multiple workspaces use this directory; select a project by id");
		const existed = matches[0];
		const workspace = existed ?? await host.workspaces.create(path);
		if (args.title !== void 0 && workspace.title !== args.title) await workspace.setTitle(args.title);
		const issued = args.issueToken !== true ? void 0 : store.issue(workspace.id, args.title ?? workspace.title);
		const workspacePath = host.workspacePath(workspace);
		deps.log(`project ${existed ? "reused" : "created"}: ${workspace.id} ${workspacePath}`);
		return {
			project: {
				id: workspace.id,
				title: args.title ?? workspace.title,
				path: workspacePath,
				created: existed === void 0
			},
			endpoint: deps.endpointBase(workspace.id),
			...issued ? {
				token: issued.token,
				tokenId: issued.record.id,
				note: "store this token now; it is not shown again"
			} : {}
		};
	}));
	server.registerTool("issue_project_token", {
		description: "Mint an additional MCP token for one project. The token is shown only once.",
		inputSchema: z.object({
			projectId: z.string(),
			label: z.string().min(1).max(80).optional()
		})
	}, tool("issue_project_token", async ({ projectId, label }) => {
		const project = await resolveProject(projectId);
		const issued = store.issue(project.workspaceId, label ?? project.workspace.title);
		return {
			projectId,
			endpoint: deps.endpointBase(project.workspaceId),
			token: issued.token,
			tokenId: issued.record.id
		};
	}));
	server.registerTool("list_project_tokens", {
		description: "List minted project tokens (ids and labels only; secrets are never stored).",
		inputSchema: z.object({ projectId: z.string().optional() })
	}, tool("list_project_tokens", async ({ projectId }) => {
		const remote = deps.remoteProjects === void 0 ? [] : await deps.remoteProjects.listProjects();
		const remoteByWorkspace = new Map(remote.map((project) => [project.workspaceId, project.id]));
		const workspaceId = projectId === void 0 ? void 0 : (await resolveProject(projectId)).workspaceId;
		return { tokens: store.list().filter((token) => workspaceId === void 0 || token.workspaceId === workspaceId).map(({ id, workspaceId: tokenWorkspaceId, label, createdAt }) => ({
			tokenId: id,
			projectId: remoteByWorkspace.get(tokenWorkspaceId) ?? tokenWorkspaceId,
			label,
			createdAt
		})) };
	}));
	server.registerTool("rename_project", {
		description: "Rename a project (titles are unique).",
		inputSchema: z.object({
			projectId: z.string(),
			title: z.string().min(1).max(80)
		})
	}, tool("rename_project", async ({ projectId, title }) => {
		const project = await resolveProject(projectId);
		const previousTitle = project.workspace.title;
		await host.workspaceController.rename({
			workspaceId: project.workspaceId,
			title
		});
		if (project.remote !== void 0) try {
			await deps.remoteProjects.renameProject(projectId, title);
		} catch (error) {
			await host.workspaceController.rename({
				workspaceId: project.workspaceId,
				title: previousTitle
			}).catch(() => void 0);
			throw error;
		}
		return {
			projectId,
			title: host.workspace(project.workspaceId).title
		};
	}));
	server.registerTool("delete_project", {
		description: "Unregister a project from DSH. Files on disk are NOT deleted. By default its sessions are archived and its MCP tokens revoked; a project with running sessions is refused unless stopRunning is true.",
		inputSchema: z.object({
			projectId: z.string(),
			stopRunning: z.boolean().optional(),
			archiveSessions: z.boolean().optional().describe("default true")
		})
	}, tool("delete_project", async (args) => {
		const project = await resolveProject(args.projectId);
		const workspace = project.workspace;
		const path = host.workspacePath(workspace);
		const ids = new Set(workspace.sessionIds);
		const archived = new Set(host.workspaces.archivedSessionIds);
		const { items } = await host.sessions.list({}, AbortSignal.timeout(3e4));
		const running = items.filter((item) => ids.has(item.sessionId) && item.running).map((item) => item.sessionId);
		if (running.length > 0 && args.stopRunning !== true) throw new ToolError(`project has ${running.length} running session(s): ${running.join(", ")} — pass stopRunning: true to stop them`);
		const archivedNow = [];
		if (args.archiveSessions !== false) for (const sessionId of workspace.sessionIds) {
			if (archived.has(sessionId)) continue;
			await host.workspaces.archiveSession(sessionId, { stopActivity: true });
			archivedNow.push(sessionId);
		}
		else if (args.stopRunning === true) for (const sessionId of running) {
			await host.workspaces.archiveSession(sessionId, { stopActivity: true });
			await host.workspaces.unarchiveSession(sessionId);
		}
		let deleted;
		try {
			deleted = project.remote === void 0 ? await host.workspaces.delete(project.workspaceId) : await deps.remoteProjects.deleteProject(args.projectId);
			if (!deleted) throw new ToolError(`project ${args.projectId} could not be deleted`);
		} catch (error) {
			await Promise.allSettled(archivedNow.map(async (sessionId) => await host.workspaces.unarchiveSession(sessionId)));
			throw error;
		}
		const revoked = store.list().filter((token) => token.workspaceId === project.workspaceId);
		for (const token of revoked) store.revoke(token.id);
		deps.log(`project deleted: ${args.projectId} ${path} (archived ${String(archivedNow.length)}, revoked ${String(revoked.length)})`);
		return {
			projectId: args.projectId,
			path,
			deleted,
			archivedSessions: archivedNow.length,
			revokedTokens: revoked.length,
			filesKept: true
		};
	}));
	server.registerTool("revoke_project_token", {
		description: "Revoke a minted project token by id; clients using it are rejected immediately.",
		inputSchema: z.object({ tokenId: z.string() })
	}, tool("revoke_project_token", async ({ tokenId }) => {
		if (!store.revoke(tokenId)) throw new ToolError(`no token ${tokenId}`);
		return {
			tokenId,
			revoked: true
		};
	}));
	const templates = /* @__PURE__ */ new Map();
	defineProjectTools(deps.projectDeps(""), (name, config) => {
		templates.set(name, config);
	});
	const remoteBackend = async (projectId) => {
		if (deps.remoteProjects === void 0) return void 0;
		return await deps.remoteProjects.getBackend(projectId);
	};
	const reserved = /* @__PURE__ */ new Set([
		"list_projects",
		"create_project",
		"issue_project_token",
		"list_project_tokens",
		"rename_project",
		"delete_project",
		"revoke_project_token",
		...templates.keys()
	]);
	for (const definition of deps.extensions.listPlatformTools()) {
		if (reserved.has(definition.name)) throw new Error(`mcp-workspace: extension tool collides with built-in tool ${JSON.stringify(definition.name)}`);
		reserved.add(definition.name);
		server.registerTool(definition.name, {
			description: definition.description,
			inputSchema: definition.inputSchema
		}, toolBody(definition.name, deps.log, async (args) => await definition.handler(args)));
	}
	for (const [name, config] of templates) {
		const description = name === "list_files" || name === "read_file" || name === "project_info" ? `${config.description} (Platform endpoint: projectId selects the project — see list_projects. Remote project files route through their host daemon.)` : `${config.description} (Platform endpoint: projectId selects the project — see list_projects. Remote project Sessions use their native DSH Workspace and execute routed tools on the remote host.)`;
		server.registerTool(name, {
			description,
			inputSchema: config.inputSchema.extend({ projectId: z.string().describe("project id from list_projects") })
		}, toolBody(name, deps.log, async (args) => {
			const { projectId: rawProjectId, ...rest } = args;
			const projectId = String(rawProjectId);
			const local = host.workspaces.get(projectId);
			const backend = local === void 0 ? await remoteBackend(projectId) : void 0;
			const kind = local !== void 0 ? "local" : backend !== void 0 ? "remote" : "unknown";
			if (kind === "remote" && (name === "list_files" || name === "read_file" || name === "project_info")) {
				if (name === "project_info") {
					const view = backend.view;
					return {
						id: view.id,
						title: view.title,
						kind: "remote",
						workspaceId: view.workspaceId,
						hostId: view.hostId,
						path: view.remotePath,
						connectionState: view.connectionState,
						createdAt: view.createdAt,
						note: "Remote project: files route through the host daemon and Sessions use its native DSH Workspace. Use agent mode \"standard\"; PTC mode is blocked until its runtime can execute on the remote host."
					};
				}
				try {
					if (name === "read_file") {
						const path = String(rest.path ?? "");
						const offset = rest.offset === void 0 ? 0 : Number(rest.offset);
						const maxLines = rest.maxLines === void 0 ? 400 : Number(rest.maxLines);
						return await backend.readFile(path, offset, maxLines);
					}
					const path = rest.path === void 0 ? "." : String(rest.path);
					const depth = rest.depth === void 0 ? 2 : Number(rest.depth);
					const limit = rest.limit === void 0 ? 500 : Number(rest.limit);
					return await backend.listFiles(path, depth, limit);
				} catch (error) {
					throw new ToolError(error instanceof Error ? error.message : String(error));
				}
			}
			if (kind === "unknown") throw new ToolError(`unknown projectId ${projectId} (see list_projects)`);
			if (kind === "remote" && (name === "create_session" || name === "send_message") && rest.mode === "ptc") throw new ToolError("remote projects do not support PTC mode yet; use mode \"standard\" so file and shell tools execute on the remote host");
			const workspaceId = kind === "remote" ? backend.view.workspaceId : projectId;
			const routed = kind === "remote" && (name === "create_session" || name === "send_message" && rest.sessionId === void 0) ? {
				...rest,
				mode: rest.mode ?? "standard"
			} : rest;
			let handler;
			defineProjectTools(deps.projectDeps(workspaceId), (candidate, _config, run) => {
				if (candidate === name) handler = run;
			});
			return await handler(routed);
		}));
	}
	return server;
}
// src/config.ts
/**
* Plugin config: which Workspaces are exposed, the bearer token digests for
* each, and the admin endpoint. Tokens are never configured in clear — only
* their SHA-256 hex digest — so the profile's cordis.patch.yml holds nothing
* that grants access by itself.
* @module dsh-mcp-workspace/config
*/
const digest$1 = z$1.string().pattern(/^[0-9a-f]{64}$/);
const endpointSchema = z$1.object({
	workspace: z$1.string().required(),
	tokenSha256: digest$1.required(),
	label: z$1.string()
});
const Config = z$1.object({
	endpoints: z$1.array(endpointSchema).default([]),
	adminTokenSha256: digest$1,
	projectRoots: z$1.array(z$1.string()).default([]),
	publicOrigin: z$1.string(),
	pathPrefix: z$1.string().default("/mcp"),
	defaultWaitSeconds: z$1.natural().min(1).default(45),
	maxWaitSeconds: z$1.natural().min(1).default(600),
	tokenStorePath: z$1.string(),
	interactionFallbackSeconds: z$1.natural().min(1).default(900),
	defaultPermission: z$1.string().default("danger-full-access")
});
// src/interaction.ts
/**
* Route human-in-the-loop requests of MCP-driven sessions to the MCP client.
*
* DSH asks for approvals (`approval/request`) and user answers
* (`user-questions/request`) through agent-scoped waterfalls; the gateway's
* forwarder holds such a request until a web client answers it, so a session
* driven only over MCP would block forever. For sessions this plugin has
* created or prompted, a prepended listener claims the request first, parks
* it here, and settles it when the MCP client calls answer_approval /
* answer_question. If nobody answers within the fallback window the request
* is handed on (`next()`) to the web UI as usual. Sessions never driven over
* MCP are not touched.
* @module dsh-mcp-workspace/interaction
*/
const APPROVAL_HINT = "answer_approval { approvalId: id, decision: \"allow\" | \"reject\" }";
const QUESTION_HINT = "answer_question { questionId: id, answers: [{ id: <question id>, selected: [<option label>], custom?: <text> }] }";
const PLAN_REVIEW_HINT = "this is a plan review: answer_question { questionId: id, answers: [{ id: \"plan-review\", selected: [\"Approve\"] }] } to accept the plan and let the agent carry it out, or selected [\"Keep planning\"] (optionally with custom feedback) to send it back";
/** Parks and settles interactions for MCP-driven sessions. */
var InteractionBroker = class {
	fallbackSeconds;
	log;
	persistPath;
	driven = /* @__PURE__ */ new Set();
	parked = /* @__PURE__ */ new Map();
	watchers = /* @__PURE__ */ new Set();
	/**
	* @param persistPath - JSON file keeping the driven-session set across DSH
	*   restarts (so a restarted host still routes those sessions' approvals here).
	*/
	constructor(fallbackSeconds, log, persistPath) {
		this.fallbackSeconds = fallbackSeconds;
		this.log = log;
		this.persistPath = persistPath;
		if (persistPath === void 0) return;
		try {
			const saved = JSON.parse(readFileSync(persistPath, "utf8"));
			if (Array.isArray(saved.sessions)) {
				for (const id of saved.sessions) if (typeof id === "string") this.driven.add(id);
			}
		} catch {}
	}
	/** Mark a session as driven over MCP: its approvals/questions now come here first. */
	drive(sessionId) {
		if (this.driven.has(sessionId)) return;
		this.driven.add(sessionId);
		if (this.persistPath === void 0) return;
		try {
			mkdirSync(dirname(this.persistPath), {
				recursive: true,
				mode: 448
			});
			const temp = `${this.persistPath}.${process.pid}.tmp`;
			writeFileSync(temp, `${JSON.stringify({ sessions: [...this.driven] })}\n`, { mode: 384 });
			renameSync(temp, this.persistPath);
		} catch (error) {
			this.log(`could not persist driven sessions: ${String(error)}`);
		}
	}
	/** Whether a session is routed to the MCP client. */
	isDriven(sessionId) {
		return this.driven.has(sessionId);
	}
	/** Listen on the host waterfalls (prepended, so this runs before the web forwarder). */
	attach(ctx) {
		ctx.on("approval/request", (request, next) => {
			const sessionId = request.agent?.session?.id;
			if (sessionId === void 0 || !this.driven.has(sessionId)) return next();
			return this.park(sessionId, request.signal, "cancelled", next, (id) => ({
				kind: "approval",
				id,
				sessionId,
				toolName: request.toolName,
				...request.callId === void 0 ? {} : { callId: request.callId },
				...request.reason === void 0 ? {} : { reason: request.reason },
				askedAt: (/* @__PURE__ */ new Date()).toISOString(),
				answerWith: APPROVAL_HINT
			}));
		}, { prepend: true });
		ctx.on("user-questions/request", (request, next) => {
			const sessionId = request.agent?.session?.id;
			if (sessionId === void 0 || !this.driven.has(sessionId)) return next();
			return this.park(sessionId, request.signal, void 0, next, (id) => ({
				kind: "question",
				id,
				sessionId,
				questions: request.questions,
				askedAt: (/* @__PURE__ */ new Date()).toISOString(),
				answerWith: request.questions.some((question) => question.id === "plan-review") ? PLAN_REVIEW_HINT : QUESTION_HINT
			}));
		}, { prepend: true });
	}
	park(sessionId, signal, onAbort, next, view) {
		return new Promise((resolve, reject) => {
			const id = randomUUID();
			const done = () => {
				clearTimeout(timer);
				signal?.removeEventListener("abort", aborted);
				this.parked.delete(id);
			};
			const aborted = () => {
				done();
				if (onAbort === void 0) reject(signal?.reason);
				else resolve(onAbort);
			};
			const timer = setTimeout(() => {
				done();
				this.log(`${view(id).kind} ${id} for ${sessionId} unanswered over MCP for ${this.fallbackSeconds}s — handed to the web UI`);
				next().then(resolve, reject);
			}, this.fallbackSeconds * 1e3);
			if (signal?.aborted === true) {
				aborted();
				return;
			}
			signal?.addEventListener("abort", aborted, { once: true });
			this.parked.set(id, {
				view: view(id),
				settle: (value) => {
					done();
					resolve(value);
				}
			});
			this.log(`${view(id).kind} ${id} parked for ${sessionId}`);
			for (const watcher of this.watchers) watcher(sessionId);
		});
	}
	/** Requests waiting for this session's MCP client. */
	pending(sessionId) {
		return [...this.parked.values()].map((entry) => entry.view).filter((view) => view.sessionId === sessionId);
	}
	/** Resolve when an interaction gets parked for the session (or the signal aborts). */
	whenPending(sessionId, signal) {
		if (this.pending(sessionId).length > 0 || signal.aborted) return Promise.resolve();
		return new Promise((resolve) => {
			const watcher = (id) => {
				if (id === sessionId) finish();
			};
			const finish = () => {
				this.watchers.delete(watcher);
				signal.removeEventListener("abort", finish);
				resolve();
			};
			this.watchers.add(watcher);
			signal.addEventListener("abort", finish, { once: true });
		});
	}
	/** @returns false when no such parked interaction exists for the session. */
	answerApproval(sessionId, id, allow) {
		const entry = this.parked.get(id);
		if (entry === void 0 || entry.view.sessionId !== sessionId || entry.view.kind !== "approval") return false;
		entry.settle(allow ? "allowed-once" : "rejected");
		return true;
	}
	/** @returns false when no such parked question exists for the session. */
	answerQuestion(sessionId, id, answers) {
		const entry = this.parked.get(id);
		if (entry === void 0 || entry.view.sessionId !== sessionId || entry.view.kind !== "question") return false;
		entry.settle({ answers });
		return true;
	}
};
// src/store.ts
/**
* Durable store for tokens minted at runtime (admin `issue_project_token` /
* `create_project`). Only SHA-256 digests are kept, in a 0600 JSON file under
* the DSH home; configured tokens (cordis.patch.yml) are never written here.
* @module dsh-mcp-workspace/store
*/
/** Default store path: `$DSH_HOME/mcp-workspace/tokens.json` (DSH_HOME defaults to ~/.dsh). */
function defaultStorePath() {
	return join(process.env.DSH_HOME ?? join(homedir(), ".dsh"), "mcp-workspace", "tokens.json");
}
/** Token digest as lowercase hex. */
function digestHex(token) {
	return createHash("sha256").update(token).digest("hex");
}
/** File-backed token store; every mutation rewrites the file atomically. */
var TokenStore = class {
	path;
	tokens;
	constructor(path) {
		this.path = path;
		try {
			const parsed = JSON.parse(readFileSync(path, "utf8"));
			this.tokens = Array.isArray(parsed.tokens) ? parsed.tokens : [];
		} catch {
			this.tokens = [];
		}
	}
	list() {
		return this.tokens;
	}
	/**
	* Mint a token for one Workspace. The clear token is returned once and never stored.
	* @returns the clear token and its stored record.
	*/
	issue(workspaceId, label) {
		const token = `dshmcp_${randomBytes(24).toString("hex")}`;
		const record = {
			id: randomUUID(),
			workspaceId,
			label,
			sha256: digestHex(token),
			createdAt: (/* @__PURE__ */ new Date()).toISOString()
		};
		this.tokens = [...this.tokens, record];
		this.save();
		return {
			token,
			record
		};
	}
	/** @returns whether a token with this id existed. */
	revoke(id) {
		const before = this.tokens.length;
		this.tokens = this.tokens.filter((token) => token.id !== id);
		if (this.tokens.length === before) return false;
		this.save();
		return true;
	}
	save() {
		mkdirSync(dirname(this.path), {
			recursive: true,
			mode: 448
		});
		const temp = `${this.path}.${process.pid}.tmp`;
		writeFileSync(temp, `${JSON.stringify({ tokens: this.tokens }, null, 2)}\n`, { mode: 384 });
		renameSync(temp, this.path);
	}
};
// src/index.ts
/**
* dsh-mcp-workspace — expose each DSH Workspace (project) as an MCP server
* (Streamable HTTP) at `<pathPrefix>/<workspaceId>`, plus an admin endpoint
* at `<pathPrefix>/_admin` to create projects and mint their tokens. A client
* presenting a project's token can list, create, prompt, steer, read, cancel
* and configure that project's sessions; nothing outside it is reachable.
*
* Purely additive host plugin: one prefix route on the existing web server
* (`auth: 'anonymous'` so the harness's browser auth does not apply — this
* plugin checks its own bearer tokens instead; the web server's Host/Origin
* fence still runs first), and in-process calls to host services. No harness
* source changes. A function plugin — named `name`/`inject`/`Config`/`apply`.
* @module dsh-mcp-workspace
*/
/** Loader plugin name. */
const name = "dsh-mcp-workspace";
/** Services required before the route can serve (optional ones are looked up on use). */
const inject = [
	"webServer",
	"workspaceRegistry",
	"sessionController"
];
const ADMIN = "_admin";
function digest(text) {
	return createHash("sha256").update(text).digest();
}
function matches(token, hex) {
	const expected = Buffer.from(hex, "hex");
	return expected.length === token.length && timingSafeEqual(token, expected);
}
function reject(res, status, message) {
	res.statusCode = status;
	res.setHeader("Content-Type", "application/json; charset=utf-8");
	res.setHeader("Cache-Control", "no-store");
	if (status === 401) res.setHeader("WWW-Authenticate", "Bearer realm=\"dsh-mcp-workspace\"");
	res.end(JSON.stringify({
		jsonrpc: "2.0",
		error: {
			code: -32001,
			message
		},
		id: null
	}));
}
/**
* Mount the MCP routes.
* @param ctx - plugin context carrying the injected host services.
* @param config - validated endpoint list, admin token and wait bounds.
*/
function apply(ctx, config) {
	const logger = ctx.logger?.("mcp-workspace");
	const log = (message) => {
		logger ? logger.info(message) : console.log(`[mcp-workspace] ${message}`);
	};
	const extensions = new McpWorkspaceExtensionRegistry();
	ctx.effect(() => ctx.provide("mcpWorkspaceExtensions", extensions), "mcp-workspace: extension registry");
	const prefix = config.pathPrefix.replace(/\/+$/, "");
	const host = new Host(ctx);
	const storePath = config.tokenStorePath ?? defaultStorePath();
	const store = new TokenStore(storePath);
	const broker = new InteractionBroker(config.interactionFallbackSeconds, (message) => log(`[interaction] ${message}`), join(dirname(storePath), "driven-sessions.json"));
	broker.attach(ctx);
	const resolveId = (ref) => {
		if (ctx.workspaceRegistry.get(ref) !== void 0) return ref;
		const matches = ctx.workspaceRegistry.list().filter((workspace) => host.workspacePath(workspace) === ref);
		return matches.length === 1 ? matches[0]?.id : void 0;
	};
	const isAdmin = (token) => config.adminTokenSha256 !== void 0 && matches(token, config.adminTokenSha256);
	const projectAllows = (workspaceId, token) => isAdmin(token) || config.endpoints.some((endpoint) => resolveId(endpoint.workspace) === workspaceId && matches(token, endpoint.tokenSha256)) || store.list().some((stored) => stored.workspaceId === workspaceId && matches(token, stored.sha256));
	const handlers = /* @__PURE__ */ new Map();
	const nodeHandler = (key, factory) => {
		let handler = handlers.get(key);
		if (handler === void 0) {
			const node = toNodeHandler(createMcpHandler(factory));
			handler = (req, res) => node(req, res);
			handlers.set(key, handler);
		}
		return handler;
	};
	const projectDeps = (workspaceId) => ({
		workspaceId,
		host,
		broker,
		defaultPermission: config.defaultPermission,
		defaultWaitSeconds: config.defaultWaitSeconds,
		maxWaitSeconds: config.maxWaitSeconds,
		log: (message) => log(`[${workspaceId.slice(0, 8)}] ${message}`)
	});
	const projectHandler = (workspaceId) => nodeHandler(workspaceId, () => createWorkspaceServer(projectDeps(workspaceId)));
	ctx.effect(() => ctx.webServer.register({
		kind: "prefix",
		path: prefix,
		auth: "anonymous",
		handler: async (req, res) => {
			const url = new URL(req.url ?? "/", "http://dsh.internal");
			const target = url.pathname.slice(prefix.length + 1).split("/")[0] ?? "";
			const header = String(req.headers.authorization ?? "");
			const bearer = /^Bearer\s+(.+)$/i.exec(header)?.[1]?.trim();
			const token = bearer === void 0 ? void 0 : digest(bearer);
			if (target === ADMIN) {
				if (config.adminTokenSha256 === void 0) {
					reject(res, 404, "admin endpoint is not enabled");
					return;
				}
				if (token === void 0 || !isAdmin(token)) {
					log(`rejected admin request from ${req.socket.remoteAddress}`);
					reject(res, 401, "missing or invalid admin token");
					return;
				}
				const origin = config.publicOrigin ?? `http://${req.headers.host ?? "localhost"}`;
				await nodeHandler(ADMIN, () => createAdminServer({
					host,
					store,
					projectRoots: config.projectRoots,
					extensions,
					remoteProjects: ctx.get?.("mcpRemoteProjects"),
					endpointBase: (workspaceId) => `${origin.replace(/\/+$/, "")}${prefix}/${workspaceId}`,
					projectDeps,
					log: (message) => log(`[admin] ${message}`)
				}))(req, res);
				return;
			}
			if (target === "" || ctx.workspaceRegistry.get(target) === void 0) {
				reject(res, 404, "unknown MCP project endpoint");
				return;
			}
			if (token === void 0 || !projectAllows(target, token)) {
				log(`rejected ${req.method} ${url.pathname} from ${req.socket.remoteAddress}: bad or missing token`);
				reject(res, 401, "missing or invalid bearer token for this project");
				return;
			}
			await projectHandler(target)(req, res);
		}
	}), "mcp-workspace: route");
	log(`serving project endpoints under ${prefix}/<workspaceId>${config.adminTokenSha256 ? ` and ${prefix}/${ADMIN}` : ""}`);
}
export { Config, McpWorkspaceExtensionRegistry, apply, inject, name };

import { createRequire } from "node:module";
import z from "@deepseek-ai/schemastery";
import { existsSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import { LlmAdapter, LlmError, ReasoningEffortId, resolveRetryPolicy } from "@deepseek-ai/dsh-llm";
import { query, resolveSettings } from "@anthropic-ai/claude-agent-sdk";
import { pathToFileURL } from "node:url";
import { homedir } from "node:os";
import { createInterface } from "node:readline";
// src/records.ts
/**
* Durable activity records: how a native agent's own work (tool runs, narration,
* thinking) reaches the DSH session log without entering model history.
*
* Records are ignorable plugin records (`appendPluginRecord`), so the harness
* never executes or replays them as tool calls; the client half folds them into
* Chat cards. The shape here is the wire contract with `client.js`.
*/
/** Plugin record type, under this package's own name as the session format requires. */
const RECORD_TYPE = "plugin:agents-plugin-dsh/activity";
const DEFAULT_CLIP_LIMITS = {
	outputChars: 16e3,
	diffChars: 24e3,
	inputChars: 4e3
};
/**
* Keep the head and tail of a long text: build and test logs put the useful
* part at both ends.
*/
function clip(text, max) {
	if (text.length <= max) return text;
	const head = Math.floor(max * .6);
	const tail = max - head;
	return `${text.slice(0, head)}\n… [${text.length - max} characters omitted] …\n${text.slice(text.length - tail)}`;
}
function stringField$1(input, key) {
	const value = input[key];
	return typeof value === "string" && value.length > 0 ? value : void 0;
}
function firstLine$1(text, max = 120) {
	const line = text.split(/\r?\n/, 1)[0] ?? "";
	return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}
function inputJson$1(input, limits) {
	let json;
	try {
		json = JSON.stringify(input, null, 2);
	} catch {
		json = String(input);
	}
	return clip(json, limits.inputChars);
}
/**
* Map a Claude Code tool call to the card that presents it.
* @param tool - native tool name (`Bash`, `Edit`, `mcp__server__tool`, ...).
* @param input - the tool's input object as the model produced it.
* @param limits - clip limits for embedded text.
*/
function presentClaudeTool(tool, input, limits = DEFAULT_CLIP_LIMITS) {
	const path = stringField$1(input, "file_path") ?? stringField$1(input, "notebook_path") ?? stringField$1(input, "path");
	switch (tool) {
		case "Bash":
		case "PowerShell": {
			const command = stringField$1(input, "command") ?? "";
			return {
				card: "terminal",
				title: stringField$1(input, "description") ?? `${tool} · ${firstLine$1(command)}`,
				command: clip(command, limits.inputChars)
			};
		}
		case "Edit":
			if (path === void 0) break;
			return {
				card: "diff",
				title: `Edit · ${path}`,
				path,
				diffs: [{
					path,
					oldText: clip(stringField$1(input, "old_string") ?? "", limits.diffChars),
					newText: clip(stringField$1(input, "new_string") ?? "", limits.diffChars)
				}]
			};
		case "MultiEdit": {
			if (path === void 0 || !Array.isArray(input.edits)) break;
			const diffs = input.edits.flatMap((edit) => {
				if (edit === null || typeof edit !== "object") return [];
				const record = edit;
				return [{
					path,
					oldText: clip(typeof record.old_string === "string" ? record.old_string : "", limits.diffChars),
					newText: clip(typeof record.new_string === "string" ? record.new_string : "", limits.diffChars)
				}];
			});
			return {
				card: "diff",
				title: `Edit · ${path} (${diffs.length})`,
				path,
				diffs
			};
		}
		case "Write":
			if (path === void 0) break;
			return {
				card: "diff",
				title: `Write · ${path}`,
				path,
				diffs: [{
					path,
					oldText: null,
					newText: clip(stringField$1(input, "content") ?? "", limits.diffChars)
				}]
			};
		case "Read":
			if (path === void 0) break;
			return {
				card: "read",
				title: `Read · ${path}`,
				path
			};
		case "Grep":
		case "Glob": return {
			card: "generic",
			title: `${tool} · ${firstLine$1(stringField$1(input, "pattern") ?? "")}`,
			input: inputJson$1(input, limits)
		};
		case "WebFetch": return {
			card: "generic",
			title: `WebFetch · ${stringField$1(input, "url") ?? ""}`,
			input: inputJson$1(input, limits)
		};
		case "WebSearch": return {
			card: "generic",
			title: `WebSearch · ${stringField$1(input, "query") ?? ""}`,
			input: inputJson$1(input, limits)
		};
		case "Task":
		case "Agent": return {
			card: "generic",
			title: `${tool} · ${stringField$1(input, "description") ?? stringField$1(input, "subagent_type") ?? ""}`,
			input: inputJson$1(input, limits)
		};
		case "TodoWrite": {
			const lines = (Array.isArray(input.todos) ? input.todos : []).flatMap((todo) => {
				if (todo === null || typeof todo !== "object") return [];
				const record = todo;
				return [`${record.status === "completed" ? "[x]" : record.status === "in_progress" ? "[~]" : "[ ]"} ${typeof record.content === "string" ? record.content : ""}`];
			});
			return {
				card: "generic",
				title: `Todos · ${lines.length}`,
				input: lines.join("\n")
			};
		}
	}
	const mcp = /^mcp__(.+?)__(.+)$/.exec(tool);
	const title = mcp === null ? tool : `${mcp[1]} · ${mcp[2]}`;
	return {
		card: "generic",
		title: path === void 0 ? title : `${title} · ${path}`,
		...path === void 0 ? {} : { path },
		input: inputJson$1(input, limits)
	};
}
/**
* Flatten an Anthropic `tool_result` content value to display text.
* @param content - string or block array from the tool_result block.
*/
function toolResultText(content) {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content.map((block) => {
		if (block === null || typeof block !== "object") return "";
		const record = block;
		if (record.type === "text" && typeof record.text === "string") return record.text;
		if (record.type === "image") return "[image]";
		return "";
	}).filter((text) => text.length > 0).join("\n");
}
/**
* Find tool runs a crashed process left open in a session log.
* @param records - this plugin's records in log order.
* @returns ids of starts that never received an end.
*/
function openToolIds(records) {
	const open = /* @__PURE__ */ new Set();
	for (const record of records) if (record.phase === "start" && record.kind === "tool") open.add(record.id);
	else if (record.phase === "end") open.delete(record.id);
	return [...open];
}
/**
* Collect the "always allow" rules granted for one agent in a session.
* @param records - this plugin's records in log order.
*/
function grantedRules(records, agent) {
	const rules = /* @__PURE__ */ new Set();
	for (const record of records) if (record.phase === "start" && record.kind === "grant" && record.agent === agent) for (const rule of record.rules) rules.add(rule);
	return [...rules];
}
/**
* Collect the agent sessions runs reported in a session log.
* @param records - this plugin's records in log order.
*/
function sessionRecords(records, agent) {
	return records.filter((record) => {
		if (record.phase !== "start" || record.kind !== "session" || record.agent !== agent) return false;
		return typeof record.session === "string" && typeof record.cwd === "string" && Array.isArray(record.consumed);
	});
}
/** Narrow an untrusted record payload read back from the log. */
function asActivityRecord(data) {
	if (data === null || typeof data !== "object") return void 0;
	const record = data;
	if (record.v !== 1 || typeof record.id !== "string") return void 0;
	if (record.phase !== "start" && record.phase !== "end" && record.phase !== "delta") return void 0;
	return record;
}
// src/host.ts
/**
* Access to host-owned DSH services that an external plugin cannot import.
*
* `appendPluginRecord` only works with the host's own `@deepseek-ai/dsh-session`
* module instance (it reaches a private field of the host's Session class), so a
* copy installed next to this plugin would fail. The host module is resolved from
* the running harness entry instead, and its identity is checked against a live
* Session before the first write.
*/
/** DSH approval policy for a session; `never` rejects every ask without prompting. */
function approvalPolicy(services, session) {
	const service = services.approval;
	try {
		return service.effectivePolicy?.call(services.approval, session) === "never" ? "never" : "ask";
	} catch {
		return "ask";
	}
}
/** The session's current access mode: the newest `sandbox/mode` event, inherited events included. */
function accessModeOf(session) {
	for (let seq = session.seq - 1; seq >= 0; seq -= 1) {
		const event = session.eventAt(seq);
		if (event?.type !== "sandbox/mode") continue;
		const mode = event.data?.mode;
		if (mode === "read-only" || mode === "workspace-write" || mode === "danger-full-access") return mode;
		return;
	}
}
let sessionModule;
function isSessionModule(value) {
	if (value === null || typeof value !== "object") return false;
	const module = value;
	return typeof module.appendPluginRecord === "function" && typeof module.pluginRecordOf === "function" && typeof module.Session === "function";
}
async function loadSessionModule() {
	const spec = "@deepseek-ai/dsh-session";
	const resources = process.resourcesPath;
	const bases = [process.argv[1], resources === void 0 ? void 0 : join(resources, "app.asar", "dsh", "package.json")].filter((base) => base !== void 0 && base.length > 0);
	const failures = [];
	for (const base of bases) try {
		const module = await import(pathToFileURL(createRequire(base).resolve(spec)).href);
		if (isSessionModule(module)) return module;
		failures.push(`${base}: missing appendPluginRecord`);
	} catch (error) {
		failures.push(`${base}: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`);
	}
	throw new Error(`agents-plugin-dsh: cannot resolve the host ${spec} (${failures.join(" | ")})`);
}
function hostSessionModule() {
	sessionModule ??= loadSessionModule();
	return sessionModule;
}
/** Writes this plugin's activity records into one live Session. */
var ActivityLog = class ActivityLog {
	module;
	session;
	constructor(module, session) {
		this.module = module;
		this.session = session;
	}
	/**
	* Bind to a live Session after proving the resolved module owns its class.
	* @throws when the host module cannot be resolved or belongs to another harness copy.
	*/
	static async open(session) {
		const module = await hostSessionModule();
		if (!(session instanceof module.Session)) throw new Error("agents-plugin-dsh: the resolved @deepseek-ai/dsh-session is not the host instance");
		return new ActivityLog(module, session);
	}
	append(record) {
		this.module.appendPluginRecord(this.session, RECORD_TYPE, record);
	}
	/** This plugin's records in log order, including ones written by earlier runs. */
	records() {
		const records = [];
		for (const event of this.session.ownEvents()) {
			const record = this.module.pluginRecordOf(event);
			if (record?.type !== "plugin:agents-plugin-dsh/activity") continue;
			const activity = asActivityRecord(record.data);
			if (activity !== void 0) records.push(activity);
		}
		return records;
	}
};
// src/recorder.ts
/** Run-scoped activity writer that guarantees every opened tool card is settled. */
/** A sink that keeps nothing, used when the host record API is unavailable. */
const NULL_SINK = {
	append: () => {},
	records: () => []
};
var ActivityRecorder = class {
	sink;
	agent;
	runId;
	onFailure;
	open = /* @__PURE__ */ new Set();
	notes = 0;
	recordedSession;
	failure;
	constructor(sink, agent, runId, onFailure = () => {}) {
		this.sink = sink;
		this.agent = agent;
		this.runId = runId;
		this.onFailure = onFailure;
	}
	/**
	* Settle tool runs a previous process left open (host crash, killed process).
	* @returns the number of runs closed.
	*/
	recoverInterrupted() {
		const ids = openToolIds(this.read());
		for (const id of ids) this.write({
			v: 1,
			id,
			phase: "end",
			status: "interrupted"
		});
		return ids.length;
	}
	/** Rules the user granted with "always allow" earlier in this session. */
	grants() {
		return grantedRules(this.read(), this.agent);
	}
	/** Agent sessions earlier runs in this DSH session reported, in log order. */
	sessions() {
		return sessionRecords(this.read(), this.agent);
	}
	/** Record the agent session this run writes to; repeating the same session writes nothing. */
	session(session, cwd, base, consumed, turn) {
		if (this.recordedSession === session) return;
		this.recordedSession = session;
		this.write({
			v: 1,
			id: this.nextId("session"),
			phase: "start",
			kind: "session",
			agent: this.agent,
			session,
			...turn === void 0 ? {} : { turn },
			cwd,
			base,
			consumed: [...consumed]
		});
	}
	grant(rules) {
		if (rules.length === 0) return;
		this.write({
			v: 1,
			id: this.nextId("grant"),
			phase: "start",
			kind: "grant",
			agent: this.agent,
			rules: [...rules]
		});
	}
	toolStart(id, tool, presentation, parent) {
		if (this.open.has(id)) return;
		this.open.add(id);
		this.write({
			v: 1,
			id,
			phase: "start",
			kind: "tool",
			agent: this.agent,
			tool,
			...presentation,
			...parent === void 0 ? {} : { parent }
		});
	}
	toolEnd(id, status, output) {
		if (!this.open.delete(id)) return;
		this.write({
			v: 1,
			id,
			phase: "end",
			status,
			...output === void 0 || output.length === 0 ? {} : { output }
		});
	}
	/** A complete note; blank text writes nothing. */
	note(kind, text, parent) {
		if (text.trim().length === 0) return;
		this.write({
			v: 1,
			id: this.nextId(kind),
			phase: "start",
			kind,
			agent: this.agent,
			text,
			...parent === void 0 ? {} : { parent }
		});
	}
	/** Open an empty note that grows through {@link noteDelta}. @returns its id. */
	streamNote() {
		const id = this.nextId("text");
		this.write({
			v: 1,
			id,
			phase: "start",
			kind: "text",
			agent: this.agent,
			text: ""
		});
		return id;
	}
	noteDelta(id, text) {
		if (text.length > 0) this.write({
			v: 1,
			id,
			phase: "delta",
			text
		});
	}
	/** Hide a streamed note whose text became the assistant answer. */
	supersede(id) {
		this.write({
			v: 1,
			id,
			phase: "end",
			status: "superseded"
		});
	}
	/** Close every still-open tool run; called on every terminal path. */
	settleAll(status) {
		for (const id of [...this.open]) this.toolEnd(id, status);
	}
	get openCount() {
		return this.open.size;
	}
	nextId(kind) {
		this.notes += 1;
		return `${this.runId}:${kind}:${this.notes}`;
	}
	read() {
		try {
			return this.sink.records();
		} catch (error) {
			this.report(error);
			return [];
		}
	}
	/**
	* Records are presentation only: a failed write is reported once and must not
	* abort agent work that is already changing files.
	*/
	write(record) {
		try {
			this.sink.append(record);
		} catch (error) {
			this.report(error);
		}
	}
	report(error) {
		if (this.failure !== void 0) return;
		this.failure = error;
		this.onFailure(error);
	}
};
// src/interaction.ts
/** Configured policies that pin the decision mode instead of following DSH. */
const FIXED_ACCESS = {
	"follow-dsh": void 0,
	ask: "ask",
	acceptEdits: "workspace-write",
	bypassPermissions: "danger-full-access"
};
/** Live access mode and approval policy of one session under a configured policy. */
function permissionContext(host, session, cwd, policy) {
	const fixed = FIXED_ACCESS[policy];
	return {
		cwd,
		accessMode: () => fixed ?? accessModeOf(session) ?? "workspace-write",
		approvalPolicy: () => approvalPolicy(host, session)
	};
}
/** Labels of the approval question; they double as answer values. */
const APPROVAL_LABELS = {
	once: "允许一次",
	always: "本会话始终允许",
	reject: "拒绝"
};
/** Map a DSH question answer to a decision. Free text is a rejection with feedback. */
function decisionFromAnswer(selected, custom) {
	const choice = selected[0];
	if (choice === APPROVAL_LABELS.once) return { kind: "once" };
	if (choice === APPROVAL_LABELS.always) return { kind: "always" };
	const feedback = custom?.trim();
	return feedback === void 0 || feedback.length === 0 ? { kind: "reject" } : {
		kind: "reject",
		feedback
	};
}
/** Answer text for one question: selected labels, then any free text. */
function answerText(selected, custom) {
	const parts = [...selected];
	const text = custom?.trim();
	if (text !== void 0 && text.length > 0) parts.push(text);
	return parts.length === 0 ? "(skipped)" : parts.join(", ");
}
/**
* Reach the user through the DSH question card; fall back to the approval panel
* where no question answerer exists.
* @param subject - agent name shown on the cards.
*/
function createPrompter(host, agent, turnSignal, subject) {
	const questions = host.userQuestions;
	const approval = host.approval;
	return {
		approve: async ({ heading, detail, alwaysRules, signal }) => {
			const combined = AbortSignal.any([signal, turnSignal]);
			if (agent === void 0) return { kind: "unavailable" };
			try {
				const item = (await questions.ask({
					agent,
					signal: combined,
					questions: [{
						id: "permission",
						question: heading,
						detail,
						header: subject,
						options: [
							{ label: APPROVAL_LABELS.once },
							{
								label: APPROVAL_LABELS.always,
								description: alwaysRules.join("\n")
							},
							{ label: APPROVAL_LABELS.reject }
						],
						intent: {
							kind: "approval",
							approve: APPROVAL_LABELS.once,
							reject: APPROVAL_LABELS.reject,
							always: APPROVAL_LABELS.always,
							subject: { name: subject }
						}
					}]
				})).answers[0];
				return decisionFromAnswer(item?.selected ?? [], item?.custom);
			} catch (error) {
				const code = error?.code;
				if (combined.aborted || code === "ASK_ABORTED" || code === "ASK_CANCELLED") return { kind: "cancelled" };
				const outcome = await approval.request({
					agent,
					toolName: subject,
					reason: `${heading}\n${detail}`,
					signal: combined
				});
				if (outcome === "allowed-once") return { kind: "once" };
				return outcome === "rejected" ? { kind: "reject" } : { kind: outcome };
			}
		},
		ask: async (items, signal) => {
			if (agent === void 0) return "unavailable";
			const combined = AbortSignal.any([signal, turnSignal]);
			try {
				const answer = await questions.ask({
					agent,
					signal: combined,
					questions: items.map((item, index) => ({
						id: `q${index}`,
						question: item.question,
						...item.header === void 0 ? {} : { header: item.header },
						...item.options === void 0 ? {} : { options: item.options.map((option) => ({
							label: option.label,
							...option.description === void 0 ? {} : { description: option.description }
						})) },
						...item.multiSelect === void 0 ? {} : { multiSelect: item.multiSelect }
					}))
				});
				const answers = {};
				items.forEach((item, index) => {
					const reply = answer.answers.find((candidate) => candidate.id === `q${index}`);
					answers[item.question] = answerText(reply?.selected ?? [], reply?.custom);
				});
				return answers;
			} catch {
				return combined.aborted ? "cancelled" : "unavailable";
			}
		}
	};
}
/**
* Call `onSteer` when the user sends a message for the next step of this agent
* while its turn runs. Harness-injected context does not interrupt.
* @returns the disposer.
*/
function watchSteering(ctx, agent, onSteer) {
	if (agent === void 0) return () => {};
	return ctx.on.bind(ctx)("agent/inbox/inserted", ({ agent: target, message }) => {
		if (target !== agent) return;
		if (message.source?.kind !== void 0 && message.source.kind !== "user") return;
		if (!(agent.inbox?.nextStep ?? []).some((pending) => pending.id === message.id)) return;
		onSteer();
	});
}
/** Session-backed record sink, or a no-op one when the host record API is unavailable. */
async function activitySink(ctx, session) {
	try {
		return await ActivityLog.open(session);
	} catch (error) {
		ctx.logger("agents-plugin-dsh").warn("activity cards disabled: %s", error instanceof Error ? error.message : String(error));
		return NULL_SINK;
	}
}
/** The reply of a turn the user interrupted by sending a new message. */
const STEERED_ANSWER = "收到新消息，已暂停当前工作，接下来处理它。";
// src/claude/approval.ts
/**
* Claude Code permission prompts and questions, decided by DSH.
*
* The DSH composer's access mode governs the agent: read-only refuses file
* changes, workspace-write lets edits inside the workspace through and asks for
* everything else, full access asks for nothing. Anything left is asked through
* the DSH question card with once / always-for-this-session / reject.
*/
/** Tools that change files; the access mode decides them without asking. */
const EDIT_TOOLS = /* @__PURE__ */ new Set([
	"Edit",
	"MultiEdit",
	"Write",
	"NotebookEdit"
]);
function stringField(input, key) {
	const value = input[key];
	return typeof value === "string" && value.length > 0 ? value : void 0;
}
function clipLine(text, max = 400) {
	return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}
function targetPath(input) {
	return stringField(input, "file_path") ?? stringField(input, "notebook_path") ?? stringField(input, "path");
}
/** True when `path` resolves inside `root`. */
function insideWorkspace(root, path) {
	const relation = relative(resolve(root), resolve(root, path));
	return relation === "" || !relation.startsWith("..") && !isAbsolute(relation);
}
/**
* The prompt heading and detail. Prefers the CLI's own prompt sentence, then a
* tool-specific summary.
*/
function approvalReason(toolName, input, options) {
	const command = stringField(input, "command");
	const path = targetPath(input);
	const url = stringField(input, "url");
	const target = command !== void 0 ? `$ ${clipLine(command)}` : path ?? url;
	const heading = options.title !== void 0 && options.title.length > 0 ? options.title : stringField(input, "description") ?? `Claude Code · ${options.displayName ?? toolName}`;
	const lines = [heading];
	if (target !== void 0 && !heading.includes(target)) lines.push(target);
	if (options.decisionReason !== void 0 && options.decisionReason.length > 0) lines.push(options.decisionReason);
	return lines.join("\n");
}
/** `Tool(content)` permission-rule strings, the form `allowedTools` accepts. */
function ruleString(rule) {
	return rule.ruleContent === void 0 || rule.ruleContent.length === 0 ? rule.toolName : `${rule.toolName}(${rule.ruleContent})`;
}
/**
* The rules an "always allow" answer grants: the CLI's own suggestion when it
* offers one, else the narrowest rule that covers this exact call.
*/
function alwaysRules(toolName, input, suggestions) {
	const suggested = (suggestions ?? []).flatMap((update) => update.type === "addRules" && update.behavior === "allow" ? update.rules.map(ruleString) : []);
	if (suggested.length > 0) return [...new Set(suggested)];
	const command = stringField(input, "command");
	if ((toolName === "Bash" || toolName === "PowerShell") && command !== void 0) return [`${toolName}(${command})`];
	return [toolName];
}
/** Parse `Tool(content)` back into a CLI permission rule. */
function parseRule(rule) {
	const match = /^([^()]+)\((.*)\)$/s.exec(rule);
	return match === null ? { toolName: rule } : {
		toolName: match[1],
		ruleContent: match[2]
	};
}
/** What happens to one permission request before anyone is asked. */
function preDecision(toolName, input, context) {
	const path = targetPath(input);
	if (EDIT_TOOLS.has(toolName)) {
		if (context.mode === "read-only") return "deny-read-only";
		if (context.mode === "danger-full-access") return "allow";
		if (context.mode === "workspace-write" && path !== void 0 && insideWorkspace(context.cwd, path)) return "allow";
	} else if (context.mode === "danger-full-access") return "allow";
	return context.policy === "never" ? "deny-policy" : "ask";
}
function deny(message, toolUseID, interrupt = false) {
	return {
		behavior: "deny",
		message,
		toolUseID,
		...interrupt ? { interrupt: true } : {}
	};
}
/**
* Build the SDK `canUseTool` callback.
* @param prompter - reaches the user through DSH.
* @param context - live access mode and approval policy.
* @param denied - receives tool_use ids that did not run, so their cards settle as `denied`.
* @param onGrant - persists rules granted with "always allow".
*/
function createCanUseTool(prompter, context, denied, onGrant) {
	return async (toolName, input, options) => {
		const toolUseID = options.toolUseID;
		if (toolName === "AskUserQuestion") {
			const questions = Array.isArray(input.questions) ? input.questions : [];
			const answers = await prompter.ask(questions, options.signal).catch(() => "unavailable");
			if (answers === "cancelled") return deny("The user dismissed the question.", toolUseID, true);
			if (answers === "unavailable") return deny("Nobody is available to answer questions here; make a reasonable choice and state it.", toolUseID);
			return {
				behavior: "allow",
				updatedInput: {
					...input,
					answers
				},
				toolUseID
			};
		}
		switch (preDecision(toolName, input, {
			cwd: context.cwd,
			mode: context.accessMode(),
			policy: context.approvalPolicy()
		})) {
			case "allow": return {
				behavior: "allow",
				updatedInput: input,
				toolUseID
			};
			case "deny-read-only":
				denied.add(toolUseID);
				return deny("DeepSeek Harness is in read-only access mode, so files cannot be changed. Describe the change instead.", toolUseID);
			case "deny-policy":
				denied.add(toolUseID);
				return deny("DeepSeek Harness approval policy rejects actions that need permission in this session.", toolUseID);
		}
		const rules = alwaysRules(toolName, input, options.suggestions);
		const [heading, ...rest] = approvalReason(toolName, input, options).split("\n");
		let answer;
		try {
			answer = await prompter.approve({
				heading: heading ?? toolName,
				detail: rest.length > 0 ? rest.join("\n") : heading ?? toolName,
				alwaysRules: rules,
				signal: options.signal
			});
		} catch {
			answer = { kind: "unavailable" };
		}
		switch (answer.kind) {
			case "once": return {
				behavior: "allow",
				updatedInput: input,
				toolUseID
			};
			case "always":
				onGrant(rules);
				return {
					behavior: "allow",
					updatedInput: input,
					updatedPermissions: [{
						type: "addRules",
						rules: rules.map(parseRule),
						behavior: "allow",
						destination: "session"
					}],
					toolUseID
				};
			case "reject":
				denied.add(toolUseID);
				return deny(answer.feedback === void 0 ? "The user rejected this action in DeepSeek Harness." : `The user rejected this action and said: ${answer.feedback}`, toolUseID);
			case "cancelled":
				denied.add(toolUseID);
				return deny("The approval was cancelled; the turn is stopping.", toolUseID, true);
			case "unavailable":
				denied.add(toolUseID);
				return deny("No approver is available in DeepSeek Harness (for example a headless run), so this action was not run.", toolUseID);
		}
	};
}
// src/history.ts
/** Wrap a checkpoint in the envelope a `finish` chunk carries. */
function replayEnvelope(state) {
	return { response: state };
}
/** The checkpoint object inside a stored replay envelope, if any. */
function envelopeResponse(value) {
	if (value === null || typeof value !== "object") return void 0;
	const response = value.response;
	return response === null || typeof response !== "object" ? void 0 : response;
}
/**
* Find the newest assistant message that carries a usable checkpoint. Stopped or
* failed turns have none, so the search continues past them.
* @returns its index and checkpoint, or undefined when no turn here can be resumed.
*/
function latestCheckpoint(messages, provider, parse) {
	for (let index = messages.length - 1; index >= 0; index -= 1) {
		const message = messages[index];
		if (message?.role !== "assistant") continue;
		const source = message.source;
		if (source.kind !== "model" || source.provider !== provider) continue;
		const state = parse(source.replayState);
		if (state !== void 0) return {
			index,
			state
		};
	}
}
/** A user-authored message, as opposed to a harness-injected reminder or context. */
function isUserAuthored(message) {
	if (message.role !== "user") return false;
	const source = message.source;
	return source === void 0 || source.kind === "user";
}
function blockText(block) {
	switch (block.type) {
		case "text": return block.text;
		case "image": return "[earlier image omitted]";
		case "tool-call": return `[called tool ${block.name}]`;
		default: return "";
	}
}
function messageText(message) {
	return message.content.map((block) => blockText(block)).filter((text) => text.length > 0).join("\n");
}
function render(message) {
	switch (message.role) {
		case "user": return isUserAuthored(message) ? `User:\n${messageText(message)}` : void 0;
		case "assistant": {
			const text = message.content.filter((block) => block.type === "text" || block.type === "tool-call").map((block) => blockText(block)).join("\n");
			return text.length === 0 ? void 0 : `Assistant:\n${text}`;
		}
		case "tool": {
			const text = messageText(message);
			return `Tool result:\n${text.length > 2e3 ? `${text.slice(0, 2e3)}…` : text}`;
		}
		default: return;
	}
}
function messageId(message) {
	return typeof message.id === "string" ? message.id : void 0;
}
/**
* Follow runs the user stopped. A stopped run leaves no assistant message, so DSH
* still offers its input as new; when a run started from this exact checkpoint
* with exactly these first messages, its session already holds them and the work
* done on them. Only a turn that adds input continues it: with nothing new, the
* user is retrying, and the retry starts over from the checkpoint.
*/
function continueStopped(resume, fresh, cwd, stopped) {
	let state = resume;
	let rest = fresh;
	let continued = false;
	for (;;) {
		const base = state === void 0 ? null : stopped.key(state);
		const head = rest;
		const run = [...stopped.runs].reverse().find((candidate) => candidate.base === base && candidate.cwd === cwd && candidate.consumed.length > 0 && candidate.consumed.length < head.length && candidate.consumed.every((id, index) => messageId(head[index]) === id));
		if (run === void 0) break;
		state = stopped.resume(run);
		rest = rest.slice(run.consumed.length);
		continued = true;
	}
	return continued && state !== void 0 ? {
		resume: state,
		fresh: rest
	} : void 0;
}
/**
* Split DSH's request history into the new user input and the continuity source.
* @param messages - the request history DSH assembled for this step.
* @param provider - this route's provider id.
* @param cwd - the session working directory.
* @param parse - reads this route's checkpoint from a stored replay envelope.
* @param allowResume - false forces a handoff, used when the stored CLI session cannot be resumed.
* @param stopped - runs to continue when the user stopped them before they answered.
*/
function turnInput$1(messages, provider, cwd, parse, allowResume = true, stopped) {
	const checkpoint = latestCheckpoint(messages, provider, parse);
	let lastAssistant = -1;
	for (let index = messages.length - 1; index >= 0; index -= 1) if (messages[index]?.role === "assistant") {
		lastAssistant = index;
		break;
	}
	const resume = allowResume && checkpoint !== void 0 && checkpoint.state.cwd === cwd ? checkpoint : void 0;
	let fresh = messages.slice(lastAssistant + 1).filter(isUserAuthored);
	const continued = allowResume && stopped !== void 0 ? continueStopped(resume?.state, fresh, cwd, stopped) : void 0;
	if (continued !== void 0) fresh = [...continued.fresh];
	const images = [];
	const prompt = fresh.map((message) => message.content.map((block) => {
		const content = block;
		if (content.type !== "image") return blockText(content);
		if (content.offloaded === true) return "[image omitted]";
		images.push(content.attachment);
		return "";
	}).filter((text) => text.length > 0).join("\n")).filter((text) => text.length > 0).join("\n\n");
	const consumed = fresh.map(messageId).filter((id) => id !== void 0);
	if (continued !== void 0) {
		const offered = messages.slice(lastAssistant + 1).filter(isUserAuthored);
		const stoppedRequest = offered.slice(0, offered.length - continued.fresh.length).map(messageText).filter((text) => text.length > 0).join("\n\n");
		return {
			prompt,
			images,
			consumed,
			resume: continued.resume,
			stopped: true,
			...stoppedRequest.length === 0 ? {} : { stoppedRequest }
		};
	}
	const missing = messages.slice(resume === void 0 ? 0 : resume.index + 1, lastAssistant + 1).map(render).filter((text) => text !== void 0 && text.length > 0);
	return {
		prompt,
		images,
		consumed,
		...resume === void 0 ? {} : { resume: resume.state },
		...missing.length === 0 ? {} : { handoff: missing.join("\n\n") }
	};
}
/** Compose the CLI prompt, prefixing a handoff transcript when the session is new. */
function composePrompt(input) {
	const text = input.prompt.length > 0 ? input.prompt : "(continue)";
	const prompt = input.stopped === true ? [
		"[The user stopped your previous turn before you finished. The work above in this conversation is yours;",
		"anything that was running was stopped. If that work is missing, the turn was stopped before it began.",
		...input.stoppedRequest === void 0 ? [] : [
			"The stopped turn was asked:",
			"<stopped-request>",
			input.stoppedRequest,
			"</stopped-request>"
		],
		"]",
		"",
		text
	].join("\n") : input.resume?.steered === true && input.handoff === void 0 ? `[The user interrupted your previous work to send this message. Anything that was running was stopped.]\n\n${text}` : text;
	if (input.handoff === void 0) return prompt;
	return [
		"<previous-conversation>",
		input.resume === void 0 ? "The conversation so far happened before this session started (possibly with another model)." : "These exchanges happened after your last completed reply (a stopped turn or another model).",
		"Use it as context; it is not a new request.",
		"",
		input.handoff,
		"</previous-conversation>",
		"",
		prompt
	].join("\n");
}
/** Render a full history as one prompt for auxiliary single-shot requests (titles, summaries). */
function renderAuxiliary(messages) {
	const system = messages.filter((message) => message.role === "system").map(messageText).join("\n\n");
	const rest = messages.filter((message) => message.role !== "system");
	const last = rest.at(-1);
	if (rest.length === 1 && last !== void 0 && last.role === "user") return {
		...system.length > 0 ? { system } : {},
		prompt: messageText(last)
	};
	const prompt = rest.map((message) => {
		if (message.role === "user") return `User:\n${messageText(message)}`;
		return render(message);
	}).filter((text) => text !== void 0 && text.length > 0).join("\n\n");
	return {
		...system.length > 0 ? { system } : {},
		prompt
	};
}
// src/claude/history.ts
function replayOf(value) {
	const state = envelopeResponse(value);
	if (state === void 0) return void 0;
	if (state.kind !== "claude-code-agent" || state.version !== 1) return void 0;
	if (typeof state.claudeSessionId !== "string" || state.claudeSessionId.length === 0) return void 0;
	if (typeof state.cwd !== "string") return void 0;
	return {
		kind: "claude-code-agent",
		version: 1,
		claudeSessionId: state.claudeSessionId,
		cwd: state.cwd,
		...typeof state.assistantUuid === "string" && state.assistantUuid.length > 0 ? { assistantUuid: state.assistantUuid } : {},
		...state.steered === true ? { steered: true } : {}
	};
}
/** Identity of the point a run resumes from, recorded as a run's `base`. */
function replayKey(state) {
	return `${state.claudeSessionId}@${state.assistantUuid ?? ""}`;
}
/**
* Split DSH's request history into the new user input and the Claude session to resume.
* @param allowResume - false forces a handoff, used when the stored session cannot be resumed.
* @param runs - Claude sessions earlier runs reported, so a stopped run can be continued.
*/
function turnInput(messages, provider, cwd, allowResume = true, runs = []) {
	return turnInput$1(messages, provider, cwd, replayOf, allowResume, {
		runs,
		key: replayKey,
		resume: (run) => ({
			kind: "claude-code-agent",
			version: 1,
			claudeSessionId: run.session,
			cwd: run.cwd
		})
	});
}
// src/claude/relay.ts
/** Relay configuration resolution and child environment. */
function firstNonEmpty(...values) {
	for (const value of values) {
		const trimmed = value?.trim();
		if (trimmed !== void 0 && trimmed.length > 0) return trimmed;
	}
	return "";
}
/**
* Resolve the relay from plugin configuration, then the host environment, then
* the user's existing Claude Code settings.
*
* A user who already configured a relay in `~/.claude/settings.json` (or in
* their shell) therefore does not have to paste the URL and key again.
*/
function resolveRelay(sources) {
	const { config, processEnv, settingsEnv } = sources;
	return {
		baseUrl: firstNonEmpty(config.baseUrl, config.env.ANTHROPIC_BASE_URL, processEnv.ANTHROPIC_BASE_URL, settingsEnv.ANTHROPIC_BASE_URL),
		authToken: firstNonEmpty(config.authToken, config.env.ANTHROPIC_AUTH_TOKEN, processEnv.ANTHROPIC_AUTH_TOKEN, settingsEnv.ANTHROPIC_AUTH_TOKEN),
		apiKey: firstNonEmpty(config.apiKey, config.env.ANTHROPIC_API_KEY, processEnv.ANTHROPIC_API_KEY, settingsEnv.ANTHROPIC_API_KEY),
		env: {
			...settingsEnv,
			...config.env
		},
		discovery: config.discovery
	};
}
/** Validate that a usable relay configuration exists. */
function assertRelayConfig(relay) {
	if (relay.baseUrl.length === 0) throw new LlmError("agents-plugin-dsh: no relay base URL found. Set baseUrl in the plugin configuration, ANTHROPIC_BASE_URL in the environment, or env.ANTHROPIC_BASE_URL in ~/.claude/settings.json.", "AUTH");
	if (relay.authToken.length === 0 && relay.apiKey.length === 0) throw new LlmError("agents-plugin-dsh: no relay credential found. Set authToken/apiKey, or ANTHROPIC_AUTH_TOKEN/ANTHROPIC_API_KEY in the environment or ~/.claude/settings.json.", "AUTH");
}
/**
* Build the child environment the Claude CLI sees.
*
* The TypeScript SDK replaces the child environment instead of merging, so the
* caller always spreads this over `process.env`.
*
* Settings-derived env entries are applied first and the resolved relay values
* last: a user who configured a *different* relay in `~/.claude/settings.json`
* must not silently override the plugin's own configured endpoint.
*/
function relayEnvironment(relay, clientApp) {
	const { ANTHROPIC_BASE_URL: _baseUrl, ANTHROPIC_AUTH_TOKEN: _authToken, ANTHROPIC_API_KEY: _apiKey, ...extras } = relay.env;
	return {
		...extras,
		ANTHROPIC_BASE_URL: relay.baseUrl.replace(/\/+$/, ""),
		...relay.authToken.length > 0 ? { ANTHROPIC_AUTH_TOKEN: relay.authToken } : { ANTHROPIC_API_KEY: relay.apiKey },
		...relay.discovery ? { CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY: "1" } : {},
		CLAUDE_AGENT_SDK_CLIENT_APP: clientApp,
		ENABLE_CLAUDEAI_MCP_SERVERS: "false",
		CLAUDE_CODE_AUTO_CONNECT_IDE: "0",
		CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL: "1"
	};
}
// src/claude/settings.ts
/** Read the `env` block of the user's Claude Code settings. */
/**
* Return the user's Claude Code `env` settings (the same block `claude` reads
* from `~/.claude/settings.json`).
*
* Failures are non-fatal: a missing or malformed settings file simply means no
* fallback source, and the plugin reports the missing relay configuration when
* a request or catalog read actually needs it.
*
* @param resolve - injectable resolver for tests.
* @returns the settings `env` mapping, or an empty object.
*/
async function readUserSettingsEnv(resolve = resolveSettings) {
	try {
		const env = (await resolve({ settingSources: ["user"] })).effective.env;
		if (env === void 0 || env === null || typeof env !== "object") return {};
		const entries = {};
		for (const [key, value] of Object.entries(env)) if (typeof value === "string" && value.length > 0) entries[key] = value;
		return entries;
	} catch {
		return {};
	}
}
// src/claude/spawn.ts
var DshSpawnedProcess = class {
	handle;
	stdin;
	stdout;
	exitCodeValue = null;
	signalCodeValue = null;
	killedValue = false;
	settled = false;
	exitListeners = [];
	errorListeners = [];
	constructor(handle) {
		this.handle = handle;
		this.stdin = handle.stdin;
		this.stdout = handle.stdout;
		handle.done.then((outcome) => {
			this.exitCodeValue = outcome.exitCode;
			this.signalCodeValue = outcome.signal;
			this.emitExit();
		}, (error) => {
			for (const listener of this.errorListeners.splice(0)) try {
				listener(error instanceof Error ? error : new Error(String(error)));
			} catch {}
			this.emitExit();
		});
	}
	get killed() {
		return this.killedValue;
	}
	get exitCode() {
		return this.exitCodeValue;
	}
	get signalCode() {
		return this.signalCodeValue;
	}
	kill() {
		this.killedValue = true;
		this.handle.terminate();
		return true;
	}
	on(event, listener) {
		if (event === "exit") this.exitListeners.push(listener);
		else this.errorListeners.push(listener);
	}
	addListener(event, listener) {
		this.on(event, listener);
	}
	off(event, listener) {
		const list = event === "exit" ? this.exitListeners : this.errorListeners;
		const index = list.indexOf(listener);
		if (index >= 0) list.splice(index, 1);
	}
	removeListener(event, listener) {
		this.off(event, listener);
	}
	once(event, listener) {
		const wrapped = (...args) => {
			this.off(event, wrapped);
			listener(...args);
		};
		this.on(event, wrapped);
	}
	emitExit() {
		if (this.settled) return;
		this.settled = true;
		for (const listener of this.exitListeners.splice(0)) try {
			listener(this.exitCodeValue, this.signalCodeValue);
		} catch {}
	}
};
/**
* Build the SDK spawn function backed by the DSH managed-subprocess service.
*
* @param ctx - host context providing `subprocess`.
* @param turnSignal - the DSH turn signal; passing it lets DSH terminate the
*   process range immediately on abort instead of waiting for the SDK's
*   graceful shutdown (~9s in practice).
* @param config - grace period and stderr cap.
* @returns a `spawnClaudeCodeProcess` function plus a terminate handle.
*/
function createSubprocessSpawner(ctx, turnSignal, config) {
	const handles = [];
	return {
		spawn: (options) => {
			const handle = ctx.subprocess.spawn({
				argv: [options.command, ...options.args],
				cwd: options.cwd ?? process.cwd(),
				stdio: {
					stdin: "pipe",
					stdout: "pipe",
					stderr: { maxBytes: config.stderrMaxBytes }
				},
				graceMs: config.graceMs,
				...turnSignal === void 0 ? {} : { signal: turnSignal },
				env: options.env
			});
			handles.push(handle);
			return new DshSpawnedProcess(handle);
		},
		terminate: () => {
			for (const handle of handles.splice(0)) try {
				handle.terminate();
			} catch {}
		}
	};
}
// src/claude/translate.ts
function toTokenUsage(usage) {
	if (usage === null || typeof usage !== "object") return void 0;
	const record = usage;
	const count = (field) => {
		const value = record[field];
		return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : void 0;
	};
	const cacheRead = count("cache_read_input_tokens");
	const cacheWrite = count("cache_creation_input_tokens");
	return {
		inputTokens: count("input_tokens") ?? 0,
		outputTokens: count("output_tokens") ?? 0,
		...cacheRead === void 0 ? {} : { cacheReadTokens: cacheRead },
		...cacheWrite === void 0 ? {} : { cacheWriteTokens: cacheWrite }
	};
}
function blocksOf(message) {
	if (message === null || typeof message !== "object") return [];
	const content = message.content;
	return Array.isArray(content) ? content : [];
}
/** Minimum spacing between streamed note deltas, so the log grows by chunks, not tokens. */
const DELTA_FLUSH_MS$1 = 250;
const DELTA_FLUSH_CHARS$1 = 600;
var ClaudeRunTranslator = class {
	recorder;
	denied;
	limits;
	now;
	pendingText = [];
	/** Streamed top-level notes since the last tool call; the final ones become the answer. */
	trailingNotes = [];
	streaming;
	streamed = false;
	interrupted = false;
	lastCallUsage;
	sessionId;
	assistantUuid;
	outcome;
	constructor(recorder, denied, limits = DEFAULT_CLIP_LIMITS, now = Date.now) {
		this.recorder = recorder;
		this.denied = denied;
		this.limits = limits;
		this.now = now;
	}
	/** True once the model produced output; a resume failure after that cannot be retried silently. */
	get started() {
		return this.streamed || this.assistantUuid !== void 0;
	}
	get result() {
		return this.outcome;
	}
	/** From now on, failing tool results are the interruption itself, not tool errors. */
	interrupting() {
		this.interrupted = true;
	}
	/** What the run produced so far, for a turn the user interrupted to steer. */
	partial() {
		this.flushStream();
		return this.outcome ?? {
			answer: "",
			sessionId: this.sessionId,
			assistantUuid: this.assistantUuid,
			usage: void 0,
			error: void 0
		};
	}
	handle(message) {
		switch (message.type) {
			case "system":
				if (message.subtype === "init") this.sessionId = message.session_id;
				return;
			case "stream_event":
				if (message.parent_tool_use_id === null) this.streamEvent(message.event);
				return;
			case "assistant":
				this.assistant(message.message, message.parent_tool_use_id, message.uuid);
				return;
			case "user":
				this.toolResults(message.message);
				return;
			case "result":
				this.finish(message);
				return;
			default: return;
		}
	}
	/** Stream top-level answer text live into a note as it is generated. */
	streamEvent(event) {
		if (event === null || typeof event !== "object") return;
		const record = event;
		switch (record.type) {
			case "content_block_start":
				if (record.content_block?.type !== "text") return;
				this.streamed = true;
				this.streaming = {
					id: this.recorder.streamNote(),
					pending: "",
					lastFlush: this.now()
				};
				return;
			case "content_block_delta": {
				const note = this.streaming;
				if (note === void 0 || record.delta?.type !== "text_delta" || typeof record.delta.text !== "string") return;
				note.pending += record.delta.text;
				if (this.now() - note.lastFlush >= DELTA_FLUSH_MS$1 || note.pending.length >= DELTA_FLUSH_CHARS$1) this.flushStream();
				return;
			}
			case "content_block_stop": {
				const note = this.streaming;
				if (note === void 0) return;
				this.flushStream();
				this.trailingNotes.push(note.id);
				this.streaming = void 0;
				return;
			}
			default: return;
		}
	}
	flushStream() {
		const note = this.streaming;
		if (note === void 0 || note.pending.length === 0) return;
		this.recorder.noteDelta(note.id, note.pending);
		note.pending = "";
		note.lastFlush = this.now();
	}
	assistant(message, parent, uuid) {
		const nested = parent !== null;
		if (!nested) {
			this.assistantUuid = uuid;
			const usage = message?.usage;
			if (usage !== void 0 && usage !== null) this.lastCallUsage = usage;
		}
		for (const block of blocksOf(message)) switch (block.type) {
			case "text":
				if (typeof block.text !== "string") break;
				if (nested) this.recorder.note("text", clip(block.text, this.limits.outputChars), parent);
				else this.pendingText.push(block.text);
				break;
			case "thinking":
				if (typeof block.thinking === "string") this.recorder.note("thinking", clip(block.thinking, this.limits.outputChars), parent ?? void 0);
				break;
			case "tool_use": {
				if (typeof block.id !== "string" || typeof block.name !== "string") break;
				if (!nested) this.flushNarration();
				const input = block.input !== null && typeof block.input === "object" ? block.input : {};
				this.recorder.toolStart(block.id, block.name, presentClaudeTool(block.name, input, this.limits), parent ?? void 0);
				break;
			}
		}
	}
	toolResults(message) {
		for (const block of blocksOf(message)) {
			if (block.type !== "tool_result" || typeof block.tool_use_id !== "string") continue;
			const output = clip(toolResultText(block.content), this.limits.outputChars);
			const status = this.denied.has(block.tool_use_id) ? "denied" : block.is_error === true ? this.interrupted ? "interrupted" : "error" : "ok";
			this.recorder.toolEnd(block.tool_use_id, status, output);
		}
	}
	/** Text before a tool call is narration: streamed notes stay, unstreamed text becomes notes now. */
	flushNarration() {
		if (!this.streamed) for (const text of this.pendingText) this.recorder.note("text", clip(text, this.limits.outputChars));
		this.pendingText = [];
		this.trailingNotes = [];
	}
	finish(message) {
		this.flushStream();
		const buffered = this.pendingText.join("\n\n").trim();
		const success = message.subtype === "success" && message.is_error !== true;
		if (success) for (const id of this.trailingNotes) this.recorder.supersede(id);
		const reported = message.subtype === "success" && typeof message.result === "string" ? message.result.trim() : "";
		const errors = "errors" in message && Array.isArray(message.errors) ? message.errors.join("; ") : "";
		this.outcome = {
			answer: success ? buffered.length > 0 ? buffered : reported : buffered,
			sessionId: message.session_id ?? this.sessionId,
			assistantUuid: this.assistantUuid,
			usage: contextUsage(this.lastCallUsage, message.usage),
			error: success ? void 0 : reported || errors || message.subtype
		};
	}
};
/**
* Usage DSH can treat as context fill. DSH anchors context pressure on the latest
* call's input tokens, but a Claude turn makes many API calls and the result sums
* them, which would overstate the context and trigger needless DSH compaction.
* Input-side counts come from the turn's last top-level call (the context the
* session holds now); output counts the whole turn.
* @param lastCall - `usage` of the last top-level assistant API call.
* @param total - summed `usage` from the result message.
*/
function contextUsage(lastCall, total) {
	const turn = toTokenUsage(total);
	const last = toTokenUsage(lastCall);
	if (last === void 0) return turn;
	return {
		...last,
		outputTokens: turn?.outputTokens ?? last.outputTokens
	};
}
// src/claude/adapter.ts
/**
* Native Claude Code route: one DSH model step runs one complete Claude Code
* turn with its own tools, approvals bridged to DSH, and its tool activity
* recorded as Chat cards. The DSH assistant message carries only the final answer.
*/
/** Provider route registered in the DSH model catalog. */
const CLAUDE_AGENT_PROVIDER = "claude-code-agent";
/** Identity declared in the CLI's User-Agent. */
const CLIENT_APP = "agents-plugin-dsh/0.1.0";
/**
* A native agent step changes files and runs commands, so the harness must never
* re-run it on a transient failure: a retry would repeat every side effect.
*/
const NO_RETRY$1 = resolveRetryPolicy({
	mode: "normal",
	maxRetries: 0
}, "agents-plugin-dsh retryPolicy");
/**
* Effort levels offered in the DSH selector. No default is declared: with no
* pick, DSH sends none and Claude Code keeps the user's own effort setting.
* Claude Code lowers a level the selected model does not support.
*/
const CLAUDE_EFFORTS = [
	"low",
	"medium",
	"high",
	"xhigh",
	"max"
];
/** The SDK effort for a DSH selection, or undefined to leave Claude Code's own setting. */
function claudeEffort(selected) {
	return CLAUDE_EFFORTS.find((level) => level === selected);
}
/** Error text the CLI produces when a stored session cannot be resumed. */
const RESUME_FAILURE = /no conversation found|session .*not found|could not (find|resume)/i;
/**
* On Windows the SDK spawns the exact path it is given and does not resolve a
* `.cmd`/`.ps1` shim. The npm package ships a native executable next to it.
*/
function nativeClaudePath(path) {
	if (process.platform !== "win32") return path;
	const extension = extname(path).toLowerCase();
	if (extension !== ".cmd" && extension !== ".bat" && extension !== ".ps1") return path;
	const candidate = join(dirname(path), "node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe");
	return existsSync(candidate) ? candidate : path;
}
function classify$1(error, signal) {
	if (error instanceof LlmError) return error;
	if (signal?.aborted) return new LlmError("agents-plugin-dsh: Claude Code turn aborted", "ABORTED");
	const message = error instanceof Error ? error.message : String(error);
	if (/authentication|invalid api key|\b401\b|\b403\b/i.test(message)) return new LlmError(`agents-plugin-dsh: the relay rejected the credential. ${message}`, "AUTH");
	if (/\b404\b|model_not_found|model.*(not exist|not found)/i.test(message)) return new LlmError(`agents-plugin-dsh: the relay does not serve this model. ${message}`, "UNKNOWN_MODEL");
	return new LlmError(`agents-plugin-dsh: Claude Code failed: ${message}`, "UNKNOWN");
}
function* textChunks(text, usage) {
	yield {
		type: "block-start",
		index: 0,
		blockType: "text"
	};
	yield {
		type: "text-delta",
		index: 0,
		text
	};
	yield {
		type: "block-end",
		index: 0,
		block: {
			type: "text",
			text
		}
	};
	if (usage !== void 0) yield {
		type: "usage",
		usage
	};
}
var ClaudeAgentAdapter = class extends LlmAdapter {
	ctx;
	host;
	config;
	settingsEnv;
	active = /* @__PURE__ */ new Set();
	constructor(ctx, host, config) {
		super();
		this.ctx = ctx;
		this.host = host;
		this.config = config;
		this.settingsEnv = readUserSettingsEnv();
	}
	providerInfo(provider) {
		return {
			id: provider,
			name: "Claude Code Agent (local)"
		};
	}
	providerRetryPolicy(_provider) {
		return NO_RETRY$1;
	}
	async listModels(provider) {
		return this.config.models.map((id) => this.modelInfo(provider, id));
	}
	async resolveModel(provider, modelId) {
		return this.modelInfo(provider, modelId);
	}
	modelInfo(provider, id) {
		return {
			provider,
			id,
			name: id,
			inputModalities: ["text", "image"],
			context: { contextWindow: this.config.contextWindow },
			reasoning: { efforts: CLAUDE_EFFORTS.map((level) => ({
				id: ReasoningEffortId(level),
				name: level
			})) }
		};
	}
	/** Prompt text plus the new message's images as Anthropic image blocks. */
	async promptContent(input, signal) {
		const blocks = [{
			type: "text",
			text: composePrompt(input)
		}];
		for (const ref of input.images) {
			const stored = await this.host.attachments.readImage(ref, signal);
			blocks.push({
				type: "image",
				source: {
					type: "base64",
					media_type: stored.ref.mediaType,
					data: Buffer.from(stored.data).toString("base64")
				}
			});
		}
		return blocks;
	}
	/**
	* Explicit plugin relay settings must win over `~/.claude/settings.json`, which the CLI
	* applies on top of its environment when native settings load. Flag settings outrank it.
	*/
	relayOverride() {
		if (!this.config.nativeSettings) return {};
		const env = {};
		if (this.config.baseUrl.trim().length > 0) env.ANTHROPIC_BASE_URL = this.config.baseUrl.trim().replace(/\/+$/, "");
		if (this.config.authToken.trim().length > 0) env.ANTHROPIC_AUTH_TOKEN = this.config.authToken.trim();
		else if (this.config.apiKey.trim().length > 0) env.ANTHROPIC_API_KEY = this.config.apiKey.trim();
		return Object.keys(env).length === 0 ? {} : { settings: { env } };
	}
	async dispose() {
		for (const abort of [...this.active]) abort.abort(/* @__PURE__ */ new Error("provider disposed"));
		this.active.clear();
	}
	async *stream(options) {
		if (options.provider !== "claude-code-agent") throw new LlmError(`agents-plugin-dsh: unexpected provider ${JSON.stringify(options.provider)}`, "INVALID_CONFIG");
		if (options.purpose !== void 0) {
			yield* this.auxiliary(options);
			return;
		}
		yield* this.agentTurn(options);
	}
	async *agentTurn(options) {
		const sessionId = options.sessionId === void 0 ? void 0 : String(options.sessionId);
		const session = sessionId === void 0 ? void 0 : this.host.sessions.get(sessionId);
		if (sessionId === void 0 || session === void 0) throw new LlmError("agents-plugin-dsh: the native agent route needs a live DSH session", "INVALID_REQUEST");
		const cwd = session.header.cwd;
		if (cwd === void 0 || cwd.length === 0) throw new LlmError("agents-plugin-dsh: the DSH session has no working directory", "INVALID_REQUEST");
		const relay = await this.relay();
		assertRelayConfig(relay);
		const logger = this.ctx.logger("agents-plugin-dsh");
		const turn = {
			session,
			cwd,
			relay,
			agent: this.host.agents.get(sessionId),
			recorder: new ActivityRecorder(await activitySink(this.ctx, session), "claude", randomUUID(), (error) => {
				logger.warn("activity record failed: %s", error instanceof Error ? error.message : String(error));
			})
		};
		turn.recorder.recoverInterrupted();
		let input = turnInput(options.messages, CLAUDE_AGENT_PROVIDER, cwd, true, turn.recorder.sessions());
		let outcome;
		const recorder = turn.recorder;
		try {
			try {
				outcome = await this.runTurn(options, turn, input);
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				if (!(input.resume !== void 0 && !(error instanceof StartedError$1) && !options.signal?.aborted && RESUME_FAILURE.test(message))) throw error;
				input = turnInput(options.messages, CLAUDE_AGENT_PROVIDER, cwd, false);
				outcome = await this.runTurn(options, turn, input);
			}
		} catch (error) {
			recorder.settleAll("interrupted");
			throw classify$1(error instanceof StartedError$1 ? error.cause : error, options.signal);
		}
		recorder.settleAll("interrupted");
		if (outcome.error !== void 0) throw classify$1(new Error(outcome.error), options.signal);
		yield* textChunks(outcome.answer.length > 0 ? outcome.answer : "Done.", outcome.usage);
		yield {
			type: "finish",
			reason: { kind: "stop" },
			...outcome.sessionId === void 0 ? {} : { replayState: replayEnvelope({
				kind: "claude-code-agent",
				version: 1,
				claudeSessionId: outcome.sessionId,
				cwd,
				...outcome.assistantUuid === void 0 ? {} : { assistantUuid: outcome.assistantUuid },
				...outcome.steered === true ? { steered: true } : {}
			}) }
		};
	}
	/** Run one Claude Code turn to its result message. */
	async runTurn(options, turn, input) {
		const { cwd, recorder } = turn;
		const abort = new AbortController();
		this.active.add(abort);
		const onAbort = () => abort.abort(options.signal?.reason);
		options.signal?.addEventListener("abort", onAbort, { once: true });
		const timer = setTimeout(() => abort.abort(/* @__PURE__ */ new Error("agents-plugin-dsh: turn timeout")), this.config.turnTimeoutMs);
		timer.unref?.();
		const denied = /* @__PURE__ */ new Set();
		const translator = new ClaudeRunTranslator(recorder, denied, this.config.limits);
		let release = () => {};
		const finished = new Promise((resolve) => {
			release = resolve;
		});
		let spawner;
		let stopWatching = () => {};
		try {
			const content = await this.promptContent(input, options.signal);
			const prompt = (async function* () {
				yield {
					type: "user",
					message: {
						role: "user",
						content
					},
					parent_tool_use_id: null
				};
				await finished;
			})();
			const executable = await this.resolveExecutable(options.signal);
			spawner = createSubprocessSpawner(this.ctx, options.signal, {
				graceMs: this.config.disposeGraceMs,
				stderrMaxBytes: this.config.stderrMaxBytes
			});
			const bypass = this.config.permissionMode === "bypassPermissions";
			const permission = bypass ? {
				permissionMode: "bypassPermissions",
				allowDangerouslySkipPermissions: true
			} : {
				permissionMode: "default",
				canUseTool: createCanUseTool(createPrompter(this.host, turn.agent, abort.signal, "Claude Code"), permissionContext(this.host, turn.session, turn.cwd, this.config.permissionMode), denied, (rules) => recorder.grant(rules))
			};
			const allowedTools = [.../* @__PURE__ */ new Set([...this.config.allowedTools, ...recorder.grants()])];
			const effort = claudeEffort(options.reasoningEffort);
			const q = query({
				prompt,
				options: {
					pathToClaudeCodeExecutable: executable,
					spawnClaudeCodeProcess: spawner.spawn,
					env: {
						...process.env,
						...relayEnvironment(turn.relay, CLIENT_APP)
					},
					...this.relayOverride(),
					cwd,
					model: options.model,
					...effort === void 0 ? {} : { effort },
					systemPrompt: {
						type: "preset",
						preset: "claude_code"
					},
					tools: {
						type: "preset",
						preset: "claude_code"
					},
					settingSources: this.config.nativeSettings ? [
						"user",
						"project",
						"local"
					] : [],
					...permission,
					...allowedTools.length === 0 ? {} : { allowedTools },
					...bypass ? { disallowedTools: ["AskUserQuestion"] } : {},
					includePartialMessages: true,
					persistSession: true,
					...input.resume === void 0 ? {} : {
						resume: input.resume.claudeSessionId,
						forkSession: true,
						...input.resume.assistantUuid === void 0 ? {} : { resumeSessionAt: input.resume.assistantUuid }
					},
					abortController: abort
				}
			});
			let steered = false;
			stopWatching = watchSteering(this.ctx, turn.agent, () => {
				if (steered || translator.result !== void 0) return;
				steered = true;
				translator.interrupting();
				q.interrupt().catch(() => {});
			});
			try {
				for await (const message of q) {
					if (message.type === "system" && message.subtype === "init") recorder.session(message.session_id, cwd, input.resume === void 0 ? null : replayKey(input.resume), input.consumed);
					translator.handle(message);
					if (message.type === "result") release();
				}
			} catch (error) {
				if (steered) return {
					...translator.partial(),
					answer: STEERED_ANSWER,
					error: void 0,
					steered: true
				};
				if (translator.result !== void 0) return translator.result;
				throw translator.started ? new StartedError$1(error) : error;
			}
			if (steered) return {
				...translator.partial(),
				answer: STEERED_ANSWER,
				error: void 0,
				steered: true
			};
			const outcome = translator.result;
			if (outcome === void 0) {
				const reason = abort.signal.aborted ? abort.signal.reason : /* @__PURE__ */ new Error("Claude Code exited without a result");
				throw translator.started ? new StartedError$1(reason) : reason;
			}
			return outcome;
		} finally {
			stopWatching();
			release();
			clearTimeout(timer);
			options.signal?.removeEventListener("abort", onAbort);
			this.active.delete(abort);
			abort.abort();
			spawner?.terminate();
		}
	}
	/** A single-shot text generation without tools, for helper requests. */
	async *auxiliary(options) {
		const relay = await this.relay();
		assertRelayConfig(relay);
		const { system, prompt } = renderAuxiliary(options.messages);
		const abort = new AbortController();
		const onAbort = () => abort.abort(options.signal?.reason);
		options.signal?.addEventListener("abort", onAbort, { once: true });
		let spawner;
		let answer = "";
		let usage;
		let failure;
		try {
			const executable = await this.resolveExecutable(options.signal);
			spawner = createSubprocessSpawner(this.ctx, options.signal, {
				graceMs: this.config.disposeGraceMs,
				stderrMaxBytes: this.config.stderrMaxBytes
			});
			const q = query({
				prompt: prompt.length > 0 ? prompt : "(empty)",
				options: {
					pathToClaudeCodeExecutable: executable,
					spawnClaudeCodeProcess: spawner.spawn,
					env: {
						...process.env,
						...relayEnvironment(relay, CLIENT_APP)
					},
					model: options.model,
					...system === void 0 ? {} : { systemPrompt: {
						type: "custom",
						prompt: system
					} },
					tools: [],
					settingSources: [],
					strictMcpConfig: true,
					permissionMode: "dontAsk",
					persistSession: false,
					maxTurns: 1,
					abortController: abort
				}
			});
			for await (const message of q) {
				if (message.type !== "result") continue;
				usage = toTokenUsage(message.usage);
				if (message.subtype === "success" && message.is_error !== true) answer = message.result;
				else failure = message.subtype === "success" ? message.result : message.subtype;
			}
		} catch (error) {
			throw classify$1(error, options.signal);
		} finally {
			options.signal?.removeEventListener("abort", onAbort);
			abort.abort();
			spawner?.terminate();
		}
		if (failure !== void 0) throw classify$1(new Error(failure), options.signal);
		yield* textChunks(answer, usage);
		yield {
			type: "finish",
			reason: { kind: "stop" }
		};
	}
	async relay() {
		return resolveRelay({
			config: this.config,
			processEnv: process.env,
			settingsEnv: await this.settingsEnv
		});
	}
	async resolveExecutable(signal) {
		try {
			return nativeClaudePath(await this.ctx.subprocess.resolveExecutable(this.config.executable, this.config.env, signal));
		} catch (error) {
			throw new LlmError(`agents-plugin-dsh: cannot find the Claude Code executable (${this.config.executable}). ` + (error instanceof Error ? error.message : String(error)), "INVALID_CONFIG");
		}
	}
};
/** A failure after the model already acted; it must not be retried as a fresh turn. */
var StartedError$1 = class extends Error {
	cause;
	constructor(cause) {
		super(cause instanceof Error ? cause.message : String(cause));
		this.cause = cause;
	}
};
// src/codex/present.ts
/** Map Codex App Server thread items to activity cards. */
function text(value) {
	return typeof value === "string" && value.length > 0 ? value : void 0;
}
function firstLine(value, max = 120) {
	const line = value.split(/\r?\n/, 1)[0] ?? "";
	return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}
/**
* The command the model wrote, without the shell wrapper Codex adds
* (`powershell.exe -Command '…'`, `bash -lc '…'`).
*/
function displayCommand(command) {
	const wrapped = /^\s*"?[^"\s]*(?:powershell|pwsh)(?:\.exe)?"?\s+(?:-NoProfile\s+)?-Command\s+(['"])([\s\S]*)\1\s*$/i.exec(command) ?? /^\s*"?[^"\s]*(?:bash|zsh|sh)"?\s+-l?c\s+(['"])([\s\S]*)\1\s*$/.exec(command);
	if (wrapped === null) return command;
	const body = wrapped[2];
	return wrapped[1] === "'" ? body.replaceAll("''", "'") : body.replaceAll("\\\"", "\"");
}
/**
* Split a unified diff into old/new text pairs, one per hunk.
* @param path - the changed file.
* @param diff - unified diff body as Codex reports it.
*/
function diffHunks(path, diff, limits = DEFAULT_CLIP_LIMITS) {
	const hunks = [];
	let oldLines;
	let newLines = [];
	const flush = () => {
		if (oldLines === void 0) return;
		hunks.push({
			path,
			oldText: oldLines.length === 0 ? null : clip(oldLines.join("\n"), limits.diffChars),
			newText: clip(newLines.join("\n"), limits.diffChars)
		});
		oldLines = void 0;
		newLines = [];
	};
	for (const line of diff.split(/\r?\n/)) {
		if (line.startsWith("@@")) {
			flush();
			oldLines = [];
			continue;
		}
		if (line.startsWith("---") || line.startsWith("+++") || line.startsWith("diff --git") || line.startsWith("index ")) continue;
		if (line.startsWith("\\")) continue;
		oldLines ??= [];
		if (line.startsWith("+")) newLines.push(line.slice(1));
		else if (line.startsWith("-")) oldLines.push(line.slice(1));
		else {
			const context = line.startsWith(" ") ? line.slice(1) : line;
			oldLines.push(context);
			newLines.push(context);
		}
	}
	flush();
	return hunks.filter((hunk) => hunk.oldText !== null || hunk.newText.length > 0);
}
function inputJson(value, limits) {
	try {
		return clip(JSON.stringify(value, null, 2), limits.inputChars);
	} catch {
		return "";
	}
}
/** The tool name recorded for an item, or undefined when the item is not a tool run. */
function toolName(item) {
	switch (item.type) {
		case "commandExecution": return "Shell";
		case "fileChange": return "Edit";
		case "mcpToolCall": return `mcp__${String(item.server)}__${String(item.tool)}`;
		case "dynamicToolCall": return String(item.tool);
		case "webSearch": return "WebSearch";
		case "imageView": return "ViewImage";
		case "collabAgentToolCall": return "Agent";
		case "imageGeneration": return "ImageGeneration";
		default: return;
	}
}
/** Card for a tool-run item when it starts. */
function presentCodexItem(item, limits = DEFAULT_CLIP_LIMITS) {
	switch (item.type) {
		case "commandExecution": {
			const command = displayCommand(text(item.command) ?? "");
			return {
				card: "terminal",
				title: `Shell · ${firstLine(command)}`,
				command: clip(command, limits.inputChars)
			};
		}
		case "fileChange": {
			const changes = Array.isArray(item.changes) ? item.changes : [];
			const diffs = changes.flatMap((change) => diffHunks(String(change.path), text(change.diff) ?? "", limits));
			const paths = [...new Set(changes.map((change) => String(change.path)))];
			const title = paths.length === 1 ? `Edit · ${paths[0]}` : `Edit · ${paths.length} files`;
			return diffs.length === 0 ? {
				card: "generic",
				title,
				input: paths.join("\n")
			} : {
				card: "diff",
				title,
				...paths.length === 1 ? { path: paths[0] } : {},
				diffs
			};
		}
		case "mcpToolCall": return {
			card: "generic",
			title: `${String(item.server)} · ${String(item.tool)}`,
			input: inputJson(item.arguments, limits)
		};
		case "dynamicToolCall": return {
			card: "generic",
			title: String(item.tool),
			input: inputJson(item.arguments, limits)
		};
		case "webSearch": return {
			card: "generic",
			title: `WebSearch · ${text(item.query) ?? ""}`,
			input: inputJson(item.action ?? item.query, limits)
		};
		case "imageView": return {
			card: "generic",
			title: `View image · ${text(item.path) ?? ""}`
		};
		case "collabAgentToolCall": return {
			card: "generic",
			title: `Agent · ${firstLine(text(item.prompt) ?? String(item.tool))}`,
			input: clip(text(item.prompt) ?? "", limits.inputChars)
		};
		default: return {
			card: "generic",
			title: String(item.type),
			input: inputJson(item, limits)
		};
	}
}
/** Status and output of a completed tool-run item. */
function completedCodexItem(item, limits = DEFAULT_CLIP_LIMITS) {
	const status = item.status;
	if (status === "declined") return { status: "denied" };
	if (status === "interrupted") return { status: "interrupted" };
	switch (item.type) {
		case "commandExecution": {
			const output = clip(text(item.aggregatedOutput) ?? "", limits.outputChars);
			const exitCode = typeof item.exitCode === "number" ? item.exitCode : void 0;
			const failed = status === "failed" || exitCode !== void 0 && exitCode !== 0;
			const body = failed && exitCode !== void 0 ? `Exit code ${exitCode}\n${output}` : output;
			return {
				status: failed ? "error" : "ok",
				...body.length === 0 ? {} : { output: body }
			};
		}
		case "mcpToolCall": {
			const error = item.error?.message;
			if (status === "failed" || error !== void 0) return {
				status: "error",
				...error === void 0 ? {} : { output: error }
			};
			const result = item.result;
			const output = clip(toolResultText(result?.content), limits.outputChars);
			return {
				status: "ok",
				...output.length === 0 ? {} : { output }
			};
		}
		default: return { status: status === "failed" ? "error" : "ok" };
	}
}
// src/codex/approval.ts
/**
* Answer Codex App Server requests (approvals, questions) through DSH.
*
* Codex enforces the sandbox itself; it asks only when an action needs more than
* the sandbox allows. The composer's access mode picks the sandbox for each turn
* ({@link codexSandbox}) and is read again at each request, so a mode switch
* mid-turn applies to pending asks at once.
*/
/** Sandbox and approval policy Codex applies for one DSH access mode. */
function codexSandbox(mode, policy) {
	switch (mode) {
		case "read-only": return {
			sandbox: "read-only",
			approvalPolicy: policy === "never" ? "never" : "on-request"
		};
		case "workspace-write": return {
			sandbox: "workspace-write",
			approvalPolicy: policy === "never" ? "never" : "on-request"
		};
		case "ask": return {
			sandbox: "workspace-write",
			approvalPolicy: policy === "never" ? "never" : "untrusted"
		};
		case "danger-full-access": return {
			sandbox: "danger-full-access",
			approvalPolicy: "never"
		};
	}
}
/** Grant rule strings for "always allow" (recorded per DSH session). */
function commandRule(command) {
	return `Shell(${command})`;
}
function editRule(path) {
	return `Edit(${path})`;
}
/** Paths a file-change item touches. */
function changePaths(item) {
	const changes = Array.isArray(item?.changes) ? item.changes : [];
	return [...new Set(changes.map((change) => String(change.path)))];
}
/** The edit rule granted when the user always allows an edit: its directory (or the requested root). */
function editGrant(paths, grantRoot) {
	if (grantRoot !== void 0) return editRule(grantRoot);
	const first = paths[0];
	return editRule(first === void 0 ? "*" : paths.length === 1 ? dirname(first) : "*");
}
/** True when a recorded edit rule covers every path. */
function editGranted(grants, paths) {
	if (grants.has(editRule("*"))) return paths.length > 0;
	return paths.length > 0 && paths.every((path) => [...grants].some((rule) => {
		const match = /^Edit\((.*)\)$/s.exec(rule);
		return match !== null && insideWorkspace(match[1], path);
	}));
}
function decline(denied, itemId) {
	if (typeof itemId === "string") denied.add(itemId);
	return { decision: "decline" };
}
/** Decline, and pass the user's rejection text to the turn when there is one. */
function rejected(context, answer, itemId) {
	if (answer.kind === "reject" && answer.feedback !== void 0) context.steer(`The user rejected that action and said: ${answer.feedback}`);
	return decline(context.denied, itemId);
}
async function approveDecision(context, heading, detail, rules, signal) {
	try {
		return await context.prompter.approve({
			heading,
			detail,
			alwaysRules: rules,
			signal
		});
	} catch {
		return { kind: "unavailable" };
	}
}
/**
* Handle one server-initiated request.
* @returns the JSON-RPC result for the request.
*/
async function handleCodexRequest(context, method, params, signal) {
	const mode = context.permissions.accessMode();
	const policy = context.permissions.approvalPolicy();
	switch (method) {
		case "item/commandExecution/requestApproval": {
			const command = displayCommand(typeof params.command === "string" ? params.command : "");
			if (mode === "danger-full-access") return { decision: "accept" };
			if (policy === "never") return decline(context.denied, params.itemId);
			const rule = commandRule(command);
			if (context.grants.has(rule)) return { decision: "accept" };
			return commandDecision(context, await approveDecision(context, (typeof params.reason === "string" && params.reason.length > 0 ? params.reason : void 0) ?? "Codex 想运行一条命令", `$ ${command}`, [rule], signal), rule, params.itemId);
		}
		case "item/fileChange/requestApproval": {
			const paths = changePaths(context.item(String(params.itemId)));
			const grantRoot = typeof params.grantRoot === "string" ? params.grantRoot : void 0;
			if (mode === "read-only") return decline(context.denied, params.itemId);
			if (mode === "danger-full-access") return { decision: "accept" };
			if (mode === "workspace-write" && paths.length > 0 && paths.every((path) => insideWorkspace(context.permissions.cwd, path))) return { decision: "accept" };
			if (policy === "never") return decline(context.denied, params.itemId);
			if (editGranted(context.grants, paths)) return { decision: "accept" };
			const rule = editGrant(paths, grantRoot);
			const answer = await approveDecision(context, typeof params.reason === "string" && params.reason.length > 0 ? params.reason : "Codex 想修改文件", paths.join("\n") || (grantRoot ?? ""), [rule], signal);
			switch (answer.kind) {
				case "once": return { decision: "accept" };
				case "always":
					context.grant([rule]);
					return { decision: "acceptForSession" };
				case "cancelled":
					if (typeof params.itemId === "string") context.denied.add(params.itemId);
					return { decision: "cancel" };
				default: return rejected(context, answer, params.itemId);
			}
		}
		case "item/permissions/requestApproval": {
			if (mode === "danger-full-access") return {
				permissions: params.permissions,
				scope: "turn"
			};
			if (policy === "never") return {
				permissions: {},
				scope: "turn"
			};
			const answer = await approveDecision(context, typeof params.reason === "string" && params.reason.length > 0 ? params.reason : "Codex 请求额外权限", JSON.stringify(params.permissions, null, 2), ["本会话内的同类权限"], signal);
			if (answer.kind === "once") return {
				permissions: params.permissions,
				scope: "turn"
			};
			if (answer.kind === "always") return {
				permissions: params.permissions,
				scope: "session"
			};
			return {
				permissions: {},
				scope: "turn"
			};
		}
		case "item/tool/requestUserInput": {
			const questions = Array.isArray(params.questions) ? params.questions : [];
			const answers = await context.prompter.ask(questions.map((question) => ({
				question: String(question.question ?? ""),
				...typeof question.header === "string" ? { header: question.header } : {},
				...Array.isArray(question.options) ? { options: question.options.map((option) => ({
					label: String(option.label ?? ""),
					...typeof option.description === "string" ? { description: option.description } : {}
				})) } : {}
			})), signal).catch(() => "unavailable");
			if (typeof answers === "string") return { answers: {} };
			return { answers: Object.fromEntries(questions.map((question) => [String(question.id), { answers: [answers[String(question.question ?? "")] ?? ""] }])) };
		}
		case "mcpServer/elicitation/request": return {
			action: "decline",
			content: null,
			_meta: null
		};
		case "applyPatchApproval":
		case "execCommandApproval": return { decision: "denied" };
		default: throw new Error(`unsupported request ${method}`);
	}
}
function commandDecision(context, answer, rule, itemId) {
	switch (answer.kind) {
		case "once": return { decision: "accept" };
		case "always":
			context.grant([rule]);
			return { decision: "acceptForSession" };
		case "cancelled":
			if (typeof itemId === "string") context.denied.add(itemId);
			return { decision: "cancel" };
		default: return rejected(context, answer, itemId);
	}
}
// src/codex/connection.ts
/**
* Codex App Server process and JSON-RPC connection.
*
* The invocation, originator identity and version check follow
* codex-plugin-dsh by wingoo (MIT): https://github.com/wingoo/codex-plugin-dsh
*/
/** Client identity sent in `initialize` and as the Codex originator. */
const CODEX_CLIENT_NAME = "agents-plugin-dsh";
const CODEX_CLIENT_VERSION = "0.1.0";
/** Oldest Codex CLI whose App Server protocol this driver was verified against. */
const MINIMUM_CODEX_VERSION = "0.147.0";
/** Codex reads its originator from this variable at process start. */
const ORIGINATOR_ENV = "CODEX_INTERNAL_ORIGINATOR_OVERRIDE";
const WINDOWS_EXECUTABLE_ENV = "DSH_CODEX_APP_SERVER_EXECUTABLE";
const VERSION_PATTERN = /\/v?(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z.-]+)?(?=[\s(]|$)/u;
/** JSON-RPC error returned by the server. */
var CodexRpcError = class extends Error {
	method;
	code;
	constructor(method, code, message) {
		super(`agents-plugin-dsh: Codex ${method} failed: ${message}`);
		this.method = method;
		this.code = code;
	}
};
/**
* Build the App Server command. A Windows `.cmd`/`.bat` npm shim runs through
* cmd.exe with the shim path carried in the environment, so configured text
* never reaches the command tail.
*/
function appServerInvocation(executable, env, platform = process.platform, commandInterpreter = "cmd.exe") {
	const identity = {
		...env,
		[ORIGINATOR_ENV]: CODEX_CLIENT_NAME
	};
	const extension = extname(executable).toLowerCase();
	if (platform !== "win32" || extension !== ".cmd" && extension !== ".bat") return {
		argv: [
			executable,
			"app-server",
			"--stdio"
		],
		env: identity
	};
	return {
		argv: [
			commandInterpreter,
			"/d",
			"/v:off",
			"/s",
			"/c",
			`%${WINDOWS_EXECUTABLE_ENV}%`,
			"app-server",
			"--stdio"
		],
		env: {
			...identity,
			[WINDOWS_EXECUTABLE_ENV]: `"${executable}"`
		}
	};
}
/** Read `major.minor.patch` from the `initialize` user agent. */
function codexVersion(userAgent) {
	if (typeof userAgent !== "string") return void 0;
	const match = VERSION_PATTERN.exec(userAgent);
	return match === null ? void 0 : [
		Number(match[1]),
		Number(match[2]),
		Number(match[3])
	];
}
/** Reject a Codex CLI older than {@link MINIMUM_CODEX_VERSION}; an unknown format passes. */
function assertSupportedVersion(userAgent) {
	const version = codexVersion(userAgent);
	if (version === void 0) return;
	const minimum = MINIMUM_CODEX_VERSION.split(".").map(Number);
	for (let index = 0; index < 3; index += 1) {
		const actual = version[index];
		const required = minimum[index];
		if (actual > required) return;
		if (actual < required) throw new Error(`agents-plugin-dsh: Codex CLI ${version.join(".")} is older than ${MINIMUM_CODEX_VERSION}; upgrade Codex`);
	}
}
/** One App Server child speaking newline-delimited JSON-RPC. */
var CodexConnection = class CodexConnection {
	child;
	onRequest;
	nextId = 0;
	pending = /* @__PURE__ */ new Map();
	listeners = /* @__PURE__ */ new Set();
	exitWaiters = /* @__PURE__ */ new Set();
	closed = false;
	exitError;
	constructor(child, onRequest) {
		this.child = child;
		this.onRequest = onRequest;
		if (child.stdout === void 0 || child.stdin === void 0) throw new Error("agents-plugin-dsh: the Codex App Server needs piped stdin and stdout");
		createInterface({ input: child.stdout }).on("line", (line) => this.receive(line));
		child.done.then((outcome) => this.exited(/* @__PURE__ */ new Error(`agents-plugin-dsh: Codex App Server exited (code ${String(outcome.exitCode)})${this.stderrSuffix()}`)), (error) => this.exited(error instanceof Error ? error : new Error(String(error))));
	}
	/** Spawn `codex app-server` in `cwd` and complete the `initialize` handshake. */
	static async open(ctx, options) {
		const executable = await ctx.subprocess.resolveExecutable(options.executable, options.env, options.signal);
		const interpreter = process.platform === "win32" && [".cmd", ".bat"].includes(extname(executable).toLowerCase()) ? await ctx.subprocess.resolveExecutable("cmd.exe", options.env, options.signal) : void 0;
		const invocation = appServerInvocation(executable, options.env, process.platform, interpreter);
		const child = ctx.subprocess.spawn({
			argv: [...invocation.argv],
			cwd: options.cwd,
			stdio: {
				stdin: "pipe",
				stdout: "pipe",
				stderr: { maxBytes: options.stderrMaxBytes }
			},
			graceMs: options.graceMs,
			env: invocation.env,
			...options.signal === void 0 ? {} : { signal: options.signal }
		});
		const connection = new CodexConnection(child, options.onRequest);
		try {
			assertSupportedVersion((await connection.request("initialize", {
				clientInfo: {
					name: CODEX_CLIENT_NAME,
					title: "Agents Plugin for DeepSeek Harness",
					version: CODEX_CLIENT_VERSION
				},
				capabilities: { experimentalApi: true }
			})).userAgent);
			connection.notify("initialized", {});
			return connection;
		} catch (error) {
			await connection.close();
			throw error;
		}
	}
	request(method, params) {
		if (this.exitError !== void 0) return Promise.reject(this.exitError);
		const id = ++this.nextId;
		return new Promise((resolve, reject) => {
			this.pending.set(id, {
				resolve: (value) => resolve(value !== null && typeof value === "object" ? value : {}),
				reject,
				method
			});
			this.write({
				jsonrpc: "2.0",
				id,
				method,
				params
			});
		});
	}
	notify(method, params) {
		this.write({
			jsonrpc: "2.0",
			method,
			params
		});
	}
	/** Observe notifications; returns the disposer. */
	onNotification(listener) {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	}
	/** Resolves never; rejects when the process exits while still in use. */
	exited$() {
		if (this.exitError !== void 0) return Promise.reject(this.exitError);
		return new Promise((_resolve, reject) => {
			this.exitWaiters.add(reject);
		});
	}
	/** Terminate the process tree and wait for it. Idempotent. */
	async close() {
		if (this.closed) return;
		this.closed = true;
		try {
			this.child.stdin?.end();
		} catch {}
		this.child.terminate();
		await this.child.waitForExit().catch(() => false);
		await this.child.done.catch(() => {});
	}
	write(message) {
		try {
			this.child.stdin?.write(`${JSON.stringify(message)}\n`);
		} catch {}
	}
	receive(line) {
		let message;
		try {
			message = JSON.parse(line);
		} catch {
			return;
		}
		const id = message.id;
		const method = typeof message.method === "string" ? message.method : void 0;
		const params = message.params !== null && typeof message.params === "object" ? message.params : {};
		if (method === void 0 && typeof id === "number") {
			const waiter = this.pending.get(id);
			if (waiter === void 0) return;
			this.pending.delete(id);
			const error = message.error;
			if (error !== void 0 && error !== null) waiter.reject(new CodexRpcError(waiter.method, error.code, error.message ?? "error"));
			else waiter.resolve(message.result);
			return;
		}
		if (method === void 0) return;
		if (id !== void 0 && id !== null) {
			this.onRequest(method, params).then((result) => this.write({
				jsonrpc: "2.0",
				id,
				result
			}), (error) => this.write({
				jsonrpc: "2.0",
				id,
				error: {
					code: -32e3,
					message: error instanceof Error ? error.message : String(error)
				}
			}));
			return;
		}
		for (const listener of [...this.listeners]) try {
			listener({
				method,
				params
			});
		} catch {}
	}
	exited(error) {
		if (this.exitError !== void 0) return;
		this.exitError = error;
		for (const waiter of this.pending.values()) waiter.reject(error);
		this.pending.clear();
		if (this.closed) return;
		for (const waiter of this.exitWaiters) waiter(error);
		this.exitWaiters.clear();
	}
	stderrSuffix() {
		const text = this.child.collected.stderr?.readFrom(0)?.text.trim();
		return text === void 0 || text.length === 0 ? "" : `: ${text.slice(-2e3)}`;
	}
};
// src/codex/history.ts
function codexReplayOf(value) {
	const state = envelopeResponse(value);
	if (state === void 0) return void 0;
	if (state.kind !== "codex-agent" || state.version !== 1) return void 0;
	if (typeof state.threadId !== "string" || state.threadId.length === 0) return void 0;
	if (typeof state.turnId !== "string" || state.turnId.length === 0) return void 0;
	if (typeof state.cwd !== "string") return void 0;
	return {
		kind: "codex-agent",
		version: 1,
		threadId: state.threadId,
		turnId: state.turnId,
		cwd: state.cwd,
		...state.steered === true ? { steered: true } : {}
	};
}
/** Identity of the point a run forks from, recorded as a run's `base`. */
function codexReplayKey(state) {
	return `${state.threadId}@${state.turnId}`;
}
/**
* Split DSH history into the new input and the Codex thread to fork.
* @param runs - threads earlier runs reported, so a stopped run can be continued.
*/
function codexTurnInput(messages, provider, cwd, allowResume = true, runs = []) {
	return turnInput$1(messages, provider, cwd, codexReplayOf, allowResume, {
		runs: runs.filter((run) => run.turn !== void 0),
		key: codexReplayKey,
		resume: (run) => ({
			kind: "codex-agent",
			version: 1,
			threadId: run.session,
			turnId: run.turn,
			cwd: run.cwd
		})
	});
}
// src/codex/translate.ts
const DELTA_FLUSH_MS = 250;
const DELTA_FLUSH_CHARS = 600;
/** Usage of the latest model call as DSH context fill, and the turn's output. */
function codexUsage(tokenUsage) {
	if (tokenUsage === null || typeof tokenUsage !== "object") return void 0;
	const { last, total } = tokenUsage;
	if (last === void 0) return void 0;
	const count = (source, field) => {
		const value = source?.[field];
		return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
	};
	const cached = count(last, "cachedInputTokens");
	return {
		inputTokens: Math.max(0, count(last, "inputTokens") - cached),
		outputTokens: count(last, "outputTokens"),
		...cached > 0 ? { cacheReadTokens: cached } : {},
		...count(last, "reasoningOutputTokens") > 0 ? { reasoningTokens: count(last, "reasoningOutputTokens") } : {}
	};
}
var CodexRunTranslator = class {
	recorder;
	threadId;
	denied;
	limits;
	now;
	items = /* @__PURE__ */ new Map();
	notes = /* @__PURE__ */ new Map();
	answerNotes = [];
	answer = [];
	/** Last agent message of any phase, the answer when none is marked final. */
	lastMessage = "";
	turnId;
	usage;
	outcome;
	interruptedByUser = false;
	produced = false;
	constructor(recorder, threadId, denied = /* @__PURE__ */ new Set(), limits = DEFAULT_CLIP_LIMITS, now = Date.now) {
		this.recorder = recorder;
		this.threadId = threadId;
		this.denied = denied;
		this.limits = limits;
		this.now = now;
	}
	get result() {
		return this.outcome;
	}
	/** True once the model produced anything; a fork failure after that must not retry. */
	get started() {
		return this.produced;
	}
	get activeTurn() {
		return this.turnId;
	}
	/** The item a server request refers to (for approval prompts). */
	item(id) {
		return this.items.get(id);
	}
	/** From now on, interrupted items are the user's steering, not failures. */
	interrupting() {
		this.interruptedByUser = true;
	}
	handle(method, params) {
		if (params.threadId !== void 0 && params.threadId !== this.threadId) return;
		switch (method) {
			case "turn/started": {
				const turn = params.turn;
				if (typeof turn?.id === "string") this.turnId = turn.id;
				return;
			}
			case "item/started":
				this.started_(params.item);
				return;
			case "item/agentMessage/delta":
				this.delta(String(params.itemId), typeof params.delta === "string" ? params.delta : "");
				return;
			case "item/completed":
				this.completed(params.item);
				return;
			case "thread/tokenUsage/updated":
				this.usage = codexUsage(params.tokenUsage) ?? this.usage;
				return;
			case "turn/completed":
				this.finish(params.turn);
				return;
			default: return;
		}
	}
	started_(item) {
		if (item === void 0 || typeof item.id !== "string") return;
		this.items.set(item.id, item);
		if (item.type === "agentMessage") {
			this.produced = true;
			this.notes.set(item.id, {
				id: this.recorder.streamNote(),
				pending: "",
				lastFlush: this.now()
			});
			return;
		}
		const tool = toolName(item);
		if (tool === void 0) return;
		this.produced = true;
		this.recorder.toolStart(item.id, tool, presentCodexItem(item, this.limits));
	}
	delta(itemId, text) {
		const note = this.notes.get(itemId);
		if (note === void 0 || text.length === 0) return;
		note.pending += text;
		if (this.now() - note.lastFlush >= DELTA_FLUSH_MS || note.pending.length >= DELTA_FLUSH_CHARS) this.flush(note);
	}
	flush(note) {
		if (note.pending.length === 0) return;
		this.recorder.noteDelta(note.id, note.pending);
		note.pending = "";
		note.lastFlush = this.now();
	}
	completed(item) {
		if (item === void 0 || typeof item.id !== "string") return;
		this.items.set(item.id, item);
		switch (item.type) {
			case "agentMessage": {
				const note = this.notes.get(item.id);
				if (note !== void 0) this.flush(note);
				this.notes.delete(item.id);
				const text = typeof item.text === "string" ? item.text : "";
				if (text.trim().length > 0) this.lastMessage = text;
				if (item.phase === "final_answer") {
					this.answer.push(text);
					if (note !== void 0) this.answerNotes.push(note.id);
				}
				return;
			}
			case "reasoning": {
				const parts = [...Array.isArray(item.summary) ? item.summary : [], ...Array.isArray(item.content) ? item.content : []];
				this.recorder.note("thinking", clip(parts.join("\n\n"), this.limits.outputChars));
				return;
			}
			case "plan":
				if (typeof item.text === "string") this.recorder.note("text", clip(item.text, this.limits.outputChars));
				return;
			default: {
				if (toolName(item) === void 0) return;
				const done = completedCodexItem(item, this.limits);
				const status = this.denied.has(item.id) ? "denied" : this.interruptedByUser && done.status === "error" ? "interrupted" : done.status;
				this.recorder.toolEnd(item.id, status, done.output);
			}
		}
	}
	finish(turn) {
		for (const note of this.notes.values()) this.flush(note);
		const status = turn?.status;
		const error = (turn?.error)?.message;
		const success = status === "completed";
		if (success) for (const id of this.answerNotes) this.recorder.supersede(id);
		this.outcome = {
			answer: (this.answer.length > 0 ? this.answer.join("\n\n") : this.lastMessage).trim(),
			threadId: this.threadId,
			turnId: typeof turn?.id === "string" ? turn.id : this.turnId,
			usage: this.usage,
			error: success || status === "interrupted" ? void 0 : error ?? `Codex turn ${String(status)}`,
			interrupted: status === "interrupted"
		};
	}
};
// src/codex/adapter.ts
/**
* Native Codex route: one DSH model step runs one complete Codex turn through
* the local App Server, with Codex's own tools and sandbox. Its approvals and
* questions are answered through DSH, and its work is recorded as Chat cards.
*/
/** Provider route registered in the DSH model catalog. */
const CODEX_AGENT_PROVIDER = "codex-agent";
/** A Codex step changes files and runs commands; the harness must never re-run it. */
const NO_RETRY = resolveRetryPolicy({
	mode: "normal",
	maxRetries: 0
}, "agents-plugin-dsh codex retryPolicy");
const CATALOG_TTL_MS = 3e5;
function classify(error, signal) {
	if (error instanceof LlmError) return error;
	if (signal?.aborted) return new LlmError("agents-plugin-dsh: Codex turn aborted", "ABORTED");
	const message = error instanceof Error ? error.message : String(error);
	if (/not logged in|login|unauthori[sz]ed|\b401\b/i.test(message)) return new LlmError(`agents-plugin-dsh: Codex is not signed in; run \`codex login\`. ${message}`, "AUTH");
	if (/usage limit|rate limit|quota/i.test(message)) return new LlmError(`agents-plugin-dsh: ${message}`, "RATE_LIMIT");
	return new LlmError(`agents-plugin-dsh: Codex failed: ${message}`, "UNKNOWN");
}
function catalogModel(value) {
	if (value === null || typeof value !== "object") return void 0;
	const raw = value;
	if (typeof raw.id !== "string" || raw.id.length === 0 || raw.hidden === true) return void 0;
	const efforts = Array.isArray(raw.supportedReasoningEfforts) ? raw.supportedReasoningEfforts.flatMap((effort) => {
		const id = effort?.reasoningEffort;
		return typeof id === "string" && id.length > 0 ? [id] : [];
	}) : [];
	const modalities = Array.isArray(raw.inputModalities) ? raw.inputModalities.filter((item) => item === "text" || item === "image") : [];
	return {
		id: raw.id,
		name: typeof raw.displayName === "string" && raw.displayName.length > 0 ? raw.displayName : raw.id,
		...typeof raw.description === "string" && raw.description.length > 0 ? { description: raw.description } : {},
		inputModalities: modalities.length > 0 ? modalities : ["text"],
		efforts,
		...typeof raw.defaultReasoningEffort === "string" ? { defaultEffort: raw.defaultReasoningEffort } : {}
	};
}
/** A failure after Codex already acted; it must not be retried as a fresh turn. */
var StartedError = class extends Error {
	cause;
	constructor(cause) {
		super(cause instanceof Error ? cause.message : String(cause));
		this.cause = cause;
	}
};
var CodexAgentAdapter = class extends LlmAdapter {
	ctx;
	host;
	config;
	active = /* @__PURE__ */ new Set();
	catalog;
	pendingCatalog;
	constructor(ctx, host, config) {
		super();
		this.ctx = ctx;
		this.host = host;
		this.config = config;
	}
	providerInfo(provider) {
		return {
			id: provider,
			name: "Codex Agent (local)"
		};
	}
	providerRetryPolicy(_provider) {
		return NO_RETRY;
	}
	async listModels(provider) {
		return (await this.models()).map((model) => this.modelInfo(provider, model));
	}
	async resolveModel(provider, modelId) {
		const model = (await this.models().catch(() => [])).find((candidate) => candidate.id === modelId);
		return this.modelInfo(provider, model ?? {
			id: modelId,
			name: modelId,
			inputModalities: ["text", "image"],
			efforts: []
		});
	}
	async dispose() {
		for (const abort of [...this.active]) abort.abort(/* @__PURE__ */ new Error("provider disposed"));
		this.active.clear();
	}
	async *stream(options) {
		if (options.provider !== "codex-agent") throw new LlmError(`agents-plugin-dsh: unexpected provider ${JSON.stringify(options.provider)}`, "INVALID_CONFIG");
		if (options.purpose !== void 0) {
			yield* this.auxiliary(options);
			return;
		}
		yield* this.agentTurn(options);
	}
	modelInfo(provider, model) {
		return {
			provider,
			id: model.id,
			name: model.name,
			...model.description === void 0 ? {} : { description: model.description },
			inputModalities: [...model.inputModalities],
			context: { contextWindow: this.config.contextWindow },
			...model.efforts.length === 0 ? {} : { reasoning: {
				efforts: model.efforts.map((id) => ({
					id: ReasoningEffortId(id),
					name: id
				})),
				...model.defaultEffort === void 0 ? {} : { defaultEffort: ReasoningEffortId(model.defaultEffort) }
			} }
		};
	}
	async models() {
		if (this.config.models.length > 0) return this.config.models.map((id) => ({
			id,
			name: id,
			inputModalities: ["text", "image"],
			efforts: []
		}));
		if (this.catalog !== void 0 && Date.now() - this.catalog.at < CATALOG_TTL_MS) return this.catalog.models;
		this.pendingCatalog ??= this.loadCatalog().finally(() => {
			this.pendingCatalog = void 0;
		});
		return this.pendingCatalog;
	}
	async loadCatalog() {
		const connection = await this.connect(homedir(), void 0, async () => {
			throw new Error("no requests expected");
		});
		try {
			const models = [];
			let cursor = null;
			for (let page = 0; page < 10; page += 1) {
				const response = await connection.request("model/list", {
					limit: 100,
					...cursor === null ? {} : { cursor }
				});
				for (const entry of Array.isArray(response.data) ? response.data : []) {
					const model = catalogModel(entry);
					if (model !== void 0) models.push(model);
				}
				cursor = typeof response.nextCursor === "string" && response.nextCursor.length > 0 ? response.nextCursor : null;
				if (cursor === null) break;
			}
			this.catalog = {
				at: Date.now(),
				models
			};
			return models;
		} finally {
			await connection.close();
		}
	}
	connect(cwd, signal, onRequest) {
		return CodexConnection.open(this.ctx, {
			executable: this.config.executable,
			env: this.config.env,
			cwd,
			graceMs: this.config.disposeGraceMs,
			stderrMaxBytes: this.config.stderrMaxBytes,
			signal,
			onRequest
		});
	}
	async *agentTurn(options) {
		const sessionId = options.sessionId === void 0 ? void 0 : String(options.sessionId);
		const session = sessionId === void 0 ? void 0 : this.host.sessions.get(sessionId);
		if (sessionId === void 0 || session === void 0) throw new LlmError("agents-plugin-dsh: the native agent route needs a live DSH session", "INVALID_REQUEST");
		const cwd = session.header.cwd;
		if (cwd === void 0 || cwd.length === 0) throw new LlmError("agents-plugin-dsh: the DSH session has no working directory", "INVALID_REQUEST");
		const logger = this.ctx.logger("agents-plugin-dsh");
		const turn = {
			session,
			cwd,
			agent: this.host.agents.get(sessionId),
			recorder: new ActivityRecorder(await activitySink(this.ctx, session), "codex", randomUUID(), (error) => {
				logger.warn("activity record failed: %s", error instanceof Error ? error.message : String(error));
			})
		};
		turn.recorder.recoverInterrupted();
		let input = codexTurnInput(options.messages, CODEX_AGENT_PROVIDER, cwd, true, turn.recorder.sessions());
		let outcome;
		try {
			try {
				outcome = await this.runTurn(options, turn, input);
			} catch (error) {
				if (!(input.resume !== void 0 && !(error instanceof StartedError) && !options.signal?.aborted && error instanceof CodexRpcError && error.method === "thread/fork")) throw error;
				input = codexTurnInput(options.messages, CODEX_AGENT_PROVIDER, cwd, false);
				outcome = await this.runTurn(options, turn, input);
			}
		} catch (error) {
			turn.recorder.settleAll("interrupted");
			throw classify(error instanceof StartedError ? error.cause : error, options.signal);
		}
		turn.recorder.settleAll("interrupted");
		if (outcome.error !== void 0) throw classify(new Error(outcome.error), options.signal);
		if (outcome.interrupted && outcome.steered !== true) throw new LlmError("agents-plugin-dsh: Codex turn aborted", "ABORTED");
		const answer = outcome.steered === true ? STEERED_ANSWER : outcome.answer.length > 0 ? outcome.answer : "Done.";
		yield {
			type: "block-start",
			index: 0,
			blockType: "text"
		};
		yield {
			type: "text-delta",
			index: 0,
			text: answer
		};
		yield {
			type: "block-end",
			index: 0,
			block: {
				type: "text",
				text: answer
			}
		};
		if (outcome.usage !== void 0) yield {
			type: "usage",
			usage: outcome.usage
		};
		yield {
			type: "finish",
			reason: { kind: "stop" },
			...outcome.turnId === void 0 ? {} : { replayState: replayEnvelope({
				kind: "codex-agent",
				version: 1,
				threadId: outcome.threadId,
				turnId: outcome.turnId,
				cwd,
				...outcome.steered === true ? { steered: true } : {}
			}) }
		};
	}
	/** Run one Codex turn to `turn/completed`. */
	async runTurn(options, turn, input) {
		const abort = new AbortController();
		this.active.add(abort);
		const onAbort = () => abort.abort(options.signal?.reason);
		options.signal?.addEventListener("abort", onAbort, { once: true });
		const timer = setTimeout(() => abort.abort(/* @__PURE__ */ new Error("agents-plugin-dsh: turn timeout")), this.config.turnTimeoutMs);
		timer.unref?.();
		const { recorder } = turn;
		const permissions = permissionContext(this.host, turn.session, turn.cwd, this.config.permissionMode);
		const grants = new Set(recorder.grants());
		const denied = /* @__PURE__ */ new Set();
		let translator;
		const requests = {
			prompter: createPrompter(this.host, turn.agent, abort.signal, "Codex"),
			permissions,
			item: (id) => translator?.item(id),
			grants,
			grant: (rules) => {
				for (const rule of rules) grants.add(rule);
				recorder.grant(rules);
			},
			denied,
			steer: (text) => steer(text)
		};
		let steer = () => {};
		let connection;
		let stopWatching = () => {};
		let stopListening = () => {};
		try {
			const content = await this.promptContent(input, options.signal);
			connection = await this.connect(turn.cwd, options.signal, (method, params) => handleCodexRequest(requests, method, params, abort.signal));
			const { sandbox, approvalPolicy } = codexSandbox(permissions.accessMode(), permissions.approvalPolicy());
			const threadParams = {
				cwd: turn.cwd,
				sandbox,
				approvalPolicy,
				model: options.model
			};
			const threadId = (input.resume === void 0 ? await connection.request("thread/start", threadParams) : await connection.request("thread/fork", {
				...threadParams,
				threadId: input.resume.threadId,
				lastTurnId: input.resume.turnId
			})).thread?.id;
			if (typeof threadId !== "string") throw new Error("Codex did not return a thread id");
			const run = new CodexRunTranslator(recorder, threadId, denied, this.config.limits);
			translator = run;
			const completed = new Promise((resolve) => {
				stopListening = connection.onNotification(({ method, params }) => {
					run.handle(method, params);
					if (method === "turn/completed" && params.threadId === threadId) resolve();
				});
			});
			const turnId = (await connection.request("turn/start", {
				threadId,
				input: content,
				...options.reasoningEffort === void 0 ? {} : { effort: options.reasoningEffort }
			})).turn?.id;
			const activeTurn = typeof turnId === "string" ? turnId : run.activeTurn;
			if (activeTurn !== void 0) recorder.session(threadId, turn.cwd, input.resume === void 0 ? null : codexReplayKey(input.resume), input.consumed, activeTurn);
			steer = (text) => {
				if (activeTurn === void 0 || connection === void 0) return;
				connection.request("turn/steer", {
					threadId,
					expectedTurnId: activeTurn,
					input: [{
						type: "text",
						text,
						text_elements: []
					}]
				}).catch(() => {});
			};
			let steered = false;
			const interrupt = () => {
				if (activeTurn === void 0 || connection === void 0) return;
				connection.request("turn/interrupt", {
					threadId,
					turnId: activeTurn
				}).catch(() => {});
			};
			stopWatching = watchSteering(this.ctx, turn.agent, () => {
				if (steered || run.result !== void 0) return;
				steered = true;
				run.interrupting();
				interrupt();
			});
			const aborted = new Promise((_resolve, reject) => {
				const fail = () => {
					interrupt();
					reject(abort.signal.reason);
				};
				if (abort.signal.aborted) fail();
				else abort.signal.addEventListener("abort", fail, { once: true });
			});
			try {
				await Promise.race([
					completed,
					connection.exited$(),
					aborted
				]);
			} catch (error) {
				throw run.started ? new StartedError(error) : error;
			}
			const outcome = run.result;
			if (outcome === void 0) throw new StartedError(/* @__PURE__ */ new Error("Codex ended without a result"));
			return steered ? {
				...outcome,
				steered: true,
				error: void 0
			} : outcome;
		} finally {
			stopWatching();
			stopListening();
			clearTimeout(timer);
			options.signal?.removeEventListener("abort", onAbort);
			this.active.delete(abort);
			abort.abort();
			await connection?.close();
		}
	}
	/** Prompt text plus the new message's images as data URLs. */
	async promptContent(input, signal) {
		const content = [{
			type: "text",
			text: composePrompt(input),
			text_elements: []
		}];
		for (const ref of input.images) {
			const stored = await this.host.attachments.readImage(ref, signal);
			content.push({
				type: "image",
				url: `data:${stored.ref.mediaType};base64,${Buffer.from(stored.data).toString("base64")}`
			});
		}
		return content;
	}
	/** A single tool-free generation for helper requests (titles, summaries). */
	async *auxiliary(options) {
		const { system, prompt } = renderAuxiliary(options.messages);
		let connection;
		let answer = "";
		let usage;
		try {
			connection = await this.connect(homedir(), options.signal, async () => ({ decision: "decline" }));
			const threadId = (await connection.request("thread/start", {
				cwd: homedir(),
				sandbox: "read-only",
				approvalPolicy: "never",
				ephemeral: true,
				model: options.model,
				developerInstructions: ["Answer the request directly in plain text. Do not run commands, read files, or call any tool.", ...system === void 0 ? [] : [system]].join("\n\n")
			})).thread?.id;
			if (typeof threadId !== "string") throw new Error("Codex did not return a thread id");
			const run = new CodexRunTranslator(new ActivityRecorder({
				append: () => {},
				records: () => []
			}, "codex", randomUUID()), threadId);
			const completed = new Promise((resolve) => {
				connection.onNotification(({ method, params }) => {
					run.handle(method, params);
					if (method === "turn/completed") resolve();
				});
			});
			await connection.request("turn/start", {
				threadId,
				input: [{
					type: "text",
					text: prompt.length > 0 ? prompt : "(empty)",
					text_elements: []
				}]
			});
			await Promise.race([completed, connection.exited$()]);
			const outcome = run.result;
			if (outcome?.error !== void 0) throw new Error(outcome.error);
			answer = outcome?.answer ?? "";
			usage = outcome?.usage;
		} catch (error) {
			throw classify(error, options.signal);
		} finally {
			await connection?.close();
		}
		yield {
			type: "block-start",
			index: 0,
			blockType: "text"
		};
		yield {
			type: "text-delta",
			index: 0,
			text: answer
		};
		yield {
			type: "block-end",
			index: 0,
			block: {
				type: "text",
				text: answer
			}
		};
		if (usage !== void 0) yield {
			type: "usage",
			usage
		};
		yield {
			type: "finish",
			reason: { kind: "stop" }
		};
	}
};
// src/index.ts
const name = "agents-plugin-dsh";
const inject = [
	"llm",
	"subprocess",
	"sessions",
	"agents",
	"approval",
	"userQuestions",
	"attachments"
];
const CodexConfig = z.object({
	enabled: z.boolean().default(true),
	executable: z.string().default("codex"),
	env: z.dict(z.string()).default({}),
	models: z.array(z.string()).default([]),
	permissionMode: z.union([
		"follow-dsh",
		"ask",
		"acceptEdits",
		"bypassPermissions"
	]).default("follow-dsh")
});
const Config = z.object({
	claudeEnabled: z.boolean().default(true),
	codex: CodexConfig.default({}),
	executable: z.string().default("claude"),
	baseUrl: z.string().default(""),
	authToken: z.string().role("secret").default(""),
	apiKey: z.string().role("secret").default(""),
	env: z.dict(z.string()).default({}),
	models: z.array(z.string()).default([
		"claude-opus-5-5",
		"claude-sonnet-5-5",
		"claude-haiku-5-5"
	]),
	permissionMode: z.union([
		"follow-dsh",
		"ask",
		"acceptEdits",
		"bypassPermissions"
	]).default("follow-dsh"),
	allowedTools: z.array(z.string()).default([]),
	nativeSettings: z.boolean().default(true),
	turnTimeoutMs: z.number().default(36e5),
	disposeGraceMs: z.number().default(3e3),
	stderrMaxBytes: z.number().default(16384),
	outputMaxChars: z.number().default(DEFAULT_CLIP_LIMITS.outputChars),
	contextWindow: z.number().default(1e6)
});
function positive(value, field) {
	if (!Number.isFinite(value) || value <= 0) throw new Error(`agents-plugin-dsh: ${field} must be positive and finite`);
	return value;
}
function apply(ctx, config) {
	const resolved = config;
	const host = ctx;
	const limits = {
		...DEFAULT_CLIP_LIMITS,
		outputChars: positive(resolved.outputMaxChars, "outputMaxChars")
	};
	const shared = {
		turnTimeoutMs: positive(resolved.turnTimeoutMs, "turnTimeoutMs"),
		disposeGraceMs: positive(resolved.disposeGraceMs, "disposeGraceMs"),
		stderrMaxBytes: positive(resolved.stderrMaxBytes, "stderrMaxBytes"),
		contextWindow: positive(resolved.contextWindow, "contextWindow"),
		limits
	};
	if (resolved.claudeEnabled) applyClaude(ctx, host, resolved, shared);
	const codex = resolved.codex;
	if (codex.enabled) {
		if (codex.executable.trim().length === 0) throw new Error("agents-plugin-dsh: codex.executable must be non-empty");
		for (const key of Object.keys(codex.env)) if (key.toUpperCase() === "CODEX_INTERNAL_ORIGINATOR_OVERRIDE") throw new Error(`agents-plugin-dsh: codex.env.${key} is reserved for the plugin client identity`);
		const adapter = new CodexAgentAdapter(ctx, host, {
			...shared,
			executable: codex.executable,
			env: codex.env,
			models: codex.models.map((id) => id.trim()).filter((id) => id.length > 0),
			permissionMode: codex.permissionMode
		});
		ctx.llm.registerAdapter([CODEX_AGENT_PROVIDER], adapter);
		ctx.effect(() => () => adapter.dispose(), "agents-plugin-dsh: stop active Codex turns");
	}
}
function applyClaude(ctx, host, resolved, shared) {
	const models = resolved.models.map((id) => id.trim()).filter((id) => id.length > 0);
	if (models.length === 0) throw new Error("agents-plugin-dsh: models must list at least one model id");
	const adapter = new ClaudeAgentAdapter(ctx, host, {
		executable: resolved.executable,
		baseUrl: resolved.baseUrl,
		authToken: resolved.authToken,
		apiKey: resolved.apiKey,
		env: resolved.env,
		discovery: false,
		models,
		permissionMode: resolved.permissionMode,
		allowedTools: resolved.allowedTools.map((rule) => rule.trim()).filter((rule) => rule.length > 0),
		nativeSettings: resolved.nativeSettings,
		...shared
	});
	ctx.llm.registerAdapter([CLAUDE_AGENT_PROVIDER], adapter);
	ctx.effect(() => () => adapter.dispose(), "agents-plugin-dsh: stop active Claude Code turns");
}
export { CLAUDE_AGENT_PROVIDER, CODEX_AGENT_PROVIDER, ClaudeAgentAdapter, CodexAgentAdapter, Config, apply, inject, name };

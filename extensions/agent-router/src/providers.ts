/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// What each command-line agent is called with and how its JSON stream reads.
// No vscode import here, so this file can be tested with plain node.

export type ProviderId = 'claude' | 'codex' | 'muse' | 'agy' | 'grok';
export const PROVIDERS: readonly ProviderId[] = ['claude', 'codex', 'muse', 'agy', 'grok'];

export const PROVIDER_LABEL: Record<ProviderId, string> = {
	claude: 'Claude',
	codex: 'Codex',
	muse: 'Muse',
	agy: 'Antigravity',
	grok: 'Grok',
};

export type Tier = 1 | 2 | 3;

export interface ModelInfo {
	readonly provider: ProviderId;
	/** The id the CLI takes with --model. */
	readonly id: string;
	readonly name: string;
	readonly contextWindow: number;
	/** 1 cheap and fast, 2 standard, 3 strongest. */
	readonly tier: Tier;
}

/** `read`: may read files only. `write`: may edit files and run commands in the workspace. */
export type Access = 'read' | 'write';

export interface RunSpec {
	readonly provider: ProviderId;
	readonly model: string;
	readonly prompt: string;
	readonly promptFile: string;
	readonly cwd: string;
	readonly sessionId?: string;
	readonly access: Access;
	/** Antigravity and Grok cannot ask for permission headless; this lets them act without asking. */
	readonly unattended: boolean;
	/** The model this one's helpers run on. Only Claude's CLI can put helpers on another model. */
	readonly helperModel?: string;
	/** Where the helper's definition was written, when there is a helper. */
	readonly helperFile?: string;
}

export interface Invocation {
	readonly args: string[];
	readonly env?: Readonly<Record<string, string>>;
	/** Text written to the child's stdin, then stdin is closed. */
	readonly stdin?: string;
}

export type AgentEvent =
	| { kind: 'session'; id: string }
	| { kind: 'text'; text: string }
	| { kind: 'tool'; id: string; name: string; state: 'start' | 'done' | 'error'; detail?: string; /** Done by a helper, not by the model itself. */ helper?: boolean }
	| { kind: 'file'; path: string }
	| { kind: 'usage'; input: number; cached: number; output: number; costUsd?: number; contextTokens?: number; contextWindow?: number; exact: boolean; /** The part of the totals that other models than the main one used. */ others?: { input: number; cached: number; output: number } }
	| { kind: 'error'; message: string };

// Every child gets these. Each CLI reads the ones it knows and ignores the rest.
export const PRIVATE_ENV: Readonly<Record<string, string>> = Object.freeze({
	DO_NOT_TRACK: '1',
	DISABLE_TELEMETRY: '1',
	DISABLE_ERROR_REPORTING: '1',
	CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
	DISABLE_BUG_COMMAND: '1',
	GROK_TELEMETRY_DISABLED: '1',
	NO_UPDATE_NOTIFIER: '1',
});

// Muse trains on your code unless contributor mode is off; it is forced off on every call.
export const MUSE_PRIVACY_ARGS: readonly string[] = Object.freeze([
	'--contributor-mode', 'off',
	'-c', 'telemetry.enabled=false',
	'-c', 'tui.feedback_enabled=false',
	'--no-foreign-personal-context',
]);

/** Tools whose helpers can run on a cheaper model than the one that leads. */
export const HELPER_PROVIDERS: readonly ProviderId[] = Object.freeze(['claude']);

/**
 * The helper the leading model can call. It looks and tests but has no edit tools: the lead writes the code.
 * The user's rules are in it word for word, because leading models often forget to pass them on.
 */
export function helperDefinition(rules: string): string {
	return JSON.stringify({
		helper: {
			description: 'Fast, cheap helper. Finds and explains code, reproduces bugs, runs tests and reports back. Cannot edit files.',
			prompt: [
				'You help another model that works on a larger task. Do only what it asks. Do not change project files.',
				'Report in at most 150 words: the facts it needs, with file paths, line numbers and exact error messages. Say so if you did not find something.',
				rules,
			].filter(Boolean).join('\n\n'),
			tools: ['Read', 'Grep', 'Glob', 'Bash'],
		},
	});
}

export function buildInvocation(s: RunSpec): Invocation {
	const write = s.access === 'write';
	switch (s.provider) {
		case 'claude': {
			const args = ['-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages'];
			if (s.model) { args.push('--model', s.model); }
			if (s.sessionId) { args.push('--resume', s.sessionId); }
			// Headless Claude denies anything that would need a prompt, so `default`
			// can still read; acceptEdits lets it change files in the workspace.
			args.push('--permission-mode', write ? 'acceptEdits' : 'plan');
			if (!s.helperModel || !s.helperFile) { return { args, stdin: s.prompt }; }
			args.push('--agents', s.helperFile);
			// Without FORCE the leading model could still start a helper as strong as itself, and in
			// the background it would answer before the helper is done.
			return { args, stdin: s.prompt, env: { CLAUDE_CODE_SUBAGENT_MODEL: s.helperModel, CLAUDE_CODE_SUBAGENT_MODEL_FORCE: '1', CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1' } };
		}
		case 'codex': {
			const sandbox = write ? 'workspace-write' : 'read-only';
			// `exec resume` has no --sandbox, so the sandbox goes in as a config value on both.
			const common = ['--json', '--skip-git-repo-check', '-c', `sandbox_mode="${sandbox}"`, '-c', 'approval_policy="never"', '-c', 'analytics.enabled=false'];
			if (s.model) { common.push('-m', s.model); }
			const args = s.sessionId
				? ['exec', 'resume', ...common, s.sessionId, '-']
				: ['exec', ...common, '-'];
			return { args, stdin: s.prompt };
		}
		case 'muse': {
			const args = ['exec', '--json', '--prompt-file', s.promptFile, '--workspace', s.cwd, '--disable-approval', '--disable-web-tools'];
			if (s.sessionId) { args.push('--session-id', s.sessionId); }
			if (s.model) { args.push('--model', s.model); }
			if (!write) { args.push('--disable-write', '--disable-shell'); }
			args.push(...MUSE_PRIVACY_ARGS);
			return { args };
		}
		case 'agy': {
			const args = ['--output-format', 'stream-json'];
			if (s.model) { args.push('--model', s.model); }
			if (s.sessionId) { args.push('--conversation', s.sessionId); }
			if (write && s.unattended) { args.push('--sandbox', '--dangerously-skip-permissions'); }
			args.push('-p', s.prompt);
			return { args };
		}
		case 'grok': {
			const args = ['--output-format', 'streaming-json', '--cwd', s.cwd, '--disable-web-search'];
			if (s.model) { args.push('-m', s.model); }
			if (s.sessionId) { args.push('-r', s.sessionId); }
			args.push('--permission-mode', write ? (s.unattended ? 'auto' : 'default') : 'plan');
			args.push('--prompt-file', s.promptFile);
			return { args };
		}
	}
}

/** Arguments that list models without a paid call. */
export function listModelsArgs(p: ProviderId): string[] | undefined {
	switch (p) {
		case 'codex': return ['debug', 'models'];
		case 'muse': return ['exec', '--list-models', ...MUSE_PRIVACY_ARGS];
		case 'agy': return ['models'];
		case 'grok': return ['models'];
		case 'claude': return undefined;
	}
}

// Claude's CLI takes aliases; it has no free model list.
const CLAUDE_MODELS: { id: string; name: string; tier: Tier; window: number }[] = [
	{ id: 'haiku', name: 'Claude Haiku', tier: 1, window: 200_000 },
	{ id: 'sonnet', name: 'Claude Sonnet', tier: 2, window: 200_000 },
	{ id: 'opus', name: 'Claude Opus', tier: 3, window: 200_000 },
];

/** A best guess from the name; `agentRouter.models` overrides it. */
export function guessTier(p: ProviderId, id: string): Tier {
	const s = id.toLowerCase();
	// Effort variants of one model: `gemini-x-low` … `gemini-x-xhigh`.
	if (/-(low|minimal)$/.test(s)) { return 1; }
	if (/-(x?high|max)$/.test(s)) { return 3; }
	// Whole name parts only: `gemini` is not `mini`.
	const part = (words: string) => new RegExp(`(^|[-_.:/])(${words})([-_.:/]|$)`).test(s);
	if (part('haiku|mini|nano|flash|lite|luna|spark|fast')) { return 1; }
	if (part('opus|astra|wonder|ultra|max|heavy|pro')) { return 3; }
	if (p === 'grok' && /grok-4\.6/.test(s)) { return 3; }
	return 2;
}

function titleCase(id: string): string {
	return id.split(/[-_]/).map(w => /^\d/.test(w) ? w : w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
}

const DEFAULT_WINDOW: Record<ProviderId, number> = {
	claude: 200_000, codex: 272_000, muse: 200_000, agy: 1_000_000, grok: 256_000,
};

export function parseModelList(p: ProviderId, out: string): ModelInfo[] {
	const mk = (id: string, name: string, window?: number): ModelInfo =>
		({ provider: p, id, name, contextWindow: window || DEFAULT_WINDOW[p], tier: guessTier(p, id) });
	const seen = new Set<string>();
	const res: ModelInfo[] = [];
	const add = (m: ModelInfo) => { if (m.id && !seen.has(m.id)) { seen.add(m.id); res.push(m); } };

	if (p === 'claude') {
		for (const m of CLAUDE_MODELS) { add({ provider: p, id: m.id, name: m.name, contextWindow: m.window, tier: m.tier }); }
		return res;
	}
	if (p === 'codex') {
		try {
			const d = JSON.parse(out);
			const list: any[] = Array.isArray(d) ? d : (d.models || []);
			for (const m of list) {
				if (!m?.slug || m.visibility === 'hide') { continue; }
				add(mk(String(m.slug), String(m.display_name || m.slug), Number(m.context_window) || undefined));
			}
		} catch { /* not JSON: no models */ }
		return res;
	}
	for (const raw of String(out || '').split(/\r?\n/)) {
		// `* grok-4.6 (default)`, `- grok-4.5`, `id<TAB>label`, or a bare id.
		const line = raw.trim().replace(/^[-*•]\s*/, '');
		if (!line || /^(available models|default model|you are not)/i.test(line)) { continue; }
		const split = /\t|\s{2,}|\s+\(/.exec(line);
		const id = (split ? line.slice(0, split.index) : line).trim();
		if (!/^[a-z0-9][a-z0-9._:/-]*$/i.test(id)) { continue; }
		let label = split ? line.slice(split.index + split[0].length).replace(/\)$/, '').trim() : '';
		if (!label || /^default$/i.test(label)) { label = titleCase(id); }
		add(mk(id, label));
	}
	return res;
}

// ---- stream parsers --------------------------------------------------------

export interface StreamParser {
	line(line: string): AgentEvent[];
}

const num = (v: unknown): number => (typeof v === 'number' && isFinite(v) ? v : Number(v) || 0);

/** Claude `-p --output-format stream-json --include-partial-messages`. */
export function claudeParser(): StreamParser {
	let sawDelta = false;
	let lastPrompt = 0;
	let mainModel = '';
	// A run can end more than once, when something it started finishes later. Cost and
	// per-model numbers are running totals, so only what is new counts.
	let costSoFar = 0;
	let othersSoFar = { input: 0, cached: 0, output: 0 };
	const toolNames = new Map<string, string>();
	return {
		line(l) {
			const e = JSON.parse(l);
			const out: AgentEvent[] = [];
			// A helper's messages: its steps are worth showing, but its text and its
			// context are not this conversation's.
			const helper = !!e.parent_tool_use_id || undefined;
			if (e.type === 'system' && typeof e.model === 'string') { mainModel = e.model; }
			if (e.session_id && (e.type === 'system' || e.type === 'result')) { out.push({ kind: 'session', id: String(e.session_id) }); }
			if (e.type === 'stream_event') {
				const d = e.event?.delta;
				if (!helper && e.event?.type === 'content_block_delta' && d?.type === 'text_delta' && d.text) {
					sawDelta = true;
					out.push({ kind: 'text', text: d.text });
				}
			} else if (e.type === 'assistant') {
				const u = e.message?.usage;
				if (u && !helper) { lastPrompt = num(u.input_tokens) + num(u.cache_read_input_tokens) + num(u.cache_creation_input_tokens); }
				for (const c of e.message?.content || []) {
					if (c.type === 'text' && c.text && !sawDelta && !helper) { out.push({ kind: 'text', text: c.text }); }
					if (c.type === 'tool_use') {
						toolNames.set(c.id, c.name);
						const detail = c.input?.file_path || c.input?.command || c.input?.pattern || c.input?.path || c.input?.description;
						out.push({ kind: 'tool', id: c.id, name: c.name, state: 'start', detail: detail ? String(detail) : undefined, helper });
						if (/^(Edit|Write|MultiEdit|NotebookEdit)$/.test(c.name) && c.input?.file_path) { out.push({ kind: 'file', path: String(c.input.file_path) }); }
					}
				}
				// A new message after deltas: the next text block streams again.
				if (!helper) { sawDelta = false; }
			} else if (e.type === 'user') {
				for (const c of e.message?.content || []) {
					if (c.type === 'tool_result') {
						out.push({ kind: 'tool', id: c.tool_use_id, name: toolNames.get(c.tool_use_id) || 'tool', state: c.is_error ? 'error' : 'done', helper });
					}
				}
			} else if (e.type === 'result') {
				const u = e.usage || {};
				const cached = num(u.cache_read_input_tokens);
				const main = { input: num(u.input_tokens) + cached + num(u.cache_creation_input_tokens), cached, output: num(u.output_tokens) };
				// `usage` leaves helpers out; `modelUsage` has every model of the turn.
				const total = { input: 0, cached: 0, output: 0 };
				let window = 0;
				for (const [id, m] of Object.entries<any>(e.modelUsage || {})) {
					if (!mainModel || id === mainModel) { window ||= num(m?.contextWindow); continue; }
					total.input += num(m?.inputTokens) + num(m?.cacheReadInputTokens) + num(m?.cacheCreationInputTokens);
					total.cached += num(m?.cacheReadInputTokens);
					total.output += num(m?.outputTokens);
				}
				const newer = (now: number, then: number) => Math.max(0, now - then);
				const others = { input: newer(total.input, othersSoFar.input), cached: newer(total.cached, othersSoFar.cached), output: newer(total.output, othersSoFar.output) };
				othersSoFar = total;
				const cost = typeof e.total_cost_usd === 'number' ? newer(e.total_cost_usd, costSoFar) : undefined;
				costSoFar += cost || 0;
				out.push({
					kind: 'usage',
					input: main.input + others.input,
					cached: main.cached + others.cached,
					output: main.output + others.output,
					others: others.input ? others : undefined,
					costUsd: cost,
					contextTokens: lastPrompt || undefined,
					contextWindow: window || undefined,
					exact: true,
				});
				if (e.is_error || (e.subtype && e.subtype !== 'success')) {
					out.push({ kind: 'error', message: String(e.result || e.subtype || 'Claude stopped with an error.') });
				}
			}
			return out;
		},
	};
}

/** Codex `exec --json`. */
export function codexParser(): StreamParser {
	let calls = 0;
	return {
		line(l) {
			const e = JSON.parse(l);
			const out: AgentEvent[] = [];
			const it = e.item || {};
			switch (e.type) {
				case 'thread.started':
					if (e.thread_id) { out.push({ kind: 'session', id: String(e.thread_id) }); }
					break;
				case 'item.started':
				case 'item.updated':
				case 'item.completed': {
					const done = e.type === 'item.completed';
					if (it.type === 'agent_message' && done && it.text) {
						out.push({ kind: 'text', text: String(it.text) + '\n\n' });
					} else if (it.type === 'command_execution') {
						if (e.type === 'item.started') { calls++; }
						if (e.type !== 'item.updated') {
							const failed = done && (it.status === 'failed' || (typeof it.exit_code === 'number' && it.exit_code !== 0));
							out.push({ kind: 'tool', id: String(it.id), name: 'shell', state: done ? (failed ? 'error' : 'done') : 'start', detail: it.command ? String(it.command) : undefined });
						}
					} else if (it.type === 'file_change' && done) {
						for (const c of it.changes || []) { if (c?.path) { out.push({ kind: 'file', path: String(c.path) }); } }
						out.push({ kind: 'tool', id: String(it.id), name: 'edit', state: it.status === 'failed' ? 'error' : 'done', detail: (it.changes || []).map((c: any) => c.path).join(', ') });
					} else if ((it.type === 'mcp_tool_call' || it.type === 'web_search') && e.type !== 'item.updated') {
						if (e.type === 'item.started') { calls++; }
						const name = it.type === 'web_search' ? 'web search' : `${it.server}.${it.tool}`;
						out.push({ kind: 'tool', id: String(it.id), name, state: done ? (it.status === 'failed' ? 'error' : 'done') : 'start', detail: it.query });
					} else if (it.type === 'error' && done) {
						out.push({ kind: 'error', message: String(it.message) });
					}
					break;
				}
				case 'turn.completed': {
					const u = e.usage || {};
					const input = num(u.input_tokens);
					// Codex adds every model call of the turn together. Each call re-sends the
					// context, so the last one is about the average plus a third.
					const perCall = input / Math.max(1, calls + 1);
					out.push({ kind: 'usage', input, cached: num(u.cached_input_tokens), output: num(u.output_tokens), contextTokens: Math.min(input, Math.round(perCall * 1.3)), exact: false });
					calls = 0;
					break;
				}
				case 'turn.failed':
					out.push({ kind: 'error', message: String(e.error?.message || 'Codex turn failed.') });
					break;
				case 'error':
					out.push({ kind: 'error', message: String(e.message || 'Codex error.') });
					break;
			}
			return out;
		},
	};
}

const MUSE_FAIL = new Set(['failed', 'cancelled', 'rejected', 'timed_out', 'aborted', 'denied']);

/** Muse `exec --json`: MSP records. */
export function museParser(): StreamParser {
	const names = new Map<string, string>();
	let tasks = 0;
	return {
		line(l) {
			const e = JSON.parse(l);
			const out: AgentEvent[] = [];
			const p = e.payload || {};
			const t: string = e.payload_type || '';
			if (e.stream?.kind === 'session' && e.stream.id) { out.push({ kind: 'session', id: String(e.stream.id) }); }
			if (t === 'run.output.delta' && p.text) {
				out.push({ kind: 'text', text: String(p.text) });
			} else if (t.startsWith('task.lifecycle.')) {
				const k = t.slice('task.lifecycle.'.length);
				const id = String(e.stream?.id || p.task_id || '');
				if (k === 'proposed') { names.set(id, String(p.task_kind || p.kind || 'task')); }
				const name = names.get(id) || String(p.task_kind || 'task');
				if (k === 'started') { tasks++; out.push({ kind: 'tool', id, name, state: 'start', detail: p.summary || p.path || p.command }); }
				else if (k === 'completed') { out.push({ kind: 'tool', id, name, state: 'done' }); }
				else if (MUSE_FAIL.has(k)) { out.push({ kind: 'tool', id, name, state: 'error', detail: p.reason }); }
			} else if (t === 'run.usage') {
				let input = 0, cached = 0, output = 0;
				for (const m of p.models || []) { input += num(m.input_tokens); cached += num(m.cached_tokens); output += num(m.output_tokens) + num(m.reasoning_tokens); }
				const perCall = input / Math.max(1, tasks + 1);
				out.push({ kind: 'usage', input, cached, output, contextTokens: Math.min(input, Math.round(perCall * 1.3)), exact: false });
			} else if (t === 'run.terminal.failed' || t === 'run.terminal.cancelled') {
				out.push({ kind: 'error', message: String(p.reason || p.text || 'Muse stopped.') });
			}
			return out;
		},
	};
}

/** Antigravity `--output-format stream-json`. */
export function agyParser(): StreamParser {
	let lastUsage: any;
	return {
		line(l) {
			const e = JSON.parse(l);
			const out: AgentEvent[] = [];
			const cid = e.init?.conversation_id || e.step_update?.conversation_id || e.result?.conversation_id;
			if (cid) { out.push({ kind: 'session', id: String(cid) }); }
			if (e.event === 'step_update') {
				const s = e.step_update || {};
				if (s.step_type === 'tool') {
					const st = String(s.state || '').toUpperCase();
					out.push({ kind: 'tool', id: String(s.step_index), name: s.tool_name || 'tool', state: st === 'ERROR' ? 'error' : /DONE|COMPLETE|SUCCESS/.test(st) ? 'done' : 'start' });
				} else if (s.text_delta) {
					out.push({ kind: 'text', text: String(s.text_delta) });
				}
				if (s.usage) { lastUsage = s.usage; }
			} else if (e.event === 'result') {
				const r = e.result || {};
				const u = r.usage || lastUsage || {};
				out.push({
					kind: 'usage',
					input: num(u.input_tokens),
					cached: num(u.cache_read_tokens),
					output: num(u.output_tokens) + num(u.thinking_tokens),
					contextTokens: lastUsage ? num(lastUsage.input_tokens) || undefined : undefined,
					exact: !!r.usage,
				});
				if (String(r.status).toUpperCase() === 'ERROR') { out.push({ kind: 'error', message: String(r.error || 'Antigravity stopped with an error.') }); }
			}
			return out;
		},
	};
}

/**
 * Grok's headless JSON is not documented. Read what is there: session ids, text,
 * tool calls and usage under the common names, and fall back to plain lines.
 */
export function grokParser(): StreamParser {
	let streamed = false;
	let sawUsage = false;
	return {
		line(l) {
			let e: any;
			try { e = JSON.parse(l); } catch { return [{ kind: 'text', text: l + '\n' }]; }
			const out: AgentEvent[] = [];
			const sid = e.session_id || e.sessionId || e.session?.id;
			if (sid) { out.push({ kind: 'session', id: String(sid) }); }
			const type = String(e.type || e.event || '');
			// Grok Build streams `{type:'text', data}` chunks; `thought` chunks are its reasoning and stay hidden.
			const delta = e.delta?.text ?? e.text_delta ?? (type === 'text' && typeof e.data === 'string' ? e.data : undefined) ?? (type.includes('delta') ? e.text ?? e.content : undefined);
			if (typeof delta === 'string' && delta) {
				streamed = true;
				out.push({ kind: 'text', text: delta });
			} else if (!streamed && /result|final|message|assistant/.test(type)) {
				const text = e.result ?? e.text ?? (typeof e.content === 'string' ? e.content : undefined);
				if (typeof text === 'string' && text) { out.push({ kind: 'text', text }); }
			}
			if (/tool/.test(type) && (e.name || e.tool_name)) {
				const st = /end|result|done|complete/.test(type) ? (e.is_error || e.error ? 'error' : 'done') : 'start';
				out.push({ kind: 'tool', id: String(e.id || e.tool_call_id || e.name), name: String(e.name || e.tool_name), state: st });
			}
			const u = e.usage;
			// The closing `end` line repeats the turn's total; per-call lines were already counted.
			if (u && typeof u === 'object' && !(type === 'end' && sawUsage)) {
				sawUsage = true;
				out.push({ kind: 'usage', input: num(u.input_tokens ?? u.prompt_tokens), cached: num(u.cached_tokens ?? u.cache_read_input_tokens), output: num(u.output_tokens ?? u.completion_tokens), costUsd: typeof e.cost_usd === 'number' ? e.cost_usd : undefined, exact: true });
			}
			if (e.is_error || type === 'error') { out.push({ kind: 'error', message: String(e.error?.message || e.error || e.message || 'Grok stopped with an error.') }); }
			return out;
		},
	};
}

export function parserFor(p: ProviderId): StreamParser {
	switch (p) {
		case 'claude': return claudeParser();
		case 'codex': return codexParser();
		case 'muse': return museParser();
		case 'agy': return agyParser();
		case 'grok': return grokParser();
	}
}

// ---- errors ----------------------------------------------------------------

export type ErrorClass = 'quota' | 'tooLong' | 'auth' | 'other';

/** Out of credits and "request too long" need different answers, so they are told apart. */
export function classifyError(message: string): ErrorClass {
	const m = message.toLowerCase();
	if (/context.{0,20}(length|window|limit)|too long|prompt is too long|maximum context|token limit exceeded|input too large/.test(m)) { return 'tooLong'; }
	if (/rate.?limit|429|quota|usage limit|limit reached|credit|billing|402|insufficient|exhausted|overloaded|try again (in|later)/.test(m)) { return 'quota'; }
	if (/not (logged|signed) in|unauthori[sz]ed|401|authenticat|login required|please log ?in/.test(m)) { return 'auth'; }
	return 'other';
}

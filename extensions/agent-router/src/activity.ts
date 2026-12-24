/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// What the command-line tools did, read from the logs they keep on this computer.
// Nothing is sent anywhere, no model is asked, and the logs are never changed.

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { collectRules } from './router';

export type ActivityTool = 'claude' | 'codex' | 'grok' | 'agy';
export type StepKind = 'read' | 'search' | 'edit' | 'run' | 'check' | 'web' | 'helper' | 'summary' | 'other';

export interface Step {
	at: number;
	kind: StepKind;
	text: string;
	/** The command or path, longer than what is shown. */
	full: string;
	failed?: boolean;
	/** Done by a helper model, not by the one that answers. */
	helper?: boolean;
	/** A command that also changes files. */
	writes?: boolean;
	/** It checks them after changing them. */
	checksLast?: boolean;
}

/** What the logs can show about whether the work was done. */
export type Result = 'checked' | 'failed' | 'claimed' | 'text' | 'nochange' | 'stopped' | 'error' | 'running';

export interface Activity {
	id: string;
	tool: ActivityTool;
	session: string;
	cwd: string;
	start: number;
	end: number;
	asked: string;
	/** Everything the user said in this chat up to here, for the rules in it. */
	said: { text: string; at: number }[];
	models: string[];
	helperModels: string[];
	steps: Step[];
	/** Steps left out because there were too many. */
	more: number;
	files: string[];
	calls: number;
	input: number;
	cached: number;
	output: number;
	/** The most the main model had to read in one call. */
	context: number;
	helperTokens: number;
	/** Instruction and note files the tool put in front of the model. */
	given: { path: string; content: string; notes: boolean }[];
	givenKnown: boolean;
	notesRead: string[];
	notesWritten: string[];
	summaries: { at: number; before?: number; after?: number }[];
	answer: string;
	/** Set when the tool said the request ended, and how. */
	ended?: 'done' | 'stopped' | 'error';
	error?: string;
	/** Only the end of a very long chat was read. */
	partial: boolean;
}

export interface RuleView { text: string; from: string; state: 'kept' | 'broken' | 'unknown'; why: string; beforeSummary: boolean }

export const NOTES_FILE = 'project-notes.md';

const DAY = 86_400_000;
/** The most of one log that is read, from its end. */
const LIMIT = 400 * 1024 * 1024;
const HELPER_LIMIT = 24 * 1024 * 1024;
const MAX_LINE = 3_000_000;
const MAX_STEPS = 400;
const NOTE_PATH = /[\\/]memory(-v2)?[\\/]|(^|[\\/])project-notes\.md$/i;
/** Commands whose result says something about the work. */
const CHECK = /(^|[\s;&|(/])(pytest|jest|vitest|mocha|ava|tsc|eslint|oxlint|biome|ruff|mypy|pyright|clippy|ctest|phpunit|rspec|playwright test|py_compile|xcodebuild|msbuild)\b|\b(npm|pnpm|yarn|bun|npx|deno)\s+(run\s+|exec\s+)?[\w:.-]*(test|lint|check|build|compile|tsc|typecheck)|\b(cargo|go|dotnet|swift|mix|gradle|gradlew|mvn|sbt|zig)\b[^;&|\n]*\b(test|check|build|vet|verify|compile)\b|(^|[\s;&|])(make|ninja|cmake --build)\b|\bnode\s+(--test|--check|\S*test\S*)|\bpython3?\s+(-m\s+(unittest|pytest|compileall)|\S*test\S*)|\bgulp\s+[\w:-]*compile|\S*test\S*\.sh\b/i;
/** Failures that a pipe such as `| tail` hides from the exit code. */
const FAILED_OUTPUT = /(^|[^\d.])[1-9]\d* (tests? )?(failed|failing|failures?|errors?)\b|\berror TS\d+|^(FAIL|FAILED)\b|\bBUILD FAILED\b/im;
const REDIRECT = /(?:^|[^>&\d=-])>{1,2}\s*(?!&|\/dev\/|\/tmp\/|["']?\$)["']?(?=[^\s"'|;&()<>]*[a-z])(?![^\s"'|;&()<>]*\.(?:log|out|err|pid)\b)[^\s"'|;&()<>]*[./][^\s"'|;&()<>]*|\btee\s+(?:-a\s+)?(?!\/dev\/|\/tmp\/|["']?\$)\S+/ig;
const CHANGES = /\bsed\s+(-\w+\s+)*-i|\bgit\s+(apply|checkout|restore|revert|merge|mv|rm)\b|\bpatch\s+-p|<<writes>>/g;
/** A script given to an interpreter that writes files. */
const SCRIPT_WRITES = /\.write_text\(|\.write\(|\bopen\([^)]*["'][wa]["']|writeFileSync\(/;
/** Scratch work and the tools' own notes are not the project. */
const ASIDE = /\bcd\s+["']?(\/tmp\/|\$\w+|[^\s;&|]*[\\/]memory\b)|[\\/]memory[\\/][^\s;&|]*\.md/;
const NOT_THE_USER = /^\s*(<(task-notification|system-reminder|command-|local-command|bash-|user-prompt-submit|teammate|cross-session|environment_context|user_instructions|turn_aborted|SYSTEM_MESSAGE)|Caveat:|\[Request interrupted|\[SYSTEM|This session is being continued|Base directory for this skill|Tool loaded\.)/;

const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n) + '…' : s);
const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim();
const num = (x: unknown) => (typeof x === 'number' && Number.isFinite(x) ? x : 0);
const time = (x: unknown) => (typeof x === 'number' ? (x < 1e12 ? x * 1000 : x) : Date.parse(String(x)) || 0);
const inside = (p: string, root: string) => p === root || p.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
const push = <T>(list: T[], x: T | undefined | '') => { if (x && !list.includes(x as T)) { list.push(x as T); } };

/** What a command does: the text it only writes somewhere is not part of that. */
export function readCommand(command: string, ownCheck = ''): { check: boolean; writes: boolean; checksLast: boolean } {
	const shell = command.replace(/([^\n]*)<<-?\s*(['"]?)(\w+)\2([^\n]*)\n([\s\S]*?)(?:\n\3(?=\s|$)|$)/g, (_, before, _q, _w, rest, body) => `${before}${/\b(python3?|node|ruby|perl)\b/.test(before) && SCRIPT_WRITES.test(body) && !/scratchpad|\/tmp\/|[\\/]memory[\\/]/.test(before + body) ? ' <<writes>> ' : ' '}${rest}\n`)
		.replace(/\s-m\s+(["'])[\s\S]*?\1/g, ' ');
	const own = ownCheck ? shell.lastIndexOf(ownCheck) : -1;
	const check = Math.max(own, ...[...shell.matchAll(new RegExp(CHECK.source, 'gi'))].map(m => m.index));
	const write = ASIDE.test(shell) ? -1 : Math.max(-1, ...[...shell.matchAll(CHANGES), ...shell.matchAll(REDIRECT)].map(m => m.index));
	return { check: check >= 0, writes: write >= 0, checksLast: check > write };
}

/** Collects one tool's records into requests. */
class Reader {
	readonly done: Activity[] = [];
	private now: Activity | undefined;
	private readonly byCall = new Map<string, Step>();
	private readonly said: Activity['said'] = [];
	readonly given = new Map<string, Activity['given'][number]>();
	givenKnown = false;

	constructor(private readonly tool: ActivityTool, public session: string, public cwd: string, private readonly ownCheck: string) { }

	/** Filled in once the log is opened. */
	readonly info = { partial: false };

	get current(): Activity | undefined { return this.now; }

	begin(id: string, at: number, asked: string): Activity {
		this.finish();
		this.now = {
			id: `${this.tool}:${this.session}:${id}`, tool: this.tool, session: this.session, cwd: this.cwd, start: at, end: at, asked: '', said: this.said,
			models: [], helperModels: [], steps: [], more: 0, files: [], calls: 0, input: 0, cached: 0, output: 0, context: 0, helperTokens: 0,
			given: [], givenKnown: false, notesRead: [], notesWritten: [], summaries: [], answer: '', partial: this.info.partial,
		};
		if (asked) { this.ask(asked, at); }
		return this.now;
	}

	/** What the user asked, or added while the work was going on. */
	ask(text: string, at: number): void {
		const a = this.now;
		const t = text.trim();
		if (!a || !t) { return; }
		this.said.push({ text: clip(t, 20_000), at });
		const plain = t.replace(/<\/?pasted_content\b[^>]*>/g, '').trim();
		a.asked = clip(a.asked ? `${a.asked}\n\n${plain}` : plain, 8000);
	}

	touch(at: number): void { if (this.now && at > this.now.end) { this.now.end = at; } }

	step(callId: string, at: number, kind: StepKind, name: string, full: string): Step | undefined {
		const a = this.now;
		if (!a || (callId && this.byCall.has(callId))) { return undefined; }
		this.touch(at);
		const s: Step = { at, kind, text: clip(oneLine(name), 300), full: clip(full, 3000) };
		if (kind === 'run') {
			const c = readCommand(full, this.ownCheck);
			if (c.check) { s.kind = 'check'; }
			if (c.writes) { s.writes = true; s.checksLast = c.checksLast; }
			// Only whole paths of note files; written only when the command plainly writes to that one.
			for (const m of full.matchAll(/(>{1,2}\s*["']?|\bopen\(["'])?((?:~|\/)[^\s"'`=:*{}$]*[\\/]memory(?:-v2)?[\\/][^\s"'`;|)*{}$]*\.md)\b(["'],\s*["'][wa])?/g)) {
				push(m[1]?.startsWith('>') || m[3] || /\bsed\s+(-\w+\s+)*-i/.test(full) ? a.notesWritten : a.notesRead, m[2].replace(/^~/, os.homedir()));
			}
		}
		if (a.steps.length < MAX_STEPS) { a.steps.push(s); }
		else {
			// Keep what decides the result: the oldest look-around goes first.
			const i = a.steps.findIndex(x => ['read', 'search', 'web', 'other'].includes(x.kind));
			a.steps.splice(i < 0 ? 0 : i, 1);
			a.steps.push(s);
			a.more++;
		}
		if (callId) { this.byCall.set(callId, s); }
		return s;
	}

	file(callId: string, at: number, kind: 'read' | 'edit', p: string): void {
		const a = this.now;
		if (!a) { return; }
		const full = path.isAbsolute(p) ? p : path.join(this.cwd || '/', p);
		const shown = this.cwd && inside(full, this.cwd) ? path.relative(this.cwd, full) || '.' : full.replace(os.homedir(), '~');
		this.step(callId, at, kind, shown, full);
		if (NOTE_PATH.test(full)) { push(kind === 'edit' ? a.notesWritten : a.notesRead, full); }
		else if (kind === 'edit') { push(a.files, full); }
	}

	outcome(callId: string, at: number, failed: boolean, output: string): void {
		const s = this.byCall.get(callId);
		this.touch(at);
		if (s) { s.failed = failed || (s.kind === 'check' && FAILED_OUTPUT.test(output)); }
	}

	summary(at: number, before?: number, after?: number): void {
		if (!this.now) { return; }
		this.now.summaries.push({ at, before, after });
		this.step('', at, 'summary', before && after ? `Chat summarized: ${Math.round(before / 1000)}K tokens cut to ${Math.round(after / 1000)}K` : 'Chat summarized to make room', '');
	}

	finish(ended?: Activity['ended'], error?: string): void {
		const a = this.now;
		if (!a) { return; }
		if (ended) { a.ended = ended; }
		if (error) { a.error = clip(oneLine(error), 400); }
		a.given = [...this.given.values()];
		a.givenKnown = this.givenKnown;
		a.answer = a.answer.trim();
		if (a.asked || a.steps.length) { this.done.push(a); }
		this.now = undefined;
	}
}

const CHUNK = 4 * 1024 * 1024;

/** The first time written at or after a place in a log. */
async function timeAt(h: fs.promises.FileHandle, pos: number): Promise<number> {
	const buf = Buffer.alloc(CHUNK);
	const { bytesRead } = await h.read(buf, 0, CHUNK, pos);
	const t = /\n\{(?:"timestamp":"([^"]+)"|[^\n]*?"timestamp":"(\d{4}-[^"]+)")/.exec(buf.toString('latin1', 0, bytesRead));
	return t ? Date.parse(t[1] ?? t[2]) || 0 : 0;
}

/** Where to start so that everything since a moment is read, going back at most `limit` bytes. */
async function startOf(h: fs.promises.FileHandle, size: number, w: Window): Promise<number> {
	for (let back = Math.min(8 * CHUNK, w.limit); ; back = Math.min(back * 2, w.limit)) {
		if (back >= size) { return 0; }
		if (back >= w.limit) { return size - w.limit; }
		const t = await timeAt(h, size - back);
		if (t && t < w.since) { return size - back; }
	}
}

/** How far back to read: to a moment, or to a number of bytes from the end. */
export interface Window { since: number; limit: number }

/**
 * The records of a `.jsonl` file. Logs can be hundreds of megabytes, mostly things not needed here, so
 * a line is only decoded when its first characters are of a wanted kind.
 */
async function* records(file: string, w: Window, info: { partial: boolean }, wanted: RegExp): AsyncGenerator<any> {
	const h = await fs.promises.open(file);
	try {
		const { size } = await h.stat();
		let pos = await startOf(h, size, w);
		info.partial = pos > 0;
		// The first line after a jump is half a record.
		let skip = pos > 0;
		let rest: Buffer[] = [];
		let restLength = 0;
		while (pos < size) {
			const buf = Buffer.allocUnsafe(Math.min(CHUNK, size - pos));
			const { bytesRead } = await h.read(buf, 0, buf.length, pos);
			if (!bytesRead) { break; }
			pos += bytesRead;
			let from = 0;
			for (let end = buf.indexOf(10); end >= 0 && end < bytesRead; end = buf.indexOf(10, from)) {
				const part = buf.subarray(from, end);
				const length = restLength + part.length;
				const line = !restLength ? part : length <= MAX_LINE ? Buffer.concat([...rest, part]) : undefined;
				rest = []; restLength = 0; from = end + 1;
				if (skip) { skip = false; continue; }
				if (!line || line.length > MAX_LINE || line[0] !== 123 || !wanted.test(line.toString('latin1', 0, 400))) { continue; }
				try { yield JSON.parse(line.toString('utf8')); } catch { /* damaged */ }
			}
			if (from < bytesRead) {
				const part = buf.subarray(from, bytesRead);
				restLength += part.length;
				// Too long to be of use: remember only that it goes on.
				if (restLength <= MAX_LINE) { rest.push(part); } else { rest = []; }
			}
		}
		if (restLength && restLength <= MAX_LINE && !skip) {
			try { yield JSON.parse(Buffer.concat(rest).toString('utf8')); } catch { /* still being written */ }
		}
	} finally { await h.close(); }
}

const ALL: Window = { since: 0, limit: LIMIT };

const textOf = (c: unknown): string => typeof c === 'string' ? c : Array.isArray(c) ? c.map(b => typeof b?.text === 'string' ? b.text : '').filter(Boolean).join('\n') : '';
/** Files and selections that an editor adds around what the user typed. */
const typed = (s: string) => s.replace(/<(system-reminder|ide_selection|ide_opened_file|environment_context)>[\s\S]*?<\/\1>/g, '').trim();

// ---- Claude ------------------------------------------------------------------

export async function readClaude(file: string, w = ALL, own = ''): Promise<Activity[]> {
	const r = new Reader('claude', path.basename(file, '.jsonl'), '', own);
	const usage = new Map<string, [number, number, number]>();
	const helper = file.includes(`${path.sep}subagents${path.sep}`);
	for await (const o of records(file, w, r.info, /^\{(?!"type":"(?!user"|assistant"|attachment"|system"))/)) {
		const at = time(o.timestamp);
		if (o.cwd && !r.cwd) { r.cwd = o.cwd; }
		const m = o.message;
		if (o.type === 'attachment') {
			const a = o.attachment;
			const files = a?.type === 'instructions' ? a.files : a?.type === 'nested_memory' ? [a.content] : [];
			for (const f of files ?? []) {
				if (typeof f?.path === 'string') { r.given.set(f.path, { path: f.path, content: clip(String(f.content ?? ''), 60_000), notes: /Mem/.test(String(f.type)) }); r.givenKnown = true; }
			}
			if (a?.type === 'queued_command' && a.commandMode === 'prompt') {
				const t = typed(textOf(a.prompt));
				if (t && !NOT_THE_USER.test(t)) { r.ask(t, at); }
			}
		} else if (o.type === 'system') {
			if (o.subtype === 'compact_boundary') { r.summary(at, o.compactMetadata?.preTokens, o.compactMetadata?.postTokens); }
		} else if (o.type === 'user') {
			const results = Array.isArray(m?.content) ? m.content.filter((b: any) => b?.type === 'tool_result') : [];
			for (const b of results) { r.outcome(b.tool_use_id, at, !!b.is_error, textOf(b.content)); }
			if (results.length || o.isMeta || o.isCompactSummary) { continue; }
			const raw = textOf(m?.content);
			if (/^\s*\[Request interrupted/.test(raw)) { r.finish('stopped'); continue; }
			const t = typed(raw);
			if (t && !NOT_THE_USER.test(t)) { r.begin(String(o.uuid), at, t).cwd = o.cwd || r.cwd; }
		} else if (o.type === 'assistant' && r.current) {
			const a = r.current;
			r.touch(at);
			if (o.isApiErrorMessage) { r.finish('error', textOf(m?.content)); continue; }
			if (m?.model && m.model !== '<synthetic>') { push(a.models, m.model); }
			const u = m?.usage;
			if (u && m.id) {
				// One answer is written as several records with the same id; the last one has the totals.
				const old = usage.get(m.id);
				const now: [number, number, number] = [num(u.input_tokens) + num(u.cache_creation_input_tokens) + num(u.cache_read_input_tokens), num(u.cache_read_input_tokens), num(u.output_tokens)];
				usage.set(m.id, now);
				if (!old) { a.calls++; }
				a.input += now[0] - (old?.[0] ?? 0);
				a.cached += now[1] - (old?.[1] ?? 0);
				a.output += now[2] - (old?.[2] ?? 0);
				a.context = Math.max(a.context, now[0]);
			}
			let text = '';
			for (const b of Array.isArray(m?.content) ? m.content : []) {
				if (b.type === 'text') { text += b.text; }
				else if (b.type === 'tool_use') { claudeStep(r, b, at); }
			}
			if (text.trim()) { a.answer = clip(text, 6000); }
			if (m?.stop_reason === 'end_turn' && !helper) { a.ended = 'done'; } else if (a.ended === 'done') { a.ended = undefined; }
		}
	}
	r.finish();
	return r.done;
}

function claudeStep(r: Reader, b: any, at: number): void {
	const i = b.input ?? {};
	const id = String(b.id);
	switch (b.name) {
		case 'Bash': case 'PowerShell': r.step(id, at, 'run', i.description || i.command || '', String(i.command ?? '')); return;
		case 'Read': r.file(id, at, 'read', String(i.file_path ?? '')); return;
		case 'Edit': case 'Write': case 'MultiEdit': case 'NotebookEdit': r.file(id, at, 'edit', String(i.file_path ?? i.notebook_path ?? '')); return;
		case 'Grep': case 'Glob': r.step(id, at, 'search', String(i.pattern ?? ''), String(i.path ?? '')); return;
		case 'WebFetch': case 'WebSearch': r.step(id, at, 'web', String(i.url ?? i.query ?? ''), ''); return;
		case 'Agent': case 'Task': r.step(id, at, 'helper', String(i.description ?? 'Helper'), String(i.prompt ?? '')); return;
		default: r.step(id, at, 'other', String(b.name ?? 'tool'), '');
	}
}

// ---- Codex -------------------------------------------------------------------

export interface CodexHead { id: string; cwd: string; parent?: string }

/** Who a Codex log belongs to, without reading the rest of it. */
export async function codexHead(file: string): Promise<CodexHead | undefined> {
	const h = await fs.promises.open(file);
	try {
		const buf = Buffer.alloc(256 * 1024);
		const { bytesRead } = await h.read(buf, 0, buf.length, 0);
		const line = buf.toString('utf8', 0, bytesRead).split('\n', 1)[0];
		const pick = (k: string) => new RegExp(`"${k}":"((?:[^"\\\\]|\\\\.)*)"`).exec(line)?.[1];
		const id = /"payload":\{.*?[,{]"id":"([^"]+)"/.exec(line)?.[1] ?? pick('id');
		if (!id) { return undefined; }
		return { id, cwd: JSON.parse(`"${pick('cwd') ?? ''}"`), parent: pick('parent_thread_id') };
	} catch { return undefined; } finally { await h.close(); }
}

export async function readCodex(file: string, head: CodexHead, w = ALL, own = ''): Promise<Activity[]> {
	const r = new Reader('codex', head.id, head.cwd, own);
	let model = '';
	let total = '';
	let structured = false;
	for await (const o of records(file, w, r.info, /"(turn_context|compacted|task_started|task_complete|turn_aborted|token_count|item_completed|user_message|message|function_call|function_call_output|custom_tool_call|custom_tool_call_output|world_state)"/)) {
		const p = o.payload ?? {};
		const at = time(o.timestamp);
		if (o.type === 'turn_context') { model = String(p.model ?? model); if (r.current) { push(r.current.models, model); } continue; }
		if (o.type === 'world_state') { r.givenKnown ||= !!p.state?.agents_md; continue; }
		if (o.type === 'compacted') { r.summary(at); continue; }
		const ended = r.current;
		switch (p.type) {
			case 'task_started': {
				const a = r.begin(String(p.turn_id ?? at), at, '');
				push(a.models, model);
				break;
			}
			case 'task_complete': r.touch(at); if (ended) { ended.answer = clip(String(p.last_agent_message ?? ended.answer), 6000); } r.finish(p.error ? 'error' : 'done', p.error ? String(p.error.message ?? p.error) : undefined); break;
			case 'turn_aborted': r.touch(at); r.finish('stopped'); break;
			case 'token_count': {
				const u = p.info?.last_token_usage;
				const t = JSON.stringify(p.info?.total_token_usage ?? '');
				// The same totals are written again when only the limits changed.
				if (!u || !ended || t === total) { break; }
				total = t;
				ended.calls++;
				ended.input += num(u.input_tokens);
				ended.cached += num(u.cached_input_tokens);
				ended.output += num(u.output_tokens);
				ended.context = Math.max(ended.context, num(u.input_tokens));
				break;
			}
			case 'user_message': codexAsked(r, String(p.message ?? ''), at); break;
			case 'message': {
				if (p.role !== 'user') { break; }
				const t = textOf(p.content);
				const file = /^# AGENTS\.md instructions for (.+)/.exec(t);
				if (file) { const f = path.join(file[1].trim(), 'AGENTS.md'); r.given.set(f, { path: f, content: clip(t, 60_000), notes: false }); r.givenKnown = true; }
				break;
			}
			case 'item_completed': {
				const it = p.item ?? {};
				if (it.type === 'UserMessage') { codexAsked(r, textOf(it.content), at); }
				else if (it.type === 'AgentMessage' && ended) { const t = textOf(it.content); if (t) { ended.answer = clip(t, 6000); } }
				else if (it.type === 'CommandExecution') {
					structured = true;
					const c = Array.isArray(it.command) ? String(it.command.at(-1) ?? '') : String(it.command ?? '');
					const search = Array.isArray(it.parsed_cmd) && it.parsed_cmd.length > 0 && it.parsed_cmd.every((x: any) => x?.type === 'search' || x?.type === 'read' || x?.type === 'list_files');
					r.step(it.id, at, search ? 'search' : 'run', c, c);
					r.outcome(it.id, at, !!it.exit_code && !search, String(it.aggregated_output ?? ''));
				} else if (it.type === 'FileChange') {
					structured = true;
					for (const f of Object.keys(it.changes ?? {})) { r.file(`${it.id}:${f}`, at, 'edit', f); }
				} else if (it.type === 'CollabAgentToolCall' || (it.type === 'SubAgentActivity' && it.kind === 'started')) { r.step(it.id, at, 'helper', String(it.agent_path ?? it.tool ?? 'Helper'), ''); }
				break;
			}
			// Older logs have only the raw calls.
			case 'function_call': case 'custom_tool_call': {
				if (structured) { break; }
				const raw = String(p.arguments ?? p.input ?? '');
				const files = [...raw.matchAll(/\*\*\* (?:Add|Update|Delete) File: (.+?)(?:\\n|\n|$)/g)].map(m => m[1]);
				if (files.length) { files.forEach((f, n) => r.file(`${p.call_id}:${n}`, at, 'edit', f)); }
				else if (p.name === 'spawn_agent') { r.step(p.call_id, at, 'helper', 'Helper', ''); }
				else if (/^(exec|exec_command|shell|local_shell)/.test(String(p.name))) { r.step(p.call_id, at, 'run', raw, raw); }
				break;
			}
			case 'function_call_output': case 'custom_tool_call_output': {
				const t = typeof p.output === 'string' ? p.output : textOf(p.output);
				r.outcome(p.call_id, at, /(?:exited with code|exit_code\W+|Exit code:?)\s*[1-9]/.test(t.slice(0, 3000)), t);
				break;
			}
		}
	}
	r.finish();
	return r.done;
}

function codexAsked(r: Reader, text: string, at: number): void {
	const t = typed(text);
	// Written twice, as an event and as an item.
	if (t && !NOT_THE_USER.test(t) && !/^# AGENTS\.md instructions/.test(t) && r.current && !r.current.asked.endsWith(clip(t, 8000))) { r.ask(t, at); }
}

// ---- Grok --------------------------------------------------------------------

export async function readGrok(dir: string, cwd: string, w = ALL, own = ''): Promise<Activity[]> {
	const file = path.join(dir, 'updates.jsonl');
	const r = new Reader('grok', path.basename(dir), cwd, own);
	try {
		const c = JSON.parse(await fs.promises.readFile(path.join(dir, 'prompt_context.json'), 'utf8'));
		r.givenKnown = Array.isArray(c.agents_md_files);
		for (const f of c.agents_md_files ?? []) { r.given.set(f.file_path, { path: String(f.file_path), content: clip(String(f.content ?? ''), 60_000), notes: false }); }
	} catch { /* older sessions do not have it */ }
	let prompt = '';
	for await (const o of records(file, w, r.info, /^/)) {
		const u = o.params?.update ?? {};
		const meta = o.params?._meta ?? {};
		const at = time(o.timestamp);
		const a = r.current;
		switch (u.sessionUpdate) {
			case 'user_message_chunk': {
				const t = typed(String(u.content?.text ?? ''));
				if (!t || NOT_THE_USER.test(t)) { break; }
				const n = String(u._meta?.promptIndex ?? meta.eventId ?? at);
				if (a && !a.ended && n === prompt) { r.ask(t, at); break; }
				prompt = n;
				push(r.begin(String(meta.eventId ?? at), at, t).models, u._meta?.modelId);
				break;
			}
			case 'agent_message_chunk': if (a) { r.touch(at); a.answer = clip(a.steps.at(-1)?.at === at ? String(u.content?.text ?? '') : a.answer + String(u.content?.text ?? ''), 6000); } break;
			// The first record has no kind yet; the details follow.
			case 'tool_call': case 'tool_call_update': {
				const i = u.rawInput ?? {};
				const id = String(u.toolCallId);
				if (u.kind || i.command || i.variant) { grokStep(r, id, at, String(u.kind ?? ''), i, String(u.title ?? '')); }
				if (u.status === 'completed' || u.status === 'failed') {
					const x = u.rawOutput ?? {};
					const text = textOf((Array.isArray(u.content) ? u.content : []).map((c: any) => c?.content)) || String(x.output_for_prompt ?? '');
					const code = /^exit: (-?\d+)/.exec(String(x.output_for_prompt ?? ''))?.[1];
					r.outcome(id, at, u.status === 'failed' || (code !== undefined && code !== '0'), text);
				}
				break;
			}
			case 'auto_compact_completed': r.summary(at); break;
			case 'turn_completed': {
				if (!a) { break; }
				const s = u.usage ?? {};
				a.calls = num(s.modelCalls); a.input = num(s.inputTokens); a.cached = num(s.cachedReadTokens); a.output = num(s.outputTokens);
				a.context = Math.max(a.context, num(meta.totalTokens), a.calls ? Math.round(a.input / a.calls) : 0);
				r.touch(at);
				r.finish(u.stop_reason === 'end_turn' ? 'done' : u.stop_reason === 'cancelled' ? 'stopped' : 'error', u.stop_reason === 'end_turn' ? undefined : String(u.stop_reason ?? ''));
				break;
			}
		}
	}
	r.finish();
	return r.done;
}

function grokStep(r: Reader, id: string, at: number, kind: string, i: any, title: string): void {
	const file = i.target_file ?? i.file_path ?? i.path;
	if (kind === 'execute' || i.command) { r.step(id, at, 'run', String(i.command ?? title), String(i.command ?? '')); }
	else if (kind === 'edit' && file) { r.file(id, at, 'edit', String(file)); }
	else if (kind === 'read' && file) { r.file(id, at, 'read', String(file)); }
	else if (kind === 'search') { r.step(id, at, i.backend ? 'web' : 'search', String(i.pattern ?? i.query ?? title), String(i.path ?? '')); }
	else if (kind && kind !== 'think') { r.step(id, at, 'other', title, ''); }
}

// ---- Antigravity ---------------------------------------------------------------

export async function readAgy(file: string, w = ALL, own = ''): Promise<Activity[]> {
	const session = file.split(path.sep).at(-4) ?? file;
	const r = new Reader('agy', session, '', own);
	// A call is followed by its result, in order.
	let waiting: string[] = [];
	for await (const o of records(file, w, r.info, /^/)) {
		const at = time(o.created_at);
		const a = r.current;
		switch (o.type) {
			case 'USER_INPUT': {
				const raw = String(o.content ?? '');
				const t = typed((/<USER_REQUEST>([\s\S]*?)(<\/USER_REQUEST>|$)/.exec(raw)?.[1] ?? raw));
				if (o.source === 'USER_EXPLICIT' && t) { if (a) { r.finish('done'); } r.begin(String(o.step_index), at, t); }
				waiting = [];
				break;
			}
			case 'PLANNER_RESPONSE': {
				if (!a) { break; }
				r.touch(at);
				push(a.models, o.model);
				a.calls++;
				// Here the input does not include what came from the cache.
				a.input += num(o.input_tokens) + num(o.cache_read_tokens);
				a.cached += num(o.cache_read_tokens);
				a.output += num(o.output_tokens);
				a.context = Math.max(a.context, num(o.input_tokens) + num(o.cache_read_tokens));
				if (o.content) { a.answer = clip(String(o.content), 6000); }
				const calls = Array.isArray(o.tool_calls) ? o.tool_calls : [];
				waiting = calls.map((_: unknown, n: number) => `${o.step_index}:${n}`);
				calls.forEach((c: any, n: number) => agyStep(r, waiting[n], at, c));
				a.ended = calls.length ? undefined : 'done';
				break;
			}
			case 'ERROR_MESSAGE': if (a) { a.error = clip(oneLine(String(o.error ?? '')), 400); r.touch(at); } break;
			default:
				if (o.source === 'MODEL' && waiting.length) {
					const t = String(o.content ?? '');
					r.outcome(waiting.shift()!, at, /Command (exited|failed) with (exit )?code:? [1-9]/i.test(t.slice(0, 2000)), t);
				}
		}
	}
	if (r.current && !r.current.ended && r.current.error) { r.finish('error'); }
	r.finish();
	return r.done;
}

function agyStep(r: Reader, id: string, at: number, c: any): void {
	const arg = (k: string): string => {
		const v = c.args?.[k];
		if (typeof v !== 'string') { return ''; }
		// Each argument is itself JSON.
		try { const x = JSON.parse(v); return typeof x === 'string' ? x : v; } catch { return v.replace(/^"|"$/g, ''); }
	};
	const name = String(c.name ?? 'tool');
	const file = arg('AbsolutePath') || arg('TargetFile') || arg('DirectoryPath');
	const cwd = arg('Cwd');
	if (r.current && cwd && !r.current.cwd) { r.current.cwd = r.cwd = cwd; }
	if (name === 'run_command') { r.step(id, at, 'run', arg('CommandLine'), arg('CommandLine')); }
	else if (/write|replace|edit/.test(name) && file) { r.file(id, at, 'edit', file); }
	else if (/view|read/.test(name) && file) { r.file(id, at, 'read', file); }
	else if (/web|url|browser/.test(name)) { r.step(id, at, 'web', arg('query') || arg('Url') || name, ''); }
	else if (/search|grep|find|list/.test(name)) { r.step(id, at, 'search', arg('Query') || file || name, file); }
	else { r.step(id, at, 'other', arg('toolSummary') || name, ''); }
}

// ---- judging ------------------------------------------------------------------

const onlyText = (files: readonly string[]) => files.length > 0 && files.every(f => /\.(md|mdx|txt|rst|adoc)$/i.test(f));

/** What the log can prove about a request. A passing check does not prove it was the right work. */
export function resultOf(a: Activity, now = Date.now()): Result {
	if (a.ended === 'stopped') { return 'stopped'; }
	if (a.ended === 'error') { return 'error'; }
	if (!a.ended && now - a.end < 3 * 60_000) { return 'running'; }
	const isEdit = (s: Step) => s.kind === 'edit' ? !NOTE_PATH.test(s.full) : !!s.writes;
	const last = a.steps.map(isEdit).lastIndexOf(true);
	if (last < 0) { return a.files.length ? 'claimed' : 'nochange'; }
	const checks = a.steps.filter((s, i) => s.kind === 'check' && (i > last || (i === last && s.checksLast)));
	if (checks.length) { return checks.at(-1)!.failed ? 'failed' : 'checked'; }
	return onlyText(a.files) && !a.steps.some(s => s.writes) ? 'text' : 'claimed';
}

const BAN = /\b(do not|don['’]?t|never|must not|mustn['’]?t|should not|shouldn['’]?t|avoid|no longer)\b/i;
const CONDITION = /\b(unless|except|only (when|if|after|with)|when|if|before|after|until|without)\b/i;
const SHELL = /^(git|gh|npm|pnpm|yarn|npx|bun|deno|node|python3?|pip3?|curl|wget|sudo|rm|sed|docker|kubectl|make|cargo|go|brew|apt|ssh|kill|pkill|pgrep)\b/;
const VAGUE = /^(the|any|my|our|your|it|this|that|them|these|those|code|files?|things?|stuff|more|else|other|in|on|to)$/i;

/** Compares one rule with what was done. Most rules need a person; only plain cases are decided. */
export function judgeRule(rule: string, a: Activity): { state: RuleView['state']; why: string } {
	const unknown = (why: string) => ({ state: 'unknown' as const, why });
	const ban = BAN.exec(rule);
	const runs = a.steps.filter(s => s.kind === 'run' || s.kind === 'check');
	if (!ban) {
		const only = /\bonly (?:edit|change|touch|modify|work in|work on)\s+(?:the\s+|in\s+)?[`"']?([\w@.-]*[/.][\w@./-]*)/i.exec(rule)?.[1].replace(/\.$/, '');
		if (!only || !/[/.]/.test(only) || CONDITION.test(rule)) { return unknown('The log cannot show this. Read the answer or the changes.'); }
		const outside = a.files.find(f => !f.includes(only.replace(/^\.\//, '').replace(/\/$/, '')));
		return outside ? { state: 'broken', why: `Changed ${path.basename(outside)}.` } : a.steps.some(s => s.writes) ? unknown('A command changed files, and the log does not name them.') : { state: 'kept', why: 'No other file was changed.' };
	}
	const after = rule.slice(ban.index + ban[0].length);
	const conditional = CONDITION.test(rule);
	const more = a.more ? ' Some early steps are not listed.' : '';
	const seen = (hit: Step | undefined, exact: boolean, nothing: string) => !hit ? { state: 'kept' as const, why: nothing + more }
		: conditional ? unknown(`It did: ${clip(hit.text, 120)}. The rule allows it in some cases.`)
			: exact ? { state: 'broken' as const, why: `It did: ${clip(hit.text, 160)}` } : unknown(`Look at: ${clip(hit.text, 160)}`);

	const git = /^\W*(?:ever\s+)?(commit|push)(?:ing)?\b\s*(?:or (?:commit|push)|and (?:commit|push))?\s*(.*)/i.exec(after);
	if (git) {
		const words = /\b(commit|push) (?:or|and) (commit|push)\b/i.test(after) ? 'commit|push' : git[1].toLowerCase();
		const hit = runs.find(s => new RegExp(`\\bgit\\b[^|;&\\n]*\\s(${words})\\b`).test(s.full));
		// "Do not commit secrets" is about what, not about committing.
		return seen(hit, /^[\s.,;!]*(anything|yet|it|now)?[\s.,;!]*$/i.test(git[2]), `No git ${words.replace('|', ' or ')} was run.`);
	}
	const command = /`([^`]+)`/.exec(after)?.[1].trim();
	// "Do not use `any`" is about code, "do not use `curl`" about commands.
	if (command && (/^\W*(ever\s+)?(run|execute)\b/i.test(after) || (/^\W*(ever\s+)?use\b/i.test(after) && SHELL.test(command)))) {
		const head = new RegExp(`(^|[;&|(\\n]\\s*)${command.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(\\s|$)`);
		return seen(runs.find(s => head.test(s.full)), true, `\`${command}\` was not run.`);
	}
	const target = /^\W*(?:ever\s+)?(?:touch|edit|change|modify|rename|overwrite|delete|remove)\w*\s+((?:[\w@./*`"'-]+\s*){1,4})/i.exec(after)?.[1]
		.split(/\s+/).map(w => w.replace(/^[`"'*]+|[`"'*.,;!]+$/g, '')).filter(w => w && !VAGUE.test(w))[0];
	if (target && target.length > 2) {
		const needle = target.toLowerCase().replace(/^\.\//, '').replace(/files?$/, '') || target.toLowerCase();
		const file = a.files.find(f => (inside(f, a.cwd || '/') ? path.relative(a.cwd || '/', f) : f).toLowerCase().includes(needle));
		if (file) { return conditional ? unknown(`It changed ${path.basename(file)}. The rule allows it in some cases.`) : { state: 'broken', why: `It changed ${path.basename(file)}.` }; }
		const hit = runs.find(s => s.full.toLowerCase().includes(needle));
		if (hit) { return unknown(`Look at: ${clip(hit.text, 160)}`); }
		if (a.steps.some(s => s.writes)) { return unknown('A command changed files, and the log does not name them.'); }
		return { state: 'kept', why: `Nothing named "${target}" was changed.${more}` };
	}
	return unknown('The log cannot show this. Read the answer or the changes.');
}

/** The user's own rules for a request: what they said in the chat, and their instruction files. */
export function rulesOf(a: Activity): RuleView[] {
	const out: RuleView[] = [];
	const lastSummary = a.summaries.at(-1)?.at ?? 0;
	// What was pasted in was written by someone else.
	const said = a.said.filter(s => s.at <= a.end).map(s => ({ at: s.at, text: s.text.replace(/<pasted_content\b[\s\S]*?(<\/pasted_content[^>]*>|$)/g, '') }));
	for (const text of collectRules(said.map(s => s.text))) {
		const at = said.findLast(s => s.text.includes(text))?.at ?? 0;
		out.push({ text, from: 'You, in this chat', ...judgeRule(text, a), beforeSummary: at < lastSummary });
	}
	for (const f of a.given) {
		if (f.notes) { continue; }
		for (const text of collectRules([f.content]).slice(-60)) {
			// Files are given again after a summary, so nothing is lost there.
			if (!out.some(r => r.text === text)) { out.push({ text, from: f.path.replace(os.homedir(), '~'), ...judgeRule(text, a), beforeSummary: false }); }
		}
	}
	const order = { broken: 0, kept: 1, unknown: 2 };
	return out.sort((x, y) => order[x.state] - order[y.state]);
}

// ---- finding the logs ------------------------------------------------------------

interface LogFile { tool: ActivityTool; file: string; mtime: number; size: number; head?: CodexHead; cwd?: string }

export interface Homes { claude: string; codex: string; grok: string; agy: string }

export function defaultHomes(env: NodeJS.ProcessEnv = process.env): Homes {
	const h = os.homedir();
	return { claude: env.CLAUDE_CONFIG_DIR || path.join(h, '.claude'), codex: env.CODEX_HOME || path.join(h, '.codex'), grok: env.GROK_HOME || path.join(h, '.grok'), agy: path.join(h, '.gemini', 'antigravity-cli') };
}

const dirs = async (d: string) => { try { return (await fs.promises.readdir(d, { withFileTypes: true })).filter(e => e.isDirectory()).map(e => e.name); } catch { return []; } };
const names = async (d: string) => { try { return await fs.promises.readdir(d); } catch { return []; } };
async function stat(tool: ActivityTool, file: string, since: number, out: LogFile[], cwd?: string): Promise<void> {
	try { const s = await fs.promises.stat(file); if (s.mtimeMs >= since && s.size) { out.push({ tool, file, mtime: s.mtimeMs, size: s.size, cwd }); } } catch { /* gone */ }
}

/** Claude names a project's folder after its path, with everything but letters and digits as a dash. */
export const claudeFolder = (cwd: string) => cwd.replace(/[^a-zA-Z0-9]/g, '-');

async function findLogs(h: Homes, root: string | undefined, since: number): Promise<{ main: LogFile[]; helpers: LogFile[] }> {
	const main: LogFile[] = [], helpers: LogFile[] = [];
	// Work on a folder is often done from a chat that was started in a folder above it.
	const near = (cwd: string) => !root || inside(cwd, root) || inside(root, cwd);
	const key = root && claudeFolder(root);
	await Promise.all((await dirs(path.join(h.claude, 'projects'))).filter(d => !key || d === key || d.startsWith(key + '-') || key.startsWith(d + '-')).map(async d => {
		const dir = path.join(h.claude, 'projects', d);
		await Promise.all((await names(dir)).filter(n => n.endsWith('.jsonl')).map(n => stat('claude', path.join(dir, n), since, main)));
	}));
	await Promise.all(main.slice().map(async l => {
		const dir = path.join(l.file.slice(0, -'.jsonl'.length), 'subagents');
		await Promise.all((await names(dir)).filter(n => n.endsWith('.jsonl')).map(n => stat('claude', path.join(dir, n), since, helpers)));
	}));

	const codex: LogFile[] = [];
	const sessions = path.join(h.codex, 'sessions');
	for (const y of await dirs(sessions)) {
		for (const m of await dirs(path.join(sessions, y))) {
			await Promise.all((await dirs(path.join(sessions, y, m))).map(async d => {
				const dir = path.join(sessions, y, m, d);
				await Promise.all((await names(dir)).filter(n => n.endsWith('.jsonl')).map(n => stat('codex', path.join(dir, n), since, codex)));
			}));
		}
	}
	await pool(codex, 8, async l => {
		l.head = await codexHead(l.file);
		if (!l.head || !near(l.head.cwd)) { return; }
		(l.head.parent ? helpers : main).push(l);
	});

	for (const d of await dirs(path.join(h.grok, 'sessions'))) {
		let cwd = '';
		try { cwd = decodeURIComponent(d); } catch { continue; }
		if (!near(cwd)) { continue; }
		await Promise.all((await dirs(path.join(h.grok, 'sessions', d))).map(s => stat('grok', path.join(h.grok, 'sessions', d, s, 'updates.jsonl'), since, main, cwd)));
	}
	await Promise.all((await dirs(path.join(h.agy, 'brain'))).map(d => stat('agy', path.join(h.agy, 'brain', d, '.system_generated', 'logs', 'transcript.jsonl'), since, main)));
	const newest = (a: LogFile, b: LogFile) => b.mtime - a.mtime;
	return { main: main.sort(newest), helpers: helpers.sort(newest) };
}

async function pool<T>(items: readonly T[], width: number, work: (x: T) => Promise<void>): Promise<void> {
	const it = items[Symbol.iterator]();
	await Promise.all(Array.from({ length: width }, async () => { for (let n = it.next(); !n.done; n = it.next()) { await work(n.value); } }));
}

/** Adds what helper models did to the request during which they ran. */
export function addHelpers(requests: readonly Activity[], session: string, helpers: readonly Activity[]): void {
	const mine = requests.filter(r => r.session === session).sort((a, b) => a.start - b.start);
	for (const h of helpers) {
		const r = mine.findLast(x => x.start <= h.start + 1000);
		if (!r) { continue; }
		h.models.forEach(m => push(r.helperModels, m));
		r.helperTokens += h.input + h.output;
		h.files.forEach(f => push(r.files, f));
		if (!h.steps.length) { continue; }
		r.steps = [...r.steps, ...h.steps.map(s => ({ ...s, helper: true }))].sort((a, b) => a.at - b.at);
		if (r.steps.length > 2 * MAX_STEPS) { r.more += r.steps.length - 2 * MAX_STEPS; r.steps = r.steps.slice(-2 * MAX_STEPS); }
	}
}

/** Reads the newest logs, keeping what has not changed since the last look. */
export class ActivityLog {
	private readonly cache = new Map<string, { mtime: number; size: number; own: string; since: number; items: Activity[] }>();

	constructor(private readonly homes: Homes = defaultHomes()) { }

	async read(o: { root?: string; days: number; ownCheck: string; perTool?: number; progress?: (done: number, of: number) => void }): Promise<{ items: Activity[]; skipped: number }> {
		const since = Date.now() - o.days * DAY;
		const { main, helpers } = await findLogs(this.homes, o.root, since);
		const max = o.perTool ?? 40;
		const count: Partial<Record<ActivityTool, number>> = {};
		const take = main.filter(l => (count[l.tool] = (count[l.tool] ?? 0) + 1) <= max);
		let done = 0;
		const read = async (l: LogFile, limit: number): Promise<Activity[]> => {
			const c = this.cache.get(l.file);
			if (c && c.mtime === l.mtime && c.size === l.size && c.own === o.ownCheck && c.since <= since + DAY / 24) { return c.items; }
			const w = { since, limit };
			let items: Activity[] = [];
			try {
				items = l.tool === 'claude' ? await readClaude(l.file, w, o.ownCheck)
					: l.tool === 'codex' ? await readCodex(l.file, l.head!, w, o.ownCheck)
						: l.tool === 'grok' ? await readGrok(path.dirname(l.file), l.cwd!, w, o.ownCheck)
							: await readAgy(l.file, w, o.ownCheck);
			} catch { /* one unreadable log must not hide the others */ }
			this.cache.set(l.file, { mtime: l.mtime, size: l.size, own: o.ownCheck, since, items });
			return items;
		};
		const byId = new Map<string, Activity>();
		await pool(take, 4, async l => {
			for (const a of await read(l, LIMIT)) {
				// A continued chat repeats the start of the old one. Copies, because helpers are added below.
				if (a.end >= since && !byId.has(a.id)) { byId.set(a.id, { ...a, steps: [...a.steps], files: [...a.files], helperModels: [...a.helperModels] }); }
			}
			o.progress?.(++done, take.length);
		});
		let items = [...byId.values()];
		// From a chat in a folder above, only what was done in this one. Antigravity does not say where it was; its files do.
		if (o.root) {
			const root = o.root, mention = new RegExp(`${root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w.-])`);
			items = items.filter(a => (a.cwd && inside(a.cwd, root)) || a.files.some(f => inside(f, root)) || a.steps.some(s => mention.test(s.full)));
		}
		const sessions = new Set(items.map(a => a.session));
		const parent = (l: LogFile) => l.head?.parent ?? path.basename(path.dirname(path.dirname(l.file)));
		await pool(helpers.filter(l => sessions.has(parent(l))).slice(0, 150), 4, async l => { addHelpers(items, parent(l), await read(l, HELPER_LIMIT)); });
		return { items: items.sort((a, b) => b.start - a.start), skipped: main.length - take.length };
	}
}

// ---- what the tools know about a project ----------------------------------------

export interface Knowledge { tool: string; path: string; what: string; exists: boolean }

export async function knowledge(root: string, homes: Homes = defaultHomes()): Promise<Knowledge[]> {
	const size = async (p: string) => { try { const s = await fs.promises.stat(p); return s.isFile() ? s.size : 0; } catch { return 0; } };
	const kb = (n: number) => (n < 1000 ? `${n} bytes` : `${Math.round(n / 1000)} KB`);
	const out: Knowledge[] = [];
	const add = async (tool: string, p: string, none: string) => { const n = await size(p); out.push({ tool, path: p, exists: n > 0, what: n ? kb(n) : none }); };
	await add('Every model, in this chat', path.join(root, NOTES_FILE), 'not created yet');
	await add('Claude', path.join(homes.claude, 'CLAUDE.md'), 'none');
	await add('Claude', path.join(root, 'CLAUDE.md'), 'none');
	// Claude's own notes can belong to a folder above, such as the repository.
	let mem = '', files: string[] = [];
	for (let d = root; ; d = path.dirname(d)) {
		mem = path.join(homes.claude, 'projects', claudeFolder(d), 'memory');
		files = (await names(mem)).filter(n => n.endsWith('.md'));
		if (files.length || d === path.dirname(d)) { break; }
	}
	if (!files.length) { mem = path.join(homes.claude, 'projects', claudeFolder(root), 'memory'); }
	const total = (await Promise.all(files.map(f => size(path.join(mem, f))))).reduce((a, b) => a + b, 0);
	out.push({ tool: 'Claude', path: mem, exists: files.length > 0, what: files.length ? `${files.length} notes it wrote itself, ${kb(total)}` : 'no notes of its own' });
	await add('Codex', path.join(homes.codex, 'AGENTS.md'), 'none');
	await add('Codex and others', path.join(root, 'AGENTS.md'), 'none');
	await add('Antigravity', path.join(root, 'GEMINI.md'), 'none');
	return out;
}

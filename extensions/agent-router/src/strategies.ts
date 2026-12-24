/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// The routing strategies a chat can use, and what each does with one message.
// No vscode import here, so it can be tested with plain node.

import { Access, HELPER_PROVIDERS, ModelInfo, ProviderId, Tier } from './providers';
import { blocked, ChatState, key, ProviderBudget, RouteDecision, TaskKind } from './router';

/** `cheap`, `standard`, `strong`, or one model as `provider/model`. */
export type Ref = string;
export const REF_TIER: Readonly<Record<string, Tier>> = Object.freeze({ cheap: 1, standard: 2, strong: 3 });

export interface StrategyInfo {
	readonly id: string;
	readonly name: string;
	/** A few words for the model picker's row. */
	readonly short: string;
	readonly how: string;
	readonly goodFor: string;
	readonly watchOut: string;
	/** The stops of a message, for the small diagram. */
	readonly flow: readonly string[];
	readonly source?: { readonly label: string; readonly url: string };
}

/** What a new chat uses. */
export const DEFAULT_STRATEGY = 'strong';

export const BUILT_IN: readonly StrategyInfo[] = [
	{
		id: 'strong', name: 'One strong model', short: 'The same strong model every time',
		how: 'Every message goes to the strong model and stays there. If that model hits a limit, another strong one takes over.',
		goodFor: 'Most work. Nothing is guessed, and the chat keeps its cache because it never switches.',
		watchOut: 'Small questions cost more than they need to.',
		flow: ['Strong'],
		source: { label: 'Why LLM Routing Is Hard', url: 'https://arxiv.org/abs/2612.26120' },
	},
	{
		id: 'lead', name: 'Strong leads, cheap helps', short: 'Cheap helpers search and test',
		how: 'The strong model stays in charge and writes the code. It sends cheap helpers to find code, reproduce bugs and run tests, and they send back short reports. Your rules go to every helper word for word.',
		goodFor: 'Long tasks and code reviews. In one study it cut the cost of Claude Opus by about a third with the same results.',
		watchOut: 'Slower, and short tasks can cost more. Needs a Claude model as the strong one: other tools cannot put helpers on a cheaper model, so there it works alone.',
		flow: ['Strong: lead', 'Cheap: search, test', 'Strong: code'],
		source: { label: 'Adapted from Delegent', url: 'https://arxiv.org/abs/2611.33098' },
	},
	{
		id: 'relay', name: 'Plan, then hand off', short: 'Strong plans, cheap builds',
		how: 'The strong model reads the code and writes a plan without changing files. The cheap model then carries it out. Routine requests go straight to the cheap model. After the handoff the chat stays on the cheap model.',
		goodFor: 'Clear features and fixes where the plan is the hard part.',
		watchOut: 'If the plan misses something, the cheap model has to cope. Type /strong to bring the strong model back.',
		flow: ['Strong: plan', 'Cheap: build'],
		source: { label: 'Adapted from Relay-Router', url: 'https://arxiv.org/abs/2612.10269' },
	},
	{
		id: 'baton', name: 'Build, then hand off', short: 'Strong drafts, cheap finishes',
		how: 'The strong model writes a working draft and runs it once. The cheap model then does what is left on its list.',
		goodFor: 'Hard coding work where the first draft decides the result.',
		watchOut: 'Costs more than planning only, because the strong model also writes code.',
		flow: ['Strong: draft', 'Cheap: finish'],
		source: { label: 'Adapted from AgentBaton', url: 'https://arxiv.org/abs/2610.35959' },
	},
	{
		id: 'cascade', name: 'Cheap first', short: 'Moves up only on failure',
		how: 'Starts on the cheap model. If it fails, or your check command fails, a stronger model takes over with the changed files and the error, but without the cheap model\'s reasoning.',
		goodFor: 'Projects with a good test command, when most tasks are small and you can wait.',
		watchOut: 'Set a check command below: without one it only notices errors and empty answers, not wrong answers. Slower, and hard tasks can cost more than starting strong.',
		flow: ['Cheap', 'Check', 'Strong if it failed'],
		source: { label: 'The Handoff Tax', url: 'https://arxiv.org/abs/2608.24358' },
	},
	{
		id: 'balanced', name: 'Balanced', short: 'Guesses a model for each task',
		how: 'Reads your message, judges how hard it is and picks a model of that strength. It stays on the current model while that is strong enough, because every switch makes the next model read everything again.',
		goodFor: 'Everyday chats with mixed requests, when saving matters more than the best answer.',
		watchOut: 'Difficulty is guessed from the words in your message. In a 2026 test, none of four routers that did this beat always using one good model.',
		flow: ['Judge task', 'One model'],
		source: { label: 'Why LLM Routing Is Hard', url: 'https://arxiv.org/abs/2612.26120' },
	},
	{
		id: 'table', name: 'By task type', short: 'One fixed model per task type',
		how: 'You choose one model for each type of request. Nothing is guessed beyond the type.',
		goodFor: 'When you already know which model you like for what.',
		watchOut: 'Can switch models between messages, and each switch loses the cache.',
		flow: ['Task type', 'Your model'],
		source: { label: 'Most of the LLM Routing Gap Is Task Type', url: 'https://arxiv.org/abs/2608.23023' },
	},
	{
		id: 'team', name: 'Team of models', short: 'One model directs the others',
		how: 'An orchestrator model splits the request into up to five steps, gives each step a model, and decides which earlier results each one sees. Routine requests skip this and get one cheap answer.',
		goodFor: 'Big requests with separate parts, or when you want a second model to check the first.',
		watchOut: 'Uses the most tokens. In a 2026 comparison, one new strong model alone did as well as teams or better, for less.',
		flow: ['Orchestrator', 'Up to 5 steps', 'Answer'],
		source: { label: 'Adapted from Conductor (ICLR 2026)', url: 'https://arxiv.org/abs/2512.04388' },
	},
];

// ---- custom routers ------------------------------------------------------------

export interface Rule {
	/** Any of these task types; empty means any. */
	readonly tasks?: readonly TaskKind[];
	/** Any of these words, separated by commas. */
	readonly contains?: string;
	/** Only once the chat holds more than this many thousand tokens. */
	readonly overK?: number;
	/** A model, a strength, or `strategy:<id>`. */
	readonly use: string;
}

export interface CustomRouter {
	readonly id: string;
	readonly name: string;
	readonly rules: readonly Rule[];
	readonly otherwise: string;
}

const TASKS: readonly TaskKind[] = ['routine', 'standard', 'hard', 'review'];

/** Settings are hand-editable, so nothing about their shape is taken for granted. */
export function cleanRouters(raw: unknown): CustomRouter[] {
	if (!Array.isArray(raw)) { return []; }
	const seen = new Set<string>();
	const out: CustomRouter[] = [];
	for (const r of raw) {
		if (!r || typeof r !== 'object' || typeof r.name !== 'string' || !r.name.trim()) { continue; }
		let id = typeof r.id === 'string' && /^[\w-]+$/.test(r.id) ? r.id : r.name.trim().toLowerCase().replace(/[^\w]+/g, '-') || 'router';
		while (seen.has(id)) { id += '-2'; }
		seen.add(id);
		const rules: Rule[] = (Array.isArray(r.rules) ? r.rules : [])
			.filter((x: any) => x && typeof x === 'object' && typeof x.use === 'string' && x.use)
			.map((x: any) => ({
				tasks: Array.isArray(x.tasks) ? x.tasks.filter((t: any) => TASKS.includes(t)) : [],
				contains: typeof x.contains === 'string' ? x.contains : '',
				overK: Number(x.overK) > 0 ? Number(x.overK) : undefined,
				use: x.use,
			}));
		out.push({ id, name: r.name.trim(), rules, otherwise: typeof r.otherwise === 'string' && r.otherwise ? r.otherwise : 'standard' });
	}
	return out;
}

const wordRe = (w: string) => new RegExp(`(^|[^\\p{L}\\p{N}_])${w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^\\p{L}\\p{N}_])`, 'iu');

export function ruleMatches(r: Rule, prompt: string, task: TaskKind, contextTokens: number): boolean {
	if (r.tasks?.length && !r.tasks.includes(task)) { return false; }
	const words = (r.contains || '').split(',').map(w => w.trim()).filter(Boolean);
	if (words.length && !words.some(w => wordRe(w).test(prompt))) { return false; }
	if (r.overK && contextTokens < r.overK * 1000) { return false; }
	return true;
}

// ---- choosing a model ------------------------------------------------------------

export interface PickInput {
	readonly models: readonly ModelInfo[];
	readonly budgets: Readonly<Record<ProviderId, ProviderBudget>>;
	readonly neededTokens: number;
	readonly compactAt: number;
	readonly warnAt: number;
	readonly now: number;
	readonly exclude?: readonly string[];
	readonly current?: { provider: ProviderId; model: string };
	/** Providers that cannot edit files without asking, when this step has to. */
	readonly readOnlyProviders?: readonly ProviderId[];
	/** Dollars per million tokens, where the user filled it in. Only breaks ties. */
	readonly prices?: Readonly<Record<string, number>>;
}

/** The model a name in a setting or a file means: `claude/opus`, `opus` or `Claude Opus`. */
export function findModel(ref: string, models: readonly ModelInfo[]): ModelInfo | undefined {
	const s = ref.trim().toLowerCase();
	return models.find(m => key(m).toLowerCase() === s)
		|| models.find(m => m.id.toLowerCase() === s)
		|| models.find(m => m.name.toLowerCase() === s);
}

/** The best free model of a strength. `stay` keeps the chat's model while it is strong enough. */
export function pickTier(want: Tier, i: PickInput, stay = false): ModelInfo | undefined {
	const exclude = new Set(i.exclude || []);
	const free = i.models.filter(m => !exclude.has(key(m)) && !blocked(i.budgets[m.provider], i.now));
	const cannotWrite = (m: ModelInfo) => !!i.readOnlyProviders?.includes(m.provider);
	if (stay && i.current) {
		const cur = free.find(m => m.provider === i.current!.provider && m.id === i.current!.model);
		if (cur && cur.tier >= want && !cannotWrite(cur) && i.budgets[cur.provider].used < i.warnAt) { return cur; }
	}
	const scored = free.map(m => {
		let score = Math.abs(m.tier - want) * 10;
		// Too weak is worse than too strong when strength was asked for.
		if (m.tier < want && want === 3) { score += 25; }
		score += i.budgets[m.provider].used * 6;
		if (i.neededTokens > m.contextWindow * i.compactAt) { score += 15; }
		if (cannotWrite(m)) { score += 50; }
		if (i.current && i.current.provider === m.provider && i.current.model === m.id) { score -= 4; }
		return { m, score, price: i.prices?.[key(m)] };
	});
	// Equal fit goes to the cheaper one, when both prices are known.
	scored.sort((a, b) => Math.abs(a.score - b.score) > 0.5 ? a.score - b.score
		: a.price !== undefined && b.price !== undefined && a.price !== b.price ? a.price - b.price : a.score - b.score);
	return scored[0]?.m;
}

/** A strength or one model; a named model that is unavailable gives way to one of the same strength. */
export function resolveRef(ref: Ref, i: PickInput, stay = false): RouteDecision {
	const notes: string[] = [];
	let want = REF_TIER[ref];
	if (!want) {
		const m = findModel(ref, i.models);
		if (m) {
			const why = blocked(i.budgets[m.provider], i.now);
			if (!why && !i.exclude?.includes(key(m))) { return { kind: 'use', model: m, notes }; }
			notes.push(`${m.name} is unavailable (${why || 'it already failed on this request'}); using a similar model.`);
			want = m.tier;
		} else {
			notes.push(`"${ref}" is not in your model list; using a standard model.`);
			want = 2;
		}
	}
	const best = pickTier(want, i, stay);
	return best ? { kind: 'use', model: best, notes }
		: { kind: 'stop', reason: 'No model is available: every provider is turned off, signed out, rate-limited or over its daily budget. Run "Agent Router: Show Usage and Limits" to see which.' };
}

/** Like `resolveRef`, but a strength goes first to a tool that can use cheaper helpers when the step has them. */
export function resolvePhase(p: Phase, i: PickInput): RouteDecision {
	if (p.helper && REF_TIER[p.ref]) {
		const d = resolveRef(p.ref, { ...i, models: i.models.filter(m => HELPER_PROVIDERS.includes(m.provider)) }, p.stay);
		if (d.kind === 'use' && d.model.tier >= REF_TIER[p.ref]) { return d; }
	}
	return resolveRef(p.ref, i, p.stay);
}

/** The model the lead's helpers run on: one of the same tool and weaker than the lead, or none. */
export function helperFor(ref: Ref, lead: ModelInfo, i: PickInput): ModelInfo | undefined {
	if (!HELPER_PROVIDERS.includes(lead.provider)) { return undefined; }
	const weaker = i.models.filter(m => m.provider === lead.provider && m.tier < lead.tier);
	return findModel(ref, weaker) ?? pickTier(REF_TIER[ref] ?? 1, { ...i, models: weaker, current: undefined });
}

// ---- what one message does -------------------------------------------------------

export type Role = 'solo' | 'plan' | 'build' | 'finish' | 'orchestrate';

export interface Phase {
	readonly role: Role;
	readonly ref: Ref;
	readonly access: Access;
	/** Keep the chat's current model if it is strong enough. */
	readonly stay: boolean;
	/** Said to the user: why this model. */
	readonly why: string;
	/** Cheap helpers this model can send out, where its tool allows it. */
	readonly helper?: Ref;
}

export interface TurnPlan {
	readonly strategy: string;
	/** The built-in strategy at work: a rule of a custom router can name one. */
	readonly base: string;
	readonly phases: readonly Phase[];
	/** Goes to the chat's state when the message succeeds. */
	readonly stage?: ChatState['stage'];
}

export interface StrategySettings {
	readonly strong: Ref;
	readonly cheap: Ref;
	readonly orchestrator: Ref;
	readonly table: Readonly<Record<TaskKind, Ref>>;
	readonly routers: readonly CustomRouter[];
}

export const DEFAULT_TABLE: Readonly<Record<TaskKind, Ref>> = Object.freeze({ routine: 'cheap', standard: 'standard', hard: 'strong', review: 'strong' });

export interface TurnInput {
	readonly prompt: string;
	readonly task: TaskKind;
	readonly access: Access;
	readonly state?: ChatState;
	/** The user typed /strong. */
	readonly strong?: boolean;
	readonly settings: StrategySettings;
}

const TASK_WORDS: Record<TaskKind, string> = { routine: 'a routine request', standard: 'a standard request', hard: 'a hard request', review: 'a review' };

export function planTurn(strategy: string, t: TurnInput, depth = 0): TurnPlan {
	const s = t.settings;
	const solo = (ref: Ref, why: string, stay = false, stage?: ChatState['stage']): TurnPlan =>
		({ strategy, base: strategy, phases: [{ role: 'solo', ref, access: t.access, stay, why }], stage });
	if (t.strong) { return solo(s.strong, 'you asked for the strong model'); }
	const what = TASK_WORDS[t.task];
	const stage = t.state?.strategy === strategy ? t.state.stage : undefined;
	const current = t.state ? `${t.state.provider}/${t.state.model}` : undefined;

	if (strategy.startsWith('custom:')) {
		const r = s.routers.find(x => `custom:${x.id}` === strategy);
		if (!r) { return solo('standard', 'that router no longer exists'); }
		const n = r.rules.findIndex(x => ruleMatches(x, t.prompt, t.task, t.state?.contextTokens || 0));
		const use = n >= 0 ? r.rules[n].use : r.otherwise;
		const why = n >= 0 ? `rule ${n + 1} of ${r.name}` : `no rule of ${r.name} matched`;
		const inner = /^strategy:(.+)$/.exec(use)?.[1];
		if (inner && depth === 0 && BUILT_IN.some(b => b.id === inner)) {
			// The inner strategy keeps its stage under this router's name.
			const st = t.state && t.state.strategy === strategy ? { ...t.state, strategy: inner } : t.state;
			const p = planTurn(inner, { ...t, state: st }, 1);
			return { ...p, strategy, phases: p.phases.map(x => ({ ...x, why: `${why}; ${x.why}` })) };
		}
		// The rule decides, even when it means leaving a stronger model.
		return solo(inner ? 'standard' : use, why);
	}

	switch (strategy) {
		case 'strong':
			return solo(s.strong, 'your strong model', true);
		case 'lead': {
			// Sending helpers out costs more than it saves on small things.
			const p = solo(s.strong, t.task === 'routine' ? what : 'leads and writes the code', true);
			return t.task === 'routine' ? p : { ...p, phases: p.phases.map(x => ({ ...x, helper: s.cheap })) };
		}
		case 'relay':
		case 'baton': {
			if (t.task === 'review') { return solo(s.strong, what, false, stage); }
			if (stage === 'finishing' && current) { return solo(current, 'the work was already handed off', false, stage); }
			if (t.task === 'routine') { return solo(s.cheap, what, false, stage); }
			if (t.access === 'read') { return solo(s.strong, 'this chat cannot change files, so there is nothing to hand off'); }
			return {
				strategy, base: strategy, stage: 'finishing', phases: [
					strategy === 'relay'
						? { role: 'plan', ref: s.strong, access: 'read', stay: false, why: 'plans the work' }
						: { role: 'build', ref: s.strong, access: 'write', stay: false, why: 'writes the first draft' },
					{ role: 'finish', ref: s.cheap, access: 'write', stay: false, why: strategy === 'relay' ? 'carries out the plan' : 'finishes the draft' },
				],
			};
		}
		case 'cascade':
			if (t.task === 'review') { return solo(s.strong, what, false, stage); }
			if (stage === 'escalated' && current) { return solo(current, 'the cheap model already failed in this chat', false, stage); }
			return solo(s.cheap, 'cheap first');
		case 'table':
			return solo(s.table[t.task] || DEFAULT_TABLE[t.task], what);
		case 'team':
			if (t.task === 'routine') { return solo(s.cheap, what); }
			return { strategy, base: strategy, phases: [{ role: 'orchestrate', ref: s.orchestrator, access: 'read', stay: false, why: 'splits the work' }] };
		default: {
			if (strategy.startsWith('file:')) {
				return { strategy, base: strategy, phases: [{ role: 'orchestrate', ref: s.orchestrator, access: 'read', stay: false, why: 'follows your file' }] };
			}
			const ref = { routine: 'cheap', standard: 'standard', hard: 'strong', review: 'strong' }[t.task];
			return solo(ref, what, true);
		}
	}
}

// ---- prompts between models --------------------------------------------------------

/** For steps that write code. Agents left alone add tests, docs and refactoring nobody asked for. */
export const MINIMAL_CHANGE = 'Change as little as the request needs. Do not add tests, docs, comments, type annotations, error handling or refactoring that it does not ask for. Still run what shows that your change works.';

/** With this line OpenAI's models solved fewer tasks in the study it comes from; the others did not. */
export const wantsMinimalChange = (p: ProviderId) => p !== 'codex';

export const LEAD_PROMPT = [
	'For this request you have cheap, fast helpers: the Agent tool with the type "helper". Every step of your own reads this whole conversation again, so fewer steps of your own cost less.',
	'- Send helpers to find and explain the code involved, to reproduce a bug, and to run tests and report only what fails.',
	'- Write all code changes yourself.',
	'- Start helpers that do not depend on each other in the same turn, in the foreground. One or two good ones are usually enough. Do a small lookup yourself.',
	'- Tell each one where to look, what to find out and what to report, in at most 150 words with file paths, line numbers and exact errors.',
	'- Copy the rules the user gave word for word into each helper\'s task, right before what it should do.',
	'- A helper can be wrong. Check a fact yourself before your change depends on it.',
].join('\n');

export const NO_HANDOFF = 'No handoff needed.';
export const endsWithoutHandoff = (answer: string) => /no handoff needed\W*$/i.test(answer.trim());

export function planPrompt(request: string): string {
	return [
		'You do the first part of this task: the plan. A smaller model will carry it out, and it sees only what you write here.',
		'Read the code you need. Do not change any files. Then write:',
		'1. The goal, in one or two sentences.',
		'2. Each file to change and exactly what changes in it. Give the code for the tricky parts.',
		'3. The order of the steps.',
		'4. What could go wrong.',
		'5. The commands that show it works.',
		`If the request needs no file changes, answer it fully instead and end with the line "${NO_HANDOFF}"`,
		'', 'The request:', request,
	].join('\n');
}

export function buildPrompt(request: string): string {
	return [
		'You do the hard part of this task. A smaller model will finish it.',
		'Write a working draft and run it or its tests once. Then stop, even if small things are left.',
		'End with: what works, what the test or run showed, and a list of what is left with file names.',
		`If nothing is left, end with the line "${NO_HANDOFF}"`,
		'', 'The request:', request,
	].join('\n');
}

export function finishPrompt(request: string, brief: string, planned: boolean): string {
	return [
		planned
			? 'A stronger model planned this task. Carry out its plan in this workspace, then run the checks it names. If the plan is wrong somewhere, say so and do what the request needs.'
			: 'A stronger model wrote a working draft in this workspace. Finish what it left and run the tests. Keep its approach.',
		'', planned ? 'The plan:' : 'Its report:', brief,
		// Last, so the user's own words are the nearest thing to the work.
		'', 'The request:', request,
	].join('\n');
}

export function repairPrompt(request: string, command: string, output: string): string {
	return [
		`The work on this request is in the workspace, but the project's check failed. Find the cause and fix it.`,
		'', `Check command: ${command}`, 'End of its output:', '```', output.slice(-4000), '```',
		'', 'The request:', request,
	].join('\n');
}

// ---- routers written as Markdown ---------------------------------------------------

export interface AgentFile { readonly name: string; readonly description: string; readonly model?: string; readonly body: string }
export interface FileRouter {
	readonly name: string;
	readonly description: string;
	readonly orchestrator?: string;
	readonly maxSteps: number;
	readonly instructions: string;
	readonly agents: readonly AgentFile[];
}

/** `key: value` lines between two `---` lines. Enough for names and models; not a YAML parser. */
export function frontmatter(text: string): { data: Record<string, string>; body: string } {
	const m = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
	if (!m) { return { data: {}, body: text.replace(/^\uFEFF/, '').trim() }; }
	const data: Record<string, string> = {};
	for (const line of m[1].split(/\r?\n/)) {
		const kv = /^([\w-]+)\s*:\s*(.*)$/.exec(line);
		if (kv) { data[kv[1].toLowerCase()] = kv[2].trim().replace(/^(["'])(.*)\1$/, '$2'); }
	}
	return { data, body: text.slice(m[0].length).trim() };
}

const MAIN_FILES = ['orchestrator.md', 'router.md', 'agents.md', 'claude.md', 'readme.md'];
const MAX_INSTRUCTIONS = 40_000;
const stem = (p: string) => p.split(/[\\/]/).pop()!.replace(/\.md$/i, '');

/** One file is the orchestrator's instructions. In a folder, the other files are its agents. */
export function parseFileRouter(label: string, files: readonly { path: string; text: string }[]): FileRouter {
	const rank = (p: string) => {
		const i = /[\\/]/.test(p) ? -1 : MAIN_FILES.indexOf(p.toLowerCase());
		return i < 0 ? 99 : i;
	};
	const sorted = [...files].sort((a, b) => rank(a.path) - rank(b.path) || a.path.localeCompare(b.path));
	const main = files.length === 1 ? sorted[0] : sorted.find(f => rank(f.path) < 99);
	const mf = main ? frontmatter(main.text) : { data: {} as Record<string, string>, body: '' };
	let room = MAX_INSTRUCTIONS;
	const take = (s: string) => { const r = s.slice(0, Math.max(0, room)); room -= r.length; return r; };
	const instructions = take(mf.body);
	const agents = sorted.filter(f => f !== main).slice(0, 30).map(f => {
		const a = frontmatter(f.text);
		return {
			name: a.data.name || stem(f.path),
			description: (a.data.description || a.body.split(/\r?\n/).find(l => l.trim() && !l.startsWith('#')) || '').slice(0, 300),
			model: a.data.model && !/^inherit$/i.test(a.data.model) ? a.data.model : undefined,
			body: take(a.body),
		};
	});
	return {
		name: mf.data.name || label,
		description: (mf.data.description || (agents.length ? `${agents.length} agent${agents.length === 1 ? '' : 's'} from a folder` : 'From a file')).slice(0, 200),
		orchestrator: mf.data.orchestrator || mf.data.model || undefined,
		maxSteps: Math.min(10, Math.max(1, Math.floor(Number(mf.data.steps)) || 5)),
		instructions,
		agents,
	};
}

export interface TeamStep {
	readonly title: string;
	readonly ref: Ref;
	readonly agent?: AgentFile;
	readonly task: string;
	/** Earlier steps whose results this one sees, from 0. */
	readonly sees: readonly number[];
	readonly write: boolean;
}

export function orchestratorPrompt(request: string, models: readonly ModelInfo[], access: Access, f?: FileRouter): string {
	const max = f?.maxSteps ?? 5;
	const strength = ['', 'cheap', 'standard', 'strong'];
	return [
		'You direct other models. Do not do the task yourself and do not change files. Decide who does what.',
		f?.instructions ? `Follow these instructions from the user when you decide:\n<instructions>\n${f.instructions}\n</instructions>` : '',
		f?.agents.length ? `Agents you can use:\n${f.agents.map(a => `- ${a.name}${a.model ? ` (model ${a.model})` : ''}: ${a.description}`).join('\n')}` : '',
		`Models you can use:\n${models.map(m => `- ${key(m)} (${strength[m.tier]})`).join('\n')}`,
		[
			`Use as few steps as the task needs, at most ${max}. One step is fine. Use strong models for hard design and hard code, cheap ones for simple parts.`,
			'Steps run one after another in the same workspace. The last step gives the final answer to the user.',
			access === 'read' ? 'No step may change files in this chat: "write" must be false.' : 'Set "write" to true only for steps that change files or run commands.',
			'Reply with only this JSON:',
			`{"steps":[{"title":"short name","model":"one of the models above",${f?.agents.length ? '"agent":"an agent name, or leave out",' : ''}"task":"full instructions for this step","sees":[1],"write":false}]}`,
			'Each step gets the user\'s rules word for word, so do not repeat them in "task".',
			'"sees" lists the numbers of earlier steps whose results this step needs. The first step is 1.',
		].join('\n'),
		`The request:\n${request}`,
	].filter(Boolean).join('\n\n');
}

/** The plan in an orchestrator's answer, or why it cannot be used. */
export function parseTeamPlan(answer: string, access: Access, f?: FileRouter): { steps: TeamStep[] } | { error: string } {
	const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(answer)?.[1];
	let raw: any;
	for (const c of [fenced, answer.slice(answer.indexOf('{'), answer.lastIndexOf('}') + 1)]) {
		if (!c) { continue; }
		try { raw = JSON.parse(c); break; } catch { /* next candidate */ }
	}
	const list: any[] = Array.isArray(raw?.steps) ? raw.steps : [];
	const max = f?.maxSteps ?? 5;
	if (!list.length) { return { error: 'the orchestrator did not return a plan' }; }
	if (list.length > max) { return { error: `the orchestrator asked for ${list.length} steps, and the limit is ${max}` }; }
	const steps: TeamStep[] = [];
	for (const [n, s] of list.entries()) {
		if (typeof s?.task !== 'string' || !s.task.trim()) { return { error: `step ${n + 1} has no task` }; }
		const agent = typeof s.agent === 'string' ? f?.agents.find(a => a.name.toLowerCase() === s.agent.trim().toLowerCase()) : undefined;
		steps.push({
			title: String(s.title || agent?.name || `Step ${n + 1}`).replace(/\s+/g, ' ').slice(0, 80),
			// The user's own choice in an agent file wins over the orchestrator's.
			ref: agent?.model || (typeof s.model === 'string' && s.model.trim() ? s.model.trim() : 'standard'),
			agent,
			task: s.task,
			sees: (Array.isArray(s.sees) ? s.sees : []).map((x: any) => Number(x) - 1).filter((x: number) => Number.isInteger(x) && x >= 0 && x < n),
			write: access === 'write' && s.write === true,
		});
	}
	return { steps };
}

export function stepPrompt(request: string, step: TeamStep, results: readonly { title: string; answer: string }[], last: boolean, rules = ''): string {
	return [
		`You do one step of a larger task. Others do the rest.${last ? ' Yours is the last step: write the final answer for the user.' : ''}`,
		step.agent?.body ? `Your role:\n<role>\n${step.agent.body}\n</role>` : '',
		`The whole request, for context:\n${request}`,
		...step.sees.filter(i => results[i]).map(i => `Result of step ${i + 1}, ${results[i].title}:\n<result>\n${results[i].answer.slice(-12_000)}\n</result>`),
		rules,
		`Your step:\n${step.task}`,
	].filter(Boolean).join('\n\n');
}

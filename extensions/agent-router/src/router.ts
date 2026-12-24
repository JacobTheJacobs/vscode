/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// The routing policy. Two limits are kept apart:
//  - context: how full the model's window is for this conversation (a per-chat matter,
//    answered with a short handoff into a fresh session);
//  - budget: how much of a provider's daily tokens or money is spent, or whether it is
//    rate-limited (a per-provider matter, answered by moving work to other models).
// No vscode import here, so it can be tested with plain node.

import { ModelInfo, ProviderId, Tier } from './providers';

export type TaskKind = 'routine' | 'standard' | 'hard' | 'review';

const HARD = /\b(fix|bug|debug|crash|race|deadlock|leak|implement|build|refactor|migrat\w*|architect\w*|optimi[sz]e|performance|security|vulnerab\w*|failing|regression|root cause|concurren\w*|port\b)/i;
const ROUTINE = /\b(summari[sz]e|summary|explain|what (is|does|are)|translate|rename|commit message|changelog|docs?|readme|comment|draft|marketing|tweet|post|email|outline|list|format|spell|typo|title)\b/i;

export function classifyTask(prompt: string, command?: string): TaskKind {
	if (command === 'review' || /^\s*(please\s+)?review\b|code review/i.test(prompt)) { return 'review'; }
	if (HARD.test(prompt)) { return 'hard'; }
	if (ROUTINE.test(prompt) && prompt.length < 1500) { return 'routine'; }
	return 'standard';
}

export const TASK_TIER: Record<TaskKind, Tier> = { routine: 1, standard: 2, hard: 3, review: 3 };

/** Rough count: four characters a token. Provider-reported numbers replace it after each call. */
export function estimateTokens(text: string): number {
	return Math.ceil((text || '').length / 4);
}

export interface ProviderBudget {
	/** Share of the daily token or money budget used, whichever is higher. 0 when no budget is set. */
	readonly used: number;
	/** Rate-limited or out of credits until this time (ms since epoch). */
	readonly coolingUntil?: number;
	readonly coolingReason?: string;
	readonly enabled: boolean;
	readonly available: boolean;
}

export interface RouteInput {
	readonly requested: ModelInfo | 'auto';
	readonly task: TaskKind;
	readonly models: readonly ModelInfo[];
	readonly budgets: Readonly<Record<ProviderId, ProviderBudget>>;
	/** Tokens the next call will carry: the current context plus the new prompt. */
	readonly neededTokens: number;
	/** The model the chat used last turn; staying keeps its session. */
	readonly current?: { provider: ProviderId; model: string };
	readonly compactAt: number;
	readonly warnAt: number;
	readonly switchExplicit: boolean;
	readonly now: number;
	readonly prices?: Readonly<Record<string, number>>;
	readonly readOnlyProviders?: readonly ProviderId[];
	/** Models already tried this request. */
	readonly exclude?: readonly string[];
}

export type RouteDecision =
	| { kind: 'use'; model: ModelInfo; notes: string[] }
	| { kind: 'stop'; reason: string };

export const key = (m: { provider: ProviderId; id?: string; model?: string }) => `${m.provider}/${m.id ?? m.model}`;

export function blocked(b: ProviderBudget | undefined, now: number): string | undefined {
	if (!b || !b.enabled) { return 'turned off'; }
	if (!b.available) { return 'not installed or not signed in'; }
	if (b.coolingUntil && b.coolingUntil > now) {
		const min = Math.ceil((b.coolingUntil - now) / 60000);
		return `${b.coolingReason || 'rate-limited'}, about ${min} min left`;
	}
	if (b.used >= 1) { return 'daily budget used up'; }
	return undefined;
}

export function route(r: RouteInput): RouteDecision {
	const notes: string[] = [];
	const exclude = new Set(r.exclude || []);

	if (r.requested !== 'auto') {
		const m = r.requested;
		const why = blocked(r.budgets[m.provider], r.now);
		if (!why && !exclude.has(key(m))) {
			const b = r.budgets[m.provider];
			if (b.used >= r.warnAt) { notes.push(`${m.name}: ${Math.round(b.used * 100)}% of today's budget used.`); }
			return { kind: 'use', model: m, notes };
		}
		if (!r.switchExplicit) {
			return { kind: 'stop', reason: `${m.name} is unavailable (${why || 'it already failed on this request'}). Pick another model, choose Auto, or turn on agentRouter.switchExplicitModel.` };
		}
		notes.push(`${m.name} is unavailable (${why || 'it failed'}); switching.`);
	}

	const target = r.requested === 'auto' ? TASK_TIER[r.task] : r.requested.tier;
	let best: { m: ModelInfo; score: number } | undefined;
	for (const m of r.models) {
		if (exclude.has(key(m))) { continue; }
		const b = r.budgets[m.provider];
		if (blocked(b, r.now)) { continue; }
		// A model whose window is already too small for this conversation would need a
		// handoff right away; a bigger window avoids that.
		const fits = r.neededTokens <= m.contextWindow * r.compactAt;
		// Spending is high: routine and standard work moves one tier down. Hard work
		// and reviews keep their strength; their input is shortened instead.
		let want = target;
		if (b.used >= r.warnAt && (r.task === 'routine' || r.task === 'standard')) { want = Math.max(1, target - 1) as Tier; }
		let score = Math.abs(m.tier - want) * 10;
		if (m.tier < want && (r.task === 'hard' || r.task === 'review')) { score += 25; }
		score += b.used * 6;
		if (!fits) { score += 15; }
		if (r.readOnlyProviders?.includes(m.provider)) { score += 50; }
		if (r.current && r.current.provider === m.provider && r.current.model === m.id) { score -= 4; }
		// Equal fit goes to the cheaper one, when both prices are known.
		const price = r.prices?.[key(m)], other = best && r.prices?.[key(best.m)];
		if (best && Math.abs(score - best.score) <= 0.5 && price !== undefined && other !== undefined && price !== other) {
			if (price < other) { best = { m, score }; }
			continue;
		}
		if (!best || score < best.score) { best = { m, score }; }
	}
	if (!best) {
		return { kind: 'stop', reason: 'No model is available: every provider is turned off, signed out, rate-limited or over its daily budget. Run "Agent Router: Show Usage and Limits" to see which.' };
	}
	if (r.requested === 'auto') {
		notes.unshift(`Auto picked ${best.m.name} for a ${r.task} request.`);
	}
	return { kind: 'use', model: best.m, notes };
}

/** A stronger model after a failed or empty answer: same provider first, then any. */
export function escalate(from: ModelInfo, models: readonly ModelInfo[], budgets: Readonly<Record<ProviderId, ProviderBudget>>, now: number, exclude: readonly string[]): ModelInfo | undefined {
	const ex = new Set(exclude);
	const ok = (m: ModelInfo) => m.tier > from.tier && !ex.has(key(m)) && !blocked(budgets[m.provider], now);
	const sorted = [...models].sort((a, b) => a.tier - b.tier);
	return sorted.find(m => ok(m) && m.provider === from.provider) || sorted.find(ok);
}

// ---- per-chat state and handoffs ------------------------------------------

export interface ChatState {
	provider: ProviderId;
	model: string;
	sessionId?: string;
	/** The prompt size of the last model call, as reported or estimated. */
	contextTokens: number;
	contextWindow: number;
	goal: string;
	requests: string[];
	files: string[];
	lastAnswer: string;
	openIssues: string[];
	handoffs: number;
	/** The routing strategy that ran the last message. */
	strategy?: string;
	/** Where a one-way strategy is: already handed off, or already moved up. */
	stage?: 'finishing' | 'escalated';
	/** What the last model did, so the next one need not find it out again. */
	steps?: string[];
	/** Which version of the shared project notes this session was given. */
	notes?: string;
}

export function needsHandoff(s: ChatState | undefined, nextPromptTokens: number, window: number, compactAt: number): boolean {
	if (!s?.sessionId) { return false; }
	return s.contextTokens + nextPromptTokens >= window * compactAt;
}

const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n) + '…' : s);
const tail = (s: string, n: number) => (s.length > n ? '…' + s.slice(-n) : s);

/**
 * A task handoff, never the transcript: goal, recent asks, files, open issues, tests, last answer.
 * `failed`: a stronger model takes over after a failure. A weak model's reasoning misleads it, so it
 * gets the files and the errors only.
 */
export function buildHandoff(s: ChatState, failed = false): string {
	const tests = s.lastAnswer.split('\n').filter(l => /\b(test|tests|passed|failed|failing|pass|fail)\b/i.test(l)).slice(0, 6);
	const parts = [
		'<handoff>',
		'This continues earlier work in this workspace. The full history is not included; this is a summary.',
		`Goal: ${clip(s.goal, 2000)}`,
	];
	if (s.requests.length > 1) { parts.push('Recent requests:', ...s.requests.slice(-5).map(r => `- ${clip(r, 1000)}`)); }
	if (s.files.length) { parts.push('Files changed so far:', ...s.files.slice(-30).map(f => `- ${f}`)); }
	if (s.openIssues.length) { parts.push('Open issues:', ...s.openIssues.slice(-5).map(i => `- ${clip(i, 300)}`)); }
	if (tests.length && !failed) { parts.push('Test notes from the last answer:', ...tests.map(t => `- ${clip(t.trim(), 200)}`)); }
	if (s.steps?.length && !failed) { parts.push('Commands and tools used last:', ...s.steps.slice(-20).map(t => `- ${clip(t, 160)}`)); }
	if (failed) { parts.push('The last attempt failed. Look at the workspace yourself; do not assume the changes so far are right.'); }
	else if (s.lastAnswer) { parts.push('Last answer (end of it):', tail(s.lastAnswer.trim(), 4000)); }
	parts.push('</handoff>');
	return parts.join('\n');
}

// Said by the user as an instruction about how to work, or lifting one said before.
const RULE = /\b(do not|don['’]?t|never|always|must|mustn['’]?t|should not|shouldn['’]?t|i don['’]?t want|avoid|make sure|be sure to|stick to|without \w+ing|leave \S+( \S+)? (alone|as)|only (use|change|edit|touch|run|work|write|in|the)|no (new|more|extra|other|external)|you (can|may) now|from now on|no longer)\b/i;
// The same words in a description of a problem: "I don't know", "it never works".
const NOT_RULE = /\b(i|it|this|that|they|which|he|she) ((do not|don['’]?t) (?!want)|never\b|always\b)|\bdon['’]?t (know|understand|see why|worry|mind)\b/i;
const MAX_RULES = 8000;

/** Sentences of the user's messages that say how to work, word for word, oldest first. */
export function collectRules(messages: readonly string[]): string[] {
	const found = new Set<string>();
	for (const m of messages) {
		for (const line of m.replace(/```[\s\S]*?(```|$)/g, '').split(/\r?\n|(?<=[.!?])\s+/)) {
			const s = line.trim();
			if (!s || s.endsWith('?') || !RULE.test(s) || NOT_RULE.test(s)) { continue; }
			// Said again: it counts from the last time.
			found.delete(s);
			found.add(s);
		}
	}
	const all = [...found];
	// Half a rule can say the opposite, so whole old ones go first.
	while (all.join('\n').length > MAX_RULES) { all.shift(); }
	return all;
}

/** Goes right before the task: rules further away, or only in a summary, are often broken. */
export function rulesText(rules: readonly string[]): string {
	return rules.length ? ['Rules the user gave in this chat, word for word. Follow all of them. If two disagree, the later one counts.', ...rules.map(r => `- ${r.replace(/^[-*•]\s*/, '')}`)].join('\n') : '';
}

const MAX_NOTES = 12_000;

/** The project's shared notes, for a model that has not seen them or saw an older version. */
export function notesText(file: string, notes: string, canWrite: boolean): string {
	const text = notes.trim();
	if (!text) { return ''; }
	return [
		`<project-notes file="${file}">`,
		'Notes about this project, shared by all models. They can be out of date: when they and the code disagree, the code is right, and say so.',
		clip(text, MAX_NOTES),
		text.length > MAX_NOTES ? `(Cut here. The rest is in ${file}.)` : '',
		'</project-notes>',
		canWrite ? `If you find out something lasting about this project that another model would need and the code does not show, add it to ${file} as one short line. Most requests need no new line. Never put passwords, keys or personal details in it.` : '',
	].filter(Boolean).join('\n');
}

export function nextState(prev: ChatState | undefined, m: ModelInfo, prompt: string): ChatState {
	const same = prev && prev.provider === m.provider && prev.model === m.id;
	const base: ChatState = prev
		? { ...prev, requests: [...prev.requests], files: [...prev.files], openIssues: [], steps: [] }
		: { provider: m.provider, model: m.id, contextTokens: 0, contextWindow: m.contextWindow, goal: prompt, requests: [], files: [], lastAnswer: '', openIssues: [], handoffs: 0 };
	base.provider = m.provider;
	base.model = m.id;
	base.contextWindow = m.contextWindow;
	if (!same) { base.sessionId = undefined; base.contextTokens = 0; base.notes = undefined; }
	// Several models can work on one message; it is still one request.
	if (base.requests[base.requests.length - 1] !== prompt) { base.requests.push(prompt); }
	if (base.requests.length > 12) { base.requests.splice(0, base.requests.length - 12); }
	return base;
}

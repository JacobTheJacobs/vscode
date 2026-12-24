/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { Access, AgentEvent, classifyError, listModelsArgs, ModelInfo, parseModelList, PROVIDER_LABEL, ProviderId, PROVIDERS, Tier } from './providers';
import { fileRouterId, FileRouterEntry, loadFileRouter } from './files';
import { RoutingPanel, StrategyDay } from './panel';
import { NOTES_FILE } from './activity';
import { ActivityPanel } from './activityPanel';
import { runAgent, runCheck, runQuiet } from './runner';
import { buildHandoff, ChatState, classifyTask, collectRules, escalate, estimateTokens, key, needsHandoff, nextState, notesText, ProviderBudget, route, RouteDecision, rulesText, TaskKind } from './router';
import { buildPrompt, BUILT_IN, cleanRouters, DEFAULT_STRATEGY, DEFAULT_TABLE, endsWithoutHandoff, findModel, finishPrompt, helperFor, LEAD_PROMPT, MINIMAL_CHANGE, orchestratorPrompt, parseTeamPlan, Phase, PickInput, planPrompt, planTurn, Ref, repairPrompt, resolvePhase, resolveRef, stepPrompt, StrategySettings, wantsMinimalChange } from './strategies';

const ROUTER_VENDOR = 'router';
const vendorOf = (p: ProviderId) => `${p}-cli`;
const providerOfVendor = (v: string): ProviderId | undefined => PROVIDERS.find(p => vendorOf(p) === v);

// ---- settings ----------------------------------------------------------------

interface ProviderSettings { enabled?: boolean; command?: string; dailyTokenBudget?: number; dailyCostBudgetUsd?: number }
interface ModelSettings { tier?: Tier; contextWindow?: number; hidden?: boolean; price?: number }

function cfg() {
	const c = vscode.workspace.getConfiguration('agentRouter');
	return {
		providers: c.get<Record<string, ProviderSettings>>('providers', {}),
		models: c.get<Record<string, ModelSettings>>('models', {}),
		compactAt: c.get<number>('compactAt', 0.7),
		warnAt: c.get<number>('budgetWarnAt', 0.8),
		switchExplicit: c.get<boolean>('switchExplicitModel', false),
		unattended: c.get<boolean>('allowUnattendedTools', false),
		checkCommand: c.get<string>('checkCommand', '').trim(),
		routerFiles: c.get<string[]>('routerFiles', []).filter(p => typeof p === 'string' && p.trim()),
		timeoutMs: Math.max(1, c.get<number>('timeoutMinutes', 30)) * 60_000,
	};
}

function strategySettings(): StrategySettings {
	const c = vscode.workspace.getConfiguration('agentRouter');
	const table = c.get<Partial<Record<TaskKind, Ref>>>('taskModels', {});
	return {
		strong: c.get<string>('strongModel', '') || 'strong',
		cheap: c.get<string>('cheapModel', '') || 'cheap',
		orchestrator: c.get<string>('orchestratorModel', '') || 'strong',
		table: { ...DEFAULT_TABLE, ...Object.fromEntries(Object.entries(table).filter(([, v]) => typeof v === 'string' && v)) },
		routers: cleanRouters(c.get('customRouters', [])),
	};
}

function prices(): Record<string, number> {
	return Object.fromEntries(Object.entries(cfg().models).filter(([, m]) => typeof m?.price === 'number').map(([k, m]) => [k, m.price!]));
}

function commandFor(p: ProviderId): string {
	return cfg().providers[p]?.command || p;
}

function onPath(cmd: string): boolean {
	if (path.isAbsolute(cmd)) { return fs.existsSync(cmd); }
	const exts = process.platform === 'win32' ? (process.env.PATHEXT || '.EXE;.CMD').split(';') : [''];
	for (const dir of (process.env.PATH || '').split(path.delimiter)) {
		for (const ext of exts) {
			try { fs.accessSync(path.join(dir, cmd + ext), fs.constants.X_OK); return true; } catch { /* next */ }
		}
	}
	return false;
}

// ---- usage ledger --------------------------------------------------------------

interface ProviderDay { input: number; cached: number; output: number; costUsd: number; requests: number; estimated: boolean }
interface Ledger {
	day: string;
	strategies?: Record<string, StrategyDay>;
	providers: Partial<Record<ProviderId, ProviderDay>>;
	models: Record<string, ProviderDay>;
	cooling: Partial<Record<ProviderId, { until: number; reason: string }>>;
}

const today = () => new Date().toISOString().slice(0, 10);
const emptyDay = (): ProviderDay => ({ input: 0, cached: 0, output: 0, costUsd: 0, requests: 0, estimated: false });

class UsageLedger {
	private static readonly KEY = 'agentRouter.ledger';
	constructor(private readonly memento: vscode.Memento) { }

	get(): Ledger {
		const l = this.memento.get<Ledger>(UsageLedger.KEY);
		if (!l || l.day !== today()) { return { day: today(), providers: {}, models: {}, cooling: l?.cooling || {} }; }
		return l;
	}

	async add(m: ModelInfo, u: Extract<AgentEvent, { kind: 'usage' }>, requests: number): Promise<void> {
		const l = this.get();
		for (const [bucket, k] of [[l.providers, m.provider], [l.models, key(m)]] as const) {
			const d = (bucket as Record<string, ProviderDay>)[k] ||= emptyDay();
			d.input += u.input; d.cached += u.cached; d.output += u.output;
			d.costUsd += u.costUsd || 0; d.requests += requests;
			d.estimated ||= !u.exact;
		}
		await this.memento.update(UsageLedger.KEY, l);
	}

	/** What each strategy did today, so they can be compared on the user's own work. */
	async note(strategy: string, d: Partial<StrategyDay>): Promise<void> {
		const l = this.get();
		const s = (l.strategies ||= {})[strategy] ||= { requests: 0, tokens: 0, costUsd: 0, escalated: 0, failed: 0 };
		for (const k of Object.keys(d) as (keyof StrategyDay)[]) { s[k] += d[k] || 0; }
		await this.memento.update(UsageLedger.KEY, l);
	}

	async cool(p: ProviderId, until: number, reason: string): Promise<void> {
		const l = this.get();
		l.cooling[p] = { until, reason };
		await this.memento.update(UsageLedger.KEY, l);
	}

	async reset(): Promise<void> {
		await this.memento.update(UsageLedger.KEY, undefined);
	}

	budgets(available: ReadonlySet<ProviderId>): Record<ProviderId, ProviderBudget> {
		const l = this.get();
		const s = cfg().providers;
		const out = {} as Record<ProviderId, ProviderBudget>;
		for (const p of PROVIDERS) {
			const d = l.providers[p] || emptyDay();
			const tb = s[p]?.dailyTokenBudget, cb = s[p]?.dailyCostBudgetUsd;
			const used = Math.max(tb ? (d.input + d.output) / tb : 0, cb ? d.costUsd / cb : 0);
			out[p] = { used, enabled: s[p]?.enabled !== false, available: available.has(p), coolingUntil: l.cooling[p]?.until, coolingReason: l.cooling[p]?.reason };
		}
		return out;
	}
}

/** "try again in 20 minutes", "retry after 30s": when to look again. Fifteen minutes if it does not say. */
function retryAfterMs(msg: string): number {
	const m = /(?:try again|retry|resets?)\D{0,20}(\d+(?:\.\d+)?)\s*(s|sec|seconds?|m|min|minutes?|h|hours?)\b/i.exec(msg);
	if (!m) { return 15 * 60_000; }
	const n = parseFloat(m[1]);
	const unit = m[2][0].toLowerCase();
	return Math.min(24 * 3600_000, Math.max(60_000, n * (unit === 'h' ? 3600_000 : unit === 'm' ? 60_000 : 1000)));
}

const fmt = (n: number) => n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}K` : String(Math.round(n));

// ---- model catalog -----------------------------------------------------------

class Catalog {
	private static readonly KEY = 'agentRouter.models';
	private readonly _onDidChange = new vscode.EventEmitter<void>();
	readonly onDidChange = this._onDidChange.event;
	private raw: ModelInfo[];
	readonly available = new Set<ProviderId>();

	constructor(private readonly memento: vscode.Memento) {
		this.raw = memento.get<ModelInfo[]>(Catalog.KEY, []);
		for (const m of this.raw) { this.available.add(m.provider); }
	}

	/** With the user's tier, window and hidden overrides applied. */
	models(provider?: ProviderId): ModelInfo[] {
		const o = cfg().models;
		const s = cfg().providers;
		return this.raw
			.filter(m => (!provider || m.provider === provider) && s[m.provider]?.enabled !== false && !o[key(m)]?.hidden)
			.map(m => ({ ...m, tier: o[key(m)]?.tier ?? m.tier, contextWindow: o[key(m)]?.contextWindow ?? m.contextWindow }));
	}

	find(provider: ProviderId, id: string): ModelInfo | undefined {
		return this.models(provider).find(m => m.id === id);
	}

	/** Settings changed: the same models, seen differently. */
	changed(): void { this._onDidChange.fire(); }

	async refresh(): Promise<void> {
		const lists = await Promise.all(PROVIDERS.map(async p => {
			const cmd = commandFor(p);
			if (!onPath(cmd)) { return { p, ok: false, models: [] as ModelInfo[] }; }
			const args = listModelsArgs(p);
			const out = args ? await runQuiet(cmd, args) : '';
			const models = parseModelList(p, out);
			// The CLI is there but listed nothing: keep what was known before.
			return { p, ok: true, models: models.length ? models : this.raw.filter(m => m.provider === p) };
		}));
		this.available.clear();
		const all: ModelInfo[] = [];
		for (const l of lists) {
			if (l.ok) { this.available.add(l.p); }
			all.push(...l.models);
		}
		this.raw = all;
		await this.memento.update(Catalog.KEY, all);
		this._onDidChange.fire();
	}
}

// ---- helpers -----------------------------------------------------------------

function workspaceCwd(): { cwd: string; hasFolder: boolean } {
	const f = vscode.workspace.workspaceFolders?.find(w => w.uri.scheme === 'file');
	return f ? { cwd: f.uri.fsPath, hasFolder: true } : { cwd: os.homedir(), hasFolder: false };
}

function git(cwd: string, args: string[]): Promise<string> {
	return new Promise(res => execFile('git', args, { cwd, maxBuffer: 8 * 1024 * 1024 }, (err, out) => res(err ? '' : out)));
}

/** The project's shared notes. A folder that is not trusted must not tell models anything. */
async function projectNotes(cwd: string, hasFolder: boolean): Promise<string> {
	if (!hasFolder || !vscode.workspace.isTrusted) { return ''; }
	try { return await fs.promises.readFile(path.join(cwd, NOTES_FILE), 'utf8'); } catch { return ''; }
}

async function referencesText(refs: readonly vscode.ChatPromptReference[]): Promise<string> {
	const parts: string[] = [];
	let budget = 40_000;
	for (const r of refs) {
		const v = r.value;
		if (v instanceof vscode.Location) {
			try {
				const doc = await vscode.workspace.openTextDocument(v.uri);
				const text = doc.getText(v.range).slice(0, budget);
				budget -= text.length;
				parts.push(`Selected in ${vscode.workspace.asRelativePath(v.uri)} lines ${v.range.start.line + 1}-${v.range.end.line + 1}:\n\`\`\`\n${text}\n\`\`\``);
			} catch { /* unreadable */ }
		} else if (v instanceof vscode.Uri) {
			parts.push(`Attached: ${v.scheme === 'file' ? v.fsPath : v.toString()}`);
		} else if (typeof v === 'string' && v.length < budget) {
			budget -= v.length;
			parts.push(v);
		}
	}
	return parts.join('\n\n');
}

/** The last state this participant left in the chat, if any. */
function previousState(ctx: vscode.ChatContext): { state?: ChatState; fromHistory?: string } {
	for (let i = ctx.history.length - 1; i >= 0; i--) {
		const t = ctx.history[i];
		if (t instanceof vscode.ChatResponseTurn) {
			const s = t.result.metadata?.agentRouter as ChatState | undefined;
			if (s) { return { state: s }; }
		}
	}
	// Turns from before this extension, or from another participant: summarise them by hand.
	if (!ctx.history.length) { return {}; }
	const lines: string[] = [];
	for (const t of ctx.history.slice(-8)) {
		if (t instanceof vscode.ChatRequestTurn) { lines.push(`User: ${t.prompt.slice(0, 400)}`); }
		else if (t instanceof vscode.ChatResponseTurn) {
			const text = t.response.map(p => p instanceof vscode.ChatResponseMarkdownPart ? p.value.value : '').join('');
			if (text) { lines.push(`Assistant: ${text.slice(-800)}`); }
		}
	}
	return { fromHistory: `<handoff>\nEarlier in this chat:\n${lines.join('\n')}\n</handoff>` };
}

// ---- activation --------------------------------------------------------------

export function activate(context: vscode.ExtensionContext): void {
	const catalog = new Catalog(context.globalState);
	/** The first look at which models there are. In a new profile nothing is known until it is done. */
	const firstLook = catalog.refresh();
	const ledger = new UsageLedger(context.globalState);
	const status = vscode.window.createChatStatusItem('agentRouter.usage');
	context.subscriptions.push(status);

	const updateStatus = (current?: ChatState) => {
		const l = ledger.get();
		const b = ledger.budgets(catalog.available);
		const total = Object.values(l.providers).reduce((a, d) => a + (d?.input || 0) + (d?.output || 0), 0);
		const cost = Object.values(l.providers).reduce((a, d) => a + (d?.costUsd || 0), 0);
		status.title = 'Agent Router';
		status.description = current
			? `${PROVIDER_LABEL[current.provider]} ${current.model} · context ${Math.round(100 * current.contextTokens / Math.max(1, current.contextWindow))}%`
			: `Today ${fmt(total)} tokens${cost ? ` · $${cost.toFixed(2)}` : ''}`;
		status.detail = PROVIDERS.map(p => {
			const d = l.providers[p];
			const why = b[p].coolingUntil && b[p].coolingUntil! > Date.now() ? ` (${b[p].coolingReason})` : !b[p].available ? ' (not installed)' : '';
			const pct = b[p].used ? ` ${Math.round(b[p].used * 100)}% of budget` : '';
			return `${PROVIDER_LABEL[p]}: ${fmt((d?.input || 0) + (d?.output || 0))}${pct}${why}`;
		}).join(' · ');
		status.show();
	};

	// ---- routing strategies, built in and the user's own ----

	let fileRouters: FileRouterEntry[] = [];
	const loadFiles = async () => { fileRouters = await Promise.all(cfg().routerFiles.map(loadFileRouter)); };
	const strategyList = () => [
		...BUILT_IN.map(b => ({ id: b.id, name: b.name, short: b.short, how: b.how })),
		...strategySettings().routers.map(r => ({ id: `custom:${r.id}`, name: r.name, short: `${r.rules.length} rule${r.rules.length === 1 ? '' : 's'} of yours`, how: 'Your own rules, checked from the top. The first one that matches decides.' })),
		...fileRouters.filter(f => f.router).map(f => ({ id: `file:${f.id}`, name: f.router!.name, short: f.router!.description.slice(0, 60), how: `An orchestrator model follows ${vscode.workspace.asRelativePath(f.path)} to decide which model does what.` })),
	];
	const strategyName = (id: string) => strategyList().find(x => x.id === id)?.name ?? id;

	// ---- model picker: one vendor per CLI, plus Routing ----

	const toInfo = (m: ModelInfo): vscode.LanguageModelChatInformation => ({
		id: m.id,
		name: m.name,
		family: `${m.provider}-${m.id}`,
		version: '1',
		detail: `${PROVIDER_LABEL[m.provider]} CLI · tier ${m.tier}`,
		tooltip: `${PROVIDER_LABEL[m.provider]} ${m.id}, ${fmt(m.contextWindow)} context`,
		maxInputTokens: m.contextWindow,
		maxOutputTokens: 32_000,
		maxContextWindowTokens: m.contextWindow,
		isUserSelectable: true,
		capabilities: { toolCalling: true },
	} as vscode.LanguageModelChatInformation);

	const directCall = async (m: ModelInfo, messages: readonly vscode.LanguageModelChatRequestMessage[], progress: vscode.Progress<vscode.LanguageModelResponsePart>, token: vscode.CancellationToken) => {
		const prompt = messages.map(msg => {
			const text = msg.content.map(c => c instanceof vscode.LanguageModelTextPart ? c.value : '').join('');
			return msg.role === vscode.LanguageModelChatMessageRole.User ? text : `[assistant]\n${text}`;
		}).join('\n\n');
		const { cwd } = workspaceCwd();
		let err = '';
		const res = await runAgent({
			command: commandFor(m.provider), provider: m.provider, model: m.id, prompt, cwd,
			access: 'read', unattended: false, timeoutMs: cfg().timeoutMs,
			onCancel: l => token.onCancellationRequested(l),
			onEvent: e => {
				if (e.kind === 'text') { progress.report(new vscode.LanguageModelTextPart(e.text)); }
				else if (e.kind === 'usage') { void ledger.add(m, e, 1).then(() => updateStatus()); }
				else if (e.kind === 'error') { err = e.message; }
			},
		});
		if (!res.cancelled && (res.code !== 0 || err)) {
			const msg = err || res.stderr || `${PROVIDER_LABEL[m.provider]} exited with code ${res.code}`;
			if (classifyError(msg) === 'quota') { await ledger.cool(m.provider, Date.now() + retryAfterMs(msg), 'rate-limited'); }
			throw new Error(msg);
		}
	};

	for (const p of PROVIDERS) {
		context.subscriptions.push(vscode.lm.registerLanguageModelChatProvider(vendorOf(p), {
			onDidChangeLanguageModelChatInformation: catalog.onDidChange,
			provideLanguageModelChatInformation: () => catalog.models(p).map(toInfo),
			provideLanguageModelChatResponse: async (info, messages, _options, progress, token) => {
				const m = catalog.find(p, info.id);
				if (!m) { throw new Error(`Unknown model ${info.id}`); }
				await directCall(m, messages, progress, token);
			},
			provideTokenCount: async (_m, text) => estimateTokens(typeof text === 'string' ? text : JSON.stringify(text.content)),
		}));
	}

	context.subscriptions.push(vscode.lm.registerLanguageModelChatProvider(ROUTER_VENDOR, {
		onDidChangeLanguageModelChatInformation: catalog.onDidChange,
		provideLanguageModelChatInformation: () => {
			const max = Math.max(200_000, ...catalog.models().map(m => m.contextWindow));
			return strategyList().map(x => ({
				id: x.id, name: x.name, family: 'router', version: '1', detail: x.short, tooltip: x.how,
				maxInputTokens: max, maxOutputTokens: 32_000, maxContextWindowTokens: max,
				isUserSelectable: true, isDefault: x.id === DEFAULT_STRATEGY, capabilities: { toolCalling: true },
			} as vscode.LanguageModelChatInformation));
		},
		provideLanguageModelChatResponse: async (_info, messages, _o, progress, token) => {
			// Direct calls (titles, commit messages, summaries) are routine work.
			const prompt = messages.map(m => m.content.map(c => c instanceof vscode.LanguageModelTextPart ? c.value : '').join('')).join('\n');
			const d = route({
				requested: 'auto', task: 'routine', prices: prices(), models: catalog.models(), budgets: ledger.budgets(catalog.available),
				neededTokens: estimateTokens(prompt), compactAt: cfg().compactAt, warnAt: cfg().warnAt,
				switchExplicit: true, now: Date.now(),
			});
			if (d.kind === 'stop') { throw new Error(d.reason); }
			await directCall(d.model, messages, progress, token);
		},
		provideTokenCount: async (_m, text) => estimateTokens(typeof text === 'string' ? text : JSON.stringify(text.content)),
	}));

	// ---- the chat participant ----

	const handler: vscode.ChatRequestHandler = async (request, ctx, stream, token) => {
		const c = cfg();
		if (request.command === 'usage') {
			stream.markdown(usageMarkdown(ledger, catalog));
			return {};
		}

		if (!catalog.models().length) {
			stream.progress('Looking for models.');
			await firstLook;
		}

		const { cwd, hasFolder } = workspaceCwd();
		const modeName = request.modeInstructions2?.name ?? '';
		let access: Access = /^(ask|plan)$/i.test(modeName) ? 'read' : 'write';
		if (!hasFolder || !vscode.workspace.isTrusted || request.command === 'review') { access = 'read'; }
		const unattended = c.unattended || request.permissionLevel === 'autoApprove' || request.permissionLevel === 'autopilot';

		const prev = previousState(ctx);
		let userPrompt = request.prompt;
		const refs = await referencesText(request.references);
		if (refs) { userPrompt += '\n\n' + refs; }

		if (request.command === 'review') {
			// Reviews are never skipped to save tokens; the input is cut to what a review needs.
			const diff = (await git(cwd, ['diff', 'HEAD'])) || (await git(cwd, ['diff']));
			const st = await git(cwd, ['status', '--short']);
			userPrompt = [
				'Review the change below. Report real problems only (bugs, regressions, missing tests, security), most severe first, each with file and line. Say plainly if it looks correct.',
				request.prompt ? `Requirements and test results from the user:\n${request.prompt}` : '',
				refs,
				`git status:\n${st || '(clean)'}`,
				`Diff (${diff.length > 120_000 ? 'cut to the first 120K characters' : 'complete'}):\n\`\`\`diff\n${diff.slice(0, 120_000) || '(no changes)'}\n\`\`\``,
			].filter(Boolean).join('\n\n');
		}

		const requested = (() => {
			const p = providerOfVendor(request.model.vendor);
			return p ? catalog.find(p, request.model.id) : undefined;
		})();
		// One model picked by hand, or a strategy. `auto` is what Balanced was called before.
		const strategy = requested ? 'one' : request.model.vendor !== ROUTER_VENDOR ? DEFAULT_STRATEGY : request.model.id === 'auto' ? 'balanced' : request.model.id;
		const task = classifyTask(request.prompt, request.command);
		// What the user said about how to work. A model that takes over never saw those messages.
		const before = ctx.history.flatMap(t => t instanceof vscode.ChatRequestTurn ? [t.prompt] : []);
		const earlierRules = rulesText(collectRules(before));
		const allRules = rulesText(collectRules([...before, request.prompt]));
		const withRules = (text: string) => [earlierRules, text].filter(Boolean).join('\n\n');
		let base = strategy;
		const canSwitch = !requested || c.switchExplicit;
		let current = prev.state;
		let moved = false;
		/** Every model that did part of this message, in order; shown under the answer. */
		const used: string[] = [];
		// A stage belongs to the strategy that set it.
		if (current && current.strategy !== strategy) { current = { ...current, stage: undefined }; }
		if (current && current.strategy && current.strategy !== strategy && current.strategy !== 'one' && strategy !== 'one') {
			stream.progress(`Routing is now ${strategyName(strategy)}.`);
		}

		const pickInput = (promptTokens: number, access: Access, exclude: readonly string[]): PickInput => ({
			models: catalog.models(), budgets: ledger.budgets(catalog.available),
			neededTokens: (current?.contextTokens || 0) + promptTokens,
			current: current ? { provider: current.provider, model: current.model } : undefined,
			compactAt: c.compactAt, warnAt: c.warnAt, now: Date.now(), exclude, prices: prices(),
			// These two cannot ask for permission, so unless allowed they can only read.
			readOnlyProviders: access === 'write' && !unattended ? ['agy', 'grok'] : [],
		});

		interface Job {
			readonly prompt: string;
			readonly access: Access;
			readonly choose: (tokens: number, tried: readonly string[]) => RouteDecision;
			/** Said once the model is known. */
			readonly announce?: (m: ModelInfo) => string;
			/** A step with its own instructions: no session and no summary from before. */
			readonly alone?: boolean;
			/** The answer is for the router, not for the user. */
			readonly quiet?: boolean;
			/** This model may send out helpers of this strength. */
			readonly helper?: Ref;
			/** This step writes code. */
			readonly code?: boolean;
			/** The work so far failed; the next model gets the facts, not the reasoning. */
			readonly afterFailure?: boolean;
		}
		interface Outcome { ok: boolean; answer: string; model?: ModelInfo; cancelled?: boolean; error?: string }

		/** One piece of work on one model, moving on when that model is limited, too small, or fails. */
		const runJob = async (job: Job): Promise<Outcome> => {
			const tried: string[] = [];
			let next: ModelInfo | undefined;
			let failures = 0;
			let forceHandoff = request.command === 'handoff' && !job.alone && !moved;
			let retriedTooLong = false;
			let announced = false;
			let afterFailure = !!job.afterFailure;

			for (let attempt = 0; attempt < 8 && !token.isCancellationRequested; attempt++) {
				const promptTokens = estimateTokens(job.prompt);
				const d: RouteDecision = next ? { kind: 'use', model: next, notes: [] } : job.choose(promptTokens, tried);
				next = undefined;
				if (d.kind === 'stop') { return { ok: false, answer: '', error: d.reason }; }
				const m = d.model;
				for (const n of d.notes) { stream.progress(n); }
				if (!announced && job.announce) { stream.progress(job.announce(m)); announced = true; }

				// Same model, room left: the CLI's own session carries the history.
				// Different model, or the window is filling up: start fresh from a handoff.
				const state = nextState(current, m, request.prompt);
				state.strategy = strategy;
				state.steps = [];
				const helper = job.helper ? helperFor(job.helper, m, pickInput(promptTokens, job.access, [])) : undefined;
				if (job.helper && !helper && attempt === 0) { stream.progress(`${m.name} works alone: its tool has no cheaper helpers.`); }
				const guide = [helper && LEAD_PROMPT, job.code && job.access === 'write' && wantsMinimalChange(m.provider) && MINIMAL_CHANGE].filter(Boolean).join('\n\n');
				const own = [guide, job.prompt].filter(Boolean).join('\n\n');
				const taken = [guide, job.prompt.includes(earlierRules) ? '' : earlierRules, job.prompt].filter(Boolean).join('\n\n');
				let send = own;
				const switched = !!current && (current.provider !== m.provider || current.model !== m.id);
				const full = !!current && !switched && needsHandoff(current, promptTokens, m.contextWindow, c.compactAt);
				if (job.alone) {
					state.sessionId = undefined;
					state.contextTokens = 0;
				} else if (current && (switched || full || forceHandoff)) {
					send = buildHandoff(current, afterFailure) + '\n\n' + taken;
					state.sessionId = undefined;
					state.contextTokens = 0;
					state.handoffs++;
					if (full) { stream.progress(`Context is ${Math.round(100 * current.contextTokens / m.contextWindow)}% full: continuing in a fresh ${m.name} session from a summary.`); }
					else if (!switched) { stream.progress('Starting a fresh session from a summary.'); }
				} else if (!current && prev.fromHistory) {
					send = prev.fromHistory + '\n\n' + taken;
				}

				// Once per session, and again when the file has changed.
				const notes = await projectNotes(cwd, hasFolder);
				const version = createHash('sha256').update(notes).digest('hex').slice(0, 12);
				if (job.alone || !state.sessionId || state.notes !== version) {
					const block = notesText(NOTES_FILE, notes, job.access === 'write');
					if (block) { send = block + '\n\n' + send; }
				}
				state.notes = version;

				let answer = '';
				let tokens = 0, cost = 0;
				let helped = false;
				const errors: string[] = [];
				const res = await runAgent({
					command: commandFor(m.provider), provider: m.provider, model: m.id, prompt: send, cwd,
					sessionId: state.sessionId, access: job.access, unattended, timeoutMs: c.timeoutMs,
					helper: helper && { model: helper.id, rules: allRules },
					onCancel: l => token.onCancellationRequested(l),
					onEvent: e => {
						switch (e.kind) {
							case 'session': state.sessionId ||= e.id; break;
							case 'text': answer += e.text; if (!job.quiet) { stream.markdown(e.text); } break;
							case 'tool':
								if (e.state === 'start') {
									const line = `${e.name}${e.detail ? ': ' + e.detail.slice(0, 120) : ''}`;
									stream.progress(e.helper ? `Helper: ${line}` : line);
									if (e.helper) { break; }
									if (helper && /^(Agent|Task)$/.test(e.name)) { helped = true; }
									state.steps!.push(line);
									if (state.steps!.length > 40) { state.steps!.shift(); }
								} else if (e.state === 'error' && !e.helper) { state.openIssues.push(`${e.name} failed${e.detail ? ': ' + e.detail : ''}`); }
								break;
							case 'file': {
								const rel = path.isAbsolute(e.path) ? path.relative(cwd, e.path) : e.path;
								if (!state.files.includes(rel)) { state.files.push(rel); }
								break;
							}
							case 'usage': {
								const ctxTokens = e.contextTokens ?? e.input;
								state.contextTokens = ctxTokens;
								if (e.contextWindow) { state.contextWindow = e.contextWindow; }
								stream.usage({ promptTokens: ctxTokens, completionTokens: e.output });
								tokens += e.input + e.output;
								cost += e.costUsd || 0;
								if (helper && e.others) {
									const o = e.others;
									void ledger.add(m, { ...e, input: e.input - o.input, cached: e.cached - o.cached, output: e.output - o.output }, 1);
									// The cost the tool reports is for both; it is counted once, above.
									void ledger.add(helper, { kind: 'usage', ...o, exact: e.exact }, 0);
								} else { void ledger.add(m, e, 1); }
								break;
							}
							case 'error': errors.push(e.message); break;
						}
					},
				});
				tried.push(key(m));
				const worked = helped && helper ? `${m.name} with ${helper.name} helpers` : m.name;
				if (used.at(-1) !== worked) { used.push(worked); }

				// No usage line from the CLI: count it ourselves so budgets still move.
				if (!state.contextTokens && !res.cancelled) {
					const est = { kind: 'usage' as const, input: estimateTokens(send), cached: 0, output: estimateTokens(answer), exact: false };
					state.contextTokens = (current && !switched && !job.alone ? current.contextTokens : 0) + est.input + est.output;
					tokens = est.input + est.output;
					void ledger.add(m, est, 1);
				}
				await ledger.note(strategy, { tokens, costUsd: cost });
				state.lastAnswer = answer.slice(-6000);

				const failed = res.code !== 0 || errors.length > 0 || res.timedOut;
				if (res.cancelled || (!failed && answer.trim())) {
					// A quiet planning call is not part of the conversation.
					if (!job.quiet) { current = state; moved = true; }
					return { ok: !res.cancelled, cancelled: res.cancelled, answer, model: m };
				}

				const msg = res.timedOut ? `Stopped after ${c.timeoutMs / 60000} minutes.` : (errors.join('\n') || res.stderr.split('\n').slice(-3).join('\n') || (answer.trim() ? `Exited with code ${res.code}.` : 'No answer.'));
				const cls = res.timedOut ? 'other' : classifyError(msg);
				state.openIssues.push(msg.slice(0, 300));
				// A model that never got going leaves the conversation where it was.
				const didWork = !job.quiet && (!!answer.trim() || state.steps.length > 0 || state.files.length > (current?.files.length || 0));
				if (didWork) { current = state; moved = true; }

				if (cls === 'quota' || cls === 'auth') {
					const reason = cls === 'auth' ? `not signed in (run \`${commandFor(m.provider)} login\`)` : 'rate-limited or out of credits';
					await ledger.cool(m.provider, Date.now() + (cls === 'auth' ? 10 * 60_000 : retryAfterMs(msg)), reason);
					updateStatus(current);
					if (!canSwitch) { return { ok: false, answer, model: m, error: `${reason}. ${msg}` }; }
					stream.progress(`${m.name} is ${reason}; trying another model.`);
					announced = false;
					continue;
				}
				if (cls === 'tooLong') {
					// The request itself is too big for this window, not a budget problem.
					if (!retriedTooLong && current && !job.alone) {
						retriedTooLong = true;
						forceHandoff = true;
						next = m;
						stream.progress('The request was too long for this model; retrying from a summary.');
						continue;
					}
					if (!canSwitch) { return { ok: false, answer, model: m, error: `The request is too long for this model. ${msg}` }; }
					stream.progress('The request is too long for this model; trying another.');
					announced = false;
					if (++failures >= 3) { return { ok: false, answer, model: m, error: msg }; }
					continue;
				}
				// A failed or empty answer: move up instead of retrying the same cheap model.
				next = canSwitch && ++failures < 3 ? escalate(m, catalog.models(), ledger.budgets(catalog.available), Date.now(), tried) : undefined;
				if (!next) { return { ok: false, answer, model: m, error: msg }; }
				afterFailure = didWork;
				if (current && didWork && base === 'cascade') { current.stage = 'escalated'; }
				await ledger.note(strategy, { escalated: 1 });
				stream.progress(`${m.name} failed (${msg.split('\n')[0].slice(0, 120)}); moving up to ${next.name}.`);
			}
			return { ok: false, answer: '', cancelled: token.isCancellationRequested, error: 'No model could take this request.' };
		};

		const finish = async (o: Outcome, stage?: ChatState['stage']): Promise<vscode.ChatResult> => {
			if (current && o.ok) { current.stage = current.stage === 'escalated' ? 'escalated' : stage; }
			if (current) { current.strategy = strategy; }
			updateStatus(current);
			const details = [strategy === 'one' ? '' : strategyName(strategy), used.join(' → ')].filter(Boolean).join(' · ');
			if (o.ok || o.cancelled) { return { details, metadata: { agentRouter: current } }; }
			await ledger.note(strategy, { failed: 1 });
			const message = o.error || 'The request failed.';
			stream.markdown(o.model ? `\n\n**${o.model.name} failed:** ${message}` : `\n\n${message}`);
			return { details, errorDetails: { message }, metadata: { agentRouter: current } };
		};

		await ledger.note(strategy, { requests: 1 });

		if (requested && request.command !== 'strong') {
			return finish(await runJob({
				prompt: userPrompt, access,
				choose: (tokens, tried) => route({
					requested: tried.length && canSwitch ? 'auto' : requested, task,
					...pickInput(tokens, access, tried), switchExplicit: canSwitch,
				}),
			}));
		}

		const settings = strategySettings();
		const fromPhase = (p: Phase, prompt: string, afterFailure = false): Job => ({
			prompt, access: p.access, afterFailure, helper: p.helper, code: task !== 'routine' && task !== 'review',
			choose: (tokens, tried) => resolvePhase(p, pickInput(tokens, p.access, tried)),
			announce: m => `${m.name}: ${p.why}.`,
		});
		const heading = (text: string) => stream.markdown(`\n\n---\n\n**${text}**\n\n`);

		const plan = planTurn(strategy, { prompt: request.prompt, task, access, state: current, strong: request.command === 'strong', settings });
		const first = plan.phases[0];
		base = plan.base;
		let out: Outcome;

		if (first.role === 'orchestrate') {
			let file: FileRouterEntry | undefined;
			if (strategy.startsWith('file:')) {
				const p = c.routerFiles.find(x => `file:${fileRouterId(x)}` === strategy);
				file = p ? await loadFileRouter(p) : undefined;
				if (!file?.router) {
					return finish({ ok: false, answer: '', error: `${file?.error ?? 'This router was removed from your settings.'} Pick another router for this chat, or run "Agent Router: Open Routing".` });
				}
			}
			const summary = current ? buildHandoff(current) + '\n\n' : prev.fromHistory ? prev.fromHistory + '\n\n' : '';
			const f = file?.router;
			const ref = f?.orchestrator || first.ref;
			const planned = await runJob({
				prompt: orchestratorPrompt(summary + withRules(userPrompt), catalog.models(), access, f), access: 'read', alone: true, quiet: true,
				choose: (tokens, tried) => resolveRef(ref, pickInput(tokens, 'read', tried)),
				announce: m => `${m.name}: ${first.why}.`,
			});
			if (!planned.ok) { return finish(planned); }
			const team = parseTeamPlan(planned.answer, access, f);
			if ('error' in team) {
				// Never lose the request over a bad plan: one strong model does it, with the user's instructions.
				stream.progress(`Could not split the work (${team.error}); one strong model does it.`);
				const prompt = f?.instructions ? `Instructions from the user:\n${f.instructions}\n\n${withRules(userPrompt)}` : userPrompt;
				out = await runJob(fromPhase({ role: 'solo', ref: settings.strong, access, stay: false, why: 'does the whole request' }, prompt));
			} else {
				const many = team.steps.length > 1;
				if (many) { stream.markdown(`**Plan:** ${team.steps.map((s, i) => `${i + 1}. ${s.title}`).join(' · ')}\n\n`); }
				const results: { title: string; answer: string }[] = [];
				out = { ok: false, answer: '' };
				for (const [i, step] of team.steps.entries()) {
					const last = i === team.steps.length - 1;
					out = await runJob({
						prompt: stepPrompt(summary + userPrompt, step, results, last, allRules), access: step.write ? 'write' : 'read', alone: true, code: true,
						choose: (tokens, tried) => resolveRef(step.ref, pickInput(tokens, step.write ? 'write' : 'read', tried)),
						announce: m => { if (many) { heading(`Step ${i + 1} of ${team.steps.length} · ${step.title} · ${m.name}`); } return `${m.name} is working.`; },
					});
					if (!out.ok) { break; }
					results.push({ title: step.title, answer: out.answer });
				}
			}
		} else if (plan.phases.length === 2) {
			const second = plan.phases[1];
			const planned = first.role === 'plan';
			const lead = await runJob(fromPhase(first, planned ? planPrompt(withRules(userPrompt)) : buildPrompt(withRules(userPrompt))));
			if (!lead.ok || endsWithoutHandoff(lead.answer)) { return finish(lead); }
			const brief = lead.answer.slice(-24_000);
			const sameModel = () => current && lead.model && current.provider === lead.model.provider && current.model === lead.model.id;
			out = await runJob({
				...fromPhase(second, finishPrompt(withRules(userPrompt), brief, planned)),
				// The plan is already in the prompt in full; it is not repeated in a summary.
				alone: true,
				announce: m => {
					heading(sameModel() && lead.model && key(m) === key(lead.model) ? `${m.name} continues` : `Handed off to ${m.name}`);
					return `${m.name}: ${second.why}.`;
				},
			});
		} else {
			out = await runJob(fromPhase(first, userPrompt));
		}

		// The user's own check decides whether the work is done, not the model that did it.
		if (out.ok && c.checkCommand && access === 'write' && task !== 'routine' && task !== 'review') {
			const check = async () => {
				stream.progress(`Checking: ${c.checkCommand}`);
				return runCheck(c.checkCommand, cwd, Math.min(c.timeoutMs, 10 * 60_000), l => token.onCancellationRequested(l));
			};
			let r = await check();
			if (!r.ok && !r.cancelled) {
				const up = escalate(out.model!, catalog.models(), ledger.budgets(catalog.available), Date.now(), []) ?? out.model!;
				await ledger.note(strategy, { escalated: 1 });
				if (current) { current.openIssues.push(`Check failed: ${c.checkCommand}`); }
				const fix = await runJob({
					prompt: repairPrompt(withRules(userPrompt), c.checkCommand, r.output), access: 'write', code: true, afterFailure: up !== out.model,
					choose: (tokens, tried) => resolveRef(key(up), pickInput(tokens, 'write', tried)),
					announce: m => { heading(`The check failed · ${m.name} is fixing it`); return `${m.name} is working.`; },
				});
				if (!fix.ok) { return finish(fix); }
				if (current && base === 'cascade') { current.stage = 'escalated'; }
				r = await check();
			}
			if (!r.cancelled) {
				stream.markdown(r.ok ? `\n\nCheck passed: \`${c.checkCommand}\`` : `\n\n**The check still fails:** \`${c.checkCommand}\`\n\n\`\`\`\n${r.output.slice(-1500)}\n\`\`\``);
				if (!r.ok) { await ledger.note(strategy, { failed: 1 }); }
			}
		}
		return finish(out, plan.stage);
	};

	const participant = vscode.chat.createChatParticipant('agentRouter.chat', handler);
	participant.iconPath = new vscode.ThemeIcon('sparkle');
	context.subscriptions.push(participant);

	const panel = new RoutingPanel(context.extensionUri, {
		strategies: () => BUILT_IN,
		settings: strategySettings,
		models: () => catalog.models().map(m => ({ key: key(m), name: m.name, provider: PROVIDER_LABEL[m.provider], tier: m.tier })),
		files: () => fileRouters,
		checkCommand: () => cfg().checkCommand,
		stats: () => ledger.get().strategies || {},
		/** Which models a message would go to, without calling any. */
		preview: (id, prompt) => {
			const c = cfg();
			const task = classifyTask(prompt);
			const file = fileRouters.find(f => `file:${f.id}` === id)?.router;
			const plan = planTurn(id, { prompt, task, access: 'write', settings: strategySettings() });
			return {
				task,
				stops: plan.phases.flatMap(p => {
					const input: PickInput = {
						models: catalog.models(), budgets: ledger.budgets(catalog.available), neededTokens: estimateTokens(prompt), compactAt: c.compactAt,
						warnAt: c.warnAt, now: Date.now(), prices: prices(), readOnlyProviders: p.access === 'write' && !c.unattended ? ['agy', 'grok'] : [],
					};
					const d = p.role === 'orchestrate' && file?.orchestrator ? resolveRef(file.orchestrator, input) : resolvePhase(p, input);
					const helper = p.helper && d.kind === 'use' ? helperFor(p.helper, d.model, input) : undefined;
					return [
						{ model: d.kind === 'use' ? d.model.name : 'No model available', why: p.why },
						...helper ? [{ model: helper.name, why: 'helps: searches and tests' }] : [],
					];
				}),
				more: plan.phases[0].role === 'orchestrate',
			};
		},
		use: async id => {
			await vscode.commands.executeCommand('workbench.action.chat.open');
			await vscode.commands.executeCommand('workbench.action.chat.changeModel', { vendor: ROUTER_VENDOR, id, family: 'router' });
		},
		useModel: async k => {
			const m = findModel(k, catalog.models());
			if (!m) { return; }
			await vscode.commands.executeCommand('workbench.action.chat.open');
			await vscode.commands.executeCommand('workbench.action.chat.changeModel', { vendor: vendorOf(m.provider), id: m.id, family: `${m.provider}-${m.id}` });
		},
	});
	context.subscriptions.push(panel);
	const activity = new ActivityPanel(context.extensionUri, () => { const w = workspaceCwd(); return w.hasFolder ? w.cwd : undefined; }, () => cfg().checkCommand);
	context.subscriptions.push(activity);

	context.subscriptions.push(
		vscode.commands.registerCommand('agentRouter.openRouting', () => panel.show()),
		vscode.commands.registerCommand('agentRouter.openActivity', () => activity.show()),
		vscode.commands.registerCommand('agentRouter.showUsage', async () => {
			const doc = await vscode.workspace.openTextDocument({ language: 'markdown', content: usageMarkdown(ledger, catalog) });
			await vscode.window.showTextDocument(doc, { preview: true });
		}),
		vscode.commands.registerCommand('agentRouter.refreshModels', async () => {
			await catalog.refresh();
			updateStatus();
			vscode.window.showInformationMessage(`Agent Router: ${catalog.models().length} models from ${catalog.available.size} tools.`);
		}),
		vscode.commands.registerCommand('agentRouter.resetUsage', async () => { await ledger.reset(); updateStatus(); }),
		vscode.workspace.onDidChangeConfiguration(async e => {
			if (!e.affectsConfiguration('agentRouter')) { return; }
			if (e.affectsConfiguration('agentRouter.routerFiles')) { await loadFiles(); }
			// Only a provider change can change which models exist; asking every tool again is slow.
			if (e.affectsConfiguration('agentRouter.providers')) { await catalog.refresh(); } else { catalog.changed(); }
			updateStatus();
			panel.update();
		}),
		// A router file saved in this window: its name and problems may have changed.
		vscode.workspace.onDidSaveTextDocument(async d => {
			if (d.uri.scheme === 'file' && fileRouters.some(f => d.uri.fsPath === f.path || d.uri.fsPath.startsWith(f.path + path.sep))) {
				await loadFiles();
				catalog.changed();
				panel.update();
			}
		}),
	);

	updateStatus();
	void loadFiles().then(() => catalog.changed());
	void firstLook.then(() => { updateStatus(); panel.update(); });
}

function usageMarkdown(ledger: UsageLedger, catalog: Catalog): string {
	const l = ledger.get();
	const b = ledger.budgets(catalog.available);
	const s = cfg().providers;
	const rows = PROVIDERS.map(p => {
		const d = l.providers[p] || emptyDay();
		const budget = [s[p]?.dailyTokenBudget ? `${fmt(s[p]!.dailyTokenBudget!)} tokens` : '', s[p]?.dailyCostBudgetUsd ? `$${s[p]!.dailyCostBudgetUsd}` : ''].filter(Boolean).join(' / ') || 'none';
		const state = !b[p].enabled ? 'off' : !b[p].available ? 'not installed' : b[p].coolingUntil && b[p].coolingUntil! > Date.now() ? b[p].coolingReason! : b[p].used >= 1 ? 'over budget' : 'ready';
		return `| ${PROVIDER_LABEL[p]} | ${state} | ${d.requests} | ${fmt(d.input)}${d.estimated ? '*' : ''} | ${fmt(d.cached)} | ${fmt(d.output)} | ${d.costUsd ? '$' + d.costUsd.toFixed(2) : '-'} | ${budget} | ${b[p].used ? Math.round(b[p].used * 100) + '%' : '-'} |`;
	});
	const models = catalog.models().sort((a, z) => a.provider.localeCompare(z.provider) || a.tier - z.tier)
		.map(m => `| ${PROVIDER_LABEL[m.provider]} | ${m.id} | ${m.tier} | ${fmt(m.contextWindow)} | ${fmt((l.models[key(m)]?.input || 0) + (l.models[key(m)]?.output || 0))} |`);
	return [
		`## Usage today (${l.day})`,
		'',
		'| Tool | State | Requests | Input | Cached | Output | Cost | Daily budget | Used |',
		'|---|---|--:|--:|--:|--:|--:|---|--:|',
		...rows,
		'',
		'\\* includes estimates: the tool did not report exact numbers for some calls.',
		'',
		'## Models',
		'',
		'| Tool | Model | Tier | Context | Tokens today |',
		'|---|---|--:|--:|--:|',
		...models,
		'',
		'Tiers: 1 cheap, 2 standard, 3 strong. Change them, a context size, or hide a model with `agentRouter.models`. Set budgets with `agentRouter.providers`.',
	].join('\n');
}

export function deactivate(): void { }

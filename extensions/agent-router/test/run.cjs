// Runs the compiled extension against fake command-line tools. No model is called.
// node test/run.cjs   (after `gulp compile-extension:agent-router`)
const assert = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os'), path = require('node:path'), Module = require('node:module');
const out = path.join(__dirname, '../out');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-router-test-'));
const ws = path.join(tmp, 'ws'), log = path.join(tmp, 'log.jsonl'), script = path.join(tmp, 'script.json');
fs.mkdirSync(ws);

// One fake for both tools: it logs what it was asked and answers from script.json.
const fake = path.join(tmp, 'fake.js');
fs.writeFileSync(fake, `#!${process.execPath}
const fs=require('fs');const a=process.argv.slice(2);const tool=require('path').basename(process.argv[1]);
if(tool==='codex'&&a[0]==='debug'){console.log(JSON.stringify([{slug:'gpt-luna'},{slug:'gpt-sol-max'}]));process.exit(0)}
let p='';process.stdin.on('data',d=>p+=d).on('end',()=>{
const model=a[a.indexOf(tool==='codex'?'-m':'--model')+1];
const resume=tool==='claude'?(a.includes('--resume')?a[a.indexOf('--resume')+1]:''):(a.includes('resume')?a[a.length-2]:'');
const access=tool==='claude'?a[a.indexOf('--permission-mode')+1]:(a.join(' ').includes('workspace-write')?'acceptEdits':'plan');
fs.appendFileSync(${JSON.stringify(log)},JSON.stringify({tool,model,resume,access,prompt:p,helper:process.env.CLAUDE_CODE_SUBAGENT_MODEL,agents:a.includes('--agents')?fs.readFileSync(a[a.indexOf('--agents')+1],'utf8'):''})+'\\n');
const s=JSON.parse(fs.readFileSync(${JSON.stringify(script)}));const q=s[model]||s['*']||['done'];const r=q.length>1?q.shift():q[0];
fs.writeFileSync(${JSON.stringify(script)},JSON.stringify(s));
const fail=r.startsWith('FAIL:');const text=fail?r.slice(5):r;const o=x=>console.log(JSON.stringify(x));
if(tool==='claude'){o({type:'system',session_id:'s-'+model});if(!fail)o({type:'assistant',message:{usage:{input_tokens:1000},content:[{type:'text',text},{type:'tool_use',id:'1',name:'Edit',input:{file_path:'a.ts'}}]}});
o({type:'result',session_id:'s-'+model,is_error:fail,subtype:fail?'error':'success',result:text,usage:{input_tokens:1000,output_tokens:10},total_cost_usd:0.01})}
else{o({type:'thread.started',thread_id:'t-'+model});if(fail)o({type:'turn.failed',error:{message:text}});else o({type:'item.completed',item:{type:'agent_message',text}});o({type:'turn.completed',usage:{input_tokens:1000,output_tokens:10}})}
});`, { mode: 0o755 });
const bin = path.join(tmp, 'bin'); fs.mkdirSync(bin);
for (const t of ['claude', 'codex']) { fs.copyFileSync(fake, path.join(bin, t)); fs.chmodSync(path.join(bin, t), 0o755); }
process.env.PATH = bin;

const conf = {}; const lm = {}; let handler; const commands = {}; let onConfig;
class Emitter { constructor() { this.l = []; this.event = f => { this.l.push(f); return { dispose() { } }; }; } fire(x) { this.l.forEach(f => f(x)); } }
class ChatResponseTurn { constructor(r) { this.result = r; this.response = []; } } class ChatRequestTurn { constructor(p) { this.prompt = p; this.response = []; } }
const vscode = {
	EventEmitter: Emitter, ChatResponseTurn, ChatRequestTurn, ChatResponseMarkdownPart: class { }, Location: class { }, Uri: { joinPath() { }, file: p => ({ fsPath: p }) }, ThemeIcon: class { },
	LanguageModelTextPart: class { constructor(v) { this.value = v; } }, LanguageModelChatMessageRole: { User: 1 }, ConfigurationTarget: { Global: 1, Workspace: 2 }, ViewColumn: {},
	workspace: { isTrusted: true, workspaceFolders: [{ uri: { scheme: 'file', fsPath: ws } }], asRelativePath: p => path.relative(ws, p), getConfiguration: () => ({ get: (k, d) => conf[k] ?? d, inspect: () => ({}), update: async () => { } }), onDidChangeConfiguration: f => { onConfig = f; return { dispose() { } }; }, onDidSaveTextDocument: () => ({ dispose() { } }) },
	window: { createChatStatusItem: () => ({ show() { }, dispose() { } }) }, commands: { registerCommand: (n, f) => { commands[n] = f; return { dispose() { } }; }, executeCommand: async () => { } },
	lm: { registerLanguageModelChatProvider: (v, p) => { lm[v] = p; return { dispose() { } }; } }, chat: { createChatParticipant: (_, h) => { handler = h; return { dispose() { } }; } },
};
const load = Module._load; Module._load = function (r, ...a) { return r === 'vscode' ? vscode : load.call(this, r, ...a); };
const mem = {}; const ctx = { subscriptions: [], extensionUri: {}, globalState: { get: (k, d) => mem[k] ?? d, update: async (k, v) => { mem[k] = v; } } };
const S = require(path.join(out, 'strategies.js')), R = require(path.join(out, 'router.js'));

let history = [];
async function ask(prompt, model, answers, o = {}) {
	fs.writeFileSync(log, ''); fs.writeFileSync(script, JSON.stringify(answers || {}));
	let md = ''; const prog = [];
	const m = /^(claude|codex)\/(.+)$/.exec(model);
	const res = await handler({ prompt, command: o.command, references: [], model: m ? { vendor: m[1] + '-cli', id: m[2] } : { vendor: 'router', id: model }, modeInstructions2: o.mode && { name: o.mode } }, { history },
		{ markdown: t => { md += t; }, progress: t => prog.push(t), usage() { } }, { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() { } }) });
	history.push(new ChatRequestTurn(prompt), new ChatResponseTurn(res));
	const calls = fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));
	return { res, md, prog, calls, used: calls.map(c => c.model + (c.access === 'plan' ? ':r' : ':w')).join(' ') };
}
const fresh = () => { history = []; delete mem['agentRouter.ledger']; };
let n = 0, bad = 0;
const only = process.argv[2];
async function test(name, f) { if (only && !name.includes(only)) { return; } fresh(); for (const k of Object.keys(conf)) { delete conf[k]; } try { await f(); n++; } catch (e) { bad++; console.log('FAIL', name, '\n ', String(e.stack).split('\n').slice(0, 14).join('\n  ')); } }

(async () => {
	require(path.join(out, 'extension.js')).activate(ctx);
	// Asked right after the start, before any model list has loaded.
	await test('a message sent before the models are known waits for them', async () => { assert.match((await ask('explain this file', 'strong')).used, /^(opus|gpt-sol-max):w$/); });
	for (let i = 0; i < 100 && !lm['codex-cli'].provideLanguageModelChatInformation().length; i++) { await new Promise(r => setTimeout(r, 50)); }
	const HARD = 'fix the crash in the parser';

	await test('picker lists every strategy', () => {
		const l = lm.router.provideLanguageModelChatInformation();
		assert.deepEqual(l.map(x => x.id), ['strong', 'lead', 'relay', 'baton', 'cascade', 'balanced', 'table', 'team']);
		assert.deepEqual(l.filter(x => x.isDefault).map(x => x.id), ['strong']);
	});
	await test('strong: one model for everything, in one session', async () => {
		conf.strongModel = 'claude/opus';
		assert.equal((await ask('explain this file', 'strong')).used, 'opus:w');
		const a = await ask(HARD, 'strong'); assert.equal(a.used, 'opus:w'); assert.equal(a.calls[0].resume, 's-opus'); assert.equal(a.calls[0].helper, undefined);
	});
	await test('lead: Claude leads with cheap helpers that get the rules; small things and other tools go without', async () => {
		await ask('Never touch the lockfile.', 'lead');
		const a = await ask(HARD, 'lead'); assert.equal(a.used, 'opus:w'); assert.equal(a.calls[0].helper, 'haiku');
		assert.match(a.calls[0].agents, /Never touch the lockfile\./); assert.match(a.calls[0].prompt, /cheap, fast helpers/);
		const b = await ask('explain that', 'lead'); assert.equal(b.used, 'opus:w'); assert.equal(b.calls[0].helper, undefined); assert.equal(b.calls[0].agents, '');
		fresh(); conf.strongModel = 'codex/gpt-sol-max'; const c = await ask(HARD, 'lead');
		assert.equal(c.used, 'gpt-sol-max:w'); assert.doesNotMatch(c.calls[0].prompt, /helpers/); assert.match(c.prog.join(), /works alone/);
	});
	await test('rules go word for word right before the task when another model takes over', async () => {
		conf.strongModel = 'claude/opus'; conf.cheapModel = 'claude/haiku'; const RULE = 'Do not change the public API, not even names.';
		await ask(`Look at the parser. ${RULE} I don't know why it never works.`, 'strong');
		for (const c of (await ask(HARD, 'relay', { opus: ['PLAN'] })).calls) {
			const at = c.prompt.lastIndexOf(RULE); assert.ok(at > 0); assert.match(c.prompt.slice(at + RULE.length), /^\s+(The request:\n)?fix the crash in the parser$/);
		}
		const sw = await ask('go on', 'codex/gpt-luna'); assert.match(sw.calls[0].prompt, /not even names\.\n\ngo on$/); assert.doesNotMatch(sw.calls[0].prompt, /- I don't know/);
		conf.orchestratorModel = 'claude/sonnet'; const t = await ask(HARD, 'team', { sonnet: ['{"steps":[{"model":"claude/opus","task":"STEP-TASK","write":true}]}'] });
		assert.match(t.calls[1].prompt, /not even names\.\n\nYour step:\nSTEP-TASK$/);
	});
	await test('minimal change: only when writing code, and not for Codex', async () => {
		conf.strongModel = 'claude/opus'; conf.cheapModel = 'codex/gpt-luna'; const has = c => /Change as little/.test(c.prompt);
		assert.deepEqual((await ask(HARD, 'baton')).calls.map(has), [true, false]);
		fresh(); assert.deepEqual((await ask(HARD, 'relay')).calls.map(has), [false, false]);
		fresh(); assert.deepEqual((await ask('explain this file', 'strong')).calls.map(has), [false]);
		fresh(); assert.deepEqual((await ask(HARD, 'claude/opus')).calls.map(c => c.prompt), [HARD], 'a model picked by hand gets the message as typed');
	});
	await test('which sentences count as rules', () => {
		const got = R.collectRules(["Fix it. Don't add tests!\n- only use tabs\nWhy must it fail?", "```\nnever do this\n```\nIt never works. I don't want new files.", 'You can now edit the lockfile. only use tabs']);
		assert.deepEqual(got, ["Don't add tests!", '- only use tabs', "I don't want new files.", 'You can now edit the lockfile.', 'only use tabs']);
	});
	await test('Claude: helper work and repeated totals are counted once', () => {
		const p = require(path.join(out, 'providers.js')).claudeParser(); const u = (n, cost, h) => ({ type: 'result', subtype: 'success', usage: { input_tokens: n, output_tokens: 1 }, total_cost_usd: cost, modelUsage: { 'claude-haiku': { inputTokens: h, contextWindow: 5 }, 'claude-opus': { inputTokens: 9, contextWindow: 7 } } });
		const ev = [{ type: 'system', model: 'claude-opus' }, { type: 'assistant', message: { usage: { input_tokens: 50 }, content: [] } }, { type: 'assistant', parent_tool_use_id: 'x', message: { usage: { input_tokens: 999 }, content: [{ type: 'text', text: 'HELPER' }] } }, u(100, 1, 30), u(10, 1.5, 30)].flatMap(e => p.line(JSON.stringify(e)));
		assert.deepEqual(ev.map(e => [e.kind, e.input, e.others?.input, e.costUsd, e.contextTokens, e.contextWindow]), [['usage', 130, 30, 1, 50, 7], ['usage', 10, undefined, .5, 50, 7]]);
	});
	await test('balanced: strength by task, then stays', async () => {
		assert.match((await ask(HARD, 'balanced')).used, /^(opus|gpt-sol-max):w$/);
		const a = await ask('explain that', 'balanced');
		assert.match(a.used, /^(opus|gpt-sol-max):w$/); assert.ok(a.calls[0].resume, 'keeps its session');
	});
	await test('a rule wins over staying on a stronger model; the answer names its models', async () => {
		conf.customRouters = [{ id: 'q', name: 'Q', rules: [{ tasks: ['routine'], use: 'cheap' }], otherwise: 'strong' }];
		assert.match((await ask(HARD, 'custom:q')).used, /^(opus|gpt-sol-max):w$/);
		assert.match((await ask('explain that', 'custom:q')).used, /^(haiku|gpt-luna):w$/);
		assert.match((await ask(HARD, 'relay')).res.details, /^Plan, then hand off · .+ → .+$/);
	});
	await test('balanced: moves up from a weak model', async () => {
		assert.match((await ask('explain this file', 'balanced')).used, /^(haiku|gpt-luna)/);
		const a = await ask(HARD, 'balanced'); assert.match(a.used, /^(opus|gpt-sol-max)/); assert.match(a.calls[0].prompt, /<handoff>/);
	});
	await test('old "auto" choice still works', async () => { assert.equal((await ask(HARD, 'auto')).res.metadata.agentRouter.strategy, 'balanced'); });
	await test('relay: plan read-only, build cheap, then stay', async () => {
		conf.strongModel = 'claude/opus'; conf.cheapModel = 'claude/haiku';
		const a = await ask(HARD, 'relay', { opus: ['PLAN-XYZ'], haiku: ['built'] });
		assert.equal(a.used, 'opus:r haiku:w'); assert.match(a.calls[1].prompt, /PLAN-XYZ/); assert.match(a.md, /Handed off to Claude Haiku/);
		assert.equal(a.res.metadata.agentRouter.stage, 'finishing');
		const b = await ask(HARD, 'relay'); assert.equal(b.used, 'haiku:w'); assert.equal(b.calls[0].resume, 's-haiku');
		const c = await ask(HARD, 'relay', {}, { command: 'strong' }); assert.equal(c.used, 'opus:w');
		assert.equal((await ask(HARD, 'relay')).used, 'opus:r haiku:w', '/strong starts the relay again');
	});
	await test('relay: no handoff when the lead says so, routine goes cheap, ask mode stays strong', async () => {
		conf.strongModel = 'claude/opus'; conf.cheapModel = 'claude/haiku';
		const a = await ask(HARD, 'relay', { opus: ['It is a question. No handoff needed.'] }); assert.equal(a.used, 'opus:r'); assert.equal(a.res.metadata.agentRouter.stage, undefined);
		fresh(); assert.equal((await ask('explain this', 'relay')).used, 'haiku:w');
		fresh(); assert.equal((await ask(HARD, 'relay', {}, { mode: 'Ask' })).used, 'opus:r');
	});
	await test('baton: strong writes, cheap finishes', async () => {
		conf.strongModel = 'claude/opus'; conf.cheapModel = 'codex/gpt-luna';
		const a = await ask(HARD, 'baton', { opus: ['DRAFT'] }); assert.equal(a.used, 'opus:w gpt-luna:w'); assert.match(a.calls[1].prompt, /DRAFT/);
	});
	await test('cascade: moves up on failure without the weak reasoning, then stays up', async () => {
		conf.cheapModel = 'claude/haiku';
		const a = await ask(HARD, 'cascade', { haiku: ['FAIL:boom'] }); assert.equal(a.used, 'haiku:w sonnet:w');
		const b = await ask(HARD, 'cascade', { haiku: ['x'] }); assert.equal(b.used, 'haiku:w', 'an error before any work does not count as an escalation of the chat');
	});
	await test('check fails, a stronger model repairs, check passes', async () => {
		conf.cheapModel = 'claude/haiku'; conf.checkCommand = 'if [ -f ok ]; then exit 0; else echo CHECK-OUT; : > ok; exit 1; fi';
		const a = await ask(HARD, 'cascade', { haiku: ['WEAK-REASONING'] }); assert.equal(a.used, 'haiku:w sonnet:w');
		assert.match(a.calls[1].prompt, /CHECK-OUT/); assert.doesNotMatch(a.calls[1].prompt, /WEAK-REASONING/); assert.match(a.calls[1].prompt, /a\.ts/);
		assert.match(a.md, /Check passed/); assert.equal(a.res.metadata.agentRouter.stage, 'escalated');
		assert.equal((await ask(HARD, 'cascade')).used, 'sonnet:w');
		conf.checkCommand = 'exit 1'; fresh(); const c = await ask(HARD, 'cascade'); assert.equal(c.calls.length, 2); assert.match(c.md, /still fails/);
	});
	await test('table: the model set for the type', async () => {
		conf.taskModels = { hard: 'codex/gpt-luna' }; assert.equal((await ask(HARD, 'table')).used, 'gpt-luna:w');
		assert.match((await ask('explain it', 'table')).used, /haiku|luna/);
	});
	await test('team: steps, visibility, write rights', async () => {
		conf.orchestratorModel = 'claude/sonnet';
		const plan = 'Sure:\n```json\n' + JSON.stringify({ steps: [{ title: 'Look', model: 'claude/haiku', task: 'look', write: false }, { title: 'Do', model: 'codex/gpt-sol-max', task: 'do', sees: [1], write: true }, { title: 'Review', model: 'claude/opus', task: 'review', sees: [2, 9], write: false }] }) + '\n```';
		const a = await ask(HARD, 'team', { sonnet: [plan], haiku: ['R-ONE'], 'gpt-sol-max': ['R-TWO'] });
		assert.equal(a.used, 'sonnet:r haiku:r gpt-sol-max:w opus:r'); assert.match(a.calls[2].prompt, /R-ONE/);
		assert.match(a.calls[3].prompt, /R-TWO/); assert.doesNotMatch(a.calls[3].prompt, /R-ONE/); assert.doesNotMatch(a.md, /"steps"/); assert.match(a.md, /Step 2 of 3/);
		assert.match((await ask(HARD, 'team', { sonnet: [plan] })).calls[0].prompt, /<handoff>/);
	});
	await test('team: a bad plan falls back to one strong model', async () => {
		conf.orchestratorModel = 'claude/sonnet'; conf.strongModel = 'claude/opus';
		assert.equal((await ask(HARD, 'team', { sonnet: ['no json here'] })).used, 'sonnet:r opus:w');
	});
	await test('ask mode: a team step cannot write', async () => {
		conf.orchestratorModel = 'claude/sonnet';
		const a = await ask(HARD, 'team', { sonnet: ['{"steps":[{"model":"claude/opus","task":"x","write":true}]}'] }, { mode: 'Ask' }); assert.equal(a.used, 'sonnet:r opus:r');
	});
	await test('custom rules', async () => {
		conf.customRouters = [{ name: 'Mine', id: 'm', otherwise: 'claude/sonnet', rules: [{ contains: 'css, C++', use: 'codex/gpt-luna' }, { tasks: ['hard'], use: 'strategy:relay' }] }];
		conf.strongModel = 'claude/opus'; conf.cheapModel = 'claude/haiku';
		assert.equal((await ask('fix the CSS', 'custom:m')).used, 'gpt-luna:w'); assert.equal((await ask('port to C++ now', 'custom:m')).used, 'gpt-luna:w');
		fresh(); assert.equal((await ask('make it nice', 'custom:m')).used, 'sonnet:w');
		assert.equal((await ask(HARD, 'custom:m')).used, 'opus:r haiku:w'); assert.equal((await ask(HARD, 'custom:m')).used, 'haiku:w');
	});
	await test('file and folder routers', async () => {
		const f = path.join(tmp, 'orch.md'); fs.writeFileSync(f, '---\nname: "Mine: x"\norchestrator: claude/sonnet\nsteps: 2\n---\nMY-RULES');
		const d = path.join(tmp, 'team'); fs.mkdirSync(path.join(d, 'agents'), { recursive: true });
		fs.writeFileSync(path.join(d, 'AGENTS.md'), 'FOLDER-RULES'); fs.writeFileSync(path.join(d, 'agents/critic.md'), '---\nname: critic\ndescription: finds bugs\nmodel: opus\n---\nBE-HARSH');
		conf.routerFiles = [f, d]; await onConfig({ affectsConfiguration: k => /^agentRouter(\.routerFiles)?$/.test(k) });
		const ids = lm.router.provideLanguageModelChatInformation().filter(x => x.id.startsWith('file:')); assert.deepEqual(ids.map(x => x.name), ['Mine: x', 'team']);
		const a = await ask(HARD, ids[0].id, { sonnet: ['{"steps":[{"model":"claude/haiku","task":"x","write":true}]}'] }); assert.equal(a.used, 'sonnet:r haiku:w'); assert.match(a.calls[0].prompt, /MY-RULES/);
		conf.orchestratorModel = 'claude/sonnet'; fresh();
		const b = await ask(HARD, ids[1].id, { sonnet: ['{"steps":[{"model":"claude/haiku","agent":"Critic","task":"x"}]}'] });
		assert.equal(b.used, 'sonnet:r opus:r', 'the model in the agent file wins'); assert.match(b.calls[0].prompt, /critic \(model opus\): finds bugs/); assert.match(b.calls[1].prompt, /BE-HARSH/);
		fs.rmSync(f); fresh(); const c = await ask(HARD, ids[0].id); assert.equal(c.calls.length, 0); assert.match(c.md, /no longer exists/);
	});
	await test('switching in the middle keeps the work', async () => {
		conf.strongModel = 'claude/opus'; conf.cheapModel = 'claude/haiku';
		await ask(HARD, 'relay', { haiku: ['HAIKU-SAID'] });
		const a = await ask('go on', 'codex/gpt-luna'); assert.equal(a.used, 'gpt-luna:w'); assert.match(a.calls[0].prompt, /HAIKU-SAID/);
		const b = await ask(HARD, 'relay'); assert.equal(b.used, 'opus:r haiku:w', 'the old stage does not leak');
	});
	await test('one model: limits stop it, not a silent switch', async () => {
		const a = await ask(HARD, 'claude/opus', { opus: ['FAIL:usage limit reached, try again in 20 minutes'] }); assert.equal(a.used, 'opus:w'); assert.match(a.md, /rate-limited/);
	});
	await test('strategy: a limited tool gives way to another', async () => {
		conf.strongModel = 'claude/opus'; conf.cheapModel = 'claude/haiku';
		const a = await ask(HARD, 'relay', { opus: ['FAIL:429 rate limit'] }); assert.equal(a.used, 'opus:r gpt-sol-max:r gpt-luna:w');
	});
	await test('stats per strategy', async () => { await ask(HARD, 'relay'); const s = mem['agentRouter.ledger'].strategies.relay; assert.equal(s.requests, 1); assert.ok(s.tokens >= 2000); });
	await test('ties go to the cheaper model; tools that cannot write are avoided', () => {
		const b = { used: 0, enabled: true, available: true }, budgets = { claude: b, codex: b, grok: b, agy: b, muse: b };
		const m = (provider, id) => ({ provider, id, name: id, contextWindow: 2e5, tier: 3 }); const models = [m('grok', 'g'), m('claude', 'a'), m('codex', 'b')];
		const i = { models, budgets, neededTokens: 0, compactAt: .7, warnAt: .8, now: 0, prices: { 'claude/a': 9, 'codex/b': 2 }, readOnlyProviders: ['grok'] };
		assert.equal(S.pickTier(3, i).id, 'b'); assert.equal(R.route({ ...i, requested: 'auto', task: 'hard', switchExplicit: true }).model.id, 'b');
	});
	await test('broken settings do not break anything', () => {
		assert.deepEqual(S.cleanRouters([null, 3, { name: '' }, { name: 'a', rules: 'x' }]).map(r => r.rules.length), [0]); assert.deepEqual(S.cleanRouters({}), []);
		assert.equal(S.cleanRouters([{ name: 'a' }, { name: 'a' }])[1].id, 'a-2');
		assert.ok('error' in S.parseTeamPlan('{"steps":[{"task":""}]}', 'write')); assert.ok('error' in S.parseTeamPlan(JSON.stringify({ steps: Array(6).fill({ task: 'x' }) }), 'write'));
	});
	console.log(`${n} passed, ${bad} failed`);
	fs.rmSync(tmp, { recursive: true, force: true });
	process.exit(bad ? 1 : 0);
})();

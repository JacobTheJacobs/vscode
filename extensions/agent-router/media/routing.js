/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
// @ts-check
(function () {
	// @ts-ignore
	const vscode = acquireVsCodeApi();
	const app = /** @type {HTMLElement} */ (document.getElementById('app'));
	const TASKS = [['routine', 'Routine', 'explain, rename, docs'], ['standard', 'Standard', 'everything else'], ['hard', 'Hard', 'bugs, features, refactors'], ['review', 'Review', 'code review']];
	const TASK_NAME = Object.fromEntries(TASKS.map(t => [t[0], t[1].toLowerCase()]));
	/** @type {any} */ let state;
	const saved = vscode.getState() || {};
	let selected = saved.selected || 'strong';
	let sample = saved.sample || 'Fix the crash when the config file is empty';
	let last = '';
	let seq = 0;
	/** Selected as soon as its file is loaded. */
	let waitingFor = '';

	const post = m => vscode.postMessage(m);
	const remember = () => vscode.setState({ selected, sample });

	/** Text only ever goes in as text, so nothing from a file or setting can become markup. */
	function el(tag, props, ...kids) {
		const e = document.createElement(tag);
		for (const [k, v] of Object.entries(props || {})) {
			if (v === undefined || v === false) { continue; }
			if (k.startsWith('on')) { e.addEventListener(k.slice(2), v); }
			else if (k === 'class') { e.className = v; }
			else if (k === 'value') { /** @type {any} */ (e).value = v; }
			else { e.setAttribute(k, v === true ? '' : String(v)); }
		}
		for (const k of kids.flat()) { if (k !== undefined && k !== null && k !== false) { e.append(k); } }
		return e;
	}
	const button = (label, onclick, main) => el('button', { class: main ? 'b main' : 'b', onclick }, label);

	function set(name, value) { post({ type: 'set', name, value }); }

	/** Strengths, then each tool's models; optionally the strategies, and whatever is set but gone. */
	function modelSelect(value, onchange, o) {
		const s = el('select', { 'aria-label': o.label, 'data-k': o.k });
		if (o.empty) { s.append(el('option', { value: '' }, o.empty)); }
		else { s.append(el('optgroup', { label: 'Best free model that is' }, el('option', { value: 'cheap' }, 'Cheap'), el('option', { value: 'standard' }, 'Standard'), el('option', { value: 'strong' }, 'Strong'))); }
		if (o.strategies) { s.append(el('optgroup', { label: 'A strategy' }, state.strategies.filter(x => x.id !== 'table').map(x => el('option', { value: 'strategy:' + x.id }, x.name)))); }
		const by = new Map();
		for (const m of state.models.filter(o.only || (() => true))) { by.set(m.provider, [...(by.get(m.provider) || []), m]); }
		for (const [p, ms] of by) { s.append(el('optgroup', { label: p }, ms.map(m => el('option', { value: m.key }, m.name)))); }
		if (value && ![.../** @type {any} */ (s).options].some(x => x.value === value)) { s.append(el('option', { value }, value + ' (not available)')); }
		/** @type {any} */ (s).value = value || '';
		s.addEventListener('change', () => onchange(/** @type {any} */ (s).value));
		return s;
	}
	const strengthOrEmpty = v => ['cheap', 'strong'].includes(v) ? '' : v;

	const routers = () => state.settings.routers;
	function saveRouters(list, render_) {
		state.settings.routers = list;
		set('customRouters', list);
		if (render_) { render(); }
	}

	function list() {
		const item = (id, name, sub, bad) => el('button', { class: 'item', 'aria-current': String(id === selected), 'data-k': 'item-' + id, onclick: () => { selected = id; remember(); render(); } },
			el('b', {}, name), el('span', { class: bad ? 'bad' : 'muted' }, sub));
		return el('nav', { 'aria-label': 'Routing strategies' },
			el('h3', {}, 'Strategies'),
			state.strategies.map(s => item(s.id, s.name, s.short)),
			item('one', 'One model', 'Always the model you pick'),
			el('h3', {}, 'Yours'),
			routers().map(r => item('custom:' + r.id, r.name, `${r.rules.length} rule${r.rules.length === 1 ? '' : 's'}`)),
			state.files.map(f => item('file:' + f.id, f.name || f.shown, f.error || f.shown, !!f.error)),
			!routers().length && !state.files.length && el('p', { class: 'muted' }, el('span', { class: 'adds' }, 'None yet. Make one from rules, or from your own .md files.')),
			el('div', { class: 'adds' },
				button('New rules', () => {
					const id = 'r' + Date.now().toString(36);
					selected = 'custom:' + id; remember();
					saveRouters([...routers(), { id, name: `My router${routers().length ? ' ' + (routers().length + 1) : ''}`, rules: [{ tasks: ['routine'], contains: '', use: 'cheap' }], otherwise: 'strong' }], true);
				}),
				button('From files', () => { selected = 'files'; remember(); render(); })),
		);
	}

	function flow(stops) {
		return el('div', { class: 'flow' }, stops.flatMap((s, i) => [i > 0 && el('span', { class: 'arrow', 'aria-hidden': 'true' }, '→'), el('span', { class: 'stop' }, ...[s].flat())]));
	}

	function stats(id) {
		const d = state.stats[id];
		if (!d || !d.requests) { return undefined; }
		const n = x => x >= 1e6 ? (x / 1e6).toFixed(1) + 'M' : x >= 1e3 ? Math.round(x / 1e3) + 'K' : String(Math.round(x));
		return el('section', {}, el('h3', {}, 'Today'), el('div', { class: 'nums' },
			el('span', {}, `${d.requests} request${d.requests === 1 ? '' : 's'}`), el('span', {}, `${n(d.tokens / d.requests)} tokens each`),
			d.costUsd > 0 && el('span', {}, `$${d.costUsd.toFixed(2)} reported`), el('span', {}, `${d.escalated} moved up`), el('span', {}, `${d.failed} failed`)));
	}

	function tryIt() {
		const out = el('div', { id: 'preview', 'aria-live': 'polite' });
		const input = el('input', { value: sample, 'data-k': 'sample', placeholder: 'Type a message', oninput: () => { sample = /** @type {any} */ (input).value; remember(); ask(); } });
		return el('section', { class: 'try' }, el('label', {}, el('h3', {}, 'Try a message'), el('span', { class: 'muted' }, 'Shows which models it would go to in a new chat. Nothing is sent.'), input), out);
	}
	let timer;
	function ask() { clearTimeout(timer); timer = setTimeout(() => { if (sample.trim()) { post({ type: 'preview', id: selected, prompt: sample, seq: ++seq }); } else { document.getElementById('preview')?.replaceChildren(); } }, 120); }

	const field = (label, control, hint) => [el('span', {}, label, hint && el('div', { class: 'muted' }, hint)), control];

	function modelsFor(id) {
		const s = state.settings;
		const f = [];
		const key = { strong: 'strongModel', cheap: 'cheapModel', orchestrator: 'orchestratorModel' };
		const one = (k, label, empty, only) => f.push(...field(label, modelSelect(only && !state.models.some(m => m.key === s[k] && only(m)) ? '' : strengthOrEmpty(s[k]), v => { s[k] = v; set(key[k], v); ask(); }, { empty, label, k, only })));
		if (id === 'team' || id.startsWith('file:')) { one('orchestrator', 'Orchestrator', 'Best strong model'); }
		if (['strong', 'lead', 'relay', 'baton', 'cascade'].includes(id)) { one('strong', 'Strong model', 'Best free strong model'); }
		if (['relay', 'baton', 'cascade'].includes(id)) { one('cheap', 'Cheap model', 'Best free cheap model'); }
		// Only Claude's tool can run helpers on another model, and a helper is weaker than its lead.
		if (id === 'lead') { one('cheap', 'Helper model', 'Cheapest Claude model', m => m.provider === 'Claude' && m.tier < 3); }
		if (id === 'table') {
			for (const [t, label, hint] of TASKS) {
				f.push(...field(label, modelSelect(s.table[t], v => { s.table = { ...s.table, [t]: v }; set('taskModels', s.table); ask(); }, { label, k: 'table-' + t }), hint));
			}
		}
		return f.length ? el('section', {}, el('h3', {}, 'Models'), el('div', { class: 'fields' }, f)) : undefined;
	}

	function check() {
		const input = el('input', { value: state.checkCommand, placeholder: 'npm test', 'aria-label': 'Check command', 'data-k': 'check', onchange: () => { state.checkCommand = /** @type {any} */ (input).value.trim(); set('checkCommand', state.checkCommand); } });
		return el('section', {}, el('h3', {}, 'Check the result'),
			el('p', { class: 'muted text' }, 'Optional. Runs in your project after a request that can change files. If it fails, a stronger model gets the output and fixes it once. Used by every strategy except One model.'),
			el('div', { class: 'fields' }, field('Command', input)));
	}

	const use = id => button('Use in chat', () => post({ type: 'use', id }), true);

	function builtIn(s) {
		return el('main', {},
			el('div', { class: 'head' }, el('div', {}, el('h2', {}, s.name), el('p', { class: 'muted' }, s.short)), use(s.id)),
			flow(s.flow),
			el('div', { class: 'text' }, el('p', {}, s.how), el('dl', {}, el('dt', {}, 'Good for'), el('dd', {}, s.goodFor), el('dt', {}, 'Watch out'), el('dd', {}, s.watchOut),
				s.source && el('dt', {}, 'Research'), s.source && el('dd', {}, el('a', { href: s.source.url, onclick: e => { e.preventDefault(); post({ type: 'link', url: s.source.url }); } }, s.source.label)))),
			modelsFor(s.id), tryIt(), check(), stats(s.id));
	}

	function one() {
		let k = state.models[0]?.key;
		return el('main', {},
			el('div', { class: 'head' }, el('div', {}, el('h2', {}, 'One model'), el('p', { class: 'muted' }, 'Always the model you pick'))),
			el('div', { class: 'text' }, el('p', {}, 'No routing. Every message goes to one model until you change it. You can also pick it in the chat\'s model picker, under its tool.')),
			state.models.length
				? el('div', { class: 'row' }, el('div', { class: 'fields' }, field('Model', (() => { const s = modelSelect(k, v => { k = v; }, { empty: 'Choose a model', label: 'Model', k: 'one' }); return s; })())), button('Use in chat', () => { if (k) { post({ type: 'useModel', key: k }); } }, true))
				: el('p', { class: 'error' }, 'No models found. Install and sign in to at least one tool, then run "Agent Router: Refresh Model Lists".'),
			stats('one'));
	}

	function custom(r) {
		const change = (patch, again) => { Object.assign(r, patch); saveRouters(routers().map(x => x.id === r.id ? r : x), again); ask(); };
		const rule = (x, i) => {
			const edit = (patch) => change({ rules: r.rules.map((y, j) => j === i ? Object.assign(x, patch) : y) });
			const move = d => { const a = [...r.rules];[a[i], a[i + d]] = [a[i + d], a[i]]; change({ rules: a }, true); };
			const task = el('select', { 'data-k': `t${i}`, onchange: () => edit({ tasks: /** @type {any} */ (task).value ? [/** @type {any} */ (task).value] : [] }) }, el('option', { value: '' }, 'Any'), TASKS.map(t => el('option', { value: t[0] }, t[1])));
			// Several types can be set by hand in settings; keep them until this is changed here.
			if (x.tasks?.length > 1) { task.append(el('option', { value: x.tasks.join() }, x.tasks.map(t => TASK_NAME[t]).join(' or '))); }
			/** @type {any} */ (task).value = (x.tasks || []).join();
			return el('li', { class: 'rule' }, el('span', { class: 'n' }, String(i + 1)),
				el('div', { class: 'parts' },
					el('label', {}, el('span', {}, 'Task type'), task),
					el('label', {}, el('span', {}, 'Message contains'), el('input', { value: x.contains || '', placeholder: 'any words, comma between', 'data-k': `c${i}`, onchange: e => edit({ contains: e.target.value }) })),
					el('label', {}, el('span', {}, 'Chat over (K tokens)'), el('input', { type: 'number', min: 0, value: x.overK || '', placeholder: 'any size', 'data-k': `o${i}`, onchange: e => edit({ overK: Number(e.target.value) || undefined }) })),
					el('label', {}, el('span', {}, 'Use'), modelSelect(x.use, v => edit({ use: v }), { strategies: true, label: `Rule ${i + 1} uses`, k: `u${i}` }))),
				el('div', { class: 'tools' },
					el('button', { class: 'i', title: 'Move up', 'aria-label': `Move rule ${i + 1} up`, disabled: i === 0, onclick: () => move(-1) }, '↑'),
					el('button', { class: 'i', title: 'Move down', 'aria-label': `Move rule ${i + 1} down`, disabled: i === r.rules.length - 1, onclick: () => move(1) }, '↓'),
					el('button', { class: 'i', title: 'Remove', 'aria-label': `Remove rule ${i + 1}`, onclick: () => change({ rules: r.rules.filter((_, j) => j !== i) }, true) }, '×')));
		};
		let sure = false;
		const del = button('Delete', () => {
			if (!sure) { sure = true; del.textContent = 'Delete this router?'; setTimeout(() => { sure = false; del.textContent = 'Delete'; }, 3000); return; }
			selected = 'strong'; remember(); saveRouters(routers().filter(x => x.id !== r.id), true);
		});
		return el('main', {},
			el('div', { class: 'head' }, el('div', {}, el('input', { value: r.name, 'aria-label': 'Router name', 'data-k': 'name', onchange: e => { if (e.target.value.trim()) { change({ name: e.target.value.trim() }, true); } else { e.target.value = r.name; } } })), el('div', { class: 'row' }, del, use('custom:' + r.id))),
			el('p', { class: 'muted text' }, 'Checked from the top. The first rule that matches decides. Changes are saved as you make them.'),
			el('ol', { class: 'rules' }, r.rules.map(rule)),
			el('div', {}, button('Add rule', () => change({ rules: [...r.rules, { tasks: [], contains: '', use: 'standard' }] }, true))),
			el('div', { class: 'fields' }, field('Otherwise use', modelSelect(r.otherwise, v => change({ otherwise: v }), { strategies: true, label: 'Otherwise use', k: 'otherwise' }))),
			tryIt(), check(), stats('custom:' + r.id));
	}

	function fileAdds() {
		return [
			el('div', { class: 'row' }, button('Choose file', () => post({ type: 'pick', kind: 'file' })), button('Choose folder', () => post({ type: 'pick', kind: 'folder' })), button('New file', () => post({ type: 'create' }))),
			state.found.length && el('section', {}, el('h3', {}, 'Found in this project'), el('p', { class: 'muted' }, 'These are not used until you add them.'),
				el('ul', { class: 'agents' }, state.found.map(f => el('li', { class: 'row' }, el('code', {}, f.shown), button('Add', () => post({ type: 'add', path: f.path })))))),
		];
	}

	function files() {
		return el('main', {},
			el('div', { class: 'head' }, el('div', {}, el('h2', {}, 'From your files'), el('p', { class: 'muted' }, 'Write in plain words who does what'))),
			el('div', { class: 'text' }, el('p', {}, 'An orchestrator model reads your instructions with every message and decides which model does each part.'),
				el('dl', {}, el('dt', {}, 'One .md file'), el('dd', {}, 'Your instructions, such as orchestrator.md or AGENTS.md.'),
					el('dt', {}, 'A folder'), el('dd', {}, 'orchestrator.md, router.md, AGENTS.md, CLAUDE.md or README.md holds the instructions. Every other .md file is one agent. An agent can name its model at the top of its file, so a .claude/agents folder works as it is.'))),
			fileAdds());
	}

	function file(f) {
		return el('main', {},
			el('div', { class: 'head' }, el('div', {}, el('h2', {}, f.name || f.shown), el('code', { class: 'muted' }, f.shown)),
				el('div', { class: 'row' }, button('Remove', () => { selected = 'files'; remember(); post({ type: 'forget', id: f.id }); }), !f.error && button('Edit', () => post({ type: 'open', id: f.id })), !f.error && use('file:' + f.id))),
			f.error ? el('p', { class: 'error' }, f.error) : [
				f.description && el('p', { class: 'text' }, f.description),
				el('p', { class: 'muted text' }, `At most ${f.steps} step${f.steps === 1 ? '' : 's'} per message. Your file is read again for every message, so edits count at once. Remove takes it off this list and keeps the file.`),
				f.agents.length > 0 && el('section', {}, el('h3', {}, 'Agents'), el('ul', { class: 'agents' }, f.agents.map(a => el('li', {}, el('b', {}, a.name), ' ', el('span', { class: 'muted' }, a.model || 'model chosen by the orchestrator'), el('div', {}, a.description))))),
				f.orchestrator ? el('section', {}, el('h3', {}, 'Models'), el('p', {}, 'Orchestrator: ', el('code', {}, f.orchestrator), ', set in your file.')) : modelsFor('file:' + f.id),
				tryIt(), check(), stats('file:' + f.id)]);
	}

	function detail() {
		const s = state.strategies.find(x => x.id === selected);
		if (s) { return builtIn(s); }
		if (selected === 'one') { return one(); }
		const r = routers().find(x => 'custom:' + x.id === selected);
		if (r) { return custom(r); }
		const f = state.files.find(x => 'file:' + x.id === selected);
		if (f) { return file(f); }
		return files();
	}

	function render() {
		// Rebuilding keeps the keyboard where it was.
		const a = /** @type {any} */ (document.activeElement);
		const k = a?.dataset?.k, pos = a?.selectionStart;
		app.replaceChildren(el('div', { class: 'page' },
			el('div', { class: 'top' }, el('h1', {}, 'Routing'), el('p', { class: 'muted' }, 'How each chat chooses its models. You can change it in the middle of a chat: the next model gets a summary of the work so far.')),
			el('div', { class: 'cols' }, list(), detail())));
		if (k) {
			const n = /** @type {any} */ (app.querySelector(`[data-k="${CSS.escape(k)}"]`));
			n?.focus();
			if (n && typeof pos === 'number' && n.type !== 'number') { try { n.setSelectionRange(pos, pos); } catch { /* not a text field */ } }
		}
		ask();
	}

	window.addEventListener('message', e => {
		const m = e.data;
		if (m.type === 'state') {
			const s = JSON.stringify(m);
			if (s === last) { return; }
			last = s;
			state = m;
			const w = waitingFor && state.files.find(f => f.path === waitingFor);
			if (w) { selected = 'file:' + w.id; waitingFor = ''; remember(); }
			render();
		} else if (m.type === 'select') {
			const f = state?.files.find(x => x.path === m.path);
			if (f) { selected = 'file:' + f.id; remember(); render(); } else { waitingFor = m.path; }
		} else if (m.type === 'used') {
			const b = app.querySelector('main .b.main');
			if (b) { b.setAttribute('aria-live', 'polite'); b.textContent = 'Now used in chat'; setTimeout(() => { b.textContent = 'Use in chat'; }, 2500); }
		} else if (m.type === 'preview' && m.seq === seq && m.id === selected) {
			const stops = m.result.stops.map(s => [s.model, el('small', {}, s.why)]);
			const box = flow(m.result.more ? [...stops, ['Models it chooses', el('small', {}, 'one or more steps')]] : stops);
			for (const n of box.querySelectorAll('.stop')) { n.normalize(); }
			document.getElementById('preview')?.replaceChildren(el('p', { class: 'muted' }, `Read as: ${TASK_NAME[m.result.task]}`), box);
		}
	});
	post({ type: 'ready' });
})();

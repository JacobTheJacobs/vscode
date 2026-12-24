/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
// @ts-check
(function () {
	// @ts-ignore
	const vscode = acquireVsCodeApi();
	const app = /** @type {HTMLElement} */ (document.getElementById('app'));
	const RESULT = {
		checked: ['Checked', 'A test, build or lint command ran after the last change and passed. That does not prove it is what you asked for.'],
		failed: ['Check failed', 'The last test, build or lint command after the changes failed.'],
		claimed: ['Not checked', 'Files were changed, and no test, build or lint command ran after the last change. Whatever the answer says about it is only a claim.'],
		text: ['Text only', 'Only text files were changed, so there was nothing to test.'],
		nochange: ['No changes', 'No project files were changed.'],
		stopped: ['Stopped', 'It was stopped before it finished.'],
		error: ['Error', 'The tool or its provider failed.'],
		running: ['Running', 'Still working, or it ended a moment ago.'],
	};
	const KIND = { read: 'Read', search: 'Searched', edit: 'Changed', run: 'Ran', check: 'Checked', web: 'Web', helper: 'Helper', summary: 'Summary', other: 'Tool' };
	const RULE = { broken: 'Broken', kept: 'Kept', unknown: 'Can’t tell' };
	const KNOW = 'know';
	/** @type {any} */ let state;
	/** @type {any} */ let detail;
	/** @type {{ done: number, of: number } | undefined} */ let progress = { done: 0, of: 0 };
	const saved = vscode.getState() || {};
	let selected = saved.selected || '';
	let tool = '', result = '', shown = 100, steps = 40;

	const post = m => vscode.postMessage(m);
	/** Logs are shown as text only, never as markup. */
	function el(tag, props, ...kids) {
		const e = document.createElement(tag);
		for (const [k, v] of Object.entries(props || {})) {
			if (v === undefined || v === false) { continue; }
			if (k.startsWith('on')) { e.addEventListener(k.slice(2), v); }
			else if (k === 'class') { e.className = v; }
			else { e.setAttribute(k, v === true ? '' : String(v)); }
		}
		for (const k of kids.flat()) { if (k !== undefined && k !== null && k !== false) { e.append(k); } }
		return e;
	}
	const button = (label, onclick, main) => el('button', { class: main ? 'b main' : 'b', onclick }, label);
	const short = p => state.home && p.startsWith(state.home + '/') ? '~' + p.slice(state.home.length) : p;
	const file = (p, label) => el('button', { class: 'link', title: p, onclick: () => post({ type: 'open', path: p }) }, label || short(p));
	const fmt = n => n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1e3 ? Math.round(n / 1e3) + 'K' : String(n);
	const clock = (t, s) => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: s ? '2-digit' : undefined, hourCycle: 'h23' });
	const day = t => new Date(t).toLocaleDateString([], { weekday: 'long', month: 'long', day: 'numeric' });
	const span = ms => ms < 60e3 ? `${Math.max(1, Math.round(ms / 1e3))} s` : ms < 3600e3 ? `${Math.round(ms / 60e3)} min` : `${(ms / 3600e3).toFixed(1)} h`;
	const mark = r => el('span', { class: 'r ' + r }, RESULT[r][0]);

	function select(label, value, options, onchange) {
		const s = el('select', { 'data-k': label, onchange: e => onchange(e.target.value) }, options.map(([v, t]) => el('option', { value: v }, t)));
		/** @type {any} */ (s).value = value;
		return el('label', {}, el('span', {}, label), s);
	}
	function options(o) {
		state = { ...state, ...o };
		progress = { done: 0, of: 0 };
		post({ type: 'options', days: state.days, all: state.all });
		render();
	}
	const matching = () => state.items.filter(i => (!tool || i.tool === tool) && (!result || i.result === result));
	function pick(id) { selected = id; steps = 40; vscode.setState({ selected }); if (id !== KNOW && detail?.id !== id) { detail = undefined; post({ type: 'detail', id }); } render(); }

	function top() {
		const tools = [...new Set(state.items.map(i => i.tool))].sort();
		const count = {};
		for (const i of state.items) { if (!tool || i.tool === tool) { count[i.result] = (count[i.result] || 0) + 1; } }
		return el('div', { class: 'top' },
			el('h1', {}, 'Activity'),
			el('p', { class: 'muted' }, 'What each model did, from the logs your tools keep on this computer. Nothing is sent anywhere.'),
			el('div', { class: 'bar' },
				state.hasRoot && select('Where', state.all ? 'all' : 'one', [['one', state.project], ['all', 'Every project']], v => options({ all: v === 'all' })),
				select('When', String(state.days), [['1', 'Last 24 hours'], ['7', 'Last 7 days']], v => options({ days: Number(v) })),
				select('Tool', tool, [['', 'All tools'], ...tools.map(t => [t, t])], v => { tool = v; render(); }),
				select('Result', result, [['', 'All results'], ...Object.keys(RESULT).filter(r => count[r]).map(r => [r, `${RESULT[r][0]} (${count[r]})`])], v => { result = v; render(); }),
				button('Refresh', () => { progress = { done: 0, of: 0 }; post({ type: 'refresh' }); render(); })),
			el('p', { class: 'muted', role: 'status' }, status()));
	}
	function status() {
		if (progress) { return progress.of ? `Reading logs: ${progress.done} of ${progress.of}, ${progress.of - progress.done} left.` : 'Looking for logs.'; }
		return `${state.items.length} request${state.items.length === 1 ? '' : 's'}.${state.skipped ? ` Only the 40 newest chats of each tool are read; ${state.skipped} older ones are not.` : ''}`;
	}

	function list() {
		const items = matching();
		const out = [];
		let last = '';
		for (const i of items.slice(0, shown)) {
			const d = day(i.start);
			if (d !== last) { out.push(el('h3', {}, d)); last = d; }
			out.push(el('button', { class: 'item', 'aria-current': String(i.id === selected), 'data-k': i.id, onclick: () => pick(i.id) },
				el('span', { class: 'line' }, el('b', {}, i.asked || '(continues earlier work)')),
				el('span', { class: 'line muted' }, `${clock(i.start)} ${i.tool}`, mark(i.result))));
		}
		return el('nav', { 'aria-label': 'Requests' },
			state.hasRoot && el('button', { class: 'item', 'aria-current': String(selected === KNOW), 'data-k': KNOW, onclick: () => pick(KNOW) }, el('b', {}, 'What the models know'), el('span', { class: 'muted' }, 'Instructions and notes they get')),
			el('div', { class: 'list' }, out,
				!items.length && !progress && el('p', { class: 'muted' }, state.items.length ? 'Nothing matches these filters.' : 'No requests in this period.'),
				items.length > shown && button(`Show ${Math.min(100, items.length - shown)} more`, () => { shown += 100; render(); })));
	}

	function know() {
		const notes = state.known[0];
		return el('main', {},
			el('div', { class: 'head' }, el('div', {}, el('h2', {}, 'What the models know'), el('p', { class: 'muted' }, `About ${state.project}`)),
				button(notes?.exists ? 'Open shared notes' : 'Create shared notes', () => post({ type: 'notes' }), !notes?.exists)),
			el('div', { class: 'text' },
				el('p', {}, 'A model does not learn from your chats while it works. Each one starts from zero and knows only what its tool puts in front of it: these files, and the chat so far.'),
				el('p', {}, `Shared notes are one file, ${notes ? notes.path.split(/[\\/]/).pop() : 'project-notes.md'}, in this folder. Every model you use in this window’s chat gets it, whichever tool it runs in. Models that can edit files may add a line when they find out something lasting. You can read, change or delete any of it.`)),
			el('section', {}, el('h3', {}, 'Files'),
				el('div', { class: 'known' }, state.known.flatMap(k => [el('span', { class: 'muted' }, k.tool), k.exists ? file(k.path) : el('span', { class: 'muted' }, short(k.path)), el('span', { class: k.exists ? '' : 'muted' }, k.what)]))));
	}

	function rules(d) {
		const row = r => el('li', {}, el('span', { class: r.state === 'broken' ? 'bad' : r.state === 'kept' ? '' : 'muted' }, RULE[r.state]),
			el('div', {}, el('p', {}, r.text), el('p', { class: 'muted' }, `${r.why} From: ${r.from}.${r.beforeSummary ? ' Said before the chat was summarized, so the model may have lost it.' : ''}`)));
		const clear = d.rules.filter(r => r.state !== 'unknown'), rest = d.rules.filter(r => r.state === 'unknown');
		return el('section', {}, el('h3', {}, 'Your rules'),
			!d.rules.length && el('p', { class: 'muted' }, d.partial ? 'None found. This is a long chat and its oldest part was not read.' : 'None found in this chat or in the files it was given.'),
			clear.length > 0 && el('ul', { class: 'rulelist' }, clear.map(row)),
			rest.length > 0 && el('details', { open: !clear.length && rest.length < 6 }, el('summary', {}, `${rest.length} the log can’t judge`), el('ul', { class: 'rulelist' }, rest.map(row))));
	}

	function given(d) {
		const pathList = list_ => el('ul', { class: 'files' }, list_.map(p => el('li', {}, file(p))));
		const own = d.given.filter(g => !g.notes).map(g => g.path), notes = d.given.filter(g => g.notes).map(g => g.path);
		return el('section', {}, el('h3', {}, 'What it was given'),
			el('dl', {},
				el('dt', {}, 'Instructions'), el('dd', {}, own.length ? pathList(own) : d.givenKnown ? 'None' : 'The log does not say'),
				notes.length > 0 && [el('dt', {}, 'Notes'), el('dd', {}, pathList(notes))],
				d.notesRead.length > 0 && [el('dt', {}, 'Notes it opened'), el('dd', {}, pathList(d.notesRead))],
				d.notesWritten.length > 0 && [el('dt', {}, 'Notes it wrote'), el('dd', {}, pathList(d.notesWritten))],
				el('dt', {}, 'Chat summarized'), el('dd', {}, d.summaries.length ? d.summaries.map(s => s.before && s.after ? `${clock(s.at)}, ${fmt(s.before)} tokens cut to ${fmt(s.after)}` : clock(s.at)).join('; ') : 'Not during this request')));
	}

	function work(d) {
		const all = d.steps, some = all.slice(-steps);
		return el('section', {}, el('h3', {}, `Steps (${all.length + d.more})`),
			!all.length && el('p', { class: 'muted' }, 'It only answered. No files were read and no commands were run.'),
			all.length > some.length && el('div', {}, button(`Show ${Math.min(200, all.length - some.length)} earlier`, () => { steps += 200; render(); })),
			el('ul', { class: 'steps' }, some.map(s => el('li', {},
				el('span', { class: 't' }, clock(s.at, true)),
				el('span', { class: s.failed ? 'bad' : 'muted' }, (s.helper ? 'Helper: ' : '') + (s.failed ? (s.kind === 'check' ? 'Check failed' : `${KIND[s.kind]}, failed`) : KIND[s.kind])),
				s.full && !['read', 'edit'].includes(s.kind) ? el('details', { class: 'what' }, el('summary', {}, s.text), el('pre', {}, s.full))
					: ['read', 'edit'].includes(s.kind) ? el('span', { class: 'what' }, file(s.full || s.text, s.text)) : el('span', { class: 'what' }, s.text)))));
	}

	function request() {
		if (!selected) { return el('main', {}, el('p', { class: 'muted' }, state.items.length ? 'Choose a request.' : '')); }
		const d = detail;
		if (!d) { return el('main', {}, el('p', { class: 'muted' }, state.items.some(i => i.id === selected) ? 'Loading.' : 'Choose a request.')); }
		const models = [...d.models, ...d.helperModels.filter(m => !d.models.includes(m)).map(m => m + ' (helper)')];
		return el('main', {},
			el('div', { class: 'text' }, el('p', { class: 'muted' }, `${d.tool}, ${day(d.start)} ${clock(d.start)}, took ${span(d.end - d.start)}`), el('p', { class: 'asked' }, d.asked || '(continues earlier work)')),
			el('div', { class: 'verdict' }, el('b', {}, mark(d.result)), el('p', {}, RESULT[d.result][1]), d.error && el('p', { class: 'bad' }, d.error)),
			el('dl', {},
				el('dt', {}, 'Models'), el('dd', {}, models.join(', ') || 'Not in the log'),
				el('dt', {}, 'Calls'), el('dd', {}, `${d.calls} time${d.calls === 1 ? '' : 's'}; each call reads the whole chat again`),
				el('dt', {}, 'Tokens read'), el('dd', {}, `${fmt(d.input)}${d.input ? `, ${Math.round(100 * d.cached / d.input)}% of it from the cache` : ''}`),
				el('dt', {}, 'Tokens written'), el('dd', {}, fmt(d.output)),
				el('dt', {}, 'Largest call'), el('dd', {}, `${fmt(d.context)} tokens`),
				d.helperTokens > 0 && [el('dt', {}, 'Helpers'), el('dd', {}, `${fmt(d.helperTokens)} tokens more`)]),
			d.files.length > 0 && el('section', {}, el('h3', {}, `Files changed (${d.files.length})`), el('ul', { class: 'files' }, d.files.map(f => el('li', {}, file(f, f.startsWith(d.cwd + '/') ? f.slice(d.cwd.length + 1) : f))))),
			d.answer && el('section', {}, el('details', {}, el('summary', {}, 'Its last answer'), el('div', { class: 'answer' }, d.answer))),
			rules(d), given(d), work(d));
	}

	function render() {
		if (!state) { app.replaceChildren(el('div', { class: 'page' }, el('h1', {}, 'Activity'), el('p', { class: 'muted', role: 'status' }, status()))); return; }
		const focus = document.activeElement?.getAttribute('data-k');
		const at = document.querySelector('.list')?.scrollTop || 0;
		app.replaceChildren(el('div', { class: 'page' }, top(), el('div', { class: 'cols' }, list(), selected === KNOW && state.hasRoot ? know() : request())));
		const l = document.querySelector('.list');
		if (l) { l.scrollTop = at; }
		if (focus) { /** @type {any} */ (document.querySelector(`[data-k="${CSS.escape(focus)}"]`))?.focus({ preventScroll: true }); }
	}

	window.addEventListener('message', ({ data: m }) => {
		if (m.type === 'progress') {
			progress = { done: m.done, of: m.of };
			const s = document.querySelector('[role=status]');
			if (s) { s.textContent = status(); }
		} else if (m.type === 'state') {
			state = m;
			progress = undefined;
			if (selected !== KNOW && !state.items.some(i => i.id === selected)) { selected = state.items[0]?.id || (state.hasRoot ? KNOW : ''); detail = undefined; }
			if (selected && selected !== KNOW) { post({ type: 'detail', id: selected }); }
			render();
		} else if (m.type === 'detail' && m.detail.id === selected) { detail = m.detail; render(); }
	});
	render();
	post({ type: 'ready' });
})();

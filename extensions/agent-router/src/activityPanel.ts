/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Activity, ActivityLog, Knowledge, knowledge, NOTES_FILE, resultOf, rulesOf } from './activity';
import { webviewHtml } from './panel';
import { PROVIDER_LABEL } from './providers';

export const NOTES_TEMPLATE = `# Project notes

Every model in this project's chat gets this file. One fact per line: what is true here and hard to see in the code.
No passwords, keys or personal details.

`;

/** The page that shows what the models did in each request. */
export class ActivityPanel implements vscode.Disposable {
	private panel: vscode.WebviewPanel | undefined;
	private readonly log = new ActivityLog();
	private items: Activity[] = [];
	private known: Knowledge[] = [];
	private reading = false;
	private again = false;
	private options = { days: 1, all: false };

	constructor(private readonly extensionUri: vscode.Uri, private readonly root: () => string | undefined, private readonly checkCommand: () => string) { }

	dispose(): void { this.panel?.dispose(); }

	show(): void {
		if (this.panel) { this.panel.reveal(); return; }
		const media = vscode.Uri.joinPath(this.extensionUri, 'media');
		const p = this.panel = vscode.window.createWebviewPanel('agentRouter.activity', 'Activity', vscode.ViewColumn.Active, { enableScripts: true, localResourceRoots: [media], retainContextWhenHidden: true });
		p.iconPath = new vscode.ThemeIcon('pulse');
		p.onDidDispose(() => { this.panel = undefined; this.items = []; });
		p.webview.onDidReceiveMessage(m => this.receive(m).catch(e => { void vscode.window.showErrorMessage(`Activity: ${(e as Error).message}`); }));
		p.webview.html = webviewHtml(p.webview, media, 'Activity', ['routing.css', 'activity.css'], 'activity.js');
	}

	/** Reads the logs again; one read at a time. */
	async refresh(): Promise<void> {
		if (!this.panel) { return; }
		if (this.reading) { this.again = true; return; }
		this.reading = true;
		try {
			do {
				this.again = false;
				const { days, all } = this.options;
				const root = this.root();
				const { items, skipped } = await this.log.read({
					root: all ? undefined : root, days, ownCheck: this.checkCommand(),
					progress: (done, of) => { void this.panel?.webview.postMessage({ type: 'progress', done, of }); },
				});
				this.known = root ? await knowledge(root) : [];
				if (this.again) { continue; }
				this.items = items;
				await this.panel?.webview.postMessage({
					type: 'state', days, all: all || !root, hasRoot: !!root, home: os.homedir(), project: root ? path.basename(root) : '', skipped,
					items: items.map(a => ({ id: a.id, tool: PROVIDER_LABEL[a.tool], asked: a.asked.replace(/\s+/g, ' ').slice(0, 160), start: a.start, result: resultOf(a) })),
					known: this.known,
				});
			} while (this.again && this.panel);
		} finally { this.reading = false; }
	}

	private async receive(m: any): Promise<void> {
		switch (m?.type) {
			case 'ready': case 'refresh': return this.refresh();
			case 'options':
				this.options = { days: m.days === 7 ? 7 : 1, all: !!m.all };
				return this.refresh();
			case 'detail': {
				const a = this.items.find(x => x.id === m.id);
				if (!a) { return; }
				const { said, given, ...rest } = a;
				await this.panel?.webview.postMessage({
					type: 'detail',
					detail: {
						...rest, tool: PROVIDER_LABEL[a.tool], result: resultOf(a), rules: rulesOf(a), given: given.map(g => ({ path: g.path, notes: g.notes })),
						steps: a.steps.map(s => ({ at: s.at, kind: s.kind, text: s.text, full: s.full === s.text ? '' : s.full, failed: s.failed, helper: s.helper })),
					},
				});
				return;
			}
			case 'open': {
				// Only what the page itself lists.
				const p = String(m.path);
				const listed = this.known.some(k => k.path === p) || this.items.some(a => a.files.includes(p) || a.notesRead.includes(p) || a.notesWritten.includes(p) || a.given.some(g => g.path === p) || a.steps.some(s => s.full === p));
				if (!listed || !path.isAbsolute(p)) { return; }
				if (!fs.existsSync(p)) { void vscode.window.showInformationMessage('This file no longer exists.'); return; }
				if (fs.statSync(p).isDirectory()) { await vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(p)); return; }
				await vscode.window.showTextDocument(vscode.Uri.file(p), { viewColumn: vscode.ViewColumn.Beside });
				return;
			}
			case 'notes': {
				const root = this.root();
				if (!root) { return; }
				const file = path.join(root, NOTES_FILE);
				try { await fs.promises.writeFile(file, NOTES_TEMPLATE, { flag: 'wx' }); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'EEXIST') { throw e; } }
				await vscode.window.showTextDocument(vscode.Uri.file(file), { viewColumn: vscode.ViewColumn.Beside });
				return this.refresh();
			}
		}
	}
}

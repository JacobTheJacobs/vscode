/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { FileRouterEntry, suggestRouters } from './files';
import { StrategyInfo, StrategySettings } from './strategies';

export interface StrategyDay { requests: number; tokens: number; costUsd: number; escalated: number; failed: number }

export interface PanelHost {
	strategies(): readonly StrategyInfo[];
	settings(): StrategySettings;
	models(): { key: string; name: string; provider: string; tier: number }[];
	files(): readonly FileRouterEntry[];
	checkCommand(): string;
	stats(): Record<string, StrategyDay>;
	preview(id: string, prompt: string): { task: string; stops: { model: string; why: string }[]; more: boolean };
	use(id: string): Promise<void>;
	useModel(key: string): Promise<void>;
}

const EDITABLE = new Set(['strongModel', 'cheapModel', 'orchestratorModel', 'taskModels', 'customRouters', 'checkCommand']);

const TEMPLATE = `---
name: My router
description: Who does what in this project
# The model that reads this file and directs the others. Leave out for a strong one.
# orchestrator: claude/opus
steps: 4
---

Decide which model does what.

- Questions and small edits: one step, a cheap model.
- New features: a strong model plans, a cheap model writes the code, then a strong model reviews the changes.
- Anything about security or payments: only strong models.
- The last step always runs the tests and says what they showed.
`;

/** A page that runs one script of ours, and nothing else. */
export function webviewHtml(webview: vscode.Webview, media: vscode.Uri, title: string, styles: readonly string[], script: string): string {
	const nonce = randomBytes(16).toString('hex');
	const uri = (f: string) => webview.asWebviewUri(vscode.Uri.joinPath(media, f));
	return `<!DOCTYPE html>
<html lang="en">
<head>
	<meta charset="utf-8">
	<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';">
	<meta name="viewport" content="width=device-width, initial-scale=1">
	${styles.map(s => `<link rel="stylesheet" href="${uri(s)}">`).join('\n\t')}
	<title>${title}</title>
</head>
<body>
	<div id="app"></div>
	<script nonce="${nonce}" src="${uri(script)}"></script>
</body>
</html>`;
}

/** The page where strategies are explained, chosen and set up. */
export class RoutingPanel implements vscode.Disposable {
	private panel: vscode.WebviewPanel | undefined;

	constructor(private readonly extensionUri: vscode.Uri, private readonly host: PanelHost) { }

	dispose(): void { this.panel?.dispose(); }

	show(): void {
		if (this.panel) { this.panel.reveal(); return; }
		const media = vscode.Uri.joinPath(this.extensionUri, 'media');
		const p = this.panel = vscode.window.createWebviewPanel('agentRouter.routing', 'Routing', vscode.ViewColumn.Active, { enableScripts: true, localResourceRoots: [media], retainContextWhenHidden: true });
		p.iconPath = new vscode.ThemeIcon('type-hierarchy-sub');
		p.onDidDispose(() => { this.panel = undefined; });
		p.onDidChangeViewState(() => { if (p.visible) { this.update(); } });
		p.webview.onDidReceiveMessage(m => this.receive(m).catch(e => { void vscode.window.showErrorMessage(`Routing: ${(e as Error).message}`); this.update(); }));
		p.webview.html = webviewHtml(p.webview, media, 'Routing', ['routing.css'], 'routing.js');
	}

	update(): void { void this.send(); }

	private async send(): Promise<void> {
		if (!this.panel) { return; }
		const root = vscode.workspace.workspaceFolders?.find(w => w.uri.scheme === 'file')?.uri.fsPath;
		const have = new Set(this.host.files().map(f => f.path));
		const found = root ? (await suggestRouters(root)).filter(f => !have.has(f)) : [];
		await this.panel?.webview.postMessage({
			type: 'state',
			strategies: this.host.strategies(),
			settings: this.host.settings(),
			models: this.host.models(),
			checkCommand: this.host.checkCommand(),
			stats: this.host.stats(),
			files: this.host.files().map(f => ({
				id: f.id, path: f.path, shown: vscode.workspace.asRelativePath(f.path), folder: f.folder, error: f.error,
				name: f.router?.name, description: f.router?.description, orchestrator: f.router?.orchestrator, steps: f.router?.maxSteps,
				agents: f.router?.agents.map(a => ({ name: a.name, description: a.description, model: a.model })) ?? [],
			})),
			found: found.map(f => ({ path: f, shown: vscode.workspace.asRelativePath(f) })),
		});
	}

	private async write(name: string, value: unknown): Promise<void> {
		const c = vscode.workspace.getConfiguration('agentRouter');
		// A workspace value hides the user's own, so change the one that counts.
		const inWorkspace = c.inspect(name)?.workspaceValue !== undefined;
		await c.update(name, value, inWorkspace ? vscode.ConfigurationTarget.Workspace : vscode.ConfigurationTarget.Global);
	}

	private async addFile(p: string): Promise<void> {
		const list = vscode.workspace.getConfiguration('agentRouter').get<string[]>('routerFiles', []);
		if (!list.includes(p)) { await this.write('routerFiles', [...list, p]); }
		await this.panel?.webview.postMessage({ type: 'select', path: p });
	}

	private async receive(m: any): Promise<void> {
		switch (m?.type) {
			case 'ready': return this.send();
			case 'set':
				if (EDITABLE.has(m.name)) { await this.write(m.name, m.value); }
				return;
			case 'use': await this.host.use(String(m.id)); await this.panel?.webview.postMessage({ type: 'used' }); return;
			case 'useModel': await this.host.useModel(String(m.key)); await this.panel?.webview.postMessage({ type: 'used' }); return;
			case 'preview':
				await this.panel?.webview.postMessage({ type: 'preview', id: m.id, seq: m.seq, result: this.host.preview(String(m.id), String(m.prompt)) });
				return;
			case 'pick': {
				const folder = m.kind === 'folder';
				const uris = await vscode.window.showOpenDialog({
					canSelectFiles: !folder, canSelectFolders: folder, canSelectMany: false, openLabel: 'Use as Router',
					title: folder ? 'Choose a Folder of .md Files' : 'Choose an .md File', filters: folder ? undefined : { Markdown: ['md'] },
				});
				if (uris?.[0]) { await this.addFile(uris[0].fsPath); }
				return;
			}
			case 'add': return this.addFile(String(m.path));
			case 'create': {
				const root = vscode.workspace.workspaceFolders?.find(w => w.uri.scheme === 'file')?.uri;
				const uri = await vscode.window.showSaveDialog({ title: 'New Router File', saveLabel: 'Create', defaultUri: root && vscode.Uri.joinPath(root, 'orchestrator.md'), filters: { Markdown: ['md'] } });
				if (!uri) { return; }
				await vscode.workspace.fs.writeFile(uri, Buffer.from(TEMPLATE));
				await this.addFile(uri.fsPath);
				await vscode.window.showTextDocument(uri, { viewColumn: vscode.ViewColumn.Beside });
				return;
			}
			case 'open': {
				const f = this.host.files().find(x => x.id === m.id);
				if (!f) { return; }
				if (!f.folder) { await vscode.window.showTextDocument(vscode.Uri.file(f.path), { viewColumn: vscode.ViewColumn.Beside }); return; }
				const names = fs.readdirSync(f.path, { recursive: true }).map(String).filter(n => /^(agents[\\/])?[^\\/]+\.md$/i.test(n)).sort();
				const pick = await vscode.window.showQuickPick(names, { placeHolder: 'Open a file of this router' });
				if (pick) { await vscode.window.showTextDocument(vscode.Uri.file(path.join(f.path, pick)), { viewColumn: vscode.ViewColumn.Beside }); }
				return;
			}
			case 'forget': {
				const f = this.host.files().find(x => x.id === m.id);
				const list = vscode.workspace.getConfiguration('agentRouter').get<string[]>('routerFiles', []);
				if (f) { await this.write('routerFiles', list.filter((_, i) => this.host.files()[i]?.id !== f.id)); }
				return;
			}
			case 'link':
				if (/^https:\/\/arxiv\.org\//.test(String(m.url))) { await vscode.env.openExternal(vscode.Uri.parse(m.url)); }
				return;
		}
	}
}

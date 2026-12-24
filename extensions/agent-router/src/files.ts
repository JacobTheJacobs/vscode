/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Routers the user wrote as a Markdown file or a folder of them. Read again on every
// message, so an edit counts from the next message on.

import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { FileRouter, parseFileRouter } from './strategies';

export interface FileRouterEntry {
	readonly id: string;
	readonly path: string;
	readonly folder: boolean;
	readonly router?: FileRouter;
	readonly error?: string;
}

const MAX_FILE = 200_000;

export function expandPath(p: string): string {
	return p === '~' || p.startsWith('~/') ? path.join(os.homedir(), p.slice(1)) : p;
}

export const fileRouterId = (p: string) => createHash('sha256').update(path.resolve(expandPath(p))).digest('hex').slice(0, 10);

async function markdownIn(dir: string, prefix = ''): Promise<string[]> {
	const out: string[] = [];
	for (const e of await fs.readdir(dir, { withFileTypes: true })) {
		if (e.isFile() && /\.md$/i.test(e.name)) { out.push(prefix + e.name); }
		// One level of `agents/`, the usual place for them.
		else if (!prefix && e.isDirectory() && /^agents$/i.test(e.name)) { out.push(...await markdownIn(path.join(dir, e.name), e.name + '/')); }
	}
	return out.sort().slice(0, 40);
}

async function read(p: string): Promise<string> {
	const st = await fs.stat(p);
	if (st.size > MAX_FILE) { throw new Error(`${path.basename(p)} is larger than ${MAX_FILE / 1000} KB`); }
	return fs.readFile(p, 'utf8');
}

export async function loadFileRouter(p: string): Promise<FileRouterEntry> {
	const full = path.resolve(expandPath(p));
	const id = fileRouterId(p);
	try {
		const st = await fs.stat(full);
		const label = path.basename(full).replace(/\.md$/i, '');
		if (!st.isDirectory()) {
			return { id, path: full, folder: false, router: parseFileRouter(label, [{ path: path.basename(full), text: await read(full) }]) };
		}
		const names = await markdownIn(full);
		if (!names.length) { return { id, path: full, folder: true, error: 'There are no .md files in this folder.' }; }
		const files = await Promise.all(names.map(async n => ({ path: n, text: await read(path.join(full, n)) })));
		return { id, path: full, folder: true, router: parseFileRouter(label, files) };
	} catch (e) {
		const err = e as NodeJS.ErrnoException;
		return { id, path: full, folder: false, error: err.code === 'ENOENT' ? 'This file or folder no longer exists.' : err.message };
	}
}

/** Files in a workspace that look like routers. Only offered; never used until the user adds one. */
export async function suggestRouters(root: string): Promise<string[]> {
	const out: string[] = [];
	for (const rel of ['orchestrator.md', 'ORCHESTRATOR.md', 'router.md', 'AGENTS.md', 'agents', '.claude/agents', '.agent-router']) {
		const full = path.join(root, rel);
		try {
			const st = await fs.stat(full);
			if (st.isFile() || (await markdownIn(full)).length) { out.push(full); }
		} catch { /* not here */ }
	}
	return out;
}

/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { spawn, ChildProcess } from 'node:child_process';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { AgentEvent, buildInvocation, helperDefinition, parserFor, PRIVATE_ENV, ProviderId, RunSpec } from './providers';

export interface RunOptions {
	readonly command: string;
	readonly provider: ProviderId;
	readonly model: string;
	readonly prompt: string;
	readonly cwd: string;
	readonly sessionId?: string;
	readonly access: RunSpec['access'];
	readonly unattended: boolean;
	readonly timeoutMs: number;
	/** Helpers run on this model, and get the user's rules word for word. */
	readonly helper?: { readonly model: string; readonly rules: string };
	readonly onEvent: (e: AgentEvent) => void;
	/** Fires when the caller cancels. */
	readonly onCancel: (listener: () => void) => { dispose(): void };
}

export interface RunResult {
	readonly code: number | null;
	readonly cancelled: boolean;
	readonly timedOut: boolean;
	/** The last stderr lines, for an error message. */
	readonly stderr: string;
	readonly sawOutput: boolean;
}

function stopTree(child: ChildProcess): void {
	if (child.exitCode !== null || child.signalCode !== null || !child.pid) { return; }
	const kill = (sig: NodeJS.Signals) => {
		try {
			// The CLIs start their own tools; signal the whole group so none are left behind.
			if (process.platform !== 'win32') { process.kill(-child.pid!, sig); } else { child.kill(sig); }
		} catch { /* already gone */ }
	};
	kill('SIGTERM');
	setTimeout(() => { if (child.exitCode === null && child.signalCode === null) { kill('SIGKILL'); } }, 3000).unref();
}

export async function runAgent(o: RunOptions): Promise<RunResult> {
	// The prompt goes in a private temp file for the CLIs that read one, so it
	// never appears in the process list.
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-router-'));
	const promptFile = path.join(dir, 'prompt.md');
	await fs.writeFile(promptFile, o.prompt, { encoding: 'utf8', mode: 0o600 });
	const helperFile = path.join(dir, 'helper.json');
	if (o.helper) { await fs.writeFile(helperFile, helperDefinition(o.helper.rules), { encoding: 'utf8', mode: 0o600 }); }
	const inv = buildInvocation({ ...o, promptFile, helperModel: o.helper?.model, helperFile });
	const parser = parserFor(o.provider);

	try {
		return await new Promise<RunResult>((resolve) => {
			let child: ChildProcess;
			try {
				child = spawn(o.command, inv.args, {
					cwd: o.cwd,
					shell: false,
					detached: process.platform !== 'win32',
					stdio: [inv.stdin !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
					env: { ...process.env, ...PRIVATE_ENV, ...inv.env },
				});
			} catch (err) {
				resolve({ code: -1, cancelled: false, timedOut: false, stderr: String((err as Error).message), sawOutput: false });
				return;
			}

			let buf = '';
			let stderr = '';
			let sawOutput = false;
			let cancelled = false;
			let timedOut = false;
			let settled = false;

			const handle = (line: string) => {
				const t = line.trim();
				if (!t) { return; }
				sawOutput = true;
				let events: AgentEvent[];
				try { events = parser.line(t); } catch { events = [{ kind: 'text', text: t + '\n' }]; }
				for (const e of events) { o.onEvent(e); }
			};

			child.stdout!.setEncoding('utf8');
			child.stdout!.on('data', (s: string) => {
				buf += s;
				let nl: number;
				while ((nl = buf.indexOf('\n')) >= 0) {
					handle(buf.slice(0, nl));
					buf = buf.slice(nl + 1);
				}
			});
			child.stderr!.setEncoding('utf8');
			child.stderr!.on('data', (s: string) => { stderr = (stderr + s).slice(-4000); });

			if (inv.stdin !== undefined && child.stdin) {
				child.stdin.on('error', () => { /* child exited early; its exit code says why */ });
				child.stdin.end(inv.stdin);
			}

			const timer = setTimeout(() => { timedOut = true; stopTree(child); }, o.timeoutMs);
			const sub = o.onCancel(() => { cancelled = true; stopTree(child); });

			const finish = (code: number | null, extra?: string) => {
				if (settled) { return; }
				settled = true;
				clearTimeout(timer);
				sub.dispose();
				if (buf.trim()) { handle(buf); buf = ''; }
				resolve({ code, cancelled, timedOut, stderr: (stderr + (extra ? '\n' + extra : '')).trim(), sawOutput });
			};
			child.on('error', err => finish(-1, err.message));
			child.on('close', code => finish(code));
		});
	} finally {
		await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
	}
}

/** Run a short command and return stdout, for model lists. Never a paid call. */
export function runQuiet(command: string, args: string[], timeoutMs = 20000): Promise<string> {
	return new Promise(resolve => {
		let out = '';
		let child: ChildProcess;
		try {
			child = spawn(command, args, { cwd: os.homedir(), shell: false, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...PRIVATE_ENV } });
		} catch { resolve(''); return; }
		const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
		child.stdout!.setEncoding('utf8');
		child.stdout!.on('data', (s: string) => { out += s; });
		child.stderr!.resume();
		child.on('error', () => { clearTimeout(timer); resolve(''); });
		child.on('close', () => { clearTimeout(timer); resolve(out); });
	});
}

/** Run the user's own check command, such as `npm test`, in the workspace. */
export function runCheck(command: string, cwd: string, timeoutMs: number, onCancel: RunOptions['onCancel']): Promise<{ ok: boolean; output: string; cancelled: boolean }> {
	return new Promise(resolve => {
		let output = '';
		let cancelled = false;
		let settled = false;
		const child = spawn(command, { cwd, shell: true, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] });
		const add = (s: string) => { output = (output + s).slice(-20_000); };
		child.stdout.setEncoding('utf8').on('data', add);
		child.stderr.setEncoding('utf8').on('data', add);
		const timer = setTimeout(() => { add(`\nStopped after ${Math.round(timeoutMs / 60000)} minutes.`); stopTree(child); }, timeoutMs);
		const sub = onCancel(() => { cancelled = true; stopTree(child); });
		const finish = (ok: boolean) => {
			if (settled) { return; }
			settled = true;
			clearTimeout(timer);
			sub.dispose();
			resolve({ ok, output: output.trim(), cancelled });
		};
		child.on('error', err => { add(err.message); finish(false); });
		child.on('close', code => finish(code === 0));
	});
}

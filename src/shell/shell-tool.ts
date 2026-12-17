import type { AgentTool } from '@earendil-works/pi-agent-core';
import { Bash } from 'just-bash/browser';
import type { App } from 'obsidian';
import { Type } from 'typebox';
import { cutAt, throwIfAborted, tool } from '../tools/registry';
import { createObsidian, createPdfToText, createTr, REFUSED } from './commands';
import { createCurl } from './curl';
import { createGrep } from './grep';
import { normalizeShellPath, VAULT_ROOT, VaultFs } from './vault-fs';

/** stdout and stderr together; a shell's output matters most at the end. */
const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
/**
 * Characters of output a script gets whole; a longer one keeps its first and last halves, as Pi's
 * bash gives programmatic callers 1 MiB.
 */
const SCRIPT_OUTPUT_MAX = 1024 * 1024;
const MAX_MEMORY_FILE_BYTES = 64 * 1024 * 1024;

export const STOPPED = 'The shell was stopped.';

/**
 * What a command gives a codemode script: the output schema of Pi's bash (pi-coding-agent 1.10.0,
 * MIT). `output` is not cut to the model's result limit; a non-zero exit code is a value here too.
 */
export const BASH_OUTPUT_SCHEMA = Type.Object({
	output: Type.String({ description: 'Combined stdout and stderr, possibly truncated' }),
	truncated: Type.Boolean(),
	full_output_path: Type.Optional(Type.String({ description: 'Full output, when truncated' })),
	full_output_error: Type.Optional(
		Type.String({
			description: 'Why the full output could not be saved, when truncated and saving failed',
		}),
	),
	exit_code: Type.Number(),
	wall_time_seconds: Type.Number(),
});

export interface BashScriptResult {
	output: string;
	truncated: boolean;
	full_output_path?: string;
	full_output_error?: string;
	exit_code: number;
	wall_time_seconds: number;
}

export interface ShellDeps {
	app: App;
	/** Characters of tool result the model may receive, from the context settings. */
	resultLimit: () => number;
	/**
	 * Permission and approval for a note the shell is about to change. Throws to refuse. `callId`
	 * is the bash call running the command, which tells whose approval it is.
	 */
	gate: (
		name: string,
		args: Record<string, unknown>,
		signal: AbortSignal | undefined,
		callId: string,
	) => Promise<void>;
	/** Rewind snapshot around one vault write. */
	snapshot: {
		before: (id: string, path: string) => Promise<void>;
		after: (id: string, path: string) => Promise<void>;
	};
	/** Hidden folders a walk passes by unless they are named: the plugin's own data (issue #88). */
	passBy?: () => readonly string[];
}

const DESCRIPTION = `Run a shell command. This is a POSIX shell inside Obsidian, not your operating system: there is no git, node, python, uv, npx or network except through the commands below, and nothing outside this vault is visible.

The vault is the working directory, so ls, cat, grep, sed, awk, find, rg, jq, sort and the usual text tools work on notes. Listings and searches from a folder leave out hidden entries such as .obsidian and .agents; name a hidden folder to look inside it, as in \`ls .agents/skills\`, and a node_modules or .git inside one, or this plugin's own sessions and snapshots folders, the same way. /tmp is scratch space that lasts for this conversation; use it to hold a large response and pick through it over several calls. The read tool opens /tmp files too, pictures and PDFs included. An output too long for one result comes back as its start and its end, with the whole of it saved under /tmp.

grep has no lookahead, lookbehind or backreferences. For the text around a match in a page that is one long line, use grep -o '.{0,300}needle.{0,300}' with -E, or grep -ob for byte offsets.

Three commands are specific to Obsidian:
- curl sends an HTTP request to any URL and writes the response body to stdout exactly as the server sent it. Pipe it through grep, sed or jq to keep only what you need, or use -o to save it. The usual options work, among them -H, -d, --data-urlencode, --json, -G, -u, -A, -b, -o, -O, -D, -w, -f, -i, -I and -m; -F does not.
- pdftotext FILE.pdf - writes the text of a PDF to stdout, or to a file named instead of -, with -f and -l for the first and last page.
- obsidian runs an Obsidian command, such as \`obsidian search query=... limit=5\`, \`obsidian command id=<command id>\` or \`obsidian backlinks path=<note> format=json\`. Run \`obsidian help\` to see what this vault offers. To look at the app itself, \`obsidian dev:errors\`, \`dev:console\`, \`dev:dom selector=...\` and \`dev:css selector=...\` read its errors, console, DOM and styles, and \`dev:screenshot path=...\` saves a PNG of the window (to /tmp when no path is given).

Prefer the read, write and edit tools for ordinary note work: they show sources with line numbers and can be undone. Use this for what only the shell does: reach the web with curl, read a PDF with pdftotext, run an Obsidian command, and pipe a command's output through the text tools to keep only what you need.`;

/**
 * The output as a terminal shows it. just-bash hands back bytes that are not all UTF-8, such as a
 * binary file with Korean names in it, one character per byte, so every name came out garbled. A
 * stretch of such characters that holds a UTF-8 sequence or a C1 control, which text never has,
 * is read as UTF-8, a stray byte showing as U+FFFD; text whose Latin-1 letters form no sequence,
 * such as `café`, stays as it is.
 */
export function terminalText(out: string): string {
	return out.replace(/[\u0080-\u00ff][^\u0100-\uffff]*/g, (run) => {
		const read = new TextDecoder().decode(Uint8Array.from(run, (c) => c.charCodeAt(0)));
		const c1 = [...run].some((c) => c.charCodeAt(0) < 0xa0 && c.charCodeAt(0) > 0x7f);
		return /[^\p{ASCII}\ufffd]/u.test(read) || c1 ? read : run;
	});
}

/** The time in base 36: no two openings of a conversation share it, also across restarts. */
function openingMark(): string {
	return Date.now().toString(36);
}

/**
 * The shell for one conversation. The limits belong to the `Bash` instance, so each call builds
 * one with its own deadline, but the filesystem is kept: `/tmp` survives from call to call.
 */
export class ShellSession {
	private fs: VaultFs | null = null;
	/** The call being served, so the filesystem can reach the right approval and snapshot ids. */
	private call: { id: string; signal?: AbortSignal } = { id: 'shell' };
	private writes = 0;
	private saved = 0;
	/**
	 * Part of the name of each scratch file saved for a script, new each time a conversation opens:
	 * its log names the pictures it showed, which come back from /tmp with every request, so a file
	 * of the conversation opened again must not take the name of one from before.
	 */
	private opening = openingMark();
	/** The untrusted lines of the scratch files that hold an MCP server's content, by path. */
	private readonly marks = new Map<string, string>();
	/** Notes changed by the command now running, with the snapshot id opened for each. */
	private readonly pending = new Map<string, string>();
	/**
	 * One command at a time, even from agents running side by side: the call being served and the
	 * notes it changes are this session's state.
	 */
	private running: Promise<unknown> = Promise.resolve();

	constructor(private readonly deps: ShellDeps) {}

	/** Dropped when the conversation changes, so one session never sees another's scratch files. */
	reset(): void {
		this.fs = null;
		this.saved = 0;
		this.opening = openingMark();
		this.marks.clear();
	}

	private filesystem(): VaultFs {
		if (this.fs) return this.fs;
		this.fs = new VaultFs(
			this.deps.app,
			async (path, content, step) => {
				// A redirect reaches here before its text does, so the card shows the path alone
				// unless this first write already carries what the note will hold.
				const args =
					step === 'ask'
						? { path, removed: true, content }
						: content === null
							? { path, removed: true }
							: content
								? { path, content }
								: { path };
				if (step !== 'keep')
					await this.deps.gate('write', args, this.call.signal, this.call.id);
				if (step === 'ask') return;
				const id = `${this.call.id}/w${++this.writes}`;
				this.pending.set(path, id);
				await this.deps.snapshot.before(id, path);
			},
			this.deps.passBy,
		);
		return this.fs;
	}

	/**
	 * Closes each note's rewind snapshot once the command is over. A redirect writes twice, so
	 * closing at the first write would record the half-written note as what the user now has.
	 */
	private async closeSnapshots(): Promise<void> {
		const pending = [...this.pending];
		this.pending.clear();
		for (const [path, id] of pending) await this.deps.snapshot.after(id, path);
	}

	private shell(timeoutSeconds: number): Bash {
		const signal = this.call.signal;
		const deps = { app: this.deps.app, signal };
		return new Bash({
			fs: this.filesystem(),
			cwd: VAULT_ROOT,
			customCommands: [
				createCurl(deps),
				createObsidian(deps),
				createGrep(),
				createPdfToText(),
				createTr(),
			],
			executionLimits: {
				maxExecutionTimeMs: timeoutSeconds * 1000,
				maxOutputSize: MAX_OUTPUT_BYTES,
				maxFileSystemBytes: MAX_MEMORY_FILE_BYTES,
			},
		});
	}

	async run(callId: string, command: string, timeoutSeconds: number, signal?: AbortSignal) {
		return (await this.exec(callId, command, timeoutSeconds, signal)).text;
	}

	/** The output as the model gets it, and as a codemode script does. */
	exec(callId: string, command: string, timeoutSeconds: number, signal?: AbortSignal) {
		// ponytail: one shell for every agent, so commands queue; give each agent its own if they wait long.
		const turn = this.running.then(() => this.runNow(callId, command, timeoutSeconds, signal));
		this.running = turn.catch(() => undefined);
		return turn;
	}

	private async runNow(
		callId: string,
		command: string,
		timeoutSeconds: number,
		signal?: AbortSignal,
	): Promise<{ text: string; script: BashScriptResult }> {
		if (signal?.aborted) throw new Error(STOPPED);
		const started = Date.now();
		const wall = () => Math.round((Date.now() - started) / 100) / 10;
		this.call = { id: callId, signal };
		const bash = this.shell(timeoutSeconds);
		this.filesystem().beginCommand();
		let result: Awaited<ReturnType<Bash['exec']>>;
		try {
			result = await bash.exec(command, { signal });
		} catch (error) {
			if (signal?.aborted) throw new Error(STOPPED);
			// A refused or read-only vault write is reported by the filesystem, which the
			// interpreter passes straight out; the script has already stopped at that point.
			const message = error instanceof Error ? error.message : String(error);
			const output = `bash: ${message}\n`;
			return {
				text: `Exit code: ${REFUSED}\n${output}`,
				script: { output, truncated: false, exit_code: REFUSED, wall_time_seconds: wall() },
			};
		} finally {
			await this.closeSnapshots();
		}
		if (signal?.aborted) throw new Error(STOPPED);
		const said = terminalText(`${result.stdout ?? ''}${result.stderr ?? ''}`);
		// rm -f and `|| true` swallow a refused change; say it, so it is not taken for done.
		const unsaid = this.filesystem().refusals.filter((r) => !said.includes(r));
		const output = said + unsaid.map((r) => `bash: not changed: ${r}\n`).join('');
		const head = result.exitCode === 0 ? '' : `Exit code: ${result.exitCode}\n`;
		const fitted = await this.fit(output);
		return {
			text: head + fitted.text,
			script: {
				...(await this.forScript(output, fitted.path)),
				exit_code: result.exitCode,
				wall_time_seconds: wall(),
			},
		};
	}

	/**
	 * The output as a script gets it: whole up to SCRIPT_OUTPUT_MAX characters, else its first and
	 * last halves around a marker, with where the whole of it is.
	 */
	private async forScript(
		output: string,
		saved?: string,
	): Promise<
		Pick<BashScriptResult, 'output' | 'truncated' | 'full_output_path' | 'full_output_error'>
	> {
		if (output.length <= SCRIPT_OUTPUT_MAX) return { output, truncated: false };
		const half = SCRIPT_OUTPUT_MAX / 2;
		const left = output.length - 2 * half;
		const kept = `${output.slice(0, half)}\n[${left} characters left out here]\n${output.slice(-half)}`;
		let path = saved;
		let error: string | undefined;
		if (!path) {
			path = `/tmp/bash-${++this.saved}.out`;
			try {
				await this.filesystem().writeFile(path, output);
			} catch (e) {
				path = undefined;
				error = e instanceof Error ? e.message : String(e);
			}
		}
		return {
			output: kept,
			truncated: true,
			...(path ? { full_output_path: path } : {}),
			...(error ? { full_output_error: error } : {}),
		};
	}

	/**
	 * A long output keeps its start and its end, cut at line breaks: a table or a header is at the
	 * start and an error at the end, and which one was wanted is not known here (LIB-FEAT-302).
	 * The whole of it is parked in /tmp.
	 */
	private async fit(output: string): Promise<{ text: string; path?: string }> {
		const limit = Math.max(1000, this.deps.resultLimit() - 300);
		if (output.length <= limit) return { text: output };
		const path = `/tmp/bash-${++this.saved}.out`;
		let written = true;
		try {
			await this.filesystem().writeFile(path, output);
		} catch {
			// Saving is a convenience; a failure here must not lose the parts we can still show.
			written = false;
		}
		const half = Math.floor(limit / 2);
		let head = cutAt(output, half);
		const lastBreak = head.lastIndexOf('\n');
		if (lastBreak > half / 2) head = head.slice(0, lastBreak + 1);
		let tail = output.slice(output.length - half);
		const firstBreak = tail.indexOf('\n');
		if (firstBreak >= 0 && firstBreak < half / 2) tail = tail.slice(firstBreak + 1);
		const left = output.length - head.length - tail.length;
		return {
			text: `${head}${head.endsWith('\n') ? '' : '\n'}[${left} characters left out here; the whole output is in ${path}: read it with the read tool, or with head, grep or sed]\n${tail}`,
			...(written ? { path } : {}),
		};
	}

	/**
	 * Writes a scratch file under /tmp, numbered as the shell's own long outputs are and marked with
	 * this opening of the conversation, so read and the shell open it: a codemode script's long
	 * output or image. Returns its path.
	 */
	async saveScratch(
		prefix: string,
		extension: string,
		data: string | Uint8Array,
		marks?: string,
	): Promise<string> {
		const path = `/tmp/${prefix}-${this.opening}-${++this.saved}${extension}`;
		await this.filesystem().writeFile(path, data);
		if (marks) this.marks.set(normalizeShellPath(path), marks);
		return path;
	}

	/**
	 * The untrusted lines of a scratch file saved with them, which read puts before what it opens
	 * of the file, at any offset.
	 */
	marksOf(path: string): string | undefined {
		// The shell reads /tmp//x and /tmp/./x as /tmp/x.
		return this.marks.get(normalizeShellPath(path.trim()));
	}

	/** A scratch file's bytes, for the read tool; null when there is no file at that path. */
	async scratch(path: string): Promise<Uint8Array | null> {
		const fs = this.filesystem();
		return (await fs.exists(path)) && (await fs.stat(path)).isFile
			? await fs.readFileBuffer(path)
			: null;
	}
}

export function createShellTool(session: ShellSession): AgentTool {
	return tool({
		name: 'bash',
		label: 'Shell',
		description: DESCRIPTION,
		parameters: Type.Object({
			command: Type.String({ minLength: 1, description: 'The shell command to run.' }),
			timeout: Type.Optional(
				Type.Integer({
					minimum: 1,
					maximum: 300,
					description: 'Seconds to allow. Default 30.',
				}),
			),
		}),
		outputSchema: BASH_OUTPUT_SCHEMA,
		executionMode: 'sequential',
		execute: async (callId, params, signal) => {
			throwIfAborted(signal);
			// Plain text: as a JSON string every line break and quote came escaped, and that longer
			// text could pass the limit fit() had already met, so the tail it kept was cut off.
			const { text, script } = await session.exec(
				callId,
				params.command,
				params.timeout ?? 30,
				signal,
			);
			return {
				content: [{ type: 'text', text }],
				details: undefined,
				structuredContent: script as unknown as Record<string, never>,
			};
		},
	});
}

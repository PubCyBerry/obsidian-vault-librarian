import type { AgentTool, AgentToolCallOutcome } from '@earendil-works/pi-agent-core';
import type { NestedToolCallRecord } from '@earendil-works/pi-ai';
import type {
	CodemodeRemote,
	CodemodeRemoteMessage,
	CodemodeRemoteReply,
	CodemodeRemoteRequest,
} from '@earendil-works/pi-codemode/portable';
import { Type } from 'typebox';
import { cutAt, throwIfAborted, tool } from './registry';

export const CODEMODE_NAME = 'codemode';

/**
 * How long a script may compute in all, by the clock, not counting the time it waits for its tool
 * calls (an approval among them). Past it the script's worker is ended, whatever it is doing.
 */
const COMPUTE_LIMIT_MS = 10_000;
/** How long a script's worker may take to start: to load its script and compile QuickJS. */
const START_LIMIT_MS = 30_000;
const MEMORY_LIMIT_BYTES = 64 * 1024 * 1024;
/** A loop that only calls tools computes next to nothing; this ends it. */
const MAX_CALLS = 1000;
/** Arguments longer than this as JSON stay out of the session's record of a script's calls. */
const RECORDED_ARGS_MAX = 2000;

/**
 * Pi's `CODEMODE_DESCRIPTION` (pi-codemode 1.10.0, MIT) without what scripts here do not have yet:
 * `api()`, `image()`, `store()`/`load()` and the options line. Pi leaves the rest to its
 * docs/codemode.md, which the model here cannot read, so the last paragraph says it.
 */
const DESCRIPTION = `Run JavaScript in a sandbox: the input is the raw body of an async function (not JSON, no code fence). Tools are \`await tools.<name>(args)\`: the tools you are offered, with \`_\` for each character of a name that is not valid in an identifier. Calls resolve to the text a direct call returns (\`JSON.parse\` it when it is JSON) and reject on failure with an Error that carries the tool's error text. Only what you \`return\` or \`text()\` comes back, so filter, join and count inside the script.
Also: \`console.log()\`, \`exit()\`, \`ALL_TOOLS\` (every tool scripts can call, as \`{ name, description }\`).
No network, files, timers or modules: a script reaches the outside world only through tools. Each call is allowed, asked about or blocked as a direct call is, and calls made before a failure are not undone. A script makes at most ${MAX_CALLS} calls and computes for ${COMPUTE_LIMIT_MS / 1000} seconds in all, not counting the time it waits for its calls.`;

/**
 * What Pi's codemode tool adds to the system prompt (`codemodeToolSystemPromptContribution` of
 * pi-coding-agent 1.10.0, MIT), word for word: its line among the tools, and the rule on when to
 * use it.
 */
export const CODEMODE_PROMPT = {
	snippet: 'Run JavaScript that calls other tools',
	guidelines: [
		'Use codemode to batch independent tool calls (Promise.allSettled), chain them, or filter large output, instead of many separate calls.',
	],
} as const;

/**
 * The body of the `<codemode>` section of an agent's system prompt, which follows the Custom
 * system prompt, or an agent's own, whatever it says; empty when `codemode` is not among `tools`,
 * the agent's tool list (blocked, or deferred and not found yet). Pi puts the snippet with the
 * other tools and the guideline with the rules of its default prompt, and lists in this section
 * the tools scripts can call that the model is not offered; every tool a script can call here is
 * one the model is offered.
 */
export function codemodeSection(tools: readonly { name: string }[]): string {
	if (!tools.some((t) => t.name === CODEMODE_NAME)) return '';
	return [
		`- ${CODEMODE_NAME}: ${CODEMODE_PROMPT.snippet}`,
		...CODEMODE_PROMPT.guidelines.map((g) => `- ${g}`),
	].join('\n');
}

export interface ScriptHost {
	/** The tools a script may call: the other tools of the agent that runs it. */
	tools: readonly AgentTool[];
	/** One call from the script, through that agent's permission and approval. */
	call(
		id: string,
		name: string,
		args: unknown,
		signal?: AbortSignal,
	): Promise<AgentToolCallOutcome>;
}

/** What the tool needs of the thread a script runs on: a Web Worker, or what stands in for one. */
export interface ScriptWorker {
	postMessage(message: ToScriptWorker): void;
	onmessage: ((event: { data: FromScriptWorker }) => void) | null;
	onerror: ((event: { message?: string }) => void) | null;
	terminate(): void;
}

export type ToScriptWorker =
	| { type: 'execute'; request: CodemodeRemoteRequest }
	| { type: 'reply'; id: number; reply: CodemodeRemoteReply };

export type FromScriptWorker =
	/** QuickJS is compiled and the script starts. */
	| { type: 'ready' }
	/** What the script printed, and at most one tool call, which the reply answers. */
	| { type: 'exchange'; id: number; messages: CodemodeRemoteMessage[] }
	/** The script has run as far as one reply takes it; one of these answers every reply. */
	| { type: 'idle' }
	| { type: 'done' }
	| { type: 'failed'; message: string };

/**
 * One script on one worker, as pi-codemode's remote: the worker runs the VM and this thread the
 * tools. A clock ends the worker when it has not started within `startMs`, and when the script
 * has computed for `computeMs` in all. The script computes from `ready` to the worker's first
 * message, and from each reply to the `idle` that answers it: a call that is out, waiting for its
 * tool or for an approval, stops no clock by itself, so a script that computes on beside it is
 * still counted.
 */
function remoteOn(
	worker: ScriptWorker,
	limits: { startMs: number; computeMs: number },
	onLimit: (limit: 'start' | 'compute') => void,
) {
	/** The stretches of computing under way. */
	let busy = 0;
	let first = false;
	let left = limits.computeMs;
	let since = 0;
	let timer: number | undefined;
	let starting: number | undefined;
	let ended = false;
	let fail: (error: Error) => void = () => {};
	const expire = (limit: 'start' | 'compute') => {
		onLimit(limit);
		worker.terminate();
		fail(new Error(limit === 'start' ? 'The worker did not start.' : 'Computed too long.'));
	};
	const pause = () => {
		if (timer === undefined) return;
		window.clearTimeout(timer);
		timer = undefined;
		left -= Date.now() - since;
	};
	const run = () => {
		if (ended || timer !== undefined || busy === 0) return;
		since = Date.now();
		timer = window.setTimeout(() => {
			timer = undefined;
			expire('compute');
		}, left);
	};
	const rest = () => {
		if (--busy === 0) pause();
	};
	const remote: CodemodeRemote = {
		execute: (request, exchange) =>
			new Promise<void>((resolve, reject) => {
				fail = reject;
				worker.onerror = (event) =>
					reject(new Error(event.message || 'The worker failed.'));
				worker.onmessage = ({ data }) => {
					window.clearTimeout(starting);
					if (data.type === 'ready') {
						busy = 1;
						first = true;
						run();
						return;
					}
					if (data.type === 'idle') {
						rest();
						return;
					}
					// The worker's messages leave it when the script waits: its first stretch is over.
					if (first) rest();
					first = false;
					if (data.type === 'done') resolve();
					else if (data.type === 'failed') reject(new Error(data.message));
					else
						void exchange(data.messages).then((reply) => {
							worker.postMessage({ type: 'reply', id: data.id, reply });
							busy++;
							run();
						});
				};
				worker.postMessage({ type: 'execute', request });
				starting = window.setTimeout(() => expire('start'), limits.startMs);
			}),
	};
	return {
		remote,
		end: () => {
			ended = true;
			window.clearTimeout(starting);
			pause();
			worker.terminate();
		},
	};
}

/**
 * Model-written code, run in a QuickJS VM compiled to WebAssembly, on a worker thread: it has no
 * way out but the tools it is given, each of those calls is judged as the model's own call would
 * be, and the app goes on while it computes (LIB-FEAT-333). `host` is asked once per script, for
 * the agent that made the call.
 */
export function createCodemodeTool(deps: {
	host: (toolCallId: string) => ScriptHost;
	/** A new worker for one script; it throws where there is none to have. */
	spawn: () => Promise<ScriptWorker>;
	/**
	 * The line a tool puts before what it returns when that comes from outside, as an MCP tool
	 * does: taken off for the script, which parses the rest, and put before the script's result.
	 */
	untrusted?: (toolName: string) => string | null;
	computeLimitMs?: number;
	startLimitMs?: number;
}): AgentTool {
	return tool({
		name: CODEMODE_NAME,
		label: 'Script',
		description: DESCRIPTION,
		parameters: Type.Object({
			code: Type.String({ minLength: 1, description: 'Raw JavaScript source.' }),
		}),
		// A script may write, and the order of what it does matters as a write's does.
		executionMode: 'sequential',
		execute: async (callId, params, signal) => {
			throwIfAborted(signal);
			const host = deps.host(callId);
			const calls: NestedToolCallRecord[] = [];
			const marks = new Set<string>();
			// One call at a time, as Pi runs a batch with a sequential tool in it: a script's
			// Promise.all must not run two changes side by side.
			let turn: Promise<unknown> = Promise.resolve();
			const { RemoteCodemodeSandbox } = await import('@earendil-works/pi-codemode/portable');
			const computeMs = deps.computeLimitMs ?? COMPUTE_LIMIT_MS;
			const startMs = deps.startLimitMs ?? START_LIMIT_MS;
			let limit: 'start' | 'compute' | undefined;
			const thread = remoteOn(await deps.spawn(), { startMs, computeMs }, (reached) => {
				limit = reached;
			});
			let sandbox: { close(): Promise<void> } | undefined;
			// From here on the worker is ended whatever happens.
			try {
				// Stop ends the thread at once; the VM hears nothing while it computes.
				signal?.addEventListener('abort', thread.end, { once: true });
				const running = new RemoteCodemodeSandbox({
					remote: () => thread.remote,
					memoryLimitBytes: MEMORY_LIMIT_BYTES,
					// A call may wait for the user's approval for as long as a direct call may.
					timeoutMs: Infinity,
					tools: host.tools.map((t) => ({
						name: t.name,
						description: t.description,
						execute: async (args, context) => {
							if (calls.length >= MAX_CALLS)
								throw new Error(`A script makes at most ${MAX_CALLS} tool calls.`);
							const json = JSON.stringify(args ?? {});
							const record: NestedToolCallRecord = {
								id: `${callId}:${calls.length + 1}`,
								name: t.name,
								...(json.length <= RECORDED_ARGS_MAX
									? {
											arguments: JSON.parse(
												json,
											) as NestedToolCallRecord['arguments'],
										}
									: { argumentsBytes: new TextEncoder().encode(json).length }),
								status: 'unfinished',
							};
							calls.push(record);
							const mark = deps.untrusted?.(t.name);
							if (mark) marks.add(mark);
							const result = turn.then(async () => {
								const started = Date.now();
								const outcome = await host.call(
									record.id,
									t.name,
									args,
									context.signal,
								);
								record.durationMs = Date.now() - started;
								let text = outcome.result.content
									.map((c) => (c.type === 'text' ? c.text : ''))
									.join('');
								record.status = outcome.isError ? 'error' : 'ok';
								if (outcome.isError) {
									record.error = cutAt(text, 200);
									throw new Error(text || `${t.name} failed`);
								}
								if (mark && text.startsWith(mark)) text = text.slice(mark.length);
								return text;
							});
							turn = result.catch(() => {});
							return result;
						},
					})),
				});
				sandbox = running;
				const result = await running.execute(params.code, { signal });
				// Stopped: what the script had called stays with the result, for the session's record.
				if (!result.ok && result.error.kind === 'aborted')
					return {
						content: [{ type: 'text', text: 'Operation aborted' }],
						details: { nestedCalls: calls },
						isError: true,
					};
				const out = result.output.flatMap((o) => (o.type === 'text' ? [o.text] : []));
				if (limit === 'start')
					out.push(
						`Script not run: its sandbox did not start within ${startMs / 1000} s.`,
					);
				else if (limit === 'compute')
					out.push(
						`Script stopped: it computed for more than ${computeMs / 1000} s in all, the time it waited for its calls not counted. Do less in one script.`,
					);
				else if (!result.ok)
					out.push(`Script failed: ${result.error.stack ?? result.error.message}`);
				else if (result.value !== undefined)
					out.push(
						typeof result.value === 'string'
							? result.value
							: JSON.stringify(result.value),
					);
				return {
					content: [
						{
							type: 'text',
							text:
								[...marks].join('') +
								(out.join('\n') || 'The script gave no output.'),
						},
					],
					// Kept with the result in the session, for the chat to list (not sent to the model).
					details: { nestedCalls: calls },
					isError: !result.ok,
				};
			} finally {
				signal?.removeEventListener('abort', thread.end);
				thread.end();
				await sandbox?.close();
			}
		},
	});
}

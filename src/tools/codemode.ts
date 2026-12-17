import type { AgentTool, AgentToolCallOutcome } from '@earendil-works/pi-agent-core';
import type { NestedToolCallRecord } from '@earendil-works/pi-ai';
import type { DiscoveryCatalog, DiscoveryNamespace } from '@earendil-works/pi-codemode/discovery';
import type {
	CodemodeRemote,
	CodemodeRemoteMessage,
	CodemodeRemoteReply,
	CodemodeRemoteRequest,
} from '@earendil-works/pi-codemode/portable';
import { Platform } from 'obsidian';
import { Type } from 'typebox';
import type { SaveScratch, ScriptFailure, ScriptItem } from './codemode-output';
import { cutAt, throwIfAborted, tool } from './registry';

export const CODEMODE_NAME = 'codemode';

/**
 * How long a script may compute in all, by the clock, not counting the time it waits for its tool
 * calls (an approval among them). Past it the script's worker is ended, whatever it is doing.
 */
const COMPUTE_LIMIT_MS = 10_000;
/** How long a script's worker may take to start: to load its script and compile QuickJS. */
const START_LIMIT_MS = 30_000;
/**
 * Heap of a script's VM. Pi's 256 MiB on a computer; a phone keeps 64 MiB, since two scripts at
 * that size beside the app's own memory can get the web view killed.
 */
const MEMORY_LIMIT_BYTES = (Platform.isMobile ? 64 : 256) * 1024 * 1024;
/**
 * Scripts that run at once, in every conversation and agent together, as in Pi: a third waits for
 * one to end.
 */
const MAX_WORKERS = 2;
/** How long a script waits for a free worker before it fails without running. */
const WORKER_WAIT_MS = 60_000;
/** Room in a result for its header and the truncation notes. */
const RESULT_NOTES_CHARS = 400;
/** Room for the line with the path of each image, `[Image saved to /tmp/… (image/png, 12.3KB)]`. */
const IMAGE_NOTE_CHARS = 100;
/** What a tool without an output schema resolves to in a script: its text. */
const TEXT_OUTPUT_SCHEMA = { type: 'string' };
/** A loop that only calls tools computes next to nothing; this ends it. */
const MAX_CALLS = 1000;
/** Arguments longer than this as JSON stay out of the session's record of a script's calls. */
const RECORDED_ARGS_MAX = 2000;

/**
 * Pi's `CODEMODE_DESCRIPTION` (pi-codemode 1.10.0, MIT), with the tools a script cannot call named,
 * how a name with a `-` is written, and the `JSON.parse` hint for the tools here that return JSON
 * as text. Pi points to its docs/codemode.md for the rest, which the model here cannot read, so
 * the last line says what it needs of it.
 */
const DESCRIPTION = `Run JavaScript in a sandbox: the input is the raw body of an async function (not JSON, no code fence). Tools are \`await tools.<name>(args)\`: the tools you are offered except ${CODEMODE_NAME} and spawn_agent, and the tools and namespaces in the \`codemode\` section, with \`_\` for each character of a name that is not valid in an identifier. Calls resolve to JSON values, or text for tools without an output type (\`JSON.parse\` it when it is JSON), and reject on failure, unless a tool with an output type resolves with a value reporting it (check its fields). Only what you \`return\` or \`text()\` comes back, so filter, join and count inside the script.
Before first use, \`return await api(...)\` shows APIs: a namespace (signatures, or its tool names when it is large), tools by name (with their whole documentation), or \`{ query: "what you want to do", namespace? }\` to search. Ask for everything you need in one call; "…" marks text cut short.
Also: \`console.log()\`, \`image(dataUrlOrImageBlock)\`, \`exit()\`, \`store(key, value)\`/\`load(key)\` across calls, an optional first line \`// @options: {"max_output_tokens": 10000, "timeout_ms": 60000}\`.
No network, files, timers or modules: a script reaches the outside world only through tools. Each call is allowed, asked about or blocked as a direct call is, and calls made before a failure are not undone. A script makes at most ${MAX_CALLS} calls and computes for ${COMPUTE_LIMIT_MS / 1000} seconds in all, not counting the time it waits for its calls. Output past the tool result limit is cut to its start and end, and the whole of it is saved under /tmp for read.`;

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

/** What a tool is to a script and to the codemode section: Pi's `toCodemodeDeclaration`. */
export function scriptDeclaration(t: AgentTool) {
	return {
		name: t.name,
		description: t.description,
		inputSchema: t.parameters as Record<string, unknown>,
		outputSchema: (t.outputSchema ?? TEXT_OUTPUT_SCHEMA) as Record<string, unknown>,
	};
}

/** How long a call, or a lookup, waits for the tools of a namespace that is connecting (Pi). */
const PENDING_WAIT_MS = 60_000;
/** Tools of its namespace a missing tool's error lists (Pi). */
const MISSING_TOOL_LIST = 10;

/** An MCP server still connecting, whose tools a script may call before they are there. */
export interface PendingNamespace {
	namespace: DiscoveryNamespace;
	/** Resolves once its tools are there; rejects with why they will not come. */
	ready(signal: AbortSignal): Promise<void>;
}

export interface ScriptHost {
	/**
	 * The tools a script may call: the other tools of the agent that runs it, declared to the
	 * model or not.
	 */
	tools: readonly AgentTool[];
	/** The tools as they are now, with those of a server that connected since the script began. */
	current?(): readonly AgentTool[];
	/** Servers connecting when the script began: a call of one of their tools waits for them. */
	pending?: readonly PendingNamespace[];
	/**
	 * What `load()` reads: the values the agent's earlier scripts stored, on the conversation's
	 * path as it is now (a rewind takes back what the scripts after it stored).
	 */
	store?(): Readonly<Record<string, unknown>>;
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
 * The workers scripts run on, shared by every conversation and agent, as Pi's: a script waits in
 * arrival order while all are taken, until its signal aborts or `timeoutMs` passes.
 */
export class WorkerSlots {
	private active = 0;
	private readonly waiting: (() => void)[] = [];

	constructor(readonly max: number) {}

	reserve(
		signal: AbortSignal | undefined,
		timeoutMs: number,
	): Promise<'reserved' | 'aborted' | 'timeout'> {
		if (signal?.aborted) return Promise.resolve('aborted');
		return new Promise((resolve) => {
			let timer: number | undefined;
			const settle = (outcome: 'reserved' | 'aborted' | 'timeout') => {
				window.clearTimeout(timer);
				signal?.removeEventListener('abort', onAbort);
				const index = this.waiting.indexOf(grant);
				if (index >= 0) this.waiting.splice(index, 1);
				resolve(outcome);
			};
			const grant = () => settle('reserved');
			const onAbort = () => settle('aborted');
			if (Number.isFinite(timeoutMs))
				timer = window.setTimeout(() => settle('timeout'), timeoutMs);
			this.waiting.push(grant);
			signal?.addEventListener('abort', onAbort, { once: true });
			this.admit();
		});
	}

	release(): void {
		this.active--;
		this.admit();
	}

	private admit(): void {
		while (this.waiting.length > 0 && this.active < this.max) {
			this.active++;
			this.waiting.shift()?.();
		}
	}
}

const WORKERS = new WorkerSlots(MAX_WORKERS);

/** What a script's call of a tool resolves to, and its name in scripts: loaded with the first. */
let scriptCalls:
	| {
			describe: (name: string, schema: unknown) => string | undefined;
			id: (name: string) => string;
	  }
	| undefined;
const withCallLine = new WeakMap<AgentTool, AgentTool>();

/**
 * The tools as the model is offered them beside codemode: each one a script gets other than text
 * from (an output schema: bash, read, MCP tools) says what \`tools.<name>(args)\` resolves to, as
 * Pi's mode \`on\` does (\`describeScriptCall\`). Without codemode among them, the tools as they are;
 * pi-codemode's declarations load with the first list that has it.
 */
export async function withScriptOutputs(tools: AgentTool[]): Promise<AgentTool[]> {
	if (!tools.some((t) => t.name === CODEMODE_NAME)) return tools;
	if (!scriptCalls) {
		const [{ describeToolOutput }, { toCodemodeIdentifier }] = await Promise.all([
			import('@earendil-works/pi-codemode/declarations'),
			import('@earendil-works/pi-codemode/names'),
		]);
		scriptCalls = {
			describe: (name, schema) => describeToolOutput(name, schema as never),
			id: toCodemodeIdentifier,
		};
	}
	const { describe, id } = scriptCalls;
	return tools.map((t) => {
		if (t.name === CODEMODE_NAME || !t.outputSchema) return t;
		let offered = withCallLine.get(t);
		if (!offered) {
			const output = describe(t.name, t.outputSchema);
			offered = output
				? {
						...t,
						description: `${t.description.trim()}\n\nCodemode: \`tools.${id(t.name)}(args)\` resolves to ${output}.`,
					}
				: t;
			withCallLine.set(t, offered);
		}
		return offered;
	});
}

/** What a script's result keeps beside its text, for the session's record. */
export interface ScriptDetails {
	nestedCalls: NestedToolCallRecord[];
	/** The keys a successful script changed with `store()`. */
	store?: { set: Record<string, unknown>; delete: string[] };
	/** The images it showed, saved under /tmp. */
	images?: string[];
	/** The whole of an output cut to the budget. */
	fullOutputPath?: string;
}

/**
 * Model-written code, run in a QuickJS VM compiled to WebAssembly, on a worker thread: it has no
 * way out but the tools it is given, each of those calls is judged as the model's own call would
 * be, and the app goes on while it computes (LIB-FEAT-333). `host` is asked once per script, for
 * the agent that made the call. Scripts, their globals and their results follow Pi's codemode
 * (pi-coding-agent 1.10.0, docs/codemode.md); where they differ, the description says so.
 */
export function createCodemodeTool(deps: {
	host: (toolCallId: string) => ScriptHost;
	/** A new worker for one script; it throws where there is none to have. */
	spawn: () => Promise<ScriptWorker>;
	/**
	 * The line a tool puts before what it returns when that comes from outside, as an MCP tool
	 * does, or read for a scratch file that holds such content: taken off for the script, which
	 * parses the rest, and put before the script's result.
	 */
	untrusted?: (toolName: string, args: unknown) => string | null;
	/** The namespace a tool belongs to, for `api()`: an MCP server's tools are under its id. */
	namespaceOf?: (toolName: string) => DiscoveryNamespace | undefined;
	/** Saves a long output or an image under the shell's /tmp, which read opens. */
	save?: SaveScratch;
	/** Characters one result may take before the controller cuts it. */
	resultChars?: () => number;
	computeLimitMs?: number;
	startLimitMs?: number;
	workers?: WorkerSlots;
	workerWaitMs?: number;
	/** How long a call waits for a connecting server; Pi's minute by default. */
	pendingWaitMs?: number;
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
			// Asked before anything is awaited, while the call is still the agent's latest.
			const host = deps.host(callId);
			const started = Date.now();
			const wall = () => ((Date.now() - started) / 1000).toFixed(1);
			const [portable, source, discovery, declarations, out] = await Promise.all([
				import('@earendil-works/pi-codemode/portable'),
				import('@earendil-works/pi-codemode/source'),
				import('@earendil-works/pi-codemode/discovery'),
				import('@earendil-works/pi-codemode/declarations'),
				import('./codemode-output'),
			]);
			// An options line that does not parse fails the call, as in Pi.
			const { code, options } = source.parseCodemodeSource(params.code);
			const calls: NestedToolCallRecord[] = [];
			const details: ScriptDetails = { nestedCalls: calls };
			const marks = new Set<string>();
			const stopped = () => ({
				content: [{ type: 'text' as const, text: 'Operation aborted' }],
				details,
				isError: true,
			});

			// The wait for a worker counts toward the script's deadline.
			const deadline = options.timeoutMs ?? Number.POSITIVE_INFINITY;
			const workers = deps.workers ?? WORKERS;
			const waitMs = deps.workerWaitMs ?? WORKER_WAIT_MS;
			const admission = await workers.reserve(signal, Math.min(deadline, waitMs));
			if (admission === 'aborted') return stopped();
			if (admission === 'timeout') {
				const error =
					deadline <= waitMs
						? `Script timed out: Execution timed out after ${deadline} ms while waiting for a free codemode worker`
						: `No codemode worker became free within ${waitMs / 1000} seconds. All ${workers.max} workers, shared by every conversation, are held by other scripts. Retry after they finish.`;
				return {
					content: [
						{
							type: 'text',
							text: `Script failed\nWall time ${wall()} seconds\nOutput:\n`,
						},
						{
							type: 'text',
							text: `Script error:\n${error}\n\nThe script did not start.`,
						},
					],
					details,
					isError: true,
				};
			}
			const waited = Date.now() - started;

			// Servers connecting when the script began, each with how it stopped connecting once it has.
			const ended = new AbortController();
			const pending = (host.pending ?? []).map((entry) => {
				const state: { outcome?: { ok: true } | { ok: false; reason: string } } = {};
				const ready = entry.ready(ended.signal).then(
					() => {
						state.outcome = { ok: true };
					},
					(error: unknown) => {
						state.outcome = {
							ok: false,
							reason: error instanceof Error ? error.message : String(error),
						};
					},
				);
				return { namespace: entry.namespace, ready, state };
			});
			const pendingNames = pending.map((p) => p.namespace.name);
			const under = (namespace: string) =>
				(host.current?.() ?? host.tools).filter((t) => t.name.startsWith(`${namespace}__`));
			/** Waits until each of `entries` stopped connecting, a minute at most, or `on` aborts. */
			const waitFor = async (entries: typeof pending, on: AbortSignal) => {
				if (entries.length === 0) return;
				let timer: number | undefined;
				let onAbort = () => {};
				try {
					await Promise.race([
						Promise.all(entries.map((e) => e.ready)),
						new Promise<void>((resolve) => {
							timer = window.setTimeout(
								resolve,
								deps.pendingWaitMs ?? PENDING_WAIT_MS,
							);
						}),
						new Promise<void>((_resolve, reject) => {
							onAbort = () =>
								reject(new Error('The script ended before this call ran.'));
							if (on.aborted) onAbort();
							on.addEventListener('abort', onAbort, { once: true });
						}),
					]);
				} finally {
					window.clearTimeout(timer);
					on.removeEventListener('abort', onAbort);
				}
			};
			/** Why a call of a connecting server's tool cannot run, in Pi's words. */
			const unavailable = (name: string, entry: (typeof pending)[number]) => {
				const namespace = entry.namespace.name;
				const outcome = entry.state.outcome;
				const why =
					outcome === undefined
						? `${namespace} is still connecting after a minute`
						: !outcome.ok
							? `${namespace} failed to connect: ${outcome.reason}`
							: undefined;
				if (why) return `Tool "${name}" is not available: ${why}`;
				const names = under(namespace).map((t) => t.name);
				if (names.length === 0)
					return `Tool "${name}" is not available: ${namespace} has no tools`;
				const listed =
					names.slice(0, MISSING_TOOL_LIST).join(', ') +
					(names.length > MISSING_TOOL_LIST ? ', ...' : '');
				return `Tool "${name}" is not available: ${namespace} has no such tool. Its tools: ${listed}`;
			};

			// Built on the first lookup, so a script that looks nothing up does not pay for it, and
			// again once a connecting server is there, with its tools.
			let catalog: { built: DiscoveryCatalog; settled: number } | undefined;
			const settled = () => pending.filter((p) => p.state.outcome).length;
			const catalogOf = (): DiscoveryCatalog => {
				const now = settled();
				if (catalog?.settled === now) return catalog.built;
				const namespaces = new Map<string, DiscoveryNamespace>();
				const known = new Set(host.tools.map((t) => t.name));
				const arrived = pendingNames.flatMap(under).filter((t) => !known.has(t.name));
				const tools = [...host.tools, ...arrived].map((t) => {
					const namespace = deps.namespaceOf?.(t.name);
					if (namespace && !namespaces.has(namespace.name))
						namespaces.set(namespace.name, namespace);
					return { ...scriptDeclaration(t), namespace: namespace?.name };
				});
				for (const p of pending)
					if (!p.state.outcome)
						namespaces.set(p.namespace.name, {
							...(namespaces.get(p.namespace.name) ?? p.namespace),
							pending: true,
						});
				catalog = { built: { tools, namespaces: [...namespaces.values()] }, settled: now };
				return catalog.built;
			};

			/** The session's record of one call, made when the script makes it. */
			const recordOf = (name: string, args: unknown): NestedToolCallRecord => {
				if (calls.length >= MAX_CALLS)
					throw new Error(`A script makes at most ${MAX_CALLS} tool calls.`);
				const json = JSON.stringify(args ?? {});
				const record: NestedToolCallRecord = {
					id: `${callId}:${calls.length + 1}`,
					name,
					...(json.length <= RECORDED_ARGS_MAX
						? { arguments: JSON.parse(json) as NestedToolCallRecord['arguments'] }
						: { argumentsBytes: new TextEncoder().encode(json).length }),
					status: 'unfinished',
				};
				calls.push(record);
				return record;
			};
			// One call at a time, as Pi runs a batch with a sequential tool in it: a script's
			// Promise.all must not run two changes side by side.
			let turn: Promise<unknown> = Promise.resolve();
			const run = (
				t: AgentTool,
				record: NestedToolCallRecord,
				args: unknown,
				on: AbortSignal,
			): Promise<unknown> => {
				const mark = deps.untrusted?.(t.name, args);
				if (mark) marks.add(mark);
				const result = turn.then(async () => {
					// The script ended while this call waited its turn: it does not run.
					if (on.aborted) throw new Error('The script ended before this call ran.');
					const started = Date.now();
					const outcome = await host.call(record.id, t.name, args, on);
					record.durationMs = Date.now() - started;
					let text = outcome.result.content
						.map((c) => (c.type === 'text' ? c.text : ''))
						.join('\n');
					record.status = outcome.isError ? 'error' : 'ok';
					if (outcome.isError) record.error = cutAt(text, 200);
					// A tool with an output schema resolves to its structured result, also to one
					// that reports a failure (an MCP result with isError).
					if (t.outputSchema && outcome.result.structuredContent !== undefined)
						return outcome.result.structuredContent;
					if (outcome.isError) throw new Error(text || `Tool "${t.name}" failed`);
					if (mark && text.startsWith(mark)) text = text.slice(mark.length);
					return text;
				});
				turn = result.catch(() => {});
				return result;
			};

			const computeMs = deps.computeLimitMs ?? COMPUTE_LIMIT_MS;
			const startMs = deps.startLimitMs ?? START_LIMIT_MS;
			let limit: 'start' | 'compute' | undefined;
			let thread: ReturnType<typeof remoteOn> | undefined;
			let sandbox: { close(): Promise<void> } | undefined;
			let result: Awaited<
				ReturnType<InstanceType<typeof portable.RemoteCodemodeSandbox>['execute']>
			>;
			// From here on the worker is ended, and its slot given back, whatever happens.
			try {
				thread = remoteOn(await deps.spawn(), { startMs, computeMs }, (reached) => {
					limit = reached;
				});
				const running = thread;
				// Stop ends the thread at once; the VM hears nothing while it computes.
				signal?.addEventListener('abort', running.end, { once: true });
				const box = new portable.RemoteCodemodeSandbox({
					remote: () => running.remote,
					memoryLimitBytes: MEMORY_LIMIT_BYTES,
					// Without a deadline a call may wait for the user's approval as long as a direct call may.
					timeoutMs: Number.isFinite(deadline)
						? Math.max(1, Math.round(deadline - waited))
						: Number.POSITIVE_INFINITY,
					tools: host.tools.map((t) => ({
						name: t.name,
						// ALL_TOOLS carries each tool's declaration, as Pi's does.
						description: declarations.renderToolSample(scriptDeclaration(t)),
						execute: (args, context) =>
							run(t, recordOf(t.name, args), args, context.signal),
					})),
					globals: discovery.DISCOVERY_GLOBALS.map((name) => ({
						name,
						spread: true,
						// A lookup that names a connecting server waits for it first, as in Pi.
						execute: async (args: unknown, context: { signal: AbortSignal }) => {
							const named = discovery
								.namedNamespaces(catalogOf(), name, args as unknown[])
								.flatMap((n) => (n.pending ? [n.name] : []));
							await waitFor(
								pending.filter((p) => named.includes(p.namespace.name)),
								context.signal,
							);
							return discovery.discover(catalogOf(), name, args as unknown[]);
						},
					})),
				});
				sandbox = box;
				result = await box.execute(code, {
					signal,
					store: host.store?.() ?? {},
					pendingNamespaces: pendingNames,
					// A call of a connecting server's tool waits for it, then runs the tool its name
					// names there, or fails saying why it cannot.
					executePending: async (name, args, context) => {
						const record = recordOf(name, args);
						const entry = pending.find(
							(p) =>
								p.namespace.name ===
								portable.pendingNamespaceOf(name, pendingNames),
						)!;
						let found: AgentTool | undefined;
						try {
							await waitFor([entry], context.signal);
							found = portable.findToolNamed(under(entry.namespace.name), name);
							if (!found) throw new Error(unavailable(name, entry));
						} catch (error) {
							record.status = 'error';
							record.error = cutAt(
								error instanceof Error ? error.message : String(error),
								200,
							);
							throw error;
						}
						record.name = found.name;
						return run(found, record, args, context.signal);
					},
				});
			} finally {
				ended.abort();
				if (thread) {
					signal?.removeEventListener('abort', thread.end);
					thread.end();
				}
				workers.release();
				await sandbox?.close();
			}
			// Stopped: what the script had called stays with the result, for the session's record.
			if (!result.ok && result.error.kind === 'aborted' && signal?.aborted) return stopped();

			let failure: ScriptFailure | undefined = result.ok ? undefined : result.error;
			if (limit === 'start')
				failure = {
					kind: 'sandbox',
					message: `its sandbox did not start within ${startMs / 1000} s.`,
				};
			else if (limit === 'compute')
				failure = {
					kind: 'timeout',
					message: `it computed for more than ${computeMs / 1000} s in all, not counting the time it waited for its calls. Do less in one script.`,
				};
			const output: ScriptItem[] = [...result.output];
			if (result.ok) {
				const { set, delete: deleted } = result.storeWrites;
				if (Object.keys(set).length > 0 || deleted.length > 0)
					details.store = { set, delete: deleted };
				// A returned value is appended like text().
				if (result.value !== undefined)
					output.push({ type: 'text', text: out.valueText(result.value) });
			}
			const items = out.formatOutput(output);
			if (failure)
				items.push({
					type: 'text',
					text: `Script error:\n${out.formatError(
						failure,
						calls.map((c) => ({
							name: c.name,
							status: c.status === 'unfinished' ? 'cancelled' : c.status,
						})),
					)}`,
				});
			const prefix = [...marks].join('');
			// The script's own budget, within what the controller lets one result take.
			const room =
				(deps.resultChars?.() ?? Number.POSITIVE_INFINITY) -
				prefix.length -
				RESULT_NOTES_CHARS -
				IMAGE_NOTE_CHARS * items.filter((item) => item.type === 'image').length;
			const budget = Math.min(
				(options.maxOutputTokens ?? out.DEFAULT_MAX_OUTPUT_TOKENS) * out.CHARS_PER_TOKEN,
				Math.max(1000, room),
			);
			const truncated = await out.truncateOutput(
				out.joinAdjacentText(items),
				budget,
				deps.save,
				prefix,
			);
			if (truncated.fullOutputPath) details.fullOutputPath = truncated.fullOutputPath;
			const images: string[] = [];
			const shown = out.joinAdjacentText(
				await out.saveImages(truncated.items, deps.save, images, prefix),
			);
			if (images.length > 0) details.images = images;
			const header = `${failure ? 'Script failed' : 'Script completed'}\nWall time ${wall()} seconds\nOutput:\n`;
			return {
				content: [{ type: 'text', text: prefix + header }, ...shown],
				// Kept with the result in the session, for the chat to list (not sent to the model).
				details,
				...(failure ? { isError: true } : {}),
			};
		},
	});
}

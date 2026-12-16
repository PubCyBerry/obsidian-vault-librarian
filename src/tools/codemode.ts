import type { AgentTool, AgentToolCallOutcome } from '@earendil-works/pi-agent-core';
import type { NestedToolCallRecord } from '@earendil-works/pi-ai';
import { Type } from 'typebox';
import { cutAt, throwIfAborted, tool } from './registry';

export const CODEMODE_NAME = 'codemode';

/**
 * A script computes on the app's own thread, so the app stands still while it does. QuickJS polls
 * about this often in a second of computing on a desktop, and a script is stopped there. Reading
 * 200 notes and filtering their lines takes under a twentieth of it.
 * shortcut: the limit is all that keeps a computing script from freezing the app; run the VM in a
 * Web Worker (RemoteCodemodeSandbox) if scripts need to compute for longer.
 */
const INTERRUPT_BUDGET = 20_000;
const MEMORY_LIMIT_BYTES = 64 * 1024 * 1024;
/** A loop that only calls tools never runs out of the budget above; this ends it. */
const MAX_CALLS = 1000;
/** Arguments longer than this as JSON stay out of the session's record of a script's calls. */
const RECORDED_ARGS_MAX = 2000;

const DESCRIPTION = `Run JavaScript that calls your other tools, for work that takes many calls or a result too long to read whole: loop over notes, filter, count, and return only what you need.

- \`code\` is the body of an async function: \`await\` and \`return\` work.
- \`await tools.<name>(args)\` calls a tool with the arguments of a direct call, and \`tools["<name>"]\` does for a name that is not an identifier. It resolves to the text a direct call returns (\`JSON.parse\` it when it is JSON) and throws when the call fails. \`ALL_TOOLS\` lists the names.
- \`text(value)\` and \`console.log\` add to the output; the returned value ends it.
- Nothing else exists: no network, files, timers or modules.
- Each call is allowed, asked about or blocked as a direct call is. A script makes at most ${MAX_CALLS} calls and may compute for about a second between them.`;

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

let quickjs: Promise<WebAssembly.Module> | undefined;
/** QuickJS from the bundle, compiled once and only when the first script runs (issue #100). */
function bundledWasm(): Promise<WebAssembly.Module> {
	quickjs ??= import('quickjs-wasi/quickjs.wasm').then((m) => WebAssembly.compile(m.default));
	return quickjs;
}

/**
 * Model-written code, run in a QuickJS VM compiled to WebAssembly: it has no way out but the
 * tools it is given, and each of those calls is judged as the model's own call would be
 * (LIB-FEAT-333). `host` is asked once per script, for the agent that made the call.
 */
export function createCodemodeTool(deps: {
	host: (toolCallId: string) => ScriptHost;
	/** The tests compile the file; a bundler's import of it is not theirs to make. */
	wasm?: () => Promise<WebAssembly.Module>;
}): AgentTool {
	return tool({
		name: CODEMODE_NAME,
		label: 'Script',
		description: DESCRIPTION,
		parameters: Type.Object({
			code: Type.String({ minLength: 1, description: 'The body of an async function.' }),
		}),
		// A script may write, and the order of what it does matters as a write's does.
		executionMode: 'sequential',
		execute: async (callId, params, signal) => {
			throwIfAborted(signal);
			const host = deps.host(callId);
			const calls: NestedToolCallRecord[] = [];
			const { InlineCodemodeSandbox } = await import('@earendil-works/pi-codemode/portable');
			const sandbox = new InlineCodemodeSandbox({
				wasm: (deps.wasm ?? bundledWasm)(),
				interruptBudget: INTERRUPT_BUDGET,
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
						const started = Date.now();
						const outcome = await host.call(record.id, t.name, args, context.signal);
						record.durationMs = Date.now() - started;
						const text = outcome.result.content
							.map((c) => (c.type === 'text' ? c.text : ''))
							.join('');
						record.status = outcome.isError ? 'error' : 'ok';
						if (!outcome.isError) return text;
						record.error = cutAt(text, 200);
						throw new Error(text || `${t.name} failed`);
					},
				})),
			});
			try {
				const result = await sandbox.execute(params.code, { signal });
				if (!result.ok && result.error.kind === 'aborted')
					throw new Error('Operation aborted');
				const out = result.output.flatMap((o) => (o.type === 'text' ? [o.text] : []));
				if (!result.ok)
					out.push(
						result.error.kind === 'timeout'
							? 'Script stopped: it computed for too long without calling a tool. Do less in one script.'
							: `Script failed: ${result.error.stack ?? result.error.message}`,
					);
				else if (result.value !== undefined)
					out.push(
						typeof result.value === 'string'
							? result.value
							: JSON.stringify(result.value),
					);
				return {
					content: [
						{ type: 'text', text: out.join('\n') || 'The script gave no output.' },
					],
					// Kept with the result in the session, for the chat to list (not sent to the model).
					details: { nestedCalls: calls },
					isError: !result.ok,
				};
			} finally {
				await sandbox.close();
			}
		},
	});
}

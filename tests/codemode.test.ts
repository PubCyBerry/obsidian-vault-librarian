import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { AgentTool, AgentToolCallOutcome } from '@earendil-works/pi-agent-core';
import { build } from 'esbuild';
import { describe, expect, it } from 'vitest';
import { createCodemodeTool } from '../src/tools/codemode';
import { browserPath, dumpDom } from './layout/browser';
import { quickjs } from './quickjs';

type Call = { id: string; name: string; args: unknown; signal?: AbortSignal };

/** The tool over tools that answer with what `answer` gives; every call is kept. */
function script(
	answer: (
		call: Call,
	) => Promise<{ text: string; isError?: boolean }> | { text: string; isError?: boolean } = (
		c,
	) => ({ text: JSON.stringify(c.args) }),
	names = ['read', 'write', 'srv__get-page'],
) {
	const made: Call[] = [];
	const tool = createCodemodeTool({
		wasm: quickjs,
		host: () => ({
			tools: names.map((name) => ({ name, description: `${name} tool` }) as AgentTool),
			call: async (id, name, args, signal) => {
				const call = { id, name, args, signal };
				made.push(call);
				const { text, isError = false } = await answer(call);
				return {
					result: { content: [{ type: 'text', text }], details: undefined },
					isError,
				} as AgentToolCallOutcome;
			},
		}),
	});
	const run = async (code: string, signal?: AbortSignal) => {
		const result = await tool.execute('c1', { code }, signal);
		const content = result.content[0] as { text: string };
		return {
			text: content.text,
			isError: result.isError ?? false,
			nested: (result.details as { nestedCalls: Record<string, unknown>[] }).nestedCalls,
		};
	};
	return { run, made };
}

describe('codemode sandbox (LIB-TEST-334)', () => {
	it('a script reaches nothing but the tools it was given', async () => {
		const { run } = script();
		const names = [
			'window',
			'document',
			'app',
			'process',
			'require',
			'module',
			'fetch',
			'XMLHttpRequest',
			'WebSocket',
			'Worker',
			'WebAssembly',
			'setTimeout',
			'setInterval',
			'localStorage',
			'indexedDB',
			'navigator',
			'importScripts',
		];
		const probe = await run(
			`return ${JSON.stringify(names)}.map((n) => (0, eval)('typeof ' + n));`,
		);
		expect(JSON.parse(probe.text)).toEqual(names.map(() => 'undefined'));
		// eval and Function make more code in the same VM, with the same nothing around it.
		const inner = await run(
			`const F = (function () {}).constructor;
			let imported = 'no';
			try { await import('node:fs'); imported = 'yes'; } catch {}
			return [F('return typeof process + typeof require + typeof window')(), F('return this')() === globalThis, imported, Object.keys(tools)];`,
		);
		expect(JSON.parse(inner.text)).toEqual([
			'undefinedundefinedundefined',
			true,
			'no',
			['read', 'write', 'srv__get_page', 'srv__get-page'],
		]);
	});

	it('gives the script each result as text and the model what the script printed and returned', async () => {
		const { run, made } = script((c) => ({ text: JSON.stringify({ got: c.args }) }));
		const out = await run(
			`const a = JSON.parse(await tools.read({ path: 'a.md' }));
			text('first');
			console.log(a.got.path);
			await tools['srv__get-page']({ id: 7 });
			return { n: ALL_TOOLS.length };`,
		);
		expect(out).toMatchObject({ text: 'first\na.md\n{"n":3}', isError: false });
		expect(made.map((c) => [c.id, c.name, c.args])).toEqual([
			['c1:1', 'read', { path: 'a.md' }],
			['c1:2', 'srv__get-page', { id: 7 }],
		]);
		expect(out.nested).toMatchObject([
			{ id: 'c1:1', name: 'read', arguments: { path: 'a.md' }, status: 'ok' },
			{ id: 'c1:2', name: 'srv__get-page', arguments: { id: 7 }, status: 'ok' },
		]);
		expect((await run('1 + 1;')).text).toBe('The script gave no output.');
	});

	it('a failed call throws in the script, and a script that does not catch it fails', async () => {
		const refuse = () => ({ text: 'Tool blocked by settings', isError: true });
		const caught = await script(refuse).run(
			`try { await tools.write({ path: 'a.md', content: 'x'.repeat(5000) }); } catch (e) { return 'caught: ' + e.message; }`,
		);
		expect(caught).toMatchObject({ text: 'caught: Tool blocked by settings', isError: false });
		// Arguments too long to keep are counted instead.
		expect(caught.nested).toEqual([
			expect.objectContaining({
				name: 'write',
				status: 'error',
				error: 'Tool blocked by settings',
				argumentsBytes: 5028,
			}),
		]);
		expect(caught.nested[0]).not.toHaveProperty('arguments');
		const thrown = await script(refuse).run(
			`await tools.write({ path: 'a.md' }); return 'never';`,
		);
		expect(thrown.isError).toBe(true);
		expect(thrown.text).toMatch(/^Script failed: Error: Tool blocked by settings/);
		const broken = await script().run('return (;');
		expect(broken.isError).toBe(true);
		expect(broken.text).toMatch(/^Script failed: SyntaxError/);
	});

	it('a script that only computes is stopped, and so is one that takes too much memory', async () => {
		const spin = await script().run('for (;;) {}');
		expect(spin).toMatchObject({ isError: true });
		expect(spin.text).toMatch(/^Script stopped: it computed for too long/);
		const hog = await script().run(
			`const a = []; for (;;) a.push('x'.repeat(1 << 20) + a.length);`,
		);
		expect(hog.isError).toBe(true);
		expect(hog.text).toMatch(/out of memory/);
	}, 30_000);

	it('a script that never stops calling tools is cut off at the limit', async () => {
		const { run, made } = script(() => ({ text: 'x' }));
		const out = await run('for (;;) await tools.read({});');
		expect(out.isError).toBe(true);
		expect(out.text).toMatch(/at most 1000 tool calls/);
		expect(made).toHaveLength(1000);
	}, 30_000);

	it('Stop ends a script that waits on a tool, and the tool with it', async () => {
		const stop = new AbortController();
		const { run, made } = script(
			(c) =>
				new Promise((_resolve, reject) => {
					c.signal?.addEventListener('abort', () => reject(new Error('aborted')));
					stop.abort();
				}),
		);
		await expect(
			run(`await tools.write({ path: 'a.md' }); return 'never';`, stop.signal),
		).rejects.toThrow('Operation aborted');
		expect(made[0]!.signal?.aborted).toBe(true);
		await expect(run(`return 1;`, stop.signal)).rejects.toThrow('Operation aborted');
		expect(made).toHaveLength(1);
	});
});

// The tests above compile QuickJS from its file. This one takes it as the plugin does: put into
// the bundle by esbuild, and compiled in a browser, where nothing of Node exists.
describe.skipIf(!browserPath && !process.env.CI)('codemode from the bundle', () => {
	it('runs a script in a browser from the QuickJS that esbuild put into the bundle', async () => {
		const entry = `
			import { createCodemodeTool } from './src/tools/codemode';
			const tool = createCodemodeTool({
				host: () => ({
					tools: [{ name: 'echo', description: '' }],
					call: async (id, name, args) => ({
						result: { content: [{ type: 'text', text: JSON.stringify(args) }] },
						isError: false,
					}),
				}),
			});
			const code = 'return [typeof process, typeof window, JSON.parse(await tools.echo({ n: 2 })).n];';
			tool.execute('c', { code }).then(
				(r) => r.content[0].text,
				(e) => 'failed: ' + e,
			).then((text) => { new Image().src = REPORT + encodeURIComponent([typeof process, typeof window, text].join(' ')); });`;
		const built = await build({
			stdin: { contents: entry, resolveDir: process.cwd(), loader: 'ts' },
			bundle: true,
			platform: 'browser',
			format: 'iife',
			target: 'es2021',
			loader: { '.wasm': 'binary' },
			// The tool's module shares helpers with tools that import the app.
			alias: { obsidian: './tests/obsidian-stub.ts' },
			minify: true,
			write: false,
			logLevel: 'silent',
		});
		const js = built.outputFiles[0]!.text.replace(/<\/script/g, '<\\/script');
		// The browser dumps the page once it has loaded, and compiling QuickJS takes longer than
		// that: a picture this server leaves unanswered keeps the page loading until the script
		// has said what it came to.
		let held: ServerResponse | undefined;
		let said: string | undefined;
		const server = createServer((request, response) => {
			const url = new URL(request.url ?? '/', 'http://localhost');
			if (url.pathname === '/done') said = url.searchParams.get('out') ?? '';
			else held = response;
			if (said === undefined) return;
			response.end();
			held?.end();
		});
		await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
		const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
		try {
			await dumpDom(
				`<!doctype html><body><img src="${origin}/hold"><script>var REPORT="${origin}/done?out=";${js}</script></body>`,
			);
		} finally {
			server.closeAllConnections();
			server.close();
		}
		// The page has a window and the script inside it has not.
		expect(said).toBe('undefined object ["undefined","undefined",2]');
	}, 90_000);
});

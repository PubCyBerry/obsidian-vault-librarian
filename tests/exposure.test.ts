import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { connectOnce } from '../src/mcp/connect-once';
import {
	defaultExposureOf,
	directServers,
	pendingServers,
	toolExposureOf,
	waitForServers,
	waitForTurn,
} from '../src/mcp/exposure';
import { mergeSettings } from '../src/types';

(globalThis as { window?: unknown }).window ??= globalThis;

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

const server = (id: string, extra: object = {}) => ({
	id,
	name: id,
	url: `https://${id}.example/mcp`,
	enabled: true,
	...extra,
});

/** Whether a promise has resolved by now, without waiting for it. */
async function done(promise: Promise<unknown>): Promise<boolean> {
	let resolved = false;
	void promise.then(() => {
		resolved = true;
	});
	await vi.advanceTimersByTimeAsync(0);
	return resolved;
}

/** Servers that settle when the test says, each wait ending on its signal too. */
function servers() {
	const finish = new Map<string, () => void>();
	const settledIds: string[] = [];
	const mcp = {
		settled: (id: string, signal?: AbortSignal) =>
			new Promise<void>((resolve) => {
				const end = () => {
					settledIds.push(id);
					resolve();
				};
				finish.set(id, end);
				signal?.addEventListener('abort', resolve, { once: true });
			}),
	};
	return { mcp, finish: (id: string) => finish.get(id)?.(), settledIds };
}

describe("tool exposures, as Pi's MCP exposures", () => {
	it("a tool takes its own choice, else its server's, else its default", () => {
		const settings = mergeSettings({
			mcpServers: [server('notion'), server('github', { exposure: 'deferred' })],
			toolExposure: { notion__search: 'direct' },
		});
		expect(toolExposureOf(settings, 'notion__search')).toBe('direct');
		// Codemode unless the server says otherwise, as in Pi.
		expect(toolExposureOf(settings, 'notion__fetch')).toBe('codemode');
		expect(toolExposureOf(settings, 'github__issues')).toBe('deferred');
		expect(defaultExposureOf(settings, 'notion__search')).toBe('codemode');
		expect(toolExposureOf(settings, 'read')).toBe('direct');
		expect(toolExposureOf(settings, 'get_active_note')).toBe('deferred');
		// A name with __ that is no server's is a vault tool's.
		expect(toolExposureOf(settings, 'gone__tool')).toBe('deferred');
	});

	it('a turn waits for the servers with direct tools only, and a connecting server is pending', () => {
		const settings = mergeSettings({
			mcpServers: [
				server('a', { exposure: 'direct' }),
				server('b'),
				server('c', { enabled: false, exposure: 'direct' }),
				server('d', { exposure: 'direct' }),
			],
			toolExposure: { b__find: 'direct', d__all: 'direct' },
		});
		expect(directServers(settings).map((s) => s.id)).toEqual(['a', 'b', 'd']);
		// d's tools are all declared: nothing waits for it as a namespace.
		const connecting = new Set(['a', 'b', 'd']);
		expect(pendingServers(settings, (id) => connecting.has(id)).map((s) => s.id)).toEqual([
			'b',
		]);
	});

	it('a turn does not wait when no server has direct tools', async () => {
		const { mcp } = servers();
		const settings = mergeSettings({ mcpServers: [server('slow')] });
		expect(await done(waitForTurn(settings, mcp, new Promise(() => {})))).toBe(true);
	});

	it('a turn waits for a direct server, not for a slow codemode one, until the deadline', async () => {
		const { mcp, finish } = servers();
		const settings = mergeSettings({
			mcpServers: [server('a', { exposure: 'direct' }), server('slow')],
		});
		const first = waitForTurn(settings, mcp, new Promise(() => {}));
		expect(await done(first)).toBe(false);
		finish('a');
		expect(await done(first)).toBe(true);
		// What is left of the limit since the servers began to connect.
		const mcpOnce = connectOnce(() => new Promise<void>(() => {}), 10_000);
		void mcpOnce.start();
		await vi.advanceTimersByTimeAsync(9_000);
		const late = waitForTurn(settings, servers().mcp, mcpOnce.deadline());
		expect(await done(late)).toBe(false);
		await vi.advanceTimersByTimeAsync(1_000);
		expect(await done(late)).toBe(true);
		expect(await done(waitForTurn(settings, servers().mcp, mcpOnce.deadline()))).toBe(true);
	});

	it('a wait for the servers ends when they settle, at its limit, or at once on Stop', async () => {
		const { mcp, finish } = servers();
		const all = waitForServers(mcp, ['a', 'b'], 10_000);
		finish('a');
		expect(await done(all)).toBe(false);
		finish('b');
		expect(await done(all)).toBe(true);
		const limited = waitForServers(servers().mcp, ['a'], 10_000);
		await vi.advanceTimersByTimeAsync(9_999);
		expect(await done(limited)).toBe(false);
		await vi.advanceTimersByTimeAsync(1);
		expect(await done(limited)).toBe(true);
		const stop = new AbortController();
		const stopped = waitForServers(servers().mcp, ['a'], 10_000, stop.signal);
		expect(await done(stopped)).toBe(false);
		stop.abort();
		expect(await done(stopped)).toBe(true);
		expect(await done(waitForServers(servers().mcp, ['a'], 10_000, stop.signal))).toBe(true);
	});
});

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { connectOnce } from '../src/mcp/connect-once';

(globalThis as { window?: unknown }).window ??= globalThis;

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

/** Whether a promise has resolved by now, without waiting for it. */
async function settled(promise: Promise<void>): Promise<boolean> {
	let done = false;
	void promise.then(() => {
		done = true;
	});
	await vi.advanceTimersByTimeAsync(0);
	return done;
}

describe('the MCP servers connect once (issue #100)', () => {
	it('connects once however often it is asked, and is ready when the servers are', async () => {
		let finish = () => {};
		const connect = vi.fn(() => new Promise<void>((resolve) => (finish = resolve)));
		const mcp = connectOnce(connect, 10_000);
		expect(connect).not.toHaveBeenCalled();
		const started = mcp.start();
		const ready = mcp.ready();
		expect(mcp.start()).toBe(started);
		expect(mcp.ready()).toBe(ready);
		expect(connect).toHaveBeenCalledTimes(1);
		expect(await settled(ready)).toBe(false);
		finish();
		expect(await settled(ready)).toBe(true);
		expect(await settled(started)).toBe(true);
	});

	it('counts the limit from when the connection began, and makes no later turn wait again', async () => {
		const mcp = connectOnce(() => new Promise<void>(() => {}), 10_000);
		// A chat opened: the servers begin to connect, and one of them never answers.
		const started = mcp.start();
		await vi.advanceTimersByTimeAsync(9_000);
		// A turn that starts nine seconds later waits for the one second that is left.
		const first = mcp.ready();
		expect(await settled(first)).toBe(false);
		await vi.advanceTimersByTimeAsync(1_000);
		expect(await settled(first)).toBe(true);
		// The next turn does not wait at all, though the connection is still not through.
		expect(await settled(mcp.ready())).toBe(true);
		expect(await settled(started)).toBe(false);
	});

	it('is ready, with the error logged, when the connection fails', async () => {
		const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
		const mcp = connectOnce(async () => {
			throw new Error('no network');
		}, 10_000);
		expect(await settled(mcp.ready())).toBe(true);
		expect(await settled(mcp.start())).toBe(true);
		expect(logged).toHaveBeenCalledTimes(1);
	});
});

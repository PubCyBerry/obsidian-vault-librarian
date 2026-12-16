/**
 * The MCP servers' one connection of a run, and the wait a turn has for it (issue #100). The wait
 * ends when the servers have connected, or `limitMs` after the connection began: a server that
 * does not answer holds a turn back that long once, and no turn after that.
 */
export function connectOnce(connect: () => Promise<void>, limitMs: number) {
	let connected: Promise<void> | null = null;
	let ready: Promise<void> | null = null;
	const start = (): Promise<void> => {
		if (!connected) {
			connected = connect().catch((error) => console.error(error));
			ready = Promise.race([
				connected,
				new Promise<void>((resolve) => window.setTimeout(resolve, limitMs)),
			]);
		}
		return connected;
	};
	return {
		/** Starts the connection if nothing has yet; resolves once the servers have connected. */
		start,
		/** Starts it too; resolves once the servers' tools are there, or the limit has passed. */
		ready: (): Promise<void> => {
			void start();
			return ready!;
		},
	};
}

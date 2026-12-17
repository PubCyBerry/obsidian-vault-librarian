import {
	DEFAULT_LISTED_TOOLS,
	type LibrarianSettings,
	type McpServerConfig,
	type ToolExposure,
} from '../types';

type Settings = Pick<LibrarianSettings, 'mcpServers' | 'toolExposure'>;

/** The MCP server whose tool this is: its id starts the tool's name. */
export function mcpServerOf(settings: Settings, toolName: string): McpServerConfig | undefined {
	const sep = toolName.indexOf('__');
	if (sep < 0) return undefined;
	const id = toolName.slice(0, sep);
	return settings.mcpServers.find((s) => s.id === id);
}

/**
 * The exposure a tool has without a choice of its own: an MCP tool its server's (`codemode`
 * unless set, as in Pi), the vault search and edit tools, bash, codemode, skill_search and
 * spawn_agent `direct`, the rest `deferred`.
 */
export function defaultExposureOf(settings: Settings, name: string): ToolExposure {
	const server = mcpServerOf(settings, name);
	if (server) return server.exposure ?? 'codemode';
	return DEFAULT_LISTED_TOOLS.has(name) ? 'direct' : 'deferred';
}

/** How the model reaches a tool: its own choice, else its default. */
export function toolExposureOf(settings: Settings, name: string): ToolExposure {
	return settings.toolExposure[name] ?? defaultExposureOf(settings, name);
}

/** The exposures a server's tools can have, known before it connects (Pi). */
export function serverExposures(settings: Settings, server: McpServerConfig): Set<ToolExposure> {
	const out = new Set<ToolExposure>([server.exposure ?? 'codemode']);
	for (const [name, exposure] of Object.entries(settings.toolExposure))
		if (name.startsWith(`${server.id}__`)) out.add(exposure);
	return out;
}

/** The enabled servers some of whose tools are declared upfront, which a turn waits for (Pi). */
export function directServers(settings: Settings): McpServerConfig[] {
	return settings.mcpServers.filter(
		(server) => server.enabled && serverExposures(settings, server).has('direct'),
	);
}

/**
 * The servers still connecting some of whose tools are not declared: the codemode section lists
 * each as connecting, and a script's call of one of its tools waits for it.
 */
export function pendingServers(
	settings: Settings,
	connecting: (id: string) => boolean,
): McpServerConfig[] {
	return settings.mcpServers.filter((server) => {
		const exposures = serverExposures(settings, server);
		return connecting(server.id) && (exposures.has('codemode') || exposures.has('deferred'));
	});
}

/**
 * What a turn waits for before its request: the servers some of whose tools are declared, until
 * `deadline`, as Pi's first prompt waits only for those. Scripts and tool_search wait for the
 * others when they need them.
 */
export function waitForTurn(
	settings: Settings,
	mcp: { settled(id: string, signal?: AbortSignal): Promise<unknown> },
	deadline: Promise<void>,
): Promise<void> {
	return waitForServers(
		mcp,
		directServers(settings).map((s) => s.id),
		deadline,
	);
}

/**
 * Waits until none of the servers `ids` names is connecting, or `limit` (milliseconds, or a
 * promise) has passed, or `signal` aborts, whichever comes first.
 */
export async function waitForServers(
	mcp: { settled(id: string, signal?: AbortSignal): Promise<unknown> },
	ids: readonly string[],
	limit: number | Promise<void>,
	signal?: AbortSignal,
): Promise<void> {
	if (ids.length === 0 || signal?.aborted) return;
	const stop = new AbortController();
	const end = () => stop.abort();
	const timer = typeof limit === 'number' ? window.setTimeout(end, limit) : undefined;
	if (typeof limit !== 'number') void limit.then(end);
	signal?.addEventListener('abort', end, { once: true });
	try {
		await Promise.all(ids.map((id) => mcp.settled(id, stop.signal)));
	} finally {
		window.clearTimeout(timer);
		signal?.removeEventListener('abort', end);
		stop.abort();
	}
}

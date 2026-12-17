import type { AgentTool } from '@earendil-works/pi-agent-core';
import type { DiscoveryNamespace } from '@earendil-works/pi-codemode/discovery';
import type { ToolExposure } from '../types';
import { CODEMODE_NAME, CODEMODE_PROMPT, scriptDeclaration, withScriptOutputs } from './codemode';

/**
 * Tools only the model calls, which mode `only` keeps declared: those scripts cannot call
 * (codemode, spawn_agent) and the searches that change what the model is offered (Pi's
 * `model-only` exposure).
 */
const MODEL_ONLY: ReadonlySet<string> = new Set([
	CODEMODE_NAME,
	'spawn_agent',
	'tool_search',
	'skill_search',
]);

/** What an agent's codemode section and its offered tools are made from. */
export interface CodemodeView {
	/**
	 * The agent has codemode, declared or waiting for tool_search, and it is not Blocked: its
	 * section is there from the first request on, whatever tool_search turns on later.
	 */
	on: boolean;
	/** Mode `only` applies: it is set, and codemode is declared upfront (`direct`). */
	only: boolean;
	/** The tools the agent's scripts can call. */
	callable: readonly AgentTool[];
	exposureOf(name: string): ToolExposure;
	namespaceOf?(name: string): DiscoveryNamespace | undefined;
	/** MCP servers still connecting whose tools are not declared. */
	pending: readonly DiscoveryNamespace[];
	/** Estimated tokens the section may spend on declarations (`codemode.inlineBudget`). */
	budget: number;
}

/**
 * A tool the section lists only by its namespace: a `deferred` one, and an MCP tool (the tools
 * with a namespace) with its server's `codemode` exposure, which Pi registers as `deferred`
 * (`toToolExposure`) so that `api()` shows it, not the system prompt.
 */
function namespaceOnly(view: CodemodeView, t: AgentTool): boolean {
	const exposure = view.exposureOf(t.name);
	return exposure === 'deferred' || (exposure === 'codemode' && !!view.namespaceOf?.(t.name));
}

/** A tool mode `only` leaves out of the requests: declared upfront and callable from scripts. */
function hiddenBy(view: CodemodeView, t: AgentTool): boolean {
	return view.only && !MODEL_ONLY.has(t.name) && view.exposureOf(t.name) === 'direct';
}

/**
 * The body of the `<codemode>` section of an agent's system prompt, which follows the Custom
 * system prompt, or an agent's own, whatever it says; empty without codemode. Pi's snippet and
 * guideline, which its default prompt puts among the tools and the rules, then Pi's
 * `createCodemodeSection`: the `codemode` tools that are not an MCP server's (declared within the
 * budget, else named), the namespaces of the `codemode` and `deferred` tools, the servers still
 * connecting, and with mode `only` the declared tools it hides. It follows the exposures, not what tool_search turned on, so
 * it stays the same through a session.
 */
export async function codemodeSection(view: CodemodeView): Promise<string> {
	if (!view.on) return '';
	const head = [
		`- ${CODEMODE_NAME}: ${CODEMODE_PROMPT.snippet}`,
		...CODEMODE_PROMPT.guidelines.map((g) => `- ${g}`),
	].join('\n');
	const listed = view.callable.filter(
		(t) =>
			!MODEL_ONLY.has(t.name) && (view.exposureOf(t.name) !== 'direct' || hiddenBy(view, t)),
	);
	const namespaces = new Map<string, DiscoveryNamespace>();
	for (const t of listed) {
		const namespace = view.namespaceOf?.(t.name);
		if (namespace && !namespaces.has(namespace.name)) namespaces.set(namespace.name, namespace);
	}
	for (const namespace of view.pending)
		namespaces.set(namespace.name, {
			...(namespaces.get(namespace.name) ?? namespace),
			pending: true,
		});
	const named = listed.filter((t) => !namespaceOnly(view, t));
	if (named.length === 0 && namespaces.size === 0) return head;
	const discovery = await import('@earendil-works/pi-codemode/discovery');
	const body = discovery.codemodeSection(
		{
			tools: named.map((t) => ({
				...scriptDeclaration(t),
				namespace: view.namespaceOf?.(t.name)?.name,
			})),
			namespaces: [...namespaces.values()],
		},
		view.budget,
		new Set(listed.filter((t) => hiddenBy(view, t)).map((t) => t.name)),
	);
	return body ? `${head}\n\n${body}` : head;
}

/**
 * The tools as the model is offered them beside codemode, as Pi's `prepareCodemodeLoadout`: with
 * mode `on` each one a script gets a value from says what it resolves to; with `only` the tools
 * the section lists in their place are left out.
 */
export async function offeredTools(tools: AgentTool[], view: CodemodeView): Promise<AgentTool[]> {
	if (!tools.some((t) => t.name === CODEMODE_NAME)) return tools;
	if (view.only) return tools.filter((t) => !hiddenBy(view, t));
	return withScriptOutputs(tools);
}

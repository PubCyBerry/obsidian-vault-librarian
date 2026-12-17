import type { AgentTool, AgentToolResult } from '@earendil-works/pi-agent-core';
import { Type } from 'typebox';
import type { ToolExposure } from '../types';
import { cutAt, fitCount, throwIfAborted } from './registry';

export const TOOL_SEARCH_NAME = 'tool_search';
export const DEFAULT_SEARCH_LIMIT = 5;

/** Small BM25 over short English texts: ASCII-folded, lowercased, light suffix stripping. */
const STOP = new Set([
	'a',
	'an',
	'and',
	'are',
	'as',
	'at',
	'be',
	'by',
	'for',
	'from',
	'in',
	'is',
	'it',
	'of',
	'on',
	'or',
	'that',
	'the',
	'this',
	'to',
	'use',
	'when',
	'with',
]);

export function tokenize(text: string): string[] {
	return text
		.normalize('NFKD')
		.replace(/\p{M}+/gu, '')
		.toLowerCase()
		.split(/[^a-z0-9]+/)
		.filter((w) => w.length > 1 && !STOP.has(w))
		.map((w) => {
			if (w.length > 5 && w.endsWith('ing')) return w.slice(0, -3);
			if (w.length > 4 && w.endsWith('es')) return w.slice(0, -2);
			if (w.length > 3 && (w.endsWith('ed') || w.endsWith('s')))
				return w.replace(/(ed|s)$/, '');
			return w;
		});
}

export class Bm25Index<T> {
	private readonly docs: { id: T; terms: Map<string, number>; length: number }[] = [];
	private readonly df = new Map<string, number>();
	private avgLength = 0;

	constructor(
		entries: { id: T; text: string }[],
		private readonly k1 = 1.2,
		private readonly b = 0.75,
	) {
		for (const { id, text } of entries) {
			const terms = new Map<string, number>();
			const tokens = tokenize(text);
			for (const t of tokens) terms.set(t, (terms.get(t) ?? 0) + 1);
			for (const t of terms.keys()) this.df.set(t, (this.df.get(t) ?? 0) + 1);
			this.docs.push({ id, terms, length: tokens.length });
		}
		this.avgLength = this.docs.reduce((n, d) => n + d.length, 0) / (this.docs.length || 1);
	}

	search(query: string, limit: number): { id: T; score: number }[] {
		const n = this.docs.length;
		const scored = this.docs.map((doc) => {
			let score = 0;
			for (const term of new Set(tokenize(query))) {
				const tf = doc.terms.get(term) ?? 0;
				if (!tf) continue;
				const df = this.df.get(term) ?? 0;
				const idf = Math.log(1 + (n - df + 0.5) / (df + 0.5));
				const norm = 1 - this.b + (this.b * doc.length) / (this.avgLength || 1);
				score += (idf * tf * (this.k1 + 1)) / (tf + this.k1 * norm);
			}
			return { id: doc.id, score };
		});
		return scored
			.filter((s) => s.score > 0)
			.sort((a, b) => b.score - a.score)
			.slice(0, limit);
	}
}

export interface RegisteredTool {
	tool: AgentTool;
	/** Where the tool comes from: `vault` or an MCP server name. */
	source: string;
	/**
	 * How the model reaches it. `codemode` and `deferred` tools stay out of the model's list until
	 * tool_search activates them; a `codemode` tool counts as `deferred` while no script can run.
	 */
	exposure: ToolExposure;
}

export interface ToolRegistryDeps {
	/** Everything registered, fresh on every call (MCP servers connect and disconnect). */
	registered: () => AgentTool[];
	sourceOf: (tool: AgentTool) => string;
	/** The exposure chosen for the tool. */
	exposure: (tool: AgentTool) => ToolExposure;
	/**
	 * Whether codemode runs scripts: registered and not Blocked. Without it the model finds the
	 * `codemode` tools with tool_search, as Pi lets it, and keeps them.
	 */
	scripts?: () => boolean;
	/** Characters a tool_search result may take. */
	budget?: () => number;
	/**
	 * Resolves once the MCP servers that were connecting have their tools there, or gave up, or
	 * `signal` aborts.
	 */
	ready?: (signal?: AbortSignal) => Promise<void>;
}

/** Whether tool_search finds a tool of this exposure (Pi: `codemode` and `deferred`). */
function searchable(exposure: ToolExposure): boolean {
	return exposure !== 'direct';
}

/**
 * Splits what is registered from what the model sees. Tools that are not `direct` are found
 * through `tool_search` (BM25 over name, label and description) and stay visible for the
 * session; it is offered while some are `deferred`.
 */
export class ToolRegistry {
	private readonly activated = new Set<string>();

	constructor(private readonly deps: ToolRegistryDeps) {}

	entries(): RegisteredTool[] {
		const registered = this.deps.registered();
		const scripts =
			this.deps.scripts?.() ?? registered.some((tool) => tool.name === 'codemode');
		return registered.map((tool) => {
			const exposure = this.deps.exposure(tool);
			return {
				tool,
				source: this.deps.sourceOf(tool),
				exposure: exposure === 'codemode' && !scripts ? 'deferred' : exposure,
			};
		});
	}

	/** The tools tool_search finds. */
	searchableEntries(): RegisteredTool[] {
		return this.entries().filter((e) => searchable(e.exposure));
	}

	activatedNames(): string[] {
		return [...this.activated];
	}

	activate(names: string[]): void {
		for (const n of names) this.activated.add(n);
	}

	/** A new or reopened session starts with only the direct tools. */
	reset(): void {
		this.activated.clear();
	}

	/** Direct tools, the tools a search activated, and tool_search while any tool is deferred. */
	visible(): AgentTool[] {
		const entries = this.entries();
		const out = entries
			.filter((e) => e.exposure === 'direct' || this.activated.has(e.tool.name))
			.map((e) => e.tool);
		if (entries.some((e) => e.exposure === 'deferred')) out.push(this.searchTool(entries));
		return out;
	}

	search(
		query: string,
		limit = DEFAULT_SEARCH_LIMIT,
	): { name: string; description: string; source: string }[] {
		const deferred = this.searchableEntries();
		const index = new Bm25Index(
			deferred.map((e) => ({
				id: e.tool.name,
				text: `${e.tool.name.replace(/__/g, ' ')} ${e.tool.label ?? ''} ${e.tool.description} ${e.source}`,
			})),
		);
		const byName = new Map(deferred.map((e) => [e.tool.name, e]));
		return index.search(query, limit).map(({ id }) => {
			const e = byName.get(id)!;
			return { name: e.tool.name, description: e.tool.description, source: e.source };
		});
	}

	private searchTool(entries: RegisteredTool[]): AgentTool {
		// Names only, no schemas: enough for the model to know what exists and search for it. The
		// codemode tools are the codemode section's to list.
		const sources = new Map<string, string[]>();
		for (const e of entries)
			if (e.exposure === 'deferred')
				sources.set(e.source, [...(sources.get(e.source) ?? []), e.tool.name]);
		const listing = [...sources]
			.map(([name, tools]) => `- ${name}: ${tools.join(', ')}`)
			.join('\n');
		const description = `Searches deferred tool metadata with BM25 and exposes the matching tools on the next model call. Some tools were not listed upfront; search for them by what they do before using a listed tool for something it was not made for, or saying a capability is missing. Write the query in English keywords, whatever language the user writes in.\n\nDeferred tools come from:\n${listing}`;
		const tool: AgentTool<ReturnType<typeof searchParameters>> = {
			name: TOOL_SEARCH_NAME,
			label: 'Find tools',
			description,
			parameters: searchParameters('English keywords for what the tool should do.', 'tools'),
			execute: async (_id, params, signal) => {
				const query = params.query.trim();
				if (!query) throw new Error('query must not be empty');
				// What a server that is still connecting has comes with it, as in Pi. Stop ends
				// the wait, and nothing is searched.
				await this.deps.ready?.(signal);
				throwIfAborted(signal);
				const matches = this.search(query, params.limit ?? DEFAULT_SEARCH_LIMIT);
				this.activate(matches.map((m) => m.name));
				// A server's description can run to kilobytes; the whole one comes with the tool.
				return searchResult(
					query,
					matches.map((m) => ({ ...m, description: shortDescription(m.description) })),
					'These tools are available from your next response on.',
					this.deps.budget?.(),
				);
			},
		};
		return tool as AgentTool;
	}
}

/** Arguments of tool_search and skill_search. */
export function searchParameters(query: string, noun: string) {
	return Type.Object({
		query: Type.String({ minLength: 1, description: query }),
		limit: Type.Optional(
			Type.Integer({
				minimum: 1,
				maximum: 20,
				description: `Maximum ${noun} to return. Default ${DEFAULT_SEARCH_LIMIT}.`,
			}),
		),
	});
}

/**
 * The matches that fit in `budget`, with a nudge toward English when a non-ASCII query finds
 * nothing.
 */
export function searchResult(
	query: string,
	matches: unknown[],
	note: string,
	budget = Number.POSITIVE_INFINITY,
): AgentToolResult {
	const build = (n: number) => {
		const result: Record<string, unknown> = { query, matches: matches.slice(0, n) };
		if (!matches.length && /\P{ASCII}/u.test(query))
			result.hint = 'No match. Write the query in English keywords.';
		else if (matches.length) result.note = note;
		return result;
	};
	const result = build(Math.max(1, fitCount(matches.length, budget, build)));
	return { content: [{ type: 'text', text: JSON.stringify(result) }], details: result as never };
}

/** A description short enough for a list of matches; the tool itself carries the whole one. */
export function shortDescription(text: string, max = 300): string {
	return text.length > max ? `${cutAt(text, max)}…` : text;
}

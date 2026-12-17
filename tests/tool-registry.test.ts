import type { AgentTool } from '@earendil-works/pi-agent-core';
import { describe, expect, it } from 'vitest';
import { Bm25Index, TOOL_SEARCH_NAME, ToolRegistry, tokenize } from '../src/tools/tool-registry';
import { mergeSettings } from '../src/types';

function fakeTool(name: string, description: string, label?: string): AgentTool {
	return {
		name,
		label,
		description,
		parameters: { type: 'object', properties: {} } as never,
		execute: async () => ({ content: [{ type: 'text', text: '{}' }] }),
	} as AgentTool;
}

const tools = [
	fakeTool('read', 'Read a range of lines from a text file.'),
	fakeTool(
		'outline__list_documents',
		'List documents in a collection of the Outline wiki.',
		'Outline: List documents',
	),
	fakeTool('outline__create_document', 'Create a new document in Outline with a title and text.'),
	fakeTool('calendar__list_events', 'List calendar events between two dates.'),
];

function registry() {
	return new ToolRegistry({
		registered: () => tools,
		sourceOf: (t) => (t.name.includes('__') ? t.name.split('__')[0]! : 'vault'),
		exposure: (t) => (t.name.includes('__') ? 'deferred' : 'direct'),
	});
}

describe('deferred tools (LIB-TEST-137)', () => {
	it('tokenizes English with light stemming and folds accents', () => {
		expect(tokenize('Lists the Documents of a Collection; créate events')).toEqual([
			'list',
			'document',
			'collection',
			'create',
			'event',
		]);
	});

	it('ranks BM25 matches by relevance and drops non-matching documents', () => {
		const index = new Bm25Index([
			{ id: 'a', text: 'list documents in a collection' },
			{ id: 'b', text: 'create a document with a title' },
			{ id: 'c', text: 'list calendar events' },
		]);
		const ranked = index.search('list documents', 5);
		expect(ranked[0]!.id).toBe('a');
		expect(ranked).toHaveLength(3);
		expect(ranked[0]!.score).toBeGreaterThan(ranked[1]!.score);
		expect(index.search('weather', 5)).toEqual([]);
	});

	it('shows direct tools and tool_search, then the deferred tools a search activated', async () => {
		const r = registry();
		expect(r.visible().map((t) => t.name)).toEqual(['read', TOOL_SEARCH_NAME]);
		const search = r.visible().find((t) => t.name === TOOL_SEARCH_NAME)!;
		expect(search.description).toContain(
			'- outline: outline__list_documents, outline__create_document',
		);
		expect(search.description).toContain('- calendar: calendar__list_events');
		const result = await search.execute(
			'id',
			{ query: 'outline wiki documents' } as never,
			undefined,
		);
		const parsed = JSON.parse((result.content[0] as { text: string }).text) as {
			matches: { name: string; source: string }[];
			note?: string;
		};
		expect(parsed.matches[0]).toMatchObject({
			name: 'outline__list_documents',
			source: 'outline',
		});
		expect(parsed.note).toContain('next response');
		const visible = r.visible().map((t) => t.name);
		expect(visible).toContain('outline__list_documents');
		expect(visible).not.toContain('calendar__list_events');
		r.reset();
		expect(r.visible().map((t) => t.name)).toEqual(['read', TOOL_SEARCH_NAME]);
	});

	it("keeps codemode tools for scripts and the codemode section, found by tool_search too, as Pi's", async () => {
		let scripts = true;
		let waited = 0;
		const r = new ToolRegistry({
			registered: () => tools,
			sourceOf: (t) => (t.name.includes('__') ? t.name.split('__')[0]! : 'vault'),
			exposure: (t) =>
				t.name.startsWith('outline__')
					? 'codemode'
					: t.name.startsWith('calendar__')
						? 'deferred'
						: 'direct',
			scripts: () => scripts,
			ready: async () => {
				waited++;
			},
		});
		expect(r.visible().map((t) => t.name)).toEqual(['read', TOOL_SEARCH_NAME]);
		const search = r.visible().find((t) => t.name === TOOL_SEARCH_NAME)!;
		// The codemode section names those; tool_search names the deferred ones.
		expect(search.description).not.toContain('outline__');
		expect(search.description).toContain('- calendar: calendar__list_events');
		const result = await search.execute('id', { query: 'outline documents' } as never);
		expect((result.content[0] as { text: string }).text).toContain('outline__list_documents');
		// What a server still connecting has comes with the search.
		expect(waited).toBe(1);
		expect(r.visible().map((t) => t.name)).toContain('outline__list_documents');
		// With codemode Blocked no script runs: the codemode tools are found as deferred ones.
		scripts = false;
		r.reset();
		const fallback = r.visible().find((t) => t.name === TOOL_SEARCH_NAME)!;
		expect(fallback.description).toContain(
			'- outline: outline__list_documents, outline__create_document',
		);
		// tool_search is offered for the deferred tools only, not for the codemode ones.
		const only = new ToolRegistry({
			registered: () => tools,
			sourceOf: () => 'vault',
			exposure: (t) => (t.name.includes('__') ? 'codemode' : 'direct'),
			scripts: () => true,
		});
		expect(only.visible().map((t) => t.name)).toEqual(['read']);
	});

	it('Stop ends the wait for connecting servers at once, and nothing is searched', async () => {
		let heard: AbortSignal | undefined;
		const r = new ToolRegistry({
			registered: () => tools,
			sourceOf: () => 'vault',
			exposure: (t) => (t.name.includes('__') ? 'deferred' : 'direct'),
			// A server that never answers: only the signal ends the wait.
			ready: (signal) =>
				new Promise<void>((resolve) => {
					heard = signal;
					signal?.addEventListener('abort', () => resolve(), { once: true });
				}),
		});
		const search = r.visible().find((t) => t.name === TOOL_SEARCH_NAME)!;
		const stop = new AbortController();
		const call = search.execute('id', { query: 'outline documents' } as never, stop.signal);
		await Promise.resolve();
		expect(heard).toBe(stop.signal);
		stop.abort();
		await expect(call).rejects.toThrow('Operation aborted');
		expect(r.activatedNames()).toEqual([]);
	});

	it('hints at English when a non-ASCII query finds nothing', async () => {
		const search = registry()
			.visible()
			.find((t) => t.name === TOOL_SEARCH_NAME)!;
		const result = await search.execute('id', { query: '문서 목록' } as never, undefined);
		const parsed = JSON.parse((result.content[0] as { text: string }).text) as {
			hint?: string;
		};
		expect(parsed.hint).toContain('English');
	});

	it('leaves tool_search out when nothing is deferred', () => {
		const r = new ToolRegistry({
			registered: () => tools,
			sourceOf: () => 'vault',
			exposure: () => 'direct',
		});
		expect(r.visible().map((t) => t.name)).not.toContain(TOOL_SEARCH_NAME);
		expect(mergeSettings({}).toolExposure).toEqual({});
	});

	it('LIB-TEST-267: a match carries a short description and the result keeps within its budget', async () => {
		const long = Array.from({ length: 12 }, (_, i) =>
			fakeTool(`atlassian__tool_${i}`, `Search Jira issues. ${'Details. '.repeat(400)}`),
		);
		const r = new ToolRegistry({
			registered: () => long,
			sourceOf: () => 'Atlassian',
			exposure: () => 'deferred',
			budget: () => 2000,
		});
		const search = r.visible().find((t) => t.name === TOOL_SEARCH_NAME)!;
		const result = await search.execute('s', {
			query: 'search jira issues',
			limit: 12,
		} as never);
		const text = (result.content[0] as { text: string }).text;
		expect(text.length).toBeLessThanOrEqual(2000);
		const parsed = JSON.parse(text) as { matches: { description: string }[] };
		expect(parsed.matches.length).toBeGreaterThan(0);
		expect(parsed.matches[0]!.description.length).toBeLessThanOrEqual(301);
		// Every match is on for the next call, including those the result had no room to name.
		expect(r.activatedNames()).toHaveLength(12);
	});
});

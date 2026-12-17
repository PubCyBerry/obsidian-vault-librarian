/*
 * The layout of a codemode script's result, ported from pi-coding-agent 1.10.0
 * (dist/extensions/codemode/execute.js and dist/core/tools/truncate.js), with the full output and
 * images saved through the shell's /tmp instead of the OS temp folder.
 *
 * The license of the Pi repository (github.com/earendil-works/pi, LICENSE at v1.10.0):
 *
 * MIT License
 *
 * Copyright (c) 2026 Earendil Inc.
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */

/** One item of a script's output, as pi-codemode gives it. */
export type ScriptItem =
	| { type: 'text'; text: string; console?: true }
	| { type: 'image'; data: string; mimeType: string };

export type ResultItem =
	| { type: 'text'; text: string }
	| { type: 'image'; data: string; mimeType: string };

/** Where a long output or an image goes: a /tmp file of the shell, by its path. */
/**
 * Saves a scratch file; `marks`, the lines that say it holds an MCP server's content, go with it,
 * for read to put before whatever part of it it opens.
 */
export type SaveScratch = (
	prefix: string,
	extension: string,
	data: string | Uint8Array,
	marks?: string,
) => Promise<string>;

/** Default token budget for script output. */
export const DEFAULT_MAX_OUTPUT_TOKENS = 10_000;
/** Characters per token when estimating. */
export const CHARS_PER_TOKEN = 4;

/** Like the script's `text()`: strings as is, other values as compact JSON. */
export function valueText(value: unknown): string {
	if (typeof value === 'string') return value;
	return JSON.stringify(value) ?? String(value);
}

/**
 * Lay out the script's output so the model can tell items apart: providers join adjacent text
 * blocks with a newline or with nothing. With more than one text item (`text()` or the returned
 * value), each starts with a `==> text N/M <==` line. `console.*` lines follow all other output in
 * one `<console_output>` block.
 */
export function formatOutput(output: readonly ScriptItem[]): ResultItem[] {
	const total = output.filter((item) => item.type === 'text' && !item.console).length;
	const items: ResultItem[] = [];
	const consoleLines: string[] = [];
	let index = 0;
	for (const item of output) {
		if (item.type === 'image') items.push(item);
		else if (item.console) consoleLines.push(item.text);
		else {
			index++;
			items.push({
				type: 'text',
				text: total > 1 ? `==> text ${index}/${total} <==\n${item.text}` : item.text,
			});
		}
	}
	if (consoleLines.length > 0)
		items.push({
			type: 'text',
			text: `<console_output>\n${consoleLines.join('\n')}\n</console_output>`,
		});
	return items;
}

/**
 * Join adjacent text items into one, each part starting on its own line. The separator check looks
 * at the last non-empty part, not the joined text, which would be quadratic.
 */
export function joinAdjacentText(items: readonly ResultItem[]): ResultItem[] {
	const joined: ResultItem[] = [];
	let parts: string[] = [];
	let lastPart = '';
	const flush = () => {
		if (parts.length > 0) joined.push({ type: 'text', text: parts.join('') });
		parts = [];
		lastPart = '';
	};
	for (const item of items) {
		if (item.type !== 'text') {
			flush();
			joined.push(item);
			continue;
		}
		if (lastPart !== '' && !lastPart.endsWith('\n')) {
			parts.push('\n');
			lastPart = '\n';
		}
		parts.push(item.text);
		if (item.text !== '') lastPart = item.text;
	}
	flush();
	return joined;
}

export interface ScriptFailure {
	kind: 'script' | 'timeout' | 'aborted' | 'sandbox';
	name?: string;
	message: string;
	stack?: string;
}

function formatCallSummary(calls: readonly { name: string; status: string }[]): string {
	if (calls.length === 0) return 'No tool calls were made.';
	return `Tool calls made before the failure (they are not undone): ${calls.map((call) => `${call.name} (${call.status})`).join(', ')}`;
}

export function formatError(
	error: ScriptFailure,
	calls: readonly { name: string; status: string }[],
): string {
	const head =
		error.kind === 'script'
			? (error.stack ?? `${error.name ?? 'Error'}: ${error.message}`)
			: error.kind === 'timeout'
				? `Script timed out: ${error.message}`
				: error.kind === 'aborted'
					? `Script aborted: ${error.message}`
					: `Script sandbox failed: ${error.message}`;
	return `${head}\n\n${formatCallSummary(calls)}`;
}

export function formatSize(bytes: number): string {
	if (bytes < 1024) return `${bytes}B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

const isHighSurrogate = (code: number) => code >= 0xd800 && code <= 0xdbff;
const isLowSurrogate = (code: number) => code >= 0xdc00 && code <= 0xdfff;

/** At most the first `max` UTF-16 code units of `text`, without splitting a surrogate pair. */
function sliceHead(text: string, max: number): string {
	const end = Math.max(0, max);
	return isHighSurrogate(text.charCodeAt(end - 1)) && isLowSurrogate(text.charCodeAt(end))
		? text.slice(0, end - 1)
		: text.slice(0, end);
}

/** At most the last `max` UTF-16 code units of `text`, without splitting a surrogate pair. */
function sliceTail(text: string, max: number): string {
	if (max <= 0) return '';
	const start = Math.max(0, text.length - max);
	return isLowSurrogate(text.charCodeAt(start)) && isHighSurrogate(text.charCodeAt(start - 1))
		? text.slice(start + 1)
		: text.slice(start);
}

/**
 * Apply the budget, in characters: when the combined text exceeds it, the text items become one
 * item that keeps the start and end of the text, and images follow it. The full text is saved to
 * a /tmp file of the shell, which read opens. `marks`, the lines that say the output holds an
 * MCP server's content, start the file as they start the result: read does not add them.
 */
export async function truncateOutput(
	items: readonly ResultItem[],
	budget: number,
	save?: SaveScratch,
	marks = '',
): Promise<{ items: ResultItem[]; fullOutputPath?: string }> {
	const texts = items.flatMap((item) => (item.type === 'text' ? [item.text] : []));
	const combined = texts.join('\n');
	if (texts.length === 0 || combined.length <= budget) return { items: [...items] };
	const headChars = Math.floor(budget / 2);
	const tailChars = budget - headChars;
	const removed = combined.length - headChars - tailChars;
	let text = `Warning: truncated output (original token count: ${Math.ceil(combined.length / CHARS_PER_TOKEN)})\nTotal output lines: ${combined.split('\n').length}\n\n${sliceHead(combined, headChars)}…${Math.ceil(removed / CHARS_PER_TOKEN)} tokens truncated…${sliceTail(combined, tailChars)}`;
	let path: string | undefined;
	try {
		if (!save) throw new Error('there is no shell to keep it in');
		path = await save('codemode', '.txt', marks + combined, marks || undefined);
		text += `\n\n[Full output: ${path} (read with offset/limit)]`;
	} catch (error) {
		text += `\n\n[Could not save the full output: ${error instanceof Error ? error.message : String(error)}]`;
	}
	return {
		items: [{ type: 'text', text }, ...items.filter((item) => item.type === 'image')],
		...(path ? { fullOutputPath: path } : {}),
	};
}

/** File extensions of the image types `image()` accepts. */
const IMAGE_EXTENSIONS: Record<string, string> = {
	'image/png': '.png',
	'image/jpeg': '.jpg',
	'image/gif': '.gif',
	'image/webp': '.webp',
};

function bytesOf(data: string): Uint8Array {
	const binary = atob(data);
	const bytes = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
	return bytes;
}

/**
 * Save each image to a /tmp file and put a text item with its path before it: the model sees the
 * image but has no other way to reach its bytes. Images shown more than once are saved once.
 * `paths` gets the saved files, which the session log keeps to show the images again. `marks` go
 * with each file, as with a saved output.
 */
export async function saveImages(
	items: readonly ResultItem[],
	save: SaveScratch | undefined,
	paths: string[],
	marks = '',
): Promise<ResultItem[]> {
	const labels = new Map<string, Promise<string>>();
	const label = async ({ data, mimeType }: { data: string; mimeType: string }) => {
		const bytes = bytesOf(data);
		const kind = `${mimeType}, ${formatSize(bytes.length)}`;
		// A failed write must not discard the result of a script whose tool calls already ran.
		try {
			const extension = IMAGE_EXTENSIONS[mimeType];
			if (!extension) throw new Error(`no file extension for image type ${mimeType}`);
			if (!save) throw new Error('there is no shell to keep it in');
			const path = await save('codemode', extension, bytes, marks || undefined);
			paths.push(path);
			return `[Image saved to ${path} (${kind})]`;
		} catch (error) {
			return `[Image (${kind}) could not be saved: ${error instanceof Error ? error.message : String(error)}]`;
		}
	};
	const result: ResultItem[][] = [];
	for (const item of items) {
		if (item.type !== 'image') {
			result.push([item]);
			continue;
		}
		let pending = labels.get(item.data);
		if (!pending) {
			pending = label(item);
			labels.set(item.data, pending);
		}
		result.push([{ type: 'text', text: await pending }, item]);
	}
	return result.flat();
}

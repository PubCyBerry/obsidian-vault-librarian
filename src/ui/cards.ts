import type { NestedToolCallRecord } from '@earendil-works/pi-ai';
import { setIcon } from 'obsidian';
import type { ToolCardStatus } from '../agent/agent-controller';
import { alwaysAsksFor } from '../permissions/tool-permission-manager';

export const STATUS_LABELS: Record<ToolCardStatus, string> = {
	pending: 'Pending',
	'awaiting-approval': 'Waiting for approval',
	running: 'Running',
	ok: 'Done',
	failed: 'Failed',
	rejected: 'Rejected',
	blocked: 'Tool blocked by settings',
	expired: 'Approval expired',
	skipped: 'Skipped',
};

const TOOL_ICONS: Record<string, string> = {
	ls: 'folder',
	find: 'file-search',
	grep: 'search',
	read: 'book-open',
	get_active_note: 'file-text',
	write: 'file-plus',
	edit: 'pencil',
	tool_search: 'search',
	skill_search: 'sparkles',
	webdav_ls: 'folder',
	webdav_read: 'book-open',
	webdav_write: 'file-plus',
	webdav_edit: 'pencil',
	webdav_mkdir: 'folder-plus',
	webdav_move: 'folder-input',
	webdav_delete: 'trash-2',
	webdav_download: 'download',
	webdav_upload: 'upload',
	bash: 'square-terminal',
	codemode: 'braces',
	spawn_agent: 'bot',
};

export function toolIcon(name: string): string {
	return TOOL_ICONS[name] ?? 'wrench';
}

/** Storage tools whose arguments and results have the shape of a vault tool, shown the same way. */
const SHAPE_OF: Record<string, string> = {
	webdav_ls: 'ls',
	webdav_read: 'read',
	webdav_write: 'write',
	webdav_edit: 'edit',
};

function shapeOf(name: string): string {
	return SHAPE_OF[name] ?? name;
}

/** A write or edit that carries the new text, so the card can show what changes. */
function isChange(shape: string, args: Record<string, unknown>): boolean {
	if (shape === 'edit') return true;
	return shape === 'write' && typeof args.content === 'string';
}

function str(v: unknown): string {
	return typeof v === 'string' ? v : v === undefined || v === null ? '' : JSON.stringify(v);
}

/** Header values that are credentials: shown by their first four characters only. */
const SECRET_HEADER = /authorization|cookie|token|key|secret|password/i;

/** Arguments as the cards show them; request credentials are masked on screen. */
export function shownArgs(name: string, args: Record<string, unknown>): string {
	if (!args.headers || typeof args.headers !== 'object') return JSON.stringify(args, null, 2);
	const headers = Object.fromEntries(
		Object.entries(args.headers as Record<string, unknown>).map(([k, v]) => [
			k,
			SECRET_HEADER.test(k) && typeof v === 'string' && v.length > 4
				? `${v.slice(0, 4)}${'*'.repeat(8)}`
				: v,
		]),
	);
	return JSON.stringify({ ...args, headers }, null, 2);
}

function short(s: unknown, n = 60): string {
	const text = typeof s === 'string' ? s : JSON.stringify(s ?? '');
	return text.length > n ? `${text.slice(0, n)}…` : text;
}

/**
 * What a call was given and what it came to, each in a few words: the line a call has on the
 * timeline (LIB-FEAT-308) reads `name(gist)` over its outcome.
 */
export function describeCall(
	name: string,
	args: Record<string, unknown>,
	result: string | null,
): { gist: string; outcome: string } {
	let parsed: Record<string, unknown> | null = null;
	if (result) {
		try {
			parsed = JSON.parse(result) as Record<string, unknown>;
		} catch {
			parsed = null;
		}
	}
	const count = (key: string) =>
		Array.isArray(parsed?.[key]) ? (parsed[key] as unknown[]).length : null;
	const counted = (n: number | null, one: string, many = `${one}s`) =>
		n === null ? '' : `${n} ${n === 1 ? one : many}`;
	const firstLine = (text: string) => text.split('\n').find((l) => l.trim()) ?? '';
	// A failed call says why, whatever its tool.
	if (result?.startsWith('Error:')) {
		const gist = describeCall(name, args, null).gist;
		return { gist, outcome: short(firstLine(result.slice(6)).trim(), 100) };
	}
	switch (shapeOf(name)) {
		case 'ls': {
			const n = parsed && typeof parsed.total === 'number' ? parsed.total : count('entries');
			return { gist: str(args.path) || '/', outcome: counted(n, 'entry', 'entries') };
		}
		case 'find':
		case 'grep':
			return {
				gist: short(args.query),
				outcome: counted(count('matches'), 'match', 'matches'),
			};
		case 'read': {
			const offset = typeof args.offset === 'number' ? args.offset : 1;
			const lines = count('lines');
			return {
				gist: `${str(args.path)}${typeof args.offset === 'number' ? `:${offset}` : ''}`,
				// A picture has no lines to count.
				outcome:
					typeof parsed?.type === 'string'
						? parsed.type
						: lines === null
							? ''
							: `lines ${offset} to ${offset + lines - 1}`,
			};
		}
		case 'tool_search':
		case 'skill_search':
			return {
				gist: short(args.query),
				outcome: counted(count('matches'), name === 'tool_search' ? 'tool' : 'skill'),
			};
		case 'get_active_note':
			return {
				gist: '',
				outcome:
					parsed && typeof parsed.path === 'string'
						? parsed.path
						: parsed
							? 'no active note'
							: '',
			};
		case 'write':
			return { gist: str(args.path), outcome: str(parsed?.operation) };
		case 'edit': {
			const n =
				parsed && typeof parsed.replacements === 'number' ? parsed.replacements : null;
			return { gist: str(args.path), outcome: counted(n, 'replacement') };
		}
		case 'webdav_mkdir':
		case 'webdav_delete':
			return { gist: str(args.path) || '/', outcome: '' };
		case 'webdav_move':
			return { gist: `${str(args.from)} to ${str(args.to)}`, outcome: '' };
		case 'webdav_download':
		case 'webdav_upload': {
			const [from, to] =
				name === 'webdav_download'
					? [args.path, args.vault_path]
					: [args.vault_path, args.path];
			return {
				gist: `${str(from) || '/'} to ${str(to) || '/'}`,
				outcome: counted(count('files'), 'file'),
			};
		}
		case 'bash':
		case 'codemode': {
			// Its result is the output as text: the first line, and how much more there is.
			const lines = (result ?? '').split('\n').filter((l) => l.trim());
			const output = name === 'codemode' ? scriptOutput(lines) : lines;
			const more = output.length > 1 ? `, ${counted(output.length - 1, 'more line')}` : '';
			return {
				gist: short(firstLine(str(name === 'bash' ? args.command : args.code))),
				outcome: output.length ? `${short(output[0], 80)}${more}` : '',
			};
		}
		default:
			return {
				gist: short(args),
				// A result that is not JSON, as most MCP tools give, starts with what it says.
				outcome: result && !parsed ? short(firstLine(result), 80) : '',
			};
	}
}

/**
 * A script's result without what comes before its output: the lines that mark an MCP server's
 * content, and Pi's header (`Script completed`, the wall time, `Output:`). A failed script that
 * gave nothing starts with its error. Results logged before the header came start with the output.
 */
function scriptOutput(lines: string[]): string[] {
	let start = 0;
	while (lines[start]?.startsWith('[Untrusted content from MCP server ')) start++;
	if (
		/^Script (completed|failed)$/.test(lines[start] ?? '') &&
		/^Wall time /.test(lines[start + 1] ?? '') &&
		lines[start + 2] === 'Output:'
	)
		start += 3;
	if (lines[start] === 'Script error:') start++;
	return lines.slice(start);
}

/** One-line summary of a call: what it was given, and for a vault tool what it came to. */
export function summarizeCall(
	name: string,
	args: Record<string, unknown>,
	result: string | null,
): string {
	const { gist, outcome } = describeCall(name, args, result);
	const vaultTool = shapeOf(name) in TOOL_ICONS && name !== 'bash' && name !== 'codemode';
	return vaultTool && !result?.startsWith('Error:') && outcome
		? [gist, outcome].filter(Boolean).join(', ')
		: gist || outcome;
}

/**
 * A result as a person reads it, for the popover (LIB-FEAT-252): the lines read returned with
 * their numbers, the lines grep found after their paths, the paths find and ls listed, and any
 * other JSON indented. The model still gets the result as it was.
 */
export function readableResult(name: string, result: string): string {
	let parsed: unknown;
	try {
		parsed = JSON.parse(result);
	} catch {
		return result;
	}
	// A result that arrives as one JSON string, such as a command's output, reads as its text.
	if (typeof parsed === 'string') return parsed;
	if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
		return JSON.stringify(parsed, null, 2);
	const r = parsed as Record<string, unknown>;
	const list = (key: string) =>
		Array.isArray(r[key]) ? (r[key] as Record<string, unknown>[]) : null;
	const moreMatches = r.truncated === true ? '\nMore matches not shown' : '';
	switch (shapeOf(name)) {
		case 'read': {
			const lines = list('lines');
			if (!lines) break;
			const width = str(lines[lines.length - 1]?.line).length;
			const shown = lines.map((l) => `${str(l.line).padStart(width)}  ${str(l.text)}`);
			if (typeof r.nextOffset === 'number') shown.push(`Continues at line ${r.nextOffset}`);
			return shown.join('\n');
		}
		case 'grep': {
			const matches = list('matches');
			if (!matches) break;
			if (!matches.length) return 'No matches';
			return (
				matches
					.map((m) => `${str(m.path)}:${str(m.line)}  ${str(m.text).trim()}`)
					.join('\n') + moreMatches
			);
		}
		case 'find': {
			const matches = list('matches');
			if (!matches) break;
			if (!matches.length) return 'No matches';
			return matches.map((m) => str(m.path)).join('\n') + moreMatches;
		}
		case 'ls': {
			const entries = list('entries');
			if (!entries) break;
			if (!entries.length) return 'Empty folder';
			const shown = entries.map((e) =>
				e.type === 'folder' ? `${str(e.path)}/` : str(e.path),
			);
			const listed = (typeof r.offset === 'number' ? r.offset : 0) + entries.length;
			if (typeof r.total === 'number' && r.total > listed)
				shown.push(`${r.total - listed} more not listed`);
			return shown.join('\n');
		}
	}
	return JSON.stringify(parsed, null, 2);
}

export interface ToolCardData {
	toolCallId: string;
	name: string;
	args: Record<string, unknown>;
	status: ToolCardStatus;
	result: string | null;
	truncated: boolean;
	existingLength?: number;
	/** codemode: the calls its script made (LIB-FEAT-333). */
	nested?: readonly NestedToolCallRecord[];
}

/** A call a script made, as the timeline names one: `name(what it was given)`, and how it failed. */
export function nestedLine(call: NestedToolCallRecord): string {
	const gist = call.arguments
		? describeCall(call.name, call.arguments, null).gist
		: `${call.argumentsBytes ?? 0} bytes of arguments`;
	const failed =
		call.status === 'error'
			? `  failed: ${(call.error ?? '').split('\n')[0]}`
			: call.status === 'unfinished'
				? '  not finished when the script ended'
				: '';
	return `${call.name}(${gist})${failed}`;
}

/** Preview of a write, or before/after of an edit. Shared by the tool card and the approval card. */
export function renderChangePreview(
	el: HTMLElement,
	name: string,
	args: Record<string, unknown>,
	existingLength?: number,
) {
	if (name === 'write') {
		const path = str(args.path);
		const content = str(args.content);
		if (args.removed === true) {
			el.createDiv({ cls: 'librarian-change-title', text: `Remove ${path}` });
			// A folder: the files that go with it.
			if (content) {
				const files = el.createEl('details', { cls: 'librarian-change-body' });
				files.open = true;
				files.createEl('summary', { text: `${content.split('\n').length} files` });
				files.createEl('pre', { text: content });
			}
			return;
		}
		if (existingLength !== undefined || args.overwrite === true) {
			const warn = el.createDiv({ cls: 'librarian-change-warning' });
			setIcon(warn.createSpan(), 'alert-triangle');
			warn.createSpan({
				text: ` Replace entire note${existingLength !== undefined ? ` (${existingLength} to ${content.length} characters)` : ''}`,
			});
		} else {
			el.createDiv({ cls: 'librarian-change-title', text: `Create ${path}` });
		}
		const details = el.createEl('details', { cls: 'librarian-change-body' });
		details.open = content.length < 1500;
		details.createEl('summary', { text: `${content.length} characters` });
		details.createEl('pre', { text: content });
		return;
	}
	if (name === 'edit') {
		el.createDiv({ cls: 'librarian-change-title', text: str(args.path) });
		const diff = el.createDiv({ cls: 'librarian-diff' });
		const before = diff.createDiv({ cls: 'librarian-diff-before' });
		before.createDiv({ cls: 'librarian-diff-label', text: 'Before' });
		before.createEl('pre', { text: str(args.old_text) });
		const after = diff.createDiv({ cls: 'librarian-diff-after' });
		after.createDiv({ cls: 'librarian-diff-label', text: 'After' });
		after.createEl('pre', { text: str(args.new_text) });
		if (args.replace_all === true)
			diff.createDiv({ cls: 'librarian-diff-note', text: 'Replaces every occurrence.' });
	}
}

/**
 * What one tool call did, for the body of the popover its timeline chip opens (LIB-FEAT-252): the
 * change, command or arguments, then the result. The popover's header names it and its status.
 */
export function renderToolDetails(body: HTMLElement, data: ToolCardData): void {
	body.addClass('librarian-tool-details');
	const shape = shapeOf(data.name);
	if (isChange(shape, data.args)) {
		renderChangePreview(body, shape, data.args, data.existingLength);
	} else if (data.name === 'bash') {
		body.createDiv({ cls: 'librarian-tool-label', text: 'Command' });
		body.createEl('pre', { text: str(data.args.command) });
	} else if (data.name === 'codemode') {
		body.createDiv({ cls: 'librarian-tool-label', text: 'Script' });
		body.createEl('pre', { text: str(data.args.code) });
		if (data.nested?.length) {
			body.createDiv({ cls: 'librarian-tool-label', text: 'Tool calls' });
			body.createEl('pre', { text: data.nested.map(nestedLine).join('\n') });
		}
	} else {
		body.createDiv({ cls: 'librarian-tool-label', text: 'Arguments' });
		body.createEl('pre', { text: shownArgs(data.name, data.args) });
	}
	if (data.result !== null) {
		body.createDiv({ cls: 'librarian-tool-label', text: 'Result' });
		body.createEl('pre', { text: readableResult(data.name, data.result) });
		if (data.truncated)
			body.createDiv({ cls: 'librarian-tool-note', text: 'The result was truncated.' });
	}
}

export interface ApprovalCardHandlers {
	approve: () => void;
	reject: () => void;
	always: () => void;
}

/**
 * Who asks, when a sub-agent does (LIB-FEAT-140): its run's title and agent, and a way to its
 * conversation; and how many other approvals wait behind this one.
 */
export interface ApprovalAsker {
	waiting?: number;
	agent?: { title: string; type: string; open?: () => void };
}

export function renderApprovalCard(
	container: HTMLElement,
	name: string,
	args: Record<string, unknown>,
	existingLength: number | undefined,
	handlers: ApprovalCardHandlers,
	canAlways = true,
	alwaysKey = name,
	calledFrom?: string,
	asker: ApprovalAsker = {},
): HTMLElement {
	const card = container.createDiv({ cls: 'librarian-approval' });
	const title = card.createDiv({ cls: 'librarian-approval-title' });
	setIcon(title.createSpan(), toolIcon(name));
	title.createSpan({ text: ` Approve ${name}?` });
	if (asker.agent || asker.waiting) {
		const line = card.createDiv({ cls: 'librarian-approval-asker' });
		const agent = asker.agent;
		if (agent) {
			setIcon(line.createSpan({ cls: 'librarian-approval-asker-icon' }), 'bot');
			const who = `Asked by ${agent.title}${agent.type && agent.type !== agent.title ? ` (${agent.type})` : ''}`;
			if (agent.open) {
				const link = line.createEl('button', {
					cls: 'librarian-approval-asker-link',
					text: who,
				});
				link.addEventListener('click', agent.open);
			} else line.createSpan({ text: who });
		}
		if (asker.waiting)
			line.createSpan({
				cls: 'librarian-approval-waiting',
				text: `${asker.waiting} more waiting`,
			});
	}
	if (calledFrom)
		card.createDiv({ cls: 'librarian-approval-note', text: `Called from ${calledFrom}` });
	const body = card.createDiv({ cls: 'librarian-approval-body' });
	const shape = shapeOf(name);
	if (isChange(shape, args)) renderChangePreview(body, shape, args, existingLength);
	else if (name === 'bash') body.createEl('pre', { text: str(args.command) });
	else if (name === 'codemode') body.createEl('pre', { text: str(args.code) });
	else if (name === 'spawn_agent') {
		// What the agent would be asked to do, as the main agent wrote it.
		const agent = str(args.agent) || 'general-purpose';
		body.createDiv({
			cls: 'librarian-change-title',
			text: `${str(args.title) || agent} (${args.resume ? `resumes ${agent}` : agent})`,
		});
		body.createEl('pre', { text: str(args.task) });
	} else body.createEl('pre', { text: shownArgs(name, args) });
	if (name === 'bash')
		body.createDiv({
			cls: 'librarian-approval-note',
			text: 'Obsidian commands this runs are not undone by rewind.',
		});
	const path = typeof args.path === 'string' ? args.path : '';
	const alwaysAsks = name === 'write' || name === 'edit' ? alwaysAsksFor(path) : null;
	const buttons = card.createDiv({ cls: 'librarian-approval-buttons' });
	const approve = buttons.createEl('button', { cls: 'mod-cta', text: 'Approve' });
	approve.addEventListener('click', handlers.approve);
	const reject = buttons.createEl('button', { text: 'Reject' });
	reject.addEventListener('click', handlers.reject);
	if (alwaysAsks) {
		card.createDiv({ cls: 'librarian-approval-note', text: alwaysAsks });
	} else if (!canAlways) {
		card.createDiv({
			cls: 'librarian-approval-note',
			text: 'The server marks this tool destructive, so it always asks first.',
		});
	} else {
		const always = buttons.createEl('button', { text: `Always allow ${alwaysKey}` });
		always.addEventListener('click', handlers.always);
	}
	approve.focus();
	return card;
}

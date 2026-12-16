import { normalizePath } from 'obsidian';
import { isAgentsPath, isSkillsPath } from '../tools/path-policy';
import type { LibrarianSettings, ToolPermission } from '../types';

export interface ToolGroup {
	id: string;
	label: string;
	tools: readonly string[];
}

export const TOOL_GROUPS: readonly ToolGroup[] = [
	{
		id: 'read',
		label: 'Read-only tools',
		tools: ['ls', 'find', 'grep', 'read', 'get_active_note', 'tool_search', 'skill_search'],
	},
	{ id: 'write', label: 'Write tools', tools: ['write', 'edit'] },
];

/**
 * The shell. `curl` and `obsidian` are commands the model writes inside a `bash` call, not tools
 * it can reach on its own, so they get no rows of their own: the approval for the call shows the
 * whole command, URL and all, and that one decision covers everything the command then does.
 */
export const SHELL_GROUP: ToolGroup = { id: 'shell', label: 'Commands', tools: ['bash'] };

/**
 * Scripts the model writes over its other tools (LIB-FEAT-333). The row decides whether scripts
 * run at all; what a script calls is judged by the row of each tool it calls.
 */
export const CODEMODE_GROUP: ToolGroup = { id: 'codemode', label: 'Scripts', tools: ['codemode'] };

/** Tools that only read, the vault's and the storage's: all a read-only agent gets of them. */
export const READ_ONLY_TOOL_NAMES: ReadonlySet<string> = new Set([
	...TOOL_GROUPS[0]!.tools,
	'webdav_ls',
	'webdav_read',
]);

export type ToolGroupDisplayPermission = ToolPermission | 'mixed';

export const PERMISSION_LABELS: Record<ToolPermission, string> = {
	always_allow: 'Always allow',
	approval_required: 'Ask first',
	blocked: 'Blocked',
};

/** Lucide icon and the tooltip line shown under the label in the settings control. */
export const PERMISSION_ICONS: Record<ToolPermission, string> = {
	always_allow: 'circle-check',
	approval_required: 'hand',
	blocked: 'ban',
};

export const PERMISSION_DESCRIPTIONS: Record<ToolPermission, string> = {
	always_allow: 'Runs without asking.',
	approval_required: 'Asks you before every call.',
	blocked: 'Hidden from the model.',
};

/** Same normalization as checkPath, so "./AGENTS.md " cannot slip past the forced approval. */
function segmentsOf(path: string): string[] {
	return normalizePath(path.trim())
		.split('/')
		.filter((s) => s.length > 0 && s !== '.');
}

export function isRootAgentsMd(path: string): boolean {
	const segments = segmentsOf(path);
	return segments.length === 1 && segments[0]!.toLowerCase() === 'agents.md';
}

/**
 * Why a change to this path always asks, whatever its tool's row says: the vault root AGENTS.md,
 * the sub-agent definitions and the skills steer later turns. Null for any other path.
 */
export function alwaysAsksFor(path: string): string | null {
	if (isRootAgentsMd(path)) return 'Changes to the vault root AGENTS.md always ask first.';
	const normalized = segmentsOf(path).join('/');
	if (isAgentsPath(normalized)) return 'Changes to sub-agent definitions always ask first.';
	return isSkillsPath(normalized) ? 'Changes to skills always ask first.' : null;
}

export class ToolPermissionManager {
	/** Groups beyond the built-in vault tools (one per MCP server) and tools that never get Always allow. */
	private extraGroups: () => ToolGroup[] = () => [];
	private alwaysAsk: () => ReadonlySet<string> = () => new Set();
	private keyFor: (tool: string, args: unknown) => string | null = () => null;
	private readsOnly: () => ReadonlySet<string> = () => new Set();

	constructor(
		private readonly settings: () => LibrarianSettings,
		private readonly save: () => Promise<void>,
	) {}

	/**
	 * `keyFor` may name another settings key that governs one concrete call, such as a skill's
	 * key when `read` opens a file inside that skill's folder. `readsOnly` names extra tools that
	 * only fetch or read, such as an MCP server's search and get tools: with nothing stored they
	 * run without asking, like the built-in read-only tools (LIB-FEAT-210).
	 */
	attachExtras(
		groups: () => ToolGroup[],
		alwaysAsk: () => ReadonlySet<string>,
		keyFor?: (tool: string, args: unknown) => string | null,
		readsOnly?: () => ReadonlySet<string>,
	): void {
		this.extraGroups = groups;
		this.alwaysAsk = alwaysAsk;
		if (keyFor) this.keyFor = keyFor;
		if (readsOnly) this.readsOnly = readsOnly;
	}

	/** The settings key a call is judged and "Always allow" is stored under. */
	permissionKey(tool: string, args: unknown): string {
		return this.keyFor(tool, args) ?? tool;
	}

	groups(): ToolGroup[] {
		return [...TOOL_GROUPS, ...this.extraGroups()];
	}

	get(tool: string): ToolPermission {
		const stored = this.settings().toolPermissions.byTool[tool];
		if (stored) return stored;
		return this.readsOnly().has(tool) ? 'always_allow' : 'approval_required';
	}

	/** False for tools a server marks destructive: they can be allowed once or blocked, never always. */
	canAlwaysAllow(tool: string): boolean {
		return !this.alwaysAsk().has(tool);
	}

	/**
	 * Permission for one concrete call. Writing the vault root AGENTS.md always asks, because that
	 * file steers every later turn.
	 */
	resolve(tool: string, args: unknown): ToolPermission {
		// A blocked tool row wins over a narrower key, such as the key of a skill being read.
		if (this.get(tool) === 'blocked') return 'blocked';
		const key = this.permissionKey(tool, args);
		const stored = this.get(key);
		if (stored === 'blocked') return 'blocked';
		// A tool a server marks destructive always asks, even if its row says Always allow. The
		// narrower key gets the same check.
		if (!this.canAlwaysAllow(tool) || !this.canAlwaysAllow(key)) return 'approval_required';
		if (tool === 'write' || tool === 'edit') {
			const path = (args as { path?: unknown } | null)?.path;
			if (typeof path === 'string' && alwaysAsksFor(path)) return 'approval_required';
		}
		return stored;
	}

	async setTool(tool: string, permission: ToolPermission): Promise<void> {
		this.settings().toolPermissions.byTool[tool] = permission;
		await this.save();
	}

	async setGroup(groupId: string, permission: ToolPermission): Promise<void> {
		const group = this.groups().find((g) => g.id === groupId);
		if (!group) throw new Error(`Unknown tool group: ${groupId}`);
		for (const tool of group.tools) this.settings().toolPermissions.byTool[tool] = permission;
		await this.save();
	}

	getGroupDisplay(groupId: string): ToolGroupDisplayPermission {
		const group = this.groups().find((g) => g.id === groupId);
		if (!group) throw new Error(`Unknown tool group: ${groupId}`);
		if (group.tools.length === 0) return 'approval_required';
		const values = new Set(group.tools.map((t) => this.get(t)));
		return values.size === 1 ? [...values][0]! : 'mixed';
	}

	/** Tools the model may see. Blocked tools are left out of the schema list entirely. */
	getExposedTools<T extends { name: string }>(allTools: T[]): T[] {
		return allTools.filter((t) => this.get(t.name) !== 'blocked');
	}

	/** Second line of defence for stale calls: throws for a blocked tool. */
	assertExecutable(tool: string): void {
		if (this.get(tool) === 'blocked') throw new Error('Tool blocked by settings');
	}
}

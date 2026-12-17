import { DEFAULT_SYSTEM_PROMPT } from './agent/prompt';

/** Chat Completions (`/chat/completions`), which every OpenAI-compatible server speaks. */
export const COMPLETIONS_API = 'openai-completions';
/** OpenAI's Responses API (`/responses`), which newer reasoning models need to call tools (LIB-FEAT-247). */
export const RESPONSES_API = 'openai-responses';
export type ApiType = typeof COMPLETIONS_API | typeof RESPONSES_API | (string & {});
export type TransportMode = 'auto' | 'requestUrl' | 'fetch';
export type InputModality = 'text' | 'image';
export type ThinkingLevel = 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
export type ToolPermission = 'always_allow' | 'approval_required' | 'blocked';
/** How a batch of tool calls runs; a batch with any sequential tool runs sequentially (Pi). */
export type ToolExecutionMode = 'parallel' | 'sequential';
/**
 * How the model reaches a tool, Pi's MCP `exposure`: declared to it upfront (`direct`), called
 * from codemode scripts and listed in the codemode section (`codemode`), or declared once
 * tool_search finds it (`deferred`). Scripts call all three; tool_search finds the last two. Pi's
 * `hidden` is the Blocked permission here.
 */
export type ToolExposure = 'direct' | 'codemode' | 'deferred';

/** Pi's `codemode` settings. */
export interface CodemodeSettings {
	/**
	 * `on`: the declared tools a script gets a value from say what it resolves to, and the
	 * codemode section lists the tools that are not declared. `only`: the `direct` tools scripts
	 * can call are left out of the requests and listed in the section with their declarations, so
	 * the model reaches them through codemode.
	 */
	mode: 'on' | 'only';
	/**
	 * Estimated tokens (characters / 4) the codemode section may spend on the declarations of the
	 * tools it lists; past it, a tool is named or only its namespace is listed.
	 */
	inlineBudget: number;
}
export type ToolName =
	| 'ls'
	| 'find'
	| 'grep'
	| 'read'
	| 'get_active_note'
	| 'write'
	| 'edit'
	| 'tool_search'
	| 'skill_search';
export type McpAuthMode = 'oauth' | 'apiKey' | 'none';

/** A remote MCP server reached over Streamable HTTP. Credentials live in SecretStorage. */
/** One tool of an MCP server as Settings lists it (issue #79). */
export interface McpToolSummary {
	name: string;
	title?: string;
	description?: string;
	/** `read` runs without asking on a new install; `destructive` can never be always allowed. */
	kind?: 'read' | 'destructive';
}

export interface McpServerConfig {
	/** Lowercase letters, digits and hyphens; it prefixes every tool name and secret id. */
	id: string;
	name: string;
	url: string;
	auth: McpAuthMode;
	enabled: boolean;
	/**
	 * An OAuth client the user made in the server's console (Google), used instead of registering
	 * one. Its secret stays in SecretStorage on each device.
	 */
	oauthClientId?: string;
	/** Fingerprint of each tool declaration as last seen, keyed by exposed tool name. */
	toolHashes: Record<string, string>;
	/** Its tools as it last listed them, to show while it is not connected (issue #79). */
	knownTools?: McpToolSummary[];
	/** When it listed them, in milliseconds. */
	toolsSeenAt?: number;
	/** How the model reaches its tools, where a tool has no choice of its own; absent: codemode. */
	exposure?: ToolExposure;
}

/** One WebDAV storage such as a NAS. The password lives in SecretStorage, never here. */
export interface WebDavSettings {
	enabled: boolean;
	/** Storage root; tool paths are relative to it. */
	url: string;
	/** Empty means no authentication. */
	username: string;
}

export const TOOL_NAMES: readonly ToolName[] = [
	'ls',
	'find',
	'grep',
	'read',
	'get_active_note',
	'write',
	'edit',
	'tool_search',
	'skill_search',
];

/** How a sub-agent runs (LIB-FEAT-329); an absent field leaves it to the next that says. */
export interface AgentRunSettings {
	/** `<provider id>/<model id>`, or a model id or name; absent means the main agent's model. */
	model?: string;
	/** Absent means the main agent's thinking level. */
	effort?: ThinkingLevel;
	/** Absent means the provider's. */
	temperature?: number;
	/** Turns with tool calls before it stops and answers with what it has; 0 means no limit. */
	maxTurns?: number;
}

export const THINKING_LEVELS: readonly ThinkingLevel[] = [
	'off',
	'minimal',
	'low',
	'medium',
	'high',
	'xhigh',
	'max',
];

export interface ProviderCompat {
	supportsStore?: boolean;
	supportsDeveloperRole?: boolean;
	supportsReasoningEffort?: boolean;
	supportsUsageInStreaming?: boolean;
	supportsFinishReason?: boolean;
	supportsStrictMode?: boolean;
	maxTokensField?: 'max_tokens' | 'max_completion_tokens';
	requiresToolResultName?: boolean;
	requiresAssistantAfterToolResult?: boolean;
	requiresThinkingAsText?: boolean;
	requiresReasoningContentOnAssistantMessages?: boolean;
	thinkingFormat?: string;
	/** Prompt cache markers the endpoint needs. Anthropic-style `cache_control` is the only known format. */
	cacheControlFormat?: 'anthropic';
}

export interface ModelCost {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
}

export interface ModelConfig {
	id: string;
	name: string;
	api?: ApiType;
	toolCalling: boolean;
	reasoning: boolean;
	input: InputModality[];
	contextWindow: number;
	maxTokens: number;
	thinkingLevelMap?: Partial<Record<ThinkingLevel, string | null>>;
	cost: ModelCost;
	samplingParams?: Record<string, unknown>;
	compat?: ProviderCompat;
}

export interface RequestDefaults {
	temperature?: number;
	topP?: number;
	topK?: number;
	minP?: number;
	maxTokens?: number;
	thinkingLevel?: ThinkingLevel;
	stream?: boolean;
	timeoutMs: number;
	maxRetries: number;
	extraBody?: Record<string, unknown>;
}

export interface ProviderConfig {
	id: string;
	name: string;
	baseUrl: string;
	api: ApiType;
	secretId: string;
	authHeader: boolean;
	transport: TransportMode;
	compat: ProviderCompat;
	models: ModelConfig[];
	requestDefaults: RequestDefaults;
}

export interface ContextSettings {
	warningAt: number;
	compactAt: number;
	reserveOutputTokens: 'model-max' | number;
	safetyMarginTokens: number;
}

export interface ToolPermissionSettings {
	/** Keyed by tool name; MCP tools use `<server id>__<tool>`. Unknown names ask first. */
	byTool: Record<string, ToolPermission>;
}

export interface LibrarianSettings {
	version: number;
	providers: ProviderConfig[];
	activeProviderId: string | null;
	activeModelId: string | null;
	toolPermissions: ToolPermissionSettings;
	/** Default for a batch of tool calls. */
	toolExecution: ToolExecutionMode;
	/** Per tool; a tool absent here keeps its own default (write, edit and MCP tools: sequential). */
	toolExecutionByTool: Record<string, ToolExecutionMode>;
	/**
	 * Per skill under `skill:<name>`; absent means deferred (found through skill_search). It
	 * held the tools' choice too before MCP tools had an exposure; `toolExposure` holds that now.
	 */
	toolDeferredByTool: Record<string, boolean>;
	/**
	 * Per tool; absent means its MCP server's exposure, and for other tools `direct` for
	 * DEFAULT_LISTED_TOOLS and `deferred` for the rest.
	 */
	toolExposure: Record<string, ToolExposure>;
	codemode: CodemodeSettings;
	mcpServers: McpServerConfig[];
	webdav: WebDavSettings;
	/** Where "Open chat" puts the view when none is open yet. */
	chatLocation: 'sidebar' | 'tab';
	/** Vault folder whose notes become `/<name>` prompt commands. */
	commandsFolder: string;
	/** Turns with tool calls before a run stops and waits; 0 means no limit. */
	maxIterations: number;
	repeatedFailureLimit: number;
	/** Sub-agents that run at once; further spawn_agent calls wait for a slot (LIB-FEAT-139). */
	maxSubagents: number;
	/** What every sub-agent runs with where neither its entry nor its file says (LIB-FEAT-329). */
	subagentDefaults: AgentRunSettings;
	/** Per agent name, set under Sub-agents in Settings; it goes before what the agent's file says. */
	subagentSettings: Record<string, AgentRunSettings>;
	useVaultAgentsMd: boolean;
	/**
	 * The Custom system prompt, which every request starts with ahead of the vault root AGENTS.md.
	 * Absent while the user has not changed the default (DEFAULT_SYSTEM_PROMPT), so a new release
	 * can improve it; `systemPromptOf` reads it.
	 */
	systemPrompt?: string;
	context: ContextSettings;
	toolResultMaxChars: number;
	listLimit: number;
	grepLimit: number;
	readLineLimit: number;
	/**
	 * API keys, passwords and client secrets sealed with the sync passphrase (`enc1.…`), so the
	 * vault's sync carries them to every device that knows the passphrase (LIB-FEAT-233).
	 */
	sealedSecrets?: string;
	/** MCP sign-ins a desktop made for another device, by server id, until one takes it (LIB-FEAT-234). */
	oauthHandoffs?: Record<string, OAuthHandoff>;
}

/** One sign-in waiting for another device: a grant of its own, sealed with the sync passphrase. */
export interface OAuthHandoff {
	/** The device that made it, which never takes it back. */
	from: string;
	/** Tells a taken hand-over from a new one, so a stale copy that sync brings back is ignored. */
	nonce: string;
	/** `{ client, tokens }`, sealed. */
	sealed: string;
	createdAt: string;
}

/**
 * A new install reads without asking and asks before anything that changes or runs (LIB-ADR-026),
 * on the WebDAV storage too; MCP tools that only read get the same default from McpManager
 * (LIB-ADR-029).
 */
export const DEFAULT_TOOL_PERMISSIONS: ToolPermissionSettings = {
	byTool: {
		ls: 'always_allow',
		find: 'always_allow',
		grep: 'always_allow',
		read: 'always_allow',
		get_active_note: 'always_allow',
		tool_search: 'always_allow',
		skill_search: 'always_allow',
		webdav_ls: 'always_allow',
		webdav_read: 'always_allow',
		write: 'approval_required',
		edit: 'approval_required',
		bash: 'approval_required',
		// A script can do nothing but call tools, and each of those calls is judged on its own.
		codemode: 'always_allow',
	},
};

/** The tools a new install lists upfront; everything else waits for tool_search (LIB-ADR-026). */
export const DEFAULT_LISTED_TOOLS: ReadonlySet<string> = new Set([
	'ls',
	'find',
	'grep',
	'read',
	'write',
	'edit',
	'bash',
	'codemode',
	'skill_search',
	// Listed, or the model would not think of splitting work it was not told to split.
	'spawn_agent',
]);

export const DEFAULT_REQUEST_DEFAULTS: RequestDefaults = {
	stream: true,
	timeoutMs: 120000,
	maxRetries: 2,
};

export const DEFAULT_SETTINGS: LibrarianSettings = {
	version: 1,
	providers: [],
	activeProviderId: null,
	activeModelId: null,
	toolPermissions: DEFAULT_TOOL_PERMISSIONS,
	toolExecution: 'parallel',
	toolExecutionByTool: {},
	toolDeferredByTool: {},
	toolExposure: {},
	codemode: { mode: 'on', inlineBudget: 0 },
	mcpServers: [],
	webdav: { enabled: false, url: '', username: '' },
	chatLocation: 'sidebar',
	commandsFolder: 'Librarian/commands',
	maxIterations: 0,
	repeatedFailureLimit: 3,
	maxSubagents: 3,
	// An agent that runs into its limit answers with what it has, and can be resumed (issue #77).
	subagentDefaults: { maxTurns: 50 },
	subagentSettings: {},
	useVaultAgentsMd: true,
	context: {
		warningAt: 0.7,
		compactAt: 0.85,
		reserveOutputTokens: 'model-max',
		safetyMarginTokens: 4096,
	},
	toolResultMaxChars: 8000,
	listLimit: 100,
	grepLimit: 20,
	readLineLimit: 200,
};

const EXPOSURES: ReadonlySet<unknown> = new Set<ToolExposure>(['direct', 'codemode', 'deferred']);

function isExposure(value: unknown): value is ToolExposure {
	return EXPOSURES.has(value);
}

/** Pi's `readMode` and `readInlineBudget`: `only` or `on`, and a budget that is a number of 0 or more. */
function codemodeOf(stored: Partial<CodemodeSettings> | undefined): CodemodeSettings {
	const budget = stored?.inlineBudget;
	return {
		mode: stored?.mode === 'only' ? 'only' : DEFAULT_SETTINGS.codemode.mode,
		inlineBudget:
			typeof budget === 'number' && Number.isFinite(budget) && budget >= 0
				? budget
				: DEFAULT_SETTINGS.codemode.inlineBudget,
	};
}

/**
 * Before MCP tools had an exposure, a tool was listed or deferred (`toolDeferredByTool`): that
 * choice becomes its exposure, `direct` or `deferred`, and the skills keep theirs. A tool without
 * one takes the default, which for an MCP tool is now its server's, `codemode` unless set.
 */
function exposureOf(
	s: Partial<LibrarianSettings>,
): Pick<LibrarianSettings, 'toolDeferredByTool' | 'toolExposure'> {
	// A value that is none of the three, such as Pi's `hidden` copied over, is dropped.
	const toolExposure = Object.fromEntries(
		Object.entries(s.toolExposure ?? {}).filter(([, e]) => isExposure(e)),
	);
	const toolDeferredByTool: Record<string, boolean> = {};
	for (const [key, deferred] of Object.entries(s.toolDeferredByTool ?? {})) {
		if (key.startsWith('skill:')) toolDeferredByTool[key] = deferred;
		else toolExposure[key] ??= deferred ? 'deferred' : 'direct';
	}
	return { toolDeferredByTool, toolExposure };
}

/** Deep-ish merge of stored data over the defaults so that new fields get their default. */
export function mergeSettings(stored: unknown): LibrarianSettings {
	// Before 2.15.0 the user's prompt came after the built-in one and AGENTS.md as an addition.
	const { customSystemPrompt: legacyPrompt, ...s } = (stored ??
		{}) as Partial<LibrarianSettings> & {
		customSystemPrompt?: unknown;
	};
	if (s.systemPrompt === undefined && typeof legacyPrompt === 'string' && legacyPrompt.trim())
		s.systemPrompt = `${DEFAULT_SYSTEM_PROMPT}\n\n${legacyPrompt.trim()}`;
	const byTool = { ...DEFAULT_TOOL_PERMISSIONS.byTool, ...(s.toolPermissions?.byTool ?? {}) };
	// Settings written before 1.8.0 kept this choice per provider as `parallelReadTools`.
	const legacySequential = (s.providers ?? []).some(
		(p) =>
			(p.requestDefaults as { parallelReadTools?: boolean } | undefined)
				?.parallelReadTools === false,
	);
	return {
		...DEFAULT_SETTINGS,
		...s,
		toolExecution: s.toolExecution ?? (legacySequential ? 'sequential' : 'parallel'),
		toolExecutionByTool: { ...(s.toolExecutionByTool ?? {}) },
		...exposureOf(s),
		codemode: codemodeOf(s.codemode),
		toolPermissions: { byTool },
		context: { ...DEFAULT_SETTINGS.context, ...(s.context ?? {}) },
		mcpServers: (s.mcpServers ?? []).map(({ exposure, ...m }) => ({
			...m,
			...(isExposure(exposure) ? { exposure } : {}),
			toolHashes: m.toolHashes ?? {},
		})),
		webdav: { ...DEFAULT_SETTINGS.webdav, ...(s.webdav ?? {}) },
		subagentDefaults: { ...DEFAULT_SETTINGS.subagentDefaults, ...(s.subagentDefaults ?? {}) },
		subagentSettings: { ...(s.subagentSettings ?? {}) },
		providers: (s.providers ?? []).map((p) => ({
			...p,
			compat: p.compat ?? {},
			models: p.models ?? [],
			requestDefaults: { ...DEFAULT_REQUEST_DEFAULTS, ...(p.requestDefaults ?? {}) },
		})),
	};
}

export function newProvider(id: string): ProviderConfig {
	return {
		id,
		name: id,
		baseUrl: '',
		api: 'openai-completions',
		secretId: `vault-librarian-${id}`,
		authHeader: true,
		transport: 'auto',
		compat: {},
		models: [],
		requestDefaults: { ...DEFAULT_REQUEST_DEFAULTS },
	};
}

export function newModel(id: string): ModelConfig {
	return {
		id,
		name: id,
		toolCalling: true,
		reasoning: false,
		input: ['text'],
		contextWindow: 128000,
		maxTokens: 8192,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	};
}

export const MCP_SERVER_ID_PATTERN = /^[a-z0-9-]{1,32}$/;

export function newMcpServer(name: string): McpServerConfig {
	const slug = name
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, '-')
		.replace(/^-+|-+$/g, '')
		.slice(0, 24);
	const suffix = Math.random().toString(36).slice(2, 6);
	return {
		id: slug ? `${slug}-${suffix}` : `mcp-${suffix}`,
		name,
		url: '',
		auth: 'oauth',
		enabled: true,
		toolHashes: {},
	};
}

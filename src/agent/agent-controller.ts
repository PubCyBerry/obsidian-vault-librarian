import {
	Agent,
	type AgentMessage,
	type AgentTool,
	runToolCall,
	type StreamFn,
} from '@earendil-works/pi-agent-core';
import type { AssistantMessage, ImageContent } from '@earendil-works/pi-ai';
import type { DiscoveryNamespace } from '@earendil-works/pi-codemode/discovery';
import type { App } from 'obsidian';
import type { CompactionResult, ContextManager, ContextUsage } from '../context/context-manager';
import type { ToolPermissionManager } from '../permissions/tool-permission-manager';
import {
	type ActiveSelection,
	clampThinkingLevel,
	effectiveRequestOptions,
	type PiModel,
	type ProviderManager,
	toPiModel,
} from '../provider/provider-manager';
import type { TransportRouter } from '../provider/transport';
import { contentHash, replay, type SessionManager } from '../session/session-manager';
import type {
	AgentOutcome,
	IndexedEvent,
	SessionEvent,
	SessionEventInput,
	SessionMetadata,
} from '../session/session-types';
import type { SecretStore } from '../storage/secret-store';
import { CODEMODE_NAME, type PendingNamespace, type ScriptHost } from '../tools/codemode';
import { type CodemodeView, codemodeSection, offeredTools } from '../tools/codemode-section';
import { loadImage, type ScratchReader } from '../tools/media';
import { withFileMutationQueue } from '../tools/mutation-queue';
import { isBinaryPath, isWritableHiddenPath } from '../tools/path-policy';
import { cutAt } from '../tools/registry';
import type { LibrarianSettings, ThinkingLevel, ToolExposure } from '../types';
import { appIsHidden, noteVisibility, whenVisible } from '../visibility';
import type { AgentDefinition } from './agent-definitions';
import { ApprovalQueue, type ApprovalRequest, type CallOrigin } from './approval-queue';
import { type NestedAgentsMd, neutralizeTags } from './nested-agents-md';
import { type PromptManager, systemPromptOf } from './prompt';
import { generateTitle } from './session-title';
import { type Slots, SPAWN_AGENT_NAME, type SpawnArgs, type SubagentState } from './subagent';
import { SubagentRunner } from './subagent-runner';
import {
	assistantEvent,
	freshLimits,
	hashText,
	messageOf,
	RETRY_DELAY_MS,
	resultImages,
	resultNestedCalls,
	resultStore,
	rewriteProviderError,
	scriptStore,
	TurnRecovery,
	textOf,
	withErrorPrefix,
} from './turn';

export type { ApprovalDecision, ApprovalRequest } from './approval-queue';
export { assistantEvent, findModel, responsesReplay, rewriteProviderError } from './turn';

export type AgentUiState =
	| 'idle'
	| 'requesting'
	| 'streaming'
	| 'tool-running'
	| 'awaiting-approval'
	| 'compacting'
	| 'error'
	| 'no-key'
	| 'model-unavailable';

/** What a compaction did: replaced the history, found nothing to replace, or failed and left it. */
export type CompactOutcome = 'compacted' | 'nothing' | 'failed';

export type ToolCardStatus =
	| 'pending'
	| 'awaiting-approval'
	| 'running'
	| 'ok'
	| 'failed'
	| 'rejected'
	| 'blocked'
	| 'expired'
	| 'skipped';

/** A message sent while a turn runs. `now` puts it before the next tool call (LIB-FEAT-185). */
export interface QueuedMessage {
	id: number;
	text: string;
	images: string[];
	now: boolean;
}

/**
 * A message on its way to the model as a user message: one the user sent, or with `agent` the
 * word that a sub-agent has finished (LIB-FEAT-311).
 */
interface Outgoing {
	text: string;
	images: string[];
	agent?: AgentOutcome;
}

/** The result a call gets when a Send now message goes first. */
export const SKIPPED_RESULT =
	'Skipped: the user sent a new message before this call ran. Read it, then call the tool again only if it still applies.';

/** The outcome of the permission gate for one call. */
export type Gate = { ok: true } | { ok: false; reason: string; status: ToolCardStatus };

export interface RewindPreview {
	toEventIndex: number;
	turns: number;
	changes: { path: string; toolCallId: string }[];
	userText: string;
}

export interface RewindResult {
	reverted: string[];
	unchanged: { path: string; reason: string }[];
	userText: string;
}

export type ControllerEvent =
	| { type: 'state'; state: AgentUiState }
	| { type: 'session'; session: SessionMetadata | null }
	| { type: 'events'; events: IndexedEvent[] }
	| { type: 'stream'; message: AssistantMessage | null }
	| { type: 'tool-status'; toolCallId: string; status: ToolCardStatus }
	| { type: 'approval'; request: ApprovalRequest | null }
	| { type: 'usage'; usage: ContextUsage | null }
	| { type: 'notice'; message: string }
	| { type: 'error'; message: string }
	| { type: 'queue'; queue: readonly QueuedMessage[] }
	/** Queued messages the run did not send (Stop, an error, a session switch): back to the composer. */
	| { type: 'unsent'; messages: QueuedMessage[] }
	/** A sub-agent of this run started, moved on or ended (LIB-FEAT-140). */
	| { type: 'agent'; agent: SubagentState }
	/** The session got the name its first message suggested (LIB-FEAT-325). */
	| { type: 'title'; title: string };

export interface ControllerDeps {
	app: App;
	settings: () => LibrarianSettings;
	saveSettings: () => Promise<void>;
	sessions: SessionManager;
	context: ContextManager;
	permissions: ToolPermissionManager;
	providers: ProviderManager;
	transport: TransportRouter;
	prompt: PromptManager;
	secrets: SecretStore;
	/** Vault tools plus whatever MCP servers currently offer; read fresh on every turn. */
	tools: () => AgentTool[];
	/** Resolves once `tools` holds what the MCP servers offer; a turn waits for it, or for Stop. */
	toolsReady?: () => Promise<void>;
	/** The `# Skills` section: listed skills and how to find the deferred ones; empty when none is usable. */
	skillCatalog: () => string;
	/** AGENTS.md files below the vault root and on the storage, delivered as tools reach them. */
	nestedAgentsMd?: NestedAgentsMd;
	/** A sub-agent definition by name, built in or from `.agents/agents` (LIB-FEAT-268). */
	agentDefinition?: (name: string) => AgentDefinition | undefined;
	/** Every registered tool, deferred ones too, for an agent that lists the tools it uses. */
	registeredTools?: () => AgentTool[];
	/** Whether a tool only reads, for an agent that may only read (permissionMode plan). */
	readsOnly?: (name: string) => boolean;
	/** The instructions of a skill an agent preloads, or null when it cannot be used. */
	skillActivation?: (name: string) => Promise<string | null>;
	/** A rewind changed sub-agent definitions or skill files: read them again (LIB-FEAT-283). */
	hiddenFilesChanged?: (paths: string[]) => Promise<unknown>;
	/** Places for sub-agents, one set for every session on the device (LIB-FEAT-274). */
	agentSlots?: Slots;
	/** The conversation's shell scratch files, for a picture the model read from /tmp. */
	scratch?: ScratchReader;
	/**
	 * How the model reaches each tool, the namespace of an MCP tool, and the MCP servers still
	 * connecting, for codemode (codemode-section.ts). Without it the offered tools are `direct`.
	 */
	codemode?: {
		exposureOf(name: string): ToolExposure;
		namespaceOf?(name: string): DiscoveryNamespace | undefined;
		pending?(): PendingNamespace[];
	};
}

/** A snapshot's afterHash when the change removed the note; no content hash looks like it. */
const REMOVED = 'removed';

/** Device-local: the sessions whose turn runs, so a killed app can finish them on the next start. */
export const ACTIVE_TURNS_KEY = 'librarian-active-turns';
/** Up to 2.16.1 only one session could run, kept under this key; it is read once and dropped. */
export const ACTIVE_TURN_KEY = 'librarian-active-turn';

type LocalStore = Pick<App, 'loadLocalStorage' | 'saveLocalStorage'>;

function activeTurns(app: LocalStore): string[] {
	const stored: unknown = app.loadLocalStorage(ACTIVE_TURNS_KEY);
	return Array.isArray(stored) ? stored.filter((id): id is string => typeof id === 'string') : [];
}

/** Notes a session's turn as running, or as over. */
export function markActiveTurn(app: LocalStore, sessionId: string, running: boolean): void {
	const others = activeTurns(app).filter((id) => id !== sessionId);
	const next = running ? [...others, sessionId] : others;
	app.saveLocalStorage(ACTIVE_TURNS_KEY, next.length ? next : null);
}

/** The sessions whose turn was running when the app last went away, oldest first; forgotten now. */
export function takeActiveTurns(app: LocalStore): string[] {
	const legacy: unknown = app.loadLocalStorage(ACTIVE_TURN_KEY);
	const ids = [...(typeof legacy === 'string' && legacy ? [legacy] : []), ...activeTurns(app)];
	app.saveLocalStorage(ACTIVE_TURN_KEY, null);
	app.saveLocalStorage(ACTIVE_TURNS_KEY, null);
	return [...new Set(ids)];
}

export const BACKGROUND_RESUME_NOTICE =
	'The app was in the background. Continuing where it stopped.';
export const INTERRUPTED_RESUME_NOTICE = 'Continuing the request that was interrupted.';
export const STREAM_CUT_NOTICE = 'The connection dropped mid-response. Retrying once.';

/**
 * An unfinished turn: the last thing in the log is something the model still owes an answer for.
 * Events that carry no conversation (approvals, snapshots, renames) are skipped.
 */
export function hasUnfinishedTurn(events: IndexedEvent[]): boolean {
	for (let i = events.length - 1; i >= 0; i--) {
		const e = events[i]!.event;
		if (e.type === 'user' || e.type === 'tool_result') return true;
		// A response that stopped to call tools is only half a turn; anything else closed it.
		if (e.type === 'assistant') return e.stopReason === 'toolUse';
		if (e.type === 'compaction' || e.type === 'rewind') return false;
	}
	return false;
}

export class AgentController {
	state: AgentUiState = 'idle';
	session: SessionMetadata | null = null;
	events: IndexedEvent[] = [];
	usage: ContextUsage | null = null;
	/** One approval card at a time, for the main agent, the sub-agents and the shell alike. */
	private readonly approvals: ApprovalQueue;
	private readonly subagents = new SubagentRunner(this);
	/** Provider and model the current session runs on; may differ from the settings default. */
	selection: ActiveSelection | undefined;
	/** The level picked, kept across models so that switching back finds it again. */
	thinkingLevel: ThinkingLevel = 'off';

	/**
	 * The level the model gets and the chat shows: one the model cannot take moves to the nearest
	 * one it can, as pi-ai moves it (LIB-FEAT-293). Off on a model that cannot stop thinking is its
	 * lowest level rather than no effort at all, which would leave the model at its own default.
	 */
	get effectiveThinkingLevel(): ThinkingLevel {
		return this.selection
			? clampThinkingLevel(this.selection.model, this.thinkingLevel)
			: this.thinkingLevel;
	}

	private agent: Agent | null = null;
	private readonly listeners = new Set<(event: ControllerEvent) => void>();
	private readonly toolStatus = new Map<string, ToolCardStatus>();
	readonly truncatedResults = new Set<string>();
	private readonly pendingSnapshots = new Map<string, { path: string; content: string | null }>();
	/**
	 * What each script has called, for the folder rules its result brings. afterToolCall drops
	 * the entry, and every call that ran reaches it; a turn's end does not, since a sub-agent's
	 * script may outlast the main agent's turn.
	 */
	private readonly scriptCalls = new Map<string, { name: string; args: unknown }[]>();
	/** The main agent's limits for the turn now running; each sub-agent keeps its own. */
	private loop = freshLimits();
	/** Whether and how a failed request is asked again (turn.ts). */
	private readonly recovery = new TurnRecovery();
	private stopRequested = false;
	/** Aborts on Stop what the run waits for outside Pi, such as the app's return; only this run's. */
	private halt: AbortController | null = null;
	private wakeLock: WakeLockSentinel | null = null;
	/** Messages sent while a turn runs, oldest first. Memory only: they do not survive a restart. */
	queue: QueuedMessage[] = [];
	private queueSeq = 0;
	/** Messages handed to Pi for the next request, logged once Pi adds them. */
	private readonly steered = new Map<AgentMessage, Outgoing>();
	/** Ends the wait of a run whose main agent has answered while its sub-agents work on. */
	private wakeRun: (() => void) | null = null;
	/** Set while a turn and the queued turns after it run; one run as far as the UI goes. */
	private driving: Promise<void> | null = null;
	/** The last request of the turn failed for good, so the queue goes back to the composer. */
	private runFailed = false;
	/** When the request now on its way went out, and when its first piece came (LIB-FEAT-306). */
	private requestSentAt = 0;
	private firstPieceAt = 0;

	constructor(readonly deps: ControllerDeps) {
		this.approvals = new ApprovalQueue({
			app: deps.app,
			permissions: deps.permissions,
			emit: (event) => this.emit(event),
		});
	}

	// Running while the app is away

	/** Fed by the plugin from the document's `visibilitychange`. */
	onVisibilityChange(): void {
		noteVisibility();
		if (appIsHidden()) {
			this.recovery.hiddenDuringRequest = true;
			// The screen lock is dropped by the browser whenever the page hides; forget ours.
			this.wakeLock = null;
			return;
		}
		void this.acquireWakeLock();
	}

	/** Keeps the screen awake while a turn runs, so the phone does not sleep the app mid-answer. */
	private async acquireWakeLock(): Promise<void> {
		// A desktop window that hides loses its lock without counting as away, so ask again then.
		if (!this.agent || (this.wakeLock && !this.wakeLock.released) || appIsHidden()) return;
		try {
			const lock = await navigator.wakeLock.request('screen');
			// The turn may have ended while the request was in flight.
			if (!this.agent) void lock.release().catch(() => {});
			else this.wakeLock = lock;
		} catch {
			// Older WebViews have no wake lock, and the platform may refuse one. The turn runs anyway.
		}
	}

	private releaseWakeLock(): void {
		const lock = this.wakeLock;
		this.wakeLock = null;
		void lock?.release().catch(() => {});
	}

	subscribe(listener: (event: ControllerEvent) => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	emit(event: ControllerEvent): void {
		if (event.type === 'state') this.state = event.state;
		for (const l of this.listeners) l(event);
	}

	get isRunning(): boolean {
		return this.driving !== null;
	}

	/** Stop was pressed for the run now ending, or the last one. */
	get stopping(): boolean {
		return this.stopRequested;
	}

	/** A sub-agent session this conversation started, for the permission of a spawn_agent resume. */
	ownsAgentSession(id: string): boolean {
		for (const run of this.agents.values()) if (run.sessionId === id) return true;
		return this.events.some(
			(e) => e.event.type === 'tool_result' && e.event.agentSession === id,
		);
	}

	toolStatusOf(id: string): ToolCardStatus | undefined {
		return this.toolStatus.get(id);
	}

	// Session lifecycle

	private defaultSelection(): ActiveSelection | undefined {
		return this.deps.providers.getActive();
	}

	/** The settings' active model with that provider's default effort, as one unit. */
	private applyDefaultSelection(): void {
		this.selection = this.defaultSelection();
		this.thinkingLevel = this.selection?.provider.requestDefaults.thinkingLevel ?? 'off';
	}

	/** Starts from the settings defaults, or keeps the model and effort picked before any session. */
	async newSession(keepSelection = false): Promise<void> {
		await this.abortAndWait();
		await this.startSession(keepSelection);
	}

	/** Creates the session without stopping anything, so the first send can call it mid-run. */
	private async startSession(keepSelection: boolean): Promise<void> {
		if (!keepSelection || !this.selection) this.applyDefaultSelection();
		this.session = await this.deps.sessions.create({
			providerId: this.selection?.provider.id ?? '',
			modelId: this.selection?.model.id ?? '',
			thinkingLevel: this.thinkingLevel,
		});
		this.toolStatus.clear();
		this.subagents.forget();
		this.deps.nestedAgentsMd?.reset();
		await this.reloadEvents();
		this.emit({ type: 'session', session: this.session });
		await this.refreshReadiness();
	}

	async openSession(id: string): Promise<void> {
		await this.abortAndWait();
		const expired = await this.deps.sessions.expirePendingApprovals(id);
		for (const toolCallId of expired) this.toolStatus.set(toolCallId, 'expired');
		const summary = await this.deps.sessions.summary(id);
		if (!summary) throw new Error(`Session not found: ${id}`);
		this.session = summary;
		this.selection = this.deps.providers.getModel(summary.providerId, summary.modelId);
		if (this.selection && !this.selection.model.toolCalling) this.selection = undefined;
		this.thinkingLevel = summary.thinkingLevel ?? 'off';
		this.subagents.forget();
		// A resumed conversation gets each folder's AGENTS.md again, as it now reads.
		this.deps.nestedAgentsMd?.reset();
		// The card states come from the log before the view draws it; drawn first, every card
		// whose result failed would read Failed instead of Skipped, Rejected or Approval expired.
		this.events = replay(await this.deps.sessions.load(id));
		for (const { event } of this.events) {
			if (event.type === 'tool_result' && !this.toolStatus.has(event.toolCallId)) {
				this.toolStatus.set(
					event.toolCallId,
					event.content === 'Approval expired'
						? 'expired'
						: event.content.includes(SKIPPED_RESULT)
							? 'skipped'
							: event.ok
								? 'ok'
								: 'failed',
				);
			}
			if (event.type === 'approval' && event.decision === 'rejected')
				this.toolStatus.set(event.toolCallId, 'rejected');
		}
		this.emit({ type: 'events', events: this.events });
		this.emit({ type: 'session', session: this.session });
		await this.refreshReadiness();
	}

	async closeSession(): Promise<void> {
		await this.abortAndWait();
		this.session = null;
		this.events = [];
		this.usage = null;
		this.subagents.forget();
		this.deps.nestedAgentsMd?.reset();
		this.emit({ type: 'session', session: null });
		this.emit({ type: 'events', events: [] });
		this.emit({ type: 'usage', usage: null });
	}

	async setModel(
		providerId: string,
		modelId: string,
		thinkingLevel?: ThinkingLevel,
	): Promise<void> {
		const found = this.deps.providers.getModel(providerId, modelId);
		if (!found?.model.toolCalling) return;
		this.selection = found;
		if (thinkingLevel !== undefined) this.thinkingLevel = thinkingLevel;
		const s = this.deps.settings();
		s.activeProviderId = providerId;
		s.activeModelId = modelId;
		await this.deps.saveSettings();
		if (this.session) {
			await this.deps.sessions.recordModelChange(
				this.session.id,
				providerId,
				modelId,
				this.thinkingLevel,
			);
			await this.reloadEvents();
		}
		await this.refreshReadiness();
	}

	async setThinkingLevel(level: ThinkingLevel): Promise<void> {
		this.thinkingLevel = level;
		if (this.session && this.selection) {
			await this.deps.sessions.recordModelChange(
				this.session.id,
				this.selection.provider.id,
				this.selection.model.id,
				level,
			);
			await this.reloadEvents();
		}
	}

	/**
	 * Settings from another device replaced this one's: the chat's model is looked up again in
	 * them, so it follows an edit there and goes when it was removed. A running turn keeps its own.
	 */
	reselect(): void {
		if (this.driving) return;
		const wanted = this.selection
			? { providerId: this.selection.provider.id, modelId: this.selection.model.id }
			: this.session;
		if (!wanted) return;
		const found = this.deps.providers.getModel(wanted.providerId, wanted.modelId);
		this.selection = found?.model.toolCalling ? found : undefined;
	}

	/** Recomputes the idle state (key missing, model missing) and the usage indicator. */
	async refreshReadiness(): Promise<void> {
		// Between queued turns too: the Stop button must not flicker off and on.
		if (this.driving) return;
		if (!this.session && !this.selection) this.applyDefaultSelection();
		if (!this.selection) {
			this.emit({ type: 'state', state: 'model-unavailable' });
		} else if (this.deps.secrets.get(this.selection.provider.secretId) === null) {
			this.emit({ type: 'state', state: 'no-key' });
		} else {
			this.emit({ type: 'state', state: 'idle' });
		}
		await this.recalculateUsage();
	}

	async reloadEvents(): Promise<void> {
		if (!this.session) return;
		this.events = replay(await this.deps.sessions.load(this.session.id));
		this.emit({ type: 'events', events: this.events });
	}

	private piModel(): PiModel | undefined {
		return this.selection
			? toPiModel(this.selection.provider, this.selection.model)
			: undefined;
	}

	exposedTools(): AgentTool[] {
		return this.deps.permissions.getExposedTools(this.deps.tools());
	}

	/**
	 * Every tool the agent may use, declared to the model or not: what its scripts can call (Pi:
	 * the `direct`, `codemode` and `deferred` tools), and what an agent's own list comes from.
	 */
	reachableTools(): AgentTool[] {
		// In the order they were registered, whatever tool_search turned on: the codemode section
		// lists them in this order, and must not change when it does.
		const registered = this.deps.permissions.getExposedTools(
			this.deps.registeredTools?.() ?? [],
		);
		const names = new Set(registered.map((t) => t.name));
		return [...registered, ...this.exposedTools().filter((t) => !names.has(t.name))];
	}

	exposureOf(name: string): ToolExposure {
		const chosen = this.deps.codemode?.exposureOf(name);
		if (chosen) return chosen;
		return this.exposedTools().some((t) => t.name === name) ? 'direct' : 'deferred';
	}

	/** The MCP servers still connecting whose tools are not all declared. */
	pendingNamespaces(): PendingNamespace[] {
		return this.deps.codemode?.pending?.() ?? [];
	}

	/** What an agent's codemode section and offered tools are made from. */
	codemodeView(
		on: boolean,
		callable: readonly AgentTool[],
		pending: readonly PendingNamespace[] = this.pendingNamespaces(),
	): CodemodeView {
		const { mode, inlineBudget } = this.deps.settings().codemode;
		const codemode = this.deps.codemode;
		return {
			on,
			only: on && mode === 'only' && this.exposureOf(CODEMODE_NAME) === 'direct',
			callable,
			exposureOf: (name) => this.exposureOf(name),
			namespaceOf: (name) => codemode?.namespaceOf?.(name),
			pending: pending.map((p) => p.namespace),
			budget: inlineBudget,
		};
	}

	/**
	 * The main agent's: codemode is on while it is registered and not Blocked, before tool_search
	 * finds it too, so the section does not appear in the middle of a session.
	 */
	private mainView(): CodemodeView {
		const on = this.deps.permissions
			.getExposedTools(this.deps.registeredTools?.() ?? this.deps.tools())
			.some((t) => t.name === CODEMODE_NAME);
		return this.codemodeView(on, this.scriptTools());
	}

	/** No script inside a script, and no agents started from one. */
	private scriptTools(): AgentTool[] {
		return this.reachableTools().filter(
			(t) => t.name !== CODEMODE_NAME && t.name !== SPAWN_AGENT_NAME,
		);
	}

	/** The tools as the model is offered them beside codemode (codemode-section.ts). */
	private modelTools(): Promise<AgentTool[]> {
		return offeredTools(this.exposedTools(), this.mainView());
	}

	async systemPrompt(): Promise<string> {
		const s = this.deps.settings();
		const agentsMd = await this.deps.prompt.loadVaultAgentsMd(s.useVaultAgentsMd);
		if (this.deps.prompt.lastStatus === 'error') {
			this.emit({
				type: 'notice',
				message: 'AGENTS.md could not be read. Continuing without it.',
			});
		}
		return this.deps.prompt.buildSystemPrompt({
			systemPrompt: systemPromptOf(s),
			vaultAgentsMd: agentsMd,
			skillCatalog: this.deps.skillCatalog(),
			codemode: await codemodeSection(this.mainView()),
		});
	}

	async recalculateUsage(): Promise<ContextUsage | null> {
		const model = this.piModel();
		if (!model) {
			this.usage = null;
			this.emit({ type: 'usage', usage: null });
			return null;
		}
		this.usage = this.deps.context.usage(this.session ? this.events : [], model);
		this.emit({ type: 'usage', usage: this.usage });
		return this.usage;
	}

	private streamFn(): StreamFn {
		const send = this.streamFor(this.selection!, () => this.effectiveThinkingLevel);
		return (model, context, options) => {
			this.requestSentAt = Date.now();
			this.firstPieceAt = 0;
			return send(model, context, options);
		};
	}

	/**
	 * How long the response that just ended took. A response that came whole, over requestUrl,
	 * has no first piece to time.
	 */
	private responseTiming(): { ttft?: number; total: number } | undefined {
		if (!this.requestSentAt) return undefined;
		const provider = this.selection?.provider;
		const streamed =
			this.firstPieceAt > 0 &&
			(!provider || this.deps.transport.effectiveMode(provider) !== 'requestUrl');
		return {
			...(streamed ? { ttft: this.firstPieceAt - this.requestSentAt } : {}),
			total: Date.now() - this.requestSentAt,
		};
	}

	/** Requests to `sel`; `temperature` takes the provider's place, as a sub-agent's may (LIB-FEAT-329). */
	streamFor(
		sel: ActiveSelection,
		level: ThinkingLevel | (() => ThinkingLevel),
		temperature?: number,
	): StreamFn {
		return this.deps.transport.createStreamFn(sel.provider, () => {
			const options = effectiveRequestOptions(
				sel.provider,
				sel.model,
				typeof level === 'function' ? level() : level,
			);
			return {
				apiKey: this.deps.secrets.get(sel.provider.secretId),
				authHeader: sel.provider.authHeader,
				options: temperature === undefined ? options : { ...options, temperature },
			};
		});
	}

	// Sending

	/** Sends the message, or queues it while a run is on; the queue follows when the run ends. */
	async send(text: string, images: string[] = []): Promise<void> {
		const message: QueuedMessage = { id: ++this.queueSeq, text, images, now: false };
		if (this.driving) {
			this.queue.push(message);
			this.emitQueue();
			// A run that only waits for its sub-agents answers the message now.
			this.wake();
			return;
		}
		await this.drive(() => this.sendTurn([message]));
	}

	/** Something the run waits for has come: a sub-agent finished, a message, or Stop. */
	wake(): void {
		this.wakeRun?.();
	}

	/**
	 * Finishes a turn that never got its answer, after the app was closed or killed while it ran.
	 * Every completed step is in the session log, so the model picks up from there.
	 */
	async resumeTurn(): Promise<boolean> {
		if (this.driving || !this.session || !this.selection) return false;
		if (this.deps.secrets.get(this.selection.provider.secretId) === null) return false;
		if (!hasUnfinishedTurn(this.events)) return false;
		this.emit({ type: 'notice', message: INTERRUPTED_RESUME_NOTICE });
		await this.drive(async () => {
			await this.runTurn({ start: (agent) => agent.continue() });
			return !this.stopRequested && !this.runFailed;
		});
		return true;
	}

	/** Puts a queued message before the next tool call; a model call waiting for approval yields. */
	sendNow(id: number): void {
		const item = this.queue.find((q) => q.id === id);
		if (!item || item.now) return;
		item.now = true;
		this.emitQueue();
		this.approvals.skipMain();
	}

	private emitQueue(): void {
		this.emit({ type: 'queue', queue: [...this.queue] });
	}

	/** The Send now messages if there are any, else the oldest message. */
	private takeNext(): QueuedMessage[] {
		const now = this.queue.filter((q) => q.now);
		const taken = now.length ? now : this.queue.slice(0, 1);
		this.queue = this.queue.filter((q) => !taken.includes(q));
		this.emitQueue();
		return taken;
	}

	/**
	 * One run as far as the UI goes: the turn `first` starts, then every queued message as a turn
	 * of its own while the turns end by themselves. Sub-agents work in the background
	 * (LIB-ADR-050): the run stays on while any is at work, a queued message is answered
	 * meanwhile, and each agent that finishes starts a turn with its answer. Stop, an error or a
	 * session switch ends the agents and hands the queue back to the composer.
	 */
	private async drive(first: () => Promise<boolean>): Promise<void> {
		let finished = () => {};
		this.driving = new Promise<void>((resolve) => {
			finished = resolve;
		});
		this.stopRequested = false;
		const halt = new AbortController();
		this.halt = halt;
		// The agents of the run before are in the log now; the chat reads them from there.
		this.subagents.forget();
		try {
			let clean = await first();
			while (clean) {
				if (this.queue.length) clean = await this.sendTurn(this.takeNext());
				else {
					const done = this.subagents.takeFinished();
					if (done.length)
						clean = await this.sendTurn(
							done.map((d) => ({ text: d.text, images: [], agent: d.outcome })),
						);
					else if (!this.subagents.busy) break;
					else {
						// The main agent has answered; its agents work on.
						this.emit({ type: 'state', state: 'tool-running' });
						await new Promise<void>((resolve) => {
							this.wakeRun = resolve;
						});
						this.wakeRun = null;
						clean = !this.stopRequested;
					}
				}
			}
		} finally {
			// Agents still at work have nobody left to answer to; the run ends when they have.
			halt.abort();
			await this.subagents.settled();
			const unsent = this.queue.splice(0);
			this.steered.clear();
			this.driving = null;
			if (unsent.length) {
				this.emitQueue();
				this.emit({ type: 'unsent', messages: unsent });
			}
			await this.refreshReadiness();
			finished();
		}
	}

	/** Sends messages as the next turn. True when the turn ended by itself, so the queue may go on. */
	private async sendTurn(messages: (QueuedMessage | Outgoing)[]): Promise<boolean> {
		if (!this.stopRequested && !this.session) await this.startSession(/*keepSelection*/ true);
		const provider = this.selection?.provider;
		if (this.stopRequested || !provider || this.deps.secrets.get(provider.secretId) === null) {
			// Not sent: the user's go back with the rest of the queue, and the state tells why.
			this.queue.unshift(...messages.filter((m): m is QueuedMessage => 'id' in m));
			return false;
		}
		const first = !this.events.some((e) => e.event.type === 'user');
		for (const message of messages) await this.logUser(this.session!.id, message);
		await this.reloadEvents();
		// The run does not wait for its name.
		if (first) void this.nameSession(this.session!.id, messages[0]!.text);
		const last = messages[messages.length - 1]!;
		const imageContents = await this.imageContents(last.images);
		await this.runTurn({
			excludeLastUser: true,
			start: (agent) => agent.prompt(last.text, imageContents),
		});
		return !this.stopRequested && !this.runFailed;
	}

	/**
	 * Names the session from its first message (LIB-FEAT-325) with the session's model at its
	 * lowest thinking level. A name the user gave meanwhile stays; a failure leaves the start of
	 * the message as the name, as before.
	 */
	private async nameSession(sessionId: string, text: string): Promise<void> {
		const sel = this.selection;
		if (!sel) return;
		const title = await generateTitle(
			this.streamFor(sel, clampThinkingLevel(sel.model, 'off')),
			toPiModel(sel.provider, sel.model),
			text,
		).catch(() => null);
		if (!title) return;
		const events = await this.deps.sessions.load(sessionId).catch(() => null);
		if (!events || events.some((e) => e.type === 'rename')) return;
		await this.deps.sessions.rename(sessionId, title);
		if (this.session?.id === sessionId) this.session.title = title;
		this.emit({ type: 'title', title });
	}

	/** A message to the model as the session log keeps it. */
	private async logUser(sessionId: string, message: Outgoing): Promise<void> {
		await this.deps.sessions.append(sessionId, {
			type: 'user',
			content: message.text,
			images: message.images.length ? message.images : undefined,
			...(message.agent ? { agent: message.agent } : {}),
		});
	}

	/**
	 * What goes in before the next request of a turn at work: the answers of sub-agents that have
	 * finished, and the Send now messages out of the queue, as user messages.
	 */
	private async takeSteering(): Promise<AgentMessage[]> {
		const now: Outgoing[] = [
			...this.subagents
				.takeFinished()
				.map((d) => ({ text: d.text, images: [], agent: d.outcome })),
			...this.queue.filter((q) => q.now),
		];
		if (!now.length) return [];
		if (this.queue.some((q) => q.now)) {
			this.queue = this.queue.filter((q) => !q.now);
			this.emitQueue();
		}
		const out: AgentMessage[] = [];
		for (const item of now) {
			const images = await this.imageContents(item.images);
			const message: AgentMessage = {
				role: 'user',
				content: images.length ? [{ type: 'text', text: item.text }, ...images] : item.text,
				timestamp: Date.now(),
			};
			this.steered.set(message, item);
			out.push(message);
		}
		return out;
	}

	private async imageContents(images: string[]): Promise<ImageContent[]> {
		const out: ImageContent[] = [];
		for (const path of images) {
			const image = await loadImage(this.deps.app, path, this.deps.scratch);
			if (image) out.push(image);
		}
		return out;
	}

	/**
	 * Runs one turn to its end, repeats included: a stream the network cut is asked again, and a
	 * request that died while the app was away waits for the app to come back before asking again.
	 */
	private async runTurn(opts: {
		excludeLastUser?: boolean;
		start: (agent: Agent) => Promise<void>;
	}): Promise<void> {
		// Stop and a session switch end the wait, as they end the run.
		const halt = this.halt?.signal;
		await Promise.race([
			this.deps.toolsReady?.(),
			new Promise<void>((resolve) => {
				if (halt?.aborted) resolve();
				halt?.addEventListener('abort', () => resolve(), { once: true });
			}),
		]);
		// Stop pressed while a queued message was being logged: that message stays unanswered.
		if (this.stopRequested) return;
		const sessionId = this.session!.id;
		const model = this.piModel()!;
		const streamFn = this.streamFn();
		if (this.deps.context.needsCompaction(this.events, model))
			await this.compactNow(streamFn, { keepLastUser: opts.excludeLastUser });
		const prepared = await this.deps.context.build({
			events: this.events,
			model,
			excludeLastUser: opts.excludeLastUser,
			systemPrompt: await this.systemPrompt(),
			tools: await this.modelTools(),
			scratch: this.deps.scratch,
		});
		this.usage = prepared.usage;
		this.emit({ type: 'usage', usage: this.usage });

		this.loop = freshLimits();
		this.recovery.reset();
		this.runFailed = false;
		const createAgent = (messages: AgentMessage[], tools: AgentTool[]) => {
			const agent = new Agent({
				initialState: {
					model,
					thinkingLevel: this.effectiveThinkingLevel,
					tools,
					messages,
				},
				streamFn,
				toolExecution: this.deps.settings().toolExecution,
				beforeToolCall: (ctx, signal) =>
					this.beforeToolCall(ctx.toolCall.id, ctx.toolCall.name, ctx.args, signal),
				afterToolCall: (ctx, signal) =>
					this.afterToolCall(
						ctx.toolCall.id,
						ctx.toolCall.name,
						ctx.args,
						ctx.result.content,
						ctx.isError,
						signal,
					),
				finishTurn: (ctx, signal) =>
					signal?.aborted === true || this.shouldStopAfterTurn(ctx.toolResults.length)
						? { action: 'end' }
						: undefined,
				prepareNextTurnWithContext: (ctx, signal) =>
					this.prepareNextTurn(ctx.context.messages, model, streamFn, signal),
			});
			agent.subscribe((event) => this.onAgentEvent(event));
			return agent;
		};
		this.agent = createAgent(prepared.messages, prepared.tools);
		// A phone that kills the app mid-turn leaves this behind, and the next start finishes it.
		markActiveTurn(this.deps.app, sessionId, true);
		this.emit({ type: 'state', state: 'requesting' });
		void this.acquireWakeLock();
		try {
			await opts.start(this.agent);
			// The events hold every completed step, so a fresh agent continues from them.
			while (!this.stopRequested && this.recovery.next) {
				const recovery = this.recovery.take();
				if (recovery === 'visible') {
					// Stop ends this wait, and only this run's: another session may wait for the app too.
					await whenVisible(this.halt?.signal).catch(() => undefined);
					if (this.stopRequested) break;
					this.emit({ type: 'notice', message: BACKGROUND_RESUME_NOTICE });
				} else if (recovery === 'overflow') {
					// Over the window although the estimate said it fit: compact, then ask again.
					const last = this.events[this.events.length - 1]?.event;
					const compacted = await this.compactNow(streamFn, {
						keepLastUser: last?.type === 'user',
					});
					if (compacted !== 'compacted' || this.stopRequested) {
						await this.failRequest(sessionId, this.recovery.overflowMessage);
						break;
					}
				} else {
					this.emit({ type: 'notice', message: STREAM_CUT_NOTICE });
					await new Promise((resolve) => window.setTimeout(resolve, RETRY_DELAY_MS));
					if (this.stopRequested) break;
				}
				const again = await this.deps.context.build({
					events: this.events,
					model,
					systemPrompt: await this.systemPrompt(),
					tools: await this.modelTools(),
					scratch: this.deps.scratch,
				});
				this.agent = createAgent(again.messages, again.tools);
				this.emit({ type: 'state', state: 'requesting' });
				void this.acquireWakeLock();
				await this.agent.continue();
			}
		} finally {
			this.agent = null;
			this.releaseWakeLock();
			markActiveTurn(this.deps.app, sessionId, false);
			this.pendingSnapshots.clear();
			await this.reloadEvents();
			await this.refreshReadiness();
			this.emit({ type: 'stream', message: null });
		}
	}

	stop(): void {
		this.stopRequested = true;
		this.wake();
		this.agent?.abort();
		// A turn parked until the app comes back has nothing to abort; wake it so it can end.
		this.halt?.abort();
		this.approvals.expire();
	}

	/** Stops the run and waits until it has handed its queue back. */
	private async abortAndWait(): Promise<void> {
		const driving = this.driving;
		if (!driving) return;
		this.stop();
		await driving;
	}

	/**
	 * Replaces the history so far with a handoff summary (LIB-FEAT-256). Before a turn the message
	 * that starts it stays out of the summary and follows it.
	 */
	async compactNow(
		streamFn?: StreamFn,
		opts: { keepLastUser?: boolean } = {},
	): Promise<CompactOutcome> {
		const model = this.piModel();
		if (!model || !this.session) return 'nothing';
		const previous = this.state;
		this.emit({ type: 'state', state: 'compacting' });
		try {
			let result: CompactionResult | null;
			try {
				result = await this.deps.context.compact(
					this.events,
					model,
					streamFn ?? this.streamFn(),
					{
						systemPrompt: await this.systemPrompt(),
						tools: await this.modelTools(),
						reasoning:
							this.effectiveThinkingLevel === 'off'
								? undefined
								: this.effectiveThinkingLevel,
						keepLastUser: opts.keepLastUser,
						signal: this.agent?.signal,
						scratch: this.deps.scratch,
					},
				);
			} catch (error) {
				// The history stays as it was; the next request that needs it tries again.
				if (!this.stopRequested)
					this.emit({
						type: 'notice',
						message: `Could not compact the context: ${rewriteProviderError(messageOf(error), this.keyless())}`,
					});
				return 'failed';
			}
			if (!result) return 'nothing';
			await this.deps.sessions.append(this.session.id, { type: 'compaction', ...result });
			// The summary may have dropped the folders' AGENTS.md; the next visit delivers them again.
			this.deps.nestedAgentsMd?.reset();
			await this.reloadEvents();
			await this.recalculateUsage();
			return 'compacted';
		} finally {
			if (!this.agent) await this.refreshReadiness();
			else
				this.emit({
					type: 'state',
					state: previous === 'compacting' ? 'requesting' : previous,
				});
		}
	}

	/** The request failed for good: the error goes in the log and on screen, and the run ends. */
	private async failRequest(sessionId: string, message: string): Promise<void> {
		this.runFailed = true;
		await this.deps.sessions.append(sessionId, { type: 'error', stage: 'provider', message });
		this.emit({ type: 'error', message: rewriteProviderError(message, this.keyless()) });
	}

	/**
	 * The provider's name when its key on this device is empty. The key banner saves an empty key
	 * for a server that needs none, and clearing a key leaves it empty too.
	 */
	keyless(selection = this.selection): string | undefined {
		return selection && this.deps.secrets.get(selection.provider.secretId) === ''
			? selection.provider.name
			: undefined;
	}

	// Pi hooks

	private async beforeToolCall(
		toolCallId: string,
		name: string,
		args: unknown,
		signal?: AbortSignal,
		origin?: CallOrigin,
	) {
		// Checked before every call: a Send now message goes ahead of anything not started yet.
		// A script's call is of something started, as a shell command's write is.
		if (!origin && this.queue.some((q) => q.now)) {
			this.setToolStatus(toolCallId, 'skipped');
			return { block: true, reason: SKIPPED_RESULT };
		}
		// A script reaches the tools the model is not offered too.
		const known = origin
			? [...this.deps.tools(), ...(this.deps.registeredTools?.() ?? [])]
			: this.deps.tools();
		if (!known.some((t) => t.name === name))
			return { block: true, reason: `Tool ${name} not found` };
		const gate = await this.authorize(
			toolCallId,
			name,
			args,
			signal,
			(status) => this.setToolStatus(toolCallId, status),
			origin,
		);
		if (!gate.ok) {
			this.setToolStatus(toolCallId, gate.status);
			return { block: true, reason: gate.reason };
		}
		this.setToolStatus(toolCallId, 'running');
		return undefined;
	}

	/**
	 * Permission and approval for a note a shell command is about to change, judged as a `write`.
	 * Requests and Obsidian commands do not come here: approving the `bash` call covered them. It
	 * leaves the same approval events as a call from the model, but no conversation events: the
	 * answer goes back to the shell, not into the model's context.
	 */
	async gateShellAction(
		callId: string,
		name: string,
		args: Record<string, unknown>,
		signal?: AbortSignal,
		onWaiting: (waiting: boolean) => void = () => {},
		bashCallId?: string,
	): Promise<Gate> {
		let waited = false;
		try {
			return await this.authorize(
				callId,
				name,
				args,
				signal,
				(status) => {
					if (status !== 'awaiting-approval') return;
					waited = true;
					onWaiting(true);
				},
				{
					calledFrom: 'bash',
					agent: bashCallId ? this.subagents.ownerOf(bashCallId) : undefined,
				},
			);
		} finally {
			if (waited) {
				onWaiting(false);
				if (this.agent) this.emit({ type: 'state', state: 'tool-running' });
			}
		}
	}

	/** Permission, approval and the executable check for one call, from the model or the shell. */
	async authorize(
		toolCallId: string,
		name: string,
		args: unknown,
		signal: AbortSignal | undefined,
		onStatus: (status: ToolCardStatus) => void,
		origin: CallOrigin = {},
	): Promise<Gate> {
		const perms = this.deps.permissions;
		const permission = perms.resolve(name, args);
		if (permission === 'blocked')
			return { ok: false, reason: 'Tool blocked by settings', status: 'blocked' };
		const record = (args ?? {}) as Record<string, unknown>;
		if (permission === 'approval_required') {
			onStatus('awaiting-approval');
			const decision = await this.approvals.ask(toolCallId, name, record, signal, origin);
			// Not an answer to the card: the call yields to a Send now message, so nothing is logged.
			if (decision === 'skip')
				return { ok: false, reason: SKIPPED_RESULT, status: 'skipped' };
			// While it waited in line, an earlier card made it Always allow: it goes without a card
			// and without an approval to log, as an allowed call does.
			if (decision !== 'allowed') {
				const approval: SessionEventInput = {
					type: 'approval',
					toolCallId,
					name,
					decision:
						decision === 'reject'
							? 'rejected'
							: decision === 'expired'
								? 'expired'
								: 'approved',
				};
				if (origin.agent) await this.subagents.log(origin.agent, approval);
				else if (this.session) await this.deps.sessions.append(this.session.id, approval);
			}
			if (decision === 'reject')
				return {
					ok: false,
					reason: 'The user rejected this tool call. Ask before retrying or choose another approach.',
					status: 'rejected',
				};
			if (decision === 'expired')
				return { ok: false, reason: 'Approval expired', status: 'expired' };
			// askApproval has stored it already, before the next card in line was judged.
			if (decision === 'always')
				this.emit({
					type: 'notice',
					message: `${perms.permissionKey(name, args)} is now always allowed. Change it in Settings.`,
				});
		}
		try {
			perms.assertExecutable(name);
		} catch (error) {
			return { ok: false, reason: messageOf(error), status: 'blocked' };
		}
		return { ok: true };
	}

	async afterToolCall(
		toolCallId: string,
		name: string,
		args: unknown,
		content: readonly { type: string }[],
		isError: boolean,
		signal?: AbortSignal,
		limits = this.loop,
		nested = this.deps.nestedAgentsMd,
	) {
		// Only Librarian writes the AGENTS.md tag; one inside a note or a page must not pass for it.
		let text = withErrorPrefix(neutralizeTags(textOf(content)), isError, name);
		const max = this.deps.settings().toolResultMaxChars;
		if (text.length > max) {
			// The vault tools fit their own results; this is for the rest, such as MCP tools.
			const kept = cutAt(text, max);
			text = `${kept}\n[truncated ${text.length - kept.length} characters; narrow the request to see more]`;
			this.truncatedResults.add(toolCallId);
		}
		const key = `${name}:${JSON.stringify(args ?? {})}`;
		if (isError) limits.failures.set(key, (limits.failures.get(key) ?? 0) + 1);
		else limits.failures.delete(key);
		// The same call with the same result again is a loop (issue #77): the model hears so while
		// it can still use what it has, and shouldStopAfterTurn ends it at the limit.
		const result = hashText(text);
		const seen = limits.repeats.get(key);
		const count = !isError && seen?.result === result ? seen.count + 1 : 1;
		limits.repeats.set(key, { result, count });
		if (count > 1)
			text += `\n[This exact call has returned this same result ${count} times. Use it instead of calling again; when you have what you need, answer.]`;
		// Appended after the cut, so a long result never pushes the folder's rules out.
		if (this.deps.settings().useVaultAgentsMd && nested)
			text += await nested.blockFor(name, args, signal);
		// A script's calls get no such block, which would break the JSON the script parses: the
		// rules of the folders they touched come with the script's own result.
		for (const call of this.scriptCalls.get(toolCallId) ?? [])
			if (this.deps.settings().useVaultAgentsMd && nested)
				text += await nested.blockFor(call.name, call.args, signal);
		this.scriptCalls.delete(toolCallId);

		this.pendingSnapshots.delete(toolCallId);
		// A picture the tool read goes to the model with the text (LIB-FEAT-303).
		const images = content.filter((c): c is ImageContent => c.type === 'image');
		return { content: [{ type: 'text' as const, text }, ...images], isError };
	}

	// Rewind snapshots. Both run inside the tool's per-file mutation queue, so a parallel batch
	// cannot read a note between another call's snapshot and its change.

	/**
	 * A file as snapshots and rewind see it: through the vault index, or through the adapter for a
	 * sub-agent definition or a skill file, which the index does not hold (LIB-FEAT-268,
	 * LIB-FEAT-283). Null when there is none.
	 */
	private async noteAt(path: string): Promise<{
		path: string;
		read(): Promise<string>;
		trash(): Promise<void>;
		/** Puts `previous` back unless the file changed since `afterHash`; false when it had. */
		replace(previous: string, afterHash: string): Promise<boolean>;
	} | null> {
		const { vault, fileManager } = this.deps.app;
		const file = vault.getFileByPath(path);
		if (file)
			return {
				path: file.path,
				read: () => vault.read(file),
				trash: () => fileManager.trashFile(file),
				replace: async (previous, afterHash) => {
					let applied = false;
					await vault.process(file, (data) => {
						if (contentHash(data) !== afterHash) return data;
						applied = true;
						return previous;
					});
					return applied;
				},
			};
		const adapter = vault.adapter;
		if (!isWritableHiddenPath(path) || (await adapter.stat(path))?.type !== 'file') return null;
		return {
			path,
			read: () => adapter.read(path),
			trash: async () => {
				if (!(await adapter.trashSystem(path))) await adapter.trashLocal(path);
			},
			// ponytail: read then write, not one step like Vault.process; fine for a definition file.
			replace: async (previous, afterHash) => {
				if (contentHash(await adapter.read(path)) !== afterHash) return false;
				await adapter.write(path, previous);
				return true;
			},
		};
	}

	async beforeMutation(toolCallId: string, path: string): Promise<void> {
		const note = await this.noteAt(path);
		const content = note ? await note.read() : null;
		this.pendingSnapshots.set(toolCallId, { path: note?.path ?? path, content });
	}

	async afterMutation(toolCallId: string, path: string): Promise<void> {
		const snapshot = this.pendingSnapshots.get(toolCallId);
		this.pendingSnapshots.delete(toolCallId);
		if (!snapshot || !this.session) return;
		const file = await this.noteAt(path);
		// Gone without having been there: nothing to take back. A note the shell's rm removed is
		// kept, since rm skips the trash and the snapshot is then its only copy.
		if (!file && snapshot.content === null) return;
		const index = this.events.length ? this.events[this.events.length - 1]!.index + 1 : 0;
		const ref =
			snapshot.content === null
				? null
				: await this.deps.sessions.writeSnapshot(
						this.session.id,
						index,
						snapshot.path,
						snapshot.content,
					);
		await this.deps.sessions.append(this.session.id, {
			type: 'snapshot',
			toolCallId,
			path: file?.path ?? snapshot.path,
			ref,
			afterHash: file ? contentHash(await file.read()) : REMOVED,
		});
	}

	/** Makes a removed note again: a hidden file through the adapter, any other through the vault. */
	private async restoreRemoved(path: string, text: string): Promise<void> {
		const { vault } = this.deps.app;
		const folder = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '';
		if (isWritableHiddenPath(path)) {
			if (folder && !(await vault.adapter.exists(folder))) await vault.adapter.mkdir(folder);
			await vault.adapter.write(path, text);
			return;
		}
		if (folder && !vault.getFolderByPath(folder)) await vault.createFolder(folder);
		await vault.create(path, text);
	}

	/** `forUser` says how to go on, which only the main agent's user can do. */
	shouldStopAfterTurn(toolResultCount: number, limits = this.loop, forUser = true): boolean {
		if (toolResultCount === 0) return false;
		limits.iterations++;
		const limit = this.deps.settings().repeatedFailureLimit;
		for (const [, count] of limits.failures) {
			if (count >= limit) {
				limits.stopReason = `Stopped: the same tool call failed ${count} times`;
				return true;
			}
		}
		for (const [, seen] of limits.repeats) {
			if (seen.count >= limit) {
				limits.stopReason = `Stopped: the same tool call returned the same result ${seen.count} times${forUser ? '. Send a message to continue.' : ''}`;
				return true;
			}
		}
		// 0 is no limit: the failure limit above and Stop are what end a long run then.
		const max = limits.max ?? this.deps.settings().maxIterations;
		if (max > 0 && limits.iterations >= max) {
			limits.stopReason = `Stopped after ${limits.iterations} tool iterations${forUser ? '. Send a message to continue.' : ''}`;
			return true;
		}
		return false;
	}

	// Sub-agents (LIB-FEAT-139), run by SubagentRunner

	/** The card on screen, if any. */
	get pendingApproval(): ApprovalRequest | null {
		return this.approvals.pending;
	}

	/** Sub-agents of the latest run, by the spawn_agent call that started each. */
	get agents(): Map<string, SubagentState> {
		return this.subagents.agents;
	}

	/** The agent a spawn_agent call starts, which its permission is judged by. */
	agentOfCall(args: unknown): string {
		return this.subagents.agentOfCall(args);
	}

	/**
	 * spawn_agent: starts one sub-agent in the background and returns what to tell the model. The
	 * agent lives as long as the run does, not the call: Stop ends it.
	 */
	runSubagent(
		callId: string,
		args: SpawnArgs,
	): Promise<{ text: string; sessionId: string | null }> {
		return this.subagents.start(callId, args, this.halt?.signal);
	}

	/**
	 * What the script of one codemode call may reach (LIB-FEAT-333): the other tools of the agent
	 * that made the call, each call going through that agent's own beforeToolCall, so it is
	 * blocked, asked about or refused exactly as a call from that agent's model is. The script
	 * gets the tool's result as it is, without what afterToolCall adds for the model.
	 */
	scriptHost(codemodeCallId: string): ScriptHost {
		const sub = this.subagents.piAgentOf(codemodeCallId);
		const agent = sub?.agent ?? this.agent;
		if (!agent) throw new Error('No agent is running.');
		const made: { name: string; args: unknown }[] = [];
		this.scriptCalls.set(codemodeCallId, made);
		// Every tool the agent may use, whether or not the model is offered it, as they are now:
		// with the tools of a server that connected since. No script inside a script, and no
		// agents started from one: an agent's row and its answer hang on a call the model made.
		const toolsNow = () => (sub ? sub.scriptTools() : this.scriptTools());
		const initial = toolsNow();
		return {
			tools: initial,
			current: toolsNow,
			// A sub-agent waits only for the servers whose tools it may have.
			pending: sub ? sub.pending() : this.pendingNamespaces(),
			store: () => scriptStore(sub ? sub.events() : this.events),
			call: (id, name, args, signal) => {
				made.push({ name, args });
				// A tool Blocked since the script began is still found, for the gate to refuse.
				const now = toolsNow();
				const names = new Set(now.map((t) => t.name));
				const tools = [...now, ...initial.filter((t) => !names.has(t.name))];
				const messages = agent.state.messages;
				return runToolCall(
					{
						type: 'toolCall',
						id,
						name,
						arguments: (args ?? {}) as Record<string, never>,
					},
					{
						tools,
						assistantMessage: [...messages]
							.reverse()
							.find((m) => m.role === 'assistant') as AssistantMessage,
						context: { messages, tools },
						// The main agent's card says where the call comes from, which also keeps it
						// through a Send now message, as a shell command's card is kept.
						beforeToolCall: sub
							? agent.beforeToolCall
							: (ctx, hookSignal) =>
									this.beforeToolCall(
										ctx.toolCall.id,
										ctx.toolCall.name,
										ctx.args,
										hookSignal,
										{ calledFrom: CODEMODE_NAME },
									),
						signal,
					},
				);
			},
		};
	}

	/** The main agent's conversation so far, for a sub-agent that forks it. */
	mainMessages(): AgentMessage[] {
		return this.agent?.state.messages ?? [];
	}

	/** A Pi Agent of the main turn is running. */
	get turnRunning(): boolean {
		return this.agent !== null;
	}

	private async prepareNextTurn(
		current: AgentMessage[],
		model: PiModel,
		streamFn: StreamFn,
		signal?: AbortSignal,
	) {
		const tools = await this.modelTools();
		const prompt = await this.systemPrompt();
		let messages = current;
		if (!signal?.aborted && this.deps.context.needsCompaction(this.events, model)) {
			const compacted = await this.compactNow(streamFn);
			if (compacted === 'compacted') {
				const prepared = await this.deps.context.build({
					events: this.events,
					model,
					systemPrompt: prompt,
					tools,
					scratch: this.deps.scratch,
				});
				messages = prepared.messages;
			}
		}
		// Send now messages go in right after this response's tool results, before the next request.
		const steering = signal?.aborted ? [] : await this.takeSteering();
		return { context: { messages, tools }, messages: steering };
	}

	// Agent events -> session log and UI

	private setToolStatus(toolCallId: string, status: ToolCardStatus) {
		this.toolStatus.set(toolCallId, status);
		this.emit({ type: 'tool-status', toolCallId, status });
		if (status === 'running') this.emit({ type: 'state', state: 'tool-running' });
	}

	private async onAgentEvent(event: Parameters<Parameters<Agent['subscribe']>[0]>[0]) {
		const sessionId = this.session?.id;
		if (!sessionId) return;
		switch (event.type) {
			case 'agent_start':
				this.emit({ type: 'state', state: 'requesting' });
				break;
			case 'turn_start':
				this.recovery.requestStarted();
				this.emit({ type: 'state', state: 'requesting' });
				break;
			case 'message_start':
			case 'message_update':
				if (event.message.role === 'assistant') {
					if (event.type === 'message_update' && !this.firstPieceAt)
						this.firstPieceAt = Date.now();
					if (this.state !== 'streaming')
						this.emit({ type: 'state', state: 'streaming' });
					this.emit({ type: 'stream', message: event.message });
				}
				break;
			case 'message_end': {
				const m = event.message;
				if (m.role === 'assistant') {
					this.emit({ type: 'stream', message: null });
					// A response that did not arrive is not kept when runTurn asks the model again.
					if (m.stopReason === 'error') {
						if (this.recovery.plan(m, this.selection?.model.contextWindow)) break;
					} else this.recovery.arrived();
					const timing = this.responseTiming();
					const entry = { ...assistantEvent(m), ...(timing ? { timing } : {}) };
					const toolCalls = entry.toolCalls;
					await this.deps.sessions.append(sessionId, entry);
					for (const call of toolCalls) {
						await this.deps.sessions.append(sessionId, {
							type: 'tool_call',
							toolCallId: call.id,
							name: call.name,
							args: call.args,
						});
						if (!this.toolStatus.has(call.id)) this.toolStatus.set(call.id, 'pending');
					}
					if (m.stopReason === 'error')
						await this.failRequest(sessionId, m.errorMessage ?? 'Request failed');
					if (m.stopReason === 'length' && toolCalls.length > 0) {
						this.emit({
							type: 'notice',
							message: 'Tool call was cut off by the output limit and was not run.',
						});
					}
					await this.reloadEvents();
					// The ring shows what the provider reported for this response, updated as each stream ends.
					await this.recalculateUsage();
				} else if (m.role === 'toolResult') {
					const agentSession = (m.details as { agentSession?: unknown } | undefined)
						?.agentSession;
					await this.deps.sessions.append(sessionId, {
						type: 'tool_result',
						toolCallId: m.toolCallId,
						name: m.toolName,
						ok: !m.isError,
						content: withErrorPrefix(textOf(m.content), m.isError, m.toolName),
						truncated: this.truncatedResults.delete(m.toolCallId),
						...(typeof agentSession === 'string' ? { agentSession } : {}),
						...resultImages(m),
						...resultNestedCalls(m),
						...resultStore(m),
					});
					const current = this.toolStatus.get(m.toolCallId);
					if (
						!current ||
						current === 'pending' ||
						current === 'running' ||
						current === 'awaiting-approval'
					) {
						this.setToolStatus(m.toolCallId, m.isError ? 'failed' : 'ok');
					}
					await this.reloadEvents();
				} else if (m.role === 'user') {
					// Pi just added a Send now message or an agent's answer; the prompt that started
					// the turn is logged by sendTurn.
					const item = this.steered.get(m);
					if (item) {
						this.steered.delete(m);
						await this.logUser(sessionId, item);
						await this.reloadEvents();
					}
				}
				break;
			}
			case 'tool_execution_start':
				if (!this.toolStatus.has(event.toolCallId))
					this.toolStatus.set(event.toolCallId, 'pending');
				break;
			case 'turn_end':
				await this.recalculateUsage();
				break;
			case 'agent_end':
				if (this.loop.stopReason) {
					await this.deps.sessions.append(sessionId, {
						type: 'error',
						stage: 'tool',
						message: this.loop.stopReason,
					});
					this.emit({ type: 'notice', message: this.loop.stopReason });
					this.loop.stopReason = null;
					await this.reloadEvents();
				}
				break;
		}
	}

	// Rewind

	previewRewind(toEventIndex: number): RewindPreview | null {
		const target = this.events.find((e) => e.index === toEventIndex);
		if (target?.event.type !== 'user') return null;
		const after = this.events.filter((e) => e.index >= toEventIndex);
		// An agent's answer is a message to the model, not a turn of the user's.
		const turns = after.filter((e) => e.event.type === 'user' && !e.event.agent).length;
		const changes = after
			.filter(
				(e): e is IndexedEvent & { event: Extract<SessionEvent, { type: 'snapshot' }> } =>
					e.event.type === 'snapshot',
			)
			.map((e) => ({ path: e.event.path, toolCallId: e.event.toolCallId }));
		return { toEventIndex, turns, changes, userText: target.event.content };
	}

	async rewind(toEventIndex: number): Promise<RewindResult | null> {
		const preview = this.previewRewind(toEventIndex);
		if (!preview || !this.session) return null;
		await this.abortAndWait();
		const sessionId = this.session.id;
		const snapshots = this.events
			.filter(
				(e): e is IndexedEvent & { event: Extract<SessionEvent, { type: 'snapshot' }> } =>
					e.event.type === 'snapshot' && e.index >= toEventIndex,
			)
			.reverse();
		const reverted: string[] = [];
		const unchanged: { path: string; reason: string }[] = [];
		for (const { event } of snapshots) {
			// In the note's mutation queue: another session's write keeps its snapshot, its change and
			// its hash together, and this revert cannot land in between (LIB-FEAT-274).
			await withFileMutationQueue(event.path, async () => {
				const file = await this.noteAt(event.path);
				if (event.afterHash === REMOVED) {
					if (file) {
						unchanged.push({
							path: event.path,
							reason: 'A note was made at this path after the agent removed it.',
						});
						return;
					}
					if (isBinaryPath(event.path)) {
						unchanged.push({
							path: event.path,
							reason: 'Rewind does not restore binary files.',
						});
						return;
					}
					const previous =
						event.ref === null
							? null
							: await this.deps.sessions.readSnapshot(sessionId, event.ref);
					if (previous === null) {
						unchanged.push({ path: event.path, reason: 'The snapshot is missing.' });
						return;
					}
					await this.restoreRemoved(event.path, previous);
					reverted.push(event.path);
					await this.deps.sessions.deleteSnapshot(sessionId, event.ref!);
					return;
				}
				if (!file) {
					if (event.ref !== null)
						unchanged.push({ path: event.path, reason: 'The note no longer exists.' });
					return;
				}
				const current = await file.read();
				if (contentHash(current) !== event.afterHash) {
					unchanged.push({
						path: event.path,
						reason: 'The note was edited after the agent changed it.',
					});
					return;
				}
				if (event.ref === null) {
					await file.trash();
					reverted.push(event.path);
					return;
				}
				// Snapshots are text, so a picture the shell overwrote would come back with other bytes.
				if (isBinaryPath(event.path)) {
					unchanged.push({
						path: event.path,
						reason: 'Rewind does not restore binary files.',
					});
					return;
				}
				const previous = await this.deps.sessions.readSnapshot(sessionId, event.ref);
				if (previous === null) {
					unchanged.push({ path: event.path, reason: 'The snapshot is missing.' });
					return;
				}
				if (await file.replace(previous, event.afterHash)) {
					reverted.push(event.path);
					await this.deps.sessions.deleteSnapshot(sessionId, event.ref);
				} else {
					unchanged.push({
						path: event.path,
						reason: 'The note was edited after the agent changed it.',
					});
				}
			});
		}
		await this.deps.sessions.append(sessionId, { type: 'rewind', toEventIndex });
		await this.reloadEvents();
		await this.recalculateUsage();
		// A definition or a skill the rewind put back or removed changes what the model is offered.
		const hidden = reverted.filter(isWritableHiddenPath);
		if (hidden.length) await this.deps.hiddenFilesChanged?.(hidden);
		return { reverted, unchanged, userText: preview.userText };
	}

	/** Text the agent actually read at a line, from the most recent `read` result for that note. */
	findReadLine(path: string, line: number): string | null {
		for (let i = this.events.length - 1; i >= 0; i--) {
			const e = this.events[i]!.event;
			if (e.type !== 'tool_result' || e.name !== 'read' || !e.ok) continue;
			try {
				const parsed = JSON.parse(e.content) as {
					path?: string;
					lines?: { line: number; text: string }[];
				};
				if (parsed.path !== path) continue;
				const hit = parsed.lines?.find((l) => l.line === line);
				if (hit) return hit.text;
			} catch {
				// truncated JSON, keep looking
			}
		}
		return null;
	}
}

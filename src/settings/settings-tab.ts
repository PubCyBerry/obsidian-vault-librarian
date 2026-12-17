import {
	type App,
	type ButtonComponent,
	Notice,
	Platform,
	PluginSettingTab,
	requireApiVersion,
	Setting,
	type SettingDefinitionGroup,
	type SettingDefinitionItem,
	type SettingDefinitionList,
	type SettingDefinitionRender,
	SettingGroup,
	setIcon,
	setTooltip,
	type TextAreaComponent,
	type TFile,
} from 'obsidian';
import {
	AGENTS_GROUP_ID,
	type AgentDefinition,
	agentCapabilities,
	agentKey,
	describeRun,
	runSettingsOf,
} from '../agent/agent-definitions';
import { DEFAULT_SYSTEM_PROMPT, systemPromptOf } from '../agent/prompt';
import { SPAWN_AGENT_NAME } from '../agent/subagent';
import type LibrarianPlugin from '../main';
import { apiKeySecretId, type McpStatus } from '../mcp/mcp-manager';
import { clientSecretId } from '../mcp/oauth-provider';
import {
	PERMISSION_DESCRIPTIONS,
	PERMISSION_ICONS,
	PERMISSION_LABELS,
} from '../permissions/tool-permission-manager';
import type { SessionSummary } from '../session/session-types';
import { SKILL_SEARCH_NAME, SKILLS_GROUP_ID, type Skill, skillKey } from '../skills/skill-manager';
import { PASSPHRASE_ID } from '../storage/secret-store';
import { CODEMODE_NAME } from '../tools/codemode';
import { TOOL_SEARCH_NAME } from '../tools/tool-registry';
import {
	DEFAULT_SETTINGS,
	type McpServerConfig,
	type ProviderConfig,
	type ToolExposure,
	type ToolPermission,
} from '../types';
import { segment, setChecked, steadyLabel } from '../ui/segmented';
import { ConfirmModal, confirmDeleteSession, renameSession } from '../ui/session-list';
import { WEBDAV_SECRET_ID, WebDavClient } from '../webdav/webdav-client';
import { settingsFromBackup } from './backup';
import {
	AgentRunModal,
	BackupFileModal,
	keptWhere,
	McpServerEditorModal,
	McpToolsModal,
	numberInput,
	ProviderEditorModal,
	RUN_ROWS,
	runControl,
	runModels,
	SkillEditorModal,
} from './modals';

const PERMISSIONS: ToolPermission[] = ['always_allow', 'approval_required', 'blocked'];

/** Every label a server row's button can show; the button is as wide as the longest. */
const MCP_BUTTON_LABELS = ['Sign in', 'Sign out', 'Add key', 'Reconnect'] as const;

/** How a server holds its credentials on this device, shown beside the button that changes it. */
const MCP_BADGES = {
	signedIn: { text: 'Signed in', icon: 'user-round-check', tone: 'on' },
	signedOut: { text: 'Signed out', icon: 'user-round', tone: 'off' },
	keySaved: { text: 'Key saved', icon: 'key-round', tone: 'on' },
	noKey: { text: 'No key', icon: 'key-round', tone: 'missing' },
} as const;

const MCP_STATUS_LABELS: Record<McpStatus, string> = {
	disabled: 'Disabled',
	disconnected: 'Not connected',
	connecting: 'Connecting',
	ready: 'Connected',
	'needs-sign-in': 'Sign-in needed',
	error: 'Error',
};

/** The line under the Set all row of each tool group. */
function groupNote(groupId: string): string {
	if (groupId === 'read')
		return 'They only read the vault. A new install runs them without asking.';
	if (groupId === 'write') return 'They change notes in the vault. A new install asks first.';
	if (groupId === 'shell')
		return 'bash runs commands inside the plugin, curl and obsidian among them. A new install asks first.';
	if (groupId === 'codemode')
		return 'codemode runs a script the model writes over its other tools, in a sandbox. Each call a script makes follows the row of the tool it calls. Scripts run without asking until this row says otherwise.';
	if (groupId === 'webdav')
		return 'They reach the WebDAV storage. A new install lists and reads without asking and asks before any change.';
	return 'Tools of this server, their results marked untrusted. A new install runs the ones that only read without asking.';
}

type Row = SettingDefinitionRender;
type Section = SettingDefinitionGroup | SettingDefinitionList;

/** One navigable page of the Librarian tab, in Obsidian's declarative settings format. */
interface Page {
	name: string;
	desc: string;
	displayValue?: string;
	status?: 'warning' | null;
	items: Section[];
}

/** Lets the rows of one permission list and its Set all choice keep each other up to date. */
interface ListHooks {
	fill: () => void;
	rows: (() => void)[];
}

const listHooks = (): ListHooks => ({ fill: () => {}, rows: [] });

/** Matches a list's search box against the row name and a plain-text description. */
function rowMatches(def: { name: string; desc?: unknown }, query: string): boolean {
	const q = query.trim().toLowerCase();
	if (!q) return true;
	const desc = typeof def.desc === 'string' ? def.desc : '';
	return `${def.name}\n${desc}`.toLowerCase().includes(q);
}

/**
 * The Librarian tab. On Obsidian 1.13 and later it is a set of pages in the declarative settings
 * format, so every row, group and list looks and behaves like Obsidian's own settings, on a phone
 * too. Earlier versions draw the same definitions into one scrolling tab.
 */
export class LibrarianSettingTab extends PluginSettingTab {
	/** Whether rows show their execution and listing choices. Not saved: off after a restart. */
	private showAdvanced = false;
	/** Sessions for the Sessions page, read when that page is drawn; null until then. */
	private sessionList: SessionSummary[] | null = null;

	constructor(
		app: App,
		private readonly plugin: LibrarianPlugin,
	) {
		super(app, plugin);
		this.icon = 'book-open';
	}

	/** Only Obsidian before 1.13 calls this; later versions draw getSettingDefinitions(). */
	display(): void {
		this.renderLegacy();
	}

	getSettingDefinitions(): SettingDefinitionItem[] {
		// Each page is one navigable entry; eight of them stacked on one page ran past 7,000 px.
		return this.pages().map((page) => ({ type: 'page' as const, ...page }));
	}

	/** Redraws after a change that adds or removes rows, or that a page entry summarizes. */
	refresh(): void {
		if (requireApiVersion('1.13.0')) this.update();
		else if (this.containerEl.isConnected) this.renderLegacy();
	}

	private pages(): Page[] {
		return [
			this.providersPage(),
			this.agentPage(),
			this.mcpPage(),
			this.webdavPage(),
			this.deviceSyncPage(),
			this.skillsPage(),
			this.agentsPage(),
			this.permissionsPage(),
			this.contextPage(),
			this.sessionsPage(),
		];
	}

	/** The same definitions as the pages, drawn in one tab with SettingGroup (Obsidian 1.11). */
	private renderLegacy(): void {
		const { containerEl } = this;
		containerEl.empty();
		for (const page of this.pages()) {
			new Setting(containerEl).setName(page.name).setHeading();
			for (const section of page.items) {
				const shown =
					typeof section.visible === 'function' ? section.visible() : section.visible;
				if (shown === false) continue;
				const group = new SettingGroup(containerEl);
				if (section.heading) group.setHeading(section.heading);
				for (const button of section.extraButtons ?? []) group.addExtraButton(button);
				const list = section.type === 'list' ? (section as SettingDefinitionList) : null;
				const add = list?.addItem;
				if (add)
					group.addExtraButton((b) =>
						b
							.setIcon('plus')
							.setTooltip(add.name)
							.onClick(() => add.action(b.extraSettingsEl)),
					);
				const rows = (section.items ?? []) as Row[];
				const empty = list?.emptyState;
				if (!rows.length && empty)
					group.addSetting((s) => {
						s.setDesc(empty);
					});
				for (const row of rows)
					group.addSetting((s) => {
						s.setName(row.name);
						if (row.desc) s.setDesc(row.desc);
						row.render(s, group);
					});
			}
		}
	}

	private async save() {
		await this.plugin.saveSettings();
		await this.plugin.recalculateUsage();
	}

	// Providers

	private providersPage(): Page {
		const s = this.plugin.settings;
		const selectable = this.plugin.providers.listSelectable();
		const active = selectable.find(
			({ provider, model }) =>
				provider.id === s.activeProviderId && model.id === s.activeModelId,
		);
		const keyMissing = (p: ProviderConfig) =>
			p.authHeader && this.plugin.secrets.get(p.secretId) === null;
		const many = new Set(selectable.map((o) => o.provider.id)).size > 1;
		const defaultModel: Row = {
			name: 'Default model',
			desc: selectable.length
				? 'Used for new sessions.'
				: 'Add a model that can call tools to a provider first.',
			aliases: ['Model'],
			render: (setting) => {
				if (!selectable.length) return;
				setting.addDropdown((d) => {
					if (!active) d.addOption('', 'Choose a model');
					for (const { provider, model } of selectable)
						d.addOption(
							`${provider.id}\u0000${model.id}`,
							many ? `${model.name} (${provider.name})` : model.name,
						);
					d.setValue(active ? `${active.provider.id}\u0000${active.model.id}` : '');
					d.onChange(async (v) => {
						const [providerId, modelId] = v.split('\u0000');
						if (!providerId || !modelId) return;
						s.activeProviderId = providerId;
						s.activeModelId = modelId;
						await this.save();
						this.refresh();
					});
				});
			},
		};
		return {
			name: 'Providers',
			desc: 'Endpoints, API keys and the models Librarian may use.',
			displayValue: active?.model.name ?? '',
			status:
				s.providers.length && (!active || keyMissing(active.provider)) ? 'warning' : null,
			items: [
				{ type: 'group', visible: s.providers.length > 0, items: [defaultModel] },
				{
					type: 'list',
					heading: 'Providers',
					addItem: { name: 'Add provider', action: () => this.editProvider(null) },
					emptyState: 'Add an OpenAI-compatible server to start.',
					items: s.providers.map(
						(provider): Row => ({
							name: provider.name,
							desc: `${provider.baseUrl || 'No base URL'}, ${provider.models.length} ${provider.models.length === 1 ? 'model' : 'models'}`,
							aliases: ['API key', 'Base URL', 'Transport', 'Compatibility'],
							render: (setting) => {
								if (keyMissing(provider))
									setting.descEl.createDiv({
										cls: 'librarian-setting-warning',
										text: 'No API key on this device',
									});
								setting
									.addExtraButton((b) =>
										b
											.setIcon('pencil')
											.setTooltip('Edit')
											.onClick(() => this.editProvider(provider)),
									)
									.addExtraButton((b) =>
										b
											.setIcon('trash-2')
											.setTooltip('Delete')
											.onClick(() => this.deleteProvider(provider)),
									);
							},
						}),
					),
				},
			],
		};
	}

	private editProvider(provider: ProviderConfig | null) {
		const s = this.plugin.settings;
		new ProviderEditorModal(this.app, this.plugin, provider, async (saved) => {
			const i = provider ? s.providers.indexOf(provider) : -1;
			if (i >= 0) s.providers[i] = saved;
			else s.providers.push(saved);
			const firstModel = saved.models.find((m) => m.toolCalling);
			if (!s.activeProviderId && firstModel) {
				s.activeProviderId = saved.id;
				s.activeModelId = firstModel.id;
			}
			await this.save();
			this.refresh();
		}).open();
	}

	private deleteProvider(provider: ProviderConfig) {
		const s = this.plugin.settings;
		new ConfirmModal(
			this.app,
			`Delete provider ${provider.name}?`,
			(el) =>
				el.createEl('p', {
					text: 'Its API key on this device is cleared. Sessions that used it are kept.',
				}),
			'Delete',
			async () => {
				this.plugin.secrets.clear(provider.secretId);
				s.providers.splice(s.providers.indexOf(provider), 1);
				if (s.activeProviderId === provider.id) {
					s.activeProviderId = null;
					s.activeModelId = null;
				}
				await this.save();
				this.refresh();
			},
		).open();
	}

	// Agent

	private agentPage(): Page {
		const s = this.plugin.settings;
		const agentsMdDesc =
			'Follow AGENTS.md at the vault root, and the AGENTS.md of each folder the agent reaches in the vault or on the WebDAV storage.';
		return {
			name: 'Agent',
			desc: 'Tool iterations, vault instructions and where the chat opens.',
			items: [
				{
					type: 'group',
					heading: 'Agent loop',
					items: [
						{
							name: 'Max tool iterations',
							desc: 'Turns with tool calls before the agent stops and waits for you.',
							render: (setting) =>
								numberInput(
									setting,
									s.maxIterations > 0 ? s.maxIterations : undefined,
									async (v) => {
										s.maxIterations =
											v !== undefined && v > 0 ? Math.floor(v) : 0;
										await this.save();
									},
									'No limit',
								),
						},
						{
							name: 'Repeated call limit',
							desc: 'Stop when the same tool call fails, or returns the same result, this many times in a row. Sub-agents stop too and answer with what they have.',
							render: (setting) =>
								numberInput(
									setting,
									s.repeatedFailureLimit,
									async (v) => {
										s.repeatedFailureLimit = v ?? 3;
										await this.save();
									},
									'3',
								),
						},
						{
							name: 'Tool execution',
							desc: 'How the calls in one response run. A batch with a sequential tool in it runs one call at a time; each tool can be set under Tool permissions.',
							render: (setting) =>
								void setting.addDropdown((d) =>
									d
										.addOptions({
											parallel: 'Parallel',
											sequential: 'Sequential',
										})
										.setValue(s.toolExecution)
										.onChange(async (v) => {
											s.toolExecution =
												v === 'sequential' ? 'sequential' : 'parallel';
											await this.save();
										}),
								),
						},
					],
				},
				{
					type: 'group',
					heading: 'Instructions',
					items: [
						{
							name: 'Custom system prompt',
							desc: "The instructions every request starts with, before the vault root AGENTS.md; where the two disagree, these win. They start as Librarian's own, which Restore default brings back.",
							render: (setting) => this.systemPromptSetting(setting),
						},
						{
							name: 'Use AGENTS.md',
							desc: this.app.vault.getFileByPath('AGENTS.md')
								? agentsMdDesc
								: `${agentsMdDesc} No AGENTS.md at the vault root.`,
							render: (setting) =>
								void setting.addToggle((t) =>
									t.setValue(s.useVaultAgentsMd).onChange(async (v) => {
										s.useVaultAgentsMd = v;
										await this.save();
									}),
								),
						},
					],
				},
				{
					type: 'group',
					heading: 'Chat',
					items: [
						{
							name: 'Open chat in',
							desc: 'Where a new chat opens. An open chat stays where it is.',
							render: (setting) =>
								void setting.addDropdown((d) =>
									d
										.addOptions({ sidebar: 'Right sidebar', tab: 'Main area' })
										.setValue(s.chatLocation)
										.onChange(async (v) => {
											s.chatLocation = v === 'tab' ? 'tab' : 'sidebar';
											await this.save();
										}),
								),
						},
						{
							name: 'Commands folder',
							desc: 'Each note in it becomes a /name command. $ARGUMENTS takes the rest of the line.',
							render: (setting) =>
								void setting.addText((t) =>
									t
										.setPlaceholder('Librarian/commands')
										.setValue(s.commandsFolder)
										.onChange(async (v) => {
											s.commandsFolder = v.trim().replace(/^\/+|\/+$/g, '');
											await this.save();
										}),
								),
						},
					],
				},
			],
		};
	}

	/**
	 * The Custom system prompt: the default until edited, and stored only while it differs, so a
	 * release that improves the default still reaches everyone who kept it (LIB-FEAT-265).
	 */
	private systemPromptSetting(setting: Setting): void {
		const s = this.plugin.settings;
		setting.settingEl.addClass('librarian-prompt-setting');
		let area: TextAreaComponent | null = null;
		let restore: ButtonComponent | null = null;
		const showRestore = () => restore?.buttonEl.toggle(s.systemPrompt !== undefined);
		setting.addTextArea((t) => {
			area = t;
			t.inputEl.rows = 14;
			t.setValue(systemPromptOf(s)).onChange(async (v) => {
				if (v === DEFAULT_SYSTEM_PROMPT) delete s.systemPrompt;
				else s.systemPrompt = v;
				showRestore();
				await this.save();
			});
		});
		setting.addButton((b) => {
			restore = b;
			b.setButtonText('Restore default').onClick(() =>
				new ConfirmModal(
					this.app,
					'Restore the default system prompt?',
					(el) =>
						el.createEl('p', {
							text: 'Your edits are replaced by the default instructions.',
						}),
					'Restore',
					async () => {
						delete s.systemPrompt;
						area?.setValue(DEFAULT_SYSTEM_PROMPT);
						showRestore();
						await this.save();
					},
				).open(),
			);
		});
		showRestore();
	}

	// MCP servers

	private mcpPage(): Page {
		const servers = this.plugin.settings.mcpServers;
		const mcp = this.plugin.mcp;
		const troubled = servers.some(
			(server) =>
				server.enabled && ['needs-sign-in', 'error'].includes(mcp.state(server.id).status),
		);
		return {
			name: 'MCP servers',
			desc: 'Remote tool servers and how you sign in to them.',
			displayValue: servers.length
				? `${servers.length} ${servers.length === 1 ? 'server' : 'servers'}`
				: '',
			status: troubled ? 'warning' : null,
			items: [
				{
					type: 'list',
					heading: 'Servers',
					addItem: { name: 'Add server', action: () => this.editMcpServer(null) },
					emptyState:
						'No servers yet. Their tools ask first, and their results are marked untrusted.',
					// The order is also the order of their tool permission groups.
					onReorder: (from, to) => {
						const [moved] = servers.splice(from, 1);
						if (!moved) return;
						servers.splice(to, 0, moved);
						void this.save().then(() => this.refresh());
					},
					items: servers.map((server) => this.connecting(this.mcpServerRow(server))),
				},
			],
		};
	}

	private mcpServerRow(server: McpServerConfig): Row {
		const mcp = this.plugin.mcp;
		return {
			name: server.name,
			desc: server.url,
			aliases: ['MCP', 'OAuth', 'Sign in', 'API key'],
			render: (setting) => {
				setting.settingEl.addClass('librarian-mcp-server');
				const state = mcp.state(server.id);
				const label = MCP_STATUS_LABELS[state.status];
				// A reason says more than the state it explains, such as a missing key.
				const text =
					state.status === 'ready'
						? `${label}, ${state.tools.length} tools`
						: state.status === 'error'
							? `${label}: ${state.message ?? 'unknown'}`
							: state.status === 'needs-sign-in'
								? (state.message ?? label)
								: label;
				setting.descEl.createDiv({ cls: `librarian-mcp-status is-${state.status}`, text });
				if (mcp.handoffPending(server.id))
					setting.descEl.createDiv({
						cls: 'librarian-mcp-status is-handoff',
						text: 'A sign-in waits for your phone or tablet to take it.',
					});
				setting.addToggle((t) =>
					t
						.setTooltip('Enabled')
						.setValue(server.enabled)
						.onChange(async (v) => {
							server.enabled = v;
							await this.save();
							await mcp.connect(server.id);
							this.refresh();
						}),
				);
				// The button follows the saved sign-in, not the connection, so turning a server off
				// and on never looks like a sign-out, and a server that lists its tools without a
				// token (Google) is not shown as signed in.
				const signedIn = mcp.signedIn(server.id);
				const keyMissing =
					server.auth === 'apiKey' && !this.plugin.secrets.get(apiKeySecretId(server.id));
				// The button names what it does; this badge names what is, so Sign in and Sign out
				// never have to be read to know where a server stands (LIB-FEAT-228).
				const badge =
					server.auth === 'oauth'
						? signedIn
							? MCP_BADGES.signedIn
							: MCP_BADGES.signedOut
						: server.auth === 'apiKey'
							? keyMissing
								? MCP_BADGES.noKey
								: MCP_BADGES.keySaved
							: null;
				// A row without a badge or a button keeps their room, so every row's controls line up.
				const shown = badge ?? MCP_BADGES.signedOut;
				const el = setting.controlEl.createDiv({
					cls: `librarian-mcp-auth is-${shown.tone}`,
					attr: badge
						? { role: 'img', 'aria-label': badge.text }
						: { 'aria-hidden': 'true' },
				});
				el.toggleClass('librarian-mcp-spacer', !badge);
				setIcon(el.createSpan({ cls: 'librarian-mcp-auth-icon' }), shown.icon);
				steadyLabel(
					el.createSpan(),
					Object.values(MCP_BADGES).map((b) => b.text),
					shown.text,
				);
				if (!server.enabled && !signedIn)
					setting.addButton((b) => {
						steadyLabel(b.buttonEl, MCP_BUTTON_LABELS, 'Sign in');
						b.buttonEl.addClass('librarian-mcp-spacer');
						b.buttonEl.setAttrs({ 'aria-hidden': 'true', tabindex: '-1' });
					});
				else {
					// A server that will not register this app gets Reconnect: Sign in would fail the same way.
					const oauth = server.auth === 'oauth' && !state.signInBlocked;
					const label = signedIn
						? 'Sign out'
						: oauth
							? 'Sign in'
							: keyMissing
								? 'Add key'
								: 'Reconnect';
					setting.addButton((b) => {
						steadyLabel(b.buttonEl, MCP_BUTTON_LABELS, label);
						// Only the step the server waits for is accented; Sign out stays quiet.
						if (label === 'Sign in' || label === 'Add key') b.setCta();
						b.onClick(async () => {
							if (signedIn) await mcp.signOut(server.id);
							else if (keyMissing) return this.editMcpServer(server);
							else if (oauth) await mcp.signIn(server.id);
							else await mcp.connect(server.id);
							this.refresh();
						});
					});
				}
				setting
					.addExtraButton((b) =>
						b
							.setIcon('list')
							.setTooltip('View tools')
							.onClick(() => new McpToolsModal(this.app, this.plugin, server).open()),
					)
					.addExtraButton((b) =>
						b
							.setIcon('pencil')
							.setTooltip('Edit')
							.onClick(() => this.editMcpServer(server)),
					)
					.addExtraButton((b) =>
						b
							.setIcon('trash-2')
							.setTooltip('Remove')
							.onClick(() =>
								new ConfirmModal(
									this.app,
									`Remove MCP server ${server.name}?`,
									(el) =>
										el.createEl('p', {
											text: 'Its sign-in and its tool permissions are removed too.',
										}),
									'Remove',
									async () => {
										await mcp.remove(server.id);
										await this.plugin.recalculateUsage();
										this.refresh();
									},
								).open(),
							),
					);
			},
		};
	}

	private editMcpServer(existing: McpServerConfig | null) {
		const mcp = this.plugin.mcp;
		new McpServerEditorModal(this.app, this.plugin, existing, async (saved, typed) => {
			if (existing) Object.assign(existing, saved);
			else this.plugin.settings.mcpServers.push(saved);
			if (typed.key && saved.auth === 'apiKey')
				this.plugin.secrets.set(apiKeySecretId(saved.id), typed.key);
			if (typed.clientSecret && saved.auth === 'oauth')
				this.plugin.secrets.set(clientSecretId(saved.id), typed.clientSecret);
			// A secret without its client is of no use and must not linger on the device.
			if (!saved.oauthClientId) this.plugin.secrets.clear(clientSecretId(saved.id));
			await this.save();
			await mcp.connect(saved.id);
			this.refresh();
		}).open();
	}

	// Device sync

	/**
	 * The sync passphrase. With it the fixed secrets travel sealed in the settings, and the MCP
	 * sign-ins in files of their own (LIB-FEAT-233, LIB-FEAT-289).
	 */
	private deviceSyncPage(): Page {
		const secrets = this.plugin.secrets;
		const state = secrets.state;
		const waiting = state === 'off' && secrets.hasBundle();
		const status =
			state === 'on'
				? `${secrets.usesSharedPassphrase ? 'On with the Google Calendar Tasks Sync passphrase of this device' : 'On'}, ${secrets.sealedCount()} sealed`
				: state === 'locked'
					? 'Locked: this passphrase does not open what another device sealed.'
					: waiting
						? 'Another device sealed keys here. Enter its passphrase to use them.'
						: 'Off';
		let pending = '';
		return {
			name: 'Device sync',
			desc: 'Keys and sign-ins for your other devices, and a settings backup.',
			displayValue: state === 'on' ? 'On' : state === 'locked' ? 'Locked' : 'Off',
			status: state === 'locked' || waiting ? 'warning' : null,
			items: [
				{
					type: 'group',
					items: [
						{
							name: 'Sync passphrase',
							desc: "API keys, the WebDAV password and client secrets are sealed with it into this plugin's data file, which your vault's sync carries to your other devices. Enter the same one once on each device.",
							aliases: ['Passphrase', 'Sync', 'Devices', 'Keychain'],
							render: (setting) => {
								setting.setClass('librarian-secret-input');
								setting.descEl.createDiv({
									cls: `librarian-sync-status is-${waiting ? 'waiting' : state}`,
									text: status,
								});
								setting
									.addText((t) => {
										t.inputEl.type = 'password';
										t.setPlaceholder(
											this.app.secretStorage.getSecret(PASSPHRASE_ID)
												? 'Saved on this device'
												: 'Passphrase',
										);
										t.onChange((v) => {
											pending = v;
										});
									})
									.addButton((b) =>
										b.setButtonText('Save').onClick(async () => {
											if (!pending) return;
											// Deriving the key takes a moment, longer on a phone.
											b.setDisabled(true);
											const result = await secrets.setPassphrase(pending);
											new Notice(
												result === 'locked'
													? 'This passphrase does not open what another device sealed.'
													: 'Keys and client secrets are sealed with this passphrase.',
											);
											await this.plugin.mcp.claimHandoffs();
											this.refresh();
										}),
									);
							},
						},
						{
							name: 'Sign-ins',
							desc: 'A sign-in to an MCP server made on one device reaches your other devices with the same passphrase through the sync, even where a server lets no phone sign in. A device that has a working sign-in of its own keeps it. Signing out ends the sign-in on the devices that share it.',
							aliases: ['OAuth', 'Mobile', 'Phone', 'Tablet'],
							render: () => {},
						},
					],
				},
				{
					type: 'group',
					heading: 'Backup',
					items: [
						{
							name: 'Export settings',
							desc: 'Writes every setting to a JSON file at the top of the vault. Keys go in sealed with the sync passphrase, so only a device with the same passphrase opens them. MCP sign-ins and chat history are not included.',
							aliases: ['Backup', 'Export', 'Save settings'],
							render: (setting) => {
								setting.addButton((b) =>
									b.setButtonText('Export').onClick(async () => {
										const path = await this.plugin.exportSettings();
										new Notice(
											secrets.state === 'on'
												? `Settings exported to ${path}, with the keys sealed.`
												: `Settings exported to ${path}. The keys of this device are not in it: set a sync passphrase first to include them.`,
										);
									}),
								);
							},
						},
						{
							name: 'Import settings',
							desc: 'Replaces every setting on this device with an exported file.',
							aliases: ['Backup', 'Import', 'Restore'],
							render: (setting) => {
								setting.addButton((b) =>
									b
										.setButtonText('Import')
										.onClick(() =>
											new BackupFileModal(
												this.app,
												(file) => void this.importFrom(file),
											).open(),
										),
								);
							},
						},
					],
				},
			],
		};
	}

	/** Checks the file, asks before replacing everything, then says what came back (LIB-FEAT-241). */
	private async importFrom(file: TFile): Promise<void> {
		const next = settingsFromBackup(await this.app.vault.read(file));
		if ('error' in next) {
			new Notice(next.error);
			return;
		}
		new ConfirmModal(
			this.app,
			'Import settings?',
			(el) => {
				el.createEl('p', {
					text: `Every setting on this device is replaced with the ones in ${file.name}.`,
				});
				el.createEl('p', {
					text: 'Server sign-ins are not in it. Sign in again, or on a phone take one from the desktop.',
				});
			},
			'Import',
			async () => {
				await this.plugin.importSettings(next);
				const state = this.plugin.secrets.state;
				new Notice(
					!next.sealedSecrets
						? 'Settings imported. They held no keys, so enter them again.'
						: state === 'on'
							? 'Settings imported, with their keys.'
							: 'Settings imported. Enter the sync passphrase they were exported with under Device sync to bring back the keys.',
				);
				this.refresh();
			},
		).open();
	}

	// WebDAV storage

	/** One WebDAV storage. The password goes to this device's SecretStorage only. */
	private webdavPage(): Page {
		const w = this.plugin.settings.webdav;
		const saved = !!this.plugin.secrets.get(WEBDAV_SECRET_ID);
		let pending = '';
		return {
			name: 'WebDAV storage',
			desc: 'One WebDAV server, such as a NAS, the agent may reach.',
			displayValue: w.enabled ? 'On' : 'Off',
			status: w.enabled && (!w.url.trim() || (!!w.username && !saved)) ? 'warning' : null,
			items: [
				{
					type: 'group',
					items: [
						{
							name: 'Enabled',
							desc: 'The agent reaches these files through the WebDAV tools, on desktop and phone.',
							aliases: ['WebDAV', 'NAS', 'Synology', 'Remote storage'],
							render: (setting) =>
								void setting.addToggle((t) =>
									t.setValue(w.enabled).onChange(async (v) => {
										w.enabled = v;
										await this.save();
										// The storage group under Tool permissions comes and goes with this.
										this.refresh();
									}),
								),
						},
						{
							name: 'URL',
							desc: 'Address of the folder the agent may reach. Storage paths start here.',
							render: (setting) => {
								setting.settingEl.addClass('librarian-wide-input');
								setting.addText((t) =>
									t
										.setPlaceholder('https://nas.example.com/webdav')
										.setValue(w.url)
										.onChange(async (v) => {
											w.url = v.trim();
											await this.save();
										}),
								);
							},
						},
						{
							name: 'User name',
							render: (setting) =>
								void setting.addText((t) =>
									t
										.setPlaceholder('Optional')
										.setValue(w.username)
										.onChange(async (v) => {
											w.username = v.trim();
											await this.save();
										}),
								),
						},
						{
							name: 'Password',
							desc: keptWhere(this.plugin.secrets),
							render: (setting) =>
								void setting
									.setClass('librarian-secret-input')
									.addText((t) => {
										t.inputEl.type = 'password';
										t.setPlaceholder(
											saved
												? 'Saved on this device'
												: 'Not saved on this device',
										);
										t.onChange((v) => {
											pending = v;
										});
									})
									.addButton((b) =>
										b.setButtonText('Save').onClick(() => {
											if (!pending) return;
											this.plugin.secrets.set(WEBDAV_SECRET_ID, pending);
											new Notice('Password saved on this device.');
											this.refresh();
										}),
									),
						},
						{
							name: 'Connection',
							desc: 'Checks the address, the user name and the password.',
							render: (setting) =>
								void setting.addButton((b) =>
									b.setButtonText('Test').onClick(async () => {
										b.setDisabled(true);
										try {
											const client = new WebDavClient({
												url: w.url,
												username: w.username,
												password: this.plugin.secrets.get(WEBDAV_SECRET_ID),
											});
											new Notice(
												(await client.stat(''))
													? 'Connected to the storage.'
													: 'Not found: /',
											);
										} catch (error) {
											new Notice(
												error instanceof Error
													? error.message
													: String(error),
											);
										} finally {
											b.setDisabled(false);
										}
									}),
								),
						},
					],
				},
			],
		};
	}

	// Skills

	/** Found skills, each with its permission and, when asked, its listing. */
	private skillsPage(): Page {
		const { skills, diagnostics } = this.plugin.skills;
		const hooks = listHooks();
		const sections: Section[] = [];
		if (skills.length)
			sections.push({
				type: 'group',
				items: [
					this.bulkRow(
						SKILLS_GROUP_ID,
						'All skills',
						'A new skill asks first, and the model finds it with skill_search.',
						hooks,
					),
					this.advancedRow(
						'Listing',
						'Choose for each skill whether the model sees it upfront or finds it with skill_search.',
					),
				],
			});
		sections.push({
			type: 'list',
			heading: 'Found skills',
			addItem: { name: 'Add skill', action: () => this.editSkill(null) },
			extraButtons: [
				(b) =>
					b
						.setIcon('refresh-cw')
						.setTooltip('Rescan')
						// The skill manager announces the new list, which redraws the page.
						.onClick(() => void this.plugin.skills.scan()),
			],
			...(skills.length > 5
				? { search: { placeholder: 'Search skills', match: rowMatches } }
				: {}),
			emptyState:
				'No skills yet. Add one here, or put a folder with a SKILL.md inside a folder named .agents/skills at the vault root or in any folder, then rescan.',
			items: skills.map((skill) => this.skillRow(skill, hooks)),
		});
		if (diagnostics.length)
			sections.push({
				type: 'group',
				heading: 'Problems',
				items: diagnostics.map(
					(d): Row => ({
						name: d.location,
						desc: d.message,
						render: (setting) => setting.settingEl.addClass('librarian-skill-problem'),
					}),
				),
			});
		return {
			name: 'Skills',
			desc: 'SKILL.md folders, and what each skill may do.',
			displayValue: `${skills.length} ${skills.length === 1 ? 'skill' : 'skills'}`,
			status: diagnostics.length ? 'warning' : null,
			items: sections,
		};
	}

	/** Name with the skill icon the chat chips use, the description, then the path on its own line. */
	private skillRow(skill: Skill, hooks: ListHooks): Row {
		const key = skillKey(skill.name);
		return {
			name: skill.name,
			desc: skill.description,
			aliases: [skill.location],
			render: (setting) => {
				setting.settingEl.addClass('librarian-skill');
				const icon = createSpan({ cls: 'librarian-skill-icon' });
				setIcon(icon, 'sparkles');
				setting.nameEl.prepend(icon);
				const path = setting.descEl.createDiv({ cls: 'librarian-skill-path' });
				setIcon(path.createSpan({ cls: 'librarian-skill-path-icon' }), 'folder');
				// A narrow pane wraps the path after a slash rather than inside a folder name.
				const text = path.createSpan();
				for (const [i, part] of skill.location.split('/').entries()) {
					if (i > 0) {
						text.appendText('/');
						text.createEl('wbr');
					}
					text.appendText(part);
				}
				if (this.showAdvanced) this.listingSelect(setting, key);
				this.permissionControl(setting, key, hooks);
				setting
					.addExtraButton((b) =>
						b
							.setIcon('pencil')
							.setTooltip('Edit')
							.onClick(() => this.editSkill(skill)),
					)
					.addExtraButton((b) =>
						b
							.setIcon('trash-2')
							.setTooltip('Delete')
							.onClick(() => this.deleteSkill(skill)),
					);
			},
		};
	}

	/** The skill editor; the scan it ends with redraws the page (LIB-FEAT-282). */
	private editSkill(skill: Skill | null) {
		new SkillEditorModal(this.app, this.plugin.skills, skill, () =>
			this.plugin.recalculateUsage(),
		).open();
	}

	private deleteSkill(skill: Skill) {
		new ConfirmModal(
			this.app,
			`Delete skill ${skill.name}?`,
			(el) =>
				el.createEl('p', {
					text: `Its folder ${skill.dir} and the files in it move to the trash.`,
				}),
			'Delete',
			async () => {
				await this.plugin.skills.remove(skill);
				await this.plugin.recalculateUsage();
			},
		).open();
	}

	// Sub-agents

	/**
	 * How many sub-agents run at once, and every agent the main agent can start, built in or found
	 * in .agents/agents, with its permission to start (LIB-FEAT-268).
	 */
	private agentsPage(): Page {
		const { agents, diagnostics } = this.plugin.agentDefs;
		const s = this.plugin.settings;
		const hooks = listHooks();
		const sections: Section[] = [
			{
				type: 'group',
				items: [
					{
						name: 'Max sub-agents',
						desc: 'How many sub-agents run at once, across all sessions. Further spawn_agent calls wait for a slot. Keep it small on a phone.',
						render: (setting) =>
							numberInput(
								setting,
								s.maxSubagents,
								async (v) => {
									s.maxSubagents =
										v === undefined
											? 3
											: Math.min(8, Math.max(1, Math.floor(v)));
									await this.save();
								},
								'3',
							),
					},
					this.bulkRow(
						AGENTS_GROUP_ID,
						'All agents',
						'A new agent asks before it starts, unless it only reads. Blocked agents are not offered to the model.',
						hooks,
					),
				],
			},
			{
				type: 'group',
				heading: 'Defaults',
				items: this.runDefaultRows(),
			},
			{
				type: 'list',
				heading: 'Agents',
				extraButtons: [
					(b) =>
						b
							.setIcon('refresh-cw')
							.setTooltip('Rescan')
							// The agent manager announces the new list, which redraws the page.
							.onClick(() => void this.plugin.agentDefs.scan()),
				],
				...(agents.length > 5
					? { search: { placeholder: 'Search agents', match: rowMatches } }
					: {}),
				items: agents.map((agent) => this.agentRow(agent, hooks)),
			},
		];
		if (diagnostics.length)
			sections.push({
				type: 'group',
				heading: 'Problems',
				items: diagnostics.map(
					(d): Row => ({
						name: d.location,
						desc: d.message,
						render: (setting) => setting.settingEl.addClass('librarian-skill-problem'),
					}),
				),
			});
		return {
			name: 'Sub-agents',
			desc: 'Agents the main agent hands work to, from .agents/agents, and what each may do.',
			displayValue: `${agents.length} ${agents.length === 1 ? 'agent' : 'agents'}`,
			status: diagnostics.length ? 'warning' : null,
			items: sections,
		};
	}

	/**
	 * Laid out as a skill row: the name with the agent icon in its color, the description, what
	 * its definition lets it do, and where it comes from.
	 */
	private agentRow(agent: AgentDefinition, hooks: ListHooks): Row {
		return {
			name: agent.name,
			desc: agent.description,
			aliases: agent.location ? [agent.location] : [],
			render: (setting) => {
				setting.settingEl.addClass('librarian-skill', 'librarian-agent');
				const icon = createSpan({ cls: 'librarian-skill-icon librarian-agent-icon' });
				if (agent.color) icon.addClass(`is-${agent.color}`);
				setIcon(icon, 'bot');
				setting.nameEl.prepend(icon);
				const can = agentCapabilities(agent);
				if (can) setting.descEl.createDiv({ cls: 'librarian-agent-caps', text: can });
				// What it runs with now, wherever each value comes from (LIB-FEAT-329).
				const run = runSettingsOf(agent, this.plugin.settings);
				setting.descEl.createDiv({
					cls: 'librarian-agent-caps',
					text: RUN_ROWS.map(
						(r) => `${r.name}: ${describeRun(r.key, run[r.key].value)}`,
					).join('. '),
				});
				const where = setting.descEl.createDiv({ cls: 'librarian-skill-path' });
				setIcon(
					where.createSpan({ cls: 'librarian-skill-path-icon' }),
					agent.location ? 'file-text' : 'package',
				);
				where.createSpan({ text: agent.location ?? 'Built in' });
				this.permissionControl(setting, agentKey(agent.name), hooks);
				setting.addExtraButton((b) =>
					b
						.setIcon('sliders-horizontal')
						.setTooltip('Run settings')
						.onClick(() =>
							new AgentRunModal(this.app, this.plugin, agent, () =>
								this.refresh(),
							).open(),
						),
				);
			},
		};
	}

	/**
	 * What every sub-agent runs with where neither its own settings nor its file says
	 * (LIB-FEAT-329). An empty Max turns goes back to its default.
	 */
	private runDefaultRows(): Row[] {
		const s = this.plugin.settings;
		const models = runModels(this.plugin);
		const fallback: Record<string, string> = {
			model: 'Same as the main agent',
			effort: 'Same as the main agent',
			temperature: "Provider's",
			maxTurns: String(DEFAULT_SETTINGS.subagentDefaults.maxTurns),
		};
		return RUN_ROWS.map(
			(row): Row => ({
				name: row.name,
				desc: row.desc,
				render: (setting) =>
					runControl(
						setting,
						row.key,
						s.subagentDefaults[row.key],
						fallback[row.key] ?? '',
						models,
						async (v) => {
							const next: Record<string, unknown> = { ...s.subagentDefaults };
							if (v === undefined) delete next[row.key];
							else next[row.key] = v;
							next.maxTurns ??= DEFAULT_SETTINGS.subagentDefaults.maxTurns;
							s.subagentDefaults = next;
							await this.save();
						},
					),
			}),
		);
	}

	// Tool permissions

	private permissionsPage(): Page {
		const perms = this.plugin.permissions;
		const labels = this.toolLabels();
		const sections: Section[] = [
			{
				type: 'group',
				items: [
					...this.codemodeRows(),
					this.connecting(
						this.advancedRow(
							'Execution and exposure',
							'Show how each tool runs, and how the model reaches it: declared upfront (Direct), called from codemode scripts (Codemode), or declared once tool_search finds it (Deferred).',
						),
					),
				],
			},
		];
		for (const group of perms.groups()) {
			// Skills and sub-agents have their own pages.
			if (group.id === SKILLS_GROUP_ID || group.id === AGENTS_GROUP_ID) continue;
			const hooks = listHooks();
			sections.push({
				type: 'list',
				heading: group.label,
				emptyState: 'Its tools show here once the server connects.',
				items: group.tools.length
					? [
							this.bulkRow(group.id, 'Set all', groupNote(group.id), hooks),
							...group.tools.map((tool) =>
								this.toolRow(tool, labels.get(tool) ?? tool, hooks),
							),
						]
					: [],
			});
		}
		return {
			name: 'Tool permissions',
			desc: 'What each tool may do without asking.',
			items: sections,
		};
	}

	/**
	 * What the chat's tool cards call each tool. An MCP tool drops its server's name, which its
	 * group heading already shows.
	 */
	private toolLabels(): Map<string, string> {
		const labels = new Map<string, string>([
			[TOOL_SEARCH_NAME, 'Find tools'],
			[SKILL_SEARCH_NAME, 'Find skills'],
		]);
		for (const { tool } of this.plugin.registry.entries()) {
			const server = this.plugin.settings.mcpServers.find((s) =>
				tool.name.startsWith(`${s.id}__`),
			);
			const prefix = server ? `${server.name}: ` : '';
			labels.set(
				tool.name,
				prefix && tool.label.startsWith(prefix)
					? tool.label.slice(prefix.length)
					: tool.label,
			);
		}
		return labels;
	}

	private toolRow(tool: string, label: string, hooks: ListHooks): Row {
		return {
			name: label,
			desc: label === tool ? '' : tool,
			aliases: [tool],
			render: (setting) => {
				setting.settingEl.addClass('librarian-tool-row');
				if (this.showAdvanced) {
					this.executionSelect(setting, tool);
					// The two searches are how deferred things are found, so they are always listed.
					if (tool !== TOOL_SEARCH_NAME && tool !== SKILL_SEARCH_NAME)
						this.exposureSelect(setting, tool);
				}
				this.permissionControl(setting, tool, hooks);
			},
		};
	}

	/** First row of a permission list: one choice for every row in it, Mixed when they differ. */
	private bulkRow(groupId: string, name: string, desc: string, hooks: ListHooks): Row {
		const perms = this.plugin.permissions;
		return {
			name,
			desc,
			render: (setting) => {
				setting.settingEl.addClass('librarian-bulk-row');
				setting.addDropdown((d) => {
					d.selectEl.setAttr('aria-label', `${name} permission`);
					const fill = () => {
						const display = perms.getGroupDisplay(groupId);
						d.selectEl.empty();
						if (display === 'mixed')
							d.selectEl.createEl('option', {
								value: 'mixed',
								text: 'Mixed',
								attr: { disabled: 'true' },
							});
						for (const p of PERMISSIONS) d.addOption(p, PERMISSION_LABELS[p]);
						d.setValue(display);
					};
					fill();
					hooks.fill = fill;
					d.onChange(async (v) => {
						if (v === 'mixed') return;
						await perms.setGroup(groupId, v as ToolPermission);
						for (const refresh of hooks.rows) refresh();
						fill();
						await this.plugin.recalculateUsage();
					});
				});
			},
		};
	}

	/**
	 * A row of a page that shows the servers' state or tools: drawing it connects them, which
	 * the app's start no longer does (issue #100).
	 */
	private connecting(row: Row): Row {
		return {
			...row,
			render: (setting, group) => {
				void this.plugin.connectMcp();
				return row.render(setting, group);
			},
		};
	}

	/** Shows or hides the execution and listing choices; one switch for this page and the other. */
	private advancedRow(name: string, desc: string): Row {
		return {
			name,
			desc,
			render: (setting) =>
				void setting.addToggle((t) =>
					t.setValue(this.showAdvanced).onChange((v) => {
						this.showAdvanced = v;
						this.refresh();
					}),
				),
		};
	}

	/** Three icon radios: Always allow, Ask first, Blocked. The tooltip names each and says what it does. */
	private permissionControl(setting: Setting, key: string, hooks: ListHooks) {
		const perms = this.plugin.permissions;
		const group = setting.controlEl.createDiv({
			cls: 'librarian-segmented',
			attr: { role: 'radiogroup', 'aria-label': `${key} permission` },
		});
		const options = PERMISSIONS.map((p) => {
			const locked = p === 'always_allow' && !perms.canAlwaysAllow(key);
			const why = locked
				? 'The server marks this tool destructive.'
				: PERMISSION_DESCRIPTIONS[p];
			const el = segment(
				group,
				PERMISSION_LABELS[p],
				() =>
					void (async () => {
						await perms.setTool(key, p);
						refresh();
						hooks.fill();
						// No hover on a phone or tablet: the tap itself shows what the icon means.
						if (Platform.isMobile) new Notice(`${PERMISSION_LABELS[p]}: ${why}`);
						await this.plugin.recalculateUsage();
					})(),
			);
			setIcon(el, PERMISSION_ICONS[p]);
			setTooltip(el, `${PERMISSION_LABELS[p]}\n${why}`, { classes: ['librarian-tooltip'] });
			if (locked) {
				el.addClass('is-disabled');
				el.setAttr('aria-disabled', 'true');
			}
			return { p, el };
		});
		const refresh = () => {
			const current = perms.get(key);
			for (const { p, el } of options) setChecked(el, p === current);
		};
		refresh();
		hooks.rows.push(refresh);
	}

	private executionSelect(setting: Setting, tool: string) {
		setting.addDropdown((d) => {
			d.selectEl.addClass('librarian-tool-execution');
			d.selectEl.setAttr('aria-label', `${tool} execution`);
			d.addOptions({ parallel: 'Parallel', sequential: 'Sequential' })
				.setValue(this.plugin.toolExecutionOf(tool))
				.onChange((v) => {
					this.plugin.settings.toolExecutionByTool[tool] =
						v === 'sequential' ? 'sequential' : 'parallel';
					void this.save();
				});
		});
	}

	private exposureSelect(setting: Setting, key: string) {
		setting.addDropdown((d) => {
			d.selectEl.addClass('librarian-tool-exposure');
			d.selectEl.setAttr('aria-label', `${key} exposure`);
			// No script calls codemode or spawn_agent.
			const scripted = key !== CODEMODE_NAME && key !== SPAWN_AGENT_NAME;
			d.addOptions({
				direct: 'Direct',
				...(scripted ? { codemode: 'Codemode' } : {}),
				deferred: 'Deferred',
			})
				.setValue(this.plugin.toolExposureOf(key))
				.onChange((v) => {
					const exposure = v as ToolExposure;
					// Its default again: an MCP tool follows its server's choice from then on.
					if (exposure === this.plugin.defaultExposureOf(key))
						delete this.plugin.settings.toolExposure[key];
					else this.plugin.settings.toolExposure[key] = exposure;
					void this.save();
				});
		});
	}

	/** A skill is listed in the system prompt or found with skill_search. */
	private listingSelect(setting: Setting, key: string) {
		setting.addDropdown((d) => {
			d.selectEl.addClass('librarian-tool-deferred');
			d.selectEl.setAttr('aria-label', `${key} listing`);
			d.addOptions({ listed: 'Listed', deferred: 'Deferred' })
				.setValue(this.plugin.toolDeferredOf(key) ? 'deferred' : 'listed')
				.onChange((v) => {
					this.plugin.settings.toolDeferredByTool[key] = v === 'deferred';
					void this.save();
				});
		});
	}

	/** Pi's codemode settings: what the codemode section lists, and how much of it it declares. */
	private codemodeRows(): Row[] {
		const c = this.plugin.settings.codemode;
		return [
			{
				name: 'Codemode mode',
				desc: "On: the Direct tools stay declared, and scripts call them too. Only: they leave the model's list, and the codemode section declares them for scripts instead. Only applies while codemode itself is Direct.",
				aliases: ['codemode'],
				render: (setting) =>
					void setting.addDropdown((d) =>
						d
							.addOptions({ on: 'On', only: 'Only' })
							.setValue(c.mode)
							.onChange(async (v) => {
								c.mode = v === 'only' ? 'only' : 'on';
								await this.save();
							}),
					),
			},
			{
				name: 'Codemode inline budget',
				desc: "Tokens, at four characters each, the codemode section may spend on the declarations of the Codemode tools. Past it a tool is only named, and scripts look it up with api(). An MCP server's tools are always looked up so.",
				aliases: ['codemode'],
				render: (setting) =>
					numberInput(
						setting,
						c.inlineBudget,
						async (v) => {
							c.inlineBudget = Math.max(0, Math.floor(v ?? 0));
							await this.save();
						},
						'0',
					),
			},
		];
	}

	// Context

	private contextPage(): Page {
		const c = this.plugin.settings.context;
		return {
			name: 'Context',
			desc: 'When to warn about the context window and when to compact it.',
			items: [
				{
					type: 'group',
					items: [
						{
							name: 'Warning at (%)',
							desc: 'The context ring warns at this share of the usable input.',
							render: (setting) =>
								numberInput(
									setting,
									Math.round(c.warningAt * 100),
									async (v) => {
										c.warningAt = Math.min(100, Math.max(1, v ?? 70)) / 100;
										await this.save();
									},
									'70',
								),
						},
						{
							name: 'Compact at (%)',
							desc: 'The conversation so far is replaced by a summary at this share of the usable input, keeping your recent messages word for word.',
							render: (setting) =>
								numberInput(
									setting,
									Math.round(c.compactAt * 100),
									async (v) => {
										c.compactAt = Math.min(100, Math.max(1, v ?? 85)) / 100;
										await this.save();
									},
									'85',
								),
						},
						{
							name: 'Reserved output tokens',
							desc: 'Room held back for the answer. The usable input is what the window has left after this and the margin.',
							render: (setting) =>
								numberInput(
									setting,
									c.reserveOutputTokens === 'model-max'
										? undefined
										: c.reserveOutputTokens,
									async (v) => {
										c.reserveOutputTokens = v === undefined ? 'model-max' : v;
										await this.save();
									},
									'Model maximum',
								),
						},
						{
							name: 'Safety margin tokens',
							desc: 'Extra room, capped at 10% of the context window.',
							render: (setting) =>
								numberInput(
									setting,
									c.safetyMarginTokens,
									async (v) => {
										c.safetyMarginTokens = v ?? 4096;
										await this.save();
									},
									'4096',
								),
						},
					],
				},
			],
		};
	}

	// Sessions

	private sessionsPage(): Page {
		const list = this.sessionList;
		// Every session a chat shows, now that there may be several (LIB-FEAT-275).
		const shown = this.plugin.hub.shownIds();
		return {
			name: 'Sessions',
			desc: 'Past conversations, and where they are kept with their rewind snapshots.',
			displayValue: list
				? `${list.length} ${list.length === 1 ? 'session' : 'sessions'}`
				: '',
			items: [
				{
					type: 'list',
					// There from the first draw: a redraw after the list arrives keeps the header.
					search: { placeholder: 'Search sessions', match: rowMatches },
					emptyState: list ? 'No sessions yet.' : 'Loading sessions',
					items: (list ?? []).map((session) =>
						this.sessionRow(session, shown.has(session.id)),
					),
				},
				{
					type: 'group',
					items: [
						{
							name: 'Storage',
							desc: `Each session is a JSONL file in ${this.plugin.sessions.sessionsDir}. Rewind snapshots are kept next to them.`,
							aliases: ['History', 'Snapshots', 'Rewind'],
							// Drawn whenever the page is: the list is read then, not at startup.
							render: () => void this.loadSessions(),
						},
					],
				},
			],
		};
	}

	/** A row opens its session in the chat; the pencil renames it and the bin deletes it. */
	private sessionRow(session: SessionSummary, isCurrent: boolean): Row {
		return {
			name: session.title,
			desc: `${session.providerId || '?'}/${session.modelId || '?'}, ${new Date(session.updatedAt).toLocaleString()}`,
			render: (setting) => {
				setting.settingEl.addClass('librarian-session-setting');
				setting.settingEl.toggleClass('is-current', isCurrent);
				const info = setting.infoEl;
				info.setAttr('role', 'button');
				info.setAttr('tabindex', '0');
				info.addEventListener('click', () => void this.openSession(session));
				info.addEventListener('keydown', (e) => {
					if (e.key === 'Enter') void this.openSession(session);
				});
				setting
					.addExtraButton((b) =>
						b
							.setIcon('pencil')
							.setTooltip('Rename')
							.onClick(() =>
								renameSession(this.plugin, session, () => this.loadSessions()),
							),
					)
					.addExtraButton((b) =>
						b
							.setIcon('trash-2')
							.setTooltip('Delete')
							.onClick(() =>
								confirmDeleteSession(this.plugin, session, () =>
									this.loadSessions(),
								),
							),
					);
			},
		};
	}

	/** Reads the session list and redraws only when it changed, so the redraw's own read stops. */
	private async loadSessions(): Promise<void> {
		// A sub-agent's session opens from the conversation that started it, not from here.
		const list = (await this.plugin.sessions.list()).filter((s) => !s.parentId);
		const key = (l: SessionSummary[]) =>
			l.map((s) => `${s.id} ${s.updatedAt} ${s.title}`).join('\n');
		if (this.sessionList && key(list) === key(this.sessionList)) return;
		this.sessionList = list;
		this.refresh();
	}

	private async openSession(session: SessionSummary) {
		// The settings window covers the chat, so it closes before the session opens there.
		(this.app as unknown as { setting: { close(): void } }).setting.close();
		const view = await this.plugin.activateView();
		await view?.openSession(session.id);
	}
}

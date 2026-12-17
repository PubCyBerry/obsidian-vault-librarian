# Vault Librarian

An agent that lives in your Obsidian vault. Ask in plain language: it searches your notes with small tools, reads what it finds, answers with the lines it used, and changes a note only after you approve. It works the same on desktop and on your phone, with any model that speaks the OpenAI API: a local server, a company gateway or a commercial API.

<p align="center">
  <img src="docs/media/tour.gif" width="900" alt="Asking what was decided about a project: the agent searches the vault, reads the notes it found and answers with links to the lines it used">
</p>

The full tour: a question and the steps behind its answer, two note changes approved on their cards, and a rewind that takes both back.

https://github.com/user-attachments/assets/55285424-031b-418f-a7f2-c402bc89d1e8

- [What you get](#what-you-get)
- [Get started](#get-started)
- [Commands](#commands)
- [Privacy](#privacy)
- [Development](#development)

## What you get

### Answers from the notes it read

There is no index to build or keep in sync. The agent looks around your vault the way a coding agent looks around a repository: `find` and `grep` to locate notes, `read` to open them, as many times as it needs. It answers from what it actually read and cites the lines as links, such as `Meetings/2026-09-15 Design review.md:11-18`. Select one to open the note at those lines. A `[[wikilink]]` in an answer opens in a new tab.

<img src="docs/media/answer.png" width="470" alt="An answer in the chat that sums up a design decision and the open items, with links to the lines of the meeting and project notes it read">

### Every step in view

Each request gets one work block. While the agent works its header shows a thought orb that moves with what the agent is doing, what it is doing, the seconds so far and the tokens written. What it is doing is the heading of its latest thought when the model writes reasoning summaries with headings, as OpenAI and Gemini models do, else a word for it (**Thinking**, **Writing**, **Working**); waiting for your approval and agents at work come first. It holds each for a moment and the orb dissolves into its next motion, so quick steps do not flicker by. It folds into **Worked for** and the time it took. Unfold it for a timeline that reads like a coding agent's terminal: each thought by its heading, or the start of it, then each tool call on a line of its own as `name(what it was given)`, a dot for how it went, and what it came to underneath. The calls of a response hang under its thought or its note, the task they serve. Select a line to see its arguments and its result.

<img src="docs/media/timeline.png" width="470" alt="The unfolded timeline with thinking steps and tool chips, and a popover showing the lines a grep call found">

### Changes wait for your approval

Tools that only read run on their own, several at once. Anything that changes a note or a file, or runs a command, shows a card first: a new note with its full content, an edit as before and after. Approve it, reject it, or allow that tool from now on.

<img src="docs/media/approve-edit.png" width="470" alt="An approval card for an edit, showing the task line before and after it was ticked off">

### Rewind a wrong turn

Go back to any earlier message. The turns after it collapse, and the notes the agent created or changed in that span go back to how they were. Notes you edited yourself in the meantime are left alone and listed. The message returns to the composer so you can word it differently.

<img src="docs/media/rewind.png" width="700" alt="The rewind dialog listing the turns that will collapse and the note changes that will be reverted">

### On your phone too

The same plugin runs on iPhone, iPad and Android, and the phone talks to your model provider directly, with nothing to run on a computer. Sessions and settings are files in the plugin folder, so your vault's sync carries them to your other devices. While the agent works, the screen stays on; a request the phone cut off in the background carries on when you come back.

<img src="docs/media/mobile.gif" width="300" alt="On a phone, the agent answers what is still open in a project and who owns it">

### A shell, the web and Obsidian commands

`bash` runs a shell inside Obsidian, not on your computer. The vault is its working folder, so `grep`, `sed`, `awk`, `jq` and the rest work on your notes. `curl` fetches any URL through Obsidian, with no CORS setup and the same on phones, `pdftotext` turns a PDF into text, and `obsidian` runs any Obsidian CLI command. Every `bash` call asks first by default, and the card shows the whole command.

`read` opens more than notes: a PDF comes back as its text, page by page, and a picture goes to the model as the picture when the model accepts images. It reads what the shell saved in its scratch space too, so the agent can download a paper or a figure and look at it.

<img src="docs/media/shell.png" width="470" alt="A bash step that asked the GitHub API for the latest Obsidian release with curl, picked fields with jq, and shows the command and its output">

### Your rules

Each tool can be **Always allow**, **Ask first** or **Blocked**, one at a time or a whole group at once. A blocked tool is taken out of the model's tool list and refused again if it is called anyway. An `AGENTS.md` at the vault root is part of the agent's instructions, and so is the `AGENTS.md` of any folder it works in.

<img src="docs/media/permissions.png" width="700" alt="The Tool permissions settings page with read-only tools allowed and write tools set to ask first">

### And more

- **Skills.** Each `.agents/skills/<name>/SKILL.md` ([Agent Skills](https://agentskills.io) format), at the vault root or in any folder, is a skill. The model finds one with `skill_search` when a task calls for it, or you run it with `/skill <name>`. Add, edit and delete skills on the **Skills** settings page, or ask the agent to write one; every change the agent makes to a skill asks you first.
- **MCP servers.** Add remote MCP servers and sign in with OAuth or an API key. Tools that only read run on their own; every other tool asks first, and results are marked untrusted. **View tools** on a server's row lists what it offers, each tool with what it does, also while the server is off or signed out.
- **WebDAV storage.** Connect a NAS or any WebDAV server. The agent lists, reads, writes, moves and deletes files there, and copies files between the storage and the vault byte for byte.
- **Sub-agents in the background.** The agent can hand a self-contained task to a sub-agent with a fresh context (`spawn_agent`), built in or defined by a Markdown file under `.agents/agents/`. Sub-agents work in the background: the agent goes on with other work or answers you meanwhile, and each sub-agent's answer reaches it as soon as that sub-agent finishes. A row on the timeline shows what each one is doing and opens its conversation, where **Stop this agent** ends that one alone. **Stop** ends them with the run. A sub-agent that runs into its turn limit, or gets the same result from the same call three times, stops and answers with what it has found so far. Under **Settings → Sub-agents** set the model, thinking level, temperature and turn limit of every agent, or of one agent over its file; each agent shows what it runs with.
- **Send while it works.** Messages you send during a run wait above the composer and go one at a time. **Send now** puts one in before the next tool call. While the agent only waits for its sub-agents, a message is answered at once.
- **Sessions.** Every conversation is an append-only JSONL file, so it syncs with the vault and survives sync conflicts as a separate copy. A new session is named after its first message by the session's own model, in a short request of its own; reopen, rename and delete them from the history.
- **Several sessions at once.** Start a new session or open another one while the agent works: the one at work keeps running. The head of the chat names the session it shows and counts the others that run or wait for you, a banner tells you when one of them asks for approval, and the history lists them on top with Stop. On desktop, open more chats as tabs; each keeps its session.
- **Context you can see.** The ring next to the send button shows how full the context window is, as the server reported it for the last response; hover or tap it for the numbers, the input and output tokens the session has used so far, the cache hit rate, and how fast the last response came: the time to its first token, the output tokens a second and the time to its end. Before the window fills, the conversation is compacted into a handoff summary that keeps your recent messages word for word, and the session file keeps the full record.
- **Images.** Paste a screenshot or attach a vault image when the model accepts images.
- **Set up once for every device.** A sync passphrase seals API keys, the WebDAV password and client secrets into the plugin's data file, so each device enters only the passphrase. Sign in to an MCP server on a computer, and your phone connects with that sign-in once the sync brings it, even where the server lets no phone sign in. **Export** and **Import** move all settings as one JSON file.
- **Scripts over tools.** For work that takes many calls, such as reading every note in a folder and counting what they say, the model writes a short JavaScript program (`codemode`) that calls its other tools and returns only the answer, so what it read along the way stays out of the context. Unless **Scripts** is **Blocked**, the system prompt gets a `<codemode>` section with the rule Pi gives for when to write one, after a Custom system prompt as well, and the tools and MCP servers scripts can call. The script runs in a QuickJS sandbox compiled to WebAssembly, on a Web Worker the plugin starts for it, so the app stays usable while it computes: it has no network, no files, no timers and no way to Obsidian, only the tools. Each call it makes is allowed, asked about or blocked by that tool's own rule, so a write from a script asks first as any write does, and a sub-agent's script reaches only that agent's tools. Its calls run one at a time. Scripts follow Pi's codemode: `bash`, `read` and MCP tools resolve to structured values (`bash` to its output and exit code, an MCP tool to its whole result), the others to their text; `api()` shows the tools' signatures, `image()` shows a picture, `store()` and `load()` keep values for the conversation's later scripts (a rewind takes back what the scripts after it stored), and a first line `// @options: {"max_output_tokens": 2000, "timeout_ms": 60000}` sets the output budget and a deadline. The result starts with `Script completed` or `Script failed` and the time it took; output past the budget, or past what one tool result may take (8000 characters by default), is cut to its start and end, and the whole of it is saved under the shell's `/tmp` for `read`, as pictures are. Two scripts run at a time, in all conversations together; a third waits up to a minute for one to end. A script's worker is ended when the script has computed for 10 seconds in all (the time it waits for its calls, an approval among them, is not counted) or when the worker has not started within 30 seconds, and a script that makes more than 1000 calls or whose values take more than 256 MB of the sandbox's memory (64 MB on a phone or tablet) fails. That limit is on what the script holds inside the sandbox, not on the worker around it. **Stop** ends the worker at once. Where the app cannot start a worker, the tool reports that and runs nothing. To turn scripts off, set **Scripts** to **Blocked** under **Settings → Tool permissions**.
- **A short tool list.** Each tool has an exposure, as in Pi. **Direct** tools are declared upfront: `ls`, `find`, `grep`, `read`, `write`, `edit`, `bash` and `codemode` by default. **Codemode** tools stay out of the model's list and are called from scripts; the `<codemode>` section names their MCP servers, and `api()` shows their tools. MCP tools are Codemode by default. **Deferred** tools, such as the active note and WebDAV tools, load through `tool_search` when a task needs them. Either way their schemas stay out of every request. Choose a server's exposure under **Tool exposure** in its editor, and a tool's own under **Settings → Tool permissions** with **Execution and exposure** on. **Codemode mode** set to **Only** takes the Direct tools out of the model's list too and declares them in the section instead, so the model works through scripts; **Codemode inline budget** lets the section declare the Codemode tools that are not an MCP server's, up to that many tokens. A server still connecting is listed as connecting, and a script's call of one of its tools waits up to a minute for it. With **Scripts** set to **Blocked**, Codemode tools load through `tool_search` instead, so none is out of reach.

The screens above come from a demo vault ([`docs/demo`](docs/demo)) with GPT-6 Luna; the phone is Obsidian's mobile layout.

## Get started

1. **Install.** In Obsidian, open **Settings → Community plugins → Browse**, search for **Vault Librarian**, then select **Install** and **Enable**.
2. **Add a provider.** Open **Settings → Vault Librarian → Providers** and select **Add provider**. Enter a name, the base URL of an OpenAI-compatible API (the part before `/chat/completions`) and your API key. For OpenAI's reasoning models, set **API** to **Responses**: they call tools while they reason only through `/responses`.

   <img src="docs/media/add-provider.png" width="560" alt="The Add provider dialog with a name, a base URL and an empty API key field">

3. **Add a model.** Under **Models**, **Add from server** lists the models the server offers and fills in tool calling, reasoning, image input, the context window, the output limit and the effort levels the model takes. They come from what the server reports, from Ollama for models it serves (also behind Open WebUI), and from Pi's model lists, which name open-weight models by their Hugging Face names for vLLM. **Add model** takes one by hand, and **Detect** in a model's editor fills the same details in again. The model needs tool calling. **Test** next to Connection checks the endpoint before you save.

   <img src="docs/media/add-from-server.png" width="560" alt="The model picker listing the models the server offers, filtered by name">

4. **Ask.** Open the chat from the ribbon icon or the **Open chat** command, and ask about your notes.

   <img src="docs/media/window.png" width="900" alt="Obsidian with a project note open and the chat in the right sidebar, showing an answer with citations">

API keys are stored with Obsidian's `SecretStorage`, which is per device. On a new device the chat shows a banner asking for the key, and nothing is sent until it is set. With a sync passphrase under **Device sync**, keys also enter `data.json`, but only sealed (PBKDF2-SHA256 with 600,000 iterations and AES-256-GCM, the same format Google Calendar Tasks Sync uses), so a device without the passphrase cannot read them. MCP sign-ins travel sealed the same way, each device writing its own file under `signins` in the plugin folder, and a device that has a working sign-in keeps its own. Keys never enter the session files.

### Streaming and CORS

`fetch` streaming needs the server to allow the origins Obsidian uses: `app://obsidian.md` on desktop, `capacitor://localhost` on iOS, `http://localhost` on Android. If it does not, keep the transport on **Auto**: the first failed request switches the provider to Obsidian's `requestUrl` for the rest of the session. Or set the transport to **Non-streaming (Obsidian)** for good.

### Compatibility settings

OpenAI-compatible servers differ in the details. The provider and model editors expose the same compatibility flags as Pi's `models.json` (`supportsReasoningEffort`, `maxTokensField`, `thinkingFormat` and so on), and a model can use another API than its provider. Model-level values override provider-level ones. The chat offers the effort levels a model's **Thinking level map** allows, and a level the model does not take moves to the nearest one it does, on the model button as in the request.

## Commands

| Command | What it does |
| --- | --- |
| Open chat | Opens the chat, in the right sidebar unless **Open chat in** says otherwise (full screen on phones) |
| Open chat in right sidebar | Opens the chat in the right sidebar |
| Open chat in main area | Opens the chat as a tab |
| Open chat in new tab | Opens one more chat as a tab, on a new session |
| New session | Starts a new conversation; one at work keeps running |
| Open session history | Lists conversations, the ones at work on top |
| Compact context | Compacts the current conversation into a summary now |
| Add active note to prompt | Attaches the note you are viewing to your next message |

In the composer, `/` lists the slash commands: `/new`, `/history`, `/compact`, `/note`, `/model`, `/thinking`, `/skill`, `/settings` and `/help`. `@` attaches a note or a folder.

## Privacy

The plugin talks to the endpoints you configure: the model provider, and any MCP server or WebDAV storage you add. When **Add from server** or **Detect** meets a model that Open WebUI takes from Ollama's cloud, it asks `ollama.com/api/show` about that model by name, without your key. Note contents reach the model provider when the agent reads them, a picture or a PDF it opens with `read` included, or when you attach a note or an image yourself. On a new install the tools that only read run without asking, so the agent can read notes it finds on its own, list and read the WebDAV storage, and call an MCP server's read tools with arguments it chose, such as a search query taken from your notes. Set the **Read-only tools** group, the **WebDAV storage** group or a server's group to **Ask first** to approve each call. Files reach the WebDAV storage only through the storage tools that change it, which ask first by default. The shell's `curl` is the exception: it sends a request to whatever URL the agent chooses, including URLs it found in notes or web pages, and a request can carry note contents. By default every `bash` call asks first, and its card shows the whole command, URL included. Set `bash` to **Always allow** only if you are comfortable with the agent browsing on its own: it then reaches any URL and runs any Obsidian command without asking. Header values such as `Authorization` are masked on screen but are sent as written and stay in the session file. There is no telemetry.

The `find` and `grep` tools enumerate Markdown notes to search the vault; a folder restriction narrows the search results. They run only after the tool's permission check (Always allow by default on a new install). Opening the image picker enumerates vault file paths locally so you can choose an image. It sends only the image you attach, not the complete file list. Vault enumeration is necessary for these features and may be reported on the community scorecard.

When enabled, the vault-root `AGENTS.md` is included in the system prompt sent to your configured endpoint. Search results can include note paths and excerpts. Signing in to an MCP server on desktop opens a listener on `127.0.0.1` for the few minutes the browser takes to come back, then closes it; on a phone the sign-in returns through an `obsidian://` link. No files outside the vault are read, except on the WebDAV storage you connect, and the temporary PNG that `obsidian dev:screenshot` has Obsidian write and the plugin then moves into the shell and deletes. A screenshot, like `dev:dom`, holds whatever the window shows. The shell sees the vault and its own scratch space, never the rest of your disk, and has no way to reach the network except through `curl`.

## Development

```bash
npm install
npm run dev      # watch build
npm run build    # type check and production bundle
npm run lint     # Biome and ESLint (eslint-plugin-obsidianmd)
npm test         # vitest
```

The agent loop is `@earendil-works/pi-agent-core`; the OpenAI-compatible adapter is `@earendil-works/pi-ai`. Both are pinned. Scripts run in `@earendil-works/pi-codemode`, pinned to the same version, on [quickjs-wasi](https://github.com/vercel-labs/quickjs-wasi), whose WebAssembly file is built into `main.js` inside the worker's script (about 0.9 MB of it, read when the first script runs). The shell is [just-bash](https://github.com/vercel-labs/just-bash), and the thought orb is drawn from the frames of [thinking-orbs](https://github.com/Jakubantalik/thinking-orbs) by Jakub Antalik (MIT), through its engine entry, which has no React in it. Commits follow Conventional Commits (enforced by commitlint through prek) and releases are cut by release-please.

The media in this README are recorded from the demo vault in [`docs/demo`](docs/demo). After a UI change, `npm run build && node docs/demo/record.mjs` records them again; the script's header lists what it needs. The tour video at the top is `docs/media/tour.mp4` uploaded to GitHub by dropping it into an issue comment box, since a README plays only videos uploaded that way: upload the new file the same way and replace the address.

Found a bug or want something? [Open an issue](https://github.com/PubCyBerry/obsidian-vault-librarian/issues/new/choose).

## License

MIT

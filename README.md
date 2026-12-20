# Vivarium

A Windows desktop session manager for **Claude Code** chats, agents and terminals.
Run projects on the host or in Docker containers with **selective folder mounts**.

https://github.com/user-attachments/assets/b0abc062-ed70-4acb-abe5-5489cfbde783

<sub><strong>One lead. Three projects.</strong> Follow a sample fix through a Windows build, integration tests and diff review. (34 seconds, sound optional)</sub>

Built to replace juggling Windows Terminal tabs when working on monorepos where the AI agent
should only see *some* folders (e.g. `frontend` + `frontend-dep`, never `backend`/`.git`).
Isolation is physical: only the folders you select are bind-mounted into the container.

## What it does

- **One container per project**, created lazily on first session start (`vivarium-<project>`).
- Four session types share the main workspace.
  - **Chat** — a conversation view with Markdown, tool calls, questions and an outline.
  - **Agent** — the interactive Claude Code terminal in a container or on the Windows host.
  - **Terminal · container** — `bash` inside the container (`/workspace`).
  - **Terminal · host** — PowerShell (`pwsh`, falling back to `powershell`) in the project folder.
- Selected folders mount at `/workspace/<leaf>`; `node_modules` / `.angular` / `target` are
  shadowed by container-local volumes so installs never touch the Windows checkout.
- Backend ports (`9980`, `8080`) on the Windows host are reachable at `localhost:<port>` inside
  the container (socat relay + WSL2 gateway detection).
- **Published dev-server port** is forwarded **only for `full`-image projects**.
- Paste an image from the Windows clipboard into an agent with **Ctrl+V** — it is written into a
  container-mounted temp dir and its path typed into the prompt.

### Getting around

Choose **New workflow**, select the project where the lead should work and click
**Create lead chat**. The name is optional. Give the lead your task and tell it
where to build or test. The lead can create worker chats through Vivarium MCP.
New workers and their children join the workflow across projects. Click the
workflow header to return to the lead, even when its workers are folded.
Creating a workflow sends no prompt. Start stopped containers explicitly.

**Use existing sessions** lets you group individual sessions, folders or entire
projects. A folder or project includes future sessions too. A shared worker can
appear in several workflows. Each project keeps its own mounts, permissions and
execution environment. **Projects** still has the full project tree.

The Vivarium MCP tool `list_workflows` reports the calling chat’s workflows, its
role, the lead and member chats with their project IDs and status. Pass
`{"all":true}` for other workflows. `list_chats` also returns workflow IDs.

**Shift+click** a worker in Workflows to put the lead on the left and the worker
on the right. Click another worker to follow its workflow, or click a recent
handoff on Overview to compare the sender and recipient. Handoffs come from
received messages in loaded chats. Closing a pane keeps its session running.
**Ctrl+Shift+J** jumps to a waiting question first, then a completion.
**Ctrl+Shift+E** toggles the sidebar.

Open **Overview** with **Ctrl+Shift+H**. Filter by project or status, or use
**Ctrl+F** to match words in session names, branches, folders and questions.
Press Enter to open the first result. Filters stay in place when you return.
Star a session here or from its sidebar menu. **Ctrl+Tab** switches back to
your previous session, including from Overview.

Use the keyboard icon beside **Appearance** for shortcuts. Appearance includes
Grove, Midnight, Graphite and Paper. Choose **Comfortable** for larger chat text
or **Compact** for tighter rows and monospace text. Stars, theme, density and
sidebar width are saved locally. Double-click the sidebar divider to reset it.

Click the usage rings for quota details and reset times. Choose a model and
reasoning effort directly in the chat composer alongside attachments, project
files (`@`) and commands (`/`). Starter suggestions fill the draft for editing. Hover a message or
tab to its copy button to copy its Markdown.

Press **Ctrl+Shift+P** from a chat or terminal to open **Quick open**. Type words in
any order, such as a project and part of a branch name. Use Tab or Shift+Tab to
cycle through All, Attention, Output and Actions. Use ↑ and ↓ to choose, Enter to
open, and Esc to dismiss. Attention includes unanswered questions and unseen
completions. Recent sessions are remembered in this window until it closes.

Choose **Search conversations** for a case-sensitive text search inside transcripts.
**Host only** skips Docker and searches conversations owned by Vivarium host projects.
**Current only** hides retired and outside results without another disk scan.
The count is matching lines, including subagents. Opening a current hit searches
loaded chat history or terminal scrollback, which may contain less than the archive.

### Reviewing Output

- Preview a patch, diff or `changes.txt` to filter by path or code. Fold and expand
  operate on the filtered files. Check off reviewed files and use **Hide reviewed**
  to work through the remainder. Marks reset on content changes or closing the preview.
- **View source** switches Markdown to plain text. **Wrap lines** keeps wide text in view.
- **Follow end** shows up to the last 128 KiB of a plain text file and scrolls to the
  newest lines on folder changes. Return to the start to read the first 2 MiB.

### Session persistence

Sessions have **no multiplexer** (no tmux): an agent runs as a plain `docker exec`. It survives
switching between sessions (its pty is kept alive in the background) but **stops when you quit
the app** and cannot be reattached across app restarts. Quitting the app never stops the
container — only the project's explicit stop control does.

## Prerequisites

- **Docker Desktop** or **Rancher Desktop** with `docker` on your `PATH` for container projects.
- **Claude Code** installed on Windows for host chats and agents.
- **Node 20+** (for development / building the app).
- Windows 10/11.

## Development

```powershell
npm install        # no compiler needed: node-pty ships an N-API prebuild
npm run dev        # electron-vite dev server + Electron
npm run typecheck  # main, preload and renderer
npm run lint       # ESLint and React Hooks checks
npm run compile    # build the app without packaging an installer
npm run bench:search  # local synthetic host transcript benchmark
```

The benchmark runs the host reader in five fresh Node processes against a temporary
64 MiB archive. Compare elapsed time, peak resident memory and the longest gap
between 5 ms timer ticks on the same machine. Each run should find 64 matching lines.
It needs neither Claude credentials nor Docker and removes its fixture on exit.

The first time you start a project's container the image is built (~1–2 min for slim, ~5–10 min
for full); build output streams into that session's terminal.

## Build a Windows installer

```powershell
npm run build:win  # electron-vite build + electron-builder (NSIS installer in dist/)
```

## Configuration

App state lives in a single file: `%APPDATA%/vivarium/config.json`
(projects, mounts, image variant, published port, sessions). Runtime state (whether a container
is running) is queried live from Docker and not stored.

## Notes

- Editing a project's mounts is blocked while its container is running — stop it first.
- Saving settings on a running container recreates it so new mounts/image/port take effect.
- The container logic was ported from a `claude-box.ps1` reference script, now kept only in git
  history — the `(ref …)` comments in `src/main/docker.ts` cite its line numbers.

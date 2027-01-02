<p align="center">
  <img src="./images/logo.png" alt="Knowns" width="120">
</p>

<h1 align="center">Knowns</h1>

<p align="center">
  <a href="https://bun.sh/"><img src="https://img.shields.io/badge/bun-%3E%3D1.3.12-000000?style=flat-square&logo=bun" alt="Bun"></a>
  <a href="https://github.com/knowns-dev/knowns/releases"><img src="https://img.shields.io/github/v/release/knowns-dev/knowns?style=flat-square" alt="Release"></a>
  <a href="https://github.com/knowns-dev/knowns/stargazers"><img src="https://img.shields.io/github/stars/knowns-dev/knowns?style=flat-square" alt="GitHub stars"></a>
  <a href="https://github.com/knowns-dev/knowns/actions/workflows/ci.yml"><img src="https://github.com/knowns-dev/knowns/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="#installation"><img src="https://img.shields.io/badge/platform-win%20%7C%20mac%20%7C%20linux-lightgrey?style=flat-square" alt="Platform"></a>
  <a href="https://craftship.dev/discord"><img src="https://img.shields.io/badge/Discord-Join-5865F2?style=flat-square&logo=discord&logoColor=white" alt="Join Discord"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/knowns-dev/knowns?style=flat-square" alt="License"></a>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Working%20on-Antigravity-4285F4?style=flat-square&logo=googlegemini&logoColor=white" alt="Working on Antigravity">
  <img src="https://img.shields.io/badge/Working%20on-Claude-D97757?style=flat-square&logo=claude&logoColor=fff" alt="Working on Claude">
  <img src="https://custom-icon-badges.demolab.com/badge/Working%20on-Codex-111111?style=flat-square&logo=openai&logoColor=white" alt="Working on Codex">
</p>

<p align="center">
  <a href="https://knowns.sh">Homepage</a> |
  <a href="https://github.com/knowns-dev/knowns/releases/latest">Desktop App</a> |
  <a href="./README.vi.md">Tiếng Việt</a> |
  <a href="./docs/README.md">Documentation</a>
</p>

<p align="center">
  <strong>Give your AI coding assistants structured access to tasks, docs, specs, and memory — and supervise local AI workers from a native desktop app or CLI.</strong>
</p>

---

Every time you start a new AI coding session, you re-explain your architecture, paste docs, repeat conventions, and re-describe what "done" looks like. Your AI assistant is powerful — but it forgets everything between sessions.

**Knowns fixes that.** It gives AI assistants like **Antigravity**, **Claude Code**, **Codex**, **OpenCode**, **Pi**, **Kiro**, **Grok Bot**, **Devin**, Cursor, Windsurf, Copilot, and others structured, persistent access to your project's tasks, documentation, specs, acceptance criteria, and memory — plus a native **Desktop App**, **Multi-Repo Dashboard**, and **Local AI Workers** to run and supervise CLI agents directly on your tasks in isolated git worktrees.

If you believe AI should truly understand software projects, consider giving **Knowns** a star.

<p align="center">
  <a href="https://player.cloudinary.com/embed/?cloud_name=dkxhoyenc&public_id=knowns-full-pipeline_uwhyk1">
    <img src="./images/knowns-full-pipeline-20s.gif" alt="Knowns full pipeline demo preview" width="100%">
  </a>
</p>
<p align="center">
  <em>Click the preview to watch the full pipeline demo video.</em>
</p>

## Table of Contents

- [Why Knowns?](#why-knowns)
- [Before & After](#before--after)
- [What is Knowns?](#what-is-knowns)
- [Who It's For](#who-its-for)
- [How It Works](#how-it-works)
- [Quick Start](#quick-start)
- [Core Capabilities](#core-capabilities)
- [What You Can Build](#what-you-can-build-with-knowns)
- [AI Integrations](#ai-integrations)
- [Agent Skills Workflow](#agent-skills-workflow)
- [Installation](#installation)
- [Quick Reference](#quick-reference)
- [Documentation](#documentation)
- [Roadmap](#roadmap)
- [Development](#development)
- [Links](#links)

---

## Why Knowns?

AI coding assistants are stateless. Every session starts from zero.

That means you end up doing the same work over and over:

- **Re-explaining** your architecture and design patterns
- **Pasting** documentation into chat windows
- **Repeating** coding conventions and project rules
- **Babysitting** terminal sessions across separate git branches and agents
- **Rebuilding** context that took 20 minutes to set up

The AI doesn't lack intelligence. **It lacks access to what your project already knows.**

Knowns gives it that access — and gives you one place to steer local AI workers as they execute.

---

## Before & After

| Without Knowns                                                           | With Knowns                                                                 |
| ------------------------------------------------------------------------ | --------------------------------------------------------------------------- |
| "We use the repository pattern with..." _(paste 50 lines)_               | AI reads `@doc/patterns/repository` automatically                           |
| "Here's the task, the acceptance criteria are..." _(re-type everything)_ | AI reads the task, its ACs, linked specs, and related docs                  |
| "Remember our team's convention for..." _(repeat every session)_         | Conventions persist in project, session, and global memory                  |
| "The auth flow works like this..." _(explain for the 4th time)_          | AI follows `@doc/architecture/auth` and builds on it                        |
| Juggling 3 terminals, manual worktrees, and missed approval prompts      | Assign `@claude-code` / `@codex` / `@antigravity`, drag to **In Progress**, steer live |
| Session starts cold — 10 min of context-setting                          | Session starts warm — AI already knows the project                          |

---

## What is Knowns?

Knowns is a **local-first project context layer and local AI worker workspace** for AI-native development.

It stores your project knowledge in structured, AI-readable files — exposed to AI assistants through CLI and [MCP (Model Context Protocol)](https://modelcontextprotocol.io/), and managed through the **Knowns Desktop App** (macOS & Windows) or local Web UI.

<p align="center">
  <img src="./images/how-knowns-works.png" alt="How Knowns Works" width="100%">
</p>

Concretely, Knowns gives you:

- **Knowns Desktop App** — native macOS & Windows app with menu bar / system tray worker status, quick project switcher, in-app self-updater, and bundled CLI sync
- **Dashboard & Multi-Repo Hub** — available in both Simple Mode and Pro Mode with a Project / All Projects switcher, live KPI tiles, **Task flow** trend chart, **Project health** goal rings, **Active AI workers** fleet, unified **Inbox**, cross-project **ShareBar**, and **Analytics** activity heatmap
- **Local AI Workers (`Agents' work`)** — launch and supervise **Antigravity**, **Claude Code**, **Codex**, **OpenCode**, **Pi**, **Kiro**, **Grok Bot**, **Devin**, or custom CLI agents in isolated git worktrees with a live terminal and one-click steering
- **Tasks & Kanban Board** — locked workflow statuses, acceptance criteria, implementation plans, live worker badges, quick status advance, and unified filtering across Board, List, and Grouped views
- **Documentation & Specs** — nested markdown folders with `@task-KN-4F7Q2M` and `@doc/patterns/auth` cross-references, interactive AC checklists with live spec coverage, and inline `Run Spec` worker execution
- **Memory** — explicit project, session, and global knowledge that AI recalls via CLI or MCP
- **Fast Offline Search & Opt-In RAG** — zero-dependency BM25 + knowledge graph search by default, plus optional OpenAI-compatible API embeddings stored locally in SQLite
- **Code Intelligence & Templates** — LSP-based symbols, definitions, references, safe edits, and Handlebars scaffolding

Everything lives in a `.knowns/` directory in your repo. Plain files. Committable to Git. No cloud required.

---

## Who It's For

- **Solo developers** who pair with AI daily and want it to remember project context across sessions
- **Teams** building with AI assistants and tired of everyone re-explaining the same architecture
- **Power users** running Antigravity, Claude Code, Codex, OpenCode, Pi, Kiro, Grok Bot, or Devin in parallel across tasks and git worktrees
- **Open-source maintainers** who want contributors (human or AI) to onboard faster

---

## How It Works

Knowns sits alongside your existing tools. Your stack stays the same.

<p align="center">
  <img src="./images/architecture.png" alt="Knowns Architecture" width="100%">
</p>

1. **You structure your project knowledge** — tasks, docs, specs, and memory — using the Knowns Desktop App, Web UI, or CLI
2. **AI reads it** — through MCP integration or CLI commands, your AI assistant accesses exactly the context it needs
3. **Local workers execute** — assign a task to `@antigravity`, `@claude-code`, `@codex`, `@opencode`, `@pi`, `@kiro`, `@grok`, or `@devin` to run in an isolated git worktree, watch live output, and steer whenever needed
4. **Knowledge accumulates** — patterns, docs, specs, and conventions persist across sessions instead of disappearing

Your specs → understood. Your tasks → connected. Your docs → usable. Your workers → supervised.

---

## Quick Start

### Option 1: Knowns Desktop App (macOS & Windows)

Download the latest installer from **[GitHub Releases](https://github.com/knowns-dev/knowns/releases/latest)**:

- **macOS Apple Silicon** (`.dmg`) · **macOS Intel** (`.dmg`)
- **Windows x64** (`.exe` NSIS installer recommended for personal use; `.msi` for enterprise/IT)

The Desktop App automatically bundles and syncs the `knowns` CLI (with anti-downgrade protection if you already installed a newer CLI via Homebrew or npm) and walks you through a guided 7-step Onboarding wizard.

### Option 2: CLI Quick Start

```bash
# Install the CLI
brew install knowns-dev/tap/knowns
# or: npm install -g knowns
# or: curl -fsSL https://knowns.sh/script/install | sh
# or on Windows PowerShell:
# irm https://knowns.sh/script/install.ps1 | iex

# Verify the install
knowns --version

# Initialize in your project
cd your-project
knowns init
# Creates .knowns/ plus lightweight agent shims such as CLAUDE.md/AGENTS.md

# Before starting work, especially after cloning a repository
# that already contains .knowns/
knowns doctor

# Create your first task
knowns task create "Add user authentication" \
  -d "JWT-based auth with login and register endpoints" \
  --ac "User can register with email/password" \
  --ac "User can login and receive JWT token" \
  --ac "Protected routes reject unauthenticated requests"

# Add project documentation
knowns doc create "Auth Architecture" \
  -f "architecture" \
  -d "Authentication design and patterns"

# Connect to your AI assistant globally via MCP
knowns setup antigravity --global   # or: claude, codex, cursor, opencode

# Open the Web UI (or use Knowns Desktop App)
knowns browser --open
```

Now when your AI reads the project — or runs as a local worker on a task — it sees structured tasks with acceptance criteria, linked documentation, and clear definitions of done instead of guessing.

---

## Core Capabilities

### Knowns Desktop App (macOS & Windows)

A native desktop shell (Tauri + local CLI sidecar) built for everyday project management and local agent supervision:

- **Menu bar / System Tray** — see live worker status at a glance and switch projects quickly
- **In-App Self-Updater** — check, download, and apply updates with SHA-256 verification
- **Desktop Settings** — Open at Login, Close to Tray, Restart MCP, and Open Logs
- **Guided 7-Step Onboarding** — initialize a project, detect local CLI agents, and connect MCP in minutes
- **Bundled CLI Sync** — keeps the local `knowns` CLI ready for MCP and terminal use, with anti-downgrade protection so it never overwrites a newer Homebrew/npm install

### Dashboard & Multi-Repo Hub

Track a single repository or switch to **All projects** from the top bar — available out of the box in both **Simple Mode** and **Pro Mode**:

<p align="center">
  <img src="./images/dashboard-overview.png" alt="Knowns Project Dashboard" width="100%">
</p>
<p align="center">
  <img src="./images/dashboard-hub.png" alt="Knowns Multi-Repo Hub Dashboard" width="100%">
</p>

- **Project Overview** — clickable KPI strip (`In progress`, `Waiting for review`, `Blocked`, `Done this week` with sparkline), `Continue working` with criteria progress bars, smooth `Task flow` area trend (`7d / 30d / 90d`), interactive `Project health` goal rings, `Active AI workers` fleet, and unified `Inbox` with one-click resolve & undo
- **Multi-Repo Hub (`All projects`)** — cross-project `Tasks by project` share breakdown, clickable `Registered projects` switcher, workspace-wide worker fleet, and `Workspace health` overview
- **Analytics** — `Activity rhythm` weekday × hour heatmap, lead-time distribution, aging backlog, workload by assignee, and spec coverage metrics

### Local AI Workers (`Agents' work`)

Launch and supervise local CLI agents (**Antigravity**, **Claude Code**, **Codex**, **OpenCode**, **Pi**, **Kiro**, **Grok Bot**, **Devin**, or any custom CLI) directly on Knowns tasks inside isolated **git worktrees** (or direct mode):

- **Live PTY terminal** — full-color terminal live output, read-only by default, with one-click in-place **Steering** whenever you want to reply or take over
- **Worker Profiles & Lifecycle Automation** — assign `@antigravity`, `@claude-code`, `@codex`, `@opencode`, `@pi`, `@kiro`, `@grok`, or `@devin` and drag a task to **In Progress** to auto-start a worker; move a task to **Done** to auto-stop it cleanly; automatic workspace-trust handling; proactive notifications & Inbox cards when a worker needs approval or waits for a reply
- **Shared across Desktop, CLI, and MCP** — any AI harness can launch and control the exact same local workers via the MCP `worker` tool (`start`, `list`, `read`, `send`, `keys`, `interrupt`, `stop`, `remove`) or `knowns worker` CLI, with real-time board & badge sync in Knowns Desktop and Web UI

```bash
knowns worker start --task <id> --agent claude --mode worktree
knowns worker list
knowns worker read <worker-id>
knowns worker send <worker-id> "Run the unit tests and summarize results"
knowns worker stop <worker-id>
```

### Kanban Board & Task Views

Manage work with clean locked workflow statuses (`To Do`, `In Progress`, `In Review`, `Done`, `Blocked`) with column show/hide, roomier Linear-style task cards with live worker badges, and a unified **FilterChips** toolbar across **Board**, **List**, and **Grouped** views.

Every task carries acceptance criteria, implementation plans, linked specs/docs, and time tracking — so AI can follow the plan, check off ACs, and verify completion.

```bash
knowns task create "Title" --ac "Criterion 1" --ac "Criterion 2"
knowns task edit <id> -s in-progress -a @claude-code
knowns task edit <id> --check-ac 1
```

### Structured Documentation & Specs

Organize project knowledge in nested markdown folders. Cross-reference with `@doc/path` and `@task-id`. AI follows these references to load exactly the context it needs. In the Desktop & Web UI, inspect linked tasks in the **Spec context** sidebar, toggle acceptance criteria with live spec coverage rollups, and launch a live worker directly from any spec.

```bash
knowns doc create "API Design" -f "architecture"
knowns doc "architecture/api-design" --smart --plain
```

### Project Memory

Explicit three-layer memory — **project**, **session**, and **global** — managed cleanly via `knowns memory` and the MCP `memory` tool so AI recalls patterns, conventions, and preferences without you repeating them.

```bash
knowns memory create "We use repository pattern for data access" --category pattern
knowns memory list --plain
```

### Search & Opt-In Semantic RAG

- **Default (Zero Setup, Offline)**: fast, zero-dependency **BM25 lexical search + knowledge graph** works immediately offline with no background models or external databases required.
- **Opt-In Semantic RAG**: plug in any OpenAI-compatible embedding endpoint (`provider: "api"`) with vectors stored locally in SQLite — configured in Settings or `.knowns/config.json`.

```bash
knowns search "how does authentication work" --plain
```

> **Upgrading from an older Knowns version?** Run `knowns clean` to preview (or `knowns clean --all --apply` to remove) legacy Qdrant, Ollama, local model caches, and stale queue files left behind by pre-v0.37 releases. Active tasks, docs, and memories are never touched.

### MCP Integration

Full [Model Context Protocol](https://modelcontextprotocol.io/) server. **Antigravity**, **Claude Code**, **Codex**, **OpenCode**, **Pi**, **Kiro**, **Grok Bot**, **Devin**, Cursor, Windsurf, and other MCP-compatible assistants get native access to tasks, docs, memory, search, validation, code intelligence, and local workers (`worker`) — no copy-pasting required. Connect directly in one click from **AI Connect** in the Desktop & Web UI or via `knowns setup`.

### Code Intelligence

LSP-based code intelligence for supported languages. List symbols, jump to definitions, find references, inspect diagnostics, and make safe symbol-aware edits through MCP.

```bash
knowns lsp list
knowns lsp install <language>
```

### Project Diagnostics

Run `knowns doctor` before starting work, especially after cloning a repository that already contains `.knowns/`. It performs offline, read-only checks for project setup, search configuration, local runtimes, language servers, and AI integration artifacts — reporting actionable remediation without changing files automatically.

```bash
knowns doctor
knowns doctor --scope search,lsp
knowns doctor --verbose
knowns doctor --json --strict
```

### Templates & Code Generation

Handlebars-based templates for scaffolding. Define patterns once, generate consistently.

```bash
knowns template list
knowns template run <name> --var name=UserService
```

### Web UI

Embedded in the CLI and hosted inside the Desktop App: Multi-Repo Dashboard & Analytics, Kanban board, List and Grouped task views, live worker terminals, Inbox notifications, 3-column Specs & Docs browser with live spec coverage, interactive Knowledge Graph (1-hop hover highlight, legend filters, floating node inspector), and Mermaid diagrams.

```bash
knowns browser --open
```

---

## What You Can Build With Knowns

| Capability               | What It Does                                                                              |
| ------------------------ | ----------------------------------------------------------------------------------------- |
| **Desktop App**          | Native macOS & Windows app with tray worker status, quick switcher, and SHA-256 updater   |
| **Dashboard & Hub**      | Project & Multi-Repo Hub overview, Task flow trends, GoalRings, AgentInbox, and Heatmaps  |
| **Local AI Workers**     | Supervise Antigravity, Claude Code, Codex, OpenCode, Pi, Kiro, Grok Bot, Devin, or custom CLIs in worktrees |
| **Task Management**      | Locked workflow board, Linear-style cards, live worker badges, FilterChips, time tracking |
| **Documentation**        | Nested markdown folders with `@doc/` & `@task-` cross-references and Mermaid diagrams     |
| **Fast Search & RAG**    | Offline BM25 + knowledge graph default; opt-in OpenAI-compatible API embeddings in SQLite |
| **Memory System**        | Explicit project / session / global memory via `knowns memory` and MCP `memory`           |
| **Validation**           | Detect broken references and incomplete tasks with `knowns validate`                      |
| **Template System**      | Code generation with Handlebars (`.hbs`) templates                                        |
| **Import System**        | Import docs and templates from git, npm, or local sources                                 |
| **MCP Server**           | Native AI assistant integration covering tasks, docs, memory, search, code, and workers   |
| **Code Intelligence**    | LSP-based symbols, definitions, references, diagnostics, and safe edits                   |
| **Web UI**               | Board, List, Grouped views, worker terminals, doc browser, and knowledge graph            |

---

## AI Integrations

Knowns does not replace your AI assistant. It gives the assistants you already use one shared project context layer — tasks, docs, specs, memory, search, validation, code intelligence, and local workers through MCP and synced skills.

For normal personal setup, use `knowns setup <target> --global`. Use project-level setup only when you intentionally want config files committed or scoped to one repository.

| Assistant                | Setup / AI Connect                              | What it gets                                     |
| ------------------------ | ----------------------------------------------- | ------------------------------------------------ |
| Antigravity              | `knowns setup antigravity --global` / AI Connect | MCP, `kn-*` skills, Antigravity rules, local worker |
| Claude Code              | `knowns setup claude --global` / AI Connect     | MCP, `/kn-*` skills, global instructions, local worker |
| Codex                    | `knowns setup codex --global` / AI Connect      | MCP, `$kn-*` skills, local worker                |
| OpenCode                 | `knowns setup opencode --global` / AI Connect   | MCP (`opencode.json`), `.agents/skills`, local worker |
| Pi                       | AI Connect (`~/.pi/agent/mcp.json`)             | MCP, local worker                                |
| Kiro                     | `knowns setup kiro --global` / AI Connect       | MCP, skills, steering instructions, local worker |
| Grok Bot                 | AI Connect (`~/.grok/mcp.json`)                 | MCP, local worker                                |
| Devin                    | AI Connect (`~/.devin/mcp.json`)                | MCP, local worker                                |
| Cursor                   | `knowns setup cursor --global` / AI Connect     | MCP, skills                                      |
| Windsurf                 | AI Connect                                      | MCP                                              |
| Gemini                   | `knowns setup gemini --global`                  | Global MCP config, skills                        |
| Copilot / generic agents | `knowns setup copilot` / `knowns setup agents`  | Instruction shims and agent-readable guidance    |

See [Platforms](./docs/en/integrations/platforms.md) for the full mapping.

---

## Agent Skills Workflow

When using Knowns with an agent runtime such as Antigravity, Claude Code, or Codex, skills provide a guided workflow:

<p align="center">
  <img src="./images/workflow.png" alt="Knowns AI Workflow" width="100%">
</p>

```
Tiny change:
/kn-init -> /kn-research -> /kn-plan -> /kn-implement -> /kn-review -> /kn-commit

Feature / approved spec:
/kn-init -> /kn-research -> /kn-spec -> /kn-flow -> /kn-commit
```

### Example Session

Claude Code example:

```
You: /kn-init
Claude: [Reads README, ARCHITECTURE, checks task backlog]
        "Project uses NestJS with CQRS pattern. 3 tasks in-progress..."

You: /kn-plan 42
Claude: [Takes task, reads refs, searches docs]
        "Task #42: Add user authentication

         ## Implementation Plan
         1. Review @doc/patterns/auth
         2. Create AuthModule with JWT strategy
         3. Add login/register endpoints
         4. Write unit tests

         Approve this plan?"

You: Yes

You: /kn-implement 42
Claude: [Follows plan, generates code, checks ACs]
        "✓ AC1: User can login - DONE
         ✓ AC2: JWT token returned - DONE
         ✓ AC3: Tests pass - DONE

         All acceptance criteria complete. Ready to commit?"

You: /kn-commit
Claude: [Creates conventional commit]
        "feat(auth): add JWT authentication

         - Add AuthModule with passport JWT strategy
         - Add login/register endpoints
         - Add unit tests (94% coverage)"
```

### All Skills

Skills are agent workflow commands, not MCP tools. MCP tools show up as domain tools such as `tasks`, `docs`, `memory`, `search`, `code`, and `worker`; skills are synced separately to each agent's skills directory.

| Platform    | Invocation                           |
| ----------- | ------------------------------------ |
| Antigravity | `/kn-spec`, `/kn-flow`, `/kn-review` |
| Claude Code | `/kn-spec`, `/kn-flow`, `/kn-review` |
| Codex       | `$kn-spec`, `$kn-flow`, `$kn-review` |

The table below uses `/kn-*` syntax. In Codex, use the same skill name with `$` instead of `/`.

| Skill                       | Description                                                           |
| --------------------------- | --------------------------------------------------------------------- |
| `/kn-init`                  | Initialize session — read docs, load memory, understand project       |
| `/kn-plan <id>`             | Take task, gather context, create implementation plan                 |
| `/kn-implement <id>`        | Execute plan, track progress, check acceptance criteria               |
| `/kn-research`              | Research project context, code, and relevant external MCP/web sources |
| `/kn-handoff`               | Write a cross-repo brief or API contract handoff document             |
| `/kn-commit`                | Create conventional commit with verification                          |
| `/kn-spec`                  | Create specification document for features (SDD)                      |
| `/kn-flow @doc/<spec-path>` | Recommended full approved-spec flow: plan, implement, review, verify  |
| `/kn-go <spec>`             | Legacy full pipeline from approved spec without review gates          |
| `/kn-verify`                | Run SDD verification and coverage report                              |
| `/kn-review`                | Multi-perspective code review (P1/P2/P3 severity)                     |
| `/kn-doc`                   | Create or update documentation                                        |
| `/kn-extract`               | Extract reusable patterns into docs, templates, and memory            |
| `/kn-template`              | List, run, or create code templates                                   |
| `/kn-debug`                 | Debug errors and failures with memory-backed triage                   |

---

## Installation

### Knowns Desktop App (macOS & Windows)

Download the native Desktop App (Tauri + bundled `knowns` CLI sidecar) from **[GitHub Releases](https://github.com/knowns-dev/knowns/releases/latest)**:

| Platform            | Installer                                                         |
| ------------------- | ----------------------------------------------------------------- |
| macOS Apple Silicon | `.dmg` (`aarch64`)                                                |
| macOS Intel         | `.dmg` (`x86_64`)                                                 |
| Windows x64         | `.exe` (NSIS installer — recommended for personal use) or `.msi` (enterprise/IT) |

The Desktop App automatically syncs the `knowns` CLI for terminal and MCP usage (with anti-downgrade protection if you already have a newer CLI from Homebrew or npm), and includes a built-in SHA-256 verified self-updater.

> **macOS first launch (unsigned preview):** Until Apple Developer ID notarization is enabled, macOS may show *"Knowns is damaged and can't be opened"* after dragging `Knowns.app` into `/Applications`. Clear the browser quarantine flag once in Terminal:
> ```bash
> xattr -cr /Applications/Knowns.app
> ```
> *(Only needed once after downloading a `.dmg` via your browser — in-app self-updates do not require running this again.)*

### Homebrew (macOS/Linux)

```bash
brew install knowns-dev/tap/knowns
```

### Shell installer (macOS/Linux)

```bash
curl -fsSL https://knowns.sh/script/install | sh

# Or with wget
wget -qO- https://knowns.sh/script/install | sh

# Install a specific version
curl -fsSL https://knowns.sh/script/install | KNOWNS_VERSION=0.37.5 sh

# Link into a PATH directory other than ~/.local/bin
curl -fsSL https://knowns.sh/script/install | KNOWNS_LINK_DIR=/opt/homebrew/bin sh
```

### PowerShell installer (Windows)

```powershell
irm https://knowns.sh/script/install.ps1 | iex

# Install a specific version
$env:KNOWNS_VERSION = "0.37.5"; irm https://knowns.sh/script/install.ps1 | iex
```

### npm

```bash
# Global install - auto-downloads platform-specific binary
npm install -g knowns

# Or run without installing
npx knowns
```

### From source (Bun 1.3.12+)

Knowns is built with [Bun](https://bun.sh) as a single self-contained binary. Bun is only needed to build it.

```bash
git clone https://github.com/knowns-dev/knowns.git
cd knowns
(cd ui && bun install && bun run build)   # the binary embeds the built Web UI
cd cli && bun install
bun run build bun-darwin-arm64            # Output: cli/dist/darwin-arm64/knowns
```

Pick your platform's target: `bun-darwin-arm64`, `bun-darwin-x64`, `bun-linux-x64`, `bun-linux-arm64`, `bun-windows-x64` or `bun-windows-arm64`. With no target, `bun run build` builds all six. Copy the binary to a directory on your `PATH`.

> Releases up to 0.34.1 were written in Go. The Go code was removed from the repository after 0.35.0, so there is nothing to build with Go any more; the history and the release tags keep it.

### Upgrading from Older Versions

If you are upgrading from a pre-v0.37 version, you can preview and clean up legacy Qdrant/Ollama caches and stale queue files:

```bash
knowns clean                 # Dry-run preview
knowns clean --all --apply   # Clean across all registered Knowns projects
```

### Uninstall

Use the method that matches how you installed Knowns:

```bash
# Homebrew
brew uninstall knowns

# npm
npm uninstall -g knowns

# Shell installer (macOS/Linux)
curl -fsSL https://knowns.sh/script/uninstall | sh

# Go install (0.34.1 and earlier)
rm -f "$(go env GOPATH)/bin/knowns"
```

```powershell
# PowerShell installer (Windows)
irm https://knowns.sh/script/uninstall.ps1 | iex
```

On macOS or Windows, remove the Knowns Desktop App like any standard application (Applications folder / Windows Installed Apps).

Uninstall removes CLI binaries and PATH entries added by the installer. It leaves project `.knowns/` folders, tasks, docs, memories, and AI integration files untouched. Delete `.knowns/` only if you intentionally want to discard project context.

---

## Quick Reference

```bash
# Tasks
knowns task create "Title" -d "Description" --ac "Criterion"
knowns task list --plain
knowns task <id> --plain
knowns task edit <id> -s in-progress -a @claude-code
knowns task edit <id> --check-ac 1

# Local AI Workers
knowns worker start --task <id> --agent claude --mode worktree
knowns worker list
knowns worker read <worker-id>
knowns worker send <worker-id> "Focus on edge cases"
knowns worker stop <worker-id>

# Documentation
knowns doc create "Title" -d "Description" -f "folder"
knowns doc "doc-name" --plain
knowns doc "doc-name" --smart --plain
knowns doc "doc-name" --section "2" --plain

# Memory
knowns memory create "Title" --category pattern
knowns memory list --plain

# Templates & Imports
knowns template list
knowns template run <name> --var name=X
knowns import add <name> <source>
knowns import sync

# Time, Search & Validate
knowns time start <id> && knowns time stop
knowns search "query" --plain
knowns validate

# Code intelligence
knowns lsp list
knowns lsp install <language>
# Use the MCP code tool for symbols, definitions, references, diagnostics, and edits

# Project diagnostics & cleanup
knowns doctor
knowns doctor --scope search,lsp
knowns doctor --json --strict
knowns clean                  # preview legacy cache/queue cleanup

# AI setup
knowns setup antigravity --global # user-level Antigravity MCP & skills
knowns setup claude --global      # user-level Claude Code MCP & skills
knowns setup codex --global       # user-level Codex MCP & skills
knowns setup --global             # interactive user-level AI integration setup
knowns setup agents               # lightweight repo-local agent shims only
knowns sync
```

---

## Documentation

| Guide                                                        | Description                                                  |
| ------------------------------------------------------------ | ------------------------------------------------------------ |
| [Installation](./docs/en/getting-started/installation.md)    | Install, verify, run without a global install, and uninstall |
| [User Guide](./docs/en/guides/user-guide.md)                 | Getting started and daily usage                              |
| [Command Reference](./docs/en/reference/commands.md)         | Core CLI commands with examples                              |
| [Workflow Guide](./docs/en/guides/workflow.md)               | Recommended human + AI workflow                              |
| [MCP Integration](./docs/en/guides/mcp-integration.md)       | MCP setup and supported platforms                            |
| [Reference System](./docs/en/reference/reference-system.md)  | How `@doc/` and `@task-` linking works                       |
| [Semantic Search](./docs/en/reference/semantic-search.md)    | Search architecture and opt-in API embeddings                |
| [Templates](./docs/en/integrations/templates.md)             | Code generation and template workflows                       |
| [Web UI](./docs/en/guides/web-ui.md)                         | Board, docs, graph, and config UI                            |
| [Configuration](./docs/en/reference/configuration.md)        | Project config and platform IDs                              |
| [Skills](./docs/en/integrations/skills.md)                   | Skill paths and regeneration                                 |
| [Developer Guide](./docs/en/contributing/developer-guide.md) | Notes for contributors                                       |
| [Platforms](./docs/en/integrations/platforms.md)             | Platform integration mapping                                 |

---

## Roadmap

### Knowns Desktop App & Local AI Workers ✅ (Active)

Native macOS & Windows Desktop App with tray status, SHA-256 self-updater, and local AI worker orchestration — launch Antigravity, Claude Code, Codex, or custom CLI agents in isolated git worktrees with live PTY terminals, one-click steering, and real-time sync across Desktop, CLI, and MCP.

### Self-Hosted Team Sync 🚧 (Planned)

Optional self-hosted sync server for shared visibility without giving up local-first workflows.

- **Real-time visibility** — See who (human or AI worker) is working on what
- **Shared knowledge** — Sync tasks and documentation across the team
- **Full data control** — Self-hosted, no cloud dependency

---

## Development

Requires **Bun 1.3.12+** (and Rust + Tauri prerequisites when building the Desktop App). A Go toolchain is optional and only used by the differential tests (see below).

```bash
make ui                          # Build the Web UI the binary embeds (cd ui && bun run build)
make build                       # Host binary -> cli/dist/<os>-<arch>/knowns
make ts-build                    # All 6 targets
make test                        # cd cli && bun run check && bun run test
make test-e2e                    # cli/test/e2e against the compiled binary (KNOWNS_TS_BIN)
make test-e2e-semantic           # The same suite with the semantic search test enabled
make test-e2e-ui                 # Playwright UI e2e
make lint                        # Typecheck + lint (bun run check)
make desktop-dev                 # Run the Tauri Desktop App with local CLI sidecar
make desktop-build               # Build the Tauri Desktop App bundle
make desktop-test                # Run Rust/Tauri desktop tests
cd cli && bun run build bun-linux-x64   # One target -> cli/dist/linux-x64/knowns
cd cli && bun run cli-docs:check        # CLI reference matches the command tree
```

The differential tests compare the TypeScript CLI with Go 0.34.1, built from the pinned commit `069954a`. They need a Go toolchain; without one they skip. Set the oracle up with:

```bash
eval "$(make -s go-oracle)"      # runs cli/scripts/go-oracle.ts, exports KNOWNS_GO_SRC and KNOWNS_GO_BIN
```

The skills (`kn-*`) and guidelines that `knowns sync` writes live in `cli/instructions/skills` and `cli/instructions/guidelines`. `cli/scripts/gen-instructions.ts` embeds them into the binary.

#### Web UI development

The Vite dev UI runs on `http://localhost:6421` and calls the API server on `:6420` (`API_URL`).

```bash
make dev-all-ts         # TypeScript server + Vite dev UI
make dev-ui             # Vite dev UI only
make dev-ts             # TypeScript server only
```

The TypeScript web server accepts requests only from its own origin, so the dev UI on another port
must be allowed with `KNOWNS_ALLOWED_ORIGINS` (exact origins, comma-separated, no wildcards).
`make dev-ts` sets it to `http://localhost:6421,http://127.0.0.1:6421`; when you start the server
yourself, set it the same way, or the UI gets `403 untrusted request origin`:

```bash
KNOWNS_ALLOWED_ORIGINS=http://localhost:6421 knowns browser --port 6420 --no-open
```

### Project Structure

```
cli/                 # The Knowns CLI (TypeScript on Bun)
  src/
    main.ts          # CLI entry point
    cli/             # Commands
    models/          # Domain models
    storage/         # File-based storage (.knowns/)
    server/          # HTTP server, SSE, WebSocket
    mcp/             # MCP server (stdio)
    search/          # BM25 + knowledge graph & opt-in API RAG
    workers/         # Local AI worker runner & lifecycle management
    lsp/             # LSP-based code intelligence
  test/              # Unit tests, differential tests and e2e (test/e2e)
  instructions/      # Skills and guidelines embedded into the binary
  scripts/           # Build, fixtures and CLI reference generation
ui/                  # React Web UI (Knowns UI), embedded into the binary
desktop/             # Native Desktop App (Tauri v2 shell + CLI sidecar)
```

---

## Links

- [npm](https://www.npmjs.com/package/knowns)
- [GitHub](https://github.com/knowns-dev/knowns)
- [Discord](https://craftship.dev/discord)
- [Releases](https://github.com/knowns-dev/knowns/releases)

For design principles and long-term direction, see [Philosophy](./PHILOSOPHY.md).

For technical details, see [Architecture](./ARCHITECTURE.md) and [Contributing](./CONTRIBUTING.md).

---

## Support Knowns

If Knowns helps your workflow, consider supporting its development:

- ⭐ **Star the repo** — helps others discover the project
- 🐛 **Report bugs and suggest features** — your feedback shapes the roadmap
- 💬 **Share with your team** — the more developers who use it, the better it gets
- ☕ **[Sponsor on GitHub](https://github.com/sponsors/howznguyen)** — sustains ongoing development

All contributions help make Knowns better for everyone building with AI.

---

<p align="center">
  <strong>What your AI should have knowns.</strong><br>
  Built for dev teams who pair with AI.
</p>

<p align="center">
  <img src="./images/logo.png" alt="Knowns" width="120">
</p>

<h1 align="center">Knowns</h1>

<p align="center">
  <a href="https://bun.sh/"><img src="https://img.shields.io/badge/bun-%3E%3D1.3.12-000000?style=flat-square&logo=bun" alt="Bun"></a>
  <a href="https://github.com/knowns-dev/knowns/releases"><img src="https://img.shields.io/github/v/release/knowns-dev/knowns?style=flat-square" alt="Release"></a>
  <a href="https://github.com/knowns-dev/knowns/stargazers"><img src="https://img.shields.io/github/stars/knowns-dev/knowns?style=flat-square" alt="GitHub stars"></a>
  <a href="https://github.com/knowns-dev/knowns/actions/workflows/ci.yml"><img src="https://github.com/knowns-dev/knowns/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="#cài-đặt"><img src="https://img.shields.io/badge/platform-win%20%7C%20mac%20%7C%20linux-lightgrey?style=flat-square" alt="Platform"></a>
  <a href="https://craftship.dev/discord"><img src="https://img.shields.io/badge/Discord-Join-5865F2?style=flat-square&logo=discord&logoColor=white" alt="Join Discord"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/knowns-dev/knowns?style=flat-square" alt="License"></a>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Working%20on-Antigravity-4285F4?style=flat-square&logo=googlegemini&logoColor=white" alt="Working on Antigravity">
  <img src="https://img.shields.io/badge/Working%20on-Claude-D97757?style=flat-square&logo=claude&logoColor=fff" alt="Working on Claude">
  <img src="https://custom-icon-badges.demolab.com/badge/Working%20on-Codex-111111?style=flat-square&logo=openai&logoColor=white" alt="Working on Codex">
</p>

<p align="center">
  <a href="https://knowns.sh">Trang chủ</a> |
  <a href="https://github.com/knowns-dev/knowns/releases/latest">Desktop App</a> |
  <a href="./README.md">English</a> |
  <a href="./docs/vi/README.md">Tài liệu</a>
</p>

<p align="center">
  <strong>Cho AI coding assistants truy cập có cấu trúc vào task, doc, spec và memory — đồng thời điều phối local AI workers từ desktop app hoặc CLI.</strong>
</p>

---

Mỗi lần mở session mới với AI, bạn lại phải giải thích lại architecture, paste doc, nhắc lại convention và mô tả lại thế nào là "xong". AI rất mạnh — nhưng nó không nhớ gì giữa các session.

**Knowns fix đúng chỗ đó.** Cho AI assistants như **Antigravity**, **Claude Code**, **Codex**, **OpenCode**, **Pi**, **Kiro**, **Grok Bot**, **Devin**, Cursor, Windsurf, Copilot và các công cụ khác truy cập bền vững vào task, doc, spec, acceptance criteria và memory của project — đi kèm **Knowns Desktop App** native, **Dashboard & Multi-Repo Hub** và **Local AI Workers** để chạy và giám sát trực tiếp các CLI agent ngay trên task trong git worktree cô lập.

Nếu bạn nghĩ AI nên thực sự hiểu software project, cho **Knowns** một star nhé.

<p align="center">
  <a href="https://player.cloudinary.com/embed/?cloud_name=dkxhoyenc&public_id=knowns-full-pipeline_uwhyk1">
    <img src="./images/knowns-full-pipeline-20s.gif" alt="Knowns full pipeline demo preview" width="100%">
  </a>
</p>
<p align="center">
  <em>Click preview để xem video full pipeline.</em>
</p>

## Mục lục

- [Tại sao cần Knowns?](#tại-sao-cần-knowns)
- [Trước và sau](#trước-và-sau)
- [Knowns là gì?](#knowns-là-gì)
- [Dành cho ai?](#dành-cho-ai)
- [Cách hoạt động](#cách-hoạt-động)
- [Quick start](#quick-start)
- [Khả năng chính](#khả-năng-chính)
- [Xây được gì với Knowns?](#xây-được-gì-với-knowns)
- [AI integrations](#ai-integrations)
- [Agent skills workflow](#agent-skills-workflow)
- [Cài đặt](#cài-đặt)
- [Tra cứu nhanh](#tra-cứu-nhanh)
- [Tài liệu](#tài-liệu)
- [Roadmap](#roadmap)
- [Development](#development)
- [Links](#links)

---

## Tại sao cần Knowns?

AI coding assistants là stateless. Mỗi session bắt đầu từ zero.

Kết quả là bạn phải làm đi làm lại:

- **Giải thích lại** architecture và design patterns
- **Paste lại** doc vào chat
- **Nhắc lại** coding conventions và quy ước của project
- **Canh chừng** nhiều cửa sổ terminal rải rác trên từng git branch và từng agent
- **Dựng lại context** mất 20 phút chuẩn bị

AI không thiếu thông minh. **Nó thiếu quyền truy cập vào những gì project đã biết.**

Knowns cho nó quyền truy cập đó — và cho bạn một nơi tập trung để theo dõi, điều hướng local AI workers khi chúng làm việc.

---

## Trước và sau

| Không có Knowns                                              | Có Knowns                                                                       |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------- |
| "Bọn tôi dùng repository pattern..." _(paste 50 dòng)_       | AI tự đọc `@doc/patterns/repository`                                            |
| "Đây là task, AC là..." _(gõ lại từ đầu)_                    | AI đọc task, AC, linked spec và related docs                                    |
| "Nhớ convention của team là..." _(nhắc lại mỗi session)_     | Conventions được lưu bền vững trong project, session và global memory           |
| "Auth flow hoạt động thế này..." _(giải thích lần thứ 4)_    | AI follow `@doc/architecture/auth` và build tiếp                                |
| Loay hoay 3 terminal, tạo worktree thủ công, lỡ prompt duyệt | Assign `@claude-code` / `@codex` / `@antigravity`, kéo sang **In Progress**, steer trực tiếp |
| Session bắt đầu lạnh — mất 10 phút dựng context              | Session bắt đầu ấm — AI đã biết project                                         |

---

## Knowns là gì?

Knowns là **local-first project context layer và workspace điều phối local AI workers** cho AI-native development.

Project knowledge được lưu thành các file có cấu trúc, AI đọc được — expose qua CLI và [MCP (Model Context Protocol)](https://modelcontextprotocol.io/), đồng thời quản lý trực tiếp trên **Knowns Desktop App** (macOS & Windows) hoặc local Web UI.

<p align="center">
  <img src="./images/how-knowns-works.png" alt="How Knowns Works" width="100%">
</p>

Cụ thể, Knowns mang lại:

- **Knowns Desktop App** — ứng dụng native cho macOS & Windows với menu bar / system tray hiển thị trạng thái worker, chuyển nhanh project, tự cập nhật trong app và đồng bộ sẵn CLI
- **Dashboard & Multi-Repo Hub** — hiển thị sẵn trong cả Simple Mode lẫn Pro Mode với nút chuyển nhanh Project / All projects, KPI tiles, biểu đồ **Task flow**, vòng mục tiêu **Project health**, **Active AI workers**, hàng chờ **Inbox** thống nhất, thanh **ShareBar** theo repo và heatmap **Analytics**
- **Local AI Workers (`Agents' work`)** — khởi chạy và giám sát **Antigravity**, **Claude Code**, **Codex**, **OpenCode**, **Pi**, **Kiro**, **Grok Bot**, **Devin** hoặc CLI agent tùy chỉnh trong git worktree cô lập với terminal trực tiếp và steering 1 click
- **Tasks & Kanban Board** — workflow status cố định gọn gàng, acceptance criteria, implementation plan, live worker badges, chuyển nhanh trạng thái và bộ lọc thống nhất trên Board, List và Grouped view
- **Documentation & Specs** — nested markdown folders có cross-references `@task-KN-4F7Q2M` và `@doc/patterns/auth`, tick trực tiếp AC cập nhật live spec coverage và chạy `Run Spec` worker ngay trên trang tài liệu
- **Memory** — project, session và global memory rõ ràng, AI recall trực tiếp qua CLI hoặc MCP
- **Tìm kiếm offline nhanh & Opt-in RAG** — mặc định dùng BM25 + knowledge graph không cần cài thêm gì; tùy chọn kết nối embedding API tương thích OpenAI lưu cục bộ trong SQLite
- **Code Intelligence & Templates** — LSP symbols, definitions, references, safe edits và Handlebars scaffolding

Tất cả nằm trong `.knowns/` của repo. Plain files. Commit vào Git được. Không cần cloud.

---

## Dành cho ai?

- **Solo developers** pair với AI hằng ngày, muốn AI nhớ project context across sessions
- **Teams** dùng AI assistants, chán cảnh ai cũng phải giải thích lại architecture
- **Power users** chạy song song Antigravity, Claude Code, Codex, OpenCode, Pi, Kiro, Grok Bot hoặc Devin trên nhiều task và git worktree
- **Open-source maintainers** muốn contributors (người hoặc AI) onboard nhanh hơn

---

## Cách hoạt động

Knowns nằm cạnh tools bạn đang dùng. Stack hiện tại không cần đổi.

<p align="center">
  <img src="./images/architecture.png" alt="Knowns Architecture" width="100%">
</p>

1. **Bạn cấu trúc project knowledge** — task, doc, spec và memory — bằng Knowns Desktop App, Web UI hoặc CLI
2. **AI đọc** — qua MCP hoặc CLI, AI truy cập đúng context nó cần
3. **Local workers thực thi** — gán task cho `@antigravity`, `@claude-code`, `@codex`, `@opencode`, `@pi`, `@kiro`, `@grok` hoặc `@devin` để chạy trong git worktree cô lập, theo dõi output trực tiếp và can thiệp bất cứ lúc nào
4. **Knowledge tích lũy** — pattern, doc, spec và convention persist across sessions thay vì biến mất

Spec → understood. Task → connected. Doc → usable. Workers → supervised.

---

## Quick start

### Cách 1: Knowns Desktop App (macOS & Windows)

Tải bộ cài mới nhất tại **[GitHub Releases](https://github.com/knowns-dev/knowns/releases/latest)**:

- **macOS Apple Silicon** (`.dmg`) · **macOS Intel** (`.dmg`)
- **Windows x64** (`.exe` NSIS installer khuyên dùng cho cá nhân; `.msi` cho doanh nghiệp/IT)

Desktop App tự đóng gói và đồng bộ sẵn `knowns` CLI (có chống hạ phiên bản nếu máy đã cài CLI mới hơn qua Homebrew/npm) kèm hướng dẫn Onboarding 7 bước trực quan.

### Cách 2: Bắt đầu với CLI

```bash
# Cài đặt CLI
brew install knowns-dev/tap/knowns
# hoặc: npm install -g knowns
# hoặc: curl -fsSL https://knowns.sh/script/install | sh
# hoặc Windows PowerShell:
# irm https://knowns.sh/script/install.ps1 | iex

# Kiểm tra
knowns --version

# Init trong project
cd your-project
knowns init
# Tạo .knowns/ cùng lightweight agent shims như CLAUDE.md/AGENTS.md

# Trước khi bắt đầu làm việc, đặc biệt sau khi clone
# một repository đã có .knowns/
knowns doctor

# Tạo task đầu tiên
knowns task create "Add user authentication" \
  -d "JWT-based auth with login and register endpoints" \
  --ac "User can register with email/password" \
  --ac "User can login and receive JWT token" \
  --ac "Protected routes reject unauthenticated requests"

# Thêm doc
knowns doc create "Auth Architecture" \
  -f "architecture" \
  -d "Authentication design and patterns"

# Kết nối AI assistant ở global scope qua MCP
knowns setup antigravity --global   # hoặc: claude, codex, cursor, opencode

# Mở Web UI (hoặc dùng Knowns Desktop App)
knowns browser --open
```

Giờ khi AI đọc project — hoặc chạy dưới dạng local worker trên một task — nó thấy structured tasks có AC, linked documentation và định nghĩa "xong" rõ ràng thay vì đoán mò.

---

## Khả năng chính

### Knowns Desktop App (macOS & Windows)

Ứng dụng desktop native (Tauri + local CLI sidecar) phục vụ quản lý project hằng ngày và giám sát local AI agents:

- **Menu bar / System Tray** — xem nhanh trạng thái live của workers và chuyển đổi project tức thì
- **In-App Self-Updater** — kiểm tra, tải và cập nhật ngay trong app có xác thực SHA-256
- **Desktop Settings** — Open at Login, Close to Tray, Restart MCP và Open Logs
- **Onboarding 7 bước có hướng dẫn** — khởi tạo project, tự nhận diện các CLI agent trên máy và kết nối MCP trong vài phút
- **Đồng bộ CLI đi kèm** — tự giữ `knowns` CLI sẵn sàng cho MCP và terminal, có cơ chế chống downgrade để không ghi đè bản mới hơn đã cài từ Homebrew/npm

### Dashboard & Multi-Repo Hub

Theo dõi một project riêng lẻ hoặc chuyển sang **All projects** ngay trên thanh tiêu đề — có sẵn ở cả **Simple Mode** và **Pro Mode**:

<p align="center">
  <img src="./images/dashboard-overview.png" alt="Knowns Project Dashboard" width="100%">
</p>
<p align="center">
  <img src="./images/dashboard-hub.png" alt="Knowns Multi-Repo Hub Dashboard" width="100%">
</p>

- **Project Overview** — dải KPI bấm lọc thẳng (`In progress`, `Waiting for review`, `Blocked`, `Done this week` kèm sparkline), danh sách `Continue working` với thanh tiến độ criteria, biểu đồ `Task flow` (`7d / 30d / 90d`), vòng mục tiêu `Project health`, đội ngũ `Active AI workers` và `Inbox` duyệt/xử lý nhanh kèm hoàn tác
- **Multi-Repo Hub (`All projects`)** — thanh phân bổ `Tasks by project` trên toàn bộ repo, danh sách `Registered projects` bấm chuyển nhanh, danh sách worker đang chạy toàn workspace và `Workspace health`
- **Analytics** — bản đồ nhiệt `Activity rhythm` theo thứ × giờ, phân bố lead-time, tồn đọng quá hạn, khối lượng theo assignee và tỷ lệ phủ spec

### Local AI Workers (`Agents' work`)

Khởi chạy và giám sát trực tiếp các local CLI agents (**Antigravity**, **Claude Code**, **Codex**, **OpenCode**, **Pi**, **Kiro**, **Grok Bot**, **Devin** hoặc CLI tùy chỉnh) trên task Knowns trong **git worktree** cô lập (hoặc chạy trực tiếp):

- **Live PTY terminal** — hiển thị output màu trực tiếp trên terminal, mặc định chỉ đọc (read-only), bật **Steering** tại chỗ chỉ với 1 click khi bạn muốn trả lời hoặc tiếp quản
- **Worker Profiles & Tự động hóa vòng đời** — gán `@antigravity`, `@claude-code`, `@codex`, `@opencode`, `@pi`, `@kiro`, `@grok` hoặc `@devin` rồi kéo task sang **In Progress** để tự khởi chạy worker; chuyển task sang **Done** để dừng worker gọn gàng; tự xử lý workspace-trust; gửi thông báo chủ động & thẻ Inbox khi worker cần duyệt hoặc chờ phản hồi
- **Dùng chung giữa Desktop, CLI và MCP** — mọi AI harness đều có thể khởi chạy và điều khiển cùng một local worker qua MCP `worker` tool (`start`, `list`, `read`, `send`, `keys`, `interrupt`, `stop`, `remove`) hoặc `knowns worker` CLI, đồng bộ board và badge theo thời gian thực trên Knowns Desktop & Web UI

```bash
knowns worker start --task <id> --agent claude --mode worktree
knowns worker list
knowns worker read <worker-id>
knowns worker send <worker-id> "Run the unit tests and summarize results"
knowns worker stop <worker-id>
```

### Kanban Board & Task Views

Quản lý công việc với bộ workflow status cố định, gọn gàng (`To Do`, `In Progress`, `In Review`, `Done`, `Blocked`) hỗ trợ ẩn/hiện cột, card phong cách Linear thoáng rộng kèm live worker badge, và thanh **FilterChips** thống nhất trên cả ba chế độ **Board**, **List** và **Grouped**.

Mỗi task lưu sẵn acceptance criteria, implementation plan, linked specs/docs và time tracking để AI follow plan, check AC và kiểm chứng khi hoàn thành.

```bash
knowns task create "Title" --ac "Criterion 1" --ac "Criterion 2"
knowns task edit <id> -s in-progress -a @claude-code
knowns task edit <id> --check-ac 1
```

### Structured documentation & Specs

Tổ chức project knowledge trong nested markdown folders. Cross-reference bằng `@doc/path` và `@task-id`. AI follow references để load đúng context cần dùng. Trong Desktop & Web UI, bạn có thể xem các task liên kết trong cột **Spec context**, tick trực tiếp acceptance criteria để cập nhật tỷ lệ phủ spec theo thời gian thực và chạy worker ngay từ trang spec.

```bash
knowns doc create "API Design" -f "architecture"
knowns doc "architecture/api-design" --smart --plain
```

### Project memory

Hệ thống memory 3 lớp rõ ràng — **project**, **session** và **global** — quản lý gọn qua `knowns memory` và MCP `memory` tool để AI recall patterns, conventions và preferences mà không cần bạn nhắc lại.

```bash
knowns memory create "We use repository pattern for data access" --category pattern
knowns memory list --plain
```

### Tìm kiếm & Opt-in Semantic RAG

- **Mặc định (Không cần cài đặt, Offline)**: **BM25 lexical search + knowledge graph** tốc độ cao, không phụ thuộc model nền hay database ngoài, chạy offline ngay lập tức.
- **Opt-in Semantic RAG**: tùy chọn gắn bất kỳ embedding endpoint nào tương thích OpenAI (`provider: "api"`), vector được lưu cục bộ trong SQLite — cấu hình trong Settings hoặc `.knowns/config.json`.

```bash
knowns search "how does authentication work" --plain
```

> **Nâng cấp từ phiên bản Knowns cũ hơn?** Chạy `knowns clean` để xem trước (hoặc `knowns clean --all --apply` để dọn dẹp) các cache Qdrant/Ollama, model cục bộ cũ và queue files dư thừa từ các bản trước v0.37. Task, doc và memory hiện tại không bao giờ bị đụng tới.

### MCP integration

Full [Model Context Protocol](https://modelcontextprotocol.io/) server. **Antigravity**, **Claude Code**, **Codex**, **OpenCode**, **Pi**, **Kiro**, **Grok Bot**, **Devin**, Cursor, Windsurf và các MCP-compatible assistants truy cập trực tiếp task, doc, memory, search, validation, code intelligence và local workers (`worker`) — không cần copy-paste. Kết nối 1 click ngay từ mục **AI Connect** trong Desktop & Web UI hoặc qua `knowns setup`.

### Code intelligence

LSP-based code intelligence cho các ngôn ngữ được hỗ trợ. Liệt kê symbols, jump to definition, tìm references, xem diagnostics và thực hiện chỉnh sửa an toàn theo symbol qua MCP.

```bash
knowns lsp list                    # Xem ngôn ngữ và trạng thái LSP
knowns lsp install <language>      # Tải và cài LSP server
```

### Chẩn đoán project

Chạy `knowns doctor` trước khi bắt đầu làm việc, đặc biệt sau khi clone một repository đã có `.knowns/`. Lệnh này kiểm tra offline, read-only cho project setup, cấu hình search, local runtime, language server và AI integration artifacts — đưa ra hướng dẫn xử lý rõ ràng mà không tự thay đổi file.

```bash
knowns doctor
knowns doctor --scope search,lsp
knowns doctor --verbose
knowns doctor --json --strict
```

### Templates & code generation

Handlebars-based templates cho scaffolding. Define pattern một lần, generate nhất quán.

```bash
knowns template list
knowns template run <name> --var name=UserService
```

### Web UI

Nhúng sẵn trong CLI và chạy trực tiếp bên trong Desktop App: Multi-Repo Dashboard & Analytics, Kanban board, List & Grouped task views, live worker terminals, thông báo Inbox, trình duyệt Specs & Docs 3 cột có live spec coverage, Knowledge Graph tương tác (hover làm nổi láng giềng 1-hop, lọc theo legend, bảng chi tiết nổi) và Mermaid diagrams.

```bash
knowns browser --open
```

---

## Xây được gì với Knowns?

| Khả năng              | Mô tả                                                                                    |
| --------------------- | ---------------------------------------------------------------------------------------- |
| **Desktop App**       | App native macOS & Windows có tray worker status, chuyển nhanh project, updater SHA-256  |
| **Dashboard & Hub**   | Tổng quan Project & Multi-Repo Hub, biểu đồ Task flow, GoalRings, AgentInbox và Heatmap  |
| **Local AI Workers**  | Điều phối Antigravity, Claude Code, Codex, OpenCode, Pi, Kiro, Grok Bot, Devin hoặc CLI tùy chỉnh trong worktree |
| **Task Management**   | Board workflow cố định, card kiểu Linear, live worker badges, FilterChips, time tracking |
| **Documentation**     | Nested markdown folders có cross-references `@doc/` & `@task-` và Mermaid diagrams       |
| **Search & RAG**      | Mặc định BM25 + knowledge graph offline; opt-in OpenAI-compatible API embeddings (SQLite)|
| **Memory System**     | Project / session / global memory rõ ràng qua `knowns memory` và MCP `memory`            |
| **Validation**        | Phát hiện broken references và incomplete tasks bằng `knowns validate`                   |
| **Template System**   | Code generation bằng Handlebars (`.hbs`) templates                                       |
| **Import System**     | Import docs và templates từ git, npm, local                                              |
| **MCP Server**        | Tích hợp AI assistant đầy đủ: tasks, docs, memory, search, code và workers               |
| **Code Intelligence** | LSP-based: symbols, definitions, references, diagnostics và safe edits                   |
| **Web UI**            | Board, List, Grouped view, worker terminals, doc browser và knowledge graph              |

---

## AI integrations

Knowns không thay thế AI assistant bạn đang dùng. Nó cho các assistant đó một shared project context layer — task, doc, spec, memory, search, validation, code intelligence và local workers qua MCP và synced skills.

Với personal setup thông thường, dùng `knowns setup <target> --global`. Chỉ dùng project-level setup khi bạn chủ ý muốn config files nằm trong một repository cụ thể.

| Assistant                | Setup / AI Connect                              | Nhận được gì                                  |
| ------------------------ | ----------------------------------------------- | --------------------------------------------- |
| Antigravity              | `knowns setup antigravity --global` / AI Connect | MCP, `kn-*` skills, Antigravity rules, local worker |
| Claude Code              | `knowns setup claude --global` / AI Connect     | MCP, `/kn-*` skills, global instructions, local worker |
| Codex                    | `knowns setup codex --global` / AI Connect      | MCP, `$kn-*` skills, local worker             |
| OpenCode                 | `knowns setup opencode --global` / AI Connect   | MCP (`opencode.json`), `.agents/skills`, local worker |
| Pi                       | AI Connect (`~/.pi/agent/mcp.json`)             | MCP, local worker                             |
| Kiro                     | `knowns setup kiro --global` / AI Connect       | MCP, skills, steering instructions, local worker |
| Grok Bot                 | AI Connect (`~/.grok/mcp.json`)                 | MCP, local worker                             |
| Devin                    | AI Connect (`~/.devin/mcp.json`)                | MCP, local worker                             |
| Cursor                   | `knowns setup cursor --global` / AI Connect     | MCP, skills                                   |
| Windsurf                 | AI Connect                                      | MCP                                           |
| Gemini                   | `knowns setup gemini --global`                  | Global MCP config, skills                     |
| Copilot / generic agents | `knowns setup copilot` / `knowns setup agents`  | Instruction shims và agent-readable guidance  |

Xem [Platforms](./docs/vi/integrations/platforms.md) để biết mapping đầy đủ.

---

## Agent skills workflow

Khi dùng Knowns với agent runtime như Antigravity, Claude Code hoặc Codex, skills tạo guided workflow:

<p align="center">
  <img src="./images/workflow.png" alt="Knowns AI Workflow" width="100%">
</p>

```
Thay đổi nhỏ:
/kn-init -> /kn-research -> /kn-plan -> /kn-implement -> /kn-review -> /kn-commit

Feature / spec đã được duyệt:
/kn-init -> /kn-research -> /kn-spec -> /kn-flow -> /kn-commit
```

### Ví dụ session

```
Bạn: /kn-init
Claude: [Đọc README, ARCHITECTURE, check task backlog]
        "Project dùng NestJS với CQRS pattern. 3 tasks đang in-progress..."

Bạn: /kn-plan 42
Claude: [Nhận task, đọc refs, search docs]
        "Task #42: Add user authentication

         ## Implementation Plan
         1. Review @doc/patterns/auth
         2. Tạo AuthModule với JWT strategy
         3. Thêm login/register endpoints
         4. Viết unit tests

         Approve plan này?"

Bạn: OK

Bạn: /kn-implement 42
Claude: [Follow plan, generate code, check AC]
        "✓ AC1: User can login - DONE
         ✓ AC2: JWT token returned - DONE
         ✓ AC3: Tests pass - DONE

         Tất cả AC đã complete. Ready to commit?"

Bạn: /kn-commit
Claude: [Tạo conventional commit]
        "feat(auth): add JWT authentication

         - Add AuthModule with passport JWT strategy
         - Add login/register endpoints
         - Add unit tests (94% coverage)"
```

### Skills

Skills là agent workflow commands, không phải MCP tools. MCP tools hiển thị dưới dạng domain tools như `tasks`, `docs`, `memory`, `search`, `code` và `worker`; skills được sync riêng vào thư mục skills của từng agent.

| Platform    | Invocation                           |
| ----------- | ------------------------------------ |
| Antigravity | `/kn-spec`, `/kn-flow`, `/kn-review` |
| Claude Code | `/kn-spec`, `/kn-flow`, `/kn-review` |
| Codex       | `$kn-spec`, `$kn-flow`, `$kn-review` |

Bảng dưới dùng syntax `/kn-*`. Trong Codex, dùng cùng tên skill với `$` thay cho `/`.

| Skill                       | Mô tả                                                                 |
| --------------------------- | --------------------------------------------------------------------- |
| `/kn-init`                  | Init session — đọc docs, load memory, hiểu project                    |
| `/kn-plan <id>`             | Nhận task, gom context, tạo implementation plan                       |
| `/kn-implement <id>`        | Execute plan, track progress, check AC                                |
| `/kn-research`              | Research project context, code và external MCP/web sources liên quan  |
| `/kn-handoff`               | Viết handoff document cross-repo: brief hoặc API contract             |
| `/kn-commit`                | Tạo conventional commit có verification                               |
| `/kn-spec`                  | Tạo spec document cho feature (SDD)                                   |
| `/kn-flow @doc/<spec-path>` | Recommended full approved-spec flow: plan, implement, review, verify  |
| `/kn-go <spec>`             | Legacy full pipeline từ approved spec không có review gates           |
| `/kn-verify`                | Chạy SDD verification và coverage report                              |
| `/kn-review`                | Multi-perspective code review (P1/P2/P3)                              |
| `/kn-doc`                   | Tạo hoặc update doc                                                   |
| `/kn-extract`               | Extract reusable patterns vào docs, templates, memory                 |
| `/kn-template`              | List, run, hoặc tạo template                                          |
| `/kn-debug`                 | Debug errors với memory-backed triage                                 |

---

## Cài đặt

### Knowns Desktop App (macOS & Windows)

Tải Desktop App native (Tauri + `knowns` CLI sidecar đi kèm) từ **[GitHub Releases](https://github.com/knowns-dev/knowns/releases/latest)**:

| Nền tảng            | Bộ cài                                                                        |
| ------------------- | ----------------------------------------------------------------------------- |
| macOS Apple Silicon | `.dmg` (`aarch64`)                                                            |
| macOS Intel         | `.dmg` (`x86_64`)                                                             |
| Windows x64         | `.exe` (NSIS installer — khuyên dùng cho cá nhân) hoặc `.msi` (doanh nghiệp/IT) |

Desktop App tự đồng bộ `knowns` CLI cho terminal và MCP (có chống downgrade nếu máy đã cài bản CLI mới hơn qua Homebrew/npm), đồng thời tích hợp sẵn trình tự cập nhật xác thực SHA-256.

> **Mở lần đầu trên macOS (bản preview chưa notarize):** Trong lúc chờ Apple Developer ID notarization, macOS có thể báo *"Knowns is damaged and can't be opened"* sau khi kéo `Knowns.app` vào `/Applications`. Chạy lệnh sau 1 lần trong Terminal để gỡ cờ quarantine của trình duyệt:
> ```bash
> xattr -cr /Applications/Knowns.app
> ```
> *(Chỉ cần chạy 1 lần sau khi tải `.dmg` bằng trình duyệt — các lần tự cập nhật trong app không cần chạy lại.)*

### Homebrew (macOS/Linux)

```bash
brew install knowns-dev/tap/knowns
```

### Shell installer (macOS/Linux)

```bash
curl -fsSL https://knowns.sh/script/install | sh

# Hoặc wget
wget -qO- https://knowns.sh/script/install | sh

# Version cụ thể
curl -fsSL https://knowns.sh/script/install | KNOWNS_VERSION=0.37.5 sh

# Link vào thư mục PATH khác ~/.local/bin
curl -fsSL https://knowns.sh/script/install | KNOWNS_LINK_DIR=/opt/homebrew/bin sh
```

### PowerShell installer (Windows)

```powershell
irm https://knowns.sh/script/install.ps1 | iex

# Version cụ thể
$env:KNOWNS_VERSION = "0.37.5"; irm https://knowns.sh/script/install.ps1 | iex
```

### npm

```bash
# Global install — tự tải binary theo platform
npm install -g knowns

# Hoặc chạy không cần cài
npx knowns
```

### Build từ source (Bun 1.3.12+)

Knowns được build bằng [Bun](https://bun.sh) thành một binary duy nhất, chạy độc lập. Chỉ cần Bun khi build.

```bash
git clone https://github.com/knowns-dev/knowns.git
cd knowns
(cd ui && bun install && bun run build)   # binary nhúng sẵn Web UI đã build
cd cli && bun install
bun run build bun-darwin-arm64            # Output: cli/dist/darwin-arm64/knowns
```

Chọn target theo máy của bạn: `bun-darwin-arm64`, `bun-darwin-x64`, `bun-linux-x64`, `bun-linux-arm64`, `bun-windows-x64` hoặc `bun-windows-arm64`. Không truyền target thì `bun run build` build cả sáu. Sau đó copy binary vào một thư mục có trong `PATH`.

> Các bản đến 0.34.1 được viết bằng Go. Mã Go đã bị xóa khỏi repository sau 0.35.0, nên không còn gì để build bằng Go; lịch sử git và các release tag vẫn giữ lại mã đó.

### Nâng cấp từ phiên bản cũ hơn

Nếu bạn nâng cấp từ bản trước v0.37, có thể xem trước và dọn dẹp các cache Qdrant/Ollama và queue files cũ:

```bash
knowns clean                 # Xem trước (dry-run)
knowns clean --all --apply   # Dọn trên toàn bộ Knowns projects đã đăng ký
```

### Gỡ cài đặt

Dùng cách tương ứng với cách bạn đã cài Knowns:

```bash
# Homebrew
brew uninstall knowns

# npm
npm uninstall -g knowns

# Shell installer (macOS/Linux)
curl -fsSL https://knowns.sh/script/uninstall | sh

# Go install (0.34.1 trở về trước)
rm -f "$(go env GOPATH)/bin/knowns"
```

```powershell
# PowerShell installer (Windows)
irm https://knowns.sh/script/uninstall.ps1 | iex
```

Trên macOS hoặc Windows, gỡ Knowns Desktop App như ứng dụng thông thường (thư mục Applications / Windows Installed Apps).

Uninstall chỉ xóa CLI binary và PATH entries do installer thêm. Không đụng tới `.knowns/`, task, doc, memory, hoặc AI integration files trong project. Chỉ xóa `.knowns/` khi bạn thật sự muốn bỏ toàn bộ project context.

---

## Tra cứu nhanh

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
# Dùng MCP code tool cho symbols, definitions, references, diagnostics và edits

# Chẩn đoán & dọn dẹp project
knowns doctor
knowns doctor --scope search,lsp
knowns doctor --json --strict
knowns clean                  # xem trước dọn cache/queue cũ

# AI setup
knowns setup antigravity --global # Antigravity MCP & skills ở user scope
knowns setup claude --global      # Claude Code MCP & skills ở user scope
knowns setup codex --global       # Codex MCP & skills ở user scope
knowns setup --global             # interactive user-level AI integration setup
knowns setup agents               # lightweight repo-local agent shims only
knowns sync
```

---

## Tài liệu

| Guide                                                        | Mô tả                                                           |
| ------------------------------------------------------------ | --------------------------------------------------------------- |
| [Cài đặt](./docs/vi/getting-started/installation.md)         | Cài đặt, kiểm tra, chạy không cần global install, và gỡ cài đặt |
| [Hướng dẫn sử dụng](./docs/vi/guides/user-guide.md)          | Bắt đầu và sử dụng hằng ngày                                    |
| [Lệnh](./docs/vi/reference/commands.md)                      | CLI commands chính và ví dụ                                     |
| [Workflow](./docs/vi/guides/workflow.md)                     | Cách làm việc đề xuất                                           |
| [MCP](./docs/vi/guides/mcp-integration.md)                   | MCP setup cho Antigravity, Claude, Codex, Cursor, OpenCode, ... |
| [Reference system](./docs/vi/reference/reference-system.md)  | Cách `@doc/` và `@task-` hoạt động                              |
| [Semantic search](./docs/vi/reference/semantic-search.md)    | Kiến trúc search và opt-in API embeddings                       |
| [Templates](./docs/vi/integrations/templates.md)             | Code generation bằng Handlebars templates                       |
| [Web UI](./docs/vi/guides/web-ui.md)                         | Board, doc browser, graph, config                               |
| [Cấu hình](./docs/vi/reference/configuration.md)             | Project config và options                                       |
| [Skills](./docs/vi/integrations/skills.md)                   | Skills và sync paths theo platform                              |
| [Developer guide](./docs/vi/contributing/developer-guide.md) | Cho người đóng góp                                              |
| [Platforms](./docs/vi/integrations/platforms.md)             | Platform integration mapping                                    |

---

## Roadmap

### Knowns Desktop App & Local AI Workers ✅ (Active)

Desktop App native cho macOS & Windows với tray worker status, trình tự cập nhật xác thực SHA-256 và điều phối local AI workers — chạy Antigravity, Claude Code, Codex hoặc CLI agent tùy chỉnh trong git worktree cô lập với live PTY terminal, steering 1 click và đồng bộ realtime qua Desktop, CLI và MCP.

### Self-Hosted Team Sync 🚧 (Planned)

Optional self-hosted sync server cho shared visibility mà không bỏ local-first.

- **Real-time visibility** — biết ai (người hoặc AI worker) đang làm gì
- **Shared knowledge** — sync task và doc across team
- **Full data control** — self-hosted, không phụ thuộc cloud

---

## Development

Cần **Bun 1.3.12+** (và Rust + Tauri prerequisites khi build Desktop App). Go toolchain là tùy chọn và chỉ dùng cho các differential test (xem bên dưới).

```bash
make ui                          # Build Web UI để nhúng vào binary (cd ui && bun run build)
make build                       # Binary cho máy hiện tại -> cli/dist/<os>-<arch>/knowns
make ts-build                    # Build cả 6 target
make test                        # cd cli && bun run check && bun run test
make test-e2e                    # cli/test/e2e chạy với binary đã build (KNOWNS_TS_BIN)
make test-e2e-semantic           # Cùng suite, bật thêm test semantic search
make test-e2e-ui                 # Playwright UI e2e
make lint                        # Typecheck + lint (bun run check)
make desktop-dev                 # Chạy Tauri Desktop App với local CLI sidecar
make desktop-build               # Build gói cài đặt Tauri Desktop App
make desktop-test                # Chạy test Rust/Tauri cho desktop
cd cli && bun run build bun-linux-x64   # Một target -> cli/dist/linux-x64/knowns
cd cli && bun run cli-docs:check        # CLI reference khớp với cây lệnh
```

Các differential test so sánh CLI TypeScript với Go 0.34.1, build từ commit cố định `069954a`. Chúng cần Go toolchain; không có thì các test này bị skip. Thiết lập oracle bằng:

```bash
eval "$(make -s go-oracle)"      # chạy cli/scripts/go-oracle.ts, export KNOWNS_GO_SRC và KNOWNS_GO_BIN
```

Các skill (`kn-*`) và guideline mà `knowns sync` ghi ra nằm trong `cli/instructions/skills` và `cli/instructions/guidelines`. `cli/scripts/gen-instructions.ts` nhúng chúng vào binary.

#### Phát triển Web UI

Vite dev UI chạy ở `http://localhost:6421` và gọi API server ở `:6420` (`API_URL`).

```bash
make dev-all-ts         # TypeScript server + Vite dev UI
make dev-ui             # Chỉ Vite dev UI
make dev-ts             # Chỉ TypeScript server
```

Web server TypeScript chỉ nhận request từ origin của chính nó, nên dev UI ở cổng khác phải được cho
phép qua `KNOWNS_ALLOWED_ORIGINS` (origin chính xác, phân tách bằng dấu phẩy, không wildcard).
`make dev-ts` đặt sẵn `http://localhost:6421,http://127.0.0.1:6421`; nếu tự chạy server thì đặt
giống vậy, nếu không UI sẽ nhận `403 untrusted request origin`:

```bash
KNOWNS_ALLOWED_ORIGINS=http://localhost:6421 knowns browser --port 6420 --no-open
```

### Project structure

```
cli/                 # Knowns CLI (TypeScript trên Bun)
  src/
    main.ts          # CLI entry point
    cli/             # Các lệnh
    models/          # Domain models
    storage/         # File-based storage (.knowns/)
    server/          # HTTP server, SSE, WebSocket
    mcp/             # MCP server (stdio)
    search/          # BM25 + knowledge graph & opt-in API RAG
    workers/         # Local AI worker runner & quản lý vòng đời
    lsp/             # Code intelligence dựa trên LSP
  test/              # Unit test, differential test và e2e (test/e2e)
  instructions/      # Skill và guideline nhúng vào binary
  scripts/           # Build, fixtures, sinh CLI reference
ui/                  # React Web UI (Knowns UI), nhúng vào binary
desktop/             # Native Desktop App (Tauri v2 shell + CLI sidecar)
```

---

## Links

- [npm](https://www.npmjs.com/package/knowns)
- [GitHub](https://github.com/knowns-dev/knowns)
- [Discord](https://craftship.dev/discord)
- [Releases](https://github.com/knowns-dev/knowns/releases)

Design principles và long-term direction: [Philosophy](./PHILOSOPHY.md).

Technical details: [Architecture](./ARCHITECTURE.md) và [Contributing](./CONTRIBUTING.md).

---

## Ủng hộ Knowns

Nếu Knowns giúp ích cho workflow của bạn, hãy ủng hộ development:

- ⭐ **Star repo** — giúp người khác khám phá project
- 🐛 **Báo bug và đề xuất tính năng** — feedback của bạn định hình roadmap
- 💬 **Chia sẻ với team** — càng nhiều developer dùng, càng tốt hơn
- ☕ **[Sponsor trên GitHub](https://github.com/sponsors/howznguyen)** — duy trì ongoing development

Mọi đóng góp đều giúp Knowns tốt hơn cho những ai build với AI.

---

<p align="center">
  <strong>What your AI should have knowns.</strong><br>
  Cho dev teams pair với AI.
</p>

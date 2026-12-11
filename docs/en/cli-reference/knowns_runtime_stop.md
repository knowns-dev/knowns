# knowns runtime stop

Request the shared runtime (and optionally active MCP sessions) to shut down gracefully

## Usage

```
knowns runtime stop [flags]
```

## Flags

| Flag | Type | Default | Description |
|---|---|---|---|
| `--all` | `bool` | — | Stop both active MCP server processes and the shared runtime daemon |
| `--mcp` | `bool` | — | Stop active knowns MCP server processes so AI tools reload the latest CLI binary |

## Inherited flags

| Flag | Type | Default | Description |
|---|---|---|---|
| `--json` | `bool` | — | JSON output |
| `--page` | `int` | `0` | Page number for paginated output (e.g. --page 2) |
| `--page-size` | `int` | `0` | Lines per page (default 50) |
| `--plain` | `bool` | — | Plain text output (for AI agents) |

## See also

- [`knowns runtime`](knowns_runtime.md) — Install and inspect runtime hooks and status integrations

---

Generated from the command tree by `make cli-docs`. Do not edit by hand.

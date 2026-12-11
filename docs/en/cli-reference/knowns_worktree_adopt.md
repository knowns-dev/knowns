# knowns worktree adopt

Copy a worktree's own tasks, time entries and memories into the shared project

A git worktree uses its main checkout's knowledge. Tasks, time entries and
memories that were recorded in the worktree's own .knowns/ before that (or
while sharing was turned off) are no longer read.

adopt copies them into the shared project through the normal stores, keeping
every ID and recording each task's history as a creation. Files git tracks in
the worktree are checked-out copies and are left alone. If any task ID already
exists in the shared project the whole run is refused and nothing is copied.

The worktree's own .knowns/ is never modified or deleted; remove it yourself
once you no longer need it.

## Usage

```
knowns worktree adopt [flags]
```

## Flags

| Flag | Type | Default | Description |
|---|---|---|---|
| `--dry-run` | `bool` | — | Show what would be copied without copying anything |

## Inherited flags

| Flag | Type | Default | Description |
|---|---|---|---|
| `--json` | `bool` | — | JSON output |
| `--page` | `int` | `0` | Page number for paginated output (e.g. --page 2) |
| `--page-size` | `int` | `0` | Lines per page (default 50) |
| `--plain` | `bool` | — | Plain text output (for AI agents) |

## See also

- [`knowns worktree`](knowns_worktree.md) — Manage knowledge of git worktrees that share the main checkout's project

---

Generated from the command tree by `make cli-docs`. Do not edit by hand.

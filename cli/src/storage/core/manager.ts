// Port of internal/storage/manager.go: runtime project switching and lazy multi-project StorePool.
import { existsSync, realpathSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import type { RegistryProject } from "../../models/registry.ts";
import { readUtf8Retrying } from "../../platform/fs-retry.ts";
import { canonicalPath } from "./canonical-path.ts";
import {
  isInitializedKnowledgeRoot,
  loadMachineRegistry,
  type ProjectRegistry,
} from "./machine-registry.ts";
import { locateProjectAt } from "./project-location.ts";
import { statSignature } from "./stat-signature.ts";
import { Store } from "./store.ts";

function isDir(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

const realpathCache = new Map<string, string>();
const MAX_REALPATH_CACHE = 512;

function realOrCanonical(p: string): string {
  const cached = realpathCache.get(p);
  if (cached !== undefined) return cached;
  const canon = canonicalPath(resolve(p));
  let resolved = canon;
  try {
    resolved = process.platform === "win32" ? realpathSync.native(canon) : realpathSync(canon);
  } catch {
    return canon;
  }
  if (realpathCache.size >= MAX_REALPATH_CACHE) realpathCache.clear();
  realpathCache.set(p, resolved);
  return resolved;
}

function samePath(a: string, b: string): boolean {
  if (a === b) return true;
  return realOrCanonical(a) === realOrCanonical(b);
}

function isLiveStore(store: Store): boolean {
  return isDir(store.projectRoot) && isInitializedKnowledgeRoot(store.root);
}

interface ReloadableRegistry extends ProjectRegistry {
  readonly filePath?: string;
  loadReadOnly?(): void;
}

export interface ValidProjectEntry {
  project: RegistryProject;
  store: Store;
  isActive: boolean;
}

/** Coordinates runtime project switching and a lazy StorePool; route handlers call `getStore()`. */
export class Manager {
  private active: Store | undefined;
  private readonly pool = new Map<string, Store>();
  private lastRegistrySig: string | undefined;

  constructor(
    initialStore: Store | undefined,
    private readonly registry: ProjectRegistry | undefined,
  ) {
    this.active = initialStore;
  }

  getStore(): Store | undefined {
    return this.active;
  }

  getRegistry(): ProjectRegistry | undefined {
    return this.registry;
  }

  /** Refresh an on-disk registry read-only so external project registrations become visible. */
  private refreshRegistry(): void {
    const reg = this.registry as ReloadableRegistry | undefined;
    if (!reg?.loadReadOnly) return;
    if (reg.filePath) {
      let sig: string | undefined;
      try {
        sig = statSignature(statSync(reg.filePath, { bigint: true }), Date.now());
      } catch {
        if (!existsSync(reg.filePath)) return;
      }
      if (sig !== undefined && sig === this.lastRegistrySig) return;
      try {
        reg.loadReadOnly();
        this.lastRegistrySig = sig;
      } catch {
        // best effort: keep the last known in-memory registry
      }
      return;
    }
    try {
      reg.loadReadOnly();
    } catch {
      // best effort: keep the last known in-memory registry
    }
  }

  private matchesActive(store: Store): boolean {
    if (!this.active) return false;
    return (
      samePath(this.active.root, store.root) || samePath(this.active.projectRoot, store.projectRoot)
    );
  }

  private syntheticActiveProject(): RegistryProject | undefined {
    if (!this.active || !isLiveStore(this.active)) return undefined;
    let id = "";
    let name = "";
    try {
      const parsed = JSON.parse(readUtf8Retrying(this.active.paths.config)) as {
        id?: unknown;
        name?: unknown;
      };
      if (typeof parsed.id === "string" && parsed.id.trim() !== "") id = parsed.id.trim();
      if (typeof parsed.name === "string" && parsed.name.trim() !== "") name = parsed.name.trim();
    } catch {
      // fall back to folder name
    }
    const projectRoot = canonicalPath(resolve(this.active.projectRoot));
    const fallbackName = basename(projectRoot) || "active";
    return {
      id: id || fallbackName,
      name: name || fallbackName,
      path: projectRoot,
      lastUsed: new Date().toISOString(),
    };
  }

  /** Open a lightweight Store for a registry entry without spawning LSP, watchers, or reindexers. */
  private openStoreForEntry(entry: RegistryProject): Store | undefined {
    if (!isDir(entry.path)) return undefined;

    if (this.active && samePath(this.active.projectRoot, entry.path) && isLiveStore(this.active)) {
      return this.active;
    }

    if (entry.store && this.registry) {
      const knowledgeRoot = this.registry.knowledgeRoot(entry);
      if (!isInitializedKnowledgeRoot(knowledgeRoot)) return undefined;
      return new Store(knowledgeRoot, entry.path);
    }

    const inRepo = join(entry.path, ".knowns");
    if (isInitializedKnowledgeRoot(inRepo)) {
      return Store.open(inRepo);
    }

    try {
      const loc = locateProjectAt(entry.path);
      if (isInitializedKnowledgeRoot(loc.knowledgeRoot)) {
        return new Store(loc.knowledgeRoot, loc.projectRoot);
      }
    } catch {
      // missing or broken store mapping
    }
    return undefined;
  }

  /**
   * Lazy StorePool lookup keyed by registry project ID.
   * Returns undefined (never throws) when the project is unknown or deleted on disk.
   */
  getStoreForProject(projectId: string): Store | undefined {
    const id = projectId.trim();
    if (id === "") return undefined;

    const cached = this.pool.get(id);
    if (cached) {
      if (isLiveStore(cached)) return cached;
      this.pool.delete(id);
    }

    let entry = this.registry?.projects.find((p) => p.id === id);
    if (!entry) {
      this.refreshRegistry();
      entry = this.registry?.projects.find((p) => p.id === id);
    }

    if (entry) {
      const opened = this.openStoreForEntry(entry);
      if (!opened) return undefined;
      this.pool.set(id, opened);
      return opened;
    }

    const synthetic = this.syntheticActiveProject();
    if (synthetic && synthetic.id === id && this.active) {
      this.pool.set(id, this.active);
      return this.active;
    }

    return undefined;
  }

  /**
   * Iterates all valid projects in the registry (plus the active store if unregistered),
   * validating on-disk existence and skipping missing/deleted paths gracefully.
   */
  listValidProjects(): ValidProjectEntry[] {
    this.refreshRegistry();
    const out: ValidProjectEntry[] = [];
    const seenIds = new Set<string>();
    const seenRoots = new Set<string>();
    let activeIncluded = false;

    for (const project of this.registry?.projects ?? []) {
      if (seenIds.has(project.id)) continue;
      const store = this.getStoreForProject(project.id);
      if (!store) continue;
      const canonRoot = realOrCanonical(store.root);
      if (seenRoots.has(canonRoot)) continue;
      seenIds.add(project.id);
      seenRoots.add(canonRoot);
      const isActive = this.matchesActive(store);
      if (isActive) activeIncluded = true;
      out.push({ project, store, isActive });
    }

    if (!activeIncluded && this.active && isLiveStore(this.active)) {
      const synthetic = this.syntheticActiveProject();
      if (synthetic && !seenIds.has(synthetic.id)) {
        this.pool.set(synthetic.id, this.active);
        out.push({ project: synthetic, store: this.active, isActive: true });
      }
    }

    return out;
  }

  /** Evict a project's cached Store from the lazy StorePool. */
  invalidateProject(projectId: string): void {
    const existing = this.pool.get(projectId);
    if (existing) {
      realpathCache.delete(existing.root);
      realpathCache.delete(existing.projectRoot);
    }
    this.pool.delete(projectId);
  }

  /**
   * Switch: make projectPath the active project. A project linked to a store opens its store
   * folder; otherwise the project must have an in-repo .knowns/ directory. When the registry can
   * register and activate projects (the stores Registry), it is updated; a registry failure is
   * ignored, as in Go.
   */
  switch(projectPath: string): Store {
    const abs = resolve(projectPath);

    let next: Store | undefined;
    const linked = this.registry?.findStoreLinked(abs);
    if (this.registry && linked && this.registry.isValid(linked)) {
      next = new Store(this.registry.knowledgeRoot(linked), linked.path);
    }
    if (!next) {
      // The manager's registry was loaded at startup; a store link made since then is only in
      // the machine registry on disk.
      try {
        const loc = locateProjectAt(abs);
        // A store link or a git worktree keeps its knowledge outside <abs>/.knowns.
        if (loc.store || loc.worktree) next = new Store(loc.knowledgeRoot, loc.projectRoot);
      } catch {
        // fall through to the in-repo check
      }
    }
    if (!next) {
      const knDir = join(abs, ".knowns");
      if (!isDir(knDir)) throw new Error(`no .knowns/ directory at ${abs}`);
      next = Store.open(knDir);
    }

    // Update registry: add if new, then set active. Go ignores a registry failure here (Add now
    // returns an error for a project that is not registrable); the switch itself still succeeds.
    const reg = this.registry;
    let activeEntry: RegistryProject | undefined;
    if (reg?.add && reg.setActive) {
      try {
        const p = reg.add(abs);
        if (p) {
          activeEntry = p;
          try {
            reg.setActive(p.id);
          } catch {
            // best effort, like `_ = m.reg.SetActive(p.ID)`
          }
        }
      } catch {
        // best effort: a registry write failure must not abort the switch
      }
    }

    this.active = next;
    if (activeEntry) {
      this.pool.set(activeEntry.id, next);
    } else {
      const existing = reg?.projects.find((p) => samePath(p.path, abs));
      if (existing) this.pool.set(existing.id, next);
    }
    return next;
  }

  /** ActiveProjectRoot: the code repository root of the active store, or "". */
  activeProjectRoot(): string {
    return this.active?.projectRoot ?? "";
  }
}

export { loadMachineRegistry };

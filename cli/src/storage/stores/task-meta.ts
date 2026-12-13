// Fast metadata-only parser for task markdown files used by the multi-repo Hub index.
// Avoids PLAN/NOTES extraction, SHA-256 canonical hashing, and deepFreeze during cold scans.
import type { AcceptanceCriterion } from "../../models/task.ts";
import { extractAC, extractSection, splitFrontmatter } from "../core/util.ts";
import {
  asInt,
  asStr,
  asStrField,
  asStrList,
  parseIso,
  parseYamlMap,
  readOptionalTime,
  readTime,
} from "./internal.ts";

const SUMMARY_PREVIEW_CHARS = 140;

export interface ParsedTaskMeta {
  id: string;
  title: string;
  status: string;
  priority: string;
  assignee: string;
  labels: string[];
  parent: string;
  spec: string;
  fulfills: string[];
  order: number | null;
  timeSpent: number;
  createdAt: string;
  createdMs: number;
  updatedAt: string;
  updatedMs: number;
  completedAt: string | null;
  archivedAt: string | null;
  archived: boolean;
  acceptanceCriteria: AcceptanceCriterion[];
  descriptionPreview: string;
  searchBlob: string;
}

function unquoteSimple(raw: string): string | undefined {
  const s = raw.trim();
  if (s === "") return "";
  const first = s[0];
  if (first === "'") {
    if (s.length < 2 || !s.endsWith("'")) return undefined;
    return s.slice(1, -1).replaceAll("''", "'");
  }
  if (first === '"') {
    if (s.length < 2 || !s.endsWith('"')) return undefined;
    try {
      return JSON.parse(s) as string;
    } catch {
      return undefined;
    }
  }
  // Bail out to full YAML parser on flow collections, block scalars, anchors, or inline comments
  if (
    first === "[" ||
    first === "{" ||
    first === "|" ||
    first === ">" ||
    first === "&" ||
    first === "*" ||
    first === "!"
  ) {
    return undefined;
  }
  if (s.includes(" #") || s.includes("\t#")) return undefined;
  if (s === "null" || s === "~") return "";
  return s;
}

/**
 * Fast-path parser for standard Knowns task frontmatter (`key: scalar` and indented `- item` lists).
 * Returns undefined on any non-standard YAML construct so callers fall back to `Bun.YAML.parse`.
 */
function parseSimpleFrontmatter(yaml: string): Record<string, string | string[]> | undefined {
  const out: Record<string, string | string[]> = {};
  const lines = yaml.split(/\r?\n/);
  let currentListKey: string | undefined;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] as string;
    if (line === "" || line.trim() === "" || line.trimStart().startsWith("#")) continue;

    if (line.startsWith("  - ") || line.startsWith("- ")) {
      if (!currentListKey) return undefined;
      const itemRaw = line.startsWith("  - ") ? line.slice(4) : line.slice(2);
      const item = unquoteSimple(itemRaw);
      if (item === undefined) return undefined;
      const list = out[currentListKey];
      if (!Array.isArray(list)) return undefined;
      list.push(item);
      continue;
    }

    if (line[0] === " " || line[0] === "\t") {
      // Nested mapping or multiline scalar -> fall back to full YAML parser
      return undefined;
    }

    currentListKey = undefined;
    const colon = line.indexOf(":");
    if (colon <= 0) return undefined;
    const key = line.slice(0, colon).trim();
    const rest = line.slice(colon + 1).trim();

    if (rest === "[]") {
      out[key] = [];
      continue;
    }
    if (rest === "") {
      // Could be the start of a block list (`labels:\n  - foo`) or null
      const next = lines[i + 1];
      if (next !== undefined && (next.startsWith("  - ") || next.startsWith("- "))) {
        out[key] = [];
        currentListKey = key;
      } else {
        out[key] = "";
      }
      continue;
    }

    const val = unquoteSimple(rest);
    if (val === undefined) return undefined;
    out[key] = val;
  }

  return out;
}

function buildDescriptionPreview(description: string): string {
  if (description === "") return "";
  const flat = description.replace(/\s+/g, " ").trim();
  if (flat === "") return "";
  return flat.length > SUMMARY_PREVIEW_CHARS
    ? `${flat.slice(0, SUMMARY_PREVIEW_CHARS - 1)}…`
    : flat;
}

/**
 * Parses only the fields needed for Hub summaries, filtering, sorting, and card display.
 * Avoids parsing PLAN/NOTES and skips SHA-256 canonical hashing.
 */
export function parseTaskMetaContent(content: string, archived: boolean): ParsedTaskMeta {
  const { yaml, body } = splitFrontmatter(content);
  if (yaml === "") throw new Error("missing YAML frontmatter");

  const fast = parseSimpleFrontmatter(yaml);
  let id: string;
  let title: string;
  let status: string;
  let priority: string;
  let assignee: string;
  let labels: string[];
  let parent: string;
  let spec: string;
  let fulfills: string[];
  let order: number | null = null;
  let timeSpent: number;
  let createdAt: string;
  let updatedAt: string;
  let completedAt: string | null = null;
  let archivedAt: string | null = null;

  if (fast) {
    const str = (k: string): string => {
      const v = fast[k];
      return typeof v === "string" ? v : "";
    };
    const arr = (k: string): string[] => {
      const v = fast[k];
      return Array.isArray(v) ? v : [];
    };
    id = str("id");
    title = str("title");
    status = str("status");
    priority = str("priority");
    assignee = str("assignee");
    labels = arr("labels");
    parent = str("parent");
    spec = str("spec");
    fulfills = arr("fulfills");
    const orderRaw = str("order");
    if (orderRaw !== "") {
      const n = Number(orderRaw);
      if (Number.isInteger(n)) order = n;
    }
    const tsRaw = str("timeSpent");
    timeSpent = tsRaw !== "" && /^[+-]?\d+$/.test(tsRaw) ? Number(tsRaw) : 0;
    createdAt = readTime(str("createdAt"));
    updatedAt = readTime(str("updatedAt"));
    const comp = readOptionalTime(str("completedAt"), "completedAt");
    if (comp !== undefined) completedAt = comp;
    const arch = readOptionalTime(str("archivedAt"), "archivedAt");
    if (arch !== undefined) archivedAt = arch;
  } else {
    const fm = parseYamlMap(yaml);
    id = asStrField(fm, yaml, "id");
    title = asStrField(fm, yaml, "title");
    status = asStr(fm.status);
    priority = asStr(fm.priority);
    assignee = asStr(fm.assignee);
    labels = asStrList(fm.labels);
    parent = asStr(fm.parent);
    spec = asStr(fm.spec);
    fulfills = asStrList(fm.fulfills);
    if (fm.order !== undefined && fm.order !== null) order = asInt(fm.order);
    timeSpent = asInt(fm.timeSpent);
    createdAt = readTime(asStr(fm.createdAt));
    updatedAt = readTime(asStr(fm.updatedAt));
    const comp = readOptionalTime(asStr(fm.completedAt), "completedAt");
    if (comp !== undefined) completedAt = comp;
    const arch = readOptionalTime(asStr(fm.archivedAt), "archivedAt");
    if (arch !== undefined) archivedAt = arch;
  }

  const description = extractSection(body, "DESCRIPTION");
  const acceptanceCriteria = extractAC(body);
  const createdMs = parseIso(createdAt)?.ms ?? 0;
  const updatedMs = parseIso(updatedAt)?.ms ?? 0;

  const searchParts = [id, title, description, assignee, ...labels].filter((p) => p !== "");
  const searchBlob = searchParts.join("\n").toLowerCase();

  return {
    id,
    title,
    status,
    priority,
    assignee,
    labels,
    parent,
    spec,
    fulfills,
    order,
    timeSpent,
    createdAt,
    createdMs,
    updatedAt,
    updatedMs,
    completedAt,
    archivedAt,
    archived,
    acceptanceCriteria,
    descriptionPreview: buildDescriptionPreview(description),
    searchBlob,
  };
}

const TABLE_HEADER_RE = /^\s*\[(.+?)\]\s*(?:#.*)?$/;
const KNOWNS_SECTION_RE = /^\s*\[mcp_servers\.(?:knowns|"knowns")\]\s*(?:#.*)?$/;
const KNOWNS_OR_SUBTABLE_RE = /^\s*\[mcp_servers\.(?:knowns|"knowns")(?:\..+)?\]\s*(?:#.*)?$/;

/** Quotes a string as a TOML basic string literal. */
export function quoteTomlString(value: string): string {
  let out = '"';
  for (const ch of value) {
    const code = ch.codePointAt(0) as number;
    if (ch === '"') out += '\\"';
    else if (ch === "\\") out += "\\\\";
    else if (ch === "\n") out += "\\n";
    else if (ch === "\r") out += "\\r";
    else if (ch === "\t") out += "\\t";
    else if (code === 0x08) out += "\\b";
    else if (code === 0x0c) out += "\\f";
    else if (code < 0x20 || code === 0x7f) out += `\\u${code.toString(16).padStart(4, "0")}`;
    else out += ch;
  }
  return `${out}"`;
}

function unescapeTomlBasicString(raw: string): string {
  let out = "";
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i] as string;
    if (ch !== "\\" || i + 1 >= raw.length) {
      out += ch;
      continue;
    }
    const next = raw[i + 1] as string;
    i++;
    switch (next) {
      case "\\":
        out += "\\";
        break;
      case '"':
        out += '"';
        break;
      case "n":
        out += "\n";
        break;
      case "r":
        out += "\r";
        break;
      case "t":
        out += "\t";
        break;
      case "b":
        out += "\b";
        break;
      case "f":
        out += "\f";
        break;
      default:
        out += next;
    }
  }
  return out;
}

/**
 * Extracts the `command` value from `[mcp_servers.knowns]` in a Codex `config.toml`,
 * or `undefined` when the section or command key is not present.
 */
export function readCodexMcpCommand(toml: string): string | undefined {
  const lines = toml.split(/\r?\n/);
  let inKnowns = false;
  for (const line of lines) {
    if (KNOWNS_SECTION_RE.test(line)) {
      inKnowns = true;
      continue;
    }
    if (inKnowns && TABLE_HEADER_RE.test(line)) {
      break;
    }
    if (!inKnowns) continue;
    const m = /^\s*command\s*=\s*(?:"((?:[^"\\]|\\.)*)"|'([^']*)')\s*(?:#.*)?$/.exec(line);
    if (m) {
      return m[1] !== undefined ? unescapeTomlBasicString(m[1]) : m[2];
    }
  }
  return undefined;
}

/**
 * Upserts `[mcp_servers.knowns]` in a Codex `config.toml` while preserving all
 * unrelated sections, sibling `[mcp_servers.*]` tables, top-level keys, and comments.
 */
export function upsertCodexMcpServer(
  toml: string,
  command: string,
  args: readonly string[],
): string {
  const newSection = [
    "[mcp_servers.knowns]",
    `command = ${quoteTomlString(command)}`,
    `args = [${args.map(quoteTomlString).join(", ")}]`,
  ];

  const trimmed = toml.trim();
  if (trimmed === "") {
    return `${newSection.join("\n")}\n`;
  }

  const lines = toml.split(/\r?\n/);
  // Drop a single trailing empty element produced by a final newline so line slicing stays exact.
  if (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }

  let sectionStart = -1;
  let sectionEnd = lines.length;
  for (let i = 0; i < lines.length; i++) {
    if (KNOWNS_SECTION_RE.test(lines[i] as string)) {
      sectionStart = i;
      for (let j = i + 1; j < lines.length; j++) {
        if (TABLE_HEADER_RE.test(lines[j] as string)) {
          sectionEnd = j;
          break;
        }
      }
      break;
    }
  }

  if (sectionStart === -1) {
    while (lines.length > 0 && (lines[lines.length - 1] as string).trim() === "") {
      lines.pop();
    }
    return `${[...lines, "", ...newSection].join("\n")}\n`;
  }

  const before = lines.slice(0, sectionStart);
  const after = lines.slice(sectionEnd);
  const combined =
    after.length > 0 ? [...before, ...newSection, "", ...after] : [...before, ...newSection];

  return `${combined.join("\n")}\n`;
}

/**
 * Removes `[mcp_servers.knowns]` (and any `[mcp_servers.knowns.*]` subtables) from a
 * Codex `config.toml`, leaving all other sections and sibling MCP servers intact.
 */
export function removeCodexMcpServer(toml: string): { content: string; removed: boolean } {
  if (toml.trim() === "") {
    return { content: toml, removed: false };
  }

  const lines = toml.split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }

  const kept: string[] = [];
  let skipping = false;
  let removed = false;

  for (const line of lines) {
    if (KNOWNS_OR_SUBTABLE_RE.test(line)) {
      skipping = true;
      removed = true;
      continue;
    }
    if (skipping && TABLE_HEADER_RE.test(line)) {
      skipping = false;
    }
    if (!skipping) {
      kept.push(line);
    }
  }

  if (!removed) {
    return { content: toml, removed: false };
  }

  // Collapse runs of >1 consecutive blank lines and trim leading/trailing blank lines.
  const normalized: string[] = [];
  let prevBlank = true;
  for (const line of kept) {
    const isBlank = line.trim() === "";
    if (isBlank && prevBlank) continue;
    normalized.push(line);
    prevBlank = isBlank;
  }
  while (normalized.length > 0 && (normalized[normalized.length - 1] as string).trim() === "") {
    normalized.pop();
  }

  return {
    content: normalized.length > 0 ? `${normalized.join("\n")}\n` : "",
    removed: true,
  };
}

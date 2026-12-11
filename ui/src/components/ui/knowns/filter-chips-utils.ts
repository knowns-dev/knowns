/**
 * Filter Chips: the value shape and the pure helpers, with no React.
 *
 * Two values live here. `FilterValue` is the original record of field id to chosen option values and keeps working:
 * it means every field "is any of" its values, with match all. `FilterQuery` is the opt-in shape that can say more:
 * an operator per field, bounds, a relative window and match all or match any. The same query also prints as one
 * short text (`q` in the URL, a search box, an agent), and the text parses back into the same query in field order,
 * so a link is stable.
 *
 * Everything is pure: nothing here reads the clock, the DOM or URLSearchParams state, so `last 7 days` stays
 * relative to whoever filters, not to whoever saved the link.
 */

export type FilterFieldType = "enum" | "multi" | "ordinal" | "date" | "number" | "boolean";

export type FilterOp =
  /** enum, ordinal. One value reads "is" in the UI. */
  | "any_of"
  | "none_of"
  /** multi (sets like labels). */
  | "has_any"
  | "has_all"
  | "has_none"
  /** number (eq, gte, lte, between); ordinal (gte, lte). */
  | "eq"
  | "gte"
  | "lte"
  | "between"
  /** date. before and after are exclusive of the given day, between is inclusive. */
  | "before"
  | "after"
  | "last"
  /** date, or any field that sets nullable. */
  | "empty"
  | "not_empty"
  /** boolean. */
  | "is";

export interface FilterCondition {
  field: string;
  op: FilterOp;
  /** Option ids for any_of / none_of / has_any / has_all / has_none / is, the number for eq. */
  values?: string[];
  /** Lower bound: gte, after, between. ISO date (YYYY-MM-DD) for dates, a decimal string for numbers, an option id for ordinal. */
  from?: string;
  /** Upper bound: lte, before, between. Same encoding as from. */
  to?: string;
  /** For last: how many units back. */
  n?: number;
  unit?: "day" | "week";
}

export interface FilterQuery {
  match: "all" | "any";
  conditions: FilterCondition[];
}

/** The original value: field id to chosen option values. Means "is any of" per field, with match all. */
export type FilterValue = Record<string, string[]>;

export type FilterInput = FilterValue | FilterQuery;

/** Just enough of a field for the helpers: the component's FilterField adds icons, avatars and a plural. */
export interface FilterFieldLike {
  id: string;
  label: string;
  type?: FilterFieldType;
  options?: { value: string; label: string }[];
  /** Limit the operator menu. Default: every operator of the type, plus empty / not empty when `nullable`. */
  ops?: FilterOp[];
  /** Adds empty / not empty to any type. */
  nullable?: boolean;
}

/* ── Type and operator tables ── */

export const OPS_BY_TYPE: Record<FilterFieldType, FilterOp[]> = {
  enum: ["any_of", "none_of"],
  multi: ["has_any", "has_all", "has_none"],
  ordinal: ["any_of", "none_of", "gte", "lte"],
  date: ["last", "before", "after", "between", "empty", "not_empty"],
  number: ["eq", "gte", "lte", "between"],
  boolean: ["is"],
};

/** One order for every operator, so a printed query is the same text for the same filter. */
export const OP_ORDER: FilterOp[] = ["any_of", "none_of", "has_any", "has_all", "has_none", "is", "eq", "gte", "lte", "before", "after", "between", "last", "empty", "not_empty"];

/** Operators that carry a list of values (option ids). */
export const VALUE_OPS: FilterOp[] = ["any_of", "none_of", "has_any", "has_all", "has_none", "is"];
/** Operators that carry a `from` bound. */
export const FROM_OPS: FilterOp[] = ["eq", "gte", "before", "after", "between"];
/** Operators that carry a `to` bound. */
export const TO_OPS: FilterOp[] = ["lte", "before", "between"];

export function fieldType(field: FilterFieldLike): FilterFieldType {
  return field.type ?? "enum";
}

/** The operators this field offers: its `ops` when set, else every operator of its type; `nullable` adds the empty pair. */
export function opsFor(field: FilterFieldLike): FilterOp[] {
  const base = field.ops?.length ? [...field.ops] : [...OPS_BY_TYPE[fieldType(field)]];
  if (field.nullable) for (const op of ["empty", "not_empty"] as const) if (!base.includes(op)) base.push(op);
  return base;
}

export function supports(field: FilterFieldLike, op: FilterOp): boolean {
  return opsFor(field).includes(op);
}

/** The operator a field starts with: enum any_of, multi has_any, ordinal any_of, date last (7 days), number gte, boolean is. */
export function defaultOp(field: FilterFieldLike): FilterOp {
  const ops = opsFor(field);
  const wanted: FilterOp = fieldType(field) === "multi" ? "has_any" : fieldType(field) === "date" ? "last" : fieldType(field) === "number" ? "gte" : fieldType(field) === "boolean" ? "is" : "any_of";
  return ops.includes(wanted) ? wanted : ops[0]!;
}

/** True when the operator negates what it names (one value prints "is not", several "is none of"). */
export function isNegative(op: FilterOp): boolean {
  return op === "none_of" || op === "has_none";
}

const OP_LABEL: Record<FilterOp, [one: string, many: string]> = {
  any_of: ["is", "is any of"],
  none_of: ["is not", "is none of"],
  has_any: ["has", "has any of"],
  has_all: ["has all of", "has all of"],
  has_none: ["does not have", "has none of"],
  is: ["is", "is"],
  eq: ["is", "is"],
  gte: ["at least", "at least"],
  lte: ["at most", "at most"],
  before: ["before", "before"],
  after: ["after", "after"],
  between: ["between", "between"],
  last: ["in the last", "in the last"],
  empty: ["is empty", "is empty"],
  not_empty: ["is not empty", "is not empty"],
};

/** What the chip calls the operator. `count` picks the singular word for a value list (one value reads "is"). */
export function opLabel(op: FilterOp, count?: number): string {
  const [one, many] = OP_LABEL[op] ?? ["is", "is"];
  return count !== undefined && count > 1 ? many : one;
}

/* ── Conditions ── */

const has = <T,>(list: T[] | undefined, item: T) => Boolean(list?.includes(item));

/** The options a field knows, so a stale id from an old link can be dropped. */
function optionIds(field: FilterFieldLike): Set<string> | null {
  const options = field.options ?? [];
  return options.length ? new Set(options.map((o) => o.value)) : null;
}

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
const DECIMAL = /^-?\d+(?:\.\d+)?$/;

/** A real calendar day written as YYYY-MM-DD (2026-02-30 fails). */
export function isIsoDay(value: string): boolean {
  if (!ISO_DAY.test(value)) return false;
  const [y, m, d] = value.split("-").map(Number);
  const date = new Date(Date.UTC(y!, m! - 1, d!));
  return date.getUTCFullYear() === y && date.getUTCMonth() === m! - 1 && date.getUTCDate() === d;
}

/** True when a condition has everything its operator needs to filter something. */
export function isComplete(field: FilterFieldLike, cond: FilterCondition): boolean {
  if (cond.field !== field.id || !supports(field, cond.op)) return false;
  switch (cond.op) {
    case "any_of":
    case "none_of":
    case "has_any":
    case "has_all":
    case "has_none":
    case "is": {
      const values = cond.values ?? [];
      if (!values.length) return false;
      const known = optionIds(field);
      return known ? values.every((v) => known.has(v)) : true;
    }
    case "eq":
      return isValidBound(field, cond.op, cond.from);
    case "gte":
    case "after":
      return isValidBound(field, cond.op, cond.from);
    case "lte":
    case "before":
      return isValidBound(field, cond.op, cond.to);
    case "between":
      return isValidBound(field, cond.op, cond.from) && isValidBound(field, cond.op, cond.to);
    case "last":
      return typeof cond.n === "number" && Number.isFinite(cond.n) && cond.n > 0 && (cond.unit === "day" || cond.unit === "week");
    case "empty":
    case "not_empty":
      return true;
    default:
      return false;
  }
}

/** A bound is valid for its field: a decimal for a number, an ISO day for a date, a known option id for an ordinal. */
export function isValidBound(field: FilterFieldLike, op: FilterOp, bound: string | undefined): boolean {
  if (!bound) return false;
  const type = fieldType(field);
  if (op === "eq" || type === "number") return DECIMAL.test(bound);
  if (type === "date") return isIsoDay(bound);
  if (type === "ordinal") return Boolean(optionIds(field)?.has(bound));
  return Boolean(bound);
}

function normalise(field: FilterFieldLike, cond: FilterCondition): FilterCondition {
  const out: FilterCondition = { field: field.id, op: cond.op };
  if (has(VALUE_OPS, cond.op)) {
    const values = (cond.values ?? []).filter((v) => v !== "");
    const known = optionIds(field);
    out.values = known ? values.filter((v) => known.has(v)) : values;
  }
  if (has(FROM_OPS, cond.op) && cond.from) out.from = cond.from.trim();
  if (has(TO_OPS, cond.op) && cond.to) out.to = cond.to.trim();
  if (cond.op === "last") {
    out.n = typeof cond.n === "number" && cond.n > 0 ? Math.floor(cond.n) : 7;
    out.unit = cond.unit === "week" ? "week" : "day";
  }
  return out;
}

/** True when the value is the newer query shape rather than the original record. */
export function isFilterQuery(input: FilterInput | null | undefined): input is FilterQuery {
  return Boolean(input) && typeof input === "object" && Array.isArray((input as FilterQuery).conditions) && !Array.isArray(input);
}

/**
 * The query with everything unusable removed: fields the app no longer has, operators the field does not offer,
 * option ids it no longer knows, incomplete conditions and a repeat of a field and operator. Order is the fields
 * array (`fields` order, then operator order), so the same filter is always the same query.
 */
export function cleanQuery(fields: FilterFieldLike[], query: FilterQuery): FilterQuery {
  const byId = new Map(fields.map((f) => [f.id, f]));
  const seen = new Set<string>();
  const conditions: FilterCondition[] = [];
  for (const raw of query.conditions ?? []) {
    const field = byId.get(raw.field);
    if (!field) continue;
    const cond = normalise(field, raw);
    if (!isComplete(field, cond)) continue;
    const key = `${cond.field}|${cond.op}`;
    if (seen.has(key)) continue;
    seen.add(key);
    conditions.push(cond);
  }
  const fieldRank = new Map(fields.map((f, i) => [f.id, i]));
  const opRank = (field: FilterFieldLike, op: FilterOp) => {
    const list = opsFor(field);
    const i = list.indexOf(op);
    return i === -1 ? OP_ORDER.indexOf(op) : i;
  };
  conditions.sort((a, b) => {
    const fa = fieldRank.get(a.field) ?? 0;
    const fb = fieldRank.get(b.field) ?? 0;
    if (fa !== fb) return fa - fb;
    const f = byId.get(a.field)!;
    return opRank(f, a.op) - opRank(f, b.op);
  });
  return { match: query.match === "any" ? "any" : "all", conditions };
}

/** The value a field starts with when its chip is opened: the default operator and, for dates and numbers, no bound yet. */
export function newCondition(field: FilterFieldLike): FilterCondition {
  const op = defaultOp(field);
  const cond: FilterCondition = { field: field.id, op };
  if (op === "last") {
    cond.n = 7;
    cond.unit = "day";
  }
  return cond;
}

/**
 * The original record as a query: every field in order, with any_of for enum and ordinal, has_any for multi, is for
 * boolean and the field's default operator for anything else. Values the options do not know are dropped.
 */
export function toQuery(fields: FilterFieldLike[], input: FilterInput): FilterQuery {
  if (isFilterQuery(input)) return cleanQuery(fields, input);
  const conditions: FilterCondition[] = [];
  for (const field of fields) {
    const type = fieldType(field);
    const values = (input[field.id] ?? []).filter((v) => v !== "");
    if (!values.length) continue;
    if (type === "enum" || type === "ordinal") conditions.push({ field: field.id, op: "any_of", values });
    else if (type === "multi") conditions.push({ field: field.id, op: "has_any", values });
    else if (type === "boolean") conditions.push({ field: field.id, op: "is", values });
    else if (type === "number") conditions.push({ field: field.id, op: "eq", from: values[0] });
    else conditions.push({ field: field.id, op: "after", from: values[0] });
  }
  return cleanQuery(fields, { match: "all", conditions });
}

/**
 * The original record for a query, or null when the query says something a record cannot: match any, a negation, a
 * bound, a relative window or an empty check. A record is a list of values per field with match all, so only
 * any_of, has_any, is and eq fit.
 */
export function toLegacy(query: FilterQuery): FilterValue | null {
  if (query.match === "any") return null;
  const out: FilterValue = {};
  for (const cond of query.conditions) {
    if (out[cond.field]) return null;
    if (cond.op === "eq") {
      if (!cond.from) return null;
      out[cond.field] = [cond.from];
      continue;
    }
    if (cond.op !== "any_of" && cond.op !== "has_any" && cond.op !== "is") return null;
    if (!cond.values?.length) return null;
    out[cond.field] = [...cond.values];
  }
  return out;
}

/* ── Text ── */

const needsQuote = (value: string) => value === "" || /[\s,+"=<>&]/.test(value) || value.startsWith("-");

/** A value as the query text carries it: bare when it can be, in double quotes when it has a space or a comma. */
export function quoteValue(value: string): string {
  return needsQuote(value) ? `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"` : value;
}

function unquoteValue(raw: string): string {
  const t = raw.trim();
  if (t.length >= 2 && t.startsWith('"') && t.endsWith('"')) return t.slice(1, -1).replace(/\\(["\\])/g, "$1");
  return t;
}

/** Split on `sep` (one character or a run such as "..") outside double quotes. */
function splitOutside(text: string, sep: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === '"') {
      quoted = !quoted;
      cur += ch;
      continue;
    }
    if (!quoted && text.startsWith(sep, i)) {
      out.push(cur);
      cur = "";
      i += sep.length - 1;
      continue;
    }
    cur += ch;
  }
  out.push(cur);
  return out;
}

/** Whitespace-separated tokens, with a quoted run kept inside its token. */
function tokenize(text: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quoted = false;
  for (const ch of text) {
    if (ch === '"') {
      quoted = !quoted;
      cur += ch;
      continue;
    }
    if (!quoted && /\s/.test(ch)) {
      if (cur) out.push(cur);
      cur = "";
      continue;
    }
    cur += ch;
  }
  if (cur) out.push(cur);
  return out;
}

function labelOf(field: FilterFieldLike, value: string): string {
  return field.options?.find((o) => o.value === value)?.label ?? value;
}

/** The values part of a chip: the option's label for one, "2 labels" for several (via the field's plural). */
export function valuesText(field: FilterFieldLike & { plural?: string }, values: string[]): string {
  if (values.length === 0) return "";
  if (values.length === 1) return labelOf(field, values[0]!);
  return `${values.length} ${field.plural ?? "selected"}`;
}

const UNIT_LABEL = { day: ["day", "days"], week: ["week", "weeks"] } as const;

/** What the chip says after the operator. Empty for empty / not empty. */
export function conditionValueText(field: FilterFieldLike & { plural?: string }, cond: FilterCondition): string {
  switch (cond.op) {
    case "any_of":
    case "none_of":
    case "has_any":
    case "has_all":
    case "has_none":
      return valuesText(field, cond.values ?? []);
    case "is": {
      const values = cond.values ?? [];
      if (field.options?.length) return valuesText(field, values);
      return values.map((v) => (v === "false" ? "No" : "Yes")).join(", ");
    }
    case "eq":
      return cond.from ?? "";
    case "gte":
    case "after":
      return labelOf(field, cond.from ?? "");
    case "lte":
    case "before":
      return labelOf(field, cond.to ?? "");
    case "between":
      return `${labelOf(field, cond.from ?? "")} and ${labelOf(field, cond.to ?? "")}`;
    case "last": {
      const n = cond.n ?? 7;
      const [one, many] = UNIT_LABEL[cond.unit === "week" ? "week" : "day"];
      return `${n} ${n === 1 ? one : many}`;
    }
    default:
      return "";
  }
}

/** The chip text: "Field · operator · values", with no trailing separator for an empty check. */
export function conditionLabel(field: FilterFieldLike & { plural?: string }, cond: FilterCondition): string {
  const op = opLabel(cond.op, (cond.values ?? []).length);
  const value = conditionValueText(field, cond);
  return value ? `${field.label} · ${op} · ${value}` : `${field.label} · ${op}`;
}

/**
 * The query as one short text, in the same order as `fields`: `label:be,ai priority>=high updated>7d -status:done`.
 * Match any comes first as `match:any`; match all is the default and is not printed. An empty query prints "".
 */
export function printFilter(query: FilterQuery, fields: FilterFieldLike[]): string {
  const byId = new Map(fields.map((f) => [f.id, f]));
  const tokens: string[] = [];
  if (query.match === "any") tokens.push("match:any");
  const ordered = [...query.conditions].sort((a, b) => {
    const fa = fields.findIndex((f) => f.id === a.field);
    const fb = fields.findIndex((f) => f.id === b.field);
    if (fa !== fb) return fa - fb;
    return OP_ORDER.indexOf(a.op) - OP_ORDER.indexOf(b.op);
  });
  for (const cond of ordered) {
    if (!byId.has(cond.field)) continue;
    const token = printCondition(cond);
    if (token) tokens.push(token);
  }
  return tokens.join(" ");
}

function printCondition(cond: FilterCondition): string {
  const values = () => (cond.values ?? []).map(quoteValue).join(",");
  switch (cond.op) {
    case "any_of":
      return `${cond.field}:${values()}`;
    case "none_of":
    case "has_none":
      return `-${cond.field}:${values()}`;
    case "has_any":
      return `${cond.field}:${values()}`;
    case "has_all":
      return `${cond.field}:${(cond.values ?? []).map(quoteValue).join("+")}`;
    case "is":
      return `${cond.field}:${cond.values?.[0] === "false" ? "no" : "yes"}`;
    case "eq":
      return `${cond.field}=${quoteValue(cond.from ?? "")}`;
    case "gte":
      return `${cond.field}>=${quoteValue(cond.from ?? "")}`;
    case "lte":
      return `${cond.field}<=${quoteValue(cond.to ?? "")}`;
    case "after":
      return `${cond.field}>${quoteValue(cond.from ?? "")}`;
    case "before":
      return `${cond.field}<${quoteValue(cond.to ?? "")}`;
    case "between":
      return `${cond.field}:${quoteValue(cond.from ?? "")}..${quoteValue(cond.to ?? "")}`;
    case "last":
      return `${cond.field}>${cond.n ?? 7}${cond.unit === "week" ? "w" : "d"}`;
    case "empty":
      return `no:${cond.field}`;
    case "not_empty":
      return `has:${cond.field}`;
    default:
      return "";
  }
}

export interface FilterParseError {
  token: string;
  message: string;
}

const COMPARATORS = [">=", "<=", ">", "<", "=", ":"] as const;
type Comparator = (typeof COMPARATORS)[number];

/** Where the operator starts in a token, or null when the token has none. */
function splitComparator(token: string): { field: string; op: Comparator; rest: string } | null {
  for (let i = 1; i < token.length; i++) {
    for (const candidate of COMPARATORS) {
      if (token.startsWith(candidate, i)) return { field: token.slice(0, i), op: candidate, rest: token.slice(i + candidate.length) };
    }
  }
  return null;
}

const TRUE_WORDS = new Set(["true", "yes", "1", "on"]);
const FALSE_WORDS = new Set(["false", "no", "0", "off"]);

/**
 * The query the text says, plus the tokens that could not be read. Nothing throws: an unknown field, a value its
 * options do not have or a comparison its type cannot make becomes an error and is dropped, so a pasted line always
 * gives a usable filter. `printFilter(parseFilter(text, fields).query, fields)` is stable.
 */
export function parseFilter(text: string, fields: FilterFieldLike[]): { query: FilterQuery; errors: FilterParseError[] } {
  const byId = new Map(fields.map((f) => [f.id, f]));
  const errors: FilterParseError[] = [];
  let match: "all" | "any" = "all";
  const conditions: FilterCondition[] = [];
  const fail = (token: string, message: string) => errors.push({ token, message });

  for (const token of tokenize(text)) {
    if (/^match\s*:\s*any$/i.test(token)) {
      match = "any";
      continue;
    }
    if (/^match\s*:\s*all$/i.test(token)) {
      match = "all";
      continue;
    }
    const preset = token.match(/^(has|no)\s*:\s*(.+)$/i);
    if (preset) {
      const field = byId.get(preset[2]!.trim());
      const wanted: FilterOp = preset[1]!.toLowerCase() === "has" ? "not_empty" : "empty";
      if (!field) fail(token, `unknown field "${preset[2]!.trim()}"`);
      else if (!supports(field, wanted)) fail(token, `${field.label} does not offer ${wanted === "empty" ? "empty" : "not empty"}; set nullable on the field`);
      else conditions.push({ field: field.id, op: wanted });
      continue;
    }
    const negated = token.startsWith("-");
    const body = negated ? token.slice(1) : token;
    if (!body) {
      fail(token, "empty condition");
      continue;
    }
    const parts = splitComparator(body);
    if (!parts) {
      fail(token, "expected field:value, field>=value, has:field or match:any");
      continue;
    }
    const field = byId.get(parts.field);
    if (!field) {
      fail(token, `unknown field "${parts.field}"`);
      continue;
    }
    const parsed = parseCondition(field, parts.op, parts.rest, negated);
    if ("message" in parsed) {
      fail(token, parsed.message);
      continue;
    }
    if (!isComplete(field, parsed)) {
      fail(token, `invalid value for ${field.label}`);
      continue;
    }
    conditions.push(parsed);
  }

  return { query: cleanQuery(fields, { match, conditions }), errors };
}

function parseCondition(field: FilterFieldLike, comparator: Comparator, rest: string, negated: boolean): FilterCondition | { message: string } {
  const type = fieldType(field);
  const raw = rest.trim();
  const valueList = () => splitOutside(raw, ",").map(unquoteValue).filter((v) => v !== "");
  const single = () => unquoteValue(raw);
  const unavailable = (op: FilterOp) => ({ message: `${field.label} does not offer ${op}` });
  const checkValues = (values: string[]) => {
    const known = optionIds(field);
    const unknown = known ? values.filter((v) => !known.has(v)) : [];
    return unknown.length ? { message: `${field.label} has no value ${unknown.map((v) => `"${v}"`).join(", ")}` } : null;
  };

  if (comparator === ":") {
    if (raw === "") return { message: "missing value" };
    if (type === "boolean") {
      const word = single().toLowerCase();
      const values = TRUE_WORDS.has(word) ? ["true"] : FALSE_WORDS.has(word) ? ["false"] : null;
      if (!values) return { message: `expected yes or no for ${field.label}` };
      return { field: field.id, op: "is", values };
    }
    if (type === "number" || type === "date") {
      const range = splitOutside(raw, "..");
      if (range.length === 2) {
        if (!supports(field, "between")) return unavailable("between");
        return { field: field.id, op: "between", from: unquoteValue(range[0]!), to: unquoteValue(range[1]!) };
      }
      if (type === "number") {
        if (!supports(field, "eq")) return unavailable("eq");
        return { field: field.id, op: "eq", from: single() };
      }
      if (!supports(field, "between")) return unavailable("between");
      return { field: field.id, op: "between", from: single(), to: single() };
    }
    if (raw.includes("+") && type === "multi") {
      if (!supports(field, "has_all")) return unavailable("has_all");
      const all = splitOutside(raw, "+").map(unquoteValue).filter((v) => v !== "");
      const bad = checkValues(all);
      return bad ?? { field: field.id, op: "has_all", values: all };
    }
    const values = valueList();
    const bad = checkValues(values);
    if (bad) return bad;
    if (negated) {
      if (type === "multi") return supports(field, "has_none") ? { field: field.id, op: "has_none", values } : unavailable("has_none");
      return supports(field, "none_of") ? { field: field.id, op: "none_of", values } : unavailable("none_of");
    }
    return supports(field, "any_of") || type === "multi" ? { field: field.id, op: type === "multi" ? "has_any" : "any_of", values } : unavailable("any_of");
  }

  if (raw === "") return { message: "missing value" };

  if (type === "date" && (comparator === ">" || comparator === ">=")) {
    const last = single().match(/^(\d+)\s*([dw])$/i);
    if (last) {
      if (!supports(field, "last")) return unavailable("last");
      return { field: field.id, op: "last", n: Number(last[1]), unit: last[2]!.toLowerCase() === "w" ? "week" : "day" };
    }
    if (!supports(field, "after")) return unavailable("after");
    return { field: field.id, op: "after", from: single() };
  }
  if (comparator === "<" || comparator === "<=") {
    const op: FilterOp = type === "date" ? "before" : "lte";
    if (!supports(field, op)) return unavailable(op);
    return { field: field.id, op, to: single() };
  }
  // ">", ">=" and "=" on a number or an ordinal.
  if (comparator === "=") {
    if (type === "date") {
      if (!supports(field, "between")) return unavailable("between");
      return { field: field.id, op: "between", from: single(), to: single() };
    }
    if (type === "ordinal") {
      if (!supports(field, "any_of")) return unavailable("any_of");
      const list = valueList();
      const bad = checkValues(list);
      return bad ?? { field: field.id, op: "any_of", values: list };
    }
    if (!supports(field, "eq")) return unavailable("eq");
    return { field: field.id, op: "eq", from: single() };
  }
  if (!supports(field, "gte")) return unavailable("gte");
  return { field: field.id, op: "gte", from: single() };
}

/* ── URL ── */

/**
 * The query a URL carries. `q` holds the printed text. Without it, the old form still reads: `?status=in-progress`
 * becomes the record it always meant (match all, is any of). Other params are left alone.
 */
export function readFilterParams(params: URLSearchParams, fields: FilterFieldLike[], key = "q"): FilterQuery {
  const text = params.get(key);
  if (text !== null && text !== "") return parseFilter(text, fields).query;
  const legacy: FilterValue = {};
  for (const field of fields) {
    const raw = params.get(field.id);
    if (!raw) continue;
    legacy[field.id] = raw.split(",").map((v) => v.trim()).filter(Boolean);
  }
  return toQuery(fields, legacy);
}

/**
 * A copy of the params with the query written. The text is the whole filter, so the old per-field params are
 * removed; an empty query deletes the key instead of leaving a stray `q=`.
 */
export function writeFilterParams(params: URLSearchParams, query: FilterQuery, fields: FilterFieldLike[], key = "q"): URLSearchParams {
  const next = new URLSearchParams(params);
  for (const field of fields) next.delete(field.id);
  const text = printFilter(cleanQuery(fields, query), fields);
  if (text) next.set(key, text);
  else next.delete(key);
  return next;
}

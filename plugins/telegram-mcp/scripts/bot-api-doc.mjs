// Extracts the pinned Telegram Bot API snapshot from the official reference
// page. The snapshot is the only generator input that is committed, so this
// parser runs only when a maintainer refreshes the document.

import { createHash } from "node:crypto";

export const BOT_API_URL = "https://core.telegram.org/bots/api";
export const SNAPSHOT_SCHEMA_VERSION = 1;

const SECTION = '<h3><a class="anchor" name="';
const HEADING = /<h4><a class="anchor" name="([^"]+)"[^>]*><i class="anchor-icon"><\/i><\/a>([^<]*)<\/h4>/g;
const METHOD_HEADER = "Parameter,Type,Required,Description";
const TYPE_HEADER = "Field,Type,Description";

const ENTITIES = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'", "&nbsp;": " " };

export function plainText(fragment) {
  return fragment
    .replace(/<[^>]+>/g, "")
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
    .replace(/&(?:amp|lt|gt|quot|#39|nbsp);/g, (entity) => ENTITIES[entity])
    .replace(/\s+/g, " ")
    .trim();
}

function sectionStart(html, name) {
  const start = html.indexOf(`${SECTION}${name}"`);
  if (start < 0) throw new Error(`The Bot API page has no "${name}" section.`);
  return start;
}

/** Splits a document region into `<h4>` blocks: [anchor, title, body]. */
function blocks(region) {
  const found = [];
  HEADING.lastIndex = 0;
  let match = HEADING.exec(region);
  while (match) {
    const next = HEADING.exec(region);
    found.push([match[1], match[2].trim(), region.slice(match.index + match[0].length, next ? next.index : region.length)]);
    match = next;
  }
  return found;
}

/** Reads the first table whose header row is exactly `header`; rows become arrays of cell text. */
function table(body, header, cells) {
  const found = body.match(/<table[^>]*>[\s\S]*?<\/table>/);
  if (!found) return [];
  const columns = [...found[0].matchAll(/<th>([^<]*)<\/th>/g)].map((cell) => plainText(cell[1]));
  if (columns.join(",") !== header) return [];
  const pattern = new RegExp(`<tr>\\s*${"<td>([\\s\\S]*?)</td>\\s*".repeat(cells)}</tr>`, "g");
  return [...found[0].matchAll(pattern)].map((row) => row.slice(1).map(plainText));
}

function botApiVersion(html) {
  const region = html.slice(sectionStart(html, "recent-changes"));
  const match = region.match(/<strong>Bot API (\d+\.\d+)<\/strong>/);
  if (!match) throw new Error("The Bot API page does not declare a Bot API version.");
  return match[1];
}

function methodParameters(body) {
  const rows = table(body, METHOD_HEADER, 4);
  return rows.map(([name, type, required, description]) => {
    if (!/^[a-z0-9_]+$/.test(name) || !type) throw new Error(`Invalid method parameter "${name}".`);
    return { name, type, required: required === "Yes", description };
  });
}

function extractMethods(html) {
  const methods = {};
  const regions = [
    html.slice(sectionStart(html, "getting-updates"), sectionStart(html, "available-types")),
    html.slice(sectionStart(html, "available-methods")),
  ];
  for (const [anchor, name, body] of blocks(regions.join("\n"))) {
    // Descriptive headings inside the method sections carry other anchors.
    if (anchor !== name.toLowerCase() || !/^[a-z][A-Za-z0-9]*$/.test(name)) continue;
    const description = plainText((body.match(/^\s*<p>([\s\S]*?)<\/p>/) || [])[1] ?? "");
    if (!description) throw new Error(`Method ${name} has no description.`);
    methods[name] = { description, parameters: methodParameters(body) };
  }
  if (!methods.sendMessage) throw new Error("The Bot API page does not look like the official method reference.");
  return methods;
}

function extractTypes(html) {
  const types = {};
  const start = sectionStart(html, "available-types");
  const region = html.slice(start, sectionStart(html, "available-methods"));
  for (const [anchor, name, body] of blocks(region)) {
    if (anchor !== name.toLowerCase() || !/^[A-Z][A-Za-z0-9]*$/.test(name)) continue;
    const fields = table(body, TYPE_HEADER, 3).map(([field, type, description]) => {
      if (!/^[a-z0-9_]+$/.test(field) || !type) throw new Error(`Invalid ${name} field "${field}".`);
      // Object fields mark optional access in prose; required fields have no such prefix.
      return { name: field, type, optional: description.startsWith("Optional.") };
    });
    // Union types and conceptual sections (InputFile, Sending files) have no field table.
    if (fields.length) types[name] = { fields };
  }
  return types;
}

export function parseBotApiPage(html) {
  return {
    schemaVersion: SNAPSHOT_SCHEMA_VERSION,
    source: { url: BOT_API_URL, botApiVersion: botApiVersion(html) },
    types: extractTypes(html),
    methods: extractMethods(html),
  };
}

function sorted(value) {
  if (Array.isArray(value)) return value.map(sorted);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, sorted(value[key])]));
  }
  return value;
}

/**
 * Pretty-prints nested structure with stable key order while keeping flat objects on
 * one line, so every parameter or field of the snapshot is a single reviewable line.
 */
function render(value, indent = "") {
  const flat = value !== null && typeof value === "object" && !Array.isArray(value)
    && Object.values(value).every((entry) => entry === null || typeof entry !== "object");
  if (flat) return JSON.stringify(value);
  if (Array.isArray(value)) {
    if (value.length === 0) return "[]";
    const items = value.map((item) => `${indent}  ${render(item, `${indent}  `)}`);
    return `[\n${items.join(",\n")}\n${indent}]`;
  }
  if (value && typeof value === "object") {
    const entries = Object.entries(value).map(([key, entry]) => `${indent}  ${JSON.stringify(key)}: ${render(entry, `${indent}  `)}`);
    return `{\n${entries.join(",\n")}\n${indent}}`;
  }
  return JSON.stringify(value);
}

/** Returns the deterministic snapshot text for a downloaded page (Buffer or UTF-8 string). */
export function snapshotFromHtml(html, { url = BOT_API_URL } = {}) {
  const bytes = Buffer.isBuffer(html) ? html : Buffer.from(html, "utf8");
  const snapshot = parseBotApiPage(bytes.toString("utf8"));
  if (Object.keys(snapshot.methods).length < 100 || !snapshot.methods.getUpdates) {
    throw new Error("The downloaded page is not the complete Bot API reference.");
  }
  snapshot.source.url = url;
  snapshot.source.sha256 = createHash("sha256").update(bytes).digest("hex");
  return `${render(sorted(snapshot))}\n`;
}

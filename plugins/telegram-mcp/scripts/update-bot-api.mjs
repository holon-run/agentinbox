#!/usr/bin/env node
// Refreshes the pinned Telegram Bot API document snapshot, then regenerates the
// reviewed tool catalog. This is the only command that reads the online document;
// generation itself stays offline.

import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { BOT_API_URL, snapshotFromHtml } from "./bot-api-doc.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const snapshotPath = resolve(here, "../bot-api/telegram-bot-api.json");
const MAX_PAGE_BYTES = 8 * 1024 * 1024;

async function download(url) {
  const response = await fetch(url, { redirect: "follow", signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`Downloading the Bot API page failed (HTTP ${response.status}).`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length === 0 || bytes.length > MAX_PAGE_BYTES) throw new Error("The Bot API page download has an unexpected size.");
  return bytes;
}

const main = async () => {
  const argv = process.argv.slice(2);
  let source = BOT_API_URL;
  let bytes;
  if (argv[0] === "--file" && argv[1] && argv.length === 2) {
    bytes = readFileSync(argv[1]);
  } else if (argv.length === 0) {
    bytes = await download(source);
  } else if (argv[0] === "--url" && argv[1] && argv.length === 2) {
    source = argv[1];
    bytes = await download(source);
  } else {
    throw new Error("usage: node scripts/update-bot-api.mjs [--file <saved-page.html> | --url <page-url>]");
  }
  const text = snapshotFromHtml(bytes, { url: source });
  const { source: pinned } = JSON.parse(text);
  let previous;
  try {
    previous = JSON.parse(readFileSync(snapshotPath, "utf8")).source;
  } catch {
    previous = undefined;
  }
  writeFileSync(snapshotPath, text);
  console.log(`Pinned Bot API ${pinned.botApiVersion} from ${source} (sha256 ${pinned.sha256}); ${previous?.sha256 === pinned.sha256 ? "unchanged" : `replaces Bot API ${previous?.botApiVersion ?? "none"} (sha256 ${previous?.sha256 ?? "none"})`}.`);
  const generated = spawnSync(process.execPath, [resolve(here, "generate-bot-api-tools.mjs")], { stdio: "inherit" });
  if (generated.status === 0) {
    console.log("Review the snapshot, inventory, and generated catalog differences before committing; a refreshed document never widens the review record.");
  }
  process.exit(generated.status ?? 1);
};

main().catch((error) => {
  console.error(`update-bot-api: ${error instanceof Error ? error.message : error}`);
  process.exit(1);
});

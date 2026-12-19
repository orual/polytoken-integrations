import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Entry } from "../sessions";
import { record, type TranscriptEntry } from "../protocol";

export interface SearchHit {
  session: Entry;
  source: "title" | "user" | "assistant";
  preview: string;
  index?: number;
  promptId?: string;
}

const limit = 100;

export function sessionDirectory() {
  const data = process.env.POLYTOKEN_DATA_PATH || join(process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"), "polytoken");
  return join(data, "sessions-v1");
}

function preview(text: string, query: string) {
  const match = text.toLowerCase().indexOf(query);
  if (match < 0) return;
  const start = Math.max(0, match - 45);
  const end = Math.min(start + 240, match + query.length + 90);
  return (start ? "…" : "") + text.slice(start, end).replace(/\s+/g, " ").trim() + (end < text.length ? "…" : "");
}

export function matchingRow(messages: TranscriptEntry[], hit: SearchHit, query: string) {
  const needle = query.toLowerCase();
  return messages.find(row => (row.kind === "user" || row.kind === "assistant") &&
    row.kind === hit.source && row.rawIndex === hit.index && row.promptId === hit.promptId &&
    row.text.toLowerCase().includes(needle));
}

async function* conversation(entry: Entry, query: string, directory: string, signal: AbortSignal) {
  if (!/^[\w-]+$/.test(entry.sessionId)) throw new Error("Invalid session ID");
  const folder = join(directory, entry.sessionId);
  if (!(await lstat(folder)).isDirectory()) throw new Error("Invalid session directory");
  const log = await open(join(folder, "log.jsonl"), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!(await log.stat()).isFile()) throw new Error("Invalid session log");
    let reask = false;
    let lineNumber = 0;
    for await (const line of log.readLines({ signal })) {
      lineNumber++;
      if (signal.aborted) return;
      // Search only the public projection, never raw messages, reasoning or tool payloads.
      if (!line.includes('"user_message"') && !line.includes('"assistant_message"') &&
          !line.includes('"rewind_reask_disclosure_v1"')) continue;
      let row: unknown;
      try { row = JSON.parse(line); }
      catch {
        console.warn(`Polytoken: unreadable session search record at line ${lineNumber}`);
        continue;
      }
      if (!record(row)) continue;
      const message = record(row.message) ? row.message : undefined;
      const skip = reask || message?.harness_generated === true;
      reask = message?.type === "rewind_reask_disclosure_v1";
      const payload = row.public_payload;
      if (skip || !record(payload) || payload.state !== "present" || !record(payload.item)) continue;
      const item = payload.item;
      const body = item.body;
      if (typeof item.raw_index !== "number" || !Number.isSafeInteger(item.raw_index) || !record(body)) continue;
      const source = body.type === "user_message" && body.kind === "human" ? "user" :
        body.type === "assistant_message" ? "assistant" : undefined;
      if (!source) continue;
      const blocks = source === "user" ? [{ type: "text", text: body.content }] : body.blocks;
      if (!Array.isArray(blocks)) continue;
      for (const block of blocks) {
        if (!record(block) || block.type !== "text" || !record(block.text)) continue;
        const text = block.text.text;
        if (typeof text !== "string") continue;
        const snippet = preview(text, query);
        if (snippet) {
          yield { session: entry, source, preview: snippet, index: item.raw_index,
            promptId: typeof item.prompt_id === "string" ? item.prompt_id : undefined } satisfies SearchHit;
          break;
        }
      }
    }
  } finally {
    await log.close();
  }
}

export async function searchSessions(entries: Entry[], text: string, signal: AbortSignal) {
  const directory = sessionDirectory();
  const query = text.trim().toLowerCase();
  const hits: SearchHit[] = [];
  let skipped = 0;
  for (const entry of entries) {
    if (!query || signal.aborted || hits.length >= limit) break;
    const title = preview(entry.label, query);
    if (title) hits.push({ session: entry, source: "title", preview: title });
    if (hits.length >= limit) break;
    try {
      for await (const hit of conversation(entry, query, directory, signal)) {
        hits.push(hit);
        if (hits.length >= limit) break;
      }
    } catch {
      // A legacy session, cleanup or an in-progress final record must not stop the search.
      skipped++;
    }
  }
  return { hits, skipped, limited: hits.length >= limit };
}

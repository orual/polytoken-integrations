import { readFile, realpath, stat } from "node:fs/promises";
import { basename, dirname, join, sep } from "node:path";
import { imageType } from "./imageType";
import { maxAttachmentBytes, maxAttachments, maxFileImageBytes, type TranscriptEntry } from "./protocol";

export const attachmentHeading = "Read the attached files on the session host:\n";
const legacy = "Attached file on the session host: ";

function attachmentName(path: string, directory: string) {
  const folder = dirname(path);
  const name = basename(path);
  if (dirname(folder) === directory && /^attachment-[a-zA-Z0-9]{6}$/.test(basename(folder)) &&
      /^[a-zA-Z0-9_-][a-zA-Z0-9._-]*$/.test(name) && path === join(folder, name)) return name;
}

// Only fold complete, generated suffixes. Keep the original text for recall and replay.
function stagedPrompt(text: string, directory: string) {
  const marker = text.includes(attachmentHeading) ? attachmentHeading : legacy;
  const start = marker === attachmentHeading ? text.lastIndexOf(marker) : text.indexOf(marker);
  if (start < 0 || (start > 0 && !text.slice(0, start).endsWith("\n\n"))) return;
  const lines = text.slice(start + marker.length).split(marker === attachmentHeading ? "\n" : `\n\n${legacy}`);
  if (lines.length > maxAttachments) return;
  const files = [];
  for (const line of lines) {
    let path;
    try { path = JSON.parse(line); } catch { return; }
    if (typeof path !== "string" || JSON.stringify(path) !== line) return;
    const name = attachmentName(path, directory);
    if (!name) return;
    files.push({ name, path, image: /\.(png|jpe?g|webp|gif)$/i.test(name) });
  }
  return { caption: text.slice(0, Math.max(0, start - 2)), files };
}

export function presentAttachments(messages: TranscriptEntry[], directory: string, retained = 0) {
  const paths = new Set<string>();
  for (const [index, message] of messages.entries()) {
    if (message.kind === "user") {
      if (index >= retained) message.staged = stagedPrompt(message.text, directory);
      for (const file of message.staged?.files ?? []) paths.add(file.path);
    } else if (index >= retained && message.kind === "tool" && message.brief) {
      const path = message.locations[0]?.path;
      const name = path && attachmentName(path, directory);
      message.brief = name && message.brief === path.slice(0, 240) ? name :
        message.brief.replaceAll(directory + sep, "session/");
    }
  }
  return paths;
}

export async function checkedAttachment(path: string, paths: Set<string>) {
  if (!paths.has(path) || await realpath(path) !== path) throw new Error("Attachment is no longer available.");
  const info = await stat(path);
  if (!info.isFile() || info.size > maxAttachmentBytes) throw new Error("Invalid attachment.");
  return info;
}

export async function attachmentPreview(path: string, paths: Set<string>) {
  const info = await checkedAttachment(path, paths);
  if (info.size > maxFileImageBytes) return;
  const bytes = await readFile(path);
  const type = imageType(bytes);
  if (type) return `data:${type};base64,${bytes.toString("base64")}`;
}

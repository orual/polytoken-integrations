import type { TranscriptEntry } from "./protocol";

// A literal prompt must not turn into a slash command when recalled and resent.
export function promptDraft(text: string) {
  return text.replace(/^(\s*)\//, "$1//");
}

export function promptHistory(messages: readonly TranscriptEntry[]) {
  const entries: { text: string; timestamp?: string }[] = [];
  const seen = new Set<string>();
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message.kind !== "user" || !message.text.trim() || seen.has(message.text)) continue;
    seen.add(message.text);
    entries.push({ text: promptDraft(message.text), timestamp: message.timestamp });
  }
  return entries;
}

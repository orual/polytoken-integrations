// Decode structured tool data for display, without interpreting escapes in source or shell text.
export function toolText(tool: string, text: string): string {
  if (!/^(subagent|job_|shell_exec)/.test(tool) || !/^\s*[\[{]/.test(text)) return text;
  try {
    return format(JSON.parse(text), 0);
  } catch {
    return text;
  }
}

function format(value: unknown, depth: number): string {
  if (typeof value === "string") return value || '""';
  if (value === null || typeof value !== "object") return String(value);
  if (depth >= 8) return JSON.stringify(value);
  const list = Array.isArray(value);
  if (list && value.every(item => typeof item === "string")) return value.join(", ") || "[]";
  const entries = Object.entries(value);
  if (!entries.length) return list ? "[]" : "{}";
  return entries.map(([key, item]) => {
    const label = list ? "– " : `${key}: `;
    const body = format(item, depth + 1);
    return body.includes("\n") ? `${label.trimEnd()}\n  ${body.replaceAll("\n", "\n  ")}` : label + body;
  }).join("\n");
}

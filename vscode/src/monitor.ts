import type { TranscriptEntry } from "./protocol";
import type { DiffFile } from "./diff";

export interface ChangedFile {
  path: string;
  added: number;
  removed: number;
  previews: DiffFile[];
}

export interface ChangesOverview {
  tool: { files: ChangedFile[] };
  workspace?: { root: string; files: ChangedFile[]; truncated?: boolean; totals: { added: number; removed: number }; base: string };
}

function sameEdits(a: ChangedFile, b: ChangedFile) {
  if (a.added !== b.added || a.removed !== b.removed || !(a.added || a.removed)) return false;
  const edits = (file: ChangedFile) => file.previews.flatMap(preview =>
    preview.lines.filter(line => line.kind === "added" || line.kind === "removed"));
  const left = edits(a);
  const right = edits(b);
  return left.length === a.added + a.removed && left.length === right.length &&
    left.every((line, i) => line.kind === right[i].kind && line.text === right[i].text);
}

export function groupChanges({ tool, workspace }: ChangesOverview) {
  const remaining = new Map(workspace?.files.map(file => [file.path, file]));
  const edits = tool.files.map(file => {
    const current = remaining.get(file.path);
    remaining.delete(file.path);
    return { file, current: current && sameEdits(file, current) ? undefined : current };
  });
  return { edits, other: Array.from(remaining.values()) };
}

export const running = (job: MonitorJob) => ["running", "queued", "reserved"].includes(job.status);

export interface MonitorJob {
  handle: string;
  kind: string;
  status: string;
  endedAt?: number;
  edits?: { added: number; removed: number };
  diffBase?: string;
  title: string;
  parentHandle?: string;
  subagentHandle?: string;
  model?: string;
  spawnModel?: string;
  reasoningEffort?: string;
  location?: string;
  progress?: string;
  currentTool?: { name: string; brief?: string };
  exitCode?: number;
  error?: string;
}

export type MonitorFocus = { kind: "parent" } | { kind: "child"; handle: string };

export type MonitorDetail =
  | { handle: string; state: "loading" }
  | { handle: string; state: "error"; message: string }
  | { handle: string; state: "output"; stdout?: string; stderr?: string }
  | { handle: string; state: "transcript"; messages: TranscriptEntry[]; changes: ChangesOverview };

export interface Activity {
  jobs: MonitorJob[];
  stopping?: boolean;
  selectedHandle: string | null;
  detail: MonitorDetail | null;
  focus: MonitorFocus;
}

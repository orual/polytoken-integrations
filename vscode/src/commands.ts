export const settingNames = ["model", "facet", "reasoning", "permission"] as const;
export type Setting = typeof settingNames[number];
export const isSetting = (name: unknown): name is Setting => settingNames.some(key => key === name);
export type Settings = Partial<Record<Setting, {
  value: string;
  options: { value: string; label: string }[];
}>>;

const catalogue = {
  help: "List commands",
  history: "Search previous prompts in this session (Ctrl+R)",
  model: "Choose a model",
  "model-option": "Inspect or change request options for the active model",
  facet: "Switch agent facet",
  reasoning: "Set reasoning effort",
  permissions: "Change the approval policy",
  goal: "Show, set, pause, resume, or clear the goal",
  jobs: "Inspect a command or agent",
  subagents: "Inspect a subagent",
  mcp: "Inspect MCP servers and manage their connections",
  providers: "List providers, model counts, and discovery warnings",
  inspect: "Inspect this session and its integrations",
  diagnostics: "Preview and copy a local diagnostic summary",
  feedback: "Report an extension issue or send feedback to Polytoken",
  notifications: "Control automatic delivery of background notifications to the agent",
  "auto-handoff": "Control automatic approval of plan handoffs",
  plugins: "List loaded plugins and their status",
  lsp: "Inspect language servers and recent failures",
  tools: "List tools available to the active facet",
  pins: "Show flagged files",
  plan: "Open the active plan beside the conversation",
  todo: "List todos, inspect one by ID, or delete an item",
  fyi: "Show the latest status",
  title: "Set a session title or restore the automatic title",
  "star-session": "Star or unstar this session",
  compact: "Summarize context with optional guidance",
  rewind: "Rewind to a prompt or context change, or re-ask a question",
  clear: "Clear working context, keeping session history",
  "bg-shell": "Move the running shell command to the background",
  "reset-shell": "Reset the shell environment",
  "daemon-reload": "Reload daemon configuration",
  refresh: "Refresh the session and controls",
  version: "Show daemon version",
  tui: "Open the terminal interface",
  detach: "Close this tab and leave the daemon running",
};
const aliases = new Map([["models", "model"], ["model-options", "model-option"], ["permission", "permissions"], ["todos", "todo"],
  ["job", "jobs"], ["reload", "daemon-reload"], ["new", "clear"]]);

export const commands = Object.entries(catalogue).map(([name, description]) => ({ name, description }));

export function parseCommand(text: string) {
  if (text.trim() === "/") return { name: "help" as const, args: "" };
  const match = /^\/([^\s/]+)(?:\s+([\s\S]*))?$/.exec(text.trim());
  if (!match) return null;
  const name = aliases.get(match[1]) ?? match[1];
  if (!Object.hasOwn(catalogue, name)) {
    throw new Error(`Unknown command /${match[1]}. Try /help or /tui. Use // to send a literal slash.`);
  }
  const args = match[2]?.trim() ?? "";
  if ((name === "notifications" || name === "auto-handoff") && args && !["on", "off", "status"].includes(args)) {
    throw new Error(`Use /${name} [on|off|status].`);
  }
  if (name === "goal" && args && !/^(?:set\s+[\s\S]+|pause|resume|clear)$/.test(args)) {
    throw new Error("Use /goal, /goal set TEXT, /goal pause, /goal resume or /goal clear.");
  }
  if (name === "lsp" && args && args !== "status") throw new Error("Use /lsp or /lsp status.");
  if (name === "todo" && args && !/^(?:delete\s+)?\d+$/.test(args)) throw new Error("Use /todo [ID | delete ID].");
  if (args && ["history", "inspect", "diagnostics", "plugins", "providers", "pins", "plan", "fyi", "refresh", "tui", "detach"].includes(name)) {
    throw new Error(`/${name} takes no arguments.`);
  }
  return { name: name as keyof typeof catalogue, args };
}

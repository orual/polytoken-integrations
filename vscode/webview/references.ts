import type { ReferenceModel, SessionSnapshot } from "../src/protocol";

export type Suggestion = { value: string; label: string; description?: string; model?: ReferenceModel };
export type Catalogue = Pick<SessionSnapshot, "skills" | "subagents" | "referenceModels" | "modelGroups">;
const aliases = new Map([["a", "subagent"], ["s", "skill"], ["m", "model"], ["mg", "modelgroup"]]);

export function referenceAt(before: string) {
  const match = /(?:^|\s)@(?:(skill|s|subagent|a|model|m|modelgroup|mg):)?("[^"\n]*|[^\s"@]*)$/.exec(before);
  if (!match) return;
  const kind = aliases.get(match[1]) ?? match[1];
  return { start: match.index + match[0].indexOf("@"), kind, query: match[2].replace(/^"/, "") };
}

export function references(ref: NonNullable<ReturnType<typeof referenceAt>>, files: string[],
  catalogue: Catalogue | undefined, models: Suggestion[]): Suggestion[] {
  const query = ref.query.toLowerCase();
  const byLabel = new Map(catalogue?.referenceModels?.map(model => [model.label, model]));
  const labels = byLabel.size ? [...byLabel.keys()] : models.map(model => model.label);
  const modelKeys = new Map(models.map(model => [model.label, model.value.toLowerCase()]));
  const sources = [
    ["file", files], ["skill", catalogue?.skills], ["model", labels],
    ["modelgroup", catalogue?.modelGroups], ["subagent", catalogue?.subagents],
  ] as const;
  const kindPrefix = (kind: string) => !ref.kind && !!query && kind !== "file" && kind.startsWith(query);
  const ordered = [...sources].sort(([a], [b]) => Number(kindPrefix(b)) - Number(kindPrefix(a)));
  const groups = ordered.map(([kind, names]) => {
    if (ref.kind && ref.kind !== kind) return [];
    const file = kind === "file";
    const matchKind = kindPrefix(kind);
    return [...new Set(names)].flatMap(name => {
      if (!name || /[\r\n"]/.test(name)) return [];
      const lower = name.toLowerCase();
      const matchModel = kind === "model" && (modelKeys.get(name)?.startsWith(query)
        || lower.slice(lower.indexOf("/") + 1).startsWith(query));
      if (!matchKind && !matchModel && !lower.startsWith(query)) return [];
      const quoted = /\s/.test(name) ? `"${name}"` : name;
      const value = file ? `@${quoted}` : `@${kind}:${quoted}`;
      return [{ value, label: file ? name : value, description: file && name.endsWith("/") ? "directory" : kind,
        model: kind === "model" ? byLabel.get(name) : undefined }];
    });
  });
  if (ordered.some(([kind]) => kindPrefix(kind))) return groups.flat();
  // Keep every matching category visible for unqualified name searches.
  const items: Suggestion[] = [];
  for (let i = 0; groups.some(group => i < group.length); i++) {
    for (const group of groups) if (group[i]) items.push(group[i]);
  }
  return items;
}

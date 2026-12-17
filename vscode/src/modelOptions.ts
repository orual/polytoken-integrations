type Value = string | boolean;

interface Declaration {
  key: string;
  key_aliases: string[];
  value_kind: "boolean" | "enum";
  accepted_values: string[];
  value_aliases: Record<string, string>;
  quarantined: boolean;
  incompatible_with: string[];
}

interface Snapshot {
  model: string;
  declarations: Declaration[];
  defaults: Record<string, Value>;
  assignments: Record<string, Value>;
  effective: Record<string, Value>;
  quarantined: string[];
  lastModel?: string;
  lastStatus?: string;
  interpretation?: string;
}

export function modelOptions(raw: string) {
  const state: Snapshot = JSON.parse(raw);
  if (!state.model || !Array.isArray(state.declarations) || !state.assignments || !state.effective) {
    throw new Error("Model request options are unavailable for this session.");
  }
  const declarations = new Map(state.declarations.map(option => [option.key, option]));
  // Overrides can survive a model switch even if the new provider doesn't accept them.
  const keys = new Set([...declarations.keys(), ...Object.keys(state.assignments)]);
  const options = Array.from(keys, key => {
    const declaration = declarations.get(key);
    const explicit = Object.hasOwn(state.assignments, key) ? state.assignments[key] : undefined;
    const effective = Object.hasOwn(state.effective, key) ? state.effective[key] : undefined;
    const quarantined = state.quarantined?.includes(key) || declaration?.quarantined;
    const values: Value[] = !declaration || declaration.quarantined ? [] :
      declaration.value_kind === "boolean" ? [true, false] : declaration.accepted_values;
    const conflicts = declaration?.incompatible_with ?? [];
    const source = explicit === undefined ? "inherited" : `explicit: ${explicit}`;
    const description = `${effective ?? "provider default"} · ${source}${quarantined ? " · quarantined" : ""}` +
      (conflicts.length ? ` · incompatible with ${conflicts.join(", ")}` : "");
    const defaultValue = state.defaults && Object.hasOwn(state.defaults, key) ? state.defaults[key] : undefined;
    return { key, description, explicit, values, declaration, defaultValue };
  });
  const lines = [`Model options · ${state.model}`];
  for (const option of options) lines.push(`${option.key}: ${option.description}`);
  if (!options.length) lines.push("No request options available.");
  if (state.lastStatus) {
    lines.push(`Last request · ${state.lastModel} · ${state.lastStatus} · ${state.interpretation}`);
  }
  return { model: state.model, options, report: lines.join("\n") };
}

export function optionValue(option: ReturnType<typeof modelOptions>["options"][number], input: string) {
  if (["inherit", "unset"].includes(input.toLowerCase())) return undefined;
  const aliases = option.declaration?.value_aliases ?? {};
  const name = Object.hasOwn(aliases, input) ? aliases[input] : input;
  const value = option.values.find(candidate => typeof candidate === "boolean"
    ? String(candidate) === name.toLowerCase() : candidate === name);
  if (value === undefined) throw new Error(`Allowed values for ${option.key}: ${[...option.values, "inherit"].join(", ")}.`);
  return value;
}

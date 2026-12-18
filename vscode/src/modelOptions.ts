import type { ModelOptions } from "../native";
import { record } from "./protocol";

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

export function modelOptions(raw: ModelOptions) {
  if (!raw.model) {
    throw new Error("Model request options are unavailable for this session.");
  }
  let warned = false;
  const warn = () => {
    if (!warned) console.warn("Polytoken: some model option data could not be displayed.");
    warned = true;
  };
  const strings = (value: unknown): string[] => {
    if (!Array.isArray(value)) { if (value != null) warn(); return []; }
    return value.flatMap(item => typeof item === "string" ? [item] : (warn(), []));
  };
  const values = (value: unknown): Record<string, Value> => {
    if (!record(value)) { if (value != null) warn(); return {}; }
    return Object.fromEntries(Object.entries(value).filter(([, item]) => {
      const valid = typeof item === "string" || typeof item === "boolean";
      if (!valid) warn();
      return valid;
    })) as Record<string, Value>;
  };
  const declarations = new Map<string, Declaration>();
  if (Array.isArray(raw.declarations)) {
    for (const item of raw.declarations) {
      if (!record(item) || typeof item.key !== "string" || (item.value_kind !== "boolean" && item.value_kind !== "enum")) {
        warn();
        continue;
      }
      const aliases = record(item.value_aliases) ? item.value_aliases : {};
      declarations.set(item.key, {
        key: item.key, value_kind: item.value_kind,
        key_aliases: strings(item.key_aliases), accepted_values: strings(item.accepted_values),
        value_aliases: Object.fromEntries(Object.entries(aliases).filter(([, value]) => {
          if (typeof value === "string") return true;
          warn(); return false;
        })) as Record<string, string>,
        quarantined: item.quarantined === true, incompatible_with: strings(item.incompatible_with),
      });
    }
  } else if (raw.declarations != null) warn();
  const state = {
    ...raw, model: raw.model, defaults: values(raw.defaults),
    assignments: values(raw.assignments), effective: values(raw.effective), quarantined: strings(raw.quarantined),
  };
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

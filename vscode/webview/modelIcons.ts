const brands: [RegExp, string][] = [
  [/^(codex|openai|chatgpt|gpt)(-|$)/, "openai"],
  [/^(anthropic|claude)(-|$)/, "anthropic"],
  [/^(google|gemini|vertex)(-|$)/, "google"],
  [/^(github[-_])?copilot$/, "copilot"],
  [/^(z\.?ai|zhipu(ai)?|glm)/, "zai"],
  [/^(moonshot(ai)?|kimi)/, "kimi"],
  [/^deepseek/, "deepseek"],
  [/^(qwen|alibaba)/, "qwen"],
  [/^minimax/, "minimax"],
  [/^(mistral|codestral|devstral)/, "mistral"],
  [/^(xai|grok)/, "xai"],
  [/^openrouter/, "openrouter"],
  [/^neuralwatt/, "neuralwatt"],
  [/^(opencode|ocgo-c$)/, "opencode"],
  [/^chutes/, "chutes"],
  [/^groq/, "groq"],
  [/^ollama/, "ollama"],
  [/^fireworks/, "fireworks"],
  [/^together/, "together"],
];

function brand(name: string) {
  return brands.find(([pattern]) => pattern.test(name))?.[1];
}

export function modelIcons(label: string) {
  const [route, ...parts] = label.toLowerCase().split("/");
  const provider = brand(route);
  const maker = parts.reverse().map(part => brand(part.startsWith(`${route}-`) ? part.slice(route.length + 1) : part)).find(Boolean);
  return {
    primary: maker ?? provider ?? "polytoken",
    badge: maker && provider !== maker ? provider : undefined,
  };
}

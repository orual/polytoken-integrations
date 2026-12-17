const newIssue = "https://github.com/orual/polytoken-integrations/issues/new";

export function extensionIssue(text: string) {
  const title = Array.from(text.split("\n", 1)[0].trim()).slice(0, 100).join("");
  const query = new URLSearchParams({ title: `[VS Code] ${title}`, body: text });
  const url = `${newIssue}?${query}`;
  // Leave room for redirects and browser URL limits. Never truncate a report.
  return url.length <= 7500 ? { url, prefilled: true } : { url: newIssue, prefilled: false };
}

const palette = [
  "Black", "Red", "Green", "Yellow", "Blue", "Magenta", "Cyan", "White",
  "BrightBlack", "BrightRed", "BrightGreen", "BrightYellow", "BrightBlue", "BrightMagenta", "BrightCyan", "BrightWhite",
];
const fallback = [
  "#000000", "#cd3131", "#0dbc79", "#e5e510", "#2472c8", "#bc3fbc", "#11a8cd", "#e5e5e5",
  "#666666", "#f14c4c", "#23d18b", "#f5f543", "#3b8eea", "#d670d6", "#29b8db", "#ffffff",
];

function indexed(n: number) {
  if (!(n >= 0 && n <= 255)) return;
  if (n < 16) return `var(--vscode-terminal-ansi${palette[n]}, ${fallback[n]})`;
  if (n >= 232) return `rgb(${Array(3).fill(8 + (n - 232) * 10).join(",")})`;
  const cube = [0, 95, 135, 175, 215, 255];
  const i = n - 16;
  return `rgb(${cube[Math.floor(i / 36)]},${cube[Math.floor(i / 6) % 6]},${cube[i % 6]})`;
}

// Interpret colour attributes only. Shell output is text, never markup or executable terminal input.
export function ansiRuns(text: string) {
  const runs: { text: string; colour?: string; background?: string }[] = [];
  let colour: string | undefined, background: string | undefined;
  let start = 0;
  for (const match of text.matchAll(/\x1b\[([0-9;:]*)m/g)) {
    if (match.index > start) runs.push({ text: text.slice(start, match.index), colour, background });
    start = match.index + match[0].length;
    const codes = match[1].replace(/:2::/g, ":2:").split(/[;:]/).map(Number);
    for (let i = 0; i < codes.length; i++) {
      const code = codes[i];
      if (code === 0) colour = background = undefined;
      else if (code === 39) colour = undefined;
      else if (code === 49) background = undefined;
      else if (code >= 30 && code <= 37) colour = indexed(code - 30);
      else if (code >= 90 && code <= 97) colour = indexed(code - 90 + 8);
      else if (code >= 40 && code <= 47) background = indexed(code - 40);
      else if (code >= 100 && code <= 107) background = indexed(code - 100 + 8);
      else if (code === 38 || code === 48) {
        const mode = codes[++i];
        let value: string | undefined;
        if (mode === 5) value = indexed(codes[++i]);
        else if (mode === 2) {
          const rgb = codes.slice(i + 1, i + 4);
          i += 3;
          if (rgb.length === 3 && rgb.every(n => n >= 0 && n <= 255)) value = `rgb(${rgb.join(",")})`;
        }
        if (value && code === 38) colour = value;
        if (value && code === 48) background = value;
      }
    }
  }
  if (start < text.length) runs.push({ text: text.slice(start), colour, background });
  return runs;
}

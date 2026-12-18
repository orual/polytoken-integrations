import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const { version, repository } = JSON.parse(readFileSync('package.json', 'utf8'));
const tag = `vscode-v${version}`;
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
if (git('rev-parse', '--is-shallow-repository') === 'true') {
  throw Error('Release notes need full Git history. Run git fetch --unshallow --tags.');
}
// A local preview of an already tagged version should stop at that release.
const end = git('tag', '--merged', 'HEAD', '--list', tag) || 'HEAD';
const previous = git('tag', '--merged', end, '--sort=-version:refname', '--list', 'vscode-v*')
  .split('\n').find(name => name !== tag && /^vscode-v\d+\.\d+\.\d+$/.test(name));
if (!previous) throw Error('No previous VS Code release tag found. Run git fetch --tags.');

const sections = readFileSync('CHANGELOG.md', 'utf8').split(/^## +/m).slice(1);
const entries = sections.filter(section => section.split('\n', 1)[0].trim() === version);
if (entries.length > 1) throw Error(`Duplicate changelog entries for ${version}`);
const highlights = entries[0]?.split('\n').slice(1).join('\n').trim();

const log = git('log', '--no-merges', '--format=%H%x09%s', `${previous}..${end}`, '--',
  '.', '../crates', '../plugins/comment', '../modules/polytoken', '../.github/workflows/vsix.yml',
  ':(exclude)CHANGELOG.md');
const changes = [];
for (const line of log.split('\n')) {
  if (!line) continue;
  const [sha, ...parts] = line.split('\t');
  const subject = parts.join(' ').trim();
  if (!subject) continue;
  const match = /^(\w+)(?:\(([^)]+)\))?(!)?:\s+(.+)$/.exec(subject);
  const [, type, scope, breaking, text = subject] = match ?? [];
  if (!breaking && ['chore', 'ci', 'docs', 'style', 'test', 'refactor'].includes(type)) continue;
  const label = breaking ? '**Breaking:** ' : scope === 'home-manager' ? 'Home Manager: ' : '';
  const title = (text[0].toUpperCase() + text.slice(1)).replace(/[\\`*_[\]<>]/g, '\\$&');
  changes.push(`- ${label}${title} ([${sha.slice(0, 7)}](${repository}/commit/${sha}))`);
}

const notes = ['## What’s new'];
if (highlights) notes.push(highlights);
if (changes.length) {
  const list = changes.join('\n');
  notes.push(highlights
    ? `<details>\n<summary>Changes since ${previous.slice('vscode-v'.length)}</summary>\n\n${list}\n\n</details>`
    : list);
}
notes.push(`[Full comparison](${repository}/compare/${previous}...${tag})`);
notes.push(`## Installation

Choose the VSIX for the machine hosting your workspace. Use \`linux\` for glibc 2.28+, \`alpine\` for musl, or \`darwin-arm64\` for Apple Silicon. After installing the VSIX, open a trusted project and run **Polytoken: Install and Set Up** from the VS Code Command Palette. [Installation instructions](${repository}/tree/${tag}/vscode#requirements-and-installation).

**Optional inline replies:** Run **Polytoken: Install Comment Plugin…** from the Command Palette to let agents reply directly to review comments. The plugin is unsigned for now. Enabling \`plugin_trust.allow_unsigned_local\` applies to all your projects on that host, but you still approve each plugin individually. [Plugin setup](${repository}/tree/${tag}/plugins/comment).

Maintained by orual. [Report extension bugs](${repository}/issues) or join the [Polytoken Discord](https://discord.gg/5fhv7mxEUZ).`);
console.log(notes.join('\n\n'));

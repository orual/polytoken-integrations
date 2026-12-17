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

Choose the VSIX for the machine hosting your workspace. Use \`linux\` for glibc 2.28+, \`alpine\` for musl, or \`darwin-arm64\` for Apple Silicon. Install Polytoken separately on that machine. [Installation instructions](${repository}/tree/${tag}/vscode#requirements-and-installation).

**Optional inline replies:** \`comment.pt-plugin\` is **unsigned**. The extension works without it. Enabling \`plugin_trust.allow_unsigned_local\` permits unsigned local plugins in **all projects** for that user on the workspace host. Approval is still required. Only approve the expected comment package with zero host capabilities. Checksums do not authenticate the publisher. [Setup and rollback](${repository}/tree/${tag}/plugins/comment).

Maintained by orual. [Report extension bugs](${repository}/issues) or join the [Polytoken Discord](https://discord.gg/5fhv7mxEUZ).`);
console.log(notes.join('\n\n'));

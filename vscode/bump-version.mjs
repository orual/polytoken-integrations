import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

process.chdir(fileURLToPath(new URL('../', import.meta.url)));
const read = path => readFileSync(path, 'utf8');
const current = JSON.parse(read('vscode/package.json')).version;
const [major, minor, patch] = current.split('.').map(Number);
const requested = process.argv[2];
const version = requested === 'patch' ? `${major}.${minor}.${patch + 1}` : requested;
if (process.argv.length !== 3 || !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version)) {
  throw Error('Usage: npm run bump -- <patch|X.Y.Z>');
}

const originals = new Map();
function update(path, pattern, replacement) {
  const text = read(path);
  if (!pattern.test(text)) throw Error(`Could not find ${pattern} in ${path}`);
  originals.set(path, text);
  writeFileSync(path, text.replace(pattern, replacement));
}

try {
  // Preserve the hand-formatted manifests and let Cargo update only workspace packages.
  for (const path of ['vscode/package.json', 'plugins/comment/polytoken.plugin.json']) {
    update(path, /^  "version": "[^"]+"/m, `  "version": "${version}"`);
  }
  const lockPath = 'vscode/package-lock.json';
  originals.set(lockPath, read(lockPath));
  const lock = JSON.parse(originals.get(lockPath));
  lock.version = lock.packages[''].version = version;
  writeFileSync(lockPath, JSON.stringify(lock, null, 2) + '\n');
  const hash = execFileSync('prefetch-npm-deps', [lockPath], { encoding: 'utf8' }).trim();
  if (!/^sha256-[A-Za-z0-9+/]{43}=$/.test(hash)) throw Error(`Unexpected npm dependency hash: ${hash}`);
  update('vscode/default.nix', /hash = "sha256-[^"]+";/, `hash = "${hash}";`);
  update('Cargo.toml', /(\[workspace\.package\]\r?\nversion = )"[^"]+"/, `$1"${version}"`);
  originals.set('Cargo.lock', read('Cargo.lock'));
  execFileSync('cargo', ['update', '--workspace', '--offline'], { stdio: 'inherit' });
} catch (error) {
  for (const [path, text] of originals) writeFileSync(path, text);
  throw error;
}
console.log(`Polytoken integrations: ${current} → ${version}`);

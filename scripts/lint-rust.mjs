import { execFileSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import path from 'node:path';

const RUST_CRATES = ['apps/nsh', 'packages/nsh-node-compat/rust'];
const IGNORED_DIRS = new Set(['.git', '.nsh', 'node_modules', 'target']);

function collectRustFiles(dir) {
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (IGNORED_DIRS.has(entry.name)) continue;
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectRustFiles(fullPath));
    } else if (entry.isFile() && entry.name.endsWith('.rs')) {
      files.push(fullPath);
    }
  }
  return files.sort();
}

for (const directory of RUST_CRATES) {
  const rustFiles = collectRustFiles(directory);
  if (rustFiles.length > 0) {
    execFileSync(
      'rustfmt',
      ['--edition', '2024', '--check', '--config', 'skip_children=true', ...rustFiles],
      { stdio: 'inherit' },
    );
  }
  execFileSync(
    'cargo',
    [
      'clippy',
      '--manifest-path',
      `${directory}/Cargo.toml`,
      '--locked',
      '--all-targets',
      '--no-deps',
      '--message-format=short',
      '--',
      '-D',
      'warnings',
    ],
    { stdio: 'inherit' },
  );
}

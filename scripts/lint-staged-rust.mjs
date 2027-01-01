import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import lintStaged from 'lint-staged';

const config = {};
for (const directory of ['apps/nsh', 'packages/nsh-node-compat/rust']) {
  const manifest = directory + '/Cargo.toml';
  config[`${directory}/{**/*.rs,Cargo.toml,Cargo.lock}`] = {
    title: `rustfmt and Clippy (${directory})`,
    task(files) {
      const sources = files.filter((file) => file.endsWith('.rs') && existsSync(file));
      if (sources.length) {
        execFileSync('rustfmt', ['--edition', '2024', '--check', '--config', 'skip_children=true', ...sources], { stdio: 'inherit' });
      }
      execFileSync('cargo', [
        'clippy', '--manifest-path', manifest, '--locked', '--all-targets',
        '--no-deps', '--message-format=short', '--', '-D', 'warnings',
      ], { stdio: 'inherit' });
    },
  };
}

// A move between crates must check both. Clippy reads the entire staged crate.
const passed = await lintStaged({
  config,
  diff: '--staged --no-renames',
  diffFilter: 'ACMD',
  stash: true,
  hideAll: true,
});
process.exitCode = passed ? 0 : 1;

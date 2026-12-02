import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
} from "node:fs";
import { join, resolve } from "node:path";

const app = resolve(import.meta.dirname, "..");
const directory = join(app, ".nsh/development-plugins");
// Keep a development identity across rebuilds so previously installed archives still verify.
export function developmentKeys(nsh: string) {
  mkdirSync(directory, { recursive: true });
  const keys = join(directory, "keys");
  if (!existsSync(keys)) {
    const temp = mkdtempSync(join(directory, "keys-"));
    try {
      for (const name of ["root", "release"])
        execFileSync(nsh, ["keygen", join(temp, name)]);
      execFileSync(nsh, [
        "certify",
        "--root",
        join(temp, "root.secret"),
        "--key",
        join(temp, "release.pub"),
        "--apps",
        "com.superlooi.plugin.*",
        "--days",
        "3650",
        "--out",
        join(temp, "release.cert"),
      ]);
      try {
        renameSync(temp, keys);
      } catch (error) {
        if (!existsSync(keys)) throw error;
      }
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  }
  return keys;
}

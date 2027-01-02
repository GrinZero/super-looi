import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { homedir } from "node:os";
import { resolveCargoBinary } from "./prepare-dev-cli.mjs";

export const revision = "02c8f4fbae450c705340178e1ce34e49a44961c8";

/** Return candidate cached `nsh` executable paths for a checkout, respecting `CARGO_TARGET_DIR` when set. */
export function resolveNshCandidates(
  checkout: string,
  cargoTargetDir = process.env.CARGO_TARGET_DIR,
): string[] {
  const candidates = [resolve(checkout, "target/debug/nsh")];
  if (cargoTargetDir) {
    const configured = resolve(cargoTargetDir, "debug/nsh");
    if (!candidates.includes(configured)) candidates.push(configured);
  }
  return candidates;
}

export function resolveNsh(config: Record<string, string> = {}): string {
  const valid = (binary: string) => {
    const result = spawnSync(binary, ["--version"], { encoding: "utf8" });
    return (
      result.status === 0 &&
      result.stdout.includes("nsh 0.11.0") &&
      result.stdout.includes(revision.slice(0, 7))
    );
  };
  let binary = [config.NSH_CLI_PATH, process.env.NSH_CLI_PATH, "nsh"].find(
    (candidate): candidate is string => Boolean(candidate && valid(candidate)),
  );
  if (!binary) {
    const checkout = resolve(homedir(), ".cache/super-looi/nsh", revision);
    const run = (command: string, args: string[], cwd?: string) => {
      const result = spawnSync(command, args, { cwd, stdio: "inherit" });
      if (result.error) throw result.error;
      if (result.status !== 0)
        throw new Error(
          `${command} ${args.join(" ")} failed while preparing NSH ${revision.slice(0, 7)} (${result.signal ?? result.status})`,
        );
    };
    if (!existsSync(resolve(checkout, ".git"))) {
      mkdirSync(dirname(checkout), { recursive: true });
      run("git", [
        "clone",
        "--filter=blob:none",
        "--no-checkout",
        "https://github.com/longbridge/nsh",
        checkout,
      ]);
      run("git", ["checkout", "--detach", revision], checkout);
    }
    const actual = spawnSync("git", ["rev-parse", "HEAD"], {
      cwd: checkout,
      encoding: "utf8",
    });
    if (actual.status !== 0 || actual.stdout.trim() !== revision)
      throw new Error("NSH cache revision mismatch");
    const configuredTarget = process.env.CARGO_TARGET_DIR
      ? resolve(process.env.CARGO_TARGET_DIR)
      : undefined;
    binary = resolveNshCandidates(checkout, configuredTarget).find(valid);
    if (!binary) {
      const built = spawnSync(
        "cargo",
        ["build", "--locked", "-p", "nsh-cli", "--message-format=json-render-diagnostics"],
        {
          cwd: checkout,
          stdio: ["ignore", "pipe", "inherit"],
          encoding: "utf8",
          maxBuffer: 64 * 1024 * 1024,
        },
      );
      if (built.error) throw built.error;
      if (built.status !== 0)
        throw new Error(
          `cargo build --locked -p nsh-cli failed while preparing NSH ${revision.slice(0, 7)} (${built.signal ?? built.status})`,
        );
      binary = resolveCargoBinary(built.stdout, checkout, configuredTarget);
    }
    if (!binary || !valid(binary)) throw new Error("NSH CLI version verification failed");
  }
  return binary;
}

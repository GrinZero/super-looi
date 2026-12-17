import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export interface LocalBridgeDiscoveryInfo {
  readonly version: 1;
  readonly pid: number;
  readonly baseUrl: string;
  readonly rpcUrl: string;
  readonly cameraStreamUrl?: string;
  readonly cameraLatestUrl?: string;
  readonly cameraToken?: string;
  readonly token: string;
  readonly startedAt: number;
}

export function resolveBridgeDiscoveryPath(): string | null {
  const override = process.env.SUPER_LOOI_BRIDGE_INFO_PATH?.trim();
  if (override === "off" || override === "none") return null;
  if (override) return path.resolve(override);
  return path.join(os.homedir(), ".super-looi", "orca-bridge.json");
}

export async function writeBridgeDiscoveryFile(info: LocalBridgeDiscoveryInfo): Promise<string | null> {
  const target = resolveBridgeDiscoveryPath();
  if (!target) return null;
  const dir = path.dirname(target);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const tmp = `${target}.tmp-${process.pid}-${Date.now()}`;
  const payload = `${JSON.stringify(info, null, 2)}\n`;
  await fs.writeFile(tmp, payload, { encoding: "utf8", mode: 0o600 });
  await fs.chmod(tmp, 0o600).catch(() => {});
  await fs.rename(tmp, target);
  await fs.chmod(target, 0o600).catch(() => {});
  return target;
}

export async function removeBridgeDiscoveryFile(expectedPid: number, expectedToken?: string): Promise<void> {
  const target = resolveBridgeDiscoveryPath();
  if (!target) return;
  try {
    const raw = await fs.readFile(target, "utf8");
    const parsed = JSON.parse(raw) as Partial<LocalBridgeDiscoveryInfo>;
    if (parsed.pid !== expectedPid) return;
    if (expectedToken && parsed.token && parsed.token !== expectedToken) return;
    await fs.unlink(target);
  } catch {
    // Ignore missing or concurrently replaced discovery files.
  }
}

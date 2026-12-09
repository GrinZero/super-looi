import {
  BridgeProtocolError,
  openFrame,
  sealFrame,
  validateWireFrame,
  type AuthAckPayload,
  type AuthErrorFrame,
  type AuthHelloPayload,
  type EncryptedWireFrame,
  type PairAckPayload,
  type PairHelloPayload,
  type PairingPayload,
} from "@super-looi/orca-bridge-protocol";
import type { PluginWebSocketConnection } from "../../../runtime/plugins/contracts.js";

export interface PairedMacTarget {
  readonly host: string;
  readonly port: number;
  readonly macId: string;
  readonly macName: string;
}

export function parseTargetAddress(
  rawHost: string,
  explicitPort: number | undefined,
  fallbackPort: number,
): { readonly host: string; readonly port: number } {
  const trimmed = rawHost.trim().replace(/^wss?:\/\//i, "").replace(/\/+$/, "");
  if (!trimmed || /\s/.test(trimmed) || /[/?#@\\]/.test(trimmed)) {
    throw new BridgeProtocolError({
      stage: "orca_bridge.target",
      code: "ERR_INVALID_TARGET",
      reason: `Invalid Mac target address "${rawHost}"`,
    });
  }
  let host = trimmed;
  let port = explicitPort ?? fallbackPort;
  if (trimmed.startsWith("[")) {
    const end = trimmed.indexOf("]");
    if (end < 2) {
      throw new BridgeProtocolError({
        stage: "orca_bridge.target",
        code: "ERR_INVALID_TARGET",
        reason: `Malformed IPv6 target "${rawHost}"`,
      });
    }
    host = trimmed.slice(0, end + 1);
    const rest = trimmed.slice(end + 1);
    if (rest) {
      if (!rest.startsWith(":") || !/^\d+$/.test(rest.slice(1))) {
        throw new BridgeProtocolError({
          stage: "orca_bridge.target",
          code: "ERR_INVALID_TARGET",
          reason: `Malformed IPv6 port suffix in "${rawHost}"`,
        });
      }
      if (explicitPort === undefined) port = Number(rest.slice(1));
    }
  } else if (trimmed.includes(":")) {
    const parts = trimmed.split(":");
    if (parts.length !== 2 || !parts[0]?.trim() || !/^\d+$/.test(parts[1] ?? "")) {
      throw new BridgeProtocolError({
        stage: "orca_bridge.target",
        code: "ERR_INVALID_TARGET",
        reason: `Invalid host:port format "${rawHost}"`,
      });
    }
    host = parts[0]!.trim();
    if (explicitPort === undefined) port = Number(parts[1]!);
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new BridgeProtocolError({
      stage: "orca_bridge.target",
      code: "ERR_INVALID_TARGET",
      reason: `Port must be an integer between 1 and 65535, got ${port}`,
    });
  }
  try {
    const parsed = new URL(`ws://${host}:${port}`);
    if (!parsed.hostname) throw new Error("empty hostname");
  } catch {
    throw new BridgeProtocolError({
      stage: "orca_bridge.target",
      code: "ERR_INVALID_TARGET",
      reason: `Invalid Mac target address "${rawHost}"`,
    });
  }
  return { host, port };
}

export async function performPairHandshake(options: {
  ws: PluginWebSocketConnection;
  pairing: PairingPayload;
  initialKey: CryptoKey;
  mobileDeviceId: string;
  mobileDeviceName: string;
  platform: string;
}): Promise<{ target: PairedMacTarget; deviceKeyB64: string }> {
  const hello: PairHelloPayload = {
    kind: "pair_hello",
    protocolVersion: 1,
    pairToken: options.pairing.pairToken,
    mobileDeviceId: options.mobileDeviceId,
    mobileDeviceName: options.mobileDeviceName,
    platform: options.platform,
    sentAt: Date.now(),
  };
  const helloFrame = await sealFrame(
    options.initialKey,
    { phase: "pair", dir: "m2d", seq: 0, contextId: options.pairing.pairToken },
    JSON.stringify(hello),
  );
  await options.ws.write(JSON.stringify(helloFrame));

  const rawAck = await options.ws.read();
  if (typeof rawAck !== "string") {
    throw new BridgeProtocolError({
      stage: "orca_bridge.pair",
      code: "ERR_PAIR_ACK_MISSING",
      reason: "Mac closed connection before sending pair_ack",
    });
  }
  const parsed = JSON.parse(rawAck) as AuthErrorFrame | EncryptedWireFrame;
  if (parsed.phase === "auth_error") {
    throw new BridgeProtocolError(parsed.error);
  }
  const ackWire = validateWireFrame(parsed);
  const ackPlain = await openFrame(options.initialKey, ackWire, "d2m", "pair", options.pairing.pairToken);
  const ack = JSON.parse(ackPlain) as PairAckPayload;
  if (ack.kind !== "pair_ack" || !ack.deviceKeyB64) {
    throw new BridgeProtocolError({
      stage: "orca_bridge.pair",
      code: "ERR_INVALID_PAIR_ACK",
      reason: "Malformed pair_ack from Mac",
    });
  }
  return {
    target: {
      host: options.pairing.host,
      port: options.pairing.port,
      macId: ack.macId,
      macName: ack.deviceName,
    },
    deviceKeyB64: ack.deviceKeyB64,
  };
}

export async function performAuthHandshake(options: {
  ws: PluginWebSocketConnection;
  sessionKey: CryptoKey;
  mobileDeviceId: string;
  mobileDeviceName: string;
}): Promise<AuthAckPayload> {
  const hello: AuthHelloPayload = {
    kind: "auth_hello",
    protocolVersion: 1,
    mobileDeviceId: options.mobileDeviceId,
    mobileDeviceName: options.mobileDeviceName,
    sentAt: Date.now(),
  };
  const authFrame = await sealFrame(
    options.sessionKey,
    { phase: "auth", dir: "m2d", seq: 0, contextId: options.mobileDeviceId },
    JSON.stringify(hello),
  );
  await options.ws.write(JSON.stringify(authFrame));
  const rawAck = await options.ws.read();
  if (typeof rawAck !== "string") {
    throw new BridgeProtocolError({
      stage: "orca_bridge.auth",
      code: "ERR_AUTH_ACK_MISSING",
      reason: "Mac closed connection before auth_ack",
    });
  }
  const parsed = JSON.parse(rawAck) as AuthErrorFrame | EncryptedWireFrame;
  if (parsed.phase === "auth_error") {
    throw new BridgeProtocolError(parsed.error);
  }
  const ackWire = validateWireFrame(parsed);
  const ackPlain = await openFrame(options.sessionKey, ackWire, "d2m", "auth", options.mobileDeviceId);
  const ack = JSON.parse(ackPlain) as AuthAckPayload;
  if (ack.kind !== "auth_ack") {
    throw new BridgeProtocolError({
      stage: "orca_bridge.auth",
      code: "ERR_INVALID_AUTH_ACK",
      reason: "Malformed auth_ack from Mac",
    });
  }
  return ack;
}

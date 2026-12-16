import { existsSync } from "node:fs";

export type SendCommand = (command: string[], signal?: AbortSignal) => Promise<unknown>;

export function upstashSender(url: string, token: string): SendCommand {
  return async (command, signal) => {
    const deadline = AbortSignal.timeout(2_000);
    const response = await fetch(url, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(command),
      signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
    });
    const payload = (await response.json().catch(() => ({}))) as { result?: unknown; error?: string };
    if (payload.error) throw new Error(payload.error);
    if (!response.ok) throw new Error(`Upstash Redis returned ${response.status}`);
    return payload.result;
  };
}

export function redisTcpSender(rawUrl: string, disableOfflineQueue = false): SendCommand {
  type Client = { isOpen: boolean; connect(): Promise<unknown>; sendCommand(args: string[], options?: { abortSignal: AbortSignal }): Promise<unknown>; on(event: string, cb: (error: unknown) => void): unknown };
  let client: Client | null = null;
  let connecting: Promise<Client> | null = null;
  const connect = async (): Promise<Client> => {
    if (client?.isOpen) return client;
    if (!connecting) {
      connecting = (async () => {
        const { createClient } = await import("redis");
        const created = createClient({
          url: rawUrl,
          disableOfflineQueue,
          socket: { connectTimeout: 2_000, reconnectStrategy: (retries: number) => Math.min(retries * 500, 5_000) },
        }) as unknown as Client;
        created.on("error", () => { /* surfaced through command failures */ });
        await created.connect();
        client = created;
        return created;
      })().finally(() => {
        connecting = null;
      });
    }
    return await connecting;
  };
  return async (command, signal) => {
    // The connection can retry in the background. A caller that stopped waiting
    // must never submit a new Redis command on the eventual connection.
    const deadline = AbortSignal.timeout(2_000);
    const stop = signal ? AbortSignal.any([signal, deadline]) : deadline;
    stop.throwIfAborted();
    let abort: (() => void) | undefined;
    try {
      return await Promise.race([
        connect().then((active) => {
          stop.throwIfAborted();
          return active.sendCommand(command, { abortSignal: stop });
        }),
        new Promise((_, reject) => {
          abort = () => reject(stop.reason);
          stop.addEventListener("abort", abort, { once: true });
        }),
      ]);
    } finally {
      if (abort) stop.removeEventListener("abort", abort);
    }
  };
}

export function rewriteDockerRedisHostname(rawUrl: string): string {
  if (existsSync("/.dockerenv")) return rawUrl;
  try {
    const url = new URL(rawUrl);
    if (url.hostname === "redis") {
      url.hostname = "localhost";
      return url.toString();
    }
  } catch {
    return rawUrl;
  }
  return rawUrl;
}

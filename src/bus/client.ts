import { WebSocket } from "ws";
import { decodeMessage, type TokenDetected } from "../shared/messages.js";

export function connectBus(
  url: string,
  onMessage: (m: TokenDetected) => void,
  opts: { maxBackoffMs?: number } = {},
): { close(): void } {
  const maxBackoffMs = opts.maxBackoffMs ?? 10_000;
  let closed = false;
  let backoff = 1000;
  let ws: WebSocket | null = null;
  let timer: NodeJS.Timeout | null = null;

  const connect = (): void => {
    const sock = new WebSocket(url);
    ws = sock;
    sock.on("open", () => {
      backoff = 1000;
    });
    sock.on("message", (data) => {
      const m = decodeMessage(data.toString());
      if (m) onMessage(m);
    });
    sock.on("error", () => {});
    sock.on("close", () => {
      if (closed) return;
      timer = setTimeout(connect, Math.min(backoff, maxBackoffMs));
      backoff = Math.min(backoff * 2, maxBackoffMs);
    });
  };
  connect();

  return {
    close() {
      closed = true;
      if (timer) clearTimeout(timer);
      ws?.terminate();
    },
  };
}

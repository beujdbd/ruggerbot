import { WebSocket, WebSocketServer } from "ws";
import { encodeMessage, type TokenDetected } from "../shared/messages.js";

// Clients never send anything; keep frames tiny so a misbehaving peer is cut off fast.
const MAX_PAYLOAD = 1024;

/** Server-level errors (e.g. EADDRINUSE) go to opts.onError; without it they are thrown. */
export function startBusServer(
  port: number,
  opts: { onError?: (err: Error) => void } = {},
): {
  broadcast(m: TokenDetected): void;
  close(): Promise<void>;
} {
  const wss = new WebSocketServer({ host: "127.0.0.1", port, maxPayload: MAX_PAYLOAD });
  wss.on("error", (err) => {
    if (opts.onError) opts.onError(err);
    else throw err;
  });
  wss.on("connection", (c) => c.on("error", () => c.terminate()));
  return {
    broadcast(m) {
      const data = encodeMessage(m);
      for (const c of wss.clients) if (c.readyState === WebSocket.OPEN) c.send(data);
    },
    close() {
      return new Promise((resolve) => {
        for (const c of wss.clients) c.terminate();
        wss.close(() => resolve());
      });
    },
  };
}

import { WebSocket, WebSocketServer } from "ws";
import { encodeMessage, type TokenDetected } from "../shared/messages.js";

// Clients never send anything; keep frames tiny so a misbehaving peer is cut off fast.
const MAX_PAYLOAD = 1024;

/** Server-level errors (e.g. EADDRINUSE) go to opts.onError; without it they are thrown. */
export function startBusServer(
  port: number,
  opts: { onError?: (err: Error) => void } = {},
): {
  /** Returns the number of connected clients the message was sent to. */
  broadcast(m: TokenDetected): number;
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
      let sent = 0;
      for (const c of wss.clients) {
        if (c.readyState !== WebSocket.OPEN) continue;
        c.send(data);
        sent++;
      }
      return sent;
    },
    close() {
      return new Promise((resolve) => {
        for (const c of wss.clients) c.terminate();
        wss.close(() => resolve());
      });
    },
  };
}

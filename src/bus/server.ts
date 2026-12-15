import { WebSocket, WebSocketServer } from "ws";
import { encodeMessage, type TokenDetected } from "../shared/messages.js";

export function startBusServer(port: number): {
  broadcast(m: TokenDetected): void;
  close(): Promise<void>;
} {
  const wss = new WebSocketServer({ host: "127.0.0.1", port });
  wss.on("error", () => {});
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

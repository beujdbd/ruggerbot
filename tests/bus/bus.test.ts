import { createServer } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { connectBus } from "../../src/bus/client.js";
import { startBusServer } from "../../src/bus/server.js";
import { decodeMessage, encodeMessage, type TokenDetected } from "../../src/shared/messages.js";

const msg: TokenDetected = {
  type: "token_detected",
  mint: "Mint111",
  bondingCurve: "Curve111",
  creator: "Creator111",
  tokenProgram: "spl-token",
  symbol: "RUG",
  signature: "Sig111",
  detectedAtMs: 1_700_000_000_000,
};

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address() as { port: number };
      s.close(() => resolve(port));
    });
  });
}

function waitFor<T>(register: (cb: (v: T) => void) => void): Promise<T> {
  return new Promise((resolve) => register(resolve));
}

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

describe("messages", () => {
  it("round-trips encode/decode", () => {
    expect(decodeMessage(encodeMessage(msg))).toEqual(msg);
  });

  it("rejects invalid input", () => {
    expect(decodeMessage("{}")).toBeNull();
    expect(decodeMessage("not json")).toBeNull();
    expect(decodeMessage("null")).toBeNull();
    expect(decodeMessage(JSON.stringify({ ...msg, tokenProgram: "other" }))).toBeNull();
    expect(decodeMessage(JSON.stringify({ ...msg, detectedAtMs: "1" }))).toBeNull();
    expect(decodeMessage(JSON.stringify({ ...msg, detectedAtMs: null }))).toBeNull();
    expect(decodeMessage(JSON.stringify({ ...msg, type: "x" }))).toBeNull();
    expect(decodeMessage(JSON.stringify({ ...msg, mint: 1 }))).toBeNull();
  });
});

describe("bus", () => {
  it("delivers a broadcast to a connected client", async () => {
    const port = await freePort();
    const server = startBusServer(port);
    cleanups.push(() => server.close());
    const got = waitFor<TokenDetected>((cb) => {
      const c = connectBus(`ws://127.0.0.1:${port}`, cb, { maxBackoffMs: 200 });
      cleanups.push(() => c.close());
    });
    // retry broadcast until client has connected
    const timer = setInterval(() => server.broadcast(msg), 20);
    cleanups.push(() => clearInterval(timer));
    expect(await got).toEqual(msg);
  });

  it("reconnects after the server restarts", async () => {
    const port = await freePort();
    let server = startBusServer(port);
    const received: TokenDetected[] = [];
    let stopFirst = (): void => {};
    const first = waitFor<void>((cb) => {
      const c = connectBus(
        `ws://127.0.0.1:${port}`,
        (m) => {
          received.push(m);
          cb();
        },
        { maxBackoffMs: 200 },
      );
      cleanups.push(() => c.close());
      const t = setInterval(() => server.broadcast(msg), 20);
      cleanups.push(() => clearInterval(t));
      stopFirst = () => clearInterval(t);
    });
    await first;
    stopFirst();
    await server.close();
    server = startBusServer(port);
    cleanups.push(() => server.close());
    received.length = 0;
    const second = new Promise<void>((resolve) => {
      const t = setInterval(() => {
        server.broadcast({ ...msg, symbol: "AGAIN" });
        if (received.length > 0) {
          clearInterval(t);
          resolve();
        }
      }, 20);
      cleanups.push(() => clearInterval(t));
    });
    await second;
    expect(received[0]?.symbol).toBe("AGAIN");
  }, 5000);

  it("keeps retrying when the server is down at start-up", async () => {
    const port = await freePort();
    const got = waitFor<TokenDetected>((cb) => {
      const c = connectBus(`ws://127.0.0.1:${port}`, cb, { maxBackoffMs: 100 });
      cleanups.push(() => c.close());
    });
    await new Promise((r) => setTimeout(r, 150));
    const server = startBusServer(port);
    cleanups.push(() => server.close());
    const timer = setInterval(() => server.broadcast(msg), 20);
    cleanups.push(() => clearInterval(timer));
    expect(await got).toEqual(msg);
  }, 5000);
});

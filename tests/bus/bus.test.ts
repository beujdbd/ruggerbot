import { createServer } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { connectBus } from "../../src/bus/client.js";
import { startBusServer } from "../../src/bus/server.js";
import { decodeMessage, encodeMessage, type TokenDetected } from "../../src/shared/messages.js";

const msg: TokenDetected = {
  type: "token_detected",
  mint: "Mint111",
  bondingCurve: "Curve111",
  creator: "Creator111",
  coinCreator: "CoinCreator111",
  isMayhemMode: true,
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
    expect(decodeMessage(JSON.stringify({ ...msg, coinCreator: undefined }))).toBeNull();
    expect(decodeMessage(JSON.stringify({ ...msg, coinCreator: 1 }))).toBeNull();
    expect(decodeMessage(JSON.stringify({ ...msg, isMayhemMode: undefined }))).toBeNull();
    expect(decodeMessage(JSON.stringify({ ...msg, isMayhemMode: "true" }))).toBeNull();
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

  it("broadcast returns the number of connected clients", async () => {
    const port = await freePort();
    const server = startBusServer(port);
    cleanups.push(() => server.close());
    expect(server.broadcast(msg)).toBe(0);
    const c = connectBus(`ws://127.0.0.1:${port}`, () => {}, { maxBackoffMs: 200 });
    cleanups.push(() => c.close());
    await vi.waitFor(() => expect(server.broadcast(msg)).toBe(1));
  });

  it("reports EADDRINUSE through onError", async () => {
    const port = await freePort();
    const first = startBusServer(port);
    cleanups.push(() => first.close());
    const onError = vi.fn();
    const second = startBusServer(port, { onError });
    cleanups.push(() => second.close());
    await vi.waitFor(() => expect(onError).toHaveBeenCalled());
    expect((onError.mock.calls[0]![0] as NodeJS.ErrnoException).code).toBe("EADDRINUSE");
  });

  it("survives an oversize payload from a peer", async () => {
    const port = await freePort();
    const server = startBusServer(port);
    cleanups.push(() => server.close());
    const bad = new WebSocket(`ws://127.0.0.1:${port}`);
    bad.on("error", () => {});
    cleanups.push(() => bad.terminate());
    await new Promise<void>((r) => bad.once("open", () => r()));
    const closed = new Promise<void>((r) => bad.once("close", () => r()));
    bad.send("x".repeat(100_000));
    await closed;
    const got = waitFor<TokenDetected>((cb) => {
      const c = connectBus(`ws://127.0.0.1:${port}`, cb, { maxBackoffMs: 200 });
      cleanups.push(() => c.close());
    });
    const timer = setInterval(() => server.broadcast(msg), 20);
    cleanups.push(() => clearInterval(timer));
    expect(await got).toEqual(msg);
  });
});

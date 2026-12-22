// Photon tests cover the event subscription handshake.
import type { io } from "socket.io-client";
import { describe, expect, it, vi } from "vitest";
import { API_VERSION } from "./photon-version.js";
import { subscribePhotonEvents } from "./events.js";

type Handler = (...args: unknown[]) => void;

function fakeSocket() {
  const handlers = new Map<string, Handler>();
  const emitted: Array<{ event: string; payload: unknown; ack: Handler }> = [];
  const socket = {
    connected: false,
    on(event: string, handler: Handler) {
      handlers.set(event, handler);
      return socket;
    },
    timeout() {
      return {
        emit(event: string, payload: unknown, ack: Handler) {
          emitted.push({ event, payload, ack });
        },
      };
    },
    connect() {
      socket.connected = true;
      handlers.get("connect")?.();
      return socket;
    },
    disconnect() {
      socket.connected = false;
      return socket;
    },
    removeAllListeners() {
      handlers.clear();
      return socket;
    },
  };
  return { socket, emitted, handlers };
}

describe("subscribePhotonEvents", () => {
  it("subscribes from the saved cursor with the pinned payload version", () => {
    const { socket, emitted } = fakeSocket();
    const onSubscribed = vi.fn();
    const subscription = subscribePhotonEvents({
      origin: "https://api.test",
      projectId: "pho_prj_1",
      apiKey: "pho_sk_test",
      cursor: () => 42,
      onEvent: () => {},
      onSubscribed,
      log: () => {},
      connect: (() => socket) as unknown as typeof io,
    });

    expect(emitted).toHaveLength(1);
    expect(emitted[0]?.event).toBe("subscribe");
    expect(emitted[0]?.payload).toEqual({ startSeq: 42, apiVersion: API_VERSION });

    emitted[0]?.ack(null, { ok: true, startSeq: 42, apiVersion: API_VERSION });
    expect(onSubscribed).toHaveBeenCalledWith(42);
    expect(subscription.isSubscribed()).toBe(true);
    subscription.stop();
  });

  function subscribed(cursor = 42) {
    const fake = fakeSocket();
    const onEvent = vi.fn();
    const onSubscribed = vi.fn();
    const log = vi.fn();
    const subscription = subscribePhotonEvents({
      origin: "https://api.test",
      projectId: "pho_prj_1",
      apiKey: "pho_sk_test",
      cursor: () => cursor,
      onEvent,
      onSubscribed,
      log,
      connect: (() => fake.socket) as unknown as typeof io,
    });
    return { ...fake, onEvent, onSubscribed, log, subscription };
  }

  it("reconnects when Photon acknowledges another API date", () => {
    vi.useFakeTimers();
    try {
      const { socket, emitted, onSubscribed, log, subscription } = subscribed();
      emitted[0]?.ack(null, { ok: true, startSeq: 42, apiVersion: "2099-01-01" });
      expect(onSubscribed).not.toHaveBeenCalled();
      expect(subscription.isSubscribed()).toBe(false);
      expect(socket.connected).toBe(false);
      expect(log).toHaveBeenCalledWith(expect.stringContaining("subscription API date mismatch"));

      vi.advanceTimersByTime(30_000);
      expect(socket.connected).toBe(true);
      expect(emitted).toHaveLength(2);
      subscription.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("hands on events for the subscribed API date", () => {
    const { emitted, handlers, onEvent, subscription } = subscribed();
    emitted[0]?.ack(null, { ok: true, startSeq: 42, apiVersion: API_VERSION });
    const event = { apiVersion: API_VERSION, id: "evt_1", type: "message.received" };
    handlers.get("delivery")?.(event, { seq: 43 });
    expect(onEvent).toHaveBeenCalledWith(event, { seq: 43 });
    subscription.stop();
  });

  it("skips an event without the subscribed API date and stays connected", () => {
    const { socket, emitted, handlers, onEvent, log, subscription } = subscribed();
    emitted[0]?.ack(null, { ok: true, startSeq: 42, apiVersion: API_VERSION });
    handlers.get("delivery")?.({ id: "evt_1", type: "message.received" }, { seq: 43 });
    handlers.get("delivery")?.({ apiVersion: "2099-01-01", id: "evt_2", type: "message.received" }, { seq: 44 });

    // An empty event reaches the caller, so its cursor still moves past both.
    expect(onEvent.mock.calls).toEqual([
      [{}, { seq: 43 }],
      [{}, { seq: 44 }],
    ]);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("skipped seq 43"));
    expect(socket.connected).toBe(true);
    expect(subscription.isSubscribed()).toBe(true);
    subscription.stop();
  });
});

import { describe, it, expect, vi } from "vitest";
import { InFlightRequests, classifyBody } from "../src/transport/inFlight.js";

describe("InFlightRequests", () => {
  it("cancels the one request that matches address and id, and nothing else", () => {
    const reg = new InFlightRequests();
    const a = vi.fn();
    const other = vi.fn();
    reg.add("client-a", 7, a);
    reg.add("client-a", 8, other);
    expect(reg.cancel("client-a", 7)).toBe("cancelled");
    expect(a).toHaveBeenCalledTimes(1);
    expect(other).not.toHaveBeenCalled();
  });

  it("does not cancel a request with the same id from another address", () => {
    const reg = new InFlightRequests();
    const a = vi.fn();
    reg.add("client-a", 7, a);
    expect(reg.cancel("client-b", 7)).toBe("not_found");
    expect(a).not.toHaveBeenCalled();
  });

  it("cancels nothing when two in-flight requests share address and id", () => {
    const reg = new InFlightRequests();
    const a = vi.fn();
    const b = vi.fn();
    reg.add("same-host", 2, a);
    reg.add("same-host", 2, b);
    expect(reg.cancel("same-host", 2)).toBe("ambiguous");
    expect(a).not.toHaveBeenCalled();
    expect(b).not.toHaveBeenCalled();
  });

  it("treats the number 7 and the string '7' as different ids", () => {
    const reg = new InFlightRequests();
    const a = vi.fn();
    reg.add("same-host", 7, a);
    expect(reg.cancel("same-host", "7")).toBe("not_found");
    expect(a).not.toHaveBeenCalled();
  });

  it("forgets a request when its remove function is called, and stays empty", () => {
    const reg = new InFlightRequests();
    const a = vi.fn();
    const remove = reg.add("same-host", 1, a);
    expect(reg.size).toBe(1);
    remove();
    remove();
    expect(reg.size).toBe(0);
    expect(reg.cancel("same-host", 1)).toBe("not_found");
    expect(a).not.toHaveBeenCalled();
  });

  it("removing one of two same-key requests makes the other one cancellable again", () => {
    const reg = new InFlightRequests();
    const a = vi.fn();
    const b = vi.fn();
    const removeA = reg.add("same-host", 2, a);
    reg.add("same-host", 2, b);
    removeA();
    expect(reg.cancel("same-host", 2)).toBe("cancelled");
    expect(a).not.toHaveBeenCalled();
    expect(b).toHaveBeenCalledTimes(1);
  });
});

describe("classifyBody", () => {
  it("finds request ids and cancelled ids in a single message and in a batch", () => {
    expect(classifyBody({ jsonrpc: "2.0", id: 3, method: "tools/call", params: {} })).toEqual({ requestIds: [3], cancelledIds: [] });
    expect(classifyBody({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 3 } })).toEqual({
      requestIds: [],
      cancelledIds: [3],
    });
    expect(
      classifyBody([
        { jsonrpc: "2.0", id: "a", method: "tools/list" },
        { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: "b" } },
        { jsonrpc: "2.0", method: "notifications/initialized" },
      ]),
    ).toEqual({ requestIds: ["a"], cancelledIds: ["b"] });
  });

  it("ignores responses and malformed input instead of throwing", () => {
    for (const body of [undefined, null, 5, "x", [], [null, 1], { id: 1, result: {} }, { method: 5, id: 1 }]) {
      expect(classifyBody(body)).toEqual({ requestIds: [], cancelledIds: [] });
    }
    expect(classifyBody({ method: "notifications/cancelled", params: { requestId: null } }).cancelledIds).toEqual([]);
    expect(classifyBody({ method: "notifications/cancelled", params: { requestId: {} } }).cancelledIds).toEqual([]);
    expect(classifyBody({ method: "notifications/cancelled" }).cancelledIds).toEqual([]);
    // A request that happens to be named like the notification is a request, not a cancellation.
    expect(classifyBody({ id: 9, method: "notifications/cancelled", params: { requestId: 1 } })).toEqual({ requestIds: [9], cancelledIds: [] });
  });
});

/**
 * In-flight JSON-RPC requests of the stateless HTTP transport, so that a
 * `notifications/cancelled` message can stop the request it names.
 *
 * Why this exists: in stateless mode every POST gets its own server object.
 * The official MCP client does not hang up the original POST when a call is
 * cancelled or times out; it sends `notifications/cancelled` as a separate
 * POST. That POST reaches a fresh server object that knows nothing about the
 * original request, so without this registry the model call runs to the end.
 *
 * Without sessions the only thing that ties the two POSTs together is the
 * client address and the JSON-RPC request id. Request ids are small integers
 * that every client counts from zero, so two clients behind one address can
 * use the same id at the same time. The rule is therefore strict: a
 * cancellation is applied only when exactly one in-flight request matches the
 * address and the id. When several match, nothing is cancelled.
 */
export type JsonRpcId = string | number;

export class InFlightRequests {
  private readonly byKey = new Map<string, Set<() => void>>();

  private static key(address: string, id: JsonRpcId): string {
    // The type is part of the key: the number 7 and the string "7" are different ids.
    return `${address}\n${typeof id}\n${String(id)}`;
  }

  /** Registers an in-flight request. Returns a function that removes it again. */
  add(address: string, id: JsonRpcId, abort: () => void): () => void {
    const key = InFlightRequests.key(address, id);
    let set = this.byKey.get(key);
    if (!set) {
      set = new Set();
      this.byKey.set(key, set);
    }
    set.add(abort);
    return () => {
      const current = this.byKey.get(key);
      if (!current) return;
      current.delete(abort);
      if (current.size === 0) this.byKey.delete(key);
    };
  }

  /**
   * Aborts the request with this address and id when exactly one is in flight.
   * Returns what happened, for tests and logs.
   */
  cancel(address: string, id: JsonRpcId): "cancelled" | "not_found" | "ambiguous" {
    const set = this.byKey.get(InFlightRequests.key(address, id));
    if (!set || set.size === 0) return "not_found";
    if (set.size > 1) return "ambiguous";
    const [abort] = [...set];
    abort!();
    return "cancelled";
  }

  /** Number of in-flight requests (all addresses). */
  get size(): number {
    let n = 0;
    for (const set of this.byKey.values()) n += set.size;
    return n;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isId(value: unknown): value is JsonRpcId {
  return typeof value === "string" || (typeof value === "number" && Number.isFinite(value));
}

/** Splits a parsed POST body into the request ids it starts and the request ids it cancels. */
export function classifyBody(body: unknown): { requestIds: JsonRpcId[]; cancelledIds: JsonRpcId[] } {
  const messages = Array.isArray(body) ? body : [body];
  const requestIds: JsonRpcId[] = [];
  const cancelledIds: JsonRpcId[] = [];
  for (const message of messages) {
    if (!isRecord(message) || typeof message.method !== "string") continue;
    if (isId(message.id)) {
      requestIds.push(message.id);
      continue;
    }
    if (message.method === "notifications/cancelled" && isRecord(message.params) && isId(message.params.requestId)) {
      cancelledIds.push(message.params.requestId);
    }
  }
  return { requestIds, cancelledIds };
}

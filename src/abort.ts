import { AsyncLocalStorage } from "node:async_hooks";

/**
 * The cancellation signal of the call that is running (an MCP request that the client cancelled). The server runs a
 * tool inside `withSignal`; the page runners and the long loops read it with `currentSignal`, so a cancelled call
 * closes its browser and stops instead of running to the end.
 */

const store = new AsyncLocalStorage<AbortSignal>();

export function withSignal<T>(signal: AbortSignal | undefined, fn: () => T): T {
  return signal ? store.run(signal, fn) : fn();
}

export const currentSignal = (): AbortSignal | undefined => store.getStore();

export class CancelledError extends Error {
  constructor(message = "cancelled by the client") {
    super(message);
    this.name = "CancelledError";
  }
}

/** Throws when the running call was cancelled. */
export function throwIfCancelled(signal: AbortSignal | undefined = currentSignal()): void {
  if (signal?.aborted) throw new CancelledError();
}

/**
 * Gives the event loop a turn (so a ping or a cancellation gets through) when the last one was more than `everyMs`
 * ago, then throws when the call was cancelled. Cheap to call in a loop.
 */
let lastYield = Date.now();
export async function breathe(everyMs = 40): Promise<void> {
  const now = Date.now();
  if (now - lastYield < everyMs) return;
  await new Promise<void>((r) => setImmediate(r));
  lastYield = Date.now();
  throwIfCancelled();
}

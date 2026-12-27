/**
 * @fileoverview Serialize DuckDB table replacements without blocking unrelated writes.
 * @module mcp-server/tools/table-write
 */
import type { Context } from '@cyanheads/mcp-ts-core';

/** Presence means one writer is active. The set contains only live waiters in arrival order. */
const writers = new Map<string, Set<() => void>>();

/** Keep a single writer through commit or rollback, including while consuming a row stream. */
export async function withTableWrite<T>(
  canvasId: string,
  table: string,
  ctx: Context,
  write: () => Promise<T>,
): Promise<T> {
  const { signal } = ctx;
  signal.throwIfAborted();
  // DuckDB identifiers are case-insensitive, even when quoted.
  const key = JSON.stringify([ctx.tenantId, canvasId, table.toLowerCase()]);
  const active = writers.get(key);
  const queue = active ?? new Set<() => void>();
  if (!active) writers.set(key, queue);
  else {
    await new Promise<void>((resolve, reject) => {
      function grant() {
        signal.removeEventListener('abort', cancel);
        resolve();
      }
      function cancel() {
        queue.delete(grant);
        reject(signal.reason);
      }
      queue.add(grant);
      signal.addEventListener('abort', cancel, { once: true });
    });
  }
  try {
    signal.throwIfAborted();
    return await write();
  } finally {
    const next = queue.values().next().value;
    if (next) {
      queue.delete(next);
      next();
    } else writers.delete(key);
  }
}

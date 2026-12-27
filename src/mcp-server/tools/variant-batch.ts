/**
 * @fileoverview Order-preserving selection for nuclear and mitochondrial variant lookups.
 * @module mcp-server/tools/variant-batch
 */
import { getVariantBatchCap } from '@/config/server-config.js';

/** Distinct upstream lookups allowed, including failed lookups. */
export const VARIANT_LOOKUP_LIMIT = getVariantBatchCap();
/** Preserve larger operator-configured batches while accepting panels for deferral. */
export const VARIANT_INPUT_LIMIT = Math.max(500, VARIANT_LOOKUP_LIMIT);

/** Resolve ids once, then replay results in items order. Null indices fail locally. */
export function selectVariantBatch(
  variants: readonly string[],
  canonicalize: (value: string) => string | null,
) {
  const selected = new Map<string, number>();
  const items: { variant: string; index: number | null }[] = [];
  const deferred: string[] = [];
  for (const variant of variants) {
    const id = canonicalize(variant);
    if (id === null) {
      items.push({ variant, index: null });
      continue;
    }
    let index = selected.get(id);
    if (index === undefined) {
      if (selected.size === VARIANT_LOOKUP_LIMIT) {
        deferred.push(variant);
        continue;
      }
      index = selected.size;
      selected.set(id, index);
    }
    items.push({ variant, index });
  }
  return { ids: [...selected.keys()], items, deferred };
}

/** Continuation instructions for a batch with deferred entries. */
export function deferredNotice(deferred: readonly string[]): string {
  return `Deferred ${deferred.length} variant ID(s). Pass deferred as variants on the next call.`;
}

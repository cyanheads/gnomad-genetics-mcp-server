/**
 * @fileoverview Build-specific gnomAD gene warnings and suggested symbol matches.
 * @module services/gnomad/gene-annotations
 */
import { type Context, z } from '@cyanheads/mcp-ts-core';
import { McpError, notFound } from '@cyanheads/mcp-ts-core/errors';
import { BoundedCache, escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import type { GnomadService } from './gnomad-service.js';
import { ENSEMBL_GENE_ID } from './identifier-normalization.js';
import type { ReferenceGenome } from './types.js';

const explanations = new Map([
  ['chip', 'clonal hematopoiesis can add somatic variants to population counts'],
  ['low_exome_coverage', 'poor v4 exome coverage can affect frequencies and constraint'],
  [
    'low_exome_mapping_quality',
    'poor v4 exome mapping quality can affect frequencies and constraint',
  ],
  [
    'v4_low_coverage_trancript',
    'poor v4 exome coverage of the MANE Select or canonical transcript can affect frequencies and constraint',
  ],
]);

/** Verbatim gene warnings, independent of variant and constraint flags. */
export const geneFlagsField = z
  .array(z.string())
  .nullable()
  .describe(
    'gnomAD gene warnings for the build. Empty when none, null when unavailable or the target has no single gene.',
  );

/** Include the codes even if gnomAD adds a flag the server does not recognize. */
export function geneFlagNotice(flags: readonly string[] | null): string | undefined {
  if (flags === null) return 'gnomAD gene warnings are unavailable.';
  if (!flags.length) return;
  return `Gene warnings: ${flags.map((flag) => (explanations.has(flag) ? `${flag} — ${explanations.get(flag)}` : flag)).join('; ')}.`;
}

/** A region has no unique gene. Distinguish that unknown from a confirmed empty list. */
export function geneFlagsText(flags: readonly string[] | null): string {
  return `**Gene flags:** ${flags == null ? 'Not available' : flags.map(escapeMarkdownInline).join(', ') || 'none'}`;
}

/** Keep optional lookups inside the primary request's deadline. */
export async function optionalLookup<T>(
  request: () => Promise<T>,
  ctx: Context,
): Promise<T | null> {
  ctx.signal.throwIfAborted();
  try {
    const value = await request();
    ctx.signal.throwIfAborted();
    return value;
  } catch (error) {
    ctx.signal.throwIfAborted();
    if (
      !(error instanceof McpError) ||
      error.name === 'AbortError' ||
      error.data?.reason === 'request_cancelled'
    )
      throw error;
    ctx.log.warning('Optional gnomAD annotation unavailable.', { reason: error.data?.reason });
    return null;
  }
}

const flagsSchema = z.record(
  z.string(),
  z.object({ gene_id: z.string(), flags: z.array(z.string()).nullish() }).nullable(),
);
const FLAGS_PER_QUERY = 25;
const caches = new WeakMap<GnomadService, BoundedCache<string[]>>();

/** Alias distinct gene IDs in bounded requests. Missing entries are unknown, never empty. */
export async function lookupGeneFlags(
  svc: GnomadService,
  ids: readonly string[],
  build: ReferenceGenome,
  ctx: Context,
  deadline: number,
): Promise<Map<string, string[]>> {
  const flags = new Map<string, string[]>();
  ctx.signal.throwIfAborted();
  let cache = caches.get(svc);
  if (!cache) {
    cache = new BoundedCache<string[]>({
      name: 'gnomad.geneFlags',
      maxBytes: 4 * 1024 * 1024,
      ttlMs: 24 * 60 * 60 * 1000,
    });
    caches.set(svc, cache);
  }
  const missing: string[] = [];
  for (const id of new Set(ids)) {
    const cached = cache.get(`${build}:${id}`);
    if (cached) flags.set(id, [...cached]);
    else missing.push(id);
  }
  for (let i = 0; i < missing.length; i += FLAGS_PER_QUERY) {
    const chunk = missing.slice(i, i + FLAGS_PER_QUERY);
    const args = chunk.map((_, index) => `$g${index}: String!`).join(', ');
    const roots = chunk
      .map(
        (_, index) =>
          `g${index}: gene(gene_id:$g${index}, reference_genome:$referenceGenome) { gene_id flags }`,
      )
      .join('\n');
    const variables = Object.fromEntries(chunk.map((id, index) => [`g${index}`, id]));
    const data = await optionalLookup(
      () =>
        svc.graphql(
          `query GnomadGeneFlags($referenceGenome: ReferenceGenomeId!, ${args}) { ${roots} }`,
          { ...variables, referenceGenome: build },
          flagsSchema,
          'gnomad.geneFlags',
          ctx,
          { deadline, maxRetries: 0 },
        ),
      ctx,
    );
    if (!data) continue;
    chunk.forEach((id, index) => {
      const hit = data[`g${index}`];
      if (hit?.gene_id === id && hit.flags) {
        flags.set(id, hit.flags);
        cache.set(`${build}:${id}`, [...hit.flags]);
      }
    });
  }
  return flags;
}

const searchSchema = z.object({
  gene_search: z.array(z.object({ symbol: z.string(), ensembl_id: z.string() })),
});
const searchQuery =
  'query GnomadGeneSearch($query: String!, $referenceGenome: ReferenceGenomeId!) { gene_search(query: $query, reference_genome: $referenceGenome) { symbol ensembl_id } }';

/** Suggest without resolving a prefix or alias on the caller's behalf. */
export async function geneSuggestions(
  svc: GnomadService,
  gene: string,
  build: ReferenceGenome,
  ctx: Context,
  deadline: number,
) {
  if (!gene.replaceAll('"', '').trim() || ENSEMBL_GENE_ID.test(gene)) return;
  const result = await optionalLookup(
    () =>
      svc.graphql(
        searchQuery,
        { query: gene, referenceGenome: build },
        searchSchema,
        'gnomad.geneSearch',
        ctx,
        { deadline, maxRetries: 0 },
      ),
    ctx,
  );
  const candidates = result?.gene_search
    .filter((hit) => hit.symbol.toUpperCase() !== gene.toUpperCase())
    .map(({ symbol, ensembl_id }) => ({ symbol, gene_id: ensembl_id }));
  if (!candidates?.length) return;
  return {
    candidates,
    message: `Possible symbols (including prefix matches, not exhaustive): ${candidates.map((c) => `${c.symbol} (${c.gene_id})`).join(', ')}.`,
  };
}

/** Preserve the miss even when the suggestion lookup fails. */
export async function throwGeneNotFound(
  svc: GnomadService,
  gene: string,
  build: ReferenceGenome,
  ctx: Context,
  deadline: number,
): Promise<never> {
  const hints = await geneSuggestions(svc, gene, build, ctx, deadline);
  throw notFound(`Gene "${gene}" not found in ${build}.${hints ? ` ${hints.message}` : ''}`, {
    reason: 'gene_not_found',
    retryable: false,
    gene,
    ...(hints
      ? {
          candidates: hints.candidates,
          recovery: {
            hint: 'Retry with the intended gene, or resolve its symbol elsewhere if none matches.',
          },
        }
      : {}),
  });
}

/** Only a confirmed symbol miss warrants a suggestion. Run after releasing the stream slot. */
export function suggestOnGeneMiss(
  error: unknown,
  svc: GnomadService,
  gene: string,
  build: ReferenceGenome,
  ctx: Context,
  deadline: number,
): Promise<never> {
  if (error instanceof McpError && error.data?.reason === 'gene_not_found')
    return throwGeneNotFound(svc, gene, build, ctx, deadline);
  throw error;
}

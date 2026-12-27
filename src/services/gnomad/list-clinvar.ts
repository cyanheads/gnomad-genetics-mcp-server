/**
 * @fileoverview Exact gnomAD variant IDs in a target's ClinVar snapshot.
 * @module services/gnomad/list-clinvar
 */
import { type Context, z } from '@cyanheads/mcp-ts-core';
import { UPSTREAM_CALL_BUDGET_MS } from '@/services/upstream-deadline.js';
import { optionalLookup } from './gene-annotations.js';
import type { GnomadService } from './gnomad-service.js';
import type { GenomeTarget } from './types.js';

const record = z.object({
  variant_id: z.string().min(1),
  clinical_significance: z.string().nullable(),
  review_status: z.string().nullable(),
  gold_stars: z.number().int().min(0).max(4).nullable(),
  clinvar_variation_id: z.string().nullable(),
});
const response = z.object({
  meta: z.object({ clinvar_release_date: z.string().nullish() }).nullish(),
  target: z.object({ clinvar_variants: z.array(record) }),
});
const targets = {
  symbol: ['$gene:String!', 'gene(gene_symbol:$gene'],
  id: ['$gene:String!', 'gene(gene_id:$gene'],
  transcript: ['$transcriptId:String!', 'transcript(transcript_id:$transcriptId'],
  region: [
    '$chrom:String!, $start:Int!, $stop:Int!',
    'region(chrom:$chrom, start:$start, stop:$stop',
  ],
} as const;

/** Use the primary query's normalized variables and reserve most of the deadline for the stream. */
export async function listClinvar(
  svc: GnomadService,
  kind: GenomeTarget['kind'],
  byId: boolean,
  variables: Record<string, unknown>,
  ctx: Context,
  deadline: number,
) {
  const [args, root] = targets[kind === 'gene' ? (byId ? 'id' : 'symbol') : kind];
  const query = `query GnomadListClinvar(${args}, $referenceGenome: ReferenceGenomeId!) {
 meta { clinvar_release_date }
 target: ${root}, reference_genome:$referenceGenome) {
 clinvar_variants { variant_id clinical_significance review_status gold_stars clinvar_variation_id }
 }
 }`;
  const data = await optionalLookup(
    () =>
      svc.graphql(query, variables, response, 'gnomad.listClinvar', ctx, {
        deadline: deadline - Math.floor((UPSTREAM_CALL_BUDGET_MS * 2) / 3),
        maxRetries: 0,
      }),
    ctx,
  );
  if (!data) return null;
  const rows = new Map<string, z.infer<typeof record>>();
  for (const row of data.target.clinvar_variants) {
    const previous = rows.get(row.variant_id);
    if (previous && JSON.stringify(previous) !== JSON.stringify(row)) return null;
    rows.set(row.variant_id, row);
  }
  return { rows, release: data.meta?.clinvar_release_date ?? null };
}

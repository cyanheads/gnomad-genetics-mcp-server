/**
 * @fileoverview Gene and interval overlap queries against the separate gnomAD-SV datasets.
 * @module services/gnomad/structural-variants
 */
import { type Context, z } from '@cyanheads/mcp-ts-core';
import { UPSTREAM_CALL_BUDGET_MS } from '../upstream-deadline.js';
import { throwGeneNotFound } from './gene-annotations.js';
import { getGnomadService, parseRegion } from './gnomad-service.js';
import { ENSEMBL_GENE_ID } from './identifier-normalization.js';
import { mitochondrialUnsupported } from './mitochondrial-unsupported.js';
import type { ReferenceGenome } from './types.js';

/** StructuralVariantDatasetId is independent of DatasetId. */
export const structuralDatasets = [
  'gnomad_sv_r4',
  'gnomad_sv_r2_1',
  'gnomad_sv_r2_1_controls',
  'gnomad_sv_r2_1_non_neuro',
] as const;

const optionalNumber = z.number().nullable().default(null);
const optionalText = z.string().nullable().default(null);

/** Preserve both intervals as returned. Some translocations match only on chrom2. */
export const structuralRow = z.object({
  variant_id: z.string().describe('Structural variant identifier.'),
  type: optionalText.describe('Event type, such as DEL, DUP, INV, INS, CPX or BND.'),
  chrom: z.string().describe('First chromosome.'),
  pos: z.number().describe('First interval start in bp.'),
  end: z.number().describe('First interval end in bp. In SQL use end_pos because END is reserved.'),
  length: optionalNumber.describe(
    'Reported length in bp. A negative sentinel such as −1 is not a measured size.',
  ),
  consequence: optionalText.describe('gnomAD consequence for this query.'),
  ac: z.number().describe('Alternate allele count.'),
  an: z.number().describe('Allele number.'),
  af: optionalNumber.describe('Reported allele frequency as a fraction.'),
  ac_hom: optionalNumber.describe('Homozygote count.'),
  ac_hemi: optionalNumber.describe('Hemizygote count.'),
  filters: optionalText.describe(
    'QC filters as a JSON array string. [] means passed, null means unknown.',
  ),
  chrom2: optionalText.describe('Second chromosome when reported.'),
  pos2: optionalNumber.describe('Second interval start in bp.'),
  end2: optionalNumber.describe('Second interval end in bp.'),
});

const selection =
  'structural_variants(dataset:$dataset){variant_id type chrom pos end length consequence ac an af ac_hom ac_hemi filters chrom2 pos2 end2}';
const rows = z.array(
  structuralRow.extend({
    filters: z
      .array(z.string())
      .nullish()
      .transform((value) => (value == null ? null : JSON.stringify(value))),
  }),
);
const geneResponse = z.object({
  gene: z.object({ chrom: z.string(), structural_variants: rows }).nullable(),
});
const regionResponse = z.object({ region: z.object({ structural_variants: rows }) });

/** Validate the interval before dispatch, or resolve a gene only on its SV dataset’s build. */
export async function listStructuralVariants(
  target: { kind: 'gene' | 'region'; value: string },
  dataset: (typeof structuralDatasets)[number],
  ctx: Context,
) {
  const svc = getGnomadService();
  const referenceGenome: ReferenceGenome = dataset === 'gnomad_sv_r4' ? 'GRCh38' : 'GRCh37';
  const deadline = Date.now() + UPSTREAM_CALL_BUDGET_MS;
  if (target.kind === 'region') {
    const coords = parseRegion(target.value, 10_000_000);
    const data = await svc.graphql(
      `query StructuralRegion($chrom:String!,$start:Int!,$stop:Int!,$dataset:StructuralVariantDatasetId!,$referenceGenome:ReferenceGenomeId!){
    region(chrom:$chrom,start:$start,stop:$stop,reference_genome:$referenceGenome){${selection}}
  }`,
      { ...coords, dataset, referenceGenome },
      regionResponse,
      'gnomad.structuralRegion',
      ctx,
      { deadline, relayRegionRejections: true },
    );
    return { referenceGenome, rows: data.region.structural_variants };
  }
  const key = ENSEMBL_GENE_ID.test(target.value) ? 'gene_id' : 'gene_symbol';
  const data = await svc.graphql(
    `query StructuralGene($gene:String!,$dataset:StructuralVariantDatasetId!,$referenceGenome:ReferenceGenomeId!){
   gene(${key}:$gene,reference_genome:$referenceGenome){chrom ${selection}}
 }`,
    { gene: target.value, dataset, referenceGenome },
    geneResponse,
    'gnomad.structuralGene',
    ctx,
    { deadline, absentRoot: 'gene' },
  );
  if (!data.gene) return throwGeneNotFound(svc, target.value, referenceGenome, ctx, deadline);
  if (data.gene.chrom === 'M' || data.gene.chrom === 'MT')
    throw mitochondrialUnsupported(`Gene "${target.value}"`);
  return { referenceGenome, rows: data.gene.structural_variants };
}

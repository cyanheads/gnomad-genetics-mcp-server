/**
 * @fileoverview gnomAD mitochondrial detail and gene summary queries.
 * @module services/gnomad/mitochondrial-variants
 */
import { type Context, z } from '@cyanheads/mcp-ts-core';
import { validationError } from '@cyanheads/mcp-ts-core/errors';
import { UPSTREAM_CALL_BUDGET_MS } from '../upstream-deadline.js';
import { throwGeneNotFound } from './gene-annotations.js';
import { getGnomadService } from './gnomad-service.js';
import { ENSEMBL_GENE_ID } from './identifier-normalization.js';

/** Only these parent releases serve mitochondrial variants. */
export const mitochondrialDatasets = ['gnomad_r4', 'gnomad_r3'] as const;
type Dataset = (typeof mitochondrialDatasets)[number];
const optionalText = z.string().nullable().default(null);
const optionalNumber = z.number().nullable().default(null);
const strings = z.array(z.string()).nullable().default(null);
const counts = {
  ac_het: optionalNumber.describe('Heteroplasmic carriers.'),
  ac_hom: optionalNumber.describe('Homoplasmic carriers.'),
  an: optionalNumber.describe('Individuals with a genotype call.'),
};
const common = {
  variant_id: z.string().describe('Canonical M-pos-ref-alt identifier.'),
  pos: z.number().describe('1-based position on chromosome M.'),
  ...counts,
  max_heteroplasmy: optionalNumber.describe(
    'Highest alternate fraction in a carrier, from 0 to 1.',
  ),
};
const transcript = {
  gene_id: optionalText.describe('Ensembl gene ID.'),
  gene_symbol: optionalText.describe('Gene symbol.'),
  transcript_id: optionalText.describe('Ensembl transcript ID.'),
  hgvsc: optionalText.describe('Transcript HGVS.'),
  hgvsp: optionalText.describe('Protein HGVS.'),
  lof: optionalText.describe('LOFTEE prediction.'),
  lof_filter: optionalText.describe('LOFTEE filter.'),
  lof_flags: optionalText.describe('LOFTEE flags.'),
};

/** Scalar summary fields have identical values in previews and SQL. */
export const mitochondrialRow = z.object({
  ...common,
  ...transcript,
  consequence: optionalText.describe('Reported consequence for the gene.'),
  filters: optionalText.describe(
    'QC filters as a JSON array string. [] means passed, null means unknown.',
  ),
  flags: optionalText.describe('Additional warnings as a JSON array string.'),
  rsids: optionalText.describe('dbSNP IDs as a JSON array string.'),
});

const histogram = z.object({
  bin_edges: z.array(z.number()).describe('Heteroplasmy fraction boundaries.'),
  bin_freq: z.array(z.number()).describe('Carrier counts in successive bins.'),
  n_smaller: optionalNumber.describe('Count below the first boundary.'),
  n_larger: optionalNumber.describe('Count above the last boundary.'),
});

/** Detail fields preserve all reported transcript consequences and group counts. */
export const mitochondrialDetail = z.object({
  ...common,
  filters: strings.describe('QC filters. [] means passed, null means unknown.'),
  flags: strings.describe('Additional warnings.'),
  rsids: z.array(z.string().nullable()).nullable().default(null).describe('dbSNP identifiers.'),
  haplogroup_defining: z
    .boolean()
    .nullable()
    .default(null)
    .describe('Whether this is a marker of a maternal lineage.'),
  mitotip_score: optionalNumber.describe('MitoTIP tRNA score.'),
  mitotip_trna_prediction: optionalText.describe('MitoTIP prediction.'),
  pon_mt_trna_prediction: optionalText.describe('PON-mt-tRNA prediction.'),
  pon_ml_probability_of_pathogenicity: optionalNumber.describe(
    'PON model probability, from 0 to 1.',
  ),
  heteroplasmy_distribution: histogram
    .nullable()
    .default(null)
    .describe('Distribution of alternate fractions.'),
  haplogroups: z
    .array(
      z
        .object({
          id: optionalText.describe('Mitochondrial haplogroup.'),
          ...counts,
          faf: optionalNumber.describe('Reported filtering allele frequency.'),
          faf_hom: optionalNumber.describe('Homoplasmic filtering allele frequency.'),
        })
        .describe('One haplogroup.'),
    )
    .nullable()
    .default(null)
    .describe('Counts by maternal lineage.'),
  populations: z
    .array(
      z
        .object({
          id: z.string().describe('Population ID.'),
          ...counts,
          heteroplasmy_distribution: histogram.describe('Distribution within this population.'),
        })
        .describe('One population.'),
    )
    .describe('Counts by population.'),
  transcript_consequences: z
    .array(
      z
        .object({
          ...transcript,
          hgvs: optionalText.describe('HGVS annotation.'),
          major_consequence: optionalText.describe('Major consequence on this transcript.'),
          consequence_terms: strings.describe('All consequence terms.'),
        })
        .describe('One affected transcript.'),
    )
    .nullable()
    .default(null)
    .describe('Consequences by transcript.'),
});

const baseFields = 'variant_id pos ac_het ac_hom an max_heteroplasmy filters flags rsids';
const transcriptFields = 'gene_id gene_symbol transcript_id hgvsc hgvsp lof lof_filter lof_flags';
const distribution = 'heteroplasmy_distribution { bin_edges bin_freq n_smaller n_larger }';
const detailQuery = `query MitochondrialVariant($variantId:String!,$dataset:DatasetId!){
 mitochondrial_variant(variant_id:$variantId,dataset:$dataset){
   ${baseFields} haplogroup_defining mitotip_score mitotip_trna_prediction pon_mt_trna_prediction pon_ml_probability_of_pathogenicity
   ${distribution}
   haplogroups { id ac_het ac_hom an faf faf_hom }
   populations { id ac_het ac_hom an ${distribution} }
   transcript_consequences { ${transcriptFields} hgvs major_consequence consequence_terms }
 }
}`;
const detailResponse = z.object({ mitochondrial_variant: mitochondrialDetail.nullable() });

/** ClinVar takes the resolved coordinate ID even for an rsID lookup. */
export async function getMitochondrialVariant(
  variantId: string,
  dataset: Dataset,
  ctx: Context,
  deadline: number,
) {
  const svc = getGnomadService();
  const { mitochondrial_variant: record } = await svc.graphql(
    detailQuery,
    { variantId, dataset },
    detailResponse,
    'gnomad.mitochondrialVariant',
    ctx,
    { deadline, absentRoot: 'mitochondrial_variant' },
  );
  if (!record) return null;
  const { clinvar, unavailable } = await svc.lookupClinvar(
    record.variant_id,
    svc.resolveDatasetContext(dataset),
    ctx,
    deadline,
  );
  return { ...record, clinvar, clinvar_unavailable: unavailable };
}

const jsonList = strings.transform((values) => (values === null ? null : JSON.stringify(values)));
const geneResponse = z.object({
  gene: z
    .object({
      chrom: z.string(),
      mitochondrial_variants: z.array(
        mitochondrialRow.extend({ filters: jsonList, flags: jsonList, rsids: jsonList }),
      ),
    })
    .nullable(),
});

/** gnomAD lists the full gene without paging, on GRCh38 for both releases. */
export async function listMitochondrialVariants(gene: string, dataset: Dataset, ctx: Context) {
  const svc = getGnomadService();
  const deadline = Date.now() + UPSTREAM_CALL_BUDGET_MS;
  const key = ENSEMBL_GENE_ID.test(gene) ? 'gene_id' : 'gene_symbol';
  const data = await svc.graphql(
    `query MitochondrialGene($gene:String!,$dataset:DatasetId!){
  gene(${key}:$gene,reference_genome:GRCh38){chrom mitochondrial_variants(dataset:$dataset){${baseFields} ${transcriptFields} consequence}}
 }`,
    { gene, dataset },
    geneResponse,
    'gnomad.mitochondrialGene',
    ctx,
    { deadline, absentRoot: 'gene' },
  );
  if (!data.gene) return throwGeneNotFound(svc, gene, 'GRCh38', ctx, deadline);
  if (data.gene.chrom !== 'M' && data.gene.chrom !== 'MT')
    throw validationError(
      'Mitochondrial gene required. Use gnomad_list_gene_variants for a nuclear gene.',
      { reason: 'invalid_target', retryable: false },
    );
  return data.gene.mitochondrial_variants;
}

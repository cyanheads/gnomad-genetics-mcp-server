/**
 * @fileoverview gnomad_list_structural_variants — overlap and QC for gnomAD-SV.
 * @module mcp-server/tools/definitions/gnomad-list-structural-variants.tool
 */
import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import { normalizeIdentifier } from '@/services/gnomad/identifier-normalization.js';
import {
  listStructuralVariants,
  structuralDatasets,
  structuralRow,
} from '@/services/gnomad/structural-variants.js';
import { rowSchema } from '../canvas-staging.js';
import { type CountLimit, limitSchema } from '../count-limit.js';
import { normalizedRegion, optionalGeneField, REGION_REGEX } from '../shared-schemas.js';
import { pageCanvas, pageFields, stagingGuidance, variantPage } from '../variant-page.js';

const limit: CountLimit = { tool: 'gnomad_list_structural_variants', default: 25, cap: 3000 };
const integer = { type: 'BIGINT', nullable: false } as const;
const optionalInteger = { type: 'BIGINT', nullable: true } as const;
const text = { type: 'VARCHAR', nullable: true } as const;
// The canvas SQL gate reserves END. Keep the public interval fields unchanged.
function sqlRow({ end, ...row }: z.infer<typeof structuralRow>) {
  return { ...row, end_pos: end };
}
const schema = rowSchema<ReturnType<typeof sqlRow>>({
  variant_id: { type: 'VARCHAR', nullable: false },
  type: text,
  chrom: { type: 'VARCHAR', nullable: false },
  pos: integer,
  end_pos: integer,
  length: optionalInteger,
  consequence: text,
  ac: integer,
  an: integer,
  af: { type: 'DOUBLE', nullable: true },
  ac_hom: optionalInteger,
  ac_hemi: optionalInteger,
  filters: text,
  chrom2: text,
  pos2: optionalInteger,
  end2: optionalInteger,
});

/** Lists structural alleles, including unresolved events unless pass_only is set. */
export const gnomadListStructuralVariants = tool('gnomad_list_structural_variants', {
  title: 'gnomad-genetics-mcp-server: list structural variants',
  description: `List gnomAD genome structural variants for exactly one gene or region. Compare by overlap because breakpoints can differ. Test both chrom/pos/end and chrom2/pos2/end2: a chr17 query can return a breakend starting on chr2. In the staged table, end is named end_pos. Read filters before interpreting frequency or consequence. QC-failed events can be unresolved even at high frequency. Exome CNVs use different sample counts and are excluded.${stagingGuidance}\nData source: gnomAD (Broad Institute) — https://gnomad.broadinstitute.org/`,
  annotations: { readOnlyHint: true, openWorldHint: true, idempotentHint: true },
  input: z.object({
    gene: optionalGeneField,
    region: normalizedRegion(
      z.union([z.literal(''), z.string().regex(REGION_REGEX).describe('chrom-start-stop.')]),
    )
      .optional()
      .describe(
        '1-based inclusive nuclear interval, e.g. 17-43044295-43170245. Stop minus start must be under 10,000,000 bp.',
      ),
    dataset: z
      .enum(structuralDatasets)
      .default('gnomad_sv_r4')
      .describe('gnomad_sv_r4 uses GRCh38. All gnomad_sv_r2_1 datasets use GRCh37.'),
    type: z
      .string()
      .trim()
      .optional()
      .describe('Keep this event type, e.g. DEL or BND (exact, case-insensitive).'),
    consequence: z
      .string()
      .trim()
      .optional()
      .describe('Keep this consequence, e.g. lof or intronic (exact, case-insensitive).'),
    max_af: z
      .number()
      .min(0)
      .max(1)
      .optional()
      .describe('Maximum allele frequency, inclusive. Keep unknown frequencies with a notice.'),
    pass_only: z
      .boolean()
      .default(false)
      .describe('Keep only confirmed QC passes. By default retain failed and unknown QC.'),
    offset: z
      .int()
      .min(0)
      .default(0)
      .describe('Zero-based index among matches. Continue with next_offset.'),
    limit: limitSchema(limit, 'Matching variants per page.'),
    canvas_id: pageCanvas,
  }),
  output: z.object({
    target: z.string().describe('Normalized gene or region.'),
    target_kind: z.enum(['gene', 'region']).describe('Kind of target.'),
    dataset: z.enum(structuralDatasets).describe('Structural variant dataset.'),
    reference_genome: z.enum(['GRCh37', 'GRCh38']).describe('Coordinate build.'),
    filters: z
      .object({
        type: z.string().nullable().describe('Type filter.'),
        consequence: z.string().nullable().describe('Consequence filter.'),
        max_af: z.number().nullable().describe('AF ceiling.'),
        pass_only: z.boolean().describe('Whether only QC passes were kept.'),
      })
      .describe('Filters applied before paging.'),
    qc_filtered: z.number().describe('Matches failing QC before pass_only, across all pages.'),
    preview: z
      .array(structuralRow.describe('One structural variant.'))
      .describe('Current page in gnomAD order.'),
    ...pageFields,
  }),
  enrichment: {
    notice: z.string().optional().describe('QC, unknown AF, limit, paging and staging guidance.'),
  },
  enrichmentTrailer: { notice: { render: escapeMarkdownInline } },
  errors: [
    {
      reason: 'invalid_target',
      code: JsonRpcErrorCode.ValidationError,
      when: 'Both targets or neither supplied.',
      recovery: 'Supply a gene or a region, never both.',
    },
    {
      reason: 'invalid_region',
      code: JsonRpcErrorCode.ValidationError,
      when: 'Invalid chromosome or coordinates.',
      recovery: 'Use a nuclear chromosome 1–22, X or Y and 1 ≤ start ≤ stop < 1,000,000,000.',
      thrownBy: 'service',
    },
    {
      reason: 'region_too_large',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The region exceeds a span or result limit.',
      recovery: 'Split the region into smaller intervals and query each separately.',
      thrownBy: 'service',
    },
    {
      reason: 'mitochondrial_unsupported',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The gene or region is mitochondrial.',
      recovery: 'Use gnomad_get_mitochondrial_variants for mitochondrial short variants only.',
      thrownBy: 'service',
    },
    {
      reason: 'gene_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'No gene matched on this build.',
      recovery: 'Check the symbol or supply a stable Ensembl gene ID for this build.',
      thrownBy: 'service',
    },
    {
      reason: 'graphql_error',
      code: JsonRpcErrorCode.ValidationError,
      when: 'gnomAD rejected the query.',
      recovery: 'Check the target and dataset against the gnomAD message before retrying.',
      thrownBy: 'service',
    },
    {
      reason: 'upstream_unavailable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'gnomAD was unavailable or throttled.',
      recovery: 'Wait a few seconds before retrying.',
      thrownBy: 'service',
    },
    {
      reason: 'upstream_timeout',
      code: JsonRpcErrorCode.Timeout,
      when: 'gnomAD timed out or the shared request deadline expired.',
      recovery: 'Wait a few seconds and retry with a smaller request.',
      thrownBy: 'service',
    },
    {
      reason: 'upstream_access',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'gnomAD denied access.',
      recovery: 'Check access to the gnomAD API before retrying.',
      thrownBy: 'service',
    },
    {
      reason: 'invalid_upstream_response',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'gnomAD returned data that failed validation.',
      recovery: 'Retry later or check the target in the gnomAD browser.',
      thrownBy: 'service',
    },
  ],
  async handler(input, ctx) {
    let target: { kind: 'gene' | 'region'; value: string };
    if (input.gene && !input.region)
      target = { kind: 'gene', value: normalizeIdentifier('gene', input.gene) };
    else if (input.region && !input.gene) target = { kind: 'region', value: input.region };
    else throw ctx.fail('invalid_target', 'Specify a gene or region, never both.');
    const { referenceGenome, rows } = await listStructuralVariants(target, input.dataset, ctx);
    const filters = {
      type: input.type?.toUpperCase() || null,
      consequence: input.consequence?.toLowerCase() || null,
      max_af: input.max_af ?? null,
      pass_only: input.pass_only,
    };
    let qc_filtered = 0;
    let unknownQc = 0;
    let unknownAf = 0;
    const matches = rows.filter((row) => {
      if (filters.type && row.type?.toUpperCase() !== filters.type) return false;
      if (filters.consequence && row.consequence?.toLowerCase() !== filters.consequence)
        return false;
      if (filters.max_af != null && row.af != null && row.af > filters.max_af) return false;
      if (row.filters === null) unknownQc++;
      else if (row.filters !== '[]') qc_filtered++;
      if (filters.pass_only && row.filters !== '[]') return false;
      if (filters.max_af != null && row.af === null) unknownAf++;
      return true;
    });
    const notices: string[] = [];
    if (qc_filtered || unknownQc)
      notices.push(
        `${qc_filtered} matches failed QC and ${unknownQc} have unknown QC. ${filters.pass_only ? 'pass_only dropped both groups.' : 'Check filters before using these counts.'}`,
      );
    if (unknownAf)
      notices.push(`max_af could not test ${unknownAf} retained variants with unknown frequency.`);
    const page = await variantPage(
      matches.map(sqlRow),
      input,
      limit,
      'structural_variants',
      schema,
      ctx,
      notices,
    );
    return {
      target: target.value,
      target_kind: target.kind,
      dataset: input.dataset,
      reference_genome: referenceGenome,
      filters,
      qc_filtered,
      ...page,
      preview: page.preview.map(({ end_pos, ...row }) => ({ ...row, end: end_pos })),
    };
  },
  // JSON in a code block keeps filters, nulls and arbitrary identifiers lossless.
  format: (result) => [{ type: 'text', text: `\`\`\`json\n${JSON.stringify(result)}\n\`\`\`` }],
});

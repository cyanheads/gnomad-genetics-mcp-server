/**
 * @fileoverview gnomad_get_mitochondrial_variants — mitochondrial records or a gene page.
 * @module mcp-server/tools/definitions/gnomad-get-mitochondrial-variants.tool
 */

import { strict as assert } from 'node:assert';
import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import { normalizeIdentifier } from '@/services/gnomad/identifier-normalization.js';
import {
  getMitochondrialVariant,
  listMitochondrialVariants,
  mitochondrialDatasets,
  mitochondrialDetail,
  mitochondrialRow,
} from '@/services/gnomad/mitochondrial-variants.js';
import { UPSTREAM_CALL_BUDGET_MS } from '@/services/upstream-deadline.js';
import { rowSchema } from '../canvas-staging.js';
import { type CountLimit, limitSchema } from '../count-limit.js';
import { normalizeVariantIdentifier, optionalGeneField } from '../shared-schemas.js';
import {
  deferredNotice,
  selectVariantBatch,
  VARIANT_INPUT_LIMIT,
  VARIANT_LOOKUP_LIMIT,
} from '../variant-batch.js';
import { ClinVar } from '../variant-clinvar.js';
import { pageCanvas, pageFields, stagingGuidance, variantPage } from '../variant-page.js';

const limit: CountLimit = { tool: 'gnomad_get_mitochondrial_variants', default: 25, cap: 3000 };
const geneLimit = limitSchema(limit, 'Gene summaries per page.');
const text = { type: 'VARCHAR', nullable: true } as const;
const count = { type: 'BIGINT', nullable: true } as const;
const schema = rowSchema<z.infer<typeof mitochondrialRow>>({
  variant_id: { type: 'VARCHAR', nullable: false },
  pos: { type: 'BIGINT', nullable: false },
  ac_het: count,
  ac_hom: count,
  an: count,
  max_heteroplasmy: { type: 'DOUBLE', nullable: true },
  gene_id: text,
  gene_symbol: text,
  transcript_id: text,
  hgvsc: text,
  hgvsp: text,
  lof: text,
  lof_filter: text,
  lof_flags: text,
  consequence: text,
  filters: text,
  flags: text,
  rsids: text,
});
const detail = mitochondrialDetail
  .extend({
    clinvar: ClinVar.nullable().describe(
      'gnomAD ClinVar annotation, null if missing or unavailable.',
    ),
    clinvar_unavailable: z.boolean().describe('The ClinVar lookup failed or ran out of time.'),
  })
  .describe('One mitochondrial variant with annotations.');
const reasonSchema = z.enum([
  'invalid_variant_id',
  'variant_not_found',
  'graphql_error',
  'upstream_unavailable',
  'upstream_access',
  'upstream_timeout',
  'invalid_upstream_response',
]);
const failedItem = z
  .object({
    variant: z.string().describe('Original input ID.'),
    reason: reasonSchema.describe('Machine-readable failure reason.'),
    error: z.string().describe('Why the lookup failed.'),
    recovery: z.string().describe('Suggested next step.'),
  })
  .describe('One failed input and its recovery hint.');

function mitochondrialId(value: string) {
  const parsed = normalizeVariantIdentifier(value);
  if (!parsed) return null;
  const { canonical } = parsed;
  if (parsed.kind === 'rsid' || canonical.startsWith('M-')) return canonical;
  return canonical.startsWith('MT-') ? `M${canonical.slice(2)}` : null;
}

/** Uses a flat input so clients that flatten oneOf still see both targets. */
export const gnomadGetMitochondrialVariants = tool('gnomad_get_mitochondrial_variants', {
  title: 'gnomad-genetics-mcp-server: get mitochondrial variants',
  description: `Get mitochondrial variant details by ID or page through summaries for one gene. Heteroplasmy means a mix of mitochondrial alleles in one individual. Homoplasmy means a single allele. haplogroup_defining marks variants common on one maternal lineage. ID lookups include distributions, group counts, transcript consequences, MitoTIP and PON predictions and ClinVar significance. Gene lists carry summary fields only.${stagingGuidance}\nData source: gnomAD (Broad Institute) — https://gnomad.broadinstitute.org/`,
  annotations: { readOnlyHint: true, openWorldHint: true, idempotentHint: true },
  input: z.object({
    variants: z
      .array(z.string().describe('M-3243-A-G, MT:3243:A:G, chrM-3243-A-G or rs199474657.'))
      .min(1)
      .max(VARIANT_INPUT_LIMIT)
      .optional()
      .describe(
        `Up to ${VARIANT_INPUT_LIMIT} IDs, processing the first ${VARIANT_LOOKUP_LIMIT} distinct valid IDs with per-item failures. Omit gene, limit, offset and canvas_id.`,
      ),
    gene: optionalGeneField.describe(
      'Mitochondrial gene symbol such as MT-TL1 or a stable Ensembl gene ID. Omit variants.',
    ),
    dataset: z
      .enum(mitochondrialDatasets)
      .default('gnomad_r4')
      .describe('Mitochondrial release on GRCh38, independent of the nuclear default.'),
    offset: z
      .int()
      .min(0)
      .optional()
      .describe('Gene mode only. Zero-based start, default 0. Continue with next_offset.'),
    // Apply the default only after dispatch so ID calls have no paging options.
    limit: geneLimit
      .unwrap()
      .optional()
      .describe(geneLimit.description ?? 'Gene summaries per page.'),
    canvas_id: pageCanvas,
  }),
  output: z.object({
    dataset: z.enum(mitochondrialDatasets).describe('Mitochondrial dataset.'),
    reference_genome: z.literal('GRCh38').describe('Coordinate build.'),
    found: z
      .array(detail)
      .optional()
      .describe('Resolved ID records in input order, including duplicates.'),
    failed: z.array(failedItem).optional().describe('Failed IDs in input order.'),
    deferred: z
      .array(z.string())
      .optional()
      .describe('Unprocessed IDs as supplied. Pass as variants on the next call.'),
    gene: z.string().optional().describe('Normalized gene for this list.'),
    preview: z
      .array(mitochondrialRow.describe('One mitochondrial variant summary.'))
      .optional()
      .describe('Current gene page in gnomAD order.'),
    ...z.object(pageFields).partial().shape,
  }),
  enrichment: {
    notice: z
      .string()
      .optional()
      .describe('Deferred IDs, unavailable ClinVar annotation, paging or staging guidance.'),
  },
  enrichmentTrailer: { notice: { render: escapeMarkdownInline } },
  errors: [
    {
      reason: 'invalid_target',
      code: JsonRpcErrorCode.ValidationError,
      when: 'Missing or incompatible target fields.',
      recovery: 'Use variants alone or a mitochondrial gene with optional paging.',
    },
    {
      reason: 'invalid_variant_id',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The item is not a mitochondrial coordinate ID or an rsID.',
      recovery: 'Supply M-pos-ref-alt or an rsID. Use gnomad_get_variant for nuclear variants.',
    },
    {
      reason: 'variant_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'gnomAD returned no mitochondrial record for an ID.',
      recovery: 'Check the coordinate, alleles and dataset or try another release.',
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
    ctx.signal.throwIfAborted();
    const { dataset, variants } = input;
    const base = { dataset, reference_genome: 'GRCh38' as const };
    if (input.gene && !variants) {
      const gene = normalizeIdentifier('gene', input.gene);
      const rows = await listMitochondrialVariants(gene, dataset, ctx);
      const page = await variantPage(
        rows,
        {
          offset: input.offset ?? 0,
          limit: input.limit ?? limit.default,
          canvas_id: input.canvas_id,
        },
        limit,
        'mitochondrial_variants',
        schema,
        ctx,
      );
      return { ...base, gene, ...page };
    }
    if (
      !variants ||
      input.gene ||
      input.offset !== undefined ||
      input.limit !== undefined ||
      input.canvas_id
    )
      throw ctx.fail(
        'invalid_target',
        'Supply variants alone or a mitochondrial gene with optional paging.',
      );
    const deadline = Date.now() + UPSTREAM_CALL_BUDGET_MS;
    const { ids, items, deferred } = selectVariantBatch(variants, mitochondrialId);
    const failure = (reason: z.infer<typeof reasonSchema>, error: string) => ({
      reason,
      error,
      recovery: ctx.recoveryFor(reason).recovery.hint,
    });
    // The shared service bounds simultaneous lookups and ClinVar requests.
    const outcomes = await Promise.all(
      ids.map(async (id) => {
        try {
          const record = await getMitochondrialVariant(id, dataset, ctx, deadline);
          return record ?? failure('variant_not_found', `No mitochondrial record in ${dataset}.`);
        } catch (error) {
          ctx.signal.throwIfAborted();
          if (!(error instanceof McpError)) throw error;
          const parsed = reasonSchema.safeParse(error.data?.reason);
          if (!parsed.success) throw error;
          return failure(parsed.data, error.message);
        }
      }),
    );
    ctx.signal.throwIfAborted();
    const found: z.infer<typeof detail>[] = [];
    const failed: z.infer<typeof failedItem>[] = [];
    for (const { variant, index } of items) {
      const outcome =
        index === null
          ? failure('invalid_variant_id', 'Expected a mitochondrial coordinate ID or an rsID.')
          : outcomes[index];
      assert(outcome, 'Missing mitochondrial lookup outcome.');
      if ('reason' in outcome) failed.push({ variant, ...outcome });
      else found.push(outcome);
    }
    const notices: string[] = [];
    if (deferred.length) notices.push(deferredNotice(deferred));
    if (found.some((record) => record.clinvar_unavailable))
      notices.push(
        'ClinVar was unavailable for some records. A null annotation there does not establish absence.',
      );
    if (notices.length) ctx.enrich.notice(notices.join(' '));
    return { ...base, found, failed, deferred };
  },
  // JSON in a code block keeps HGVS, filters, nulls and arbitrary identifiers lossless.
  format: (result) => [{ type: 'text', text: `\`\`\`json\n${JSON.stringify(result)}\n\`\`\`` }],
});

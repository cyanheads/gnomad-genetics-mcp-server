/**
 * @fileoverview gnomAD v2 regional missense constraint shared by the service and tool.
 * @module services/gnomad/regional-constraint
 */
import { z } from '@cyanheads/mcp-ts-core';

/** Preserve explicitly negative QC results even with an empty region list. */
export const regionalConstraint = z
  .object({
    passed_qc: z.boolean().nullable().describe('Whether the gene passed regional constraint QC.'),
    has_no_rmc_evidence: z
      .boolean()
      .nullable()
      .describe('True when gnomAD reports no evidence of regional missense constraint.'),
    regions: z
      .array(
        z
          .object({
            start: z.number().int().positive().nullable().describe('GRCh37 start.'),
            stop: z.number().int().positive().nullable().describe('GRCh37 stop.'),
            aa_start: z.string().nullable().describe('Amino acid at the genomic start.'),
            aa_stop: z.string().nullable().describe('Amino acid at the genomic stop.'),
            obs_mis: z.number().nonnegative().nullable().describe('Observed missense count.'),
            exp_mis: z.number().nonnegative().nullable().describe('Expected missense count.'),
            obs_exp: z.number().nonnegative().nullable().describe('Observed/expected ratio.'),
            p_value: z
              .number()
              .min(0)
              .max(1)
              .nullable()
              .describe('Regional missense constraint p-value.'),
          })
          .describe('One region in genomic order.'),
      )
      .nullable()
      .describe('GRCh37 regions. Amino acid positions can descend on the reverse strand.'),
  })
  .nullable()
  .describe(
    'Regional missense constraint on gnomad_r2_1 and its subsets. Null where unavailable. For other datasets retry with gnomad_r2_1 (GRCh37).',
  );

/** Region metrics are nullable and independent of nuclear gene-wide metrics. */
export type RegionalConstraint = z.infer<typeof regionalConstraint>;

/**
 * @fileoverview ClinVar snapshot fields shared by the two variant record tools.
 * @module mcp-server/tools/variant-clinvar
 */
import { z } from '@cyanheads/mcp-ts-core';

/** The annotation as joined by gnomAD, not a live ClinVar search. */
export const ClinVar = z.object({
  clinical_significance: z.string().nullable().describe('Clinical significance.'),
  review_status: z.string().nullable().describe('Review status.'),
  gold_stars: z.number().nullable().describe('Review rating (0–4 stars).'),
  clinvar_variation_id: z.string().nullable().describe('ClinVar VariationID.'),
  last_evaluated: z.string().nullable().describe('Last evaluation date, if reported.'),
  release_date: z
    .string()
    .nullable()
    .describe(
      'ClinVar snapshot date used by gnomAD, if reported. Use gnomad_search_clinvar for current records.',
    ),
});

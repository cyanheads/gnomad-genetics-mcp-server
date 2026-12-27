/**
 * @fileoverview gnomad_variant_triage — guided rare-disease variant-triage
 * workflow: resolve the variant → pull its population record → check gene
 * constraint → confirm the position is well-covered before calling it "absent."
 * Emits the tool chain a clinical analyst runs, in order. The coverage step is
 * the one analysts most often skip, so the template makes it explicit, and it
 * opens by settling the build when step 1 reports variant_not_found_other_build.
 * @module mcp-server/prompts/definitions/variant-triage.prompt
 */

import { prompt, z } from '@cyanheads/mcp-ts-core';
import { validationError } from '@cyanheads/mcp-ts-core/errors';
import { GNOMAD_DATASETS } from '@/config/server-config.js';
import {
  DATASET_CHOICES,
  normalizeVariantIdentifier,
  VARIANT_OR_RSID_REGEX,
} from '../../tools/shared-schemas.js';

/** gnomAD's LoF-intolerance guidance, per constraint release. */
const CONSTRAINT_GUIDANCE =
  'Read pLI (>0.9 intolerant) and LOEUF (oe_lof_upper): gnomAD recommends LOEUF < 0.45 for gnomAD v4.1.2 constraint (gnomad_r4, gnomad_r3, and their subsets) and < 0.35 for gnomAD v2.1.1 (gnomad_r2_1 and its subsets); ExAC constraint (exac) has no LOEUF, so judge it by pLI alone. The constraint_release field names the release the numbers come from.';

export const variantTriagePrompt = prompt('gnomad_variant_triage', {
  description:
    'Guided rare-disease variant-triage workflow over gnomAD: pull the variant population record, weigh it against gene loss-of-function constraint, and — critically — confirm the position is well-covered before concluding a variant is absent. Emits the exact tool chain in order.',
  title: 'gnomAD variant triage',
  args: z.object({
    // Canonicalized before the regex runs, so a spelling the tools normalize
    // (chr1:55039974:G:T, RS505151) is accepted here too, as its canonical form.
    variant: z
      .preprocess(
        (value) =>
          typeof value === 'string'
            ? (normalizeVariantIdentifier(value)?.canonical ?? value)
            : value,
        z
          .string()
          .regex(
            VARIANT_OR_RSID_REGEX,
            'Expected chrom-pos-ref-alt on chromosome 1–22, X, or Y with a positive position and A/C/G/T alleles, or an rsID.',
          ),
      )
      .describe(
        'Variant to triage — a chrom-pos-ref-alt variantId (e.g. 1-55051215-G-GA) or an rsID (rs11591147).',
      ),
    gene: z
      .string()
      .trim()
      .optional()
      .describe(
        'Gene symbol or Ensembl ID for the constraint step (e.g. PCSK9). Omit (or leave blank) if not yet known.',
      ),
    dataset: z
      .union([
        z.literal(''),
        z.enum(GNOMAD_DATASETS).describe(`gnomAD dataset: ${DATASET_CHOICES}.`),
      ])
      .optional()
      .describe(
        `gnomAD dataset to use: ${DATASET_CHOICES}. A subset reads its parent release's coverage and constraint. faf95 is null on a gnomad_r4 or gnomad_r3 subset; look the variant up on the parent. Omit or leave blank to use the server default.`,
      ),
  }),
  generate: (args) => {
    const normalizedVariant = normalizeVariantIdentifier(args.variant);
    if (!normalizedVariant) {
      throw validationError('Invalid variant ID.', {
        reason: 'invalid_variant_id',
        retryable: false,
      });
    }
    const variant = normalizedVariant.canonical;
    const datasetClause = args.dataset ? `, dataset: "${args.dataset}"` : '';
    const geneStep = args.gene
      ? `2. **Gene constraint.** Call \`gnomad_get_gene_constraint(gene: "${args.gene}"${datasetClause})\`. ${CONSTRAINT_GUIDANCE} High constraint weights a loss-of-function variant as more likely deleterious.`
      : `2. **Gene constraint.** Identify the affected gene (from the variant's consequence in step 1, or via ensembl_lookup_gene), then call \`gnomad_get_gene_constraint(gene: <symbol>${datasetClause})\`. ${CONSTRAINT_GUIDANCE} High constraint means the gene is intolerant to being broken.`;

    // Coverage must confirm the EXACT variant position. Gene-level coverage
    // averages across the whole gene and can mask a poorly-covered base, so it
    // does not prove the specific position is callable. For a chrom-pos-ref-alt
    // we derive the single-position region (start = stop = pos) up front; for an
    // rsID the coordinates are unknown until step 1 resolves the variant_id.
    const coverageStep = (() => {
      const intro =
        "3. **Callability check (do not skip).** For `rsid_not_found`, resolve the rsID with dbSNP or Ensembl before interpreting absence. For `variant_not_normalized`, retry the stored ID in `candidates`. Settle the build first: if step 1 failed the ID as `variant_not_found_other_build`, the same string also lifts over from the other reference build. If the ID was written for that build, rerun step 1 with an ID from its `candidates` and run this check at that ID's position; otherwise, verify the original spelling and continue at the submitted position. Read any `failed[].coverage` at the submitted coordinate first. Only request a separate depth check when it is missing or more detail is needed. A found variant already carries site-level `coverage` in step 1; when the variant is absent (`variant_not_found` or a settled `variant_not_found_other_build`), or when you need a `gnomad_r4` median depth or coverage over the surrounding region, confirm the *exact position* is well-covered before trusting an absence — gene-level coverage averages across the gene and can hide a poorly-covered base.";
      const tail =
        'An absent variant at a well-covered position is informative; one at a poorly-covered position is uninterpretable — the absence may just be uncallable sequence. Missing coverage buckets or an unavailable track leave callability unknown, not zero depth; inspect missing_positions and notices before drawing a conclusion. This step is the one analysts most often skip.';
      if (normalizedVariant.kind === 'variant') {
        const [chrom, pos] = variant.split('-');
        return `${intro} If needed, call \`gnomad_get_coverage(region: "${chrom}-${pos}-${pos}"${datasetClause})\` for the single-position region at ${chrom}-${pos}. ${tail}`;
      }
      const fallback = args.gene
        ? ` If exact coordinates are unavailable, \`gnomad_get_coverage(gene: "${args.gene}"${datasetClause})\` is a weaker fallback — it does not confirm the variant position.`
        : ' If exact coordinates are unavailable, gene- or transcript-level coverage is a weaker fallback that does not confirm the variant position.';
      return `${intro} If needed, take the chrom-pos-ref-alt \`variant_id\` that step 1 resolved and call \`gnomad_get_coverage(region: "<chrom>-<pos>-<pos>"${datasetClause})\` for that single position.${fallback} ${tail}`;
    })();

    return [
      {
        role: 'user',
        content: {
          type: 'text',
          text: [
            `Triage variant **${variant}** for rare-disease causality using gnomAD. Run these steps in order and report the population context plainly — never overstate certainty from a missing field.`,
            '',
            `1. **Population frequency.** Call \`gnomad_get_variant(variants: ["${variant}"]${datasetClause})\`. Check \`qc_status\` first: \`filtered\` means the variant failed gnomAD QC in every callset carrying it — read \`callsets.exome.filters\` and \`callsets.genome.filters\` for why (AC0 means no high-quality carrier) — so its counts are low-confidence, not an observed frequency. Then report the overall AC/AN/AF and the full per-ancestry vector — a variant common in one genetic-ancestry group and absent in another is exactly the signal. Compare \`faf95\` (gnomAD's filtering allele frequency, the lower 95% confidence bound of the highest non-bottlenecked group AF), not raw AF, against the disease's frequency threshold (e.g. ACMG/AMP BA1 or BS1); a null \`faf95\` gives nothing to compare, not a pass. Note homozygote/hemizygote counts, quality flags, and any joined ClinVar significance. For a found variant, also read its site-level \`coverage\` (\`coverage.exome\` and \`coverage.genome\`) from this record — a null track means unsupported or unmeasured at that site (unknown callability, not zero depth), \`median_depth\` is null on \`gnomad_r4\` and \`gnomad_r4_non_ukb\`, and subsets carry their parent release's coverage.`,
            '',
            geneStep,
            '',
            coverageStep,
            '',
            `Synthesize: is the variant rare enough to be plausibly pathogenic, in a gene intolerant to its consequence class, at a callable position? State which axes support causality and which do not, cite the constraint_release behind any constraint figure, and flag any uncertainty (a filtered qc_status, sparse ancestry data, null or flagged constraint, low coverage) honestly.`,
          ].join('\n'),
        },
      },
    ];
  },
});

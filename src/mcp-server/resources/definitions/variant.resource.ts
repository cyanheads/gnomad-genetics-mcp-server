/**
 * @fileoverview gnomad://variant/{dataset}/{variantId} — the same population
 * record gnomad_get_variant returns for a single variant. The dataset segment
 * keeps the URI self-describing: a frequency without its dataset silently
 * misleads. An absent coordinate ID that lifts over from the other build fails
 * as variant_not_found_other_build with the lifted IDs in its error data, as
 * the tool's failed[] item does. The tool is the reliable path; this is
 * convenience for clients that support injectable context.
 * @module mcp-server/resources/definitions/variant.resource
 */

import { resource, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { GNOMAD_DATASETS } from '@/config/server-config.js';
import { getGnomadService } from '@/services/gnomad/gnomad-service.js';
import type { Dataset } from '@/services/gnomad/types.js';
import { DATASET_CHOICES, normalizeVariantIdentifier } from '../../tools/shared-schemas.js';

export const variantResource = resource('gnomad://variant/{dataset}/{variantId}', {
  description:
    "Population record for one gnomAD variant — AC/AN/AF overall and per ancestry, the filtering allele frequency (faf95), counts, flags, site-level exome and genome read-depth coverage, consequence with its HGVS and LOFTEE call, LoF curations, in-silico predictors, and joined ClinVar significance. Mirrors gnomad_get_variant. The dataset segment (e.g. gnomad_r4, or a subset such as gnomad_r4_non_ukb) makes the URI self-describing. On a gnomad_r4 or gnomad_r3 subset, faf95 and each callset's faf95 are null: gnomAD's record there carries the parent release's FAF, not the subset's, and a resource carries no notice to say so — read the parent's segment for its faf95. In coverage, a null track is unsupported or unmeasured (unknown callability, not zero depth), median_depth is null on gnomad_r4 and gnomad_r4_non_ukb (use gnomad_get_coverage for a median there), and subset datasets return their parent release's coverage over all of the parent's samples.\nData source: gnomAD (Broad Institute) — https://gnomad.broadinstitute.org/",
  name: 'gnomAD variant record',
  mimeType: 'application/json',
  params: z.object({
    dataset: z.enum(GNOMAD_DATASETS).describe(`gnomAD dataset segment: ${DATASET_CHOICES}.`),
    variantId: z
      .string()
      .describe(
        'Variant ID — chrom-pos-ref-alt (e.g. 1-55051215-G-GA) on chromosome 1–22, X, or Y, or an rsID (rs11591147). Mitochondrial IDs are not served.',
      ),
  }),
  errors: [
    {
      reason: 'invalid_variant_id',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The variant identifier is outside the supported coordinate or rsID grammar.',
      recovery:
        'Use chrom-pos-ref-alt with chromosome 1–22, X, or Y (optional chr prefix); a positive position; A/C/G/T alleles; or an rsID.',
    },
    {
      reason: 'mitochondrial_unsupported',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The variant ID names the mitochondrial chromosome (M, MT, or chrM).',
      recovery:
        'Mitochondrial variants are outside this server; look them up in the gnomAD browser at https://gnomad.broadinstitute.org/. IDs on chromosomes 1–22, X, and Y are served.',
      thrownBy: 'service',
    },
    {
      reason: 'variant_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'The variant is absent from the requested dataset with no liftover candidate from the other build: rsIDs are never lifted, and a liftover lookup that fails or runs out of time leaves this reason.',
      recovery:
        "A coordinate ID carries no build, so confirm it is on the dataset's reference build, then run gnomad_get_coverage to check the position is callable before concluding true absence.",
    },
    {
      reason: 'variant_not_found_other_build',
      code: JsonRpcErrorCode.NotFound,
      when: "The coordinate ID is absent from the requested dataset and, read as an ID on the other reference build, lifts over to the IDs in candidates on the dataset's build.",
      recovery:
        'This ID is absent from the dataset, and the same string also resolves on the other reference build. If the ID was written for that build, read the resource again with a candidate as the variantId. If it was not, treat it as absent and run gnomad_get_coverage to check the position is callable.',
    },
    {
      reason: 'ambiguous_rsid',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The rsID maps to more than one variant in the dataset.',
      recovery:
        'Read the resource again with one of the chrom-pos-ref-alt IDs in candidates as the variantId, or resolve the rsID to a single variant ID with dbSNP or Ensembl.',
      thrownBy: 'service',
    },
    {
      reason: 'graphql_error',
      code: JsonRpcErrorCode.ValidationError,
      when: 'gnomAD rejected the lookup with a GraphQL error.',
      recovery:
        'Check the variant ID against the dataset segment before reading again: gnomAD rejected this lookup as sent, so the same read fails again.',
      thrownBy: 'service',
    },
    {
      reason: 'upstream_build_mismatch',
      code: JsonRpcErrorCode.ValidationError,
      when: 'gnomAD answered with a variant on a different reference build.',
      recovery:
        'Treat this variant as unavailable in this dataset: read it again later, or read it from another dataset on the same build.',
      thrownBy: 'service',
    },
    {
      reason: 'upstream_unavailable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'gnomAD stayed unavailable or throttled through every retry.',
      recovery:
        'gnomAD is degraded or throttling; wait a few seconds and read the variant again. gnomAD is a community-funded API — keep request volume low.',
      thrownBy: 'service',
    },
    {
      reason: 'upstream_timeout',
      code: JsonRpcErrorCode.Timeout,
      when: 'gnomAD attempts timed out or the shared 45 s read budget expired.',
      recovery: 'gnomAD did not answer in time; wait a few seconds, then read the variant again.',
      thrownBy: 'service',
    },
    {
      reason: 'upstream_access',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'gnomAD refused the request (access denied).',
      recovery:
        'Do not retry: gnomAD is refusing requests from this server. Tell the user the lookup is blocked upstream and point them to https://gnomad.broadinstitute.org/.',
      thrownBy: 'service',
    },
    {
      reason: 'invalid_upstream_response',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'gnomAD kept answering with a response that failed validation.',
      recovery:
        'Wait a few seconds and read the variant again; gnomAD returned a response this server could not validate.',
      thrownBy: 'service',
    },
  ],

  async handler(params, ctx) {
    const svc = getGnomadService();
    const dsCtx = svc.resolveDatasetContext(params.dataset as Dataset);
    const normalized = normalizeVariantIdentifier(params.variantId);
    if (!normalized) {
      throw ctx.fail('invalid_variant_id', 'Invalid variant ID.');
    }
    // One start for the lookup and its liftover hint, so both share the read's deadline.
    const startedAt = Date.now();
    const record = await svc.getVariant(normalized.canonical, dsCtx, ctx, { startedAt });
    if (record) return record;
    const lifted = await svc.liftoverCandidates([normalized.canonical], dsCtx, ctx, {
      startedAt,
    });
    const candidates = lifted.get(normalized.canonical);
    if (candidates) {
      throw ctx.fail(
        'variant_not_found_other_build',
        `Variant "${params.variantId}" not found in ${params.dataset}. Read as an ID on the other reference build, the same string lifts over to the ${dsCtx.reference_genome} ${candidates.length === 1 ? 'ID' : 'IDs'} in candidates.`,
        { candidates },
      );
    }
    throw ctx.fail(
      'variant_not_found',
      `Variant "${params.variantId}" not found in ${params.dataset}.`,
    );
  },
});

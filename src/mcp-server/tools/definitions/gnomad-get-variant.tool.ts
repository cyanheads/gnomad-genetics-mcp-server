/**
 * @fileoverview gnomad_get_variant — full population record for one or more
 * variants: AC/AN/AF overall and per genetic-ancestry group, the filtering
 * allele frequency (FAF95), homozygote/hemizygote counts, quality flags,
 * per-callset counts, FAF95, and QC filters with the
 * record's qc_status, single-position exome and genome read-depth coverage,
 * the most severe transcript consequence and the one on the
 * gene's primary transcript, in-silico predictors, and joined
 * ClinVar significance. The batch is dispatched
 * concurrently under GnomadService's upstream-concurrency cap, with per-item
 * partial success — one bad ID never fails the call, each failed[] item carries
 * its typed reason and declared recovery hint, and found[]/failed[] stay in
 * input order. Absent coordinate IDs share best-effort liftover requests (one
 * per 25 IDs) after the batch settles, which name the IDs each lifts to from
 * the other build.
 * @module mcp-server/tools/definitions/gnomad-get-variant.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { internalError, JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import { absentVariants, depthRecovery } from '@/services/gnomad/absent-variants.js';
import {
  geneFlagNotice,
  geneFlagsField,
  geneFlagsText,
  lookupGeneFlags,
} from '@/services/gnomad/gene-annotations.js';
import { getGnomadService, recordFafParent } from '@/services/gnomad/gnomad-service.js';
import { UPSTREAM_CALL_BUDGET_MS } from '@/services/upstream-deadline.js';
import {
  batchVariantIdField,
  datasetField,
  normalizeVariantIdentifier,
  referenceGenomeField,
} from '../shared-schemas.js';
import {
  deferredNotice,
  selectVariantBatch,
  VARIANT_INPUT_LIMIT,
  VARIANT_LOOKUP_LIMIT,
} from '../variant-batch.js';
import { ClinVar } from '../variant-clinvar.js';

/**
 * The per-group and per-callset count vectors read as the record's overall
 * counts do, so their fields are labels; the overall fields carry the null and
 * X/Y rules once.
 */
const PopulationFreq = z
  .object({
    id: z
      .string()
      .describe(
        'Genetic-ancestry group: afr, amr, asj, eas, fin, mid, nfe, sas, ami (genomes only), and the catch-all group — remaining on gnomad_r4 and gnomad_r4_non_ukb, oth on every other dataset.',
      ),
    source: z.enum(['exome', 'genome']).describe('The callset this vector comes from.'),
    ac: z.number().describe('Allele count in this group.'),
    an: z.number().describe('Allele number in this group.'),
    af: z.number().nullable().describe('Allele frequency in this group.'),
    homozygote_count: z.number().describe('Homozygote count in this group.'),
    hemizygote_count: z.number().nullable().describe('Hemizygote count in this group.'),
  })
  .describe("One genetic-ancestry group's counts in one callset.");

const JointPopulationFreq = PopulationFreq.omit({ source: true })
  .extend({ id: z.string().describe('Genetic-ancestry group, as in populations.') })
  .describe("One genetic-ancestry group's counts in gnomAD's joint exome + genome data.");

const QcStatus = z.enum(['pass', 'filtered']).describe("gnomAD's QC verdict for the variant.");

const Faf95 = z.object({
  value: z.number().describe('FAF95 value (0–1).'),
  group: z
    .string()
    .nullable()
    .describe('Its ancestry group (e.g. nfe); null when gnomAD names none.'),
});

const SexVector = z.object({
  ac: z.number().nullable().describe('Allele count.'),
  an: z.number().nullable().describe('Allele number.'),
  af: z.number().nullable().describe('AC / AN when known and AN is positive.'),
  homozygote_count: z.number().nullable().describe('Homozygote count.'),
  hemizygote_count: z.number().nullable().describe('Hemizygote count.'),
});

const SexCounts = z
  .object({
    xx: SexVector.nullable().describe('Counts in XX samples, if reported.'),
    xy: SexVector.nullable().describe('Counts in XY samples, if reported.'),
  })
  .nullable()
  .describe(
    'Counts by sex for the same samples as the totals. Null without a split or a complete set of contributing callsets.',
  );

const Callset = z
  .object({
    sex_counts: SexCounts,
    ac: z.number().describe('Allele count in this callset.'),
    an: z.number().describe('Allele number in this callset.'),
    af: z.number().nullable().describe('Allele frequency in this callset.'),
    homozygote_count: z.number().describe('Homozygote count in this callset.'),
    hemizygote_count: z.number().nullable().describe('Hemizygote count in this callset.'),
    filters: z
      .array(z.string())
      .nullable()
      .describe(
        'QC filters on this call; empty when it passed, null when gnomAD returned no list.',
      ),
    faf95: Faf95.nullable().describe(
      "This callset's own FAF95; null on the same terms as the record's faf95.",
    ),
  })
  .nullable()
  .describe('Null when this callset does not carry the variant.');

/** Terse per-metric labels; the cross-field rules sit once on `coverage`. */
const variantFractionOver = (depth: number) =>
  z.number().nullable().describe(`Fraction ≥${depth}×.`);

const VariantTrackCoverage = z
  .object({
    mean_depth: z.number().nullable().describe('Mean depth.'),
    median_depth: z.number().nullable().describe('Median depth.'),
    fraction_over_1: variantFractionOver(1),
    fraction_over_5: variantFractionOver(5),
    fraction_over_10: variantFractionOver(10),
    fraction_over_15: variantFractionOver(15),
    fraction_over_20: variantFractionOver(20),
    fraction_over_25: variantFractionOver(25),
    fraction_over_30: variantFractionOver(30),
    fraction_over_50: variantFractionOver(50),
    fraction_over_100: variantFractionOver(100),
  })
  .nullable();

const InSilico = z
  .object({
    id: z
      .string()
      .describe(
        'Predictor name. Ids vary by dataset — gnomad_r4: cadd, revel_max, spliceai_ds_max, pangolin_largest_ds, phylop, sift_max, polyphen_max; gnomad_r3: cadd, revel, splice_ai, primate_ai; gnomad_r2_1 and exac carry none.',
      ),
    value: z
      .number()
      .nullable()
      .describe(
        'Predictor score; null when not provided, or when gnomAD gave text with no number (then in annotation).',
      ),
    annotation: z
      .string()
      .nullable()
      .describe(
        'Text gnomAD attaches to the score — on gnomad_r3, the SpliceAI event (e.g. acceptor_gain) — or the raw text when value is null for lack of a number; null for a plain score.',
      ),
  })
  .describe('One in-silico predictor score.');

const Subpopulation = SexVector.omit({ hemizygote_count: true })
  .extend({
    id: z.string().describe('Group ID as published by gnomAD.'),
    set: z
      .enum(['subcontinental', 'hgdp', '1kg', 'local_ancestry'])
      .describe('Grouping scheme. Local ancestry counts alleles and has no homozygote count.'),
    source: z.enum(['exome', 'genome']).describe('Contributing callset.'),
  })
  .describe('One finer population in a callset.');

/** The primary transcript's fields mirror the record's consequence fields, which carry the examples. */
const PrimaryTranscript = z
  .object({
    transcript_id: z.string().describe('Ensembl transcript ID (unversioned).'),
    is_mane_select: z
      .boolean()
      .nullable()
      .describe(
        "True for the gene's MANE Select transcript. For a canonical entry, false, or null where gnomAD reports no MANE status: a gene without a MANE Select (such as a lncRNA), and every gene on a GRCh37 dataset.",
      ),
    consequence: z
      .string()
      .nullable()
      .describe('Most severe VEP consequence term on this transcript; null when none.'),
    hgvsc: z.string().nullable().describe('HGVSc on this transcript; null when none.'),
    hgvsp: z.string().nullable().describe('HGVSp on this transcript; null when none.'),
    lof: z.string().nullable().describe("LOFTEE's call on this transcript; null when none."),
    lof_filter: z.string().nullable().describe('LOFTEE filter on that call; null when none.'),
    lof_flags: z.string().nullable().describe('LOFTEE flags on that call; null when none.'),
  })
  .describe("The variant's consequence on its gene's primary transcript.");

const LofCuration = z
  .object({
    gene_id: z.string().describe('Ensembl gene ID the curation is for.'),
    gene_symbol: z.string().nullable().describe('Its gene symbol; null when gnomAD gives none.'),
    verdict: z.string().describe('The curators’ verdict (e.g. LoF, Likely LoF, Not LoF).'),
    flags: z
      .array(z.string())
      .describe(
        'The reasons the curators recorded, as gnomAD writes them (e.g. Weak Exon Conservation); empty when none.',
      ),
    project: z
      .string()
      .describe('The curation project the verdict comes from (e.g. metabolic_conditions_genes).'),
  })
  .describe("One of gnomAD's manual loss-of-function curations of the variant.");

const VariantRecordSchema = z
  .object({
    variant_id: z.string().describe('Resolved chrom-pos-ref-alt variant ID.'),
    rsids: z.array(z.string()).describe('dbSNP rsIDs for this variant.'),
    reference_genome: z.string().describe('Reference build the record is on.'),
    dataset: z.string().describe('Effective gnomAD dataset.'),
    ac: z.number().describe('Overall allele count.'),
    an: z
      .number()
      .describe(
        "Overall allele number. On gnomad_r4, gnomAD's joint AN over every callable sample in both callsets, including a callset that does not carry the variant.",
      ),
    af: z.number().nullable().describe('Overall allele frequency, ac/an; null when an is 0.'),
    homozygote_count: z.number().describe('Overall homozygote count.'),
    hemizygote_count: z
      .number()
      .nullable()
      .describe(
        'Overall hemizygote count (0 off X/Y), null when unreported. Outside pseudoautosomal regions use sex_counts.xy.an as the XY denominator.',
      ),
    faf95: Faf95.extend({
      source: z
        .enum(['joint', 'exome', 'genome'])
        .describe("Where the value comes from: gnomAD's joint data, or that callset."),
    })
      .nullable()
      .describe(
        "gnomAD's filtering allele frequency (GroupMax FAF95): the lower bound of the 95% confidence interval of a genetic-ancestry group's AF, from the group with the highest bound, over non-bottlenecked groups only. From the joint data on gnomad_r4, even when that value is null; elsewhere the higher of the callsets' faf95, which source names. Null for AC 0 and singleton variants, on exac, and on a gnomad_r4 or gnomad_r3 subset, whose record carries the parent release's FAF (a notice names the parent; gnomad_list_gene_variants' faf95_max is gnomad_r4_non_ukb's own).",
      ),
    populations: z
      .array(PopulationFreq)
      .optional()
      .describe(
        'Per-ancestry counts of each carrying callset — never collapsed to a single global AF.',
      ),
    joint_populations: z
      .array(JointPopulationFreq)
      .optional()
      .describe("Per-ancestry counts in gnomAD's joint data, over the same samples as an."),
    callsets: z
      .object({ exome: Callset, genome: Callset })
      .describe(
        "Each callset's own counts and QC filters. A variant can fail QC in one callset and pass in the other. Filter names vary by dataset: on gnomad_r4 AC0 (no high-quality carrier after genotype QC), AS_VQSR, and InbreedingCoeff; RF on gnomad_r2_1.",
      ),
    source: z
      .array(z.enum(['exome', 'genome']))
      .describe('Which gnomAD callset(s) carry this variant.'),
    flags: z
      .array(z.string())
      .describe(
        'Quality flags (e.g. lcr, segdup, lc_lof). mnv marks a constituent SNV, see multi_nucleotide_variants.',
      ),
    qc_status: QcStatus,
    sex_counts: SexCounts,
    subpopulations: z
      .array(Subpopulation)
      .optional()
      .describe(
        'Requested finer groups. Check an for small denominators. These groups overlap the broad ancestry counts.',
      ),
    joint_filters: z
      .array(z.string())
      .nullable()
      .describe(
        'Cross-callset warnings, independent of QC status. Empty when clear, null when unreported.',
      ),
    frequency_comparison: z
      .object({
        p_value: z.number().nullable().describe('Comparison p-value.'),
        test: z.string().nullable().describe('Statistical test.'),
        groups: z.array(z.string()).nullable().describe('Ancestry groups in the comparison.'),
      })
      .nullable()
      .describe('Exome versus genome frequencies, null without a reported statistic.'),
    multi_nucleotide_variants: z
      .array(
        z
          .object({
            combined_variant_id: z.string().describe('Combined allele.'),
            changes_amino_acids: z
              .boolean()
              .nullable()
              .describe('Whether the combination changes amino acids.'),
            n_individuals: z.number().nullable().describe('Individuals carrying this combination.'),
            other_constituent_snvs: z.array(z.string()).describe('Partner SNVs.'),
          })
          .describe('One combined allele and its partners.'),
      )
      .nullable()
      .describe(
        'Multi-nucleotide variants containing this SNV. Empty for none, null for unreported analysis.',
      ),
    other_build_ids: z
      .array(z.string())
      .nullable()
      .describe(
        'Mappings to the other build. Empty means no liftover table entry, which cannot establish absence. Null when unavailable.',
      ),
    coverage: z
      .object({
        exome: VariantTrackCoverage.describe('Exome site coverage; null when unreported.'),
        genome: VariantTrackCoverage.describe('Genome site coverage; null when unreported.'),
      })
      .describe(
        "Single-position read depth and unrounded sample fractions (≥1×–100×) per track, independent of which callsets carry the variant. A null track is unsupported (gnomad_r3 exome, exac genome) or unmeasured at this site — unknown callability, not zero depth. median_depth is null on gnomad_r4 and gnomad_r4_non_ukb (use gnomad_get_coverage for a median there). Subset datasets return their parent release's coverage over all of the parent's samples.",
      ),
    consequence: z
      .string()
      .nullable()
      .describe(
        "The most severe VEP consequence term across the variant's transcripts, as gnomAD reports it; null when none.",
      ),
    transcript_id: z
      .string()
      .nullable()
      .describe(
        "Ensembl transcript ID (unversioned) the consequence is on, which hgvsc, hgvsp, lof, lof_filter, and lof_flags also describe; not necessarily the gene's MANE Select or canonical transcript — it can be a minor isoform, so read it beside primary_transcript. Null when none.",
      ),
    hgvsc: z
      .string()
      .nullable()
      .describe('HGVS coding or transcript notation (e.g. c.406G>T); null when none.'),
    hgvsp: z
      .string()
      .nullable()
      .describe(
        'HGVS protein notation (e.g. p.Glu136Ter); null when gnomAD gives none, as for a UTR or intronic change.',
      ),
    lof: z
      .string()
      .nullable()
      .describe(
        "LOFTEE's loss-of-function call — HC high-confidence, LC low-confidence, or OS other splice; null when it made none.",
      ),
    lof_filter: z
      .string()
      .nullable()
      .describe(
        'The LOFTEE filter that made that call low-confidence (e.g. END_TRUNC); null when none.',
      ),
    lof_flags: z
      .string()
      .nullable()
      .describe(
        "LOFTEE's flags on that call, as gnomAD writes them (e.g. PHYLOCSF_WEAK); null when none.",
      ),
    primary_transcript: PrimaryTranscript.nullable().describe(
      "The consequence on the gene's primary transcript: its MANE Select entry, else its canonical entry. Null when the variant has no transcript consequence or lies outside both transcripts (e.g. on CDKN2A's p14ARF exon 1β, which only minor isoforms carry).",
    ),
    gene_id: z
      .string()
      .nullable()
      .describe('Ensembl gene ID for the reported consequence, if known.'),
    gene_symbol: z
      .string()
      .nullable()
      .describe('Gene symbol for the reported consequence; null when none.'),
    lof_curations: z
      .array(LofCuration)
      .describe(
        "gnomAD's manual loss-of-function curations of this variant, which can overturn a LOFTEE call; empty when gnomAD has none.",
      ),
    in_silico: z.array(InSilico).describe('In-silico predictor scores present for this variant.'),
    clinvar: ClinVar.nullable().describe('Null when the variant has no ClinVar entry.'),
    clinvar_unavailable: z
      .boolean()
      .describe(
        'True when the ClinVar lookup failed or ran out of time, so clinvar is null for want of an answer.',
      ),
  })
  .describe('Full population record for one variant.');

/**
 * Every reason a failed[] item can carry: the tool's own per-item rejections
 * (malformed, absent, absent with a liftover hint) and each reason
 * GnomadService.getVariant throws. Each is declared in the tool's errors[],
 * whose recovery hint the item carries.
 */
const FailureReason = z
  .enum([
    'invalid_variant_id',
    'rsid_not_found',
    'variant_not_normalized',
    'variant_not_found',
    'variant_not_found_other_build',
    'mitochondrial_unsupported',
    'ambiguous_rsid',
    'graphql_error',
    'upstream_build_mismatch',
    'upstream_unavailable',
    'upstream_timeout',
    'upstream_access',
    'invalid_upstream_response',
  ])
  .describe(
    "Why this ID failed — a reason declared in this tool's error contract. Branch on it rather than on the message.",
  );

const FailedItem = z
  .object({
    variant: z.string().describe('The input ID that failed to resolve.'),
    error: z.string().describe('What went wrong for this ID.'),
    reason: FailureReason,
    recovery: z
      .string()
      .describe('The next step for this ID — the recovery hint declared for its reason.'),
    candidates: z
      .array(z.string())
      .optional()
      .describe(
        'IDs to retry for an ambiguous rsID, an equivalent spelling or a mapping from the other build.',
      ),
    coverage: VariantRecordSchema.shape.coverage
      .optional()
      .describe(
        'Depth at the submitted coordinate on the selected build. Regional values can differ in precision from variant records, including a v4 median. Zero-filled positions may be unmeasured.',
      ),
  })
  .describe('One failed input ID, why it failed, and what to do next.');

/**
 * Per-item batch outcome — a resolved record or a typed failure. Each input ID
 * maps to one of these, so one bad ID can't fail the batch. A variant_not_found
 * failure keeps the canonical ID it sent as `absentId`, which the liftover pass
 * looks up once the batch settles. Bucketed in input order.
 */
type VariantLookupOutcome =
  | { ok: true; record: z.infer<typeof VariantRecordSchema> }
  | { ok: false; failure: z.infer<typeof FailedItem>; absentId?: string };

export const gnomadGetVariant = tool('gnomad_get_variant', {
  title: 'gnomad-genetics-mcp-server: get variant',
  description: `Fetch the full gnomAD population record for one or more variants: allele count, number, and frequency overall and per genetic-ancestry group, homozygote and hemizygote counts, the filtering allele frequency (faf95) — the value to test against a disease threshold such as ACMG/AMP BA1 or BS1, which raw AF is not — quality flags, each callset's own counts and QC filters, site-level exome and genome read-depth coverage, the most severe consequence with its HGVS and LOFTEE call beside the same on the gene's MANE Select (else canonical) transcript, gnomAD's manual LoF curations, in-silico scores, and joined ClinVar significance. On gnomad_r4 the overall counts and joint_populations read gnomAD's joint exome + genome data; every other dataset, gnomad_r4_non_ukb and the other subsets included, publishes no joint data, so its overall counts sum the callsets carrying the variant, a QC-failed one included, and joint_populations is empty. qc_status follows gnomAD's browser: pass when at least one callset carrying the variant passed QC, filtered when none did — the browser hides these by default — so treat a filtered variant's counts as low-confidence rather than an observed frequency. Processes up to ${VARIANT_LOOKUP_LIMIT} distinct IDs in input order with partial success: every declared reason except incoherent_build is reported per item in failed[], with its recovery hint, without failing the other IDs. A coordinate ID carries no build: an absent one whose string also lifts over from the other build fails as variant_not_found_other_build, with the lifted IDs in candidates, while a string valid on both builds can name a different variant on each, which no not-found path can see — so keep IDs on the dataset's build. Retry variant_not_normalized with the stored ID and resolve rsid_not_found with dbSNP or Ensembl. A coordinate miss does not establish absence. Read its coverage or check the exact position with gnomad_get_coverage.\nData source: gnomAD (Broad Institute) — https://gnomad.broadinstitute.org/`,
  annotations: { readOnlyHint: true, openWorldHint: true, idempotentHint: true },
  input: z.object({
    variants: z
      .array(batchVariantIdField)
      .min(1)
      .max(VARIANT_INPUT_LIMIT)
      .describe(
        `1–${VARIANT_INPUT_LIMIT} IDs. Up to ${VARIANT_LOOKUP_LIMIT} distinct lookups per call, with one outcome per occurrence.`,
      ),
    populations: z.boolean().optional().describe('Include broad ancestry rows (default true).'),
    subpopulations: z
      .boolean()
      .optional()
      .describe('Include finer groups independently of populations (default false).'),
    dataset: datasetField,
    reference_genome: referenceGenomeField,
  }),
  output: z.object({
    found: z
      .array(
        VariantRecordSchema.extend({ gene_flags: geneFlagsField }).describe(
          'Population record with gene warnings.',
        ),
      )
      .describe('Variants resolved to a population record.'),
    failed: z.array(FailedItem).describe('Per-item failures, in input order.'),
    deferred: z
      .array(z.string())
      .describe('Unprocessed IDs as supplied, in order. Pass as variants on the next call.'),
    dataset: z.string().describe('Effective gnomAD dataset used for the batch.'),
    reference_genome: z.string().describe('Effective reference build used for the batch.'),
  }),
  enrichment: {
    notice: z
      .string()
      .optional()
      .describe(
        "Deferrals, omitted ancestry, joint or MNV warnings, unavailable ClinVar or liftover data, and the parent release for a subset whose records' faf95 is null.",
      ),
  },
  enrichmentTrailer: { notice: { render: escapeMarkdownInline } },
  errors: [
    {
      reason: 'incoherent_build',
      code: JsonRpcErrorCode.ValidationError,
      when: 'reference_genome was supplied but does not match the dataset.',
      recovery:
        'Omit reference_genome to let it derive, or pass the build matching the dataset (gnomad_r4, gnomad_r3, and their subsets are GRCh38; gnomad_r2_1, its subsets, and exac are GRCh37).',
      thrownBy: 'service',
    },
    {
      reason: 'invalid_variant_id',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A variant ID is outside the chrom-pos-ref-alt or rsID grammar.',
      recovery:
        'Use chrom-pos-ref-alt with chromosome 1–22, X, or Y (optional chr prefix); a positive position; A/C/G/T alleles; or an rsID.',
    },
    {
      reason: 'rsid_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'No variant matched this rsID in the selected dataset.',
      recovery:
        'A missing rsID does not establish absence. dbSNP may have merged it or added it after this release. Resolve the rsID with dbSNP or Ensembl and retry with a chrom-pos-ref-alt ID on the dataset’s build.',
    },
    {
      reason: 'variant_not_normalized',
      code: JsonRpcErrorCode.NotFound,
      when: 'A regional record matches the allele under a different spelling.',
      recovery: 'gnomAD stores this allele under an ID in candidates. Retry with that ID.',
    },
    {
      reason: 'variant_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'No exact coordinate hit or verified candidate. An optional lookup may have failed or run out of time.',
      recovery:
        "A coordinate ID carries no build, so confirm it is on the dataset's reference build, check the allele spelling, then run gnomad_get_coverage at the position before interpreting a missing record.",
    },
    {
      reason: 'variant_not_found_other_build',
      code: JsonRpcErrorCode.NotFound,
      when: 'A coordinate ID is absent from the dataset and, read as an ID on the other build, lifts over to the IDs in candidates.',
      recovery:
        'This ID is absent from the dataset, and the same string also resolves on the other reference build. If the ID was written for that build, retry with a candidate. Otherwise verify the allele spelling and run gnomad_get_coverage at the submitted position before interpreting the miss.',
    },
    {
      reason: 'mitochondrial_unsupported',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A variant ID names the mitochondrial chromosome (M, MT, or chrM).',
      recovery:
        'Use gnomad_get_mitochondrial_variants for mitochondrial variants. This lookup serves chromosomes 1–22, X, and Y.',
      thrownBy: 'service',
    },
    {
      reason: 'ambiguous_rsid',
      code: JsonRpcErrorCode.ValidationError,
      when: 'An rsID maps to more than one variant in the dataset.',
      recovery:
        'Retry with one of the chrom-pos-ref-alt IDs in candidates, or resolve the rsID to a single variant ID with dbSNP or Ensembl.',
      thrownBy: 'service',
    },
    {
      reason: 'graphql_error',
      code: JsonRpcErrorCode.ValidationError,
      when: 'gnomAD rejected the lookup for one ID with a GraphQL error.',
      recovery:
        'Check the ID against the dataset before retrying: gnomAD rejected this lookup as sent, so the same request fails again.',
      thrownBy: 'service',
    },
    {
      reason: 'upstream_build_mismatch',
      code: JsonRpcErrorCode.ValidationError,
      when: 'gnomAD answered one ID with a variant on a different reference build.',
      recovery:
        'Treat this ID as unavailable in this dataset: retry it later, or look it up in another dataset on the same build.',
      thrownBy: 'service',
    },
    {
      reason: 'upstream_unavailable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'gnomAD stayed unavailable or throttled through every retry for one ID.',
      recovery:
        'Wait a few seconds, then retry only the failed IDs. gnomAD is a community-funded API — keep batches small and request volume low.',
      thrownBy: 'service',
    },
    {
      reason: 'upstream_timeout',
      code: JsonRpcErrorCode.Timeout,
      when: 'gnomAD attempts timed out, or the shared 45 s batch budget expired, for one ID.',
      recovery:
        'Wait a few seconds, then retry only the failed IDs, in smaller batches when several timed out.',
      thrownBy: 'service',
    },
    {
      reason: 'upstream_access',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'gnomAD refused the request for one ID (access denied).',
      recovery:
        'Do not retry: gnomAD is refusing requests from this server. Tell the user the lookup is blocked upstream and point them to https://gnomad.broadinstitute.org/.',
      thrownBy: 'service',
    },
    {
      reason: 'invalid_upstream_response',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'gnomAD kept answering one ID with a response that failed validation.',
      recovery:
        'Wait a few seconds, then retry only the failed IDs; gnomAD returned a response this server could not validate.',
      thrownBy: 'service',
    },
  ],

  async handler(input, ctx) {
    const svc = getGnomadService();
    const dsCtx = svc.resolveDatasetContext(input.dataset, input.reference_genome);

    const failure = (
      variant: string,
      reason: z.infer<typeof FailureReason>,
      error: string,
      candidates?: string[],
    ): z.infer<typeof FailedItem> => ({
      variant,
      error,
      reason,
      recovery: ctx.recoveryFor(reason).recovery.hint,
      ...(candidates?.length ? { candidates } : {}),
    });

    // Dispatch distinct IDs concurrently; GnomadService's maxConcurrency semaphore
    // (GNOMAD_MAX_CONCURRENCY, default 2) — acquired per upstream GraphQL call —
    // bounds the actual fan-out, so this stays polite without a serial loop.
    // Promise.all preserves input order in its result array regardless of
    // resolution order, so bucketing the settled outcomes below keeps
    // found[]/failed[] deterministic. A failure carrying a declared reason
    // becomes that ID's outcome, preserving per-item partial success — one bad
    // ID never fails the batch. A cancelled call, or a failure no declared
    // reason covers, is not about one ID and fails the whole call. One start
    // time for the batch gives every upstream request the same
    // deadline, however long the item queued behind the concurrency cap.
    const startedAt = Date.now();
    const { ids, items, deferred } = selectVariantBatch(
      input.variants,
      (value) => normalizeVariantIdentifier(value)?.canonical ?? null,
    );
    const outcomes = await Promise.all(
      ids.map(async (variantId): Promise<VariantLookupOutcome> => {
        try {
          const record = await svc.getVariant(variantId, dsCtx, ctx, {
            startedAt,
            ...(input.subpopulations ? { subpopulations: true } : {}),
          });
          if (record) {
            if (input.populations !== false) return { ok: true, record };
            const { populations: _groups, joint_populations: _joint, ...compact } = record;
            return { ok: true, record: compact };
          }
          return {
            ok: false,
            failure: failure(variantId, 'variant_not_found', `Not found in ${dsCtx.dataset}.`),
            absentId: variantId,
          };
        } catch (err) {
          if (ctx.signal.aborted || !(err instanceof McpError)) throw err;
          const reason = FailureReason.safeParse(err.data?.reason);
          if (!reason.success) throw err;
          const candidates = err.data?.candidates;
          return {
            ok: false,
            failure: failure(
              variantId,
              reason.data,
              err.message,
              Array.isArray(candidates) ? candidates : undefined,
            ),
          };
        }
      }),
    );

    const absentIds = outcomes.flatMap((outcome) =>
      !outcome.ok && outcome.absentId ? [outcome.absentId] : [],
    );
    const geneIds = new Set(
      outcomes.flatMap((outcome) =>
        outcome.ok && outcome.record.gene_id ? [outcome.record.gene_id] : [],
      ),
    );
    const [misses, flags] = await Promise.all([
      absentVariants(svc, absentIds, dsCtx, ctx, startedAt),
      lookupGeneFlags(
        svc,
        [...geneIds],
        dsCtx.reference_genome,
        ctx,
        startedAt + UPSTREAM_CALL_BUDGET_MS,
      ),
    ]);

    const found: (z.infer<typeof VariantRecordSchema> & { gene_flags: string[] | null })[] = [];
    const failed: z.infer<typeof FailedItem>[] = [];
    for (const { variant, index } of items) {
      if (index === null) {
        failed.push(
          failure(
            variant,
            'invalid_variant_id',
            'Malformed ID. Expected chrom-pos-ref-alt (e.g. 1-55051215-G-GA) with ACGT alleles, or an rsID (e.g. rs11591147).',
          ),
        );
        continue;
      }
      const outcome = outcomes[index];
      if (!outcome) throw internalError('Missing outcome for a selected variant.');
      if (outcome.ok) {
        const record = outcome.record;
        found.push({
          ...record,
          gene_flags: record.gene_id ? (flags.get(record.gene_id) ?? null) : null,
        });
        continue;
      }
      const miss = outcome.absentId ? misses.get(outcome.absentId) : undefined;
      if (!miss) {
        failed.push({ ...outcome.failure, variant });
        continue;
      }
      const { reason, candidates, coverage } = miss;
      let message = outcome.failure.error;
      if (reason === 'variant_not_normalized')
        message = 'gnomAD lists this allele under a different coordinate ID.';
      if (reason === 'variant_not_found_other_build')
        message = `Not found in ${dsCtx.dataset}. Read as an ID on the other reference build, the same string lifts over to the ${dsCtx.reference_genome} ${candidates?.length === 1 ? 'ID' : 'IDs'} in candidates.`;
      const entry = failure(variant, reason, message, candidates);
      failed.push(coverage ? { ...entry, coverage, recovery: depthRecovery(reason) } : entry);
    }

    ctx.log.info('gnomad_get_variant resolved', {
      dataset: dsCtx.dataset,
      requested: input.variants.length,
      deferred: deferred.length,
      found: found.length,
      failed: failed.length,
    });

    // ctx.enrich.notice is last-wins, so every part is collected and written once.
    const notices: string[] = [];
    for (const geneId of geneIds) {
      const warning = geneFlagNotice(flags.get(geneId) ?? null);
      if (warning) notices.push(`${geneId}: ${warning}`);
    }
    if (deferred.length) notices.push(deferredNotice(deferred));
    if (input.populations === false) notices.push('Ancestry rows were not requested.');
    const fafParent = recordFafParent(dsCtx);
    if (fafParent && found.length) {
      notices.push(
        `faf95 is null on ${dsCtx.dataset} records: gnomAD's variant record for a ${fafParent} subset carries ${fafParent}'s filtering allele frequency, not the subset's. Look the variant up on ${fafParent} for that release's faf95${fafParent === 'gnomad_r4' ? `, or list it with gnomad_list_gene_variants on ${dsCtx.dataset}, whose faf95_max is the subset's own` : ''}.`,
      );
    }
    const unavailable = found.filter((record) => record.clinvar_unavailable);
    if (unavailable.length) {
      notices.push(
        `ClinVar annotation was unavailable for: ${unavailable.map((record) => record.variant_id).join(', ')}. Population data is complete.`,
      );
    }
    for (const v of new Map(found.map((v) => [v.variant_id, v])).values()) {
      const warnings: string[] = [];
      if (v.joint_filters?.includes('discrepant_frequencies'))
        warnings.push('exome and genome frequencies disagree');
      if (v.joint_filters?.includes('not_called_in_exomes')) warnings.push('not called in exomes');
      if (v.joint_filters?.includes('not_called_in_genomes'))
        warnings.push('not called in genomes');
      if (v.multi_nucleotide_variants?.some((row) => row.changes_amino_acids))
        warnings.push(
          'the combined allele changes amino acids, so individual HGVS and consequence may differ for its carriers',
        );
      if (v.other_build_ids === null) warnings.push('liftover unavailable');
      if (warnings.length) notices.push(`${v.variant_id}: ${warnings.join('; ')}.`);
    }
    if (notices.length) ctx.enrich.notice(notices.join(' '));
    return {
      found,
      failed,
      deferred,
      dataset: dsCtx.dataset,
      reference_genome: dsCtx.reference_genome,
    };
  },

  format: (result) => {
    const af = (v: number | null) => (v != null ? `${v} (${v.toExponential(3)})` : 'Not available');
    const group = (label: string, p: Omit<z.infer<typeof JointPopulationFreq>, 'id'>) =>
      `- ${label}: AC ${p.ac} / AN ${p.an} | AF ${af(p.af)} | hom ${p.homozygote_count}${p.hemizygote_count != null ? ` | hemi ${p.hemizygote_count}` : ''}`;
    const qcFilters = (filters: string[] | null) =>
      filters == null
        ? 'not reported'
        : filters.length
          ? filters.map(escapeMarkdownInline).join(', ')
          : 'none (passed)';
    // A transcript's HGVS and LOFTEE fields in field order, a null one as none.
    const transcriptCalls = (
      t: Pick<
        z.infer<typeof PrimaryTranscript>,
        'hgvsc' | 'hgvsp' | 'lof' | 'lof_filter' | 'lof_flags'
      >,
    ) =>
      `HGVSc ${escapeMarkdownInline(t.hgvsc ?? 'none')} | HGVSp ${escapeMarkdownInline(t.hgvsp ?? 'none')} | LoF ${escapeMarkdownInline(t.lof ?? 'none')} | LoF filter ${escapeMarkdownInline(t.lof_filter ?? 'none')} | LoF flags ${escapeMarkdownInline(t.lof_flags ?? 'none')}`;
    const covNum = (v: number | null) => (v != null ? String(v) : 'Not available');
    const formatCoverage = (
      name: 'exome' | 'genome',
      track: z.infer<typeof VariantTrackCoverage>,
    ) =>
      track
        ? `**Site coverage (${name}):** mean ${covNum(track.mean_depth)} | median ${covNum(track.median_depth)} | frac ≥1×=${covNum(track.fraction_over_1)} 5×=${covNum(track.fraction_over_5)} 10×=${covNum(track.fraction_over_10)} 15×=${covNum(track.fraction_over_15)} 20×=${covNum(track.fraction_over_20)} 25×=${covNum(track.fraction_over_25)} 30×=${covNum(track.fraction_over_30)} 50×=${covNum(track.fraction_over_50)} 100×=${covNum(track.fraction_over_100)}`
        : `**Site coverage (${name}):** Not available`;
    const lines: string[] = [`**Dataset:** ${result.dataset} (${result.reference_genome})`];
    const list = (values: string[] | null) =>
      values === null ? 'not reported' : values.map(escapeMarkdownInline).join(', ') || 'none';
    const split = (source: string, counts: z.infer<typeof SexCounts>) => {
      if (!counts) return;
      for (const [label, row] of [
        ['XX', counts.xx],
        ['XY', counts.xy],
      ] as const) {
        lines.push(
          row
            ? `- ${source} ${label}: AC ${covNum(row.ac)} / AN ${covNum(row.an)} | AF ${af(row.af)} | hom ${covNum(row.homozygote_count)} | hemi ${covNum(row.hemizygote_count)}`
            : `- ${source} ${label}: not reported`,
        );
      }
    };
    for (const v of result.found) {
      lines.push(
        '',
        `**Variant:** ${escapeMarkdownInline(v.variant_id)}${v.rsids.length ? ` (${v.rsids.map(escapeMarkdownInline).join(', ')})` : ''}`,
      );
      lines.push(`**Dataset:** ${v.dataset} | **Build:** ${v.reference_genome}`);
      lines.push(
        `**Gene:** ${escapeMarkdownInline(v.gene_symbol ?? 'Not available')} | **Consequence:** ${escapeMarkdownInline(v.consequence ?? 'Not available')}`,
        geneFlagsText(v.gene_flags),
      );
      lines.push(
        `**Overall:** AC ${v.ac} / AN ${v.an} | AF ${af(v.af)} | hom ${v.homozygote_count}${v.hemizygote_count != null ? ` | hemi ${v.hemizygote_count}` : ''}`,
        `**FAF95 (filtering AF):** ${v.faf95 ? `${af(v.faf95.value)} | group ${escapeMarkdownInline(v.faf95.group ?? 'not reported')} | source ${v.faf95.source}` : 'Not available'}`,
      );
      lines.push(
        `**Callsets:** ${v.source.join(', ') || 'none'} | **Flags:** ${v.flags.length ? v.flags.map(escapeMarkdownInline).join(', ') : 'none'} | **Transcript:** ${escapeMarkdownInline(v.transcript_id ?? 'Not available')}`,
      );
      if (v.transcript_id != null) {
        lines.push(
          `**Consequence transcript:** ${escapeMarkdownInline(v.transcript_id)} | ${transcriptCalls(v)}`,
        );
      }
      const primary = v.primary_transcript;
      lines.push(
        primary
          ? `**Primary transcript:** ${escapeMarkdownInline(primary.transcript_id)} | MANE Select ${primary.is_mane_select == null ? 'not reported' : primary.is_mane_select ? 'yes' : 'no'} | consequence ${escapeMarkdownInline(primary.consequence ?? 'none')} | ${transcriptCalls(primary)}`
          : v.transcript_id == null
            ? '**Primary transcript:** Not available'
            : `**Primary transcript:** none — gnomAD lists no consequence on ${v.gene_symbol ? `${escapeMarkdownInline(v.gene_symbol)}'s` : "the gene's"} MANE Select or canonical transcript`,
      );
      if (v.lof_curations.length) {
        lines.push('**LoF curations:**');
        for (const c of v.lof_curations) {
          lines.push(
            `- ${escapeMarkdownInline(c.gene_symbol ?? 'no symbol')} (${escapeMarkdownInline(c.gene_id)}): ${escapeMarkdownInline(c.verdict)} | project ${escapeMarkdownInline(c.project)} | flags ${c.flags.length ? c.flags.map(escapeMarkdownInline).join(', ') : 'none'}`,
          );
        }
      }
      lines.push(`**QC status:** ${v.qc_status}`);
      lines.push(
        `**Gene ID:** ${escapeMarkdownInline(v.gene_id ?? 'not reported')} | **Other build IDs:** ${v.other_build_ids === null ? 'unavailable' : list(v.other_build_ids)}`,
      );
      lines.push(`**Joint filters:** ${list(v.joint_filters)}`);
      const comparison = v.frequency_comparison;
      if (comparison)
        lines.push(
          `**Frequency comparison:** ${escapeMarkdownInline(comparison.test ?? 'not reported')} | p ${covNum(comparison.p_value)} | groups ${list(comparison.groups)}`,
        );
      if (v.multi_nucleotide_variants) {
        lines.push(
          `**Multi-nucleotide variants:** ${v.multi_nucleotide_variants.length || 'none'}`,
        );
        for (const mnv of v.multi_nucleotide_variants) {
          lines.push(
            `- ${escapeMarkdownInline(mnv.combined_variant_id)} | partners ${list(mnv.other_constituent_snvs)} | changes amino acids ${mnv.changes_amino_acids ?? 'unknown'} | individuals ${covNum(mnv.n_individuals)}`,
          );
        }
      }
      split('overall', v.sex_counts);
      for (const name of ['exome', 'genome'] as const) {
        const callset = v.callsets[name];
        if (callset) {
          const faf = callset.faf95
            ? ` | FAF95 ${callset.faf95.value}${callset.faf95.group != null ? ` (${escapeMarkdownInline(callset.faf95.group)})` : ''}`
            : '';
          lines.push(`${group(name, callset)} | filters ${qcFilters(callset.filters)}${faf}`);
          split(name, callset.sex_counts);
        }
      }
      lines.push(
        formatCoverage('exome', v.coverage.exome),
        formatCoverage('genome', v.coverage.genome),
      );
      if (v.populations?.length) {
        lines.push('**Per-ancestry:**');
        for (const p of v.populations) {
          lines.push(group(`${escapeMarkdownInline(p.id)} (${p.source})`, p));
        }
      }
      if (v.joint_populations?.length) {
        lines.push('**Joint per-ancestry (exomes + genomes):**');
        for (const p of v.joint_populations) lines.push(group(escapeMarkdownInline(p.id), p));
      }
      if (v.subpopulations) {
        lines.push(`**Subpopulations:** ${v.subpopulations.length || 'none'}`);
        for (const row of v.subpopulations) {
          lines.push(
            `- ${escapeMarkdownInline(row.id)} (${escapeMarkdownInline(row.set)}, ${row.source}): AC ${covNum(row.ac)} / AN ${covNum(row.an)} | AF ${af(row.af)} | hom ${covNum(row.homozygote_count)}`,
          );
        }
      }
      if (v.in_silico.length) {
        lines.push(
          `**In-silico:** ${v.in_silico.map((s) => `${escapeMarkdownInline(s.id)}=${s.value ?? 'n/a'}${s.annotation != null ? ` (${escapeMarkdownInline(s.annotation)})` : ''}`).join(', ')}`,
        );
      }
      if (v.clinvar) {
        lines.push(
          `**ClinVar:** ${escapeMarkdownInline(v.clinvar.clinical_significance ?? 'Not available')} | stars ${v.clinvar.gold_stars ?? 'Not available'} | review ${escapeMarkdownInline(v.clinvar.review_status ?? 'Not available')} | VariationID ${escapeMarkdownInline(v.clinvar.clinvar_variation_id ?? 'Not available')} | last evaluated ${escapeMarkdownInline(v.clinvar.last_evaluated ?? 'not reported')} | release ${escapeMarkdownInline(v.clinvar.release_date ?? 'not reported')}`,
        );
      } else {
        lines.push(
          v.clinvar_unavailable
            ? '**ClinVar:** unavailable (lookup failed or timed out)'
            : '**ClinVar:** no entry',
        );
      }
    }
    if (result.failed.length) {
      lines.push('', '### Failed');
      for (const f of result.failed) {
        lines.push(
          `- **${escapeMarkdownInline(f.variant)}:** ${escapeMarkdownInline(f.error)}${f.candidates?.length ? ` Candidates: ${f.candidates.map(escapeMarkdownInline).join(', ')}` : ''} (reason ${f.reason})`,
          `  - Recovery: ${escapeMarkdownInline(f.recovery)}`,
        );
        if (f.coverage)
          lines.push(
            formatCoverage('exome', f.coverage.exome),
            formatCoverage('genome', f.coverage.genome),
          );
      }
    }
    if (result.deferred.length)
      lines.push(
        '',
        '### Deferred',
        ...result.deferred.map((id) => `- ${escapeMarkdownInline(id)}`),
      );
    return [{ type: 'text', text: lines.join('\n') }];
  },
});

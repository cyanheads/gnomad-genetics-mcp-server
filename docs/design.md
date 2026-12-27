# gnomad-genetics-mcp-server — Design

Human population genetics over [gnomAD](https://gnomad.broadinstitute.org) (the Genome Aggregation Database, Broad Institute). Answers the two questions clinical and rare-disease variant interpretation gates on: **how common is this variant** (population allele frequency, broken down by genetic-ancestry group) and **how tolerant is this gene to being broken** (loss-of-function constraint — pLI / LOEUF). gnomAD supplies a ClinVar snapshot. Gene-level ClinVar searches read NCBI directly. Complements `ensembl-mcp-server` (which annotates *what* a variant does) by supplying the frequency and constraint context that turns "this variant exists" into "this variant is plausibly causal."

---

## MCP Surface

### Tools

| Tool | Summary | readOnlyHint | openWorldHint | Key inputs | Output shape |
|---|---|---|---|---|---|
| `gnomad_get_variant` | Nuclear short variants by coordinate ID or rsID. Includes QC, site coverage, consequence, predictions, ancestry and sex counts, ClinVar and other-build mappings. | `true` | `true` | `variants[]` (1–500 by default), `dataset`, `reference_genome`, `populations?` (default true), `subpopulations?` (default false) | `{ found[], failed[], deferred[], dataset, reference_genome }`. Each failure carries `{ variant, error, reason, recovery, candidates?, coverage? }`. |
| `gnomad_get_variant_cooccurrence` | Whether two variants of one gene sit on different haplotypes (in trans) or the same one (in cis), from gnomAD v2.1 exome genotypes: the probability of compound heterozygosity with the genotype and haplotype counts behind it, overall and per ancestry group. The phase answer for a proband with two rare heterozygous variants in a recessive gene and no parental samples. Reads `gnomad_r2_1` only, so it takes no `dataset`. | `true` | `true` | `variants` (exactly two GRCh37 `chrom-pos-ref-alt` IDs on chromosomes 1–22/X/Y, optional `chr` prefix; an rsID fails as `invalid_variant_id`, M/MT as `mitochondrial_unsupported`) | `{ variant_ids[], dataset: 'gnomad_r2_1', reference_genome: 'GRCh37', p_compound_heterozygous, genotype_counts, haplotype_counts, populations[] }` + a `notice` on every result (the reading of the pair, gnomAD's browser rule, gnomAD's calibration caveat) |
| `gnomad_get_gene_constraint` | Loss-of-function constraint for a gene — pLI, LOEUF (`oe_lof_upper`) with CI and percentile, missense/synonymous/LoF Z-scores, observed/expected ratios with missense and synonymous intervals, labeled with the constraint release they come from. The metric that weights a candidate LoF variant. By gene symbol or Ensembl gene ID; a mitochondrial gene returns gnomAD's mitochondrial constraint. | `true` | `true` | `gene` (HGNC symbol e.g. `PCSK9`, or Ensembl gene ID `ENSG…` — obtain from `ensembl_lookup_gene`), `dataset`, `reference_genome` | `{ gene_id, symbol, dataset, reference_genome, constraint_release, pli, oe_lof, oe_lof_lower, oe_lof_upper, oe_lof_percentile, oe_mis, oe_mis_lower, oe_mis_upper, oe_syn, oe_syn_lower, oe_syn_upper, lof_z, mis_z, syn_z, obs/exp_*, constraint_flags[], gene_flags, transcript_id, transcript_type, regional_missense_constraint, mitochondrial_constraint }` (nuclear constraint fields are top-level; `mitochondrial_constraint` is a union tagged by `kind`, null for a nuclear gene; on `exac` the ratios, intervals, LOEUF, percentile, and constraint flags are always null/empty) |
| `gnomad_list_gene_variants` | All variants in a gene / transcript / region with allele frequencies, predicted consequences with the gene and transcript each is on (the transcript marked, on a gene target, against the gene's MANE Select or canonical transcript), and per-callset QC filters with a `qc_status`. Rows also carry `hemizygote_count`, the filtering allele frequency `faf95_max` with its ancestry group, and LOFTEE's `lof` call on the row's transcript; `annotations` appends HGVS, LOFTEE filter and flags, and rsIDs; `populations` appends allele count, number, and frequency per genetic-ancestry group. Filter by gnomAD's consequence category, LOFTEE confidence, frequency threshold, and filtering-allele-frequency threshold; `qc_filtered` counts every matching row that failed QC, and `pass_only` drops those rows after the count and, where a row has no joint data, reads its counts from the callsets that passed QC. Returns one `offset`/`limit` page of the matching rows, re-fetching the target per page; at offset 0 a set too large to inline also spills to a DataCanvas table for SQL (rank by AF, count by consequence), returning `canvas_id` + `table_name` for `gnomad_dataframe_describe`, then `gnomad_dataframe_query`. | `true` | `true` | one of `gene` / `transcript_id` / `region` (blank `gene` / `transcript_id` = omitted); `consequence_class?` (`'lof' \| 'missense' \| 'synonymous' \| 'other'`), `lof_confidence?` (`'HC' \| 'LC'`; keeps rows whose `lof` equals it), `annotations?` (boolean; appends five columns, not a filter), `populations?` (boolean; appends `ac_` / `an_` / `af_<group>` for each of the dataset's groups, not a filter), `clinvar?` (exact snapshot join), `max_af?` (0–1, float), `max_faf?` (0–1, float; keeps rows with `faf95_max` ≤ the value and every row with a null `faf95_max`), `pass_only?` (boolean; absent lists every match), `offset` (default 0), `limit` (default 25; clamped to 3,000), `canvas_id?`, `dataset`, `reference_genome` | `{ target, target_kind, gene_flags, filters, preview[], canvas_id, table_name, spilled, total, truncated, next_offset, qc_filtered, dataset, reference_genome }` |
| `gnomad_list_structural_variants` | Genome structural alleles overlapping a gene or interval. | `true` | `true` | `gene` or `region`, `dataset`, `type?`, `consequence?`, `max_af?`, `pass_only?`, `offset`, `limit`, `canvas_id?` | Target and filters, `qc_filtered`, page of events, dataset and build. Stages `structural_variants`. |
| `gnomad_get_mitochondrial_variants` | Mitochondrial detail by ID or summaries by gene. | `true` | `true` | `dataset`, either `variants[]` or `gene` (only gene accepts `offset`, `limit`, `canvas_id`) | Dataset and build plus `found[]`, `failed[]`, `deferred[]` for IDs or a gene summary page. Only summaries stage as `mitochondrial_variants`. |
| `gnomad_get_coverage` | Sequencing coverage across a gene / transcript / region — mean & median depth and the mean fraction of samples over depth thresholds (1/5/10/15/20/25/30/50/100×), aggregated per callset track; a subset dataset reads its parent release's coverage. Reports callability independently of allele lookup. | `true` | `true` | one of `gene` / `transcript_id` / `region` (blank `gene` / `transcript_id` = omitted); `dataset`, `reference_genome`, `coverage_source?` (`'exome' \| 'genome'`; omit to return every available track) | `{ target, target_kind, gene_flags, summaries[] (per-track positions, target_positions, missing_positions, bucket_count, bucket_size, depth + fraction-over thresholds), dataset, coverage_dataset, reference_genome }` + optional notice (`coverage_dataset` is the release read: `dataset` itself for a release, the parent for a subset) |
| `gnomad_dataframe_query` | Run a read-only SQL `SELECT` against a canvas table staged by a variant list or ClinVar search (rank by AF, group by consequence, count LoF). Use the `canvas_id` and `table_name` returned by those tools. Returns one page of the result: up to `limit` rows, ending before a row that would take the page's row JSON past 4,000,000 characters (a first row over that fails with `row_too_large`). BIGINT values arrive as JSON strings. Each page re-runs the SQL, so stable paging needs an `ORDER BY` over a unique key; `total` is `null` above the canvas row cap, which paging cannot pass. Registered only while the canvas is on. | `true` | `false` | `canvas_id` (from a prior staging call), `sql` (SELECT only), `offset` (default 0), `limit` (default 25; clamped to 3,000) | `{ rows[], columns[], offset, returned, total, truncated, next_offset }` + optional `notice` on a clamp |
| `gnomad_dataframe_describe` | List the tables staged on a canvas and their columns (name + type) before writing SQL. Use the `canvas_id` from a staged variant list or ClinVar window to see what's queryable. Lists tables only. Registered only while the canvas is on. | `true` | `false` | `canvas_id` (from a prior spill call) | `{ tables[] }` (each `{ name, row_count, columns[] }`) |
| `gnomad_dataframe_drop` | *(opt-in; off by default)* Drop a named table from a canvas to reclaim memory. Callable only when `GNOMAD_DATAFRAME_DROP_ENABLED=true` and the canvas is on; otherwise wrapped in `disabledTool()` — absent from `tools/list`, listed as disabled on the HTTP landing page. | `false` | `false` | `canvas_id`, `table_name` (table to drop) | `{ dropped }` (boolean) |
| `gnomad_search_clinvar` | *(optional second source)* Gene-level ClinVar detail beyond what gnomAD joins per variant — pathogenic / likely-pathogenic variant lists, review status (star rating), submission counts — via NCBI E-utilities. Turns variant-level significance into a gene-panel curation view. Each row carries the germline classification (significance, review status, stars, conditions) and any somatic oncogenicity and clinical-impact classification as separate columns. Pages the ClinVar match list in windows of `limit` records (default 10, cap 1,500); each row carries gnomAD-compatible identifiers (`canonical_spdi`, `rsids`, `grch38_variant_id`) for `gnomad_get_variant`, the last derived from the SPDI or filled from gnomAD's own ClinVar mapping. With the canvas on, spills a window too large to inline to canvas and returns `canvas_id` + `table_name` for `gnomad_dataframe_describe`, then `gnomad_dataframe_query`; with it off, the whole window is inline. | `true` | `true` | `gene` (HGNC symbol), `clinical_significance?` (blank = no filter; seven terms map to ClinVar classification properties), `min_review_stars?` (0–4 integer), `last_evaluated_from?` and `last_evaluated_to?` (inclusive YYYY-MM-DD), `offset` (default 0), `limit` (default 10; above 1,500 clamps to 1,500 with a notice, or fails under `GNOMAD_CLAMP_LIMITS=false`; counts fetched records, so date bounds, `min_review_stars` and an unmapped significance term leave a window short), `canvas_id?` | `{ gene, filters: { clinical_significance, min_review_stars, last_evaluated_from, last_evaluated_to }, preview[], canvas_id, table_name, spilled, total, total_found, truncated, next_offset, unavailable_ids[] }` |

> **Naming note.** Repo is `gnomad-genetics-mcp-server`; the tool prefix is the short `gnomad_` (intentional — the longer name disambiguates the repo in a server list; the prefix stays terse for every tool call). Display identity (`createApp` `name`/`title`, manifest `display_name`, docs headers) is the full hyphenated `gnomad-genetics-mcp-server` everywhere — never a Title-Cased "Pretty Name".

> **Canvas access.** Large results and calls with a supplied `canvas_id` stage at offset zero for variant lists and per search window for ClinVar. The accessor surface is the standardized trio: `gnomad_dataframe_query` (run SQL — mandatory once anything emits a `canvas_id`), `gnomad_dataframe_describe` (list staged tables + columns before querying), and `gnomad_dataframe_drop` (opt-in behind `GNOMAD_DATAFRAME_DROP_ENABLED=true`, conditionally registered and absent from `tools/list` when off). With `CANVAS_PROVIDER_TYPE=none` none of the three is registered: each is wrapped in `disabledTool()`, with the gate read at definition time by `isCanvasEnabled()` (an unset, blank, or unsubstituted-placeholder value reads as enabled, since `src/index.ts` defaults it to `duckdb` after imports). See Design Decisions for why describe ships even though the spill tools document their schemas.

### Resources

| URI template | Returns | Notes |
|---|---|---|
| `gnomad://variant/{dataset}/{variantId}` | Same population record as `gnomad_get_variant` for a single variant. | Convenience for clients that support injectable context; the tool is the reliable path. `dataset` segment (e.g. `gnomad_r4`) keeps the URI self-describing — a frequency without its dataset silently misleads. |
| `gnomad://gene/{dataset}/{gene}/constraint` | Same constraint record as `gnomad_get_gene_constraint`, `constraint_release` included. | `gene` = symbol or Ensembl ID. The `dataset` segment routes the constraint source exactly as the tool's `dataset` does. |

Resources mirror default projections for individual nuclear variants and gene constraint. Use tools for optional projections, lists, coverage and mitochondrial variant details.

### Prompts

| Name | Purpose | Args |
|---|---|---|
| `gnomad_variant_triage` | Guided rare-disease variant-triage workflow: resolve the variant → pull its population record → check gene constraint → check the build, allele spelling and exact-position depth on a miss. Emits the tool chain a clinical analyst runs, in order. | `variant` (variantId or rsID), `gene?` (blank = omitted), `dataset?` (any of the 14 `Dataset` values — four releases and ten subsets; blank = omitted, so emitted calls use the server default; anything else is rejected with `-32602`) |

One prompt in v1 — the variant-triage chain is the server's signature workflow and benefits from a structured template (the coverage step is the one analysts most often skip). Other interactions are direct tool calls and don't need prompts.

---

## Overview

gnomAD aggregates exome and genome sequencing across ~807K individuals (v4: 730,947 exomes + 76,215 genomes) into the human-genetics reference for population allele frequency and gene-level constraint. There is **no REST surface** — the only programmatic interface is a GraphQL endpoint at `https://gnomad.broadinstitute.org/api`. The service layer therefore owns a small set of parameterized GraphQL query documents, requesting only the fields each tool returns and validating the typed response.

Ancestry-specific frequencies and gene constraint provide separate evidence for interpreting a variant. Nuclear detail returns broad ancestry counts by default. The ClinVar annotation comes from gnomAD’s snapshot. Use `gnomad_search_clinvar` for live NCBI records.

Primary agent workflows: (1) **frequency lookup** — "how common is `1-55051215-G-GA`, overall and by ancestry?" → `gnomad_get_variant`; (2) **constraint assessment** — "is PCSK9 LoF-intolerant?" → `gnomad_get_gene_constraint`; (3) **gene variant catalog** — "show me the rare LoF variants in BRCA2" → `gnomad_list_gene_variants` (spills to canvas) → `gnomad_dataframe_query` to rank/count; (4) **rare-disease triage** — check coordinate misses against the submitted build, allele representation and site coverage. The server composes with `ensembl-mcp-server` (variant consequence / VEP + gene coordinates — **shared reference build**), `clinicaltrials-mcp-server`, `openfda-mcp-server` / `pubmed-mcp-server`, and a protein server for the gene product.

## Requirements

**Functional**

- Fetch the full population record for a variant by `chrom-pos-ref-alt` variantId or rsID — AC/AN/AF overall and for every genetic-ancestry group, homozygote and (for hemizygous regions) hemizygote counts, quality flags, each callset's own counts and QC filters with a `qc_status`, single-position exome and genome read-depth coverage, the most severe transcript consequence beside the one on the gene's MANE Select (else canonical) transcript, in-silico predictor scores, and joined ClinVar clinical significance.
- Accept a **batch** of variant IDs in one `gnomad_get_variant` call with per-item partial success (a malformed nonempty ID fails locally).
- Serve genome structural variation by overlap and mitochondrial variants by ID or gene. Keep both separate from nuclear short variants.
- Fetch gene loss-of-function constraint by gene symbol or Ensembl gene ID: pLI, LOEUF (`oe_lof_upper`) + its lower bound and percentile, observed/expected for LoF/missense/synonymous with the missense and synonymous 90% intervals, the three Z-scores, and, for a mitochondrial gene, gnomAD's mitochondrial constraint.
- Estimate whether two variants of one gene lie in trans or in cis from gnomAD v2.1 exome genotypes, with the counts behind the probability.
- List all variants in a gene, transcript, or region with AF + predicted consequence, filterable by consequence class and a max-AF threshold; spill a set too large to inline to a DataCanvas table and expose SQL over it.
- Report sequencing coverage (mean/median depth, fraction-of-samples-over-threshold) for a gene / transcript / region, separable by exome vs. genome coverage track.
- *(optional)* Gene-level ClinVar detail via NCBI E-utilities for curation depth beyond the per-variant join.
- Echo the **effective `dataset` and `reference_genome`** in every gnomAD-data tool's output. The ClinVar and dataframe tools echo neither, structural and mitochondrial variant calls derive their build, and `gnomad_get_variant_cooccurrence` takes neither (see Design Decisions).

**Non-functional / constraints**

- **Dataset and reference build are two distinct GraphQL arguments**, not one. `dataset` is a `DatasetId` enum (`gnomad_r4` default; also `gnomad_r3`, `gnomad_r2_1`, `exac`, and ten subsets — each subset keeps part of its release's samples); `reference_genome` is a `ReferenceGenomeId` enum (`GRCh38` default for v4, `GRCh37` for v2). They must be coherent (v4, v3, and their subsets ⇒ GRCh38; v2.1, its subsets, and ExAC ⇒ GRCh37) — the service derives a default `reference_genome` from `dataset` when the caller omits it, and validates the pair against one lineage table that also names each dataset's parent release. Keep the build aligned with `ensembl-mcp-server` or the agent gets silent coordinate mismatches.
- **Keyless** for the entire core (gnomAD GraphQL needs no auth). `gnomad_search_clinvar` (NCBI E-utilities) is also keyless but honors an optional `NCBI_API_KEY` for a higher rate limit.
- **Polite client.** gnomAD's API is free, rate-limited, and community-funded. The service layer uses conservative concurrency, exponential backoff on 429/5xx, and a short per-request timeout. A hosted instance must not bulk-scrape — document this as the single hosting caveat. NCBI E-utilities cap at 3 req/s keyless (10 with a key). Every gnomAD and NCBI request sends `User-Agent: gnomad-genetics-mcp-server/<version> (+https://github.com/cyanheads/gnomad-genetics-mcp-server)` (`src/services/upstream-user-agent.ts`), so the operators can tell this server's traffic apart and reach its source.
- **Licensing / attribution.** gnomAD data is openly licensed; surface gnomAD (Broad Institute) as the source. ClinVar credit goes to NCBI.
- **Constraint names its release.** `gene.gnomad_constraint` takes no arguments — the build picks the table — so `dataset` alone does not say which release answered. The service routes by the dataset's parent release and labels each result: `gnomad_r4` and its subset → GRCh38 `gnomad_constraint`, `gnomAD v4.1.2`; `gnomad_r3` and its subsets → the same table (gnomAD publishes no v3 constraint), `gnomAD v4.1.2`; `gnomad_r2_1` and its subsets → GRCh37 `gnomad_constraint`, `gnomAD v2.1.1`; `exac` → GRCh37 `exac_constraint`, `ExAC r0.3`. gnomAD publishes no subset constraint, so the output echoes the subset as `dataset` while `constraint_release` names the parent's. gnomAD's LoF-intolerance guidance differs by release — LOEUF < 0.45 on v4.1.2, < 0.35 on v2.1.1, pLI only for ExAC (which publishes no ratios, intervals, LOEUF, LOEUF percentile, or flags) — and is stated in descriptions, not enforced. The LOEUF percentile is published for v4.1.2 only.

**Out of scope:** exome CNVs, mitochondrial region and coverage queries, short tandem repeats, automatic coordinate substitution across builds and annotation submission.

## Data Model

Identifiers and the shapes the tools surface. GraphQL field names below match the live schema (`gene.gnomad_constraint`, `variant.<dataset>.…`).

```ts
/** Reference build — a GraphQL ReferenceGenomeId enum. */
type ReferenceGenome = 'GRCh38' | 'GRCh37';

/** Dataset — a GraphQL DatasetId enum, gnomAD's 14 values. Default 'gnomad_r4'. */
type Dataset =
  | 'gnomad_r4' | 'gnomad_r4_non_ukb'
  | 'gnomad_r3' | 'gnomad_r3_controls_and_biobanks' | 'gnomad_r3_non_cancer'
  | 'gnomad_r3_non_neuro' | 'gnomad_r3_non_topmed' | 'gnomad_r3_non_v2'
  | 'gnomad_r2_1' | 'gnomad_r2_1_controls' | 'gnomad_r2_1_non_neuro'
  | 'gnomad_r2_1_non_cancer' | 'gnomad_r2_1_non_topmed'
  | 'exac';

/**
 * The release a dataset belongs to — itself for a release, its parent for a subset.
 * gnomAD publishes coverage and constraint for these four only. One lineage table in
 * the gnomad service maps every Dataset to its ParentDataset and build, and
 * DatasetContext carries { dataset, parent, reference_genome }.
 */
type ParentDataset = 'gnomad_r4' | 'gnomad_r3' | 'gnomad_r2_1' | 'exac';

/**
 * variantId — `chrom-pos-ref-alt`, 1-based, e.g. "1-55051215-G-GA".
 * chrom: 1-22 | X | Y, optional `chr` prefix. ref/alt: [ACGT]+. Validated by regex (see Zod).
 * M / MT parse but are refused as `mitochondrial_unsupported` before any fetch —
 * use gnomad_get_mitochondrial_variants for mitochondrial short variants.
 * Obtain one from ensembl_predict_variant / a VCF, or pass an rsID instead.
 * A colon-separated ID (chr1:55039974:G:T) reads as its dashed form before validation (GNOMAD_NORMALIZE_IDS).
 */
type VariantId = string;

/** rsID — dbSNP refSNP, "rs" + digits, e.g. "rs11591147". Lowercased before lookup (GNOMAD_NORMALIZE_IDS). */
type RsId = string;

/**
 * Gene reference — symbol (PCSK9) or Ensembl gene ID (ENSG00000169174). An Ensembl gene ID is
 * upper-cased and version-stripped (`/^(ENSG\d+)(?:\.\d+)?$/i`); a `_PAR_Y` form and any symbol are sent unchanged.
 */
type GeneRef = string;

/**
 * Region — `chrom-start-stop`, 1-based inclusive, e.g. "1-55039447-55064852".
 * Under GNOMAD_NORMALIZE_IDS a `chrom:start-stop` spelling (optional chr prefix, commas only as
 * thousands groups) is rewritten to this form by a z.preprocess on the region union before its
 * pattern runs; the advertised pattern is unchanged.
 * chrom: 1-22 | X | Y, optional `chr` prefix, sent to gnomAD in canonical form.
 * start ≥ 1, stop < 1,000,000,000, start ≤ stop (else `invalid_region`);
 * stop − start < 2,500,000 (else `region_too_large`); M / MT → `mitochondrial_unsupported`.
 * All checked before any fetch — gnomAD answers each with an HTTP 500.
 */
type Region = string;

/**
 * Genetic-ancestry group codes. The catch-all group is `remaining` on gnomad_r4 and
 * `oth` on every other dataset. ami (Amish) appears in v4 and v3 genomes only.
 */
type AncestryGroup = 'afr' | 'amr' | 'asj' | 'eas' | 'fin' | 'mid' | 'nfe' | 'sas' | 'remaining' | 'oth' | 'ami';

/** One genetic-ancestry group's counts. AF = AC / AN (null when AN == 0). */
interface PopulationFreq {
  id: AncestryGroup;        // afr | amr | asj | eas | fin | mid | nfe | sas | remaining (r4 and its subset) | oth (every other dataset) | ami (genomes only)
  ac: number;               // allele count
  an: number;               // allele number (called chromosomes)
  af: number | null;        // allele frequency
  homozygote_count: number;
  hemizygote_count: number | null; // 0 off X/Y; null when gnomAD reports none
}

/** Single-position coverage for one callset track on a variant record. */
interface VariantTrackCoverage {
  mean_depth: number | null;
  median_depth: number | null; // null on gnomad_r4 and gnomad_r4_non_ukb; populated on r3, r2.1, exac, and their subsets
  fraction_over_1: number | null; fraction_over_5: number | null; fraction_over_10: number | null;
  fraction_over_15: number | null; fraction_over_20: number | null; fraction_over_25: number | null;
  fraction_over_30: number | null; fraction_over_50: number | null; fraction_over_100: number | null; // unrounded floats
}

/** Unknown counts remain null even when a different callset reports a count. */
interface SexVector {
  ac: number | null; an: number | null; af: number | null;
  homozygote_count: number | null; hemizygote_count: number | null;
}
type SexCounts = { xx: SexVector | null; xy: SexVector | null } | null;

/** The population record gnomad_get_variant returns per variant. */
interface VariantRecord {
  variant_id: VariantId;
  gene_id: string | null;
  gene_flags: string[] | null;
  other_build_ids: string[] | null;
  sex_counts: SexCounts;
  joint_filters: string[] | null;
  frequency_comparison: { p_value: number | null; test: string | null; groups: string[] | null } | null;
  multi_nucleotide_variants: {
    combined_variant_id: string; changes_amino_acids: boolean | null;
    n_individuals: number | null; other_constituent_snvs: string[];
  }[] | null;
  subpopulations?: (Omit<SexVector, 'hemizygote_count'> & {
    source: 'exome' | 'genome'; id: string; set: 'subcontinental' | 'hgdp' | '1kg' | 'local_ancestry';
  })[];
  rsids: RsId[];
  reference_genome: ReferenceGenome;
  dataset: Dataset;
  // Overall counts and optional ancestry vectors.
  // Overall counts read gnomAD's joint exome + genome record where it carries an AC
  // (gnomad_r4; its AN spans every callable sample in both callsets), else the sum
  // across carried callsets (no other dataset publishes a joint record, subsets included). ac, an, af
  // (= ac / an), and the zygosity counts always share one source.
  ac: number; an: number; af: number | null;
  homozygote_count: number; hemizygote_count: number | null;
  // Filtering allele frequency (GroupMax FAF95): the lower bound of the 95% CI of the AF of the
  // ancestry group with the highest bound, over non-bottlenecked groups — the figure to test against
  // a disease threshold (ACMG/AMP BA1 / BS1). Joint value wherever a joint record exists (gnomad_r4),
  // its null included; else the higher carried callset; null on gnomad_r4 / gnomad_r3 subsets,
  // whose variant record carries the parent's value.
  faf95: { value: number; group: string | null; source: 'joint' | 'exome' | 'genome' } | null;
  populations?: (PopulationFreq & { source: 'exome' | 'genome' })[];  // per carrying callset
  joint_populations?: PopulationFreq[];  // the joint record's groups; [] without joint data
  // Each callset's own view; null when that callset does not carry the variant (absent
  // from source). filters is gnomAD's QC verdict for the callset: [] passed; vocabulary
  // varies by dataset (AC0, AS_VQSR, InbreedingCoeff on r4; RF on r2_1); null when
  // gnomAD returned no list, which proves no pass.
  callsets: Record<'exome' | 'genome', {
    sex_counts: SexCounts;
    ac: number; an: number; af: number | null;  // af = ac / an
    homozygote_count: number; hemizygote_count: number | null;
    faf95: { value: number; group: string | null } | null;  // this callset's own FAF95
    filters: string[] | null;
  } | null>;
  source: ('exome' | 'genome')[];   // which gnomAD callset(s) carry it — not what an spans
  flags: string[];                  // quality flags, e.g. "lcr", "segdup", "lc_lof"
  qc_status: 'pass' | 'filtered';   // pass when any carried callset has empty filters (gnomAD browser rule)
  // Single-position read depth per track, independent of callsets. Null when unsupported
  // (gnomad_r3 exome, exac genome) or when gnomAD returns an all-null track object (off-capture
  // site — unknown callability, not zero depth). Subsets return their parent release's coverage.
  coverage: Record<'exome' | 'genome', VariantTrackCoverage | null>;
  consequence: string | null;       // most severe VEP term across transcripts (transcript_consequences[0])
  transcript_id: string | null;     // transcript the consequence is on — possibly a non-primary isoform
  // These five describe transcript_id (that transcript's entry in the reply), each null when none:
  hgvsc: string | null; hgvsp: string | null;
  lof: string | null;               // LOFTEE call: HC, LC, or OS
  lof_filter: string | null; lof_flags: string | null;
  primary_transcript: {             // the consequence's gene's MANE Select entry, else its canonical entry;
    transcript_id: string;          //   null when gnomAD lists neither (the variant lies outside both). Same reply.
    is_mane_select: boolean | null; // canonical fallback: null where no MANE status (gene without one; GRCh37)
    consequence: string | null;     // most severe term on this transcript
    hgvsc: string | null; hgvsp: string | null;
    lof: string | null;             // LOFTEE call (e.g. HC, LC)
    lof_filter: string | null; lof_flags: string | null; // LOFTEE filter (e.g. END_TRUNC) and flags (e.g. PHYLOCSF_WEAK)
  } | null;
  // ids vary by dataset — r4: cadd, revel_max, spliceai_ds_max, pangolin_largest_ds, phylop,
  // sift_max, polyphen_max; r3: cadd, revel, splice_ai, primate_ai; r2_1 / exac: none.
  // gnomAD sends each value as a string; r3 writes SpliceAI as "0.00 (no_consequence)",
  // which splits into value 0 + annotation "no_consequence". value is never non-finite:
  // text with no number keeps value null and the raw text in annotation.
  in_silico: { id: string; value: number | null; annotation: string | null }[];
  // gnomAD's manual loss-of-function curations; can overturn a LOFTEE call. [] when gnomAD has none.
  lof_curations: { gene_id: string; gene_symbol: string | null; verdict: string; flags: string[]; project: string }[];
  clinvar: {                        // gnomAD snapshot, no NCBI call
    last_evaluated: string | null; release_date: string | null;
    clinical_significance: string | null;  // e.g. "Pathogenic", "Likely benign"
    review_status: string | null;          // ClinVar review status text
    gold_stars: number | null;              // 0–4 star rating
    clinvar_variation_id: string | null;
  } | null;
  clinvar_unavailable: boolean;     // the ClinVar lookup failed (clinvar null for want of an answer)
}

/**
 * Gene constraint — gene.gnomad_constraint for the gnomAD datasets (a subset
 * reads its parent release's table), gene.exac_constraint for exac, which
 * carries no ratios, intervals, LOEUF, percentile, or flags (those stay null /
 * empty there).
 */
interface GeneConstraint {
  gene_id: string; symbol: string; dataset: Dataset; reference_genome: ReferenceGenome;
  gene_flags: string[] | null;
  transcript_id: string | null; transcript_type: 'mane_select' | 'canonical' | null;
  regional_missense_constraint: {
    passed_qc: boolean | null; has_no_rmc_evidence: boolean | null;
    regions: {
      start: number | null; stop: number | null; aa_start: string | null; aa_stop: string | null;
      obs_mis: number | null; exp_mis: number | null; obs_exp: number | null; p_value: number | null;
    }[] | null;
  } | null;
  constraint_release: 'gnomAD v4.1.2' | 'gnomAD v2.1.1' | 'ExAC r0.3'; // fixed per parent release; the API names no release
  pli: number | null;          // pLI — P(LoF intolerant); >0.9 intolerant
  oe_lof: number | null;       // observed/expected LoF ratio
  oe_lof_lower: number | null; // LOEUF CI lower bound
  oe_lof_upper: number | null; // LOEUF (the headline metric); gnomAD: < 0.45 on v4.1.2, < 0.35 on v2.1.1
  oe_lof_percentile: number | null; // LOEUF percentile bin 0–100 among v4.1.2 MANE Select transcripts; lower is more constrained; v4.1.2 only
  oe_mis: number | null; oe_mis_lower: number | null; oe_mis_upper: number | null; // 90% interval; null on exac
  oe_syn: number | null; oe_syn_lower: number | null; oe_syn_upper: number | null; // 90% interval; null on exac
  lof_z: number | null; mis_z: number | null; syn_z: number | null;
  obs_lof: number | null; exp_lof: number | null;
  obs_mis: number | null; exp_mis: number | null;
  obs_syn: number | null; exp_syn: number | null;
  constraint_flags: string[];  // gnomAD's per-gene caveats (e.g. no_exp_lof, syn_outlier); [] on exac
  // Mitochondrial genes only (null for a nuclear gene, whose nuclear fields are null for a mitochondrial one).
  // From 56,434 gnomAD v4.1 genomes; observed/expected are sums of maximum heteroplasmy over every
  // possible SNV, not variant counts. The same table on every dataset, exac included.
  // All values are non-negative numbers; each arm carries only its own fields.
  mitochondrial_constraint:
    | { kind: 'protein';  // obs_/exp_/oe_ (+ oe_*_lower / oe_*_upper) for lof (stop-gain SNVs only), mis, and syn
        obs_lof: number; exp_lof: number; oe_lof: number; oe_lof_lower: number; oe_lof_upper: number;
        obs_mis: number; exp_mis: number; oe_mis: number; oe_mis_lower: number; oe_mis_upper: number;
        obs_syn: number; exp_syn: number; oe_syn: number; oe_syn_lower: number; oe_syn_upper: number }
    | { kind: 'rna';  // tRNA / rRNA: one set over all SNVs
        observed: number; expected: number; oe: number; oe_lower: number; oe_upper: number }
    | null;
}

/** One row of the gnomad_list_gene_variants canvas table, columns in this order. */
interface GeneVariantRow {
  variant_id: VariantId;
  af: number | null; ac: number; an: number;  // one source, as VariantRecord's overall counts
  consequence: string | null;     // VEP term: most severe in the gene (gene target), the named
                                  // transcript's (transcript target), most severe across transcripts (region)
  // gnomAD's categories (browser vepConsequences.ts): lof = transcript_ablation, splice_acceptor_variant,
  // splice_donor_variant, stop_gained, frameshift_variant; missense = missense_variant, stop_lost,
  // start_lost, inframe_insertion, inframe_deletion; synonymous = synonymous_variant; other = the rest,
  // terms gnomAD lists in no category, and null.
  consequence_class: 'lof' | 'missense' | 'synonymous' | 'other';
  homozygote_count: number;
  hemizygote_count: number | null; // same source as ac / an; 0 off X/Y; null when no summed record reports one
  // Filtering allele frequency (GroupMax FAF95), from the same records as ac / an: joint fafmax on gnomad_r4;
  // the highest callset fafmax on gnomad_r4_non_ukb; the higher callset faf95 on gnomad_r2_1 and its subsets;
  // always null on gnomad_r3, its subsets, and exac.
  faf95_max: number | null;
  faf95_max_group: string | null; // ancestry group faf95_max comes from
  source: string;                 // carried callsets, pipe-joined ("exome|genome")
  flags: string;                  // quality flags, pipe-joined ("" when none)
  exome_filters: string | null;   // exome QC filters, pipe-joined: "" passed, null when exomes do not carry it
  genome_filters: string | null;  // the same for genomes
  qc_status: 'pass' | 'filtered'; // as VariantRecord.qc_status
  gene_id: string | null;         // Ensembl ID of transcript_id's gene: the target's own on a gene / transcript
                                  // target; on a region, gnomAD's per-row gene (a variant in overlapping genes
                                  // is one row, under the gene of its most severe consequence), null there when transcript_id is
  gene_symbol: string | null;     // HGNC symbol of gene_id; null when gene_id is, or gnomAD gives none
  transcript_id: string | null;   // transcript the consequence is on; null when none (intergenic)
  // gene targets only, gnomAD's gene-table † rule: transcript_id is the gene's MANE Select, else (no MANE
  // Select, as on GRCh37) its canonical transcript, else another; null on transcript / region targets
  // and for a gene with neither.
  consequence_transcript: 'mane_select' | 'canonical' | 'other' | null;
  lof: 'HC' | 'LC' | 'OS' | null; // LOFTEE's call on transcript_id (OS = other splice); not consequence_class 'lof', which reads the term
}

/**
 * The row of a call with `annotations: true`: every GeneVariantRow column, then these five, on the
 * rows and in the staged table. Without `annotations` the five are absent (not null).
 */
interface AnnotatedGeneVariantRow extends GeneVariantRow {
  hgvsc: string | null; hgvsp: string | null;       // HGVS on transcript_id
  lof_filter: string | null; lof_flags: string | null;
  rsids: string;                  // dbSNP rsIDs, pipe-joined; '' when none (ClinVar's table joins with ';')
}

/**
 * A call with `populations: true` adds, after base and annotation columns, `ac_<group>`, `an_<group>`, and
 * `af_<group>` for each group of the dataset's parent release (types.ts LIST_ROW_GROUPS, alphabetical):
 *   gnomad_r4 (and non_ukb): afr ami amr asj eas fin mid nfe remaining sas
 *   gnomad_r3 (and subsets): afr ami amr asj eas fin mid nfe oth sas
 *   gnomad_r2_1 (and subsets): afr amr asj eas fin nfe oth sas
 *   exac: afr amr eas fin nfe oth sas
 * ac / an are BIGINT, af DOUBLE, all nullable; null where no record the row's ac / an read lists the group,
 * and af null where an is 0. Without `populations` the columns are absent (not null).
 * A successful clinvar projection appends four nullable columns after those groups:
 * clinvar_significance, clinvar_review_status, clinvar_gold_stars, clinvar_variation_id.
 */

/**
 * gnomad_get_coverage — depth + callability, aggregated per callset track (the
 * as-built shape). gnomAD returns histogram buckets upstream, sized
 * max(floor(size / 500), 1) bp: size is stop − start + 150 for a region (so
 * spans under 850 bp keep 1 bp buckets) and the summed stop − start of the
 * merged exons ±75 bp for a gene or transcript. The histogram zero-fills every
 * bucket between its first and last record, introns included. The service
 * summarizes the buckets overlapping start..stop or the padded exons — a
 * zero bucket inside them counts, one outside never does — into one
 * CoverageSummary per track, so the tool returns summaries[], not buckets[].
 * Nothing is returned past a track's first or last record (the exome
 * capture's edges), so those target bases drop out of positions rather than
 * count as zero. target_positions and missing_positions disclose that gap;
 * missing bases have unknown callability. Supported empty/null tracks produce
 * notices, respecting coverage_source. v3 (and its subsets) serves genome only
 * and ExAC exome only; an unsupported sibling is quiet unless explicitly
 * requested. A subset dataset reads its parent release's coverage, which the
 * result's coverage_dataset names.
 */
interface CoverageSummary {
  source: 'exome' | 'genome';
  positions: number;                 // target bases inside the summarized buckets
  target_positions: number;          // all bases in the merged target intervals
  missing_positions: number;         // target_positions − positions; callability unknown
  bucket_count: number;              // buckets summarized
  bucket_size: number;               // bucket width, bp
  mean_depth: number | null; median_depth: number | null; // across buckets
  fraction_over_1: number | null; fraction_over_5: number | null; fraction_over_10: number | null;
  fraction_over_15: number | null; fraction_over_20: number | null; fraction_over_25: number | null;
  fraction_over_30: number | null; fraction_over_50: number | null; fraction_over_100: number | null; // mean fraction 0–1
}
```

**Per-ancestry group set differs by callset and release.** v4 exomes: `afr amr asj eas fin mid nfe sas remaining`; v4 genomes add `ami` (Amish). v3 genomes carry `oth` in place of `remaining`, plus `ami`; v2.1 and ExAC carry `afr amr asj eas fin nfe oth sas` (ExAC without `asj`). gnomAD also returns sex splits (`afr_XX`), `XX`/`XY` aggregates, v2.1 subgroups (`eas_jpn`, `nfe_bgr`), and 1000 Genomes/HGDP subpopulations (`1kg:*`, `hgdp:*`); the service keeps exact matches to the `AncestryGroup` set, so each callset's groups sum to its AC and AN. `oth` keeps its upstream ID rather than being renamed to `remaining`: the releases compose the group differently, so the ID stays as gnomAD sends it.

**Genome structural variants.** `gnomad_sv_r4` (default) uses GRCh38. `gnomad_sv_r2_1`, `gnomad_sv_r2_1_controls` and `gnomad_sv_r2_1_non_neuro` use GRCh37. A nuclear interval is 1-based inclusive with stop minus start below 10,000,000 bp. Either breakpoint can overlap, so check both `chrom/pos/end` and `chrom2/pos2/end2`. SQL reserves END, so only the staged column uses `end_pos`. Negative length sentinels are unmeasured. Exome CNVs have different denominators and are excluded.

Type and consequence match exactly without regard to case. The inclusive `max_af` keeps unknown AF with a notice. Row `filters` is a JSON array string. Only `"[]"` passes. `qc_filtered` counts failures before `pass_only` drops both failed and unknown QC. Unresolved events can have high frequencies.

**Mitochondrial variants.** Both `gnomad_r4` (default) and `gnomad_r3` use GRCh38. The ID path accepts rsIDs or mitochondrial coordinates, normalizing MT to M. The gene path accepts symbols or Ensembl gene IDs and returns summaries with JSON array strings for filters, flags and rsIDs. Both report heteroplasmic and homoplasmic carriers (`ac_het`, `ac_hom`), called individuals (`an`) and maximum heteroplasmy. Fetch individual IDs for distributions, population and haplogroup counts, transcript consequences, MitoTIP, PON and the ClinVar snapshot.

**No server-side record identity.** Every tool is a read against upstream; there is no local mutable state to version. The only identity to track is the canvas `canvas_id` (opaque 10-char token from the framework) holding a spilled variant/ClinVar list.

## Services

| Service | Wraps / owns | Key methods | Used by |
|---|---|---|---|
| `gnomad` (`src/services/gnomad/gnomad-service.ts`) | The gnomAD GraphQL endpoint. Owns the parameterized query documents, the dataset lineage table (`DATASET_LINEAGE`: parent release and build per dataset), `reference_genome`-from-`dataset` derivation + pair validation, conservative concurrency, `withRetry` backoff (1–2 s base, tuned for a rate-limited upstream), and typed-response validation (including incremental chunked JSON streaming for variant lists via `src/services/gnomad/variant-list-stream.ts`). | `getVariant(id, dsCtx, ctx, options)` per distinct lookup, `listStructuralVariants`, `getMitochondrialVariant` and `listMitochondrialVariants` in dedicated service modules, `getGeneConstraint(gene, …)`; `getVariantCooccurrence(variantIds, ctx)` (one request, `gnomad_r2_1`); `consumeGeneVariants(target, filters, …, consumer)` / `listGeneVariants(target, filters, …)` (streams and filters rows one at a time while holding the concurrency semaphore through staging); `getCoverage(target, …)`; `clinvarVariantIds(gene, ctx, { startedAt })` → VariationID → GRCh38 variant ID from gnomAD's ClinVar join | all core tools |
| `clinvar` (`src/services/clinvar/clinvar-service.ts`) — *optional source* | NCBI E-utilities (`esearch` → `esummary`). Honors `NCBI_API_KEY`, 3/10 req·s pacing, backoff. | `searchGene(gene, filters, ctx)` → one window: `{ rows, totalFound, truncated, nextOffset, unavailableIds }` (`filters` carries `offset`/`limit` → ESearch `retstart`/`retmax`); `gnomad_search_clinvar` then fills null `grch38_variant_id` values through `GnomadService.clinvarVariantIds` | `gnomad_search_clinvar` |
| canvas accessor (`src/services/canvas-accessor.ts`) | Module-level `getCanvas()` / `setCanvas()` over the framework's optional `DataCanvas` (wired in `createApp({ setup })`). Not a domain service — the access shim the canvas skill prescribes. | `getCanvas()`, `setCanvas(core.canvas)` | `gnomad_list_gene_variants`, `gnomad_list_structural_variants`, `gnomad_get_mitochondrial_variants`, `gnomad_search_clinvar`, `gnomad_dataframe_query`, `gnomad_dataframe_describe`, `gnomad_dataframe_drop` |

Each service follows the framework init/accessor pattern (`initGnomadService()` in `setup()`, `getGnomadService()` at request time). Handlers stay pure and throw; the service wraps the full fetch+parse pipeline in `withRetry` so a transient 429/5xx surfaces as `ServiceUnavailable`, not a parse error. ClinVar returns one bounded ESearch window of ESummary batches as a materialized array, while gnomAD's variant list streams its GraphQL response body chunk by chunk (`src/services/gnomad/variant-list-stream.ts`), normalizes each row in a single pass, and feeds `stageRows()` (`src/mcp-server/tools/canvas-staging.ts`) as an `AsyncIterable` while holding the `GnomadService` concurrency semaphore slot through staging (with local canvas/consumer errors excluded from retries). `stageRows()` buffers only up to `previewChars` before acquiring a canvas and streams buffered prefix + sentinel + remaining rows directly into `registerTable()` with an explicit column schema declared from the row type.

## Config

`src/config/server-config.ts` — a lazy-parsed Zod schema, separate from framework config, via `parseEnvConfig` (so errors name the env var, not the schema path).

The first entrypoint dependency, `src/config/environment.ts`, loads cwd `.env` before definitions evaluate on Node or Bun; exported variables win. The variant cap, drop gate, and clamp switch read only their own normalized schema field without populating the full-config cache, and the canvas gate reads `CANVAS_PROVIDER_TYPE` alone. Invalid field values use their schema default solely while constructing definitions. Complete strict validation runs in `setup()` before a transport starts, through the framework's clean configuration-error boundary (`DEBUG=true` includes the stack).

| Env var | Config field | Required | Default | Purpose |
|---|---|---|---|---|
| `GNOMAD_API_BASE_URL` | `gnomadApiBaseUrl` | no | `https://gnomad.broadinstitute.org/api` | Override the GraphQL endpoint (testing / mirror). |
| `GNOMAD_DEFAULT_DATASET` | `defaultDataset` | no | `gnomad_r4` | Nuclear short-variant, coverage and constraint default used when a tool call omits `dataset`: any of the 14 `Dataset` values. |
| `GNOMAD_REQUEST_TIMEOUT_MS` | `requestTimeoutMs` | no | `45000` | Per-attempt gnomAD/NCBI timeout, bounded by the shared 45 s call deadline. |
| `GNOMAD_MAX_CONCURRENCY` | `maxConcurrency` | no | `2` | Cap on concurrent upstream requests — politeness against a community-funded API. |
| `GNOMAD_MAX_VARIANT_BATCH` | `maxVariantBatch` | no | `25` | Distinct IDs processed per nuclear or mitochondrial batch. The input length limit is the greater of 500 and this value. |
| `CLINVAR_BASE_URL` | `clinvarBaseUrl` | no | `https://eutils.ncbi.nlm.nih.gov/entrez/eutils` | NCBI E-utilities base (optional ClinVar tool). |
| `NCBI_API_KEY` | `ncbiApiKey` | no | — | Optional NCBI key. Without it, `gnomad_search_clinvar` runs at the 3 req/s keyless cap; with it, 10 req/s. The rest of the server is unaffected. |
| `CANVAS_PROVIDER_TYPE` | (framework) | no | `duckdb` | Backs the DataCanvas spill behind variant lists and ClinVar windows; `src/index.ts` sets `duckdb` when the variable is unset or empty. `none` disables it: variant lists return every row of each `offset`/`limit` page, and `gnomad_search_clinvar` every row of its window, with `spilled: false` and `canvas_id: ''`, and the three dataframe tools are not registered. The `.mcpb` bundle pins `none`. `@duckdb/node-api` is a direct dependency; not available on Cloudflare Workers. |
| `GNOMAD_DATAFRAME_DROP_ENABLED` | `dataframeDropEnabled` | no | `false` | Gate for the opt-in `gnomad_dataframe_drop` tool. Default off — the tool is wrapped in `disabledTool()` and absent from `tools/list` unless this is `true` and the canvas is on. Read with `z.stringbool()`. |
| `GNOMAD_CLAMP_LIMITS` | `clampLimits` | no | `true` | When true, a `limit` above its tool's cap is clamped to the cap with a notice; the schema advertises a default and a minimum but no maximum. `false` advertises the cap as `maximum` and rejects larger values. Read once as the tool definitions evaluate, with `z.stringbool()`, so an invalid value fails startup. |
| `GNOMAD_NORMALIZE_IDS` | `normalizeIds` | no | `true` | Rewrite one-reading identifier spellings before validation (see Implementation Order step 3). Read through `getServerConfig()` at parse/handle time, never at import; `z.stringbool()`, so an invalid value fails startup. `false` restores strict validation, and `tools/list` is identical either way. |

No required env vars — the server runs keyless out of the box, with the canvas on (`CANVAS_PROVIDER_TYPE=none` turns it off).

## Implementation Order

Each step is independently buildable and testable.

1. **Config + identity.** `server-config.ts` (schema above); set `createApp` `name`/`title` to `gnomad-genetics-mcp-server`; remove echo definitions; wire the canvas accessor in `setup()`.
2. **`gnomad` service.** GraphQL client + parameterized queries, `dataset`→`reference_genome` derivation + pair validation, `withRetry`, typed-response Zod parse. Test against a sparse real payload (a variant absent in one ancestry, a gene with null constraint) — required-vs-optional fields must match upstream nullability.
3. **`gnomad_get_variant`** (batch + partial success) and **`gnomad_get_gene_constraint`** — the two scalar read tools. The `variants` array uses `.max(VARIANT_INPUT_LIMIT)` and validates each item independently so malformed coordinates remain per-item failures. Coordinate IDs accept an optional `chr` prefix, only chromosomes 1–22/X/Y (M/MT parse, then fail per item as `mitochondrial_unsupported` with no fetch), a positive position, and non-empty ACGT alleles; accepted IDs normalize to upper-case unprefixed form before upstream lookup. rsIDs are lowercased before lookup (gnomAD rejects any other case), and colon-separated coordinate IDs read as their dashed form; both are gated by `GNOMAD_NORMALIZE_IDS`. Equivalent stored IDs are suggestions only. `gene` trims before `.min(2)` validation; `region` uses `.regex(/^(?:chr)?[0-9A-Z]+-\d+-\d+$/i)` for shape only, behind a `z.preprocess` that rewrites a `chrom:start-stop` spelling first, and the service region parser owns the chromosome set, coordinate bounds, and span limit.
4. **`gnomad_get_coverage`** — depth/callability over a target; exome/genome source switch.
5. **Canvas wiring + `gnomad_list_gene_variants` + the accessor trio** (`gnomad_dataframe_query`, `gnomad_dataframe_describe`, and the opt-in `gnomad_dataframe_drop`) — the spill emitter and its consumers ship together (a `canvas_id` with no query tool is dead output; describe and drop round out the fleet-standard set). Consequence-class + max-AF filters; stage via `stageRows()`; page by offset/limit, inline-only when the canvas is disabled. Register the dataframe tools only while the canvas is on, and `gnomad_dataframe_drop` only when `GNOMAD_DATAFRAME_DROP_ENABLED=true` too.
6. **Resources** — `gnomad://variant/{dataset}/{variantId}` and `gnomad://gene/{dataset}/{gene}/constraint`, reusing the service methods.
7. **`gnomad_variant_triage` prompt** — the resolve→frequency→constraint→coverage chain.
8. **ClinVar, structural and mitochondrial lists.** Stage ClinVar per NCBI window and the two gnomAD lists at offset 0.
9. **Polish** — descriptions/DX pass (`tool-defs-analysis`), `format()` parity, tests, `devcheck`.

## Workflow Analysis

**1. Rare-disease candidate triage — "is `1-55051215-G-GA` plausibly causal in PCSK9?"** (the signature chain; backs the `gnomad_variant_triage` prompt)

| # | Call | Purpose | Cross-tool hop |
|---|---|---|---|
| 1 | `gnomad_get_variant(variants: ["1-55051215-G-GA"], dataset: gnomad_r4)` | Population frequency + per-ancestry vector + site-level `coverage` + ClinVar join. | — |
| 2 | `gnomad_get_gene_constraint(gene: "PCSK9")` | Is the gene LoF-intolerant? Weights a LoF variant. | gene symbol is caller-known or from `ensembl_lookup_gene`. |
| 3 | `gnomad_get_coverage(region: "1-55051215-55051215", dataset: gnomad_r4)` | Check missing depth or request a regional median after confirming the build and position. | First inspect coverage on the record or failed item. |

A coordinate miss is inconclusive even at a well-covered position. Resolve rsIDs and equivalent alleles first. Depth on a failed item describes the submitted coordinate on the selected build, so a corrected position needs its own depth check.

**2. Gene LoF catalog — "show me the rare LoF variants in BRCA2, ranked by frequency."**

| # | Call | Purpose | Cross-tool hop |
|---|---|---|---|
| 1 | `gnomad_list_gene_variants(gene: "BRCA2", consequence_class: "lof", max_af: 0.001, pass_only: true)` | Stage every matching variant that passed QC on a canvas when the set is too large to inline (`qc_filtered` still counts the dropped QC-failed rows, which sort first at AF 0); return the first `limit` rows inline. | Returns `canvas_id` + `table_name` (`gene_variants`), and a notice naming both follow-up tools. |
| 2 | `gnomad_dataframe_describe(canvas_id)` | Confirm the staged table and its columns before writing SQL. | Takes step 1's `canvas_id`. |
| 3 | `gnomad_dataframe_query(canvas_id, sql: "SELECT variant_id, af, consequence FROM gene_variants ORDER BY af DESC, variant_id")` | Rank / count / group across the **full** set, not the preview. A page carries up to `limit` rows (default 25); follow `next_offset` for more, or add a SQL `LIMIT` when only the top rows matter. | **`canvas_id` and `table_name` come only from step 1's output** — the hop is explicit in both schemas. |

**3. Cross-server build-aligned interpretation** — `ensembl_predict_variant` (GRCh38) yields a `chrom-pos-ref-alt` and consequence → `gnomad_get_variant(…, reference_genome: GRCh38)` for frequency. The hop's correctness condition is **build alignment**: both calls on GRCh38, or the coordinates refer to different assemblies. The design surfaces `reference_genome` on nuclear short-variant, coverage and constraint calls and echoes it in output so the mismatch is visible.

**4. Batch frequency screen** — Inspect `found[]`, follow each `failed[]` recovery hint, and resubmit `deferred[]` as `variants` until empty. Preserve options across calls. For a GRCh37 co-occurrence query starting from GRCh38, use a verified mapping from the found GRCh38 record’s `other_build_ids` or resolve the allele externally.

## Design Decisions

- **`dataset` and `reference_genome` are separate parameters, both echoed in output.** The live GraphQL schema takes them as two distinct enums (`DatasetId`, `ReferenceGenomeId`); idea.md's single "dataset/build" axis would have under-modeled it. The service derives a default `reference_genome` from `dataset` and validates coherence (v4⇒GRCh38), but both are exposed — a frequency from the wrong build silently misleads, so the choice can't be buried in a default.
- **Per-ancestry vector is returned in full by default.** The whole point of gnomAD for clinical use is that a variant common in one genetic-ancestry group and absent in another is the signal. Each group ships its own AC/AN/AF; the handler returns every top-level group the queried callset carries from the fixed `AncestryGroup` set (exome vs. genome differ by `ami`; releases differ by `remaining` vs. `oth`), so the groups of one callset sum to its counts. The set is matched exactly, so sex splits, subgroups, and HGDP/1000 Genomes subpopulations never enter the vector — a group missing from the set would drop silently, which is why `oth` sits beside `remaining`. On detail calls `populations: false` omits `populations` and `joint_populations`. Independently, `subpopulations: true` adds overlapping finer groups, including local ancestry where reported. Never add them to broad counts. `sex_counts` uses the overall source and also appears per callset. Missing contributors leave the corresponding split unknown.
- **Overall counts share one source, and that source is gnomAD's joint record where one exists.** `ac`, `an`, `af`, and the zygosity counts on both `gnomad_get_variant` and `gnomad_list_gene_variants` come from the same record, `af` is always `ac / an`, and `max_af` filters on that `af` — so a list row never pairs a summed count with a single-callset frequency. On `gnomad_r4` that record is `joint`, whose AN counts every callable sample in both callsets, as gnomAD's own browser does for its Total row; elsewhere it is the sum across carried callsets — under `pass_only`, across the carried callsets that passed QC, as gnomAD's browser table drops a failed callset before merging (`VariantList/filterVariants.ts`); a `joint` record is read whole either way. The row's `hemizygote_count` and `faf95_max` come from the same record, so they follow the same rule, and `max_faf` filters on that `faf95_max`. No subset publishes a joint record, so a subset sums its callsets like `gnomad_r3` and `gnomad_r2_1` do. A row no callset passed keeps the full sum, so `qc_filtered`, counted before `pass_only` drops that row, matches the same rows with and without `pass_only`. `gnomad_get_variant` always reads the full sum and carries each callset's own counts in `callsets`. The list selects only the joint totals by default: its groups would take PCSK9's `gnomad_r4` reply 1.91× (1,793,326 → 3,433,212 bytes, as of November 2026), so `populations: true` is the opt-in and the request selects groups only on the record the dataset's rows read (`joint` on `gnomad_r4`, each callset elsewhere; callset groups on `gnomad_r4` set no row). Each `ac_<group>` and `an_<group>` reads that record as the row's `ac` and `an` do, `joint` whole under `pass_only`, elsewhere summed across the carried callsets or, under `pass_only`, the passing ones, so a row's non-null `ac_<group>` sum to its `ac` and `an_<group>` to its `an`; gnomAD's `id: ""` entry, which holds the record's own totals, is skipped. A group no summed record lists is null, a listed group keeps gnomAD's counts (0 included), and `af_<group>` is `ac_<group> / an_<group>`, null when that `an` is 0. `gnomad_get_variant` selects the groups and returns them as `joint_populations`, beside the per-callset `populations`.
- **QC status is reported, never applied by default.** Each callset's `filters` reaches the caller (`callsets.*.filters` on the record, `exome_filters` / `genome_filters` on list rows), and `qc_status` applies gnomAD's browser rule: `pass` when any callset carrying the variant has empty filters. Without it, AC0 rows (no high-quality carrier) read as observed variants at AF 0 and pass every `max_af` — 1,499 of PCSK9's 4,544 `gnomad_r4` rows fail QC, as of November 2026. Rows stay listed because hiding them is a browser display default, would turn a single-position `region` into a false absence, and drops filtered rows that still carry AC; `pass_only` opts into the browser's view after `qc_filtered` has counted them — its rows and its counts: a row without joint data then reads `ac`, `an`, `af`, `homozygote_count`, `hemizygote_count`, and `faf95_max` from its passing callsets only, and `max_af` filters on that `af` (PCSK9 on `gnomad_r2_1` at `max_af` 1e-5: 569 rows, not 575, as of November 2026). Filtering staged rows on `qc_status` keeps the summed counts. The rule reads only empty versus non-empty, since the filter vocabulary differs by dataset (`RF` on `gnomad_r2_1`, `VQSRTranche*` on `exac`). `joint.filters` never decides QC: it carries joint-level flags (`discrepant_frequencies`) and disagrees between the detail and list documents for the same variant. Check `joint_filters` and `frequency_comparison` independently of QC. For `mnv`, inspect `multi_nucleotide_variants` before interpreting an individual SNV. Null means unreported, an empty array means no combinations.
- **`consequence_class` is gnomAD's own consequence category.** The class names are gnomAD's category keys, so the terms follow its browser's table (`vepConsequences.ts`): pLoF holds transcript ablation, splice acceptor/donor, stop gained, and frameshift; missense also holds inframe indels, start lost, and stop lost; any term the table omits, and a null consequence, is `other`, as the browser's filter reads them. The initial set put start/stop lost and `transcript_amplification` in `lof` and inframe indels in `other`, so a `lof` count disagreed with gnomAD's pLoF filter of the same name (CDKN2A: 93 against 71).
- **`consequence` keeps gnomAD's most-severe term; the primary-transcript view sits beside it.** The term is the one gnomAD's own tables show, and `consequence_class` and its filter derive from it, so switching it to the MANE term would break parity and silently re-scope every class count. Instead `gnomad_get_variant` adds `primary_transcript`, read from the `transcript_consequences` already in the reply, and list rows carry `transcript_id` plus, on gene targets, `consequence_transcript`, which reproduces the browser's † rule against the gene's MANE Select (else canonical) transcript. The rule is gene-level, not each row's own `is_mane_select`/`is_canonical` flags: those cannot tell a canonical-but-not-MANE row on a GRCh38 gene from the transcript the browser compares against. A per-transcript list read is no alternative: `transcript().variants` is refused for TTN, and `consequence_in_canonical_transcript` is null on every row sampled.
- **ClinVar snapshots and live records have distinct dates.** On variant details, `release_date` dates the gnomAD snapshot and `last_evaluated` the classification. The short-variant list’s optional `clinvar` join matches exact IDs on the requested target and build before streaming. Unmatched rows retain nulls. A failed lookup or conflicting duplicates omit all four columns with a notice. A successful join reports the snapshot date when known. `gnomad_search_clinvar` queries NCBI directly.
- **Variant lists and ClinVar windows stage analytical rows.** Structural and mitochondrial gene lists use `variantPage` with the same offset-zero staging rule, 14,000-character staging threshold, default page of 25 and cap of 3,000 as the nuclear list. ID lookups, constraint and coverage stay inline.
- **DataCanvas is on by default; the `.mcpb` bundle is inline-only.** The list tools' full value is the SQL path, so `src/index.ts` sets `CANVAS_PROVIDER_TYPE=duckdb` after `.env` loads whenever normalization treats the variable as unset (absent, blank, or a whole unsubstituted placeholder). The bundle strips DuckDB's native bindings to stay portable, so `manifest.json` pins `none`: a bundle running `duckdb` would start normally and then fail on its first staging call.
- **Describe the staged schema before querying.** Projections can change columns on reuse. `gnomad_dataframe_describe` lists the current tables and column types.
- **Reusing a `canvas_id` replaces a named table.** Variant lists write `gene_variants`, `structural_variants` or `mitochondrial_variants` only at offset zero. ClinVar writes `clinvar_variants` for each window. Replacements and drops serialize per tenant, canvas and case-insensitive table name through commit or rollback. A supplied `canvas_id` on a staging call writes the table even when the result fits inline, so the table never holds an earlier call's rows; a zero-row result drops it instead (an empty table would earn a describe/query pointer to nothing). The ClinVar Ensembl-ID short-circuit is the one exception: it searched nothing, so it returns `canvas_id: ''` and leaves a supplied canvas and its table as they were rather than acquiring the canvas only to fail on an unknown id or discard a table the caller still wants. To analyze two genes side by side, query each before re-staging, or use separate canvases — the `canvas_id` input descriptions state this so an agent doesn't assume the two result sets coexist.
- **No canvas is minted for a result that fits inline without a `canvas_id`.** `stageRows()` buffers at most `previewChars` JSON characters before touching the canvas — deciding fit-vs-spill ahead of `acquire()` for both arrays (`gnomad_search_clinvar`) and async streams (`gnomad_list_gene_variants`). Minted canvases count against the per-tenant cap (`CANVAS_MAX_CANVASES_PER_TENANT`), and with auth off every caller shares one tenant, so empty canvases from small lookups would exhaust it. If a streaming write fails or is cancelled mid-stream, DuckDB rolls back its transaction (leaving a reused `canvas_id` intact) and a freshly minted canvas (`instance.isNew`) is dropped so no tenant slot leaks. A fit-inline response without a `canvas_id` carries `canvas_id: ''`, which renders as "no canvas table for this call" — never as a disabled canvas.
- **Inline budgets decide staging; a page or window is the inline answer.** Rows land on both surfaces (`structuredContent.preview` and the `format()` text), so the budgets are set from measured real PCSK9 rows. `gnomad_list_gene_variants` stages every row at offset 0 once the matching rows pass 14,000 JSON characters; its inline rows are the page (`limit`, default 25, about 18.4 KB per response on real `gnomad_r4` PCSK9 rows in the default shape and 21.0 KB with `annotations`, as of November 2026; the tests hold a real-row default page under 24 KB), and with the canvas off every row of the page is returned. `populations` adds 409–451 bytes of structuredContent and 204–247 of `content[]` to each live `gnomad_r4` PCSK9 or CFTR row (November 2026), and the staging check counts those columns like any other. `gnomad_search_clinvar` previews 11,000 JSON characters (~1.98 serialized bytes per character of the heaviest real BRCA1 rows, notice included) while the canvas is on; with it off there is no table to hold the rest, so it returns every row of its window and `limit` is the only page boundary, since a budget cut there made `next_offset` skip the rows past the cut. The cut is a longest-prefix-within-budget rule, not a row count: a row cap sized on the average row let heavy genes (BRCA1's ClinVar rows run about twice the PCSK9 average) overshoot.
- **`gnomad_list_gene_variants` pages by offset/limit, streams responses incrementally, and stages only at offset 0.** gnomAD's `gene.variants` takes no paging argument, so every page re-fetches the target with the same request body. There is no local cache, and gnomAD's proxy cache answers the repeat. Each spilling call acquires a new canvas, and a later page would rewrite the table the first page staged, so `offset > 0` never stages or acquires a canvas, and a supplied `canvas_id` keeps its table. The default `limit` is 25. The cap of 3,000 is where a page of real TTN rows (112,412 on `gnomad_r4`, as of November 2026) reaches about 1.36 MB of structuredContent and 0.74 MB of `content[]` in the 20-column default shape (mean 452.3 JSON characters per row; 31 rows fit the 14,000-character staging budget), 1.65 MB and 0.89 MB with `annotations` (25 columns, 549.8 characters per row, 26 rows in the budget), and 2.62 MB and 1.38 MB with `populations` (50 columns, 871.0 characters per row, 16 rows in the budget). The five annotation fields add about a quarter to the 45.0 MB reply every page re-fetches (10.8 MB for TTN), and `populations` takes it to 85.6 MB (1.90×). Rather than buffering the whole JSON reply and materializing all 112k rows before staging (which peaked at ~1.74 GB RSS at offset 0 and ~1.32 GB at offset 3000 with `populations`), `variant-list-stream.ts` parses each variant incrementally from `response.body`, `normalizeListVariant` builds each row in a single pass, `stageRows()` streams offset-0 rows straight into DuckDB (while `offset > 0` or `CANVAS_PROVIDER_TYPE=none` retains only the `offset..offset + limit` slice), and `GnomadService` holds the concurrency semaphore slot through staging — cutting peak RSS on TTN `populations: true` to ≤ 500 MB at offset 0 and ≤ 250 MB at offset 3000. On gene and transcript targets the gene is selected once at the document root, since selecting it per row would add 227,200 bytes (12.7%) to PCSK9's `gnomad_r4` reply on every page. Filters apply before paging, so `total` and `next_offset` count the rows the filters keep.
- **The list tool echoes `target`, `target_kind`, and `filters`.** These are the `resolveGenomeTarget()` pair `gnomad_get_coverage` echoes, so a normalization reaches both tools alike. `filters` carries the row filters only: `offset`, `limit`, `canvas_id`, `annotations`, `clinvar`, and `populations` stay out, `lof_confidence` is `HC`, `LC`, or null, and `pass_only` is `true` or null. `gnomad_search_clinvar` echoes `gene` and `filters` the same way.
- **An over-cap `limit` is clamped, not rejected, by default.** With `GNOMAD_CLAMP_LIMITS` on, the schema advertises a default and a minimum but no maximum, and a value above the cap is lowered to it with a notice, an info log line, and a `gnomad.input.limit_clamped` count; off, the cap is the schema `maximum`. Caps: `gnomad_dataframe_query` and all three variant lists 3,000, `gnomad_search_clinvar` 1,500 (where a full window of the longest real records, BRCA1's, reaches about 1 MB per surface). Why: a caller asking for more than the cap gets a page and a notice instead of a validation failure.
- **`gnomad_dataframe_query` pages in DuckDB over a per-call view of the caller's SQL.** The SQL is registered as a view for the length of the call (registration runs the canvas gate over the SQL as sent, so refusals are the ones a direct query gets) and dropped when the call ends, cancelled or not. The page reads that view under LIMIT/OFFSET, each row measured as one struct of all its columns, and a running sum ends the page before the row that would take its row JSON past 4,000,000 characters. At most `limit` rows (default 25, cap 3,000) plus one count capped at `CANVAS_DEFAULT_ROW_LIMIT` + 1 leave the engine. Result column names come from `DESCRIBE` of the SQL, so duplicate and case-only names match a direct query; `total` is `null` above the row cap, where paging stops. Consequence: `gnomad_dataframe_describe` lists tables only (`describe({ kind: 'table' })`), so a view an in-flight query holds never appears there. Each page re-runs the SQL, so stable paging needs an `ORDER BY` over a unique key. The SQL gate rejects `json_serialize_plan` and dynamic or quoted catalog-qualified table arguments to `histogram` and `histogram_values`. Use a static staged identifier or a string such as `'main.gene_variants'`.
- **`gnomad_dataframe_drop` is opt-in and off by default.** Dropping a staged table is a mutation (`readOnlyHint: false`); the default-keyless research surface stays read-only, so the tool is gated behind `GNOMAD_DATAFRAME_DROP_ENABLED=true` through `disabledTool()`: when off it never appears in `tools/list` and shows as disabled on the HTTP landing page. Operators who want manual canvas-memory reclamation flip the flag; everyone else gets a strictly read-only surface. (Per-table TTL already reclaims memory automatically, so drop is a convenience, not a requirement.)
- **`gnomad_search_clinvar` pages by offset and reports `total_found`.** A popular gene has thousands of ClinVar records, so one call returns a window of `limit` ESearch IDs (default 10, cap 1,500) and says how many candidates exist (`total_found`, the ESearch count before the post-fetch filters) and where the next window starts; a silent cap read as the complete set. The significance and star floor also go into the ESearch term. Seven terms (`pathogenic`, `likely pathogenic`, `uncertain significance`, `vus`, `likely benign`, `benign`, `conflicting`) go out as ClinVar's germline-classification `[prop]` clauses, from one map that pairs each clause with the whole-word pattern the post-filter applies. Every record of 19 genes was compared (64,850 records, including BRCA1, BRCA2, TP53, KRAS, CFTR, CFH, and CFI, as of November 2026), and each clause returns exactly the records its pattern keeps, so a mapped term on its own gives a dense window and `total_found` is the match count. The star floor does not: ClinVar's `[Review status]` index also matches the review status of a somatic classification, and the germline floor applied after the fetch drops those records, so a `min_review_stars` window can hold fewer rows than `limit` and `total_found` is a candidate count (TP53 at `min_review_stars` 1 and `limit` 100 returned 76 rows of 3,818, as of November 2026). The low-penetrance and VUS-tier properties are listed because those records carry no plain `clinsig_pathogenic` / `clinsig_likely_pathogenic` / `clinsig_vus`; leaving them out drops 68 of CFH's 265 `pathogenic` matches. Any other term goes out as a quoted `[clinical_significance]` phrase, which NCBI rewrites to `[All Fields]` and matches across all fields, so the post-fetch filters stay authoritative and `limit` counts candidates, not returned rows. The significance is normalized once (`"` dropped, underscores read as spaces, trimmed, lowercased), so the term, the post-filter, the notices, and the `filters` echo all use the same value. Either evaluation bound adds a `CLINSIG_LAST_EVAL` range to ESearch. The current germline date can differ from an indexed evaluation, so the summary date must also fall inside the inclusive range. Undated records are excluded. Reversed bounds fail as `invalid_evaluation_range`. Continue via `next_offset` even through zero-row windows because offsets and `total_found` track ESearch candidates.
- **The ClinVar gene goes out as a quoted phrase, `"<gene>"[gene]`.** An unquoted gene carrying query syntax (`PCSK9)`, `((`, a trailing `OR`) detached the `[gene]` tag and NCBI searched all fields, returning other genes' records under the requested label. Quoting keeps any input inside the gene index without adding an input rule; measured live, quoted and unquoted counts match for plain and hyphenated symbols (PCSK9, TTR, BRCA1, HLA-A, NKX2-5, MT-TL1, C9orf72). `"` is removed from the gene first, and a gene that is then empty matches nothing without a request, because NCBI ignores an empty quoted phrase and falls back to all of ClinVar.
- **Staged tables carry a column schema declared from the row type.** Left to inference, a column's type came from whichever rows landed in the preview: a gene whose first rows all had `af` 0 or null staged `af` as BIGINT and truncated every fractional frequency to 0. Each row tool declares its columns with `rowSchema<Row>()` — strings VARCHAR, fractional numbers DOUBLE, integer counts BIGINT, nullability from the row type — and a missing or extra column, a string/number mismatch, or wrong nullability is a compile error. DOUBLE vs BIGINT is the declaration's call, since the type system can't tell a fraction from a count; the staged-column-type tests pin `af` as DOUBLE.
- **ClinVar rows carry a `grch38_variant_id` only where the mapping is exact.** It is derived from the canonical SPDI for single-allele GRCh38 records whose alleles are both non-empty and differ at their first and last base (SNVs, MNVs, delins). Canonical SPDI repeat-expands indels and drops the VCF anchor base, so anchoring them from the SPDI would need a reference lookup per record. Exactness is kept and the scope widened: gnomAD's own ClinVar mapping (`gene.clinvar_variants`, built from the ClinVar VCF, anchor base included) supplies the ID for deletions, insertions, and duplications, and a derived ID is never replaced by a mapped one. gnomAD's mapping lags NCBI's ClinVar; the lag is its only cost, and a row it does not cover stays null rather than guessed. The mapping is one gnomAD request for the symbol NCBI searched, sent after the NCBI search only when a window has a null ID, and is not cached. A row it does not cover keeps `canonical_spdi` and `rsids` and a null `grch38_variant_id`: mitochondrial IDs (`gnomad_get_variant` refuses them), multi-allele, copy-number, and imprecise structural records, and records newer than gnomAD's release.
- **Somatic ClinVar classifications are separate columns, never folded into `clinical_significance`.** A record can carry a germline classification, a somatic oncogenicity classification, and a somatic clinical-impact classification, each with its own review status, evaluation date, and conditions (tumor types). Somatic values reuse germline words, and ClinVar's `clinsig_*[prop]` indexes cover the germline block only, so a merged column would make `pathogenic` match somatic records the index never returned. The significance filter and `min_review_stars` read the germline block alone, and no star rating is derived for a somatic review status.
- **`exac` reads `gene.exac_constraint`; every constraint result names its release.** gnomAD selects the constraint table by build alone, so without routing `exac` would carry gnomAD v2.1.1 metrics and `gnomad_r3` v4 metrics under their own dataset names — and a gene can sit on opposite sides of the pLI 0.9 cutoff between releases (TP53: 0.53 in v2.1.1, 0.91 in ExAC). One query selects both objects and the service reads the one the dataset names; ExAC's metrics pass the same domain checks as gnomAD's (pLI in 0–1, non-negative counts, signed Z-scores). Recalculating ExAC ratios from its counts is out of scope — they stay null rather than derived.
- **One lineage table maps every dataset to its parent release and build; coverage and constraint read the parent and say so.** gnomAD publishes neither per subset: its coverage query fails on every subset (a gene or transcript as a GraphQL error, a region after retried HTTP 500s), and its browser reads the parent through `coverageDatasetId`. A subset therefore sends its parent upstream and returns the parent's figures with `dataset` still echoing the request and `coverage_dataset` (coverage) or `constraint_release` (constraint) naming the release read, plus a notice that the figures cover all of the parent's samples. Echoing the parent in `dataset` instead would break the triage prompt's single-dataset chain, where one `dataset` value reaches the frequency, constraint, and coverage steps.
- **The record-level filtering allele frequency is joint when gnomAD publishes a joint record, else the higher carried callset, and null on `gnomad_r4` and `gnomad_r3` subsets.** `faf95` on `gnomad_get_variant` follows the same joint-first rule as the overall counts, a null joint value included, so the frequency, counts, and FAF of a record describe one set of samples; elsewhere it is the higher callset value, as the browser shows it, with `source` naming which. gnomAD's variant detail document is not keyed by subset, so for a `gnomad_r4` or `gnomad_r3` subset it answers with the parent's FAF; relaying it would label the parent's value as the subset's, so the record carries null and a notice names the parent. List rows key the field by subset, which is why `gnomad_r4_non_ukb` rows carry their own `faf95_max`, and `gnomad_r2_1` subsets carry their own on both surfaces. `gnomad_r3` rows carry none. The 95% level is the one BA1 and BS1 use; 99% is not returned.
- **Mitochondrial constraint is one union field, `kind`-tagged per arm, returned on every dataset.** gnomAD returns a protein-coding mitochondrial gene's constraint (stop-gain, missense, synonymous sets) and a tRNA or rRNA gene's (one set) as different object types. A `z.union([protein, rna, z.null()])` with a `kind` literal per arm keeps upstream's non-null arm types and lets no caller read a protein field on an RNA gene, which a flat object of 20 nullable fields would allow. `.nullable()` over a union is avoided because it emits an `anyOf` branch with no `type`, which the `schema-anyof-needs-type` lint rule flags (Gemini rejects it); the null arm is its own `z.null()` member. It is served on `exac` although `exac` otherwise reads ExAC-only tables, because gnomAD serves one mitochondrial table on both builds and the field description names its source; `constraint_release` labels the nuclear tables only. Mitochondrial short variants have their own tool. Mitochondrial coverage is unavailable.
- **`gnomad_get_variant_cooccurrence` has a fixed dataset and takes its pair as an array.** gnomAD refuses co-occurrence on every dataset but `gnomad_r2_1`, subsets included, so a `dataset` input would have one legal value; the tool reads `gnomad_r2_1`, echoes it with `GRCh37`, and is the one gnomAD-data tool that echoes both without taking them. `variants` is an array of exactly two IDs rather than two named inputs because gnomAD returns an indexed pair in its stored order, so request position cannot label the counts; `variant_ids` in the output does, and every count key names `variant_ids[0]` first. A refusal of the pair is relayed as `cooccurrence_unavailable` with gnomAD's sentence after one request, never retried. A pair no sample carries together returns gnomAD's probability computed from each variant's separate data, which the notice states. gnomAD's browser also flags a pair found in phase as a multi-nucleotide variant, which needs a per-ID `variant` selection; the tool does not check and its description says so.
- **Batch selection precedes requests.** Both ID tools select the first `GNOMAD_MAX_VARIANT_BATCH` distinct canonical IDs, then replay the outcomes in input order within each array. Aliases of selected IDs share a lookup. Malformed nonempty strings fail locally. Remaining occurrences retain their original spellings in `deferred[]` and trigger no requests.
- **Declared per-item failures preserve the rest of the batch.** Each `failed[]` entry carries its own `reason` and `recovery`. Cancellation and undeclared errors reject the call.
- **An absent coordinate ID gets one best-effort liftover hint per batch.** A coordinate ID carries no build, so a GRCh38 ID on `gnomad_r2_1` looks up an unrelated GRCh37 position, and coverage there can read as callable. After the batch settles, the canonical forms of the absent coordinate IDs go into aliased `liftover` documents of up to 25 IDs each, with the direction set by the dataset's build: on GRCh38 the ID is a GRCh37 `source_variant_id` and the candidate is its `liftover`; on GRCh37 it is a GRCh38 `liftover_variant_id` and the candidate is its `source`. Unless a same-build equivalent takes precedence, a hit fails the item as `variant_not_found_other_build` with the lifted IDs in `candidates`; the wording never asserts a mismatch, because a valid ID truly absent from the dataset lifts too (`11-2181023-T-C` on `gnomad_r4`). rsIDs never go in: gnomAD fails the whole document with an HTTP 500 on one. The lift is best-effort like the ClinVar join — a GraphQL error, an HTTP failure, a timeout, a reply whose entries name IDs other than the ones asked for, or an already-spent deadline leaves those IDs without a liftover hint — and a cancelled call still rejects. The liftover result's `datasets` list omits releases that hold the variant, so it is never a filter.
- **Distinguish an ID miss from an allele miss.** A missing nuclear rsID returns `rsid_not_found` without a coordinate. Resolve it with dbSNP or Ensembl. For a coordinate miss, the service requests one-base parent coverage and, for indels or potentially padded alleles, nearby IDs in the selected dataset. It checks up to 200 bases upstream through the submitted REF span. Equivalent sequence with consistent reference evidence yields `variant_not_normalized` and stored candidates ahead of liftover hints. This bounded check cannot rule out other representations. Optional lookup failures leave the miss inconclusive.
- **A null `gene` / `transcript` root is not-found on the list and coverage tools.** gnomAD answers an ID it does not hold with `Gene not found` / `Transcript not found` beside a null root; the service raises `gene_not_found` / `transcript_not_found` (NotFound, not retryable) naming the reference build, ahead of the mitochondrial check. A transient message beside the null root still retries. A region target never raises either; a known feature with no rows stays an empty success.
- **Identifier normalization is one module (`src/services/gnomad/identifier-normalization.ts`).** Every rewrite applies only to spellings with one clear reading, logs once, and increments `gnomad.identifiers.normalized{kind}` (created at module scope; the framework's counter resolves the running meter on each `add`). Gene symbols are never case-folded. `gnomad_search_clinvar`'s Ensembl-ID short-circuit matches versioned IDs regardless of the switch, since it rewrites nothing. The framework repairs empty strings for optional dataset, build, paging, filter, projection and canvas fields before tool handling. Required inputs and invalid nonblank values remain subject to validation.
- **Gene warnings are build-specific.** `gene_flags` on nuclear detail, constraint, short-variant list and coverage outputs preserves gnomAD’s codes separately from constraint and variant flags. Null means unavailable or no single gene (region), `[]` confirms no warnings. Detail requests alias up to 25 distinct genes per lookup and cache successful flags by build and gene. A symbol miss can yield alias or prefix candidates without selecting one. An unfiltered zero-hit ClinVar search can suggest GRCh38 symbols.
- **Preferred transcript and regional constraint answer different questions.** Nuclear constraint uses MANE Select then Ensembl canonical for `transcript_id` and `transcript_type`. Both are null without nuclear metrics or an ID. Check the isoform before applying a metric. Only v2.1 and its subsets request regional missense constraint. Preserve `passed_qc` and `has_no_rmc_evidence` even with an empty interval list. GRCh37 genomic ordering can reverse amino acid order.
- **Recovery hints follow the error contract.** Tool and resource declarations supply default hints. Gene suggestions and depth on coordinate misses can refine the next step. Failed body reads use `upstream_timeout` at the deadline or `upstream_unavailable` on a stream reset.
- **Separate ambiguous GraphQL errors by request.** A clean nuclear coordinate lookup includes the population record, ClinVar snapshot and liftover to the other build. An error beside a populated variant triggers an isolated population read followed by the optional joins. An rsID resolves before those joins. A partial annotation reply can require a ClinVar-only retry. A validated population record survives annotation failure with `clinvar_unavailable: true`. `other_build_ids` is null for unavailable mappings and empty when no entry was returned.
- **Every upstream-backed call shares one 45 s deadline.** `UPSTREAM_CALL_BUDGET_MS` covers semaphore and NCBI pacing waits, retry backoff, headers, body reads, rsID resolution, split variant requests, the liftover hint for absent IDs, every ESummary batch, and the gnomAD ClinVar-mapping request that follows the NCBI search (`gnomad_search_clinvar` takes its start before the search, so the two upstreams share one budget and a spent budget leaves the unfilled IDs null with a notice). Every variant in a batch, and the batch's liftover requests, share its start — the variant resource passes one start to its lookup and its lift — so a lift starts only while time remains and ends at the deadline; unfinished primary items return `upstream_timeout` while completed items remain in input order. A validated population record survives ClinVar-only failure or expiry with `clinvar_unavailable: true`. Cancellation removes queued work and rejects the call with the caller's reason. The fixed bound leaves margin below a 60 s client timeout; per-attempt timeouts remain separately configurable.
- **A pathless “Variant not found” beside `variant: null` is a coordinate lookup miss**, whatever `clinvar_variant` carries. A transient error retries the combined request and ends as `upstream_unavailable`. Other errors fail as `graphql_error`.
- **Site depth depends on the lookup path.** Found variants include `VariantDetails.coverage` with unrounded fractions and no v4 median. Unsupported or all-null tracks become null. A coordinate miss can include regional `coverage` in `failed[]` or resource `error.data`, including a v4 median and zero-filled positions. Both paths use parent coverage for subsets. Use `gnomad_get_coverage` for missing detail or multi-base profiles.
- **Coverage summaries cover exactly the buckets gnomAD queried for the target, and say so.** gnomAD's coverage is a histogram whose buckets widen with the target (15 bp across PCSK9) and whose zero-filled buckets span every intron between a gene's exons. Averaging every returned bucket diluted PCSK9's genome depth from 32.5 to 10.2; summarizing only the buckets overlapping `start..stop` or the exons ±75 bp keeps a measured zero inside the target and drops the introns gnomAD never read. `positions` counts observed target bases inside returned buckets; `target_positions` counts all target bases, and their difference is `missing_positions`, whose callability is unknown. `bucket_size` / `bucket_count` state the resolution so a mean is never read as per-base. Bucket size follows gnomAD's own formula rather than the returned count, because exome buckets can be absent at the edges of the capture.
- **`region` / `transcript_id` / `gene` are mutually-exclusive inputs on the list + coverage tools.** All three address "a stretch of the genome"; accepting one of three (validated: exactly one present) keeps the surface tight without three near-duplicate tools.
- **Each tool's definition text is bounded, and each caveat is stated once in a tool.** Every session loads `tools/list` before its first call, so its size is paid on every session. A caveat that changes how a value reads (the FAF95 definition, FAF rather than raw AF for BA1/BS1, the QC rule, joint AN on `gnomad_r4`, the dataset–build rule, the subset FAF nulls) sits in one string of each tool that returns the value, and a field description carries only what its name, its type, and the tool description leave unsaid. `tests/tools/definition-statements.test.ts` pins the once-per-tool rules. `tests/smoke/tool-surface.smoke.test.ts` sums each tool's server-authored bytes (the tool description, every `description` in its input, output, and enrichment schemas, and every `errors[].when`) from its definition with the canvas on, and fails above a per-tool ceiling of the trimmed figure plus 100 bytes. The sum is read from the definition, not from `tools/list`, so the bound holds across framework releases, whose error envelope and schema serialization the server does not author. A change that adds text either fits under its tool's ceiling or raises the ceiling in the same diff.
- **One prompt (`gnomad_variant_triage`), no app tools.** The triage chain is the server's signature workflow and the coverage step is reliably skipped — a structured prompt earns its place. App tools don't: every surface here is read-by-LLM, not scrubbed-by-human in real time, so the iframe/CSP/format-twin cost has no payoff.

## Known Limitations

- **Community-funded rate limits.** gnomAD's API is free but throttles; aggressive use gets 429s. The server caps concurrency (default 2) and backs off, which makes large gene-variant pulls and big batches slower but well-behaved. A hosted instance must not bulk-scrape — the single hosting caveat.
- **Constraint release labels are static.** gnomAD's API carries no release identifier, so `constraint_release` comes from a fixed parent release → release map in the service (a subset maps through its parent). When gnomAD republishes a table (GRCh38 moved to v4.1.2 on 2026-09-28, values unchanged from v4.1.1), the map needs a matching edit. `gnomad_r3` has no constraint of its own and serves the GRCh38 v4.1.2 table, which the label and the tool's text state.
- **Liftover cannot identify the intended build.** `other_build_ids` maps a found allele outward. `variant_not_found_other_build` instead tests whether the submitted string on the opposite build maps into this one. Neither substitutes coordinates. A string can resolve on both builds to unrelated alleles. Confirm the original assembly independently.
- **Sparse / null fields are real.** Many variants lack in-silico scores, ClinVar entries, or counts in a given ancestry; many genes have null constraint. Optional-vs-required field modeling follows actual upstream nullability — the server preserves uncertainty and never fabricates a value from a missing field.
- **Exome vs. genome split.** AC/AN, coverage, and the ancestry-group set differ between the exome and genome callsets. The variant record reports which callset(s) carry the variant (`source`) and keeps `populations` per callset; coverage exposes an explicit exome/genome source switch. On `gnomad_r4` the overall counts and `joint_populations` come from gnomAD's joint record instead, whose AN covers every callable sample in both callsets — so overall `an` can span a callset that does not carry the variant, and `source` no longer tells you what `an` counts. Summing only the carried callsets there overstates a single-callset variant's AF (up to 20× for a genome-only PCSK9 variant). Datasets without a joint record (every dataset but `gnomad_r4`: `gnomad_r3`, `gnomad_r2_1`, `exac`, and all subsets) keep that carried-callset sum, a QC-failed callset included — except on `gnomad_list_gene_variants` under `pass_only`, which sums only the callsets that passed (on `gnomad_r2_1`, `1-55505483-C-G` reads `an` 31408 there and 210338 otherwise, as of November 2026). The list's `populations` columns follow the same rule: gnomAD's joint groups on `gnomad_r4`, elsewhere each group summed across the carried callsets (the passing ones under `pass_only`), so a group listed by one callset only has `an` counting that callset alone, and a group no summed callset lists is null — `gnomad_r4_non_ukb`'s exome-only row has null `ami`, which only genomes list there.
- **`gnomad_dataframe_query` needs the canvas, which `CANVAS_PROVIDER_TYPE=none` disables.** With it off the dataframe tools are not registered, and the list tools return every row of each page or window inline with `spilled: false` and `canvas_id: ''`; exhaustive analysis means paging, since there is no SQL path. The canvas/SQL path is unavailable there and in the `.mcpb` bundle, which pins `none`, and unavailable entirely on Cloudflare Workers (DuckDB has no V8-isolate build).
- **Each nuclear short-variant list page re-fetches the whole target.** A walk of TTN (112,412 variants on `gnomad_r4` as of November 2026) is 38 fetches at `limit` 3,000. The server streams each reply incrementally — staging offset-0 rows straight into DuckDB and retaining only the `offset..offset + limit` slice on later pages or with the canvas off — rather than materializing the whole target in memory, though the upstream network transfer still repeats per page. Narrow with `consequence_class`, `max_af`, or `pass_only`, or use a region.
- **An engine error raised while a `gnomad_dataframe_query` page runs can mislead on location.** A `sql_execution_error` (e.g. a failed CAST) can carry a `LINE` context that points into the server's paging statement rather than the SQL as sent; the error text before it names the failure.

## v1 Scope vs. Deferred

**v1 (core, keyless, single-source):**

- `gnomad_get_variant` (batch + partial success), `gnomad_get_variant_cooccurrence`, `gnomad_get_gene_constraint`, `gnomad_get_coverage`
- `gnomad_list_gene_variants`, `gnomad_list_structural_variants`, `gnomad_get_mitochondrial_variants` + the DataCanvas accessor trio: `gnomad_dataframe_query`, `gnomad_dataframe_describe`, and `gnomad_dataframe_drop` (opt-in behind `GNOMAD_DATAFRAME_DROP_ENABLED`, off by default)
- Resources `gnomad://variant/{dataset}/{variantId}`, `gnomad://gene/{dataset}/{gene}/constraint`
- Prompt `gnomad_variant_triage`
- All gnomAD data tools echo dataset and build. Structural and mitochondrial variants derive the build. Co-occurrence is fixed to `gnomad_r2_1`.

**Live NCBI source:**

- `gnomad_search_clinvar` + `clinvar` service (NCBI E-utilities, optional `NCBI_API_KEY`)

**Deferred (out of v1):**

- Exome CNVs, mitochondrial region queries and coverage, short-tandem-repeat catalog
- Translating or auto-retrying IDs across builds (the liftover hint only names candidates); any write / annotation-submission path
- A multi-variant constraint-weighted prioritization workflow tool (could combine list + constraint + coverage into one ranked call) — revisit if a single composite "prioritize variants in this gene" action proves a common ask.

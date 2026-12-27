# Changelog

All notable changes to this project. Each entry links to its full per-version file in [changelog/](changelog/).

## [0.7.0](changelog/0.7.x/0.7.0.md) — 2026-12-27 · ⚠️ Breaking

Two new tools cover structural and mitochondrial variants. Nuclear lookups add gene warnings and ClinVar dates, and dataframe queries restrict plan serialization and histogram sources.

## [0.6.2](changelog/0.6.x/0.6.2.md) — 2026-12-23

Site-level read-depth coverage on gnomad_get_variant and gnomad://variant, streamed gnomad_list_gene_variants queries, 45 s default request timeout, per-release region_too_large spans, and opt-in usage reports.

## [0.6.1](changelog/0.6.x/0.6.1.md) — 2026-11-25

gnomad_list_gene_variants gains an opt-in populations input for per-ancestry counts and frequencies and a gene on every row; tool-definition text is trimmed so each caveat is stated once per tool; every upstream request sends a User-Agent; a call cancelled before staging no longer mints an empty canvas.

## [0.6.0](changelog/0.6.x/0.6.0.md) — 2026-11-03

Adds gnomad_get_variant_cooccurrence, filtering allele frequency, LOFTEE and HGVS fields, ten subset datasets, the LOEUF percentile and mitochondrial constraint, hemizygote counts, and ClinVar somatic classifications; ClinVar indel rows gain GRCh38 IDs from gnomAD's ClinVar mapping.

## [0.5.2](changelog/0.5.x/0.5.2.md) — 2026-11-01 · 🛡️ Security

An unknown gene or transcript fails instead of returning an empty success, wrong-build variant IDs name their other-build candidates, gnomad_list_gene_variants pages by offset, common ID spellings normalize, over-cap limits clamp, ClinVar significance filters narrow server-side, and gnomad_dataframe_query pages are bounded.

## [0.5.1](changelog/0.5.x/0.5.1.md) — 2026-11-01

Variant records and gene-variant rows carry gnomAD's QC status and per-callset counts, gnomad_r4 overall counts read gnomAD's joint data, consequences name their transcript, consequence_class follows gnomAD's categories, and ClinVar's placeholder dates read as null.

## [0.5.0](changelog/0.5.x/0.5.0.md) — 2026-10-28

Publish a ClinVar-to-gnomAD workflow guide over MCP and preserve SDK skill modules in desktop bundles.

## [0.4.2](changelog/0.4.x/0.4.2.md) — 2026-10-24 · ⚠️ Breaking

Bound upstream calls and disclose coverage gaps.

## [0.4.1](changelog/0.4.x/0.4.1.md) — 2026-10-14

A failed ClinVar join no longer drops the variant: gnomad_get_variant returns it with clinvar_unavailable: true. gnomad_get_coverage summaries cover only the buckets that overlap the target, so gene depths stop averaging in introns, and gain bucket_count and bucket_size.

## [0.4.0](changelog/0.4.x/0.4.0.md) — 2026-09-30 · ⚠️ Breaking

gnomad_dataframe_query returns pages, with total in place of row_count and 100 rows by default. Bad regions and mitochondrial targets fail with typed errors instead of retries or false absence, every failure carries a declared reason and hint, exac serves ExAC constraint under a named release, and gnomad_r3 SpliceAI scores parse.

## [0.3.0](changelog/0.3.x/0.3.0.md) — 2026-09-23

gnomad_search_clinvar pages through ClinVar in windows that report completeness and returns gnomAD-compatible variant IDs. Canvas staging no longer mints empty canvases, replaces a reused table, and keeps responses near 24 KB.

## [0.2.2](changelog/0.2.x/0.2.2.md) — 2026-09-20

The mcp-ts-core ^0.13.6 upgrade changes how invalid tool arguments are rejected: InvalidParams with a schema-derived recovery hint, and a camelCase spelling of a declared parameter now accepted. The server declares its stateless session posture in code, and the linux/amd64 image carries the target platform @duckdb binding again.

## [0.2.1](changelog/0.2.x/0.2.1.md) — 2026-08-30

Hardens variant and ClinVar boundaries: trims gene inputs, validates and canonicalizes coordinate IDs and upstream build labels, preserves variant hits when the optional ClinVar join fails, returns candidate IDs for ambiguous rsIDs, adds gnomAD attribution, and drops unused fast-check while refreshing dev dependencies.

## [0.2.0](changelog/0.2.x/0.2.0.md) — 2026-08-21 · ⚠️ Breaking

Adopts MCP SDK v2 through mcp-ts-core 0.12.3, tightening advertised tool schemas and serving protocol revision 2026-07-28; the release also adds the hosted endpoint, expands boundary coverage, and refreshes the build and packaging toolchain.

## [0.1.5](changelog/0.1.x/0.1.5.md) — 2026-06-30

gnomad_get_variant batch lookups now dispatch concurrently under the existing GNOMAD_MAX_CONCURRENCY cap instead of a serial loop; per-item partial success and stable input-order found[]/failed[] are unchanged, with no schema change.

## [0.1.4](changelog/0.1.x/0.1.4.md) — 2026-06-30 · 🛡️ Security

Two fixes plus a security-bearing framework bump: gnomad_get_coverage bounds region coverage to the requested span (no more padded-window leakage); gnomad_search_clinvar names the cause for Ensembl gene IDs instead of a bare empty result; and adopting @cyanheads/mcp-ts-core ^0.10.10 re-resolves the transitive js-yaml, clearing GHSA-h67p-54hq-rp68.

## [0.1.3](changelog/0.1.x/0.1.3.md) — 2026-06-28

Three fixes: an inverted region (start > stop) is rejected immediately as a validation error instead of exhausting the retry budget; GNOMAD_MAX_VARIANT_BATCH now drives the gnomad_get_variant batch cap (was hard-coded 25); and gnomad_variant_triage confirms the exact variant position for callability instead of gene-level coverage.

## [0.1.2](changelog/0.1.x/0.1.2.md) — 2026-06-27

Three correctness fixes: the gnomad_search_clinvar clinical_significance filter is enforced post-fetch and composes with min_review_stars, gnomad_list_gene_variants reports joint AN/AF for dual-callset rows, and the gnomad_get_gene_constraint LOEUF interval renders oe_lof_upper as its upper bound.

## [0.1.1](changelog/0.1.x/0.1.1.md) — 2026-06-25

Scopes the npm package to @cyanheads/gnomad-genetics-mcp-server and finalizes publish metadata. First release carrying the full gnomAD surface — allele frequencies by ancestry, gene loss-of-function constraint, gene variant lists, sequencing coverage, and gene-level ClinVar, with a DataCanvas SQL path.

## [0.1.0](changelog/0.1.x/0.1.0.md) — 2026-06-24

Initial release — gnomAD population genetics over MCP: variant allele frequencies by ancestry, gene loss-of-function constraint, gene variant lists, sequencing coverage, and gene-level ClinVar, with a DataCanvas SQL path.

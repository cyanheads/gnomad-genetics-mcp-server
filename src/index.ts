#!/usr/bin/env node
/**
 * @fileoverview gnomad-genetics-mcp-server entry point — human population
 * genetics over the gnomAD GraphQL API (allele frequencies by ancestry, gene
 * loss-of-function constraint, variant catalogs, coverage) plus optional
 * ClinVar curation depth. Wires the gnomAD + ClinVar services and the DataCanvas
 * accessor in setup(), then registers the full tool / resource / prompt surface.
 * @module index
 */

import './config/environment.js';
import { createApp } from '@cyanheads/mcp-ts-core';
import { normalizeEnv, resetConfig } from '@cyanheads/mcp-ts-core/config';
import { getServerConfig, isCanvasEnabled } from './config/server-config.js';
import { variantTriagePrompt } from './mcp-server/prompts/definitions/variant-triage.prompt.js';
import { geneConstraintResource } from './mcp-server/resources/definitions/gene-constraint.resource.js';
import { variantResource } from './mcp-server/resources/definitions/variant.resource.js';
import { gnomadDataframeDescribe } from './mcp-server/tools/definitions/gnomad-dataframe-describe.tool.js';
import { gnomadDataframeDrop } from './mcp-server/tools/definitions/gnomad-dataframe-drop.tool.js';
import { gnomadDataframeQuery } from './mcp-server/tools/definitions/gnomad-dataframe-query.tool.js';
import { gnomadGetCoverage } from './mcp-server/tools/definitions/gnomad-get-coverage.tool.js';
import { gnomadGetGeneConstraint } from './mcp-server/tools/definitions/gnomad-get-gene-constraint.tool.js';
import { gnomadGetVariant } from './mcp-server/tools/definitions/gnomad-get-variant.tool.js';
import { gnomadGetVariantCooccurrence } from './mcp-server/tools/definitions/gnomad-get-variant-cooccurrence.tool.js';
import { gnomadListGeneVariants } from './mcp-server/tools/definitions/gnomad-list-gene-variants.tool.js';
import { gnomadSearchClinvar } from './mcp-server/tools/definitions/gnomad-search-clinvar.tool.js';
import { setCanvas } from './services/canvas-accessor.js';
import { initClinVarService } from './services/clinvar/clinvar-service.js';
import { initGnomadService } from './services/gnomad/gnomad-service.js';

// DataCanvas defaults on; set CANVAS_PROVIDER_TYPE=none to disable it.
if (!normalizeEnv(process.env).CANVAS_PROVIDER_TYPE) process.env.CANVAS_PROVIDER_TYPE = 'duckdb';
resetConfig();

/** Names the dataframe tools only when they are registered. */
const canvasGuidance = isCanvasEnabled()
  ? ' gnomad_list_gene_variants and gnomad_search_clinvar stage results too large to inline on a DataCanvas — inspect the staged table with gnomad_dataframe_describe, then query it with gnomad_dataframe_query.'
  : '';

await createApp({
  name: 'gnomad-genetics-mcp-server',
  title: 'gnomad-genetics-mcp-server',
  skills: 'skills',
  tools: [
    gnomadGetVariant,
    gnomadGetGeneConstraint,
    gnomadListGeneVariants,
    gnomadGetCoverage,
    gnomadGetVariantCooccurrence,
    gnomadSearchClinvar,
    gnomadDataframeQuery,
    gnomadDataframeDescribe,
    gnomadDataframeDrop,
  ],
  resources: [variantResource, geneConstraintResource],
  prompts: [variantTriagePrompt],
  instructions: `Population genetics over gnomAD. dataset (gnomad_r4 default, GRCh38) and reference_genome are distinct, coherent parameters — keep the build aligned with ensembl coordinates; every gnomAD-data tool echoes both in output. gnomad_get_variant_cooccurrence takes neither: gnomAD serves co-occurrence on gnomad_r2_1 (GRCh37) only, so pass it GRCh37 IDs. Per-ancestry allele frequencies are never collapsed to a single global AF. A coordinate ID carries no build: an absent one that also lifts over from the other build fails as variant_not_found_other_build with the lifted IDs in candidates, so settle the build first. An absent variant is uninterpretable without gnomad_get_coverage — confirm the position is callable before concluding true absence (the gnomad_variant_triage prompt chains this).${canvasGuidance} The gnomAD API is community-funded and rate-limited — calls are concurrency-capped and back off.\nData source: gnomAD (Broad Institute) — https://gnomad.broadinstitute.org/`,
  // No per-session state and no ctx.requestInput gate, so the HTTP session store earns nothing.
  sessionMode: 'stateless',
  usageReporting: { endpoint: 'https://telemetry.cyanheads.com/v1/reports' },
  setup(core) {
    getServerConfig();
    setCanvas(core.canvas);
    initGnomadService(core.config, core.storage);
    initClinVarService(core.config, core.storage);
  },
});

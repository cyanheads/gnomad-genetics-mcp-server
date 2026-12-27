/**
 * @fileoverview Gene annotations through the production queries, stream parser and renderers.
 * @module tests/integration/gene-annotations.integration.test
 */

import {
  CanvasRegistry,
  DataCanvas,
  DEFAULT_CANVAS_REGISTRY_OPTIONS,
  DuckdbProvider,
} from '@cyanheads/mcp-ts-core/canvas';
import { createMockContext, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { gnomadDataframeQuery } from '@/mcp-server/tools/definitions/gnomad-dataframe-query.tool.js';
import { gnomadGetCoverage } from '@/mcp-server/tools/definitions/gnomad-get-coverage.tool.js';
import { gnomadGetGeneConstraint } from '@/mcp-server/tools/definitions/gnomad-get-gene-constraint.tool.js';
import { gnomadListGeneVariants } from '@/mcp-server/tools/definitions/gnomad-list-gene-variants.tool.js';
import { gnomadSearchClinvar } from '@/mcp-server/tools/definitions/gnomad-search-clinvar.tool.js';
import { setCanvas } from '@/services/canvas-accessor.js';
import { initClinVarService } from '@/services/clinvar/clinvar-service.js';
import { lookupGeneFlags } from '@/services/gnomad/gene-annotations.js';
import { getGnomadService, initGnomadService } from '@/services/gnomad/gnomad-service.js';
import { fakeGnomadGraphql } from '../helpers/fake-gnomad-graphql.js';
import { liveGene } from '../helpers/live-constraint.js';

beforeEach(() => {
  initGnomadService({} as never, {} as never);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
const gene = {
  ...liveGene('GRCh38', 'PCSK9'),
  flags: ['chip'],
  canonical_transcript_id: 'ENST1',
  mane_select_transcript: { ensembl_id: 'ENST2' },
};
it('preserves constraint flags independently of gene warnings', async () => {
  fakeGnomadGraphql(() => Response.json({ data: { gene } }));
  const result = await runToolContract(gnomadGetGeneConstraint, { gene: 'PCSK9' });
  expect(result.structuredContent).toMatchObject({ constraint_flags: [] });
});
it('returns gene warnings with preferred transcript context', async () => {
  fakeGnomadGraphql(() => Response.json({ data: { gene } }));
  const result = await runToolContract(gnomadGetGeneConstraint, { gene: 'PCSK9' });
  expect(result.structuredContent).toMatchObject({
    gene_flags: ['chip'],
    transcript_id: 'ENST2',
    transcript_type: 'mane_select',
  });
  expect(JSON.stringify(result.content)).toContain('ENST2');
  expect(JSON.stringify(result.content)).toContain('clonal hematopoiesis');
});
it('renders precise bucket values in original units', async () => {
  fakeGnomadGraphql(() =>
    Response.json({
      data: {
        gene: {
          chrom: '1',
          exons: [{ start: 101, stop: 110 }],
          flags: [],
          coverage: {
            exome: [
              {
                pos: 100,
                mean: 2.0001,
                median: 0,
                over_1: 0.000123,
                over_5: 0,
                over_10: 0,
                over_15: 0,
                over_20: 0,
                over_25: 0,
                over_30: 0,
                over_50: 0,
                over_100: null,
              },
            ],
          },
        },
      },
    }),
  );
  const result = await runToolContract(gnomadGetCoverage, { gene: 'PCSK9' });
  expect(result.structuredContent).toMatchObject({
    summaries: [{ mean_depth: 2.0001, median_depth: 0, fraction_over_1: 0.000123 }],
  });
  expect(JSON.stringify(result.content)).toContain('0.000123');
  expect(JSON.stringify(result.content)).toContain('2.0001');
});

it.each([
  [null, null],
  [{ passed_qc: null, has_no_rmc_evidence: null, regions: null }, null],
  [
    { passed_qc: false, has_no_rmc_evidence: true, regions: [] },
    { passed_qc: false, has_no_rmc_evidence: true, regions: [] },
  ],
] as const)('distinguishes empty regional results %j', async (raw, expected) => {
  fakeGnomadGraphql(() =>
    Response.json({
      data: {
        gene: {
          ...gene,
          mane_select_transcript: null,
          gnomad_v2_regional_missense_constraint: raw,
        },
      },
    }),
  );
  const result = await runToolContract(gnomadGetGeneConstraint, {
    gene: 'PCSK9',
    dataset: 'gnomad_r2_1_controls',
  });
  expect(result.structuredContent).toMatchObject({
    regional_missense_constraint: expected,
    transcript_type: 'canonical',
    transcript_id: 'ENST1',
  });
  expect(JSON.stringify(result.content)).toContain(
    expected ? 'passed_qc=false' : 'Regional missense constraint:** Not available',
  );
});

it.each([0.0001, 1.1])(
  'validates regional p-value %d independently of large ratios',
  async (p_value) => {
    const region = {
      start: 100,
      stop: 500,
      aa_start: 'Lys872',
      aa_stop: 'Val593',
      obs_mis: 100,
      exp_mis: 80,
      obs_exp: 1.25,
      p_value,
    };
    const regional = { passed_qc: true, has_no_rmc_evidence: false, regions: [region] };
    fakeGnomadGraphql(() =>
      Response.json({
        data: { gene: { ...gene, gnomad_v2_regional_missense_constraint: regional } },
      }),
    );
    const result = await runToolContract(gnomadGetGeneConstraint, {
      gene: 'PCSK9',
      dataset: 'gnomad_r2_1',
    });
    if (p_value > 1)
      expect(result.structuredContent).toMatchObject({
        error: { data: { reason: 'invalid_constraint_data' } },
      });
    else {
      expect(result.structuredContent).toMatchObject({ regional_missense_constraint: regional });
      expect(JSON.stringify(result.content)).toContain('Lys872–Val593');
      expect(JSON.stringify(result.content)).toContain('obs_exp=1.25');
    }
  },
);

it.each(['constraint', 'list', 'coverage'])('suggests symbols for a %s miss', async (kind) => {
  const requests = fakeGnomadGraphql(({ query }) =>
    query.includes('gene_search')
      ? Response.json({
          data: { gene_search: [{ symbol: 'ERBB2', ensembl_id: 'ENSG00000141736' }] },
        })
      : Response.json({ errors: [{ message: 'Gene not found' }], data: { gene: null } }),
  );
  const result =
    kind === 'constraint'
      ? await runToolContract(gnomadGetGeneConstraint, { gene: 'HER2' })
      : kind === 'list'
        ? await runToolContract(gnomadListGeneVariants, { gene: 'HER2' })
        : await runToolContract(gnomadGetCoverage, { gene: 'HER2' });
  expect(requests).toHaveLength(2);
  expect(result.structuredContent).toMatchObject({
    error: {
      data: {
        reason: 'gene_not_found',
        candidates: [{ symbol: 'ERBB2', gene_id: 'ENSG00000141736' }],
      },
    },
  });
  expect(JSON.stringify(result.content)).toContain('ERBB2');
});

it('does not interpret caller cancellation as unavailable flags', async () => {
  const controller = new AbortController();
  const cancelled = new Error('client cancelled');
  const ctx = createMockContext({ signal: controller.signal });
  fakeGnomadGraphql(() => {
    controller.abort(cancelled);
    return Response.json({ data: { g0: { gene_id: 'ENSG1', flags: [] } } });
  });
  await expect(
    lookupGeneFlags(getGnomadService(), ['ENSG1'], 'GRCh38', ctx, Date.now() + 45000),
  ).rejects.toBe(cancelled);
});

it.each([
  [{}, true],
  [{ last_evaluated_from: '2026-01-01' }, false],
  [{ min_review_stars: 1 }, false],
  [{ clinical_significance: 'vus' }, false],
] as const)(
  'offers ClinVar alternatives only on an unfiltered empty search %j',
  async (filters, expected) => {
    initClinVarService({} as never, {} as never);
    const requests = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname.endsWith('/esearch.fcgi'))
        return Response.json({ esearchresult: { count: '0', idlist: [] } });
      return Response.json({
        data: {
          gene_search: [
            { symbol: 'her2', ensembl_id: 'ENSG1' },
            { symbol: 'ERBB2', ensembl_id: 'ENSG2' },
          ],
        },
      });
    });
    const result = await runToolContract(gnomadSearchClinvar, { gene: 'HER2', ...filters });
    expect(result.isError).toBeFalsy();
    expect(requests).toHaveBeenCalledTimes(expected ? 2 : 1);
    for (const surface of [result.structuredContent, result.content]) {
      expect(JSON.stringify(surface).includes('ERBB2')).toBe(expected);
      expect(JSON.stringify(surface)).not.toContain('ENSG1');
    }
  },
);

it('keeps mutations of both fetched and cached warnings local to one response', async () => {
  const svc = getGnomadService();
  const id = 'ENSG00000169174';
  const requests = fakeGnomadGraphql(() =>
    Response.json({ data: { g0: { gene_id: id, flags: ['chip'] } } }),
  );
  for (const label of ['initial fetch', 'cache hit', 'second cache hit']) {
    const result = await lookupGeneFlags(
      svc,
      [id],
      'GRCh38',
      createMockContext(),
      Date.now() + 45000,
    );
    const flags = result.get(id);
    expect(flags, label).toEqual(['chip']);
    flags?.push('consumer annotation');
  }
  expect(requests).toHaveLength(1);
});

it('caches confirmed flags by build without retaining a failed lookup', async () => {
  const svc = getGnomadService();
  const ids = Array.from({ length: 26 }, (_, i) => `ENSG00000000${i}`);
  const requests = fakeGnomadGraphql(({ variables }) =>
    Response.json({
      data: Object.fromEntries(
        Object.entries(variables)
          .filter(([alias]) => alias.startsWith('g'))
          .map(([alias, id]) => [alias, id === ids[0] ? null : { gene_id: id, flags: [] }]),
      ),
    }),
  );
  const read = (build: 'GRCh38' | 'GRCh37') =>
    lookupGeneFlags(svc, [...ids, ids[1]!], build, createMockContext(), Date.now() + 45000);
  expect((await read('GRCh38')).size).toBe(25);
  expect((await read('GRCh38')).has(ids[0]!)).toBe(false);
  expect(requests[2]?.variables).toEqual({ g0: ids[0], referenceGenome: 'GRCh38' });
  expect((await read('GRCh37')).size).toBe(25);
  expect(requests).toHaveLength(5);
});

const annotation = {
  variant_id: '1-100-A-T',
  clinical_significance: 'Benign',
  review_status: 'no assertion criteria provided',
  gold_stars: 0,
  clinvar_variation_id: '123',
};
const variant = {
  variant_id: '1-100-A-T',
  consequence: 'missense_variant',
  flags: [],
  genome: null,
  exome: { ac: 1, an: 3, af: 1 / 3, homozygote_count: 0, filters: [] },
};
const feature = {
  ...gene,
  chrom: '1',
  variants: [variant, { ...variant, variant_id: '1-102-A-T' }],
};
it.each([{ gene: 'PCSK9' }, { transcript_id: 'ENST00000302118' }, { region: '1-100-102' }])(
  'joins exact IDs with the other column toggles for %j',
  async (target) => {
    const requests = fakeGnomadGraphql(({ query }) =>
      Response.json({
        data: query.includes('clinvar_variants')
          ? {
              meta: { clinvar_release_date: '2026-10-11' },
              target: { clinvar_variants: [annotation] },
            }
          : { gene: feature, region: feature, transcript: { ...feature, gene } },
      }),
    );
    const result = await runToolContract(gnomadListGeneVariants, {
      ...target,
      clinvar: true,
      populations: true,
      annotations: true,
      dataset: 'gnomad_r2_1',
    });
    expect(requests[0]?.variables.referenceGenome).toBe('GRCh37');
    expect(result.structuredContent).toMatchObject({
      gene_flags: 'region' in target ? null : ['chip'],
      total: 2,
      preview: [
        { clinvar_significance: 'Benign', clinvar_gold_stars: 0, clinvar_variation_id: '123' },
        { clinvar_variation_id: null, clinvar_gold_stars: null },
      ],
    });
    expect(JSON.stringify(result.content)).toContain('2026-10-11');
    expect(JSON.stringify(result.content)).toContain('Benign');
  },
);

it('stages both matched and unmatched variants with zero stars and SQL nulls', async () => {
  const provider = new DuckdbProvider({
    defaultRowLimit: 1000,
    exportRootPath: '/tmp/gnomad-canvas-tests',
    memoryLimitMb: 128,
    schemaSniffRows: 100,
  });
  const canvas = new DataCanvas(
    provider,
    new CanvasRegistry(provider, { ...DEFAULT_CANVAS_REGISTRY_OPTIONS, sweeperIntervalMs: 0 }),
  );
  const ctx = createMockContext({ tenantId: 'default', errors: gnomadDataframeQuery.errors });
  setCanvas(canvas);
  try {
    const variants = Array.from({ length: 50 }, (_, i) => ({
      ...variant,
      variant_id: `1-${100 + i}-A-T`,
    }));
    fakeGnomadGraphql(({ query }) =>
      Response.json({
        data: query.includes('clinvar_variants')
          ? { target: { clinvar_variants: [annotation] } }
          : { gene: { ...feature, variants } },
      }),
    );
    const result = await runToolContract(
      gnomadListGeneVariants,
      { gene: 'PCSK9', clinvar: true, annotations: true, populations: true, limit: 1 },
      { context: { tenantId: 'default' } },
    );
    const output = gnomadListGeneVariants.output.parse(result.structuredContent);
    expect(output.spilled).toBe(true);
    const query = await gnomadDataframeQuery.handler(
      gnomadDataframeQuery.input.parse({
        canvas_id: output.canvas_id,
        sql: 'SELECT clinvar_significance, clinvar_review_status, clinvar_variation_id, clinvar_gold_stars FROM gene_variants ORDER BY variant_id LIMIT 2',
      }),
      ctx,
    );
    expect(query.rows).toEqual([
      {
        clinvar_significance: 'Benign',
        clinvar_review_status: 'no assertion criteria provided',
        clinvar_variation_id: '123',
        // The dataframe API serializes DuckDB BIGINT values as decimal strings.
        clinvar_gold_stars: '0',
      },
      {
        clinvar_significance: null,
        clinvar_review_status: null,
        clinvar_variation_id: null,
        clinvar_gold_stars: null,
      },
    ]);
  } finally {
    setCanvas(undefined);
    await canvas.shutdown(ctx);
  }
});
it('returns the later page without columns for conflicting ClinVar matches', async () => {
  fakeGnomadGraphql(({ query }) =>
    Response.json({
      data: query.includes('clinvar_variants')
        ? {
            target: {
              clinvar_variants: [annotation, { ...annotation, clinvar_variation_id: '456' }],
            },
          }
        : { gene: feature },
    }),
  );
  const result = await runToolContract(gnomadListGeneVariants, {
    gene: 'PCSK9',
    clinvar: true,
    offset: 1,
  });
  expect(result.structuredContent).toMatchObject({
    total: 2,
    preview: [{ variant_id: '1-102-A-T' }],
  });
  expect(JSON.stringify(result.structuredContent)).not.toContain('clinvar_variation_id');
  expect(JSON.stringify(result.content)).toContain('columns are omitted');
});

it('keeps warnings on an empty list', async () => {
  fakeGnomadGraphql(() => Response.json({ data: { gene: { ...feature, variants: [] } } }));
  const result = await runToolContract(gnomadListGeneVariants, { gene: 'PCSK9' });
  expect(result.structuredContent).toMatchObject({ total: 0, gene_flags: ['chip'] });
  expect(JSON.stringify(result.content)).toContain('clonal hematopoiesis');
});

it.each([
  [
    { last_evaluated_from: '2026-11-01', last_evaluated_to: '2026-11-01' },
    '2026/11/01:2026/11/01',
    1,
  ],
  [{ last_evaluated_from: '2026-11-02' }, '2026/11/02:3000/12/31', 0],
  [{ last_evaluated_to: '2000-01-01' }, '1800/01/01:2000/01/01', 0],
] as const)(
  'post-filters germline dates and continues from the candidate window %j',
  async (bounds, range, total) => {
    initClinVarService({} as never, {} as never);
    const urls: URL[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      urls.push(url);
      if (url.pathname.endsWith('esearch.fcgi'))
        return Response.json({ esearchresult: { count: '10', idlist: ['1', '2'] } });
      const row = (uid: string, last_evaluated: string) => ({
        uid,
        germline_classification: {
          description: 'Pathogenic',
          review_status: 'reviewed by expert panel',
          last_evaluated,
        },
        variation_set: [{ canonical_spdi: 'NC_000001.11:99:A:T' }],
      });
      return Response.json({
        result: {
          uids: ['1', '2'],
          '1': row('1', '2026/11/01 00:00'),
          '2': row('2', '1/01/01 00:00'),
        },
      });
    });
    vi.useFakeTimers();
    try {
      const pending = runToolContract(gnomadSearchClinvar, {
        ...bounds,
        gene: 'CFTR',
        clinical_significance: 'pathogenic',
        min_review_stars: 1,
        limit: 2,
      });
      await vi.advanceTimersByTimeAsync(2000);
      const result = await pending;
      expect(urls[0]?.searchParams.get('term')).toContain(`${range}[CLINSIG_LAST_EVAL]`);
      expect(result.structuredContent).toMatchObject({
        total,
        total_found: 10,
        next_offset: 2,
        filters: bounds,
      });
      expect(JSON.stringify(result.content)).toContain('ESearch candidates');
      expect(urls).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  },
);
it('rejects malformed and reversed dates before sending a request', async () => {
  const fetch = vi.spyOn(globalThis, 'fetch');
  expect(
    gnomadSearchClinvar.input.safeParse({ gene: 'CFTR', last_evaluated_from: '2026-02-29' })
      .success,
  ).toBe(false);
  const result = await runToolContract(gnomadSearchClinvar, {
    gene: 'CFTR',
    last_evaluated_from: '2026-11-01',
    last_evaluated_to: '2026-10-31',
  });
  expect(result.structuredContent).toMatchObject({
    error: { data: { reason: 'invalid_evaluation_range' } },
  });
  expect(fetch).not.toHaveBeenCalled();
});

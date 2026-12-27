/**
 * @fileoverview Exercise both bounded variant lists and mitochondrial detail through GraphQL and SQL.
 * @module tests/integration/structural-mitochondrial-variants.integration.test
 */
import {
  CanvasRegistry,
  DataCanvas,
  DEFAULT_CANVAS_REGISTRY_OPTIONS,
  DuckdbProvider,
} from '@cyanheads/mcp-ts-core/canvas';
import { createMockContext, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getServerConfig } from '@/config/server-config.js';
import { gnomadDataframeQuery } from '@/mcp-server/tools/definitions/gnomad-dataframe-query.tool.js';
import { gnomadGetMitochondrialVariants as mt } from '@/mcp-server/tools/definitions/gnomad-get-mitochondrial-variants.tool.js';
import { gnomadListStructuralVariants as sv } from '@/mcp-server/tools/definitions/gnomad-list-structural-variants.tool.js';
import { setCanvas } from '@/services/canvas-accessor.js';
import * as service from '@/services/gnomad/gnomad-service.js';
import { fakeGnomadGraphql } from '../helpers/fake-gnomad-graphql.js';

const breakend = {
  variant_id: 'BND_chr2_2bb56575',
  type: 'BND',
  chrom: '2',
  pos: 37347171,
  end: 37347171,
  length: -1,
  consequence: 'intronic',
  ac: 50,
  an: 119904,
  af: 0.000417,
  ac_hom: 0,
  ac_hemi: 0,
  filters: ['UNRESOLVED'],
  chrom2: '17',
  pos2: 43100582,
  end2: 43100583,
};
const summary = {
  variant_id: 'M-3243-A-G',
  pos: 3243,
  ac_het: 6,
  ac_hom: 0,
  an: 56383,
  max_heteroplasmy: 0.464,
  filters: [],
  rsids: ['rs199474657'],
};
const histogram = { bin_edges: [0, 0.5, 1], bin_freq: [6, 0], n_larger: 0, n_smaller: null };
const record = {
  ...summary,
  haplogroup_defining: false,
  mitotip_trna_prediction: 'possibly_pathogenic',
  pon_ml_probability_of_pathogenicity: 0.732748,
  heteroplasmy_distribution: histogram,
  haplogroups: [{ id: 'H', ac_het: 3, ac_hom: 0, an: 14771, faf_hom: 0 }],
  populations: [{ id: 'afr', ac_het: 6, ac_hom: 0, an: 999, heteroplasmy_distribution: histogram }],
  transcript_consequences: [
    {
      gene_symbol: 'MT-TL1',
      hgvs: 'n.14A>G',
      major_consequence: 'non_coding_transcript_exon_variant',
      consequence_terms: ['non_coding_transcript_exon_variant'],
    },
  ],
};
const clinvar = {
  clinical_significance: 'Pathogenic',
  review_status: 'reviewed by expert panel',
  gold_stars: 3,
  clinvar_variation_id: '9589',
  last_evaluated: '2020-08-20',
};
const response = (data: unknown) => Response.json({ data });
const geneRows = (rows: unknown[]) =>
  response({ gene: { chrom: '17', structural_variants: rows } });
const mtRows = (rows: unknown[]) =>
  response({ gene: { chrom: 'M', mitochondrial_variants: rows } });
type Result = Awaited<ReturnType<typeof runToolContract>>;
const text = (result: Result) =>
  result.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n');

function checkError(result: Result, reason: string, hint: string) {
  expect(result.isError).toBe(true);
  expect(result.structuredContent).toMatchObject({
    error: { data: { reason, recovery: { hint: expect.stringContaining(hint) } } },
  });
  expect(text(result)).toContain(hint);
}

beforeEach(() => {
  vi.spyOn(service, 'getGnomadService').mockReturnValue(
    new service.GnomadService({ ...getServerConfig(), defaultDataset: 'exac' }),
  );
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('gnomad_list_structural_variants', () => {
  it('keeps a match on the second interval and the upstream frequency and sentinel', async () => {
    const requests = fakeGnomadGraphql(() =>
      response({ region: { structural_variants: [breakend] } }),
    );
    const result = await runToolContract(sv, { gene: ' ', region: 'chr17:43,044,295-43,170,245' });
    expect(requests[0]?.variables).toEqual({
      chrom: '17',
      start: 43044295,
      stop: 43170245,
      dataset: 'gnomad_sv_r4',
      referenceGenome: 'GRCh38',
    });
    expect(result.structuredContent).toMatchObject({
      target_kind: 'region',
      total: 1,
      qc_filtered: 1,
      preview: [{ ...breakend, filters: '["UNRESOLVED"]' }],
    });
    expect(text(result)).toContain('"pos2":43100582');
    expect(text(result)).toContain('UNRESOLVED');
  });
  it.each(['gnomad_sv_r2_1', 'gnomad_sv_r2_1_controls', 'gnomad_sv_r2_1_non_neuro'] as const)(
    'derives GRCh37 on %s and normalizes Ensembl IDs',
    async (dataset) => {
      const requests = fakeGnomadGraphql(() => geneRows([]));
      const result = await runToolContract(sv, { gene: 'ensg00000012048.9', region: '', dataset });
      expect(requests[0]?.query).toContain('gene_id:$gene');
      expect(requests[0]?.variables).toEqual({
        gene: 'ENSG00000012048',
        dataset,
        referenceGenome: 'GRCh37',
      });
      expect(result.structuredContent).toMatchObject({
        total: 0,
        preview: [],
        next_offset: null,
        reference_genome: 'GRCh37',
      });
      expect(text(result)).toContain('No matching variants');
    },
  );
  it('applies all filters before paging and counts failed QC separately from unknown QC', async () => {
    const pass = { ...breakend, filters: [] };
    fakeGnomadGraphql(() =>
      geneRows([
        breakend,
        { ...pass, type: 'DEL' },
        { ...pass, consequence: 'lof' },
        { ...pass, af: 0.000418 },
        { ...pass, filters: null },
        { ...pass, af: null },
        pass,
      ]),
    );
    const input = {
      gene: 'BRCA1',
      type: 'bnd',
      consequence: 'INTRONIC',
      max_af: 0.000417,
      pass_only: true,
      limit: 1,
    };
    const first = await runToolContract(sv, input);
    expect(first.structuredContent).toMatchObject({
      total: 2,
      qc_filtered: 1,
      next_offset: 1,
      truncated: true,
      preview: [{ af: null, filters: '[]' }],
    });
    expect(text(first)).toContain('1 have unknown QC');
    expect(text(first)).toContain('max_af could not test 1');
    const last = await runToolContract(sv, { ...input, offset: 1 });
    expect(last.structuredContent).toMatchObject({
      total: 2,
      next_offset: null,
      preview: [{ af: 0.000417 }],
    });
  });
  it('keeps sparse attributes unknown and exposes every filter', async () => {
    fakeGnomadGraphql(() =>
      geneRows([
        { variant_id: 'a', chrom: '1', pos: 1, end: 2, ac: 0, an: 0 },
        { ...breakend, filters: ['HIGH_NCR', 'UNRESOLVED'] },
      ]),
    );
    const result = await runToolContract(sv, { gene: 'BRCA1', limit: 3001 });
    expect(result.structuredContent).toMatchObject({
      qc_filtered: 1,
      preview: [
        { type: null, af: null, filters: null, chrom2: null, end2: null, ac_hemi: null },
        { filters: '["HIGH_NCR","UNRESOLVED"]' },
      ],
    });
    expect(text(result)).toContain('clamped');
  });
  it('permits a span one base below the limit', async () => {
    const requests = fakeGnomadGraphql(() => response({ region: { structural_variants: [] } }));
    await runToolContract(sv, { region: 'X-1-10000000' });
    expect(requests[0]?.variables.stop).toBe(10000000);
  });
  it.each([
    [{}, 'invalid_target', 'Supply a gene'],
    [{ gene: 'BRCA1', region: '1-1-1' }, 'invalid_target', 'Supply a gene'],
    [{ region: 'X-1-10000001' }, 'region_too_large', 'Split the region'],
    [{ region: '1-4-2' }, 'invalid_region', 'Use a nuclear chromosome'],
    [{ region: 'chrMT:1-10' }, 'mitochondrial_unsupported', 'gnomad_get_mitochondrial_variants'],
  ] as const)('rejects %j before fetching', async (input, reason, hint) => {
    const requests = fakeGnomadGraphql(() => geneRows([]));
    checkError(await runToolContract(sv, input), reason, hint);
    expect(requests).toHaveLength(0);
  });
  it('rejects mitochondrial genes even when their structural list is empty', async () => {
    fakeGnomadGraphql(() => response({ gene: { chrom: 'M', structural_variants: [] } }));
    checkError(
      await runToolContract(sv, { gene: 'MT-TL1' }),
      'mitochondrial_unsupported',
      'gnomad_get_mitochondrial_variants',
    );
  });
});

describe('gnomad_get_mitochondrial_variants', () => {
  it('resolves aliases once and joins ClinVar by resolved ID, preserving exact failures', async () => {
    const requests = fakeGnomadGraphql(({ query, variables }) => {
      if (query.includes('clinvar_variant('))
        return response({ clinvar_variant: clinvar, meta: { clinvar_release_date: '2026-10-11' } });
      if (variables.variantId === 'rs1')
        return Response.json({
          data: { mitochondrial_variant: null },
          errors: [{ message: 'Variant not found' }],
        });
      return response({ mitochondrial_variant: record });
    });
    const result = await runToolContract(mt, {
      variants: [
        'M-3243-A-G',
        'MT:3243:A:G',
        'chrmt-3243-a-g',
        'RS199474657',
        '1-123-A-G',
        'RS1',
        'rs1',
        '',
      ],
      gene: ' ',
    });
    const ids = requests
      .filter((r) => r.query.includes('mitochondrial_variant('))
      .map((r) => r.variables.variantId);
    expect(ids).toEqual(['M-3243-A-G', 'rs199474657', 'rs1']);
    expect(
      requests
        .filter((r) => r.query.includes('clinvar_variant('))
        .map((r) => r.variables.variantId),
    ).toEqual(['M-3243-A-G', 'M-3243-A-G']);
    expect(result.structuredContent).toMatchObject({
      dataset: 'gnomad_r4',
      reference_genome: 'GRCh38',
      found: Array.from({ length: 4 }, () => ({
        ...record,
        clinvar: { ...clinvar, release_date: '2026-10-11' },
        clinvar_unavailable: false,
      })),
      failed: [
        { variant: '1-123-A-G', reason: 'invalid_variant_id' },
        { variant: 'RS1', reason: 'variant_not_found' },
        { variant: 'rs1', reason: 'variant_not_found' },
        { variant: '', reason: 'invalid_variant_id' },
      ],
      deferred: [],
    });
    for (const token of [
      'n.14A>G',
      'non_coding_transcript_exon_variant',
      '"bin_freq":[6,0]',
      '0.732748',
      'Pathogenic',
      '2026-10-11',
      'Supply M-pos-ref-alt',
      'Check the coordinate',
    ])
      expect(text(result)).toContain(token);
  });
  it('charges failed lookups and defers every extra occurrence, replaying selected duplicates', async () => {
    const requests = fakeGnomadGraphql(() => response({ mitochondrial_variant: null }));
    const variants = Array.from({ length: 25 }, (_, i) => `M-${i + 1}-A-G`);
    const result = await runToolContract(mt, {
      variants: ['bad', ...variants, 'MT:26:A:G', 'chrM-1-A-G', 'M-26-A-G'],
    });
    expect(requests).toHaveLength(25);
    expect(result.structuredContent).toMatchObject({
      found: [],
      deferred: ['MT:26:A:G', 'M-26-A-G'],
      notice: expect.stringContaining('Deferred 2'),
    });
    expect(mt.output.parse(result.structuredContent).failed).toHaveLength(27);
    expect(text(result)).toContain('"deferred":["MT:26:A:G","M-26-A-G"]');
    expect(text(result)).toContain('Pass deferred as variants');
  });
  it('keeps an r3 record when the ClinVar lookup fails and flags the uncertainty', async () => {
    fakeGnomadGraphql(({ query }) =>
      query.includes('clinvar_variant(')
        ? new Response('Forbidden', { status: 403 })
        : response({ mitochondrial_variant: { variant_id: 'M-1-A-C', pos: 1, populations: [] } }),
    );
    const result = await runToolContract(mt, { variants: ['M-1-A-C'], dataset: 'gnomad_r3' });
    expect(result.structuredContent).toMatchObject({
      dataset: 'gnomad_r3',
      found: [
        {
          haplogroup_defining: null,
          max_heteroplasmy: null,
          filters: null,
          clinvar: null,
          clinvar_unavailable: true,
        },
      ],
    });
    expect(text(result)).toContain('ClinVar was unavailable');
  });
  it('passes cancellation through to the caller', async () => {
    const controller = new AbortController();
    const requests = fakeGnomadGraphql(() => {
      controller.abort();
      return response({ mitochondrial_variant: record });
    });
    await expect(
      mt.handler(
        mt.input.parse({ variants: ['M-3243-A-G'] }),
        createMockContext({ errors: mt.errors, signal: controller.signal }),
      ),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(requests).toHaveLength(1);
  });
  it('keeps the gene summary on its own shape and pages with canvas off', async () => {
    const requests = fakeGnomadGraphql(() =>
      mtRows(
        Array.from({ length: 26 }, (_, i) => ({
          ...summary,
          pos: i + 1,
          hgvsc: 'n.14A>G',
          flags: ['A', 'B'],
        })),
      ),
    );
    const first = await runToolContract(mt, { gene: 'ensg00000209082.2', dataset: 'gnomad_r3' });
    expect(requests[0]?.query).toContain('gene_id:$gene');
    expect(requests[0]?.variables).toEqual({ gene: 'ENSG00000209082', dataset: 'gnomad_r3' });
    expect(first.structuredContent).toMatchObject({
      gene: 'ENSG00000209082',
      total: 26,
      next_offset: 25,
      table_name: '',
      spilled: false,
    });
    expect(mt.output.parse(first.structuredContent).preview).toHaveLength(25);
    expect(text(first)).toContain('n.14A>G');
    const last = await runToolContract(mt, { gene: 'MT-TL1', offset: 25, limit: 5000 });
    expect(last.structuredContent).toMatchObject({
      preview: [{ pos: 26, flags: '["A","B"]', rsids: '["rs199474657"]' }],
      next_offset: null,
      notice: expect.stringContaining('3000'),
    });
    const past = await runToolContract(mt, { gene: 'MT-TL1', offset: 26 });
    expect(past.structuredContent).toMatchObject({ total: 26, preview: [], next_offset: null });
    expect(text(past)).toContain('past the end');
  });
  it.each([
    {},
    { variants: ['rs1'], gene: 'MT-ND5' },
    { variants: ['rs1'], offset: 1 },
    { variants: ['rs1'], limit: 10 },
  ])('rejects incompatible targets %j', async (input) => {
    checkError(await runToolContract(mt, input), 'invalid_target', 'Use variants alone');
  });
  it('rejects unsupported releases, empty and oversized batches', () => {
    for (const dataset of ['gnomad_r2_1', 'exac', 'gnomad_r4_non_ukb'])
      expect(mt.input.safeParse({ gene: 'MT-ND5', dataset }).success).toBe(false);
    for (const size of [0, 501])
      expect(mt.input.safeParse({ variants: Array(size).fill('rs1') }).success).toBe(false);
    expect(mt.input.safeParse({ variants: Array(500).fill('rs1') }).success).toBe(true);
    expect(sv.input.safeParse({ gene: 'BRCA1', dataset: 'gnomad_r4' }).success).toBe(false);
  });
});

describe('bounded lists', () => {
  it('stages both full tables with typed intervals, counts and fractions and leaves later pages unstaged', async () => {
    const provider = new DuckdbProvider({
      defaultRowLimit: 1000,
      exportRootPath: '/tmp/gnomad-canvas-tests',
      memoryLimitMb: 128,
      schemaSniffRows: 100,
    });
    const registry = new CanvasRegistry(provider, {
      ...DEFAULT_CANVAS_REGISTRY_OPTIONS,
      sweeperIntervalMs: 0,
    });
    const canvas = new DataCanvas(provider, registry);
    setCanvas(canvas);
    const ctx = createMockContext({ tenantId: 'default' });
    try {
      fakeGnomadGraphql(({ query }) =>
        query.includes('structural_variants(')
          ? geneRows(Array(110).fill(breakend))
          : mtRows(Array(110).fill(summary)),
      );
      const first = await sv.handler(
        sv.input.parse({ gene: 'BRCA1', limit: 1 }),
        createMockContext({ errors: sv.errors }),
      );
      expect(first).toMatchObject({
        total: 110,
        spilled: true,
        table_name: 'structural_variants',
        next_offset: 1,
      });
      const canvas_id = first.canvas_id;
      const second = await mt.handler(
        mt.input.parse({ gene: 'MT-TL1', canvas_id, limit: 2 }),
        createMockContext({ errors: mt.errors }),
      );
      expect(second).toMatchObject({
        total: 110,
        spilled: true,
        table_name: 'mitochondrial_variants',
        next_offset: 2,
      });
      const sql =
        "SELECT count(*) AS n, min(pos2) AS second_pos, max(af) AS freq, min(end_pos) AS first_end FROM structural_variants WHERE chrom2 = '17' AND pos2 <= 43170245 AND end2 >= 43044295";
      const query = (sql: string) =>
        gnomadDataframeQuery.handler(
          gnomadDataframeQuery.input.parse({ canvas_id, sql }),
          createMockContext({ errors: gnomadDataframeQuery.errors }),
        );
      expect((await query(sql)).rows).toEqual([
        { n: '110', second_pos: '43100582', freq: 0.000417, first_end: '37347171' },
      ]);
      expect(
        (
          await query(
            'SELECT min(ac_het) AS het, max(max_heteroplasmy) AS fraction FROM mitochondrial_variants',
          )
        ).rows,
      ).toEqual([{ het: '6', fraction: 0.464 }]);
      expect(
        (await runToolContract(mt, { gene: 'MT-TL1', canvas_id, offset: 1 })).structuredContent,
      ).toMatchObject({ table_name: '', canvas_id: '', spilled: false });
    } finally {
      setCanvas(undefined);
      await canvas.shutdown(ctx);
    }
  });
  it('preserves an empty mitochondrial list but rejects a nuclear result', async () => {
    fakeGnomadGraphql(({ variables }) =>
      response({
        gene: { chrom: variables.gene === 'MT-TL1' ? 'M' : '17', mitochondrial_variants: [] },
      }),
    );
    const result = await runToolContract(mt, { gene: 'MT-TL1' });
    expect(result.structuredContent).toMatchObject({ total: 0, next_offset: null, preview: [] });
    expect(text(result)).toContain('No matching variants');
    checkError(
      await runToolContract(mt, { gene: 'BRCA1' }),
      'invalid_target',
      'Use variants alone',
    );
  });
  it('shares the deadline across distinct mitochondrial lookups and their ClinVar joins', async () => {
    const svc = service.getGnomadService();
    const calls = vi.spyOn(svc, 'graphql');
    fakeGnomadGraphql(({ query }) =>
      query.includes('clinvar_variant(')
        ? response({ clinvar_variant: null })
        : response({ mitochondrial_variant: record }),
    );
    const joins = vi.spyOn(svc, 'lookupClinvar');
    const result = await runToolContract(mt, { variants: ['M-3243-A-G', 'rs199474657'] });
    expect(result.structuredContent).toMatchObject({
      found: [
        { clinvar: null, clinvar_unavailable: false },
        { clinvar: null, clinvar_unavailable: false },
      ],
    });
    expect(joins).toHaveBeenCalledTimes(2);
    expect(calls).toHaveBeenCalledTimes(2);
    expect(
      new Set([
        ...calls.mock.calls.map((call) => call[5].deadline),
        ...joins.mock.calls.map((call) => call[3]),
      ]).size,
    ).toBe(1);
  });
  for (const tool of [sv, mt]) {
    const call = () =>
      tool === sv
        ? runToolContract(sv, { gene: 'MISSING' })
        : runToolContract(mt, { gene: 'MISSING' });
    it(`${tool.name} suggests aliases only on gene misses`, async () => {
      const requests = fakeGnomadGraphql(({ query }) =>
        query.includes('gene_search(')
          ? response({ gene_search: [{ symbol: 'ALT', ensembl_id: 'ENSG123' }] })
          : Response.json({ data: { gene: null }, errors: [{ message: 'Gene not found' }] }),
      );
      const result = await call();
      checkError(result, 'gene_not_found', 'Retry with the intended gene');
      expect(text(result)).toContain('ALT (ENSG123)');
      expect(requests).toHaveLength(2);
    });
    it.each([
      [403, 'upstream_access', 'Check access'],
      [504, 'upstream_timeout', 'Wait a few seconds'],
      [503, 'upstream_unavailable', 'Wait a few seconds'],
      [200, 'invalid_upstream_response', 'Retry later'],
      [200, 'graphql_error', 'Check the target'],
    ] as const)(`${tool.name} maps %i to %s`, async (status, reason, hint) => {
      vi.useFakeTimers();
      fakeGnomadGraphql(() =>
        reason === 'graphql_error'
          ? Response.json({ errors: [{ message: 'Invalid target' }] })
          : Response.json(
              {
                data: {
                  gene: { chrom: 'M', structural_variants: null, mitochondrial_variants: null },
                },
              },
              { status },
            ),
      );
      const pending = call();
      for (let n = 0; n < 12; n++) await vi.advanceTimersByTimeAsync(60000);
      checkError(await pending, reason, hint);
    });
  }
});

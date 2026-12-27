/**
 * @fileoverview Nuclear detail selections through the service and both tool surfaces.
 * @module tests/tools/variant-detail.test
 */
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { gnomadGetVariant } from '@/mcp-server/tools/definitions/gnomad-get-variant.tool.js';
import { initGnomadService } from '@/services/gnomad/gnomad-service.js';
import { fakeGnomadGraphql } from '../helpers/fake-gnomad-graphql.js';
import { minimalVariant } from '../helpers/minimal-variant.js';

beforeEach(() => {
  initGnomadService({} as never, {} as never);
});
afterEach(() => {
  vi.restoreAllMocks();
});

const id = '1-55040006-G-A';
const joint = {
  ...minimalVariant(id).genome,
  filters: ['discrepant_frequencies', 'novel'],
  freq_comparison_stats: {
    stat_union: {
      p_value: 0.00006282637271103006,
      stat_test_name: 'cochran_mantel_haenszel_test',
      gen_ancs: ['amr', 'mid', 'nfe', 'afr'],
    },
  },
};

async function callDetail() {
  const v = minimalVariant(id);
  fakeGnomadGraphql(() =>
    Response.json({
      data: {
        variant: { ...v, genome: { ...v.genome, filters: [] }, joint },
        clinvar_variant: null,
        liftover: [],
      },
    }),
  );
  return runToolContract(gnomadGetVariant, { variants: [id] });
}

it('judges QC on carrying callsets even when the joint record has filters', async () => {
  const result = await callDetail();
  expect(result.structuredContent).toMatchObject({ found: [{ qc_status: 'pass', flags: [] }] });
});

it('keeps joint warnings and the comparison on both surfaces', async () => {
  const result = await callDetail();
  expect(result.structuredContent).toMatchObject({
    found: [
      {
        joint_filters: ['discrepant_frequencies', 'novel'],
        frequency_comparison: {
          p_value: 0.00006282637271103006,
          test: 'cochran_mantel_haenszel_test',
          groups: ['amr', 'mid', 'nfe', 'afr'],
        },
      },
    ],
    notice: expect.stringContaining(id),
  });
  const text = JSON.stringify(result.content);
  for (const value of ['novel', '0.00006282637271103006', 'haenszel', 'mid', 'frequencies'])
    expect(text).toContain(value);
});

const annotation = {
  clinical_significance: 'Benign',
  gold_stars: 1,
  review_status: null,
  clinvar_variation_id: '123',
  last_evaluated: '2026-08-31',
};
const mapped = { liftover: { variant_id: id }, source: { variant_id: '1-55505679-G-A' } };
const row = { ac: 2, an: 10, homozygote_count: 1, hemizygote_count: null };

it('projects only broad groups out of a mixed batch and reads repeated XX and XY rows once', async () => {
  const v = minimalVariant(id);
  const rows = ['XX', 'XY', 'XX', 'XY', 'eas'].map((id) => ({ ...row, id }));
  const populations = [
    'XX',
    'XY',
    'eas',
    'eas_jpn',
    'eas_jpn_XX',
    'hgdp:XX',
    'hgdp:XY',
    'hgdp:japanese_XX',
    '1kg:XX',
    '1kg:XY',
    'hgdp:japanese',
    '1kg:jpt',
    '1kg:jpt_XY',
  ].map((id) => ({ ...row, id }));
  const requests = fakeGnomadGraphql(() =>
    Response.json({
      data: {
        variant: {
          ...v,
          genome: {
            ...v.genome,
            populations,
            local_ancestry_populations: [{ id: 'afr_african', ac: 0, an: 0 }],
          },
          joint: {
            ...joint,
            populations: rows,
            flags: [],
            filters: ['not_called_in_exomes', 'not_called_in_genomes'],
          },
        },
        clinvar_variant: annotation,
        meta: { clinvar_release_date: '2026-10-11' },
        liftover: [mapped, mapped],
      },
    }),
  );
  const result = await runToolContract(gnomadGetVariant, {
    variants: [id, 'bad'],
    populations: false,
    subpopulations: true,
  });
  expect(requests).toHaveLength(1);
  expect(requests[0]?.variables).toMatchObject({ subpopulations: true });
  for (const field of [
    'freq_comparison_stats',
    'stat_test_name',
    'gen_ancs',
    'last_evaluated',
    'clinvar_release_date',
    'liftover_variant_id',
    'local_ancestry_populations',
  ])
    expect(requests[0]?.query).toContain(field);
  const { found, failed } = gnomadGetVariant.output.parse(result.structuredContent);
  expect(failed[0]?.reason).toBe('invalid_variant_id');
  expect(found[0]).not.toHaveProperty('populations');
  expect(found[0]).not.toHaveProperty('joint_populations');
  expect(found[0]).toMatchObject({
    sex_counts: { xx: { ...row, af: 0.2 }, xy: { ...row, af: 0.2 } },
    callsets: { genome: { sex_counts: { xy: { an: 10 } } } },
    clinvar: { last_evaluated: '2026-08-31', release_date: '2026-10-11' },
    other_build_ids: ['1-55505679-G-A'],
    subpopulations: [
      { id: 'eas_jpn', set: 'subcontinental', af: 0.2, source: 'genome' },
      { id: 'hgdp:japanese', set: 'hgdp' },
      { id: '1kg:jpt', set: '1kg' },
      { id: 'afr_african', set: 'local_ancestry', ac: 0, an: 0, af: null, homozygote_count: null },
    ],
  });
  const text = JSON.stringify(result.content);
  for (const value of [
    'not called in exomes',
    'not called in genomes',
    'not requested',
    'overall XX',
    'genome XY',
    '2026-10-11',
    '2026-08-31',
    '1-55505679-G-A',
    'japanese',
    '1kg:jpt',
    'african',
  ])
    expect(text).toContain(value);
  expect(text).not.toContain('Per-ancestry:');
  for (const label of [
    'hgdp:XX',
    'hgdp:XY',
    '1kg:XX',
    '1kg:XY',
    'hgdp:japanese_XX',
    '1kg:jpt_XY',
  ]) {
    expect(text).not.toContain(label);
  }
});

it('sums only complete contributors outside joint records and preserves unknown counts and missing groups', async () => {
  const v = minimalVariant(id, 'GRCh37');
  const genome = {
    ...v.genome,
    populations: [
      { ...row, id: 'XX' },
      { ...row, id: 'XY' },
    ],
  };
  const exome = { ...v.genome, populations: [{ ...row, id: 'XX', homozygote_count: null }] };
  fakeGnomadGraphql(() =>
    Response.json({
      data: { variant: { ...v, genome, exome }, clinvar_variant: null, liftover: [] },
    }),
  );
  const variants = [id];
  const dataset = 'gnomad_r2_1';
  const result = await runToolContract(gnomadGetVariant, { variants, dataset });
  const explicit = await runToolContract(gnomadGetVariant, {
    variants,
    dataset,
    populations: true,
    subpopulations: false,
  });
  expect(result.structuredContent).toEqual(explicit.structuredContent);
  expect(result.content).toEqual(explicit.content);
  const record = gnomadGetVariant.output.parse(result.structuredContent).found[0];
  expect(record).not.toHaveProperty('subpopulations');
  expect(record).toMatchObject({
    populations: [],
    joint_populations: [],
    joint_filters: null,
    frequency_comparison: null,
    sex_counts: { xx: { ac: 4, an: 20, af: 0.2, homozygote_count: null }, xy: null },
    multi_nucleotide_variants: null,
    other_build_ids: [],
    clinvar: null,
    clinvar_unavailable: false,
  });
});

it.each(['rsid', 'split'])(
  'preserves the combined allele and ClinVar snapshot on the %s path',
  async (path) => {
    const variant_id = '2-179403703-A-G';
    const variant = {
      ...minimalVariant(variant_id, 'GRCh37'),
      multi_nucleotide_variants: [
        {
          combined_variant_id: '2-179403702-GA-AG',
          changes_amino_acids: true,
          n_individuals: 25,
          other_constituent_snvs: ['2-179403702-G-A'],
        },
      ],
    };
    const requests = fakeGnomadGraphql(({ query }) => {
      if (query.includes('GnomadClinvar'))
        return Response.json({
          data: {
            clinvar_variant: annotation,
            meta: null,
            liftover: [{ source: { variant_id }, liftover: { variant_id: '2-178538976-A-G' } }],
          },
        });
      if (query.includes('GnomadVariant('))
        return Response.json({
          errors: [{ message: 'Invalid variant ID' }],
          data: { variant, clinvar_variant: null },
        });
      return Response.json({ data: { variant } });
    });
    const result = await runToolContract(gnomadGetVariant, {
      variants: [path === 'split' ? variant_id : 'rs1'],
      dataset: 'gnomad_r2_1',
    });
    expect(requests).toHaveLength(path === 'split' ? 3 : 2);
    expect(requests.at(-1)?.query).toContain('source_variant_id');
    expect(requests.at(-1)?.variables.variantId).toBe(variant_id);
    expect(requests.at(-2)?.query).toContain('multi_nucleotide_variants');
    expect(result.structuredContent).toMatchObject({
      found: [
        {
          clinvar: { last_evaluated: '2026-08-31', release_date: null },
          other_build_ids: ['2-178538976-A-G'],
          multi_nucleotide_variants: [
            {
              changes_amino_acids: true,
              n_individuals: 25,
              other_constituent_snvs: ['2-179403702-G-A'],
            },
          ],
        },
      ],
      notice: expect.stringContaining(variant_id),
    });
    const text = JSON.stringify(result.content);
    for (const value of [
      '2-179403702-G-A',
      '2-179403702-GA-AG',
      'individuals 25',
      'individual HGVS',
      '2026-08-31',
      '2-178538976-A-G',
    ])
      expect(text).toContain(value);
  },
);

it('rejects a mismatched lift without losing a classification, empty lists or null statistics', async () => {
  fakeGnomadGraphql(() =>
    Response.json({
      data: {
        variant: {
          ...minimalVariant(id),
          joint: {
            ...joint,
            filters: [],
            freq_comparison_stats: {
              stat_union: { p_value: null, gen_ancs: null, stat_test_name: null },
            },
          },
          multi_nucleotide_variants: [],
        },
        clinvar_variant: annotation,
        liftover: [{ ...mapped, liftover: { variant_id: '1-2-C-G' } }],
      },
    }),
  );
  const result = await runToolContract(gnomadGetVariant, { variants: [id], subpopulations: true });
  expect(result.structuredContent).toMatchObject({
    found: [
      {
        joint_filters: [],
        frequency_comparison: null,
        sex_counts: null,
        other_build_ids: null,
        clinvar: { release_date: null },
        subpopulations: [],
        multi_nucleotide_variants: [],
      },
    ],
    notice: '1-55040006-G-A: liftover unavailable.',
  });
  expect(JSON.stringify(result.content)).not.toContain('1-55505679-G-A');
});

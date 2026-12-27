/**
 * @fileoverview Absent variant recovery through the service and both MCP contracts.
 * @module tests/integration/absent-variants.integration.test
 */
import { createMockContext, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { variantResource } from '@/mcp-server/resources/definitions/variant.resource.js';
import { gnomadGetVariant } from '@/mcp-server/tools/definitions/gnomad-get-variant.tool.js';
import { initGnomadService } from '@/services/gnomad/gnomad-service.js';
import { fakeGnomadGraphql } from '../helpers/fake-gnomad-graphql.js';

beforeEach(() => initGnomadService({} as never, {} as never));
afterEach(() => vi.restoreAllMocks());

const id = '7-117559591-TCTT-T';
const stored = '7-117559590-ATCT-A';
const site = {
  pos: 117559591,
  mean: 29.7279447073454,
  median: 30,
  over_1: 1,
  over_5: 1,
  over_10: 1,
  over_15: null,
  over_20: 0.94,
  over_25: 0.75,
  over_30: 0.49,
  over_50: 0,
  over_100: 0,
};
function serve(ids: string[], lift = false) {
  return fakeGnomadGraphql(({ query, variables }) => {
    if (query.includes('GnomadLiftover'))
      return Response.json({
        data: {
          l0: lift
            ? [
                {
                  source: { variant_id: variables.v0 },
                  liftover: { variant_id: '7-117919538-TCTT-T' },
                },
              ]
            : [],
        },
      });
    if (query.includes('GnomadAbsent'))
      return Response.json({
        data: {
          nearby: { variants: ids.map((variant_id) => ({ variant_id })) },
          region: {
            coverage: { exome: [{ ...site, pos: 117559590, mean: 90 }, site], genome: null },
          },
        },
      });
    return Response.json({
      errors: [{ message: 'Variant not found' }],
      data: { variant: null, clinvar_variant: null },
    });
  });
}
const read = (variantId: string) =>
  variantResource.handler(
    { dataset: 'gnomad_r4', variantId },
    createMockContext({ errors: variantResource.errors }) as never,
  );
const call = (variant: string) => runToolContract(gnomadGetVariant, { variants: [variant] });

it('keeps a genuinely different allele out of candidates', async () => {
  serve([stored]);
  expect((await call('7-117559590-ATC-A')).structuredContent).toMatchObject({
    failed: [{ reason: 'variant_not_found' }],
  });
});

it('does not cross a conflicting reference or fill a gap by guessing', async () => {
  serve(['1-55039974-G-T', '1-55039975-T-C', '1-17-T-TT']);
  for (const variant of ['1-55039974-GG-TG', '1-20-T-TT']) {
    const result = await call(variant);
    expect(result.structuredContent).toMatchObject({ failed: [{ reason: 'variant_not_found' }] });
  }
});

it.each([
  [id, stored],
  ['1-55039974-GT-TT', '1-55039974-G-T'],
  ['1-20-TT-T', '1-19-GT-G'],
  ['1-20-T-TT', '1-19-G-GT'],
])('points %s at its stored spelling before an other-build hint', async (variant, candidate) => {
  serve([candidate], true);
  const result = await call(variant);
  expect(result.structuredContent).toMatchObject({
    failed: [{ reason: 'variant_not_normalized', candidates: [candidate] }],
  });
  expect(JSON.stringify(result.content)).toContain(candidate);
  await expect(read(variant)).rejects.toMatchObject({
    data: { reason: 'variant_not_normalized', candidates: [candidate] },
  });
});

it.each([false, true])(
  'uses the submitted position and exposes both tracks on a miss, lift %s',
  async (lift) => {
    const requests = serve([], lift);
    const result = await runToolContract(gnomadGetVariant, {
      variants: [id],
      dataset: 'gnomad_r4_non_ukb',
    });
    const reason = lift ? 'variant_not_found_other_build' : 'variant_not_found';
    const coverage = {
      exome: {
        mean_depth: site.mean,
        median_depth: 30,
        fraction_over_15: null,
        fraction_over_20: 0.94,
        fraction_over_100: 0,
      },
      genome: null,
    };
    expect(result.structuredContent).toMatchObject({
      failed: [{ reason, coverage, recovery: expect.stringContaining('coverage') }],
    });
    expect(requests.find((r) => r.query.includes('GnomadAbsent'))?.variables).toMatchObject({
      dataset: 'gnomad_r4',
      variantDataset: 'gnomad_r4_non_ukb',
    });
    const text = JSON.stringify(result.content);
    expect(text).toContain(String(site.mean));
    expect(text).toContain('0.94');
    await expect(read(id)).rejects.toMatchObject({ data: { reason, coverage } });
  },
);

it('gives an rsID its own recovery and does no positional work', async () => {
  const requests = serve([]);
  const result = await call('rs199826652');
  expect(result.structuredContent).toMatchObject({
    failed: [{ reason: 'rsid_not_found', recovery: expect.stringContaining('dbSNP') }],
  });
  expect(JSON.stringify(result.content)).toContain('dbSNP');
  await expect(read('rs199826652')).rejects.toMatchObject({ data: { reason: 'rsid_not_found' } });
  expect(requests).toHaveLength(2);
});

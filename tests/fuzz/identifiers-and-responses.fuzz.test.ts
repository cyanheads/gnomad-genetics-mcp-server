/**
 * @fileoverview Deterministic fuzz cases for genetics identifiers and sparse or
 * malformed upstream response envelopes. Mutates case, whitespace, separators,
 * truncation, alphabet, and JSON shapes while exercising only public schemas or
 * real service methods behind a fake global fetch boundary.
 * @module tests/fuzz/identifiers-and-responses.fuzz.test
 */

import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getServerConfig } from '@/config/server-config.js';
import { gnomadGetGeneConstraint } from '@/mcp-server/tools/definitions/gnomad-get-gene-constraint.tool.js';
import { gnomadGetVariant } from '@/mcp-server/tools/definitions/gnomad-get-variant.tool.js';
import {
  RSID_REGEX,
  VARIANT_ID_REGEX,
  VARIANT_OR_RSID_REGEX,
} from '@/mcp-server/tools/shared-schemas.js';
import { ClinVarService } from '@/services/clinvar/clinvar-service.js';
import { GnomadService, initGnomadService } from '@/services/gnomad/gnomad-service.js';

// Unmocked fetch rejects, so the no-fetch check that spies on fetch bare never reaches the network.
beforeEach(() => {
  vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unmocked fetch'));
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function rejectAfterRetries(operation: () => Promise<unknown>): Promise<unknown> {
  const settled = operation().then(
    () => {
      throw new Error('operation did not reject');
    },
    (error: unknown) => error,
  );
  for (let index = 0; index < 10; index += 1) {
    await vi.advanceTimersByTimeAsync(60_000);
  }
  return settled;
}

describe('variant and rsID parser fuzz', () => {
  it.each(['1-100-A-T', 'x-200-a-g', 'Y-300-G-GA', 'm-400-AC-GT', 'RS11591147', 'rs1'])(
    'accepts supported case and allele-length variants: %s',
    (identifier) => {
      expect(VARIANT_OR_RSID_REGEX.test(identifier)).toBe(true);
    },
  );

  it.each([
    '',
    'rs',
    'rs12x',
    '1-100-A',
    '1-100-A-',
    '1-100--T',
    '1-100-N-T',
    '1:100:A:T',
    '1_100_A_T',
    '1-100-A-T-extra',
    ' 1-100-A-T',
    '1-100-A-T ',
    '\u00001-100-A-T',
    '../../1-100-A-T',
  ])('rejects malformed, truncated, padded, or hostile identifiers: %j', (identifier) => {
    expect(VARIANT_OR_RSID_REGEX.test(identifier)).toBe(false);
  });

  it('keeps the component matchers disjoint under wrong-case inputs', () => {
    expect(RSID_REGEX.test('RS42')).toBe(true);
    expect(VARIANT_ID_REGEX.test('RS42')).toBe(false);
    expect(VARIANT_ID_REGEX.test('m-42-a-t')).toBe(true);
    expect(RSID_REGEX.test('m-42-a-t')).toBe(false);
  });

  it('reports each malformed non-empty batch item without touching fetch', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch');
    initGnomadService({} as never, {} as never);
    const input = gnomadGetVariant.input.parse({
      variants: ['rsNOPE', '1-100-N-T', '1:100-A-T', ' 1-100-A-T '],
    });

    const result = await gnomadGetVariant.handler(
      input,
      createMockContext({ errors: gnomadGetVariant.errors }),
    );

    expect(result.found).toEqual([]);
    expect(result.failed.map((failure) => failure.variant)).toEqual(input.variants);
    expect(result.failed.every((failure) => failure.error.includes('Malformed ID'))).toBe(true);
    expect(new Set(result.failed.map((failure) => failure.reason))).toEqual(
      new Set(['invalid_variant_id']),
    );
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('gene parser fuzz', () => {
  it.each(['PCSK9', 'pcsk9', 'PARK2', 'MLL2', 'ENSG00000169174', 'ensg00000169174'])(
    'accepts symbol, alias, deprecated-symbol, and stable-ID shapes: %s',
    (gene) => {
      expect(gnomadGetGeneConstraint.input.safeParse({ gene }).success).toBe(true);
    },
  );

  it.each(['', 'A'])('rejects empty and truncated gene identifiers: %j', (gene) => {
    expect(gnomadGetGeneConstraint.input.safeParse({ gene }).success).toBe(false);
  });

  it('preserves wrong-case input at the boundary while returning upstream canonical identity', async () => {
    let requestedGene: unknown;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      const body = JSON.parse(typeof init?.body === 'string' ? init.body : '') as {
        variables: Record<string, unknown>;
      };
      requestedGene = body.variables.gene;
      return new Response(
        JSON.stringify({
          data: {
            gene: {
              gene_id: 'ENSG00000169174',
              symbol: 'PCSK9',
              gnomad_constraint: null,
              exac_constraint: null,
              mitochondrial_constraint: null,
            },
          },
        }),
      );
    });
    const svc = new GnomadService(getServerConfig());

    const result = await svc.getGeneConstraint(
      'pcsk9',
      svc.resolveDatasetContext('gnomad_r4'),
      createMockContext(),
    );

    expect(requestedGene).toBe('pcsk9');
    expect(result).toMatchObject({ gene_id: 'ENSG00000169174', symbol: 'PCSK9' });
  });
});

describe('gnomAD response-envelope fuzz', () => {
  it.each([
    'not-json',
    '{"data":',
    JSON.stringify({}),
    JSON.stringify({ data: null }),
    JSON.stringify({ data: {} }),
    JSON.stringify({ data: { variant: {} } }),
    JSON.stringify({ data: { variant: null } }),
    JSON.stringify({
      data: {
        variant: {
          variant_id: '1-100-A-T',
          reference_genome: 'GRCh38',
          rsids: 'rs1',
          flags: null,
          exome: null,
          genome: null,
          transcript_consequences: null,
          in_silico_predictors: null,
        },
        clinvar_variant: null,
      },
    }),
  ])(
    'rejects truncated or wrong-type GraphQL payloads without returning a record',
    async (body) => {
      vi.useFakeTimers();
      vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(body));
      const svc = new GnomadService(getServerConfig());

      const error = await rejectAfterRetries(() =>
        svc.getVariant('1-100-A-T', svc.resolveDatasetContext('gnomad_r4'), createMockContext()),
      );
      expect(error).toBeDefined();
    },
  );
});

describe('in-silico predictor value fuzz', () => {
  // https://github.com/cyanheads/gnomad-genetics-mcp-server/issues/36
  it('never maps a predictor string to a non-finite number, and every record keeps the output schema', async () => {
    const numbers = ['0', '0.00', '-3.87', '1e-3', '1E5', '+2', '.5', '5.', '1e999', '-1e999'];
    const oddNumbers = ['NaN', 'Infinity', '-Infinity', '0x10', '0b1', '1_000', '١٢', '--1', ''];
    const suffixes = ['', ' (no_consequence)', '(acceptor_gain)', ' ()', ' (', ')', ' (a (b))'];
    const prefixes = ['', ' ', '('];
    const raws = prefixes.flatMap((prefix) =>
      [...numbers, ...oddNumbers].flatMap((number) =>
        suffixes.map((suffix) => `${prefix}${number}${suffix}`),
      ),
    );
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      async () =>
        new Response(
          JSON.stringify({
            data: {
              variant: {
                variant_id: '1-100-A-T',
                reference_genome: 'GRCh38',
                rsids: [],
                flags: null,
                exome: null,
                genome: null,
                transcript_consequences: null,
                in_silico_predictors: raws.map((value, index) => ({ id: `p${index}`, value })),
              },
              clinvar_variant: null,
            },
          }),
        ),
    );
    initGnomadService({} as never, {} as never);
    const output = await gnomadGetVariant.handler(
      gnomadGetVariant.input.parse({ variants: ['1-100-A-T'], dataset: 'gnomad_r3' }),
      createMockContext({ errors: gnomadGetVariant.errors }),
    );
    expect(output.failed).toEqual([]);
    const [result] = output.found;
    expect(result?.gene_flags).toBeNull();

    expect(result?.in_silico).toHaveLength(raws.length);
    for (const [index, predictor] of (result?.in_silico ?? []).entries()) {
      const raw = raws[index] ?? '';
      expect(predictor.value === null || Number.isFinite(predictor.value), raw).toBe(true);
      // A number is only ever read from a value that starts with one.
      if (predictor.value !== null) expect(raw.trim(), raw).toMatch(/^[+-]?[\d.]/);
      // Nothing gnomAD sent is dropped: a value with no number keeps its text.
      if (predictor.value === null && raw.trim() !== '')
        expect(predictor.annotation).not.toBeNull();
    }
    expect(result).toEqual(expect.schemaMatching(gnomadGetVariant.output.shape.found.element));
  });
});

describe('ClinVar response-envelope fuzz', () => {
  it.each([
    'not-json',
    '{"esearchresult":',
    JSON.stringify({}),
    JSON.stringify({ esearchresult: null }),
    JSON.stringify({ esearchresult: { idlist: '1,2,3' } }),
    JSON.stringify({ esearchresult: { idlist: [1, 2, 3] } }),
  ])('rejects malformed or wrong-type esearch payloads without returning rows', async (body) => {
    vi.useFakeTimers();
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(body));
    const svc = new ClinVarService(getServerConfig());

    const error = await rejectAfterRetries(() => svc.searchGene('PCSK9', {}, createMockContext()));
    expect(error).toBeDefined();
  });

  it.each([
    JSON.stringify({ esearchresult: {} }),
    JSON.stringify({ esearchresult: { idlist: ['1', '2'] } }),
    JSON.stringify({ esearchresult: { count: null, idlist: [] } }),
    JSON.stringify({ esearchresult: { count: '', idlist: [] } }),
    JSON.stringify({ esearchresult: { count: 'many', idlist: [] } }),
    JSON.stringify({ esearchresult: { count: '-1', idlist: [] } }),
    JSON.stringify({ esearchresult: { count: '1.5', idlist: [] } }),
    JSON.stringify({ esearchresult: { count: 7, idlist: [] } }),
    JSON.stringify({ esearchresult: { ERROR: 'Invalid query' } }),
  ])(
    'rejects an esearch envelope without a usable count as an invalid response: %s',
    async (body) => {
      vi.useFakeTimers();
      vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(body));
      const svc = new ClinVarService(getServerConfig());

      const error = await rejectAfterRetries(() =>
        svc.searchGene('PCSK9', {}, createMockContext()),
      );
      expect(error).toMatchObject({ data: { reason: 'invalid_upstream_response' } });
    },
  );

  it('treats an omitted idlist in a valid esearch envelope as an empty result', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ esearchresult: { count: '0' } })),
    );
    const svc = new ClinVarService(getServerConfig());

    await expect(svc.searchGene('PCSK9', {}, createMockContext())).resolves.toMatchObject({
      rows: [],
      totalFound: 0,
      nextOffset: null,
    });
  });

  it('reads a count with leading zeros as its decimal value', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ esearchresult: { count: '0012', idlist: [] } })),
    );
    const svc = new ClinVarService(getServerConfig());

    await expect(
      svc.searchGene('PCSK9', { offset: 0, limit: 10 }, createMockContext()),
    ).resolves.toMatchObject({ totalFound: 12, truncated: true, nextOffset: 10 });
  });
});

// https://github.com/cyanheads/gnomad-genetics-mcp-server/issues/73
describe('mitochondrial constraint shape fuzz', () => {
  const PROTEIN = ['lof', 'mis', 'syn'].flatMap((c) => [
    `obs_${c}`,
    `exp_${c}`,
    `oe_${c}`,
    `oe_${c}_lower`,
    `oe_${c}_upper`,
  ]);
  const RNA = ['observed', 'expected', 'oe', 'oe_lower', 'oe_upper'];
  const TYPENAMES = {
    protein: 'ProteinMitochondrialGeneConstraint',
    rna: 'RNAMitochondrialGeneConstraint',
    unknown: 'MitochondrialGeneConstraint',
    absent: undefined,
  } as const;
  const FIELD_SETS = {
    protein: PROTEIN,
    rna: RNA,
    both: [...PROTEIN, ...RNA],
    none: [],
  } as const;
  const VALUES = { valid: 0.5, zero: 0, negative: -0.001, null: null, string: '0.5' } as const;

  const cases = Object.entries(TYPENAMES).flatMap(([typename, __typename]) =>
    Object.entries(FIELD_SETS).flatMap(([fieldSet, fields]) =>
      Object.entries(VALUES).map(([value, raw]) => ({
        typename,
        __typename,
        fieldSet,
        fields,
        value,
        raw,
      })),
    ),
  );

  it.each(cases)(
    'typename $typename, $fieldSet fields, $value values: one arm with only its own fields, or invalid_constraint_data',
    async ({ typename, __typename, fieldSet, fields, value, raw }) => {
      const mitochondrial = Object.fromEntries([
        ...(__typename ? [['__typename', __typename]] : []),
        ...fields.map((field) => [field, raw]),
      ]);
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        Response.json({
          data: {
            gene: {
              gene_id: 'ENSG00000209082',
              symbol: 'MT-TL1',
              gnomad_constraint: null,
              exac_constraint: null,
              mitochondrial_constraint: mitochondrial,
            },
          },
        }),
      );
      const svc = new GnomadService(getServerConfig());

      const outcome = await svc
        .getGeneConstraint('MT-TL1', svc.resolveDatasetContext('gnomad_r4'), createMockContext())
        .then(
          (record) => ({ record }),
          (error: { data?: { reason?: string } }) => ({ reason: error.data?.reason }),
        );

      const own = typename === 'protein' ? PROTEIN : typename === 'rna' ? RNA : null;
      const valid =
        own !== null &&
        (fieldSet === typename || fieldSet === 'both') &&
        (value === 'valid' || value === 'zero');
      if (!valid) {
        expect(outcome).toEqual({ reason: 'invalid_constraint_data' });
        return;
      }
      expect('record' in outcome && outcome.record?.mitochondrial_constraint).toEqual({
        kind: typename,
        ...Object.fromEntries(own.map((field) => [field, raw])),
      });
    },
  );
});

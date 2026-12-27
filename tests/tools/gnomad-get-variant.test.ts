/**
 * @fileoverview Behavior tests for the gnomad_get_variant handler — batch
 * partial success: a resolved variant, an absent variant, a malformed ID, and a
 * service throw all coexist in one call, each failure carrying its typed reason
 * and recovery hint. It also covers the filtering allele frequency (faf95) and
 * its subset notice, HGVS and LOFTEE fields with LoF curations, and subset
 * datasets. Handler tests stub the service accessor; the failed[]
 * reason tests run the real service with only global fetch faked.
 * @module tests/tools/gnomad-get-variant.test
 */

import {
  JsonRpcErrorCode,
  serviceUnavailable,
  validationError,
} from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, getEnrichment, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getServerConfig, resetServerConfig } from '@/config/server-config.js';
import { gnomadGetVariant } from '@/mcp-server/tools/definitions/gnomad-get-variant.tool.js';
import * as serviceModule from '@/services/gnomad/gnomad-service.js';
import { GnomadService, initGnomadService } from '@/services/gnomad/gnomad-service.js';
import type { Dataset, VariantRecord } from '@/services/gnomad/types.js';
import type { GraphqlRequest } from '../helpers/fake-gnomad-graphql.js';
import {
  CDKN2A_ARF_STOP_GAINED_R4,
  CDKN2A_STOP_GAINED_R4,
  CDKN2B_AS1_INTRON_R4,
  INS_STOP_GAINED_R2_1,
  PCSK9_FRAMESHIFT_R2_1,
  PCSK9_FRAMESHIFT_R2_1_CURATIONS,
} from '../helpers/live-consequences.js';
import { fakeFafVariants } from '../helpers/live-faf.js';
import { SUBSET_REPLIES } from '../helpers/live-subsets.js';
import {
  COVERAGE_TRACK_FIELDS,
  fakeVariantCoverage,
  selectedVariantCoverageFields,
} from '../helpers/live-variant-coverage.js';
import { minimalVariant } from '../helpers/minimal-variant.js';

/** Real service for genuine dataset/build derivation; network method overridden per-test. */
const realService = new GnomadService(getServerConfig());

/** The recovery hint gnomad_get_variant declares for a reason. */
function declared(reason: string): string | undefined {
  return gnomadGetVariant.errors?.find((entry) => entry.reason === reason)?.recovery;
}

function textOf(blocks: readonly unknown[]): string {
  return (blocks as { text?: string }[]).map((block) => block.text ?? '').join('\n');
}

// Unmocked fetch rejects, so the no-fetch checks that spy on fetch bare never reach the network.
beforeEach(() => {
  vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unmocked fetch'));
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function record(variantId: string): VariantRecord & { gene_flags: null } {
  return {
    gene_flags: null,
    variant_id: variantId,
    rsids: ['rs1'],
    reference_genome: 'GRCh38',
    dataset: 'gnomad_r4',
    ac: 10,
    an: 1000,
    af: 0.01,
    homozygote_count: 0,
    hemizygote_count: null,
    faf95: null,
    populations: [
      {
        id: 'nfe',
        source: 'exome',
        ac: 5,
        an: 500,
        af: 0.01,
        homozygote_count: 0,
        hemizygote_count: null,
      },
    ],
    joint_populations: [],
    sex_counts: null,
    joint_filters: null,
    frequency_comparison: null,
    multi_nucleotide_variants: null,
    other_build_ids: [],
    gene_id: null,
    callsets: {
      exome: {
        sex_counts: null,
        ac: 10,
        an: 1000,
        af: 0.01,
        homozygote_count: 0,
        hemizygote_count: null,
        filters: [],
        faf95: null,
      },
      genome: null,
    },
    source: ['exome'],
    flags: [],
    qc_status: 'pass',
    coverage: { exome: null, genome: null },
    consequence: 'missense_variant',
    transcript_id: 'ENST1',
    hgvsc: null,
    hgvsp: null,
    lof: null,
    lof_filter: null,
    lof_flags: null,
    primary_transcript: null,
    gene_symbol: 'GENE1',
    lof_curations: [],
    in_silico: [{ id: 'revel_max', value: 0.5, annotation: null }],
    clinvar: null,
    clinvar_unavailable: false,
  };
}

describe('gnomad_get_variant handler', () => {
  it('partitions a batch into found and failed with partial success', async () => {
    const fake = {
      resolveDatasetContext: () =>
        ({ dataset: 'gnomad_r4', parent: 'gnomad_r4', reference_genome: 'GRCh38' }) as const,
      getVariant: vi.fn(async (id: string) => {
        if (id === '1-100-A-T') return record(id);
        if (id === '1-200-A-T') return null; // absent in dataset
        throw serviceUnavailable('gnomAD is unavailable or rate-limited.', {
          reason: 'upstream_unavailable',
          retryable: true,
        });
      }),
      liftoverCandidates: vi.fn(async () => new Map<string, string[]>()),
      graphql: async () => ({ region: null }),
    };
    vi.spyOn(serviceModule, 'getGnomadService').mockReturnValue(fake as never);

    const ctx = createMockContext({ errors: gnomadGetVariant.errors });
    const input = gnomadGetVariant.input.parse({
      variants: ['1-100-A-T', '1-200-A-T', '1-300-A-T', 'not-a-variant'],
    });
    const result = await gnomadGetVariant.handler(input, ctx as never);

    expect(result.dataset).toBe('gnomad_r4');
    expect(result.reference_genome).toBe('GRCh38');
    expect(result.found.map((v) => v.variant_id)).toEqual(['1-100-A-T']);
    // absent, service-throw, and malformed all land in failed[], each with its reason
    expect(result.failed.map((f) => [f.variant, f.reason])).toEqual([
      ['1-200-A-T', 'variant_not_found'],
      ['1-300-A-T', 'upstream_unavailable'],
      ['not-a-variant', 'invalid_variant_id'],
    ]);
    for (const failure of result.failed) {
      expect(failure.recovery).toBe(declared(failure.reason));
    }
    expect(result).toEqual(expect.schemaMatching(gnomadGetVariant.output));
    const malformed = result.failed.find((f) => f.variant === 'not-a-variant');
    expect(malformed?.error).toMatch(/Malformed ID/);
    // getVariant is never called for the malformed ID (rejected before the service)
    expect(fake.getVariant).toHaveBeenCalledTimes(3);
  });

  it('fails the call on an error that carries no declared reason instead of recording it per item', async () => {
    const fake = {
      resolveDatasetContext: () =>
        ({ dataset: 'gnomad_r4', parent: 'gnomad_r4', reference_genome: 'GRCh38' }) as const,
      getVariant: vi.fn(async (id: string) => {
        if (id === '1-100-A-T') return record(id);
        throw new TypeError('normalizer bug');
      }),
    };
    vi.spyOn(serviceModule, 'getGnomadService').mockReturnValue(fake as never);

    await expect(
      gnomadGetVariant.handler(
        gnomadGetVariant.input.parse({ variants: ['1-100-A-T', '1-200-A-T'] }),
        createMockContext({ errors: gnomadGetVariant.errors }) as never,
      ),
    ).rejects.toThrow('normalizer bug');
  });

  it('rethrows an item failure once the request is cancelled instead of reporting it per item', async () => {
    const controller = new AbortController();
    const fake = {
      resolveDatasetContext: () =>
        ({ dataset: 'gnomad_r4', parent: 'gnomad_r4', reference_genome: 'GRCh38' }) as const,
      getVariant: vi.fn(async () => {
        controller.abort();
        throw serviceUnavailable('gnomAD is unavailable or rate-limited.', {
          reason: 'upstream_unavailable',
          retryable: true,
        });
      }),
    };
    vi.spyOn(serviceModule, 'getGnomadService').mockReturnValue(fake as never);

    await expect(
      gnomadGetVariant.handler(
        gnomadGetVariant.input.parse({ variants: ['1-100-A-T'] }),
        createMockContext({ errors: gnomadGetVariant.errors, signal: controller.signal }) as never,
      ),
    ).rejects.toMatchObject({ data: { reason: 'upstream_unavailable' } });
  });

  it('dispatches the batch concurrently instead of serially', async () => {
    let active = 0;
    let peak = 0;
    const fake = {
      resolveDatasetContext: () =>
        ({ dataset: 'gnomad_r4', parent: 'gnomad_r4', reference_genome: 'GRCh38' }) as const,
      getVariant: vi.fn(async (id: string) => {
        active += 1;
        peak = Math.max(peak, active);
        await new Promise((r) => setTimeout(r, 10));
        active -= 1;
        return record(id);
      }),
    };
    vi.spyOn(serviceModule, 'getGnomadService').mockReturnValue(fake as never);

    const ctx = createMockContext();
    const ids = Array.from({ length: 5 }, (_, i) => `1-${100 + i}-A-T`);
    const result = await gnomadGetVariant.handler(
      gnomadGetVariant.input.parse({ variants: ids }),
      ctx as never,
    );

    // The fake carries no semaphore, so true concurrent dispatch peaks at the
    // full batch size; the old serial for-loop would have peaked at 1. This
    // guards the dispatch change itself — the live semaphore cap is exercised in
    // field-testing, which a mocked service cannot prove.
    expect(peak).toBe(5);
    expect(result.found.map((v) => v.variant_id)).toEqual(ids);
  });

  it('keeps found[]/failed[] in input order regardless of upstream resolution order', async () => {
    // Per-item delays deliberately invert the input order: the first input
    // resolves last, so resolution order is not input order.
    const delays: Record<string, number> = {
      '1-300-A-T': 30,
      rs100: 20,
      '1-200-A-T': 10,
      '1-100-A-T': 5,
    };
    const fake = {
      resolveDatasetContext: () =>
        ({ dataset: 'gnomad_r4', parent: 'gnomad_r4', reference_genome: 'GRCh38' }) as const,
      getVariant: vi.fn(async (id: string) => {
        await new Promise((r) => setTimeout(r, delays[id] ?? 0));
        if (id === '1-200-A-T') return null; // absent in dataset → failed[]
        return record(id);
      }),
      liftoverCandidates: vi.fn(async () => new Map<string, string[]>()),
      graphql: async () => ({ region: null }),
    };
    vi.spyOn(serviceModule, 'getGnomadService').mockReturnValue(fake as never);

    const ctx = createMockContext({ errors: gnomadGetVariant.errors });
    const input = gnomadGetVariant.input.parse({
      variants: ['1-300-A-T', 'not-a-variant', 'rs100', '1-100-A-T', '1-200-A-T'],
    });
    const result = await gnomadGetVariant.handler(input, ctx as never);

    // found[] and failed[] each follow input order, not the scrambled resolution
    // order (which would be not-a-variant, 1-100, 1-200, rs100, 1-300).
    expect(result.found.map((v) => v.variant_id)).toEqual(['1-300-A-T', 'rs100', '1-100-A-T']);
    expect(result.failed.map((f) => [f.variant, f.reason])).toEqual([
      ['not-a-variant', 'invalid_variant_id'],
      ['1-200-A-T', 'variant_not_found'],
    ]);
  });

  it('renders found and failed records in format() for content[] parity', async () => {
    const fake = {
      resolveDatasetContext: () =>
        ({ dataset: 'gnomad_r4', parent: 'gnomad_r4', reference_genome: 'GRCh38' }) as const,
      getVariant: vi.fn(async () => record('1-100-A-T')),
    };
    vi.spyOn(serviceModule, 'getGnomadService').mockReturnValue(fake as never);

    const ctx = createMockContext();
    const input = gnomadGetVariant.input.parse({ variants: ['1-100-A-T'] });
    const result = await gnomadGetVariant.handler(input, ctx as never);
    const text = (gnomadGetVariant.format?.(result) ?? [])
      .map((b) => ('text' in b ? b.text : ''))
      .join('');
    expect(text).toContain('1-100-A-T');
    expect(text).toContain('GENE1');
    expect(text).toContain('nfe');
  });

  it('renders plain predictor scores and missing ones as n/a in format()', async () => {
    const withPredictors = {
      ...record('1-100-A-T'),
      in_silico: [
        { id: 'phylop', value: -3.87, annotation: null },
        { id: 'spliceai_ds_max', value: null, annotation: null },
      ],
    };
    const text = textOf(
      gnomadGetVariant.format?.({
        found: [withPredictors],
        failed: [],
        deferred: [],
        dataset: 'gnomad_r4',
        reference_genome: 'GRCh38',
      }) ?? [],
    );

    expect(text).toContain('**In-silico:** phylop=-3.87, spliceai_ds_max=n/a');
  });

  it('renders every failed item with its ID, message, and rsID candidates in format()', async () => {
    const fake = {
      resolveDatasetContext: () =>
        ({ dataset: 'gnomad_r4', parent: 'gnomad_r4', reference_genome: 'GRCh38' }) as const,
      getVariant: vi.fn(async (id: string) => {
        if (id === 'rs5') {
          throw validationError(
            'rs5 maps to multiple variants; retry with a candidate variant ID.',
            {
              reason: 'ambiguous_rsid',
              retryable: false,
              candidates: ['1-500-A-T', '1-500-A-G'],
            },
          );
        }
        return null;
      }),
      liftoverCandidates: vi.fn(async () => new Map<string, string[]>()),
      graphql: async () => ({ region: null }),
    };
    vi.spyOn(serviceModule, 'getGnomadService').mockReturnValue(fake as never);

    const result = await gnomadGetVariant.handler(
      gnomadGetVariant.input.parse({ variants: ['not-a-variant', '1-200-A-T', 'rs5'] }),
      createMockContext({ errors: gnomadGetVariant.errors }) as never,
    );
    const text = (gnomadGetVariant.format?.(result) ?? [])
      .map((block) => ('text' in block ? block.text : ''))
      .join('');

    expect(result.failed.map((item) => item.variant)).toEqual([
      'not-a-variant',
      '1-200-A-T',
      'rs5',
    ]);
    expect(text).toContain('### Failed');
    for (const item of result.failed) {
      expect(text).toContain(`**${item.variant}:** ${item.error}`);
    }
    expect(text).toContain('Candidates: 1-500-A-T, 1-500-A-G');
  });

  it('distinguishes unavailable ClinVar from an ordinary absent entry on both surfaces', async () => {
    const unavailable = { ...record('1-100-A-T'), clinvar: null, clinvar_unavailable: true };
    const fake = {
      resolveDatasetContext: () =>
        ({ dataset: 'gnomad_r4', parent: 'gnomad_r4', reference_genome: 'GRCh38' }) as const,
      getVariant: vi.fn(async () => unavailable),
    };
    vi.spyOn(serviceModule, 'getGnomadService').mockReturnValue(fake as never);
    const ctx = createMockContext({ errors: gnomadGetVariant.errors });

    const result = await gnomadGetVariant.handler(
      gnomadGetVariant.input.parse({ variants: ['1-100-A-T'] }),
      ctx as never,
    );
    expect(result.found[0]).toMatchObject({ clinvar: null, clinvar_unavailable: true });
    expect(result).toEqual(expect.schemaMatching(gnomadGetVariant.output));
    expect(getEnrichment(ctx).notice).toContain('1-100-A-T');
    const text = (gnomadGetVariant.format?.(result) ?? [])
      .map((block) => ('text' in block ? block.text : ''))
      .join('');
    expect(text).toContain('ClinVar:** unavailable');
  });

  it('rejects an incoherent dataset/reference_genome pair before any lookup', async () => {
    const getVariant = vi.fn(async () => record('1-100-A-T'));
    const fake = {
      resolveDatasetContext: realService.resolveDatasetContext.bind(realService),
      getVariant,
    };
    vi.spyOn(serviceModule, 'getGnomadService').mockReturnValue(fake as never);

    const ctx = createMockContext({ errors: gnomadGetVariant.errors });
    const input = gnomadGetVariant.input.parse({
      variants: ['1-100-A-T'],
      dataset: 'gnomad_r4',
      reference_genome: 'GRCh37',
    });
    await expect(gnomadGetVariant.handler(input, ctx as never)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'incoherent_build' },
    });
    expect(getVariant).not.toHaveBeenCalled();
  });

  it('preserves a sparse record (null af, no clinvar, no in-silico) without inventing data', async () => {
    const sparse: VariantRecord = {
      sex_counts: null,
      joint_filters: null,
      frequency_comparison: null,
      multi_nucleotide_variants: null,
      other_build_ids: null,
      gene_id: null,
      variant_id: '7-100-A-T',
      rsids: [],
      reference_genome: 'GRCh38',
      dataset: 'gnomad_r4',
      ac: 0,
      an: 0,
      af: null,
      homozygote_count: 0,
      hemizygote_count: null,
      faf95: null,
      populations: [],
      joint_populations: [],
      callsets: { exome: null, genome: null },
      source: [],
      flags: [],
      qc_status: 'filtered',
      coverage: { exome: null, genome: null },
      consequence: null,
      transcript_id: null,
      hgvsc: null,
      hgvsp: null,
      lof: null,
      lof_filter: null,
      lof_flags: null,
      primary_transcript: null,
      gene_symbol: null,
      lof_curations: [],
      in_silico: [],
      clinvar: null,
      clinvar_unavailable: false,
    };
    const fake = {
      resolveDatasetContext: realService.resolveDatasetContext.bind(realService),
      getVariant: vi.fn(async () => sparse),
    };
    vi.spyOn(serviceModule, 'getGnomadService').mockReturnValue(fake as never);

    const ctx = createMockContext({ errors: gnomadGetVariant.errors });
    const input = gnomadGetVariant.input.parse({ variants: ['7-100-A-T'] });
    const result = await gnomadGetVariant.handler(input, ctx as never);

    expect(result.found).toHaveLength(1);
    expect(result.found[0]?.af).toBeNull();
    expect(result).toEqual(expect.schemaMatching(gnomadGetVariant.output));

    const text = (gnomadGetVariant.format?.(result) ?? [])
      .map((b) => ('text' in b ? b.text : ''))
      .join('');
    // Missing af, clinvar, and primary transcript render as explicit unknowns, not fabricated values.
    expect(text).toContain('AF Not available');
    expect(text).toContain('ClinVar:** no entry');
    expect(text.split('\n')).toContain('**Primary transcript:** Not available');
    // No transcript and no curation: neither a consequence-transcript line nor a curation section.
    expect(text).not.toContain('**Consequence transcript:**');
    expect(text).not.toContain('**LoF curations:**');
  });

  it('accepts a panel and defers unselected occurrences while replaying aliases', async () => {
    const ids = Array.from({ length: 500 }, (_, i) => `1-${100 + i}-A-T`);
    expect(gnomadGetVariant.input.safeParse({ variants: ids }).success).toBe(true);
    expect(gnomadGetVariant.input.safeParse({ variants: [...ids, 'rs1'] }).success).toBe(false);
    const getVariant = vi
      .spyOn(realService, 'getVariant')
      .mockImplementation(async (id) => record(id));
    vi.spyOn(serviceModule, 'getGnomadService').mockReturnValue(realService);
    const result = await runToolContract(gnomadGetVariant, {
      variants: ['bad', ...ids.slice(0, 26), 'chr1-101-a-t', 'chr1-125-a-t'],
    });
    expect(getVariant).toHaveBeenCalledTimes(25);
    expect(result.structuredContent).toMatchObject({
      failed: [{ variant: 'bad' }],
      deferred: ['1-125-A-T', 'chr1-125-a-t'],
      notice: expect.stringContaining('Deferred 2'),
    });
    expect(
      gnomadGetVariant.output.parse(result.structuredContent).found.map((v) => v.variant_id),
    ).toEqual([...ids.slice(0, 25), '1-101-A-T']);
    expect(textOf(result.content)).toContain('### Deferred\n- 1-125-A-T\n- chr1-125-a-t');
  });

  it('rejects an empty variants array at parse time', () => {
    expect(() => gnomadGetVariant.input.parse({ variants: [] })).toThrow();
  });

  it('accepts an rsID in the batch and routes it to the service', async () => {
    const getVariant = vi.fn(async (id: string) => record(id));
    const fake = {
      resolveDatasetContext: realService.resolveDatasetContext.bind(realService),
      getVariant,
    };
    vi.spyOn(serviceModule, 'getGnomadService').mockReturnValue(fake as never);

    const ctx = createMockContext({ errors: gnomadGetVariant.errors });
    const input = gnomadGetVariant.input.parse({ variants: ['rs11591147'] });
    const result = await gnomadGetVariant.handler(input, ctx as never);

    expect(result.found).toHaveLength(1);
    expect(result.failed).toHaveLength(0);
    expect(getVariant).toHaveBeenCalledWith('rs11591147', expect.anything(), expect.anything(), {
      startedAt: expect.any(Number),
    });
  });

  // https://github.com/cyanheads/gnomad-genetics-mcp-server/issues/58
  it('hands the absent IDs to one liftover lookup under the batch start and fails each lifted one as variant_not_found_other_build', async () => {
    const getVariant = vi.fn(
      async (id: string, _dsCtx: unknown, _ctx: unknown, _options: { startedAt: number }) =>
        id === '2-100-C-G' ? record(id) : null,
    );
    const liftoverCandidates = vi.fn(async () => new Map([['1-55039974-G-T', ['1-55505647-G-T']]]));
    const fake = {
      resolveDatasetContext: realService.resolveDatasetContext.bind(realService),
      getVariant,
      liftoverCandidates,
      graphql: async () => ({ region: null }),
    };
    vi.spyOn(serviceModule, 'getGnomadService').mockReturnValue(fake as never);

    const result = await gnomadGetVariant.handler(
      gnomadGetVariant.input.parse({
        variants: ['chr1-55039974-g-t', 'rs999', '2-100-C-G', '1-55039975-A-C'],
        dataset: 'gnomad_r2_1',
      }),
      createMockContext({ errors: gnomadGetVariant.errors }) as never,
    );

    expect(liftoverCandidates).toHaveBeenCalledOnce();
    expect(liftoverCandidates).toHaveBeenCalledWith(
      ['1-55039974-G-T', '1-55039975-A-C'],
      { dataset: 'gnomad_r2_1', parent: 'gnomad_r2_1', reference_genome: 'GRCh37' },
      expect.anything(),
      { startedAt: getVariant.mock.calls[0]?.[3]?.startedAt },
    );
    expect(result.found.map((v) => v.variant_id)).toEqual(['2-100-C-G']);
    expect(result.failed).toEqual([
      {
        variant: 'chr1-55039974-g-t',
        error:
          'Not found in gnomad_r2_1. Read as an ID on the other reference build, the same string lifts over to the GRCh37 ID in candidates.',
        reason: 'variant_not_found_other_build',
        recovery: declared('variant_not_found_other_build'),
        candidates: ['1-55505647-G-T'],
      },
      {
        variant: 'rs999',
        error: 'Not found in gnomad_r2_1.',
        reason: 'rsid_not_found',
        recovery: declared('rsid_not_found'),
      },
      {
        variant: '1-55039975-A-C',
        error: 'Not found in gnomad_r2_1.',
        reason: 'variant_not_found',
        recovery: declared('variant_not_found'),
      },
    ]);
    expect(result).toEqual(expect.schemaMatching(gnomadGetVariant.output));
  });

  // https://github.com/cyanheads/gnomad-genetics-mcp-server/issues/58
  it('sends no liftover lookup when every ID is found', async () => {
    const liftoverCandidates = vi.fn(async () => new Map<string, string[]>());
    const fake = {
      resolveDatasetContext: realService.resolveDatasetContext.bind(realService),
      getVariant: vi.fn(async (id: string) => record(id)),
      liftoverCandidates,
    };
    vi.spyOn(serviceModule, 'getGnomadService').mockReturnValue(fake as never);

    const result = await gnomadGetVariant.handler(
      gnomadGetVariant.input.parse({ variants: ['1-100-A-T', 'rs1', 'not-a-variant'] }),
      createMockContext({ errors: gnomadGetVariant.errors }) as never,
    );

    expect(result.found).toHaveLength(2);
    expect(liftoverCandidates).not.toHaveBeenCalled();
  });
});

/** A fetch that stays pending until its signal aborts, as a stalled upstream does. */
function hang(init: RequestInit | undefined): Promise<Response> {
  return new Promise((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
  });
}

interface FailureCase {
  candidates?: string[];
  fetches: number;
  id: string;
  reason: string;
  respond?: (request: GraphqlRequest, init: RequestInit | undefined) => Promise<Response>;
}

/** gnomAD's reply to the variant document for an ID it does not hold. */
const VARIANT_NOT_FOUND = {
  errors: [{ message: 'Variant not found' }],
  data: { variant: null, clinvar_variant: null },
};

/** The live gnomAD liftover entry pairing GRCh37 1-55505647-G-T with GRCh38 1-55039974-G-T. */
const PCSK9_LIFTOVER = {
  source: { variant_id: '1-55505647-G-T' },
  liftover: { variant_id: '1-55039974-G-T' },
};

/** One case per reason a failed[] item can carry, each driven through the real service. */
const FAILURE_CASES: FailureCase[] = [
  { reason: 'invalid_variant_id', id: 'not-a-variant', fetches: 0 },
  {
    reason: 'rsid_not_found',
    id: 'rs999',
    fetches: 1,
    respond: async () => Response.json(VARIANT_NOT_FOUND),
  },
  {
    reason: 'variant_not_normalized',
    id: '7-117559591-TCTT-T',
    fetches: 3,
    candidates: ['7-117559590-ATCT-A'],
    respond: async ({ query }) => {
      if (query.includes('GnomadAbsent'))
        return Response.json({
          data: { region: null, nearby: { variants: [{ variant_id: '7-117559590-ATCT-A' }] } },
        });
      return Response.json(
        query.includes('GnomadLiftover') ? { data: { l0: [] } } : VARIANT_NOT_FOUND,
      );
    },
  },
  {
    reason: 'variant_not_found',
    id: '1-1-A-T',
    fetches: 3,
    respond: async ({ query }) =>
      Response.json(query.includes('GnomadLiftover') ? { data: { l0: [] } } : VARIANT_NOT_FOUND),
  },
  {
    reason: 'variant_not_found_other_build',
    id: '1-55505647-G-T',
    fetches: 3,
    candidates: ['1-55039974-G-T'],
    respond: async ({ query }) =>
      Response.json(
        query.includes('GnomadLiftover') ? { data: { l0: [PCSK9_LIFTOVER] } } : VARIANT_NOT_FOUND,
      ),
  },
  { reason: 'mitochondrial_unsupported', id: 'M-3243-A-G', fetches: 0 },
  {
    reason: 'ambiguous_rsid',
    id: 'rs11591147',
    fetches: 2,
    candidates: ['1-55039974-G-T', '1-55039974-G-A'],
    respond: async ({ query }) =>
      query.includes('GnomadVariantSearch')
        ? Response.json({
            data: {
              variant_search: [{ variant_id: '1-55039974-G-T' }, { variant_id: '1-55039974-G-A' }],
            },
          })
        : Response.json({
            errors: [{ message: 'Multiple variants found, query using variant ID to select one.' }],
            data: { variant: null },
          }),
  },
  {
    reason: 'graphql_error',
    id: '1-100-A-T',
    fetches: 1,
    respond: async () =>
      Response.json({
        errors: [{ message: 'Invalid variant ID' }],
        data: { variant: null, clinvar_variant: null },
      }),
  },
  {
    reason: 'upstream_build_mismatch',
    id: '1-100-A-T',
    fetches: 1,
    respond: async () =>
      Response.json({
        data: { variant: minimalVariant('1-100-A-T', 'GRCh37'), clinvar_variant: null },
      }),
  },
  {
    reason: 'upstream_unavailable',
    id: '1-100-A-T',
    fetches: 4,
    respond: async () => new Response('Service Unavailable', { status: 503 }),
  },
  {
    reason: 'upstream_timeout',
    id: '1-100-A-T',
    fetches: 1,
    respond: (_request, init) => hang(init),
  },
  {
    reason: 'upstream_access',
    id: '1-100-A-T',
    fetches: 1,
    respond: async () => new Response('Forbidden', { status: 403 }),
  },
  {
    reason: 'invalid_upstream_response',
    id: '1-100-A-T',
    fetches: 4,
    respond: async () => new Response('PRIVATE_MALFORMED_RESPONSE'),
  },
];

describe('gnomad_get_variant failed[] reasons and recovery hints', () => {
  // https://github.com/cyanheads/gnomad-genetics-mcp-server/issues/43
  it.each(FAILURE_CASES)(
    'carries $reason and its declared hint on both surfaces',
    async ({ reason, id, fetches, respond, candidates }) => {
      vi.useFakeTimers();
      const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
        if (!respond) throw new Error(`Unexpected fetch for ${id}`);
        const request = JSON.parse(String(init?.body)) as GraphqlRequest;
        if (request.query.includes('GnomadAbsent') && reason !== 'variant_not_normalized')
          return Response.json({ data: { region: null } });
        return respond(request, init);
      });
      initGnomadService({} as never, {} as never);

      const pending = runToolContract(gnomadGetVariant, { variants: [id], dataset: 'gnomad_r4' });
      for (let tick = 0; tick < 10; tick += 1) await vi.advanceTimersByTimeAsync(60_000);
      const result = await pending;

      expect(result.isError).toBeFalsy();
      const out = result.structuredContent as {
        found: unknown[];
        failed: Record<string, unknown>[];
      };
      const hint = declared(reason);
      expect(hint).toBeDefined();
      expect(out.found).toEqual([]);
      expect(out.failed).toEqual([
        {
          variant: id,
          error: expect.any(String),
          reason,
          recovery: hint,
          ...(candidates ? { candidates } : {}),
        },
      ]);
      const text = textOf(result.content);
      expect(text).toContain(id);
      expect(text).toContain(reason);
      expect(text).toContain(hint);
      for (const candidate of candidates ?? []) expect(text).toContain(candidate);
      expect(fetch).toHaveBeenCalledTimes(fetches);
    },
  );

  // https://github.com/cyanheads/gnomad-genetics-mcp-server/issues/43
  it('keeps found[] and every failed[] reason in input order across a mixed batch', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      const { query, variables } = JSON.parse(String(init?.body)) as GraphqlRequest;
      if (query.includes('GnomadLiftover')) return Response.json({ data: { l0: [] } });
      if (query.includes('GnomadAbsent')) return Response.json({ data: { region: null } });
      if (query.includes('GnomadVariantByRsid')) {
        return Response.json({
          errors: [{ message: 'Variant not found' }],
          data: { variant: null },
        });
      }
      if (variables.variantId === '1-1-A-T') {
        return Response.json({
          errors: [{ message: 'Variant not found' }],
          data: { variant: null, clinvar_variant: null },
        });
      }
      if (variables.variantId === '1-2-A-T') {
        return Response.json({
          errors: [{ message: 'Invalid variant ID' }],
          data: { variant: null, clinvar_variant: null },
        });
      }
      return Response.json({
        data: { variant: minimalVariant(String(variables.variantId)), clinvar_variant: null },
      });
    });
    initGnomadService({} as never, {} as never);

    const result = await runToolContract(gnomadGetVariant, {
      variants: ['1-1-A-T', '1-100-A-T', 'bad', 'rs999999999999', '1-2-A-T', '2-200-C-G'],
      dataset: 'gnomad_r4',
    });

    const out = result.structuredContent as {
      found: { variant_id: string }[];
      failed: { variant: string; reason: string; recovery: string }[];
    };
    expect(out.found.map((record) => record.variant_id)).toEqual(['1-100-A-T', '2-200-C-G']);
    expect(out.failed.map((item) => [item.variant, item.reason])).toEqual([
      ['1-1-A-T', 'variant_not_found'],
      ['bad', 'invalid_variant_id'],
      ['rs999999999999', 'rsid_not_found'],
      ['1-2-A-T', 'graphql_error'],
    ]);
    for (const item of out.failed) expect(item.recovery).toBe(declared(item.reason));
  });

  // https://github.com/cyanheads/gnomad-genetics-mcp-server/issues/43
  it('declares exactly the reasons failed[] carries, plus the batch-level incoherent_build', () => {
    const itemReasons = FAILURE_CASES.map((failureCase) => failureCase.reason);
    const reasons = gnomadGetVariant.errors?.map((entry) => entry.reason) ?? [];

    expect([...reasons].sort()).toEqual([...itemReasons, 'incoherent_build'].sort());
    const failedItem = gnomadGetVariant.output.shape.failed.element;
    expect([...failedItem.shape.reason.options].sort()).toEqual([...itemReasons].sort());
    for (const entry of gnomadGetVariant.errors ?? []) {
      const ownRejection =
        entry.reason === 'invalid_variant_id' ||
        entry.reason === 'rsid_not_found' ||
        entry.reason === 'variant_not_normalized' ||
        entry.reason === 'variant_not_found' ||
        entry.reason === 'variant_not_found_other_build';
      const thrownBy = 'thrownBy' in entry ? entry.thrownBy : undefined;
      expect(thrownBy).toBe(ownRejection ? undefined : 'service');
    }
  });
});

describe('gnomad_get_variant ClinVar side lookups in a batch', () => {
  const GNOMAD_ORIGIN = new URL(getServerConfig().gnomadApiBaseUrl).origin;
  const clinvarEntry = {
    clinical_significance: 'Likely benign',
    review_status: 'criteria provided, single submitter',
    gold_stars: 1,
    clinvar_variation_id: '1234',
  };

  // https://github.com/cyanheads/gnomad-genetics-mcp-server/issues/44
  it('degrades only the items whose ClinVar lookup stalls, and settles at the lookup budget', async () => {
    vi.useFakeTimers();
    const operations: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      if (new URL(url).origin !== GNOMAD_ORIGIN) throw new Error(`Unmocked fetch to ${url}`);
      const { query, variables } = JSON.parse(String(init?.body)) as GraphqlRequest;
      const operation = /query\s+(\w+)/.exec(query)?.[1] ?? 'anonymous';
      operations.push(operation);
      const id = String(variables.variantId);
      switch (operation) {
        case 'GnomadVariant':
          if (id === '1-400-A-T') {
            return Response.json({
              errors: [{ message: 'Variant not found' }],
              data: { variant: null, clinvar_variant: null },
            });
          }
          if (id === '1-200-A-T') {
            return Response.json({
              errors: [{ message: 'Invalid variant ID' }],
              data: { variant: minimalVariant(id), clinvar_variant: null },
            });
          }
          return Response.json({
            data: {
              variant: minimalVariant(id),
              clinvar_variant: id === '1-100-A-T' ? clinvarEntry : null,
              liftover: [],
            },
          });
        case 'GnomadVariantOnly':
          return Response.json({ data: { variant: minimalVariant(id) } });
        case 'GnomadVariantByRsid':
          return Response.json({ data: { variant: minimalVariant('3-300-A-T') } });
        case 'GnomadClinvar':
          return hang(init);
        default:
          throw new Error(`Unmocked gnomAD operation ${operation}`);
      }
    });
    initGnomadService({} as never, {} as never);

    let result: Awaited<ReturnType<typeof runToolContract>> | undefined;
    void runToolContract(gnomadGetVariant, {
      variants: ['1-100-A-T', '1-200-A-T', 'rs300', '1-400-A-T', '1-500-A-T'],
      dataset: 'gnomad_r4',
    }).then((settled) => {
      result = settled;
    });
    await vi.advanceTimersByTimeAsync(serviceModule.CLINVAR_LOOKUP_BUDGET_MS - 1);
    expect(result).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);

    expect(result?.isError).toBeFalsy();
    const out = result?.structuredContent as {
      found: { variant_id: string; clinvar: unknown; clinvar_unavailable: boolean }[];
      failed: { variant: string; reason: string }[];
      notice?: string;
    };
    expect(out.found.map((v) => [v.variant_id, v.clinvar, v.clinvar_unavailable])).toEqual([
      ['1-100-A-T', { ...clinvarEntry, last_evaluated: null, release_date: null }, false],
      ['1-200-A-T', null, true],
      ['3-300-A-T', null, true],
      ['1-500-A-T', null, false],
    ]);
    expect(out.failed.map((item) => [item.variant, item.reason])).toEqual([
      ['1-400-A-T', 'variant_not_found'],
    ]);
    expect(out.notice).toBe(
      'ClinVar annotation was unavailable for: 1-200-A-T, 3-300-A-T. Population data is complete. 1-200-A-T: liftover unavailable. 3-300-A-T: liftover unavailable.',
    );
    const text = textOf(result?.content ?? []);
    const section = (id: string) =>
      text.slice(text.indexOf(`**Variant:** ${id}`)).split('\n**Variant:** ')[0] ?? '';
    expect(section('1-100-A-T')).toContain('**ClinVar:** Likely benign | stars 1');
    expect(section('1-200-A-T')).toContain('**ClinVar:** unavailable');
    expect(section('3-300-A-T')).toContain('**ClinVar:** unavailable');
    expect(section('1-500-A-T')).toContain('**ClinVar:** no entry');
    expect(text).toContain('ClinVar annotation was unavailable for: 1-200-A-T, 3-300-A-T.');
    expect([...operations].sort()).toEqual(
      [
        ...Array(4).fill('GnomadVariant'),
        'GnomadVariantOnly',
        'GnomadVariantByRsid',
        ...Array(2).fill('GnomadClinvar'),
      ].sort(),
    );
  });
});

// https://github.com/cyanheads/gnomad-genetics-mcp-server/issues/58
describe('gnomad_get_variant liftover hint for an absent coordinate ID', () => {
  /** Live gnomAD liftover entries (GRCh37 source → GRCh38 target), captured 2026-11-01. */
  const LIVE_LIFTOVER = [
    PCSK9_LIFTOVER,
    { source: { variant_id: '11-2181023-T-C' }, liftover: { variant_id: '11-2159793-T-C' } },
  ];
  const operationOf = (query: string) => /query\s+(\w+)/.exec(query)?.[1] ?? 'anonymous';

  /**
   * Fake gnomAD: the variant documents hold only the GRCh38 IDs in `found`, and
   * each liftover alias answers the live entries whose side named by the
   * document's argument matches its ID, as gnomAD's resolver filters them —
   * unless `liftover` answers the liftover request instead. Returns every
   * request sent.
   */
  function serveGnomad({
    found = [],
    liftover,
  }: {
    found?: string[];
    liftover?: (request: GraphqlRequest, init: RequestInit | undefined) => Promise<Response>;
  } = {}): GraphqlRequest[] {
    const requests: GraphqlRequest[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      const request = JSON.parse(String(init?.body)) as GraphqlRequest;
      requests.push(request);
      const operation = operationOf(request.query);
      if (operation === 'GnomadAbsent') return Response.json({ data: { region: null } });
      if (operation === 'GnomadLiftover') {
        if (liftover) return liftover(request, init);
        const side = request.query.includes('source_variant_id:') ? 'source' : 'liftover';
        const aliases = Object.entries(request.variables).filter(
          ([name]) => name !== 'referenceGenome',
        );
        return Response.json({
          data: Object.fromEntries(
            aliases.map(([name, id]) => [
              `l${name.slice(1)}`,
              LIVE_LIFTOVER.filter((entry) => entry[side].variant_id === id),
            ]),
          ),
        });
      }
      if (operation === 'GnomadVariantByRsid') {
        return Response.json({
          errors: [{ message: 'Variant not found' }],
          data: { variant: null },
        });
      }
      const id = String(request.variables.variantId);
      if (found.includes(id)) {
        return Response.json({ data: { variant: minimalVariant(id), clinvar_variant: null } });
      }
      return Response.json(VARIANT_NOT_FOUND);
    });
    initGnomadService({} as never, {} as never);
    return requests;
  }

  const liftoverRequests = (requests: GraphqlRequest[]) =>
    requests.filter((request) => operationOf(request.query) === 'GnomadLiftover');

  it.each([
    [
      'gnomad_r2_1',
      '1-55039974-G-T',
      '1-55039974-G-T',
      'liftover_variant_id',
      'GRCh38',
      '1-55505647-G-T',
    ],
    [
      'gnomad_r4',
      '1-55505647-G-T',
      '1-55505647-G-T',
      'source_variant_id',
      'GRCh37',
      '1-55039974-G-T',
    ],
    // A valid GRCh38 ID gnomAD lacks also lifts: the hint never asserts a build mismatch.
    [
      'gnomad_r4',
      '11-2181023-T-C',
      '11-2181023-T-C',
      'source_variant_id',
      'GRCh37',
      '11-2159793-T-C',
    ],
    [
      'gnomad_r2_1',
      'chr1-55039974-g-t',
      '1-55039974-G-T',
      'liftover_variant_id',
      'GRCh38',
      '1-55505647-G-T',
    ],
  ] as const)(
    'fails %s %s as variant_not_found_other_build with its lift onto the dataset build on both surfaces',
    async (dataset, input, sent, argument, idBuild, candidate) => {
      const requests = serveGnomad();

      const result = await runToolContract(gnomadGetVariant, { variants: [input], dataset });

      const out = result.structuredContent as { failed: { error: string; recovery: string }[] };
      const hint = declared('variant_not_found_other_build');
      expect(out.failed).toEqual([
        {
          variant: input,
          error: expect.any(String),
          reason: 'variant_not_found_other_build',
          recovery: hint,
          candidates: [candidate],
        },
      ]);
      for (const text of [out.failed[0]?.error, out.failed[0]?.recovery]) {
        expect(text).not.toMatch(/wrong|mismatch|incorrect/i);
      }
      const [lift] = liftoverRequests(requests);
      expect(liftoverRequests(requests)).toHaveLength(1);
      expect(lift?.query).toContain(
        `l0: liftover(${argument}: $v0, reference_genome: $referenceGenome)`,
      );
      expect(lift?.variables).toEqual({ v0: sent, referenceGenome: idBuild });
      const text = textOf(result.content);
      expect(text).toContain(`Candidates: ${candidate}`);
      expect(text).toContain('variant_not_found_other_build');
      expect(text).toContain(hint);
    },
  );

  it.each([
    ['gnomad_r2_1', '1-55039975-A-C'],
    ['gnomad_r4', '1-55505648-A-C'],
  ] as const)(
    'keeps %s %s variant_not_found, with the build check first, when nothing lifts',
    async (dataset, id) => {
      serveGnomad();

      const result = await runToolContract(gnomadGetVariant, { variants: [id], dataset });

      const recovery =
        "A coordinate ID carries no build, so confirm it is on the dataset's reference build, check the allele spelling, then run gnomad_get_coverage at the position before interpreting a missing record.";
      expect((result.structuredContent as { failed: unknown[] }).failed).toEqual([
        { variant: id, error: `Not found in ${dataset}.`, reason: 'variant_not_found', recovery },
      ]);
      expect(textOf(result.content)).toContain(recovery);
    },
  );

  it('sends one liftover request for every absent coordinate ID, never an rsID, and keeps input order', async () => {
    const requests = serveGnomad({ found: ['2-100-C-G'] });

    const result = await runToolContract(gnomadGetVariant, {
      variants: [
        '1-55505647-G-T',
        'rs999999999999',
        '2-100-C-G',
        '1-55505648-A-C',
        '11-2181023-T-C',
      ],
      dataset: 'gnomad_r4',
    });

    const out = result.structuredContent as {
      found: { variant_id: string }[];
      failed: { variant: string; reason: string; candidates?: string[] }[];
    };
    expect(out.found.map((record) => record.variant_id)).toEqual(['2-100-C-G']);
    expect(out.failed.map((item) => [item.variant, item.reason, item.candidates])).toEqual([
      ['1-55505647-G-T', 'variant_not_found_other_build', ['1-55039974-G-T']],
      ['rs999999999999', 'rsid_not_found', undefined],
      ['1-55505648-A-C', 'variant_not_found', undefined],
      ['11-2181023-T-C', 'variant_not_found_other_build', ['11-2159793-T-C']],
    ]);
    expect(liftoverRequests(requests).map((request) => request.variables)).toEqual([
      {
        v0: '1-55505647-G-T',
        v1: '1-55505648-A-C',
        v2: '11-2181023-T-C',
        referenceGenome: 'GRCh37',
      },
    ]);
  });

  it.each([
    ['every ID is found', ['1-100-A-T', '2-100-C-G'], ['GnomadVariant', 'GnomadVariant']],
    ['the only absent ID is an rsID', ['rs999999999999'], ['GnomadVariantByRsid']],
  ])('sends no liftover request when %s', async (_label, variants, operations) => {
    const requests = serveGnomad({ found: ['1-100-A-T', '2-100-C-G'] });

    await runToolContract(gnomadGetVariant, { variants, dataset: 'gnomad_r4' });

    expect(requests.map((request) => operationOf(request.query))).toEqual(operations);
  });

  it('leaves plain variant_not_found and the rest of the batch when gnomAD rejects the liftover request', async () => {
    const requests = serveGnomad({
      found: ['2-100-C-G'],
      liftover: async () =>
        Response.json({ errors: [{ message: 'Unexpected liftover failure' }], data: null }),
    });

    const result = await runToolContract(gnomadGetVariant, {
      variants: ['1-55505647-G-T', '2-100-C-G'],
      dataset: 'gnomad_r4',
    });

    const out = result.structuredContent as {
      found: { variant_id: string }[];
      failed: { variant: string; reason: string; recovery: string }[];
    };
    expect(out.found.map((record) => record.variant_id)).toEqual(['2-100-C-G']);
    expect(out.failed).toEqual([
      {
        variant: '1-55505647-G-T',
        error: 'Not found in gnomad_r4.',
        reason: 'variant_not_found',
        recovery: declared('variant_not_found'),
      },
    ]);
    expect(liftoverRequests(requests)).toHaveLength(1);
  });

  it("rejects with the caller's reason when cancelled while the liftover request is in flight", async () => {
    const controller = new AbortController();
    const requests = serveGnomad({
      liftover: (_request, init) => {
        queueMicrotask(() => controller.abort(new Error('client cancelled')));
        return hang(init);
      },
    });

    await expect(
      gnomadGetVariant.handler(
        gnomadGetVariant.input.parse({ variants: ['1-55505647-G-T'], dataset: 'gnomad_r4' }),
        createMockContext({ errors: gnomadGetVariant.errors, signal: controller.signal }) as never,
      ),
    ).rejects.toThrow('client cancelled');
    expect(liftoverRequests(requests)).toHaveLength(1);
  });
});

/** gnomad_r3 `in_silico_predictors` for three live variants, as gnomAD returns them. */
const R3_PREDICTORS: Record<string, { id: string; value: string }[]> = {
  '1-55039974-G-T': [
    { id: 'revel', value: '0.0280' },
    { id: 'cadd', value: '10.4' },
    { id: 'splice_ai', value: '0.00 (no_consequence)' },
    { id: 'primate_ai', value: '0.504' },
  ],
  '1-55051215-G-GA': [
    { id: 'cadd', value: '0.791' },
    { id: 'splice_ai', value: '0.0100 (acceptor_gain)' },
  ],
  '17-7661943-T-C': [
    { id: 'revel', value: '0.0770' },
    { id: 'cadd', value: '0.0210' },
  ],
};

describe('gnomad_get_variant in-silico annotations', () => {
  function fakeR3(): void {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      const { variables } = JSON.parse(String(init?.body)) as GraphqlRequest;
      const variantId = String(variables.variantId);
      return Response.json({
        data: {
          variant: { ...minimalVariant(variantId), in_silico_predictors: R3_PREDICTORS[variantId] },
          clinvar_variant: null,
        },
      });
    });
    initGnomadService({} as never, {} as never);
  }

  type Found = { variant_id: string; in_silico: Record<string, unknown>[] }[];

  // https://github.com/cyanheads/gnomad-genetics-mcp-server/issues/36
  it('returns both gnomad_r3 records with the SpliceAI score and event split on both surfaces', async () => {
    fakeR3();

    const result = await runToolContract(gnomadGetVariant, {
      variants: ['1-55039974-G-T', '1-55051215-G-GA'],
      dataset: 'gnomad_r3',
    });

    expect(result.isError).toBeFalsy();
    const found = (result.structuredContent as { found: Found }).found;
    expect(found.map((variant) => variant.variant_id)).toEqual([
      '1-55039974-G-T',
      '1-55051215-G-GA',
    ]);
    expect(found[0]?.in_silico).toEqual([
      { id: 'revel', value: 0.028, annotation: null },
      { id: 'cadd', value: 10.4, annotation: null },
      { id: 'splice_ai', value: 0, annotation: 'no_consequence' },
      { id: 'primate_ai', value: 0.504, annotation: null },
    ]);
    expect(found[1]?.in_silico).toContainEqual({
      id: 'splice_ai',
      value: 0.01,
      annotation: 'acceptor_gain',
    });
    const text = textOf(result.content);
    expect(text).toContain(
      '**In-silico:** revel=0.028, cadd=10.4, splice_ai=0 (no_consequence), primate_ai=0.504',
    );
    expect(text).toContain('**In-silico:** cadd=0.791, splice_ai=0.01 (acceptor_gain)');
  });

  // https://github.com/cyanheads/gnomad-genetics-mcp-server/issues/36
  it('keeps a variant without splice_ai when a batch mate carries one', async () => {
    fakeR3();

    const result = await runToolContract(gnomadGetVariant, {
      variants: ['17-7661943-T-C', '1-55039974-G-T'],
      dataset: 'gnomad_r3',
    });

    expect(result.isError).toBeFalsy();
    const out = result.structuredContent as { found: Found; failed: unknown[] };
    expect(out.failed).toEqual([]);
    expect(out.found.map((variant) => variant.variant_id)).toEqual([
      '17-7661943-T-C',
      '1-55039974-G-T',
    ]);
    expect(out.found[0]?.in_silico).toEqual([
      { id: 'revel', value: 0.077, annotation: null },
      { id: 'cadd', value: 0.021, annotation: null },
    ]);
  });

  // https://github.com/cyanheads/gnomad-genetics-mcp-server/issues/36
  it('renders a predictor with no number as n/a beside its raw text', () => {
    const text = textOf(
      gnomadGetVariant.format?.({
        found: [
          {
            ...record('1-100-A-T'),
            in_silico: [{ id: 'splice_ai', value: null, annotation: 'not scored' }],
          },
        ],
        failed: [],
        deferred: [],
        dataset: 'gnomad_r3',
        reference_genome: 'GRCh38',
      }) ?? [],
    );

    expect(text).toContain('**In-silico:** splice_ai=n/a (not scored)');
  });

  // https://github.com/cyanheads/gnomad-genetics-mcp-server/issues/36
  it('names the predictor ids each dataset carries in the id description', () => {
    const inSilico = gnomadGetVariant.output.shape.found.element.shape.in_silico.element;
    const idDescription = inSilico.shape.id.description ?? '';

    for (const id of [
      'cadd',
      'revel_max',
      'spliceai_ds_max',
      'pangolin_largest_ds',
      'phylop',
      'sift_max',
      'polyphen_max',
      'revel',
      'splice_ai',
      'primate_ai',
    ]) {
      expect(idDescription).toContain(id);
    }
    expect(idDescription).toMatch(/gnomad_r2_1 and exac[^.]*none/);
  });
});

/** A gnomAD population row from [id, ac, an, homozygote_count, hemizygote_count]. */
function populationRow([id, ac, an, hom, hemi]: readonly [
  string,
  number,
  number,
  number,
  number | null,
]) {
  return { id, ac, an, homozygote_count: hom, hemizygote_count: hemi };
}

/** Serve one VariantDetails payload for every variant request, through the real service. */
function serveVariant(variant: Record<string, unknown>): void {
  vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
    Response.json({ data: { variant, clinvar_variant: null } }),
  );
  initGnomadService({} as never, {} as never);
}

/** The format() line for one population row. */
function populationLine(label: string, row: { ac: number; an: number; af: number | null }) {
  const af = row.af == null ? 'Not available' : `${row.af} (${row.af.toExponential(3)})`;
  return `- ${label}: AC ${row.ac} / AN ${row.an} | AF ${af} | hom 0 | hemi 0`;
}

describe('gnomad_get_variant oth ancestry group (#55)', () => {
  // https://github.com/cyanheads/gnomad-genetics-mcp-server/issues/55
  it('carries the gnomad_r2_1 oth rows on both surfaces, without the sex-split and subgroup rows', async () => {
    // Rows of the live gnomad_r2_1 1-55505647-G-T record, captured 2026-11-01 (UTC).
    serveVariant({
      ...minimalVariant('1-55505647-G-T', 'GRCh37'),
      exome: {
        ac: 2341,
        an: 196220,
        af: 2341 / 196220,
        homozygote_count: 29,
        hemizygote_count: 0,
        populations: (
          [
            ['nfe', 1270, 84162, 9, 0],
            ['nfe_bgr', 10, 1564, 0, null],
            ['eas_jpn', 0, 80, 0, null],
            ['oth', 66, 5142, 0, 0],
            ['oth_XX', 31, 2488, 0, 0],
          ] as const
        ).map(populationRow),
      },
      genome: {
        ac: 441,
        an: 31400,
        af: 441 / 31400,
        homozygote_count: 8,
        hemizygote_count: 0,
        populations: (
          [
            ['oth', 16, 1086, 0, 0],
            ['oth_XY', 4, 526, 0, 0],
          ] as const
        ).map(populationRow),
      },
    });

    const result = await runToolContract(gnomadGetVariant, {
      variants: ['1-55505647-G-T'],
      dataset: 'gnomad_r2_1',
    });

    expect(result.isError).toBeFalsy();
    const [found] = (result.structuredContent as { found: VariantRecord[] }).found;
    expect(found?.populations.map(({ id, source }) => `${id}/${source}`)).toEqual([
      'nfe/exome',
      'oth/exome',
      'oth/genome',
    ]);
    const oth = found?.populations.filter((population) => population.id === 'oth') ?? [];
    expect(oth.map(({ ac, an }) => [ac, an])).toEqual([
      [66, 5142],
      [16, 1086],
    ]);
    const lines = textOf(result.content).split('\n');
    for (const row of oth) expect(lines).toContain(populationLine(`oth (${row.source})`, row));
  });
});

describe('gnomad_get_variant joint frequencies (#53)', () => {
  /** Rows of the live gnomad_r4 1-55039784-C-G record, captured 2026-11-01 (UTC). */
  function serveGenomeOnlyR4(): void {
    serveVariant({
      ...minimalVariant('1-55039784-C-G'),
      genome: {
        ac: 3,
        an: 152386,
        af: 3 / 152386,
        homozygote_count: 0,
        hemizygote_count: 0,
        populations: (
          [
            ['afr', 3, 41594, 0, 0],
            ['nfe', 0, 68042, 0, 0],
          ] as const
        ).map(populationRow),
      },
      joint: {
        ac: 3,
        an: 1558598,
        homozygote_count: 0,
        hemizygote_count: 0,
        populations: (
          [
            ['afr', 3, 74272, 0, 0],
            ['afr_XX', 1, 41020, 0, 0],
            ['nfe', 0, 1149718, 0, 0],
            ['', 3, 1558598, 0, 0],
            ['XX', 1, 788812, 0, 0],
            ['XY', 2, 769786, 0, 0],
            ['XX', 1, 788812, 0, 0],
          ] as const
        ).map(populationRow),
      },
    });
  }

  // https://github.com/cyanheads/gnomad-genetics-mcp-server/issues/53
  it('returns the joint overall counts and joint groups on both surfaces', async () => {
    serveGenomeOnlyR4();

    const result = await runToolContract(gnomadGetVariant, { variants: ['1-55039784-C-G'] });

    expect(result.isError).toBeFalsy();
    const [found] = (result.structuredContent as { found: VariantRecord[] }).found;
    expect(found).toMatchObject({ ac: 3, an: 1558598, af: 3 / 1558598, source: ['genome'] });
    expect(found?.populations.map(({ id, source, an }) => [id, source, an])).toEqual([
      ['afr', 'genome', 41594],
      ['nfe', 'genome', 68042],
    ]);
    expect(found?.joint_populations).toEqual([
      { id: 'afr', ac: 3, an: 74272, af: 3 / 74272, homozygote_count: 0, hemizygote_count: 0 },
      { id: 'nfe', ac: 0, an: 1149718, af: 0, homozygote_count: 0, hemizygote_count: 0 },
    ]);
    const text = textOf(result.content);
    expect(text).toContain(`**Overall:** AC 3 / AN 1558598 | AF ${3 / 1558598} (`);
    const lines = text.split('\n');
    const header = lines.indexOf('**Joint per-ancestry (exomes + genomes):**');
    expect(header).toBeGreaterThan(lines.indexOf('**Per-ancestry:**'));
    expect(lines.slice(header + 1, header + 3)).toEqual(
      (found?.joint_populations ?? []).map((row) => populationLine(row.id, row)),
    );
  });

  // https://github.com/cyanheads/gnomad-genetics-mcp-server/issues/53
  it('renders no joint section for a record without joint groups', () => {
    const text = textOf(
      gnomadGetVariant.format?.({
        found: [record('1-100-A-T')],
        failed: [],
        deferred: [],
        dataset: 'gnomad_r3',
        reference_genome: 'GRCh38',
      }) ?? [],
    );

    expect(text).toContain('**Per-ancestry:**');
    expect(text).not.toContain('Joint per-ancestry');
  });

  // https://github.com/cyanheads/gnomad-genetics-mcp-server/issues/83 — the source rule spans the overall counts, so the tool description carries it.
  it('describes the joint AN on an, and the joint source with its callset-sum fallback in the tool description', () => {
    const description = gnomadGetVariant.output.shape.found.element.shape.an.description ?? '';

    expect(description).toMatch(/joint AN over every callable sample/);
    expect(gnomadGetVariant.description).toMatch(
      /overall counts[^.]*joint exome \+ genome data[^.]*sum the callsets carrying the variant/,
    );
  });
});

/** A callset record from its live totals and QC filters, population rows left out. */
function qcCallset(ac: number, an: number, hom: number, filters: string[]) {
  return {
    ac,
    an,
    af: ac / an,
    homozygote_count: hom,
    hemizygote_count: 0,
    filters,
    populations: [],
  };
}

/** Callset totals and filters of live gnomad_r4 records, captured 2026-11-01 (UTC). */
const QC_RECORDS: Record<string, Record<string, unknown>> = {
  '1-55039866-G-A': {
    ...minimalVariant('1-55039866-G-A'),
    exome: qcCallset(0, 1_410_978, 0, ['AC0']),
    genome: null,
    joint: { ...qcCallset(0, 1_562_614, 0, []), af: undefined },
  },
  '1-55039800-G-A': {
    ...minimalVariant('1-55039800-G-A'),
    exome: qcCallset(4, 1_415_942, 0, ['AS_VQSR']),
    genome: null,
    joint: { ...qcCallset(4, 1_568_302, 0, []), af: undefined },
  },
  '1-55039793-C-T': {
    ...minimalVariant('1-55039793-C-T'),
    exome: qcCallset(0, 1_412_788, 0, ['AC0']),
    genome: qcCallset(3, 152_276, 0, []),
    joint: { ...qcCallset(3, 1_565_064, 0, ['discrepant_frequencies']), af: undefined },
  },
  '1-55039974-G-T': {
    ...minimalVariant('1-55039974-G-T'),
    exome: qcCallset(21_634, 1_428_186, 209, []),
    genome: qcCallset(1_866, 152_404, 17, []),
    joint: { ...qcCallset(23_500, 1_580_590, 226, []), af: undefined },
  },
};

/** Serve each variant ID its own VariantDetails payload through the real service. */
function serveQcRecords(): void {
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
    const { variables } = JSON.parse(String(init?.body)) as { variables: { variantId: string } };
    return Response.json({
      data: { variant: QC_RECORDS[variables.variantId] ?? null, clinvar_variant: null },
    });
  });
  initGnomadService({} as never, {} as never);
}

describe('gnomad_get_variant QC status (#54)', () => {
  // https://github.com/cyanheads/gnomad-genetics-mcp-server/issues/54
  it('keeps QC-failed variants in found[] with qc_status filtered and their callset filters on both surfaces', async () => {
    serveQcRecords();

    const result = await runToolContract(gnomadGetVariant, {
      variants: ['1-55039866-G-A', '1-55039800-G-A'],
    });

    expect(result.isError).toBeFalsy();
    const { found, failed } = result.structuredContent as {
      found: VariantRecord[];
      failed: unknown[];
    };
    expect(failed).toEqual([]);
    expect(found.map((v) => [v.variant_id, v.qc_status, v.callsets.exome?.filters])).toEqual([
      ['1-55039866-G-A', 'filtered', ['AC0']],
      ['1-55039800-G-A', 'filtered', ['AS_VQSR']],
    ]);
    expect(found.map((v) => v.callsets.genome)).toEqual([null, null]);
    const lines = textOf(result.content).split('\n');
    expect(lines.filter((line) => line === '**QC status:** filtered')).toHaveLength(2);
    expect(lines).toContain(
      '- exome: AC 0 / AN 1410978 | AF 0 (0.000e+0) | hom 0 | hemi 0 | filters AC0',
    );
    expect(lines).toContain(
      `- exome: AC 4 / AN 1415942 | AF ${4 / 1_415_942} (${(4 / 1_415_942).toExponential(3)}) | hom 0 | hemi 0 | filters AS_VQSR`,
    );
    expect(lines.some((line) => line.startsWith('- genome:'))).toBe(false);
  });

  // https://github.com/cyanheads/gnomad-genetics-mcp-server/issues/54
  it('passes a variant filtered in exomes but passing in genomes, rendering both callsets', async () => {
    serveQcRecords();

    const result = await runToolContract(gnomadGetVariant, { variants: ['1-55039793-C-T'] });

    const [found] = (result.structuredContent as { found: VariantRecord[] }).found;
    expect(found?.qc_status).toBe('pass');
    expect(found?.callsets.exome?.filters).toEqual(['AC0']);
    expect(found?.callsets.genome?.filters).toEqual([]);
    const lines = textOf(result.content).split('\n');
    expect(lines).toContain('**QC status:** pass');
    expect(lines).toContain(
      `- genome: AC 3 / AN 152276 | AF ${3 / 152_276} (${(3 / 152_276).toExponential(3)}) | hom 0 | hemi 0 | filters none (passed)`,
    );
  });

  // https://github.com/cyanheads/gnomad-genetics-mcp-server/issues/54
  it("reports each callset's own counts beside the joint overall counts", async () => {
    serveQcRecords();

    const result = await runToolContract(gnomadGetVariant, { variants: ['1-55039974-G-T'] });

    const [found] = (result.structuredContent as { found: VariantRecord[] }).found;
    expect(found).toMatchObject({ ac: 23_500, an: 1_580_590 });
    expect(found?.callsets.exome?.ac).toBe(21_634);
    expect(found?.callsets.genome?.an).toBe(152_404);
    expect(found?.callsets.genome?.af).toBe(1_866 / 152_404);
  });

  it('places callsets after joint_populations and qc_status after flags', async () => {
    serveQcRecords();

    const result = await runToolContract(gnomadGetVariant, { variants: ['1-55039974-G-T'] });

    const [found] = (result.structuredContent as { found: Record<string, unknown>[] }).found;
    const keys = Object.keys(found ?? {});
    expect(keys[keys.indexOf('joint_populations') + 1]).toBe('callsets');
    expect(keys[keys.indexOf('flags') + 1]).toBe('qc_status');
    // https://github.com/cyanheads/gnomad-genetics-mcp-server/issues/57
    expect(keys).toEqual([
      'variant_id',
      'rsids',
      'reference_genome',
      'dataset',
      'ac',
      'an',
      'af',
      'homozygote_count',
      'hemizygote_count',
      // https://github.com/cyanheads/gnomad-genetics-mcp-server/issues/64
      'faf95',
      'populations',
      'joint_populations',
      'callsets',
      'source',
      'flags',
      'qc_status',
      'sex_counts',
      'joint_filters',
      'frequency_comparison',
      'multi_nucleotide_variants',
      'other_build_ids',
      // https://github.com/cyanheads/gnomad-genetics-mcp-server/issues/88
      'coverage',
      'consequence',
      'transcript_id',
      // https://github.com/cyanheads/gnomad-genetics-mcp-server/issues/65
      'hgvsc',
      'hgvsp',
      'lof',
      'lof_filter',
      'lof_flags',
      'primary_transcript',
      'gene_id',
      'gene_symbol',
      'lof_curations',
      'in_silico',
      'clinvar',
      'clinvar_unavailable',
      'gene_flags',
    ]);
  });

  it('renders a callset with no filter list as not reported', () => {
    const unproven: VariantRecord & { gene_flags: null } = {
      ...record('1-100-A-T'),
      callsets: {
        exome: {
          ac: 10,
          an: 1000,
          af: 0.01,
          homozygote_count: 0,
          hemizygote_count: null,
          filters: null,
          sex_counts: null,
          faf95: null,
        },
        genome: null,
      },
      qc_status: 'filtered',
    };

    const text = textOf(
      gnomadGetVariant.format?.({
        found: [unproven],
        failed: [],
        deferred: [],
        dataset: 'gnomad_r4',
        reference_genome: 'GRCh38',
      }) ?? [],
    );

    expect(text.split('\n')).toContain(
      '- exome: AC 10 / AN 1000 | AF 0.01 (1.000e-2) | hom 0 | filters not reported',
    );
  });
});

// https://github.com/cyanheads/gnomad-genetics-mcp-server/issues/57
describe('gnomad_get_variant primary transcript (#57)', () => {
  it('returns the MANE Select consequence beside the unchanged most severe one, on both surfaces', async () => {
    serveVariant({
      ...minimalVariant('9-21968220-C-A'),
      transcript_consequences: CDKN2A_STOP_GAINED_R4,
    });

    const result = await runToolContract(gnomadGetVariant, { variants: ['9-21968220-C-A'] });

    expect(result.isError).toBeFalsy();
    const [found] = (result.structuredContent as { found: VariantRecord[] }).found;
    expect(found).toMatchObject({
      consequence: 'stop_gained',
      transcript_id: 'ENST00000579122',
      gene_symbol: 'CDKN2A',
    });
    expect(found?.primary_transcript).toEqual({
      transcript_id: 'ENST00000304494',
      is_mane_select: true,
      consequence: '3_prime_UTR_variant',
      hgvsc: 'c.*9G>T',
      hgvsp: null,
      lof: null,
      lof_filter: null,
      lof_flags: null,
    });
    const lines = textOf(result.content).split('\n');
    expect(lines).toContain('**Gene:** CDKN2A | **Consequence:** stop_gained');
    expect(lines).toContain(
      '**Primary transcript:** ENST00000304494 | MANE Select yes | consequence 3_prime_UTR_variant | HGVSc c.\\*9G>T | HGVSp none | LoF none | LoF filter none | LoF flags none',
    );
  });

  it('renders a GRCh37 canonical entry with no MANE status on both surfaces', async () => {
    serveVariant({
      ...minimalVariant('1-55516888-G-GA', 'GRCh37'),
      transcript_consequences: PCSK9_FRAMESHIFT_R2_1,
    });

    const result = await runToolContract(gnomadGetVariant, {
      variants: ['1-55516888-G-GA'],
      dataset: 'gnomad_r2_1',
    });

    const [found] = (result.structuredContent as { found: VariantRecord[] }).found;
    expect(found?.transcript_id).toBe('ENST00000452118');
    expect(found?.primary_transcript).toMatchObject({
      transcript_id: 'ENST00000302118',
      is_mane_select: null,
      consequence: 'intron_variant',
    });
    expect(textOf(result.content).split('\n')).toContain(
      '**Primary transcript:** ENST00000302118 | MANE Select not reported | consequence intron_variant | HGVSc c.524-1063_524-1062insA | HGVSp none | LoF none | LoF filter none | LoF flags none',
    );
  });

  it('renders a canonical fallback on a GRCh38 gene as not MANE Select, with its HGVSp and LoF call', () => {
    const text = textOf(
      gnomadGetVariant.format?.({
        found: [
          {
            ...record('1-100-A-T'),
            primary_transcript: {
              transcript_id: 'ENST2',
              is_mane_select: false,
              consequence: 'stop_gained',
              hgvsc: 'c.10C>T',
              hgvsp: 'p.Gln4Ter',
              lof: 'HC',
              lof_filter: null,
              lof_flags: 'SINGLE_EXON',
            },
          },
        ],
        failed: [],
        deferred: [],
        dataset: 'gnomad_r4',
        reference_genome: 'GRCh38',
      }) ?? [],
    );

    expect(text.split('\n')).toContain(
      '**Primary transcript:** ENST2 | MANE Select no | consequence stop_gained | HGVSc c.10C>T | HGVSp p.Gln4Ter | LoF HC | LoF filter none | LoF flags SINGLE_EXON',
    );
  });

  it('describes each consequence field by the term it names', () => {
    const shape = gnomadGetVariant.output.shape.found.element.shape;

    expect(shape.consequence.description).toMatch(/most severe/i);
    expect(shape.transcript_id.description).toMatch(/not necessarily/);
    expect(shape.primary_transcript.description).toMatch(
      /MANE Select entry, else its canonical entry/,
    );
  });

  it('marks a variant outside the gene’s MANE Select and canonical transcripts, on both surfaces', async () => {
    serveVariant({
      ...minimalVariant('9-21994160-G-A'),
      transcript_consequences: CDKN2A_ARF_STOP_GAINED_R4,
    });

    const result = await runToolContract(gnomadGetVariant, { variants: ['9-21994160-G-A'] });

    const [found] = (result.structuredContent as { found: VariantRecord[] }).found;
    expect(found).toMatchObject({
      consequence: 'stop_gained',
      gene_symbol: 'CDKN2A',
      primary_transcript: null,
    });
    expect(textOf(result.content).split('\n')).toContain(
      "**Primary transcript:** none — gnomAD lists no consequence on CDKN2A's MANE Select or canonical transcript",
    );
    expect(
      gnomadGetVariant.output.shape.found.element.shape.primary_transcript.description,
    ).toMatch(/outside/);
  });

  it('reports no MANE status for a GRCh38 gene without a MANE Select, as described', async () => {
    serveVariant({
      ...minimalVariant('9-22050002-T-A'),
      transcript_consequences: CDKN2B_AS1_INTRON_R4,
    });

    const result = await runToolContract(gnomadGetVariant, { variants: ['9-22050002-T-A'] });

    const [found] = (result.structuredContent as { found: VariantRecord[] }).found;
    expect(found?.primary_transcript).toMatchObject({
      transcript_id: 'ENST00000650946',
      is_mane_select: null,
    });
    expect(
      gnomadGetVariant.output.shape.found.element.shape.primary_transcript.unwrap().shape
        .is_mane_select.description,
    ).toMatch(/gene without a MANE Select/);
  });
});

// https://github.com/cyanheads/gnomad-genetics-mcp-server/issues/62
describe('gnomad_get_variant identifier normalization (#62)', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    resetServerConfig();
  });

  /** Answer every gnomAD request with a found variant for whatever ID it names; returns the requests. */
  function serveFound(): { query: string; variables: Record<string, unknown> }[] {
    const requests: { query: string; variables: Record<string, unknown> }[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      const request = JSON.parse(String(init?.body)) as {
        query: string;
        variables: Record<string, unknown>;
      };
      requests.push(request);
      if (request.query.includes('GnomadClinvar')) {
        return Response.json({ data: { clinvar_variant: null } });
      }
      const id = String(request.variables.variantId ?? '1-55039974-G-T');
      return Response.json({ data: { variant: minimalVariant(id), clinvar_variant: null } });
    });
    initGnomadService({} as never, {} as never);
    return requests;
  }

  it('sends an uppercase rsID to gnomAD lowercased', async () => {
    const requests = serveFound();

    const result = await runToolContract(gnomadGetVariant, { variants: ['RS505151'] });

    expect(result.isError).toBeFalsy();
    expect(requests[0]?.variables).toEqual({
      rsid: 'rs505151',
      dataset: 'gnomad_r4',
      subpopulations: false,
    });
  });

  it.each([
    ['1:55039974:G:T', '1-55039974-G-T'],
    ['chr1:55039974:G:T', '1-55039974-G-T'],
    ['X:100:a:g', 'X-100-A-G'],
  ])('sends colon form %s to gnomAD as %s', async (variant, canonical) => {
    const requests = serveFound();

    const result = await runToolContract(gnomadGetVariant, { variants: [variant] });

    expect(result.isError).toBeFalsy();
    expect(requests[0]?.variables).toMatchObject({ variantId: canonical });
    expect((result.structuredContent as { found: VariantRecord[] }).found).toHaveLength(1);
  });

  it('keeps the caller’s colon spelling in failed[] when the variant is absent', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) =>
      Response.json(
        String(init?.body).includes('GnomadLiftover') ? { data: { l0: [] } } : VARIANT_NOT_FOUND,
      ),
    );
    initGnomadService({} as never, {} as never);

    const result = await runToolContract(gnomadGetVariant, { variants: ['1:55039974:G:T'] });

    expect(result.structuredContent).toMatchObject({
      found: [],
      failed: [{ variant: '1:55039974:G:T', reason: 'variant_not_found' }],
    });
    expect(textOf(result.content)).toContain('1:55039974:G:T');
  });

  it('refuses MT:3243:A:G as mitochondrial_unsupported without a fetch', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch');
    initGnomadService({} as never, {} as never);

    const result = await runToolContract(gnomadGetVariant, { variants: ['MT:3243:A:G'] });

    expect(result.structuredContent).toMatchObject({
      failed: [{ variant: 'MT:3243:A:G', reason: 'mitochondrial_unsupported' }],
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each(['1_100_A_T', '1:100-A-T', ' 1:100:A:T', '1:100:A:T ', '1:100:A'])(
    'keeps %j an invalid_variant_id with no fetch',
    async (variant) => {
      const fetch = vi.spyOn(globalThis, 'fetch');
      initGnomadService({} as never, {} as never);

      const result = await runToolContract(gnomadGetVariant, { variants: [variant] });

      expect(result.structuredContent).toMatchObject({
        failed: [{ variant, reason: 'invalid_variant_id' }],
      });
      expect(fetch).not.toHaveBeenCalled();
    },
  );

  describe('with GNOMAD_NORMALIZE_IDS=false', () => {
    it('fails a colon form as invalid_variant_id with no fetch', async () => {
      vi.stubEnv('GNOMAD_NORMALIZE_IDS', 'false');
      resetServerConfig();
      const fetch = vi.spyOn(globalThis, 'fetch');
      initGnomadService({} as never, {} as never);

      const result = await runToolContract(gnomadGetVariant, { variants: ['1:55039974:G:T'] });

      expect(result.structuredContent).toMatchObject({
        failed: [{ variant: '1:55039974:G:T', reason: 'invalid_variant_id' }],
      });
      expect(fetch).not.toHaveBeenCalled();
    });

    it('sends an uppercase rsID to gnomAD as written', async () => {
      vi.stubEnv('GNOMAD_NORMALIZE_IDS', 'false');
      resetServerConfig();
      const requests = serveFound();

      await runToolContract(gnomadGetVariant, { variants: ['RS505151'] });

      expect(requests[0]?.variables).toEqual({
        rsid: 'RS505151',
        dataset: 'gnomad_r4',
        subpopulations: false,
      });
    });
  });
});

// https://github.com/cyanheads/gnomad-genetics-mcp-server/issues/68
describe('gnomad_get_variant on a subset dataset (#68)', () => {
  const operationOf = (query: string) => /query\s+(\w+)/.exec(query)?.[1];

  /**
   * Answer each document with gnomAD's live reply on the subset (2026-11-03),
   * keyed `<operation>:<dataset or build>:<ID>`; the ClinVar hop of an rsID
   * lookup, which these cases do not read, answers with no entry. Anything else
   * is rejected. Returns every request sent.
   */
  function serveSubset(replies: Record<string, string>): GraphqlRequest[] {
    const requests: GraphqlRequest[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      const request = JSON.parse(String(init?.body)) as GraphqlRequest;
      requests.push(request);
      const { variables } = request;
      const operation = operationOf(request.query);
      if (operation === 'GnomadAbsent') return Response.json({ data: { region: null } });
      if (operation === 'GnomadGeneFlags')
        return Response.json({ data: { g0: { gene_id: variables.g0, flags: [] } } });
      if (operation === 'GnomadClinvar') return Response.json({ data: { clinvar_variant: null } });
      const key = `${operation}:${String(variables.dataset ?? variables.referenceGenome)}:${String(variables.variantId ?? variables.rsid ?? variables.v0)}`;
      const fixture = replies[key] && SUBSET_REPLIES[replies[key]];
      if (!fixture) throw new Error(`Unmocked gnomAD document ${key}`);
      return Response.json(fixture.body, { status: fixture.status });
    });
    initGnomadService({} as never, {} as never);
    return requests;
  }

  it('sends gnomad_r4_non_ukb as given and sums the callsets, which carry no joint record', async () => {
    const requests = serveSubset({
      'GnomadVariant:gnomad_r4_non_ukb:1-55039974-G-T': 'variant:gnomad_r4_non_ukb:1-55039974-G-T',
    });

    const result = await runToolContract(gnomadGetVariant, {
      variants: ['1-55039974-G-T'],
      dataset: 'gnomad_r4_non_ukb',
    });

    expect(result.isError).toBeFalsy();
    expect(requests.map((request) => request.variables)).toEqual([
      {
        variantId: '1-55039974-G-T',
        dataset: 'gnomad_r4_non_ukb',
        referenceGenome: 'GRCh38',
        subpopulations: false,
      },
      { g0: 'ENSG00000169174', referenceGenome: 'GRCh38' },
    ]);
    const out = gnomadGetVariant.output.parse(result.structuredContent);
    expect(out).toMatchObject({
      dataset: 'gnomad_r4_non_ukb',
      reference_genome: 'GRCh38',
      failed: [],
    });
    expect(out.found[0]).toMatchObject({
      variant_id: '1-55039974-G-T',
      dataset: 'gnomad_r4_non_ukb',
      ac: 9660,
      an: 747492,
      callsets: { exome: { ac: 7794, an: 595088 }, genome: { ac: 1866, an: 152404 } },
      joint_populations: [],
    });
    expect(textOf(result.content)).toContain('**Dataset:** gnomad_r4_non_ukb | **Build:** GRCh38');
    expect(textOf(result.content)).toContain('**Overall:** AC 9660 / AN 747492');
  });

  it('fails a variant absent from gnomad_r4_non_ukb as variant_not_found', async () => {
    const requests = serveSubset({
      'GnomadVariant:gnomad_r4_non_ukb:1-55039846-C-G': 'variant:gnomad_r4_non_ukb:1-55039846-C-G',
      'GnomadLiftover:GRCh37:1-55039846-C-G': 'liftover:GRCh37-source:1-55039846-C-G',
    });

    const result = await runToolContract(gnomadGetVariant, {
      variants: ['1-55039846-C-G'],
      dataset: 'gnomad_r4_non_ukb',
    });

    expect(result.structuredContent).toMatchObject({
      found: [],
      failed: [
        {
          variant: '1-55039846-C-G',
          reason: 'variant_not_found',
          recovery: declared('variant_not_found'),
        },
      ],
    });
    expect(requests).toHaveLength(3);
    expect(requests.find((r) => r.query.includes('GnomadAbsent'))?.variables).toEqual({
      chrom: '1',
      pos: 55039846,
      start: 55039646,
      stop: 55039846,
      dataset: 'gnomad_r4',
      variantDataset: 'gnomad_r4_non_ukb',
      referenceGenome: 'GRCh38',
      lookForAlleles: false,
    });
  });

  it('resolves rs505151 on gnomad_r2_1_non_cancer to its GRCh37 variant', async () => {
    const requests = serveSubset({
      'GnomadVariantByRsid:gnomad_r2_1_non_cancer:rs505151': 'rsid:gnomad_r2_1_non_cancer:rs505151',
    });

    const result = await runToolContract(gnomadGetVariant, {
      variants: ['rs505151'],
      dataset: 'gnomad_r2_1_non_cancer',
    });

    expect(result.isError).toBeFalsy();
    expect(requests[0]?.variables).toEqual({
      rsid: 'rs505151',
      dataset: 'gnomad_r2_1_non_cancer',
      subpopulations: false,
    });
    expect(result.structuredContent).toMatchObject({
      dataset: 'gnomad_r2_1_non_cancer',
      reference_genome: 'GRCh37',
      found: [{ variant_id: '1-55529187-G-A', dataset: 'gnomad_r2_1_non_cancer' }],
    });
  });

  // #83 moved the rule off ac, an, and joint_populations into the one tool-description sentence they share.
  it('describes joint data as gnomad_r4 only, gnomad_r4_non_ukb and the other subsets summed', () => {
    expect(gnomadGetVariant.description).toMatch(
      /On gnomad_r4 the overall counts and joint_populations read gnomAD's joint[^.]*gnomad_r4_non_ukb and the other subsets included, publishes no joint data[^.]*joint_populations is empty/,
    );
  });
});

// https://github.com/cyanheads/gnomad-genetics-mcp-server/issues/64
describe('gnomad_get_variant filtering allele frequency (#64)', () => {
  const operationOf = (query: string) => /query\s+(\w+)/.exec(query)?.[1];
  /** gnomAD's live records (fakeFafVariants) through the real service and tool. */
  function lookup(variant: string, dataset: Dataset, options?: { clinvarFails: boolean }) {
    const requests = fakeFafVariants(options);
    initGnomadService({} as never, {} as never);
    return {
      requests,
      result: runToolContract(gnomadGetVariant, { variants: [variant], dataset }),
    };
  }
  const subsetNotice = (dataset: string, parent: string, listPointer: boolean) =>
    `faf95 is null on ${dataset} records: gnomAD's variant record for a ${parent} subset carries ${parent}'s filtering allele frequency, not the subset's. Look the variant up on ${parent} for that release's faf95${listPointer ? `, or list it with gnomad_list_gene_variants on ${dataset}, whose faf95_max is the subset's own` : ''}.`;

  it('carries the joint FAF95 and each callset’s own on both surfaces', async () => {
    const { result } = lookup('1-55039974-G-T', 'gnomad_r4');

    const settled = await result;
    const [found] = gnomadGetVariant.output.parse(settled.structuredContent).found;
    expect(found?.faf95).toEqual({ value: 0.01649444, group: 'nfe', source: 'joint' });
    expect(found?.callsets.exome?.faf95).toEqual({ value: 0.01651719, group: 'nfe' });
    expect(found?.callsets.genome?.faf95).toEqual({ value: 0.015429449999999996, group: 'nfe' });
    const callsetAf = (ac: number, an: number) => `${ac / an} (${(ac / an).toExponential(3)})`;
    const lines = textOf(settled.content).split('\n');
    expect(lines).toContain(
      '**FAF95 (filtering AF):** 0.01649444 (1.649e-2) | group nfe | source joint',
    );
    expect(lines).toContain(
      `- exome: AC 21634 / AN 1428186 | AF ${callsetAf(21_634, 1_428_186)} | hom 209 | filters none (passed) | FAF95 0.01651719 (nfe)`,
    );
    expect(lines).toContain(
      `- genome: AC 1866 / AN 152404 | AF ${callsetAf(1_866, 152_404)} | hom 17 | filters none (passed) | FAF95 0.015429449999999996 (nfe)`,
    );
    expect((settled.structuredContent as { notice?: string }).notice).toBeUndefined();
  });

  it('renders a null FAF95 as not available and leaves it off a callset line', async () => {
    const { result } = lookup('1-55505647-G-T', 'exac');

    const settled = await result;
    const [found] = gnomadGetVariant.output.parse(settled.structuredContent).found;
    expect(found).toMatchObject({
      faf95: null,
      callsets: { exome: { faf95: null }, genome: null },
    });
    const lines = textOf(settled.content).split('\n');
    expect(lines).toContain('**FAF95 (filtering AF):** Not available');
    expect(lines.find((line) => line.startsWith('- exome:'))).toMatch(
      /\| filters none \(passed\)$/,
    );
  });

  it('renders a FAF95 gnomAD names no group for as not reported', () => {
    const text = textOf(
      gnomadGetVariant.format?.({
        found: [
          {
            ...record('1-100-A-T'),
            faf95: { value: 0.002, group: null, source: 'exome' },
            callsets: {
              exome: {
                ac: 10,
                an: 1000,
                af: 0.01,
                homozygote_count: 0,
                hemizygote_count: null,
                filters: [],
                sex_counts: null,
                faf95: { value: 0.002, group: null },
              },
              genome: null,
            },
          },
        ],
        failed: [],
        deferred: [],
        dataset: 'gnomad_r2_1',
        reference_genome: 'GRCh37',
      }) ?? [],
    );

    const lines = text.split('\n');
    expect(lines).toContain(
      '**FAF95 (filtering AF):** 0.002 (2.000e-3) | group not reported | source exome',
    );
    expect(lines).toContain(
      '- exome: AC 10 / AN 1000 | AF 0.01 (1.000e-2) | hom 0 | filters none (passed) | FAF95 0.002',
    );
  });

  it('joins the subset FAF notice and a ClinVar-unavailable notice on one call, on both surfaces', async () => {
    const { requests, result } = lookup('1-55039974-G-T', 'gnomad_r4_non_ukb', {
      clinvarFails: true,
    });

    const settled = await result;
    expect(settled.isError).toBeFalsy();
    const [found] = gnomadGetVariant.output.parse(settled.structuredContent).found;
    expect(found).toMatchObject({
      faf95: null,
      clinvar: null,
      clinvar_unavailable: true,
      callsets: { exome: { ac: 7794, faf95: null }, genome: { ac: 1866, faf95: null } },
    });
    const notice = `${subsetNotice('gnomad_r4_non_ukb', 'gnomad_r4', true)} ClinVar annotation was unavailable for: 1-55039974-G-T. Population data is complete. 1-55039974-G-T: liftover unavailable.`;
    expect((settled.structuredContent as { notice?: string }).notice).toBe(notice);
    expect(textOf(settled.content)).toContain(escapeMarkdownInline(notice));
    expect(requests.map((request) => operationOf(request.query))).toEqual([
      'GnomadVariant',
      'GnomadVariantOnly',
      'GnomadClinvar',
    ]);
  });

  it.each([
    ['gnomad_r3_non_topmed', 'gnomad_r3', false],
    ['gnomad_r3_controls_and_biobanks', 'gnomad_r3', false],
    ['gnomad_r4_non_ukb', 'gnomad_r4', true],
  ] as const)(
    'names %s’s parent %s alone when ClinVar answers',
    async (dataset, parent, listPointer) => {
      const { result } = lookup('1-55039974-G-T', dataset);

      const settled = await result;
      expect((settled.structuredContent as { notice?: string }).notice).toBe(
        subsetNotice(dataset, parent, listPointer),
      );
      expect(gnomadGetVariant.output.parse(settled.structuredContent).found[0]?.faf95).toBeNull();
    },
  );

  it.each([
    ['gnomad_r2_1_non_cancer', '1-55505647-G-T'],
    ['exac', '1-55505647-G-T'],
    ['gnomad_r3', '1-55039974-G-T'],
  ] as const)(
    'raises no FAF notice on %s, whose record carries its own',
    async (dataset, variant) => {
      const { result } = lookup(variant, dataset);

      expect(((await result).structuredContent as { notice?: string }).notice).toBeUndefined();
    },
  );

  it('raises no FAF notice on a subset call that found nothing', async () => {
    const replies: Record<string, string> = {
      GnomadVariant: 'variant:gnomad_r4_non_ukb:1-55039846-C-G',
      GnomadLiftover: 'liftover:GRCh37-source:1-55039846-C-G',
    };
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      const request = JSON.parse(String(init?.body)) as GraphqlRequest;
      if (request.query.includes('GnomadAbsent')) return Response.json({ data: { region: null } });
      const key = replies[operationOf(request.query) ?? ''];
      const fixture = key && SUBSET_REPLIES[key];
      if (!fixture) throw new Error(`Unmocked gnomAD document ${request.query.slice(0, 60)}`);
      return Response.json(fixture.body, { status: fixture.status });
    });
    initGnomadService({} as never, {} as never);

    const result = await runToolContract(gnomadGetVariant, {
      variants: ['1-55039846-C-G'],
      dataset: 'gnomad_r4_non_ukb',
    });

    expect(result.structuredContent).toMatchObject({
      found: [],
      failed: [{ reason: 'variant_not_found' }],
    });
    expect((result.structuredContent as { notice?: string }).notice).toBeUndefined();
  });

  it('describes the subset FAF notice and the FAF threshold test', () => {
    const shape = gnomadGetVariant.output.shape.found.element.shape;

    expect(gnomadGetVariant.enrichment?.notice?.description).toMatch(/subset[^.]*faf95/);
    // #83: the threshold test contrasts faf95 with af, so the tool description carries it.
    expect(gnomadGetVariant.description).toMatch(/faf95[^.]*BA1 or BS1, which raw AF is not/);
    expect(shape.faf95.description).toMatch(/gnomad_r4 or gnomad_r3 subset/);
  });
});

// https://github.com/cyanheads/gnomad-genetics-mcp-server/issues/65
describe('gnomad_get_variant HGVS and LOFTEE fields (#65)', () => {
  const out = (result: Awaited<ReturnType<typeof runToolContract>>) =>
    gnomadGetVariant.output.parse(result.structuredContent);

  it('returns 9-21968220-C-A’s LC call on its consequence transcript and none on the MANE Select, on both surfaces', async () => {
    serveVariant({
      ...minimalVariant('9-21968220-C-A'),
      transcript_consequences: CDKN2A_STOP_GAINED_R4,
      lof_curations: null,
    });

    const result = await runToolContract(gnomadGetVariant, { variants: ['9-21968220-C-A'] });

    const [found] = out(result).found;
    expect(found).toMatchObject({
      transcript_id: 'ENST00000579122',
      hgvsc: 'c.406G>T',
      hgvsp: 'p.Glu136Ter',
      lof: 'LC',
      lof_filter: 'END_TRUNC',
      lof_flags: 'PHYLOCSF_WEAK',
      lof_curations: [],
      primary_transcript: { lof: null, lof_filter: null, lof_flags: null },
    });
    const lines = textOf(result.content).split('\n');
    expect(lines).toContain(
      '**Consequence transcript:** ENST00000579122 | HGVSc c.406G>T | HGVSp p.Glu136Ter | LoF LC | LoF filter END_TRUNC | LoF flags PHYLOCSF_WEAK',
    );
    expect(lines).toContain(
      '**Primary transcript:** ENST00000304494 | MANE Select yes | consequence 3_prime_UTR_variant | HGVSc c.\\*9G>T | HGVSp none | LoF none | LoF filter none | LoF flags none',
    );
    expect(lines).not.toContain('**LoF curations:**');
  });

  it('returns 1-55516888-G-GA’s HC call and its one curation on gnomad_r2_1, on both surfaces', async () => {
    serveVariant({
      ...minimalVariant('1-55516888-G-GA', 'GRCh37'),
      transcript_consequences: PCSK9_FRAMESHIFT_R2_1,
      lof_curations: PCSK9_FRAMESHIFT_R2_1_CURATIONS,
    });

    const result = await runToolContract(gnomadGetVariant, {
      variants: ['1-55516888-G-GA'],
      dataset: 'gnomad_r2_1',
    });

    const [found] = out(result).found;
    expect(found?.lof).toBe('HC');
    expect(found?.lof_curations).toEqual([
      {
        gene_id: 'ENSG00000169174',
        gene_symbol: 'PCSK9',
        verdict: 'Not LoF',
        flags: [
          'Low Relative Mean Pext/Pext Does Not Support Splicing',
          'Minority Of Transcripts',
          'Weak Exon Conservation',
        ],
        project: 'metabolic_conditions_genes',
      },
    ]);
    const lines = textOf(result.content).split('\n');
    expect(lines).toContain(
      '**Consequence transcript:** ENST00000452118 | HGVSc c.547_548insA | HGVSp p.Gly183GlufsTer23 | LoF HC | LoF filter none | LoF flags none',
    );
    const curations = lines.indexOf('**LoF curations:**');
    expect(curations).toBeGreaterThan(-1);
    expect(lines[curations + 1]).toBe(
      '- PCSK9 (ENSG00000169174): Not LoF | project metabolic_conditions_genes | flags Low Relative Mean Pext/Pext Does Not Support Splicing, Minority Of Transcripts, Weak Exon Conservation',
    );
  });

  it('returns 11-2181088-G-T’s canonical primary transcript as LC with its END_TRUNC filter, on both surfaces', async () => {
    serveVariant({
      ...minimalVariant('11-2181088-G-T', 'GRCh37'),
      transcript_consequences: INS_STOP_GAINED_R2_1,
    });

    const result = await runToolContract(gnomadGetVariant, {
      variants: ['11-2181088-G-T'],
      dataset: 'gnomad_r2_1',
    });

    expect(out(result).found[0]?.primary_transcript).toMatchObject({
      transcript_id: 'ENST00000397262',
      lof: 'LC',
      lof_filter: 'END_TRUNC',
      lof_flags: null,
    });
    expect(textOf(result.content).split('\n')).toContain(
      '**Primary transcript:** ENST00000397262 | MANE Select not reported | consequence stop_gained | HGVSc c.327C>A | HGVSp p.Cys109Ter | LoF LC | LoF filter END_TRUNC | LoF flags none',
    );
  });

  // #83: transcript_id names the fields it shares once, rather than each field restating it.
  it('describes the record fields as transcript_id’s, beside primary_transcript', () => {
    const shape = gnomadGetVariant.output.shape.found.element.shape;
    const transcript = shape.transcript_id.description ?? '';
    for (const name of ['hgvsc', 'hgvsp', 'lof', 'lof_filter', 'lof_flags'] as const) {
      expect(transcript).toMatch(new RegExp(`(?<!\\w)${name}(?!\\w)[^.]*also describe`));
    }
    expect(transcript).toMatch(/minor isoform[^.]*primary_transcript/);
    expect(shape.lof_curations.description).toMatch(/empty when gnomAD has none/);
    expect(Object.keys(shape)).not.toContain('is_mane_select');
  });
});

// https://github.com/cyanheads/gnomad-genetics-mcp-server/issues/88
describe('gnomad_get_variant site coverage (#88)', () => {
  const operationOf = (query: string) => /query\s+(\w+)/.exec(query)?.[1];
  const out = (result: Awaited<ReturnType<typeof runToolContract>>) =>
    gnomadGetVariant.output.parse(result.structuredContent);

  it('returns unrounded exome and genome coverage on gnomad_r4 2-165389802-A-AT with zero extra requests and full content[] parity', async () => {
    const requests = fakeVariantCoverage();
    initGnomadService({} as never, {} as never);

    const result = await runToolContract(gnomadGetVariant, {
      variants: ['2-165389802-A-AT'],
      dataset: 'gnomad_r4',
    });

    expect(result.isError).toBeFalsy();
    expect(requests.map((r) => operationOf(r.query))).toEqual(['GnomadVariant']);
    expect(selectedVariantCoverageFields(requests[0]!.query)).toEqual({
      exome: [...COVERAGE_TRACK_FIELDS],
      genome: [...COVERAGE_TRACK_FIELDS],
    });
    const [found] = out(result).found;
    expect(found?.coverage).toEqual({
      exome: {
        mean_depth: 30.435080792451437,
        median_depth: null,
        fraction_over_1: 0.9999849510292812,
        fraction_over_5: 0.9996360885262543,
        fraction_over_10: 0.9986059180761396,
        fraction_over_15: 0.9913714674251348,
        fraction_over_20: 0.9617550930505221,
        fraction_over_25: 0.862512603512977,
        fraction_over_30: 0.6247662279207657,
        fraction_over_50: 0.0016211845728896896,
        fraction_over_100: 0.0008016997128382769,
      },
      genome: {
        mean_depth: 30.718278430169313,
        median_depth: null,
        fraction_over_1: 0.9998745,
        fraction_over_5: 0.9998605,
        fraction_over_10: 0.99969316,
        fraction_over_15: 0.99687594,
        fraction_over_20: 0.9666955,
        fraction_over_25: 0.8509107,
        fraction_over_30: 0.6676662,
        fraction_over_50: 0.0034448132,
        fraction_over_100: 0.000027893224,
      },
    });
    const lines = textOf(result.content).split('\n');
    expect(lines).toContain(
      '**Site coverage (exome):** mean 30.435080792451437 | median Not available | frac ≥1×=0.9999849510292812 5×=0.9996360885262543 10×=0.9986059180761396 15×=0.9913714674251348 20×=0.9617550930505221 25×=0.862512603512977 30×=0.6247662279207657 50×=0.0016211845728896896 100×=0.0008016997128382769',
    );
    expect(lines).toContain(
      '**Site coverage (genome):** mean 30.718278430169313 | median Not available | frac ≥1×=0.9998745 5×=0.9998605 10×=0.99969316 15×=0.99687594 20×=0.9666955 25×=0.8509107 30×=0.6676662 50×=0.0034448132 100×=0.000027893224',
    );
    expect((result.structuredContent as { notice?: string }).notice).toBeUndefined();
  });

  it('renders populated median_depth and unsupported null tracks on gnomad_r3, gnomad_r2_1, and exac without adding a subset coverage notice', async () => {
    fakeVariantCoverage();
    initGnomadService({} as never, {} as never);

    const r3 = await runToolContract(gnomadGetVariant, {
      variants: ['1-55039974-G-T'],
      dataset: 'gnomad_r3',
    });
    const r2Sub = await runToolContract(gnomadGetVariant, {
      variants: ['1-55505647-G-T'],
      dataset: 'gnomad_r2_1_non_cancer',
    });
    const exac = await runToolContract(gnomadGetVariant, {
      variants: ['1-55505647-G-T'],
      dataset: 'exac',
    });

    expect(out(r3).found[0]?.coverage.exome).toBeNull();
    expect(out(r3).found[0]?.coverage.genome?.median_depth).toBe(34);
    expect(textOf(r3.content).split('\n')).toContain('**Site coverage (exome):** Not available');
    expect(textOf(r3.content)).toContain('mean 35.59847702992943 | median 34');

    expect(out(r2Sub).found[0]?.coverage.exome?.median_depth).toBe(91);
    expect(out(r2Sub).found[0]?.coverage.genome?.median_depth).toBe(35);
    expect(out(r2Sub).found[0]?.coverage.genome?.fraction_over_100).toBe(0);
    // Subset coverage does not add a notice on gnomad_get_variant.
    expect((r2Sub.structuredContent as { notice?: string }).notice).toBeUndefined();

    expect(out(exac).found[0]?.coverage.exome?.median_depth).toBe(9);
    expect(out(exac).found[0]?.coverage.genome).toBeNull();
    expect(textOf(exac.content).split('\n')).toContain('**Site coverage (genome):** Not available');
  });

  it('collapses X-38403555-G-A all-null exome coverage to null on both surfaces even when exome callsets carry calls', async () => {
    fakeVariantCoverage();
    initGnomadService({} as never, {} as never);

    const result = await runToolContract(gnomadGetVariant, {
      variants: ['X-38403555-G-A'],
      dataset: 'gnomad_r4',
    });

    const [found] = out(result).found;
    expect(found?.callsets.exome?.ac).toBe(395_059);
    expect(found?.coverage.exome).toBeNull();
    expect(found?.coverage.genome?.mean_depth).toBe(24.483696410141977);
    expect(textOf(result.content).split('\n')).toContain(
      '**Site coverage (exome):** Not available',
    );
  });

  it('selects site coverage inline on rsID and split lookups before gene annotation', async () => {
    const rsidReqs = fakeVariantCoverage();
    initGnomadService({} as never, {} as never);
    const rsidResult = await runToolContract(gnomadGetVariant, {
      variants: ['rs505151'],
      dataset: 'gnomad_r4',
    });

    expect(rsidReqs.map((r) => operationOf(r.query))).toEqual([
      'GnomadVariantByRsid',
      'GnomadClinvar',
      'GnomadGeneFlags',
    ]);
    expect(selectedVariantCoverageFields(rsidReqs[0]!.query)).toEqual({
      exome: [...COVERAGE_TRACK_FIELDS],
      genome: [...COVERAGE_TRACK_FIELDS],
    });
    expect(out(rsidResult).found[0]?.coverage.exome?.mean_depth).toBe(95.23473384527196);
    expect(out(rsidResult).found[0]?.coverage.genome?.mean_depth).toBe(35.78201444869041);

    vi.restoreAllMocks();
    const splitReqs = fakeVariantCoverage({ clinvarFails: true });
    initGnomadService({} as never, {} as never);
    const splitResult = await runToolContract(gnomadGetVariant, {
      variants: ['1-55039974-G-T'],
      dataset: 'gnomad_r4',
    });

    expect(splitReqs.map((r) => operationOf(r.query))).toEqual([
      'GnomadVariant',
      'GnomadVariantOnly',
      'GnomadClinvar',
      'GnomadGeneFlags',
    ]);
    expect(selectedVariantCoverageFields(splitReqs[1]!.query)).toEqual({
      exome: [...COVERAGE_TRACK_FIELDS],
      genome: [...COVERAGE_TRACK_FIELDS],
    });
    expect(out(splitResult).found[0]?.clinvar_unavailable).toBe(true);
    expect(out(splitResult).found[0]?.coverage.exome?.mean_depth).toBe(56.13959972474064);
    expect(out(splitResult).found[0]?.coverage.genome?.mean_depth).toBe(35.59847702992943);
  });
});

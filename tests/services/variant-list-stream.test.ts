/**
 * @fileoverview Unit tests for the incremental GraphQL variant-list stream
 * parser (`src/services/gnomad/variant-list-stream.ts`). Covers chunk splits
 * mid-UTF-8 character, mid-escape, mid-key, and mid-number; `errors` before and
 * after `data`; transient vs non-transient GraphQL errors; `gene_not_found`,
 * `transcript_not_found`, and `mitochondrial_unsupported`; root metadata after
 * `variants`; HTML/truncated/trailing-garbage/schema-invalid replies; and
 * stream read resets and timeouts.
 * @module tests/services/variant-list-stream.test
 */

import { JsonRpcErrorCode, timeout } from '@cyanheads/mcp-ts-core/errors';
import { describe, expect, it } from 'vitest';
import {
  type RawListVariantT,
  streamVariantList,
  type VariantListFeatureMeta,
} from '@/services/gnomad/variant-list-stream.js';

const encoder = new TextEncoder();

function chunkedResponse(chunks: Uint8Array[]): Response {
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk);
        controller.close();
      },
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
}

function splitBytes(text: string, chunkSize: number): Uint8Array[] {
  const bytes = encoder.encode(text);
  const chunks: Uint8Array[] = [];
  for (let i = 0; i < bytes.length; i += chunkSize) {
    chunks.push(bytes.subarray(i, i + chunkSize));
  }
  return chunks;
}

function minimalRawVariant(id: string, overrides: Record<string, unknown> = {}) {
  return {
    variant_id: id,
    consequence: 'missense_variant',
    transcript_id: 'ENST00000302118',
    lof: null,
    flags: [],
    exome: { ac: 1, an: 1000, af: 0.001, homozygote_count: 0, filters: [] },
    genome: null,
    joint: null,
    ...overrides,
  };
}

async function collect(
  response: Response,
  target:
    | { kind: 'gene'; value: string }
    | { kind: 'transcript'; value: string }
    | { kind: 'region'; value: string },
  referenceGenome: 'GRCh38' | 'GRCh37' = 'GRCh38',
): Promise<{ items: RawListVariantT[]; meta: VariantListFeatureMeta | undefined }> {
  let meta: VariantListFeatureMeta | undefined;
  const items: RawListVariantT[] = [];
  for await (const item of streamVariantList(response, target, referenceGenome, (m) => {
    meta = m;
  })) {
    items.push(item);
  }
  return { items, meta };
}

describe('streamVariantList', () => {
  it('streams a full live-ordered gene reply across 1-byte chunks including multi-byte UTF-8 and escaped strings', async () => {
    const payload = JSON.stringify({
      data: {
        gene: {
          chrom: '1',
          gene_id: 'ENSG00000169174',
          symbol: 'PCSK9',
          flags: [],
          canonical_transcript_id: 'ENST00000302118',
          mane_select_transcript: { ensembl_id: 'ENST00000302118' },
          variants: [
            minimalRawVariant('1-55039974-G-T', {
              // Escaped quotes, backslashes, braces/brackets, and 2/3/4-byte UTF-8 chars.
              hgvsp: 'p.Arg46"\\{[}]€🧬Leu',
              flags: ['lcr', 'quote"brace}'],
            }),
            minimalRawVariant('1-55039975-A-C', {
              consequence: null,
              exome: null,
              genome: { ac: 2, an: 500, af: 0.004, homozygote_count: 0, filters: [] },
            }),
          ],
        },
      },
    });

    // 1-byte chunks split every multi-byte UTF-8 sequence, escape pair, key, and number.
    const { items, meta } = await collect(
      chunkedResponse(splitBytes(payload, 1)),
      { kind: 'gene', value: 'PCSK9' },
      'GRCh38',
    );

    expect(meta).toEqual({
      flags: [],
      primary: { id: 'ENST00000302118', kind: 'mane_select' },
      gene: { gene_id: 'ENSG00000169174', gene_symbol: 'PCSK9' },
    });
    expect(items).toHaveLength(2);
    expect(items[0]?.hgvsp).toBe('p.Arg46"\\{[}]€🧬Leu');
    expect(items[0]?.flags).toEqual(['lcr', 'quote"brace}']);
    expect(items[1]?.variant_id).toBe('1-55039975-A-C');
  });

  it('buffers synthetic gene/transcript replies whose root metadata follows variants', async () => {
    const genePayload = `{"data":{"gene":{"variants":[${JSON.stringify(
      minimalRawVariant('1-100-A-T'),
    )}],"chrom":"1","gene_id":"ENSG00000169174","symbol":"PCSK9","canonical_transcript_id":"ENST00000302118","mane_select_transcript":null}}}`;

    const gene = await collect(
      chunkedResponse(splitBytes(genePayload, 13)),
      { kind: 'gene', value: 'PCSK9' },
      'GRCh37',
    );
    expect(gene.meta).toEqual({
      flags: null,
      primary: { id: 'ENST00000302118', kind: 'canonical' },
      gene: { gene_id: 'ENSG00000169174', gene_symbol: 'PCSK9' },
    });
    expect(gene.items.map((v) => v.variant_id)).toEqual(['1-100-A-T']);

    const txPayload = `{"data":{"transcript":{"variants":[${JSON.stringify(
      minimalRawVariant('1-200-G-A'),
    )}],"chrom":"X","gene_id":"ENSG00000102001","gene":{"symbol":"CACNA1F"}}}}`;

    const tx = await collect(
      chunkedResponse(splitBytes(txPayload, 11)),
      { kind: 'transcript', value: 'ENST00000376265' },
      'GRCh38',
    );
    expect(tx.meta).toEqual({
      flags: null,
      primary: null,
      gene: { gene_id: 'ENSG00000102001', gene_symbol: 'CACNA1F' },
    });
    expect(tx.items.map((v) => v.variant_id)).toEqual(['1-200-G-A']);
  });

  it('streams region targets with empty, null, or populated variants', async () => {
    const populated = await collect(
      chunkedResponse(
        splitBytes(
          JSON.stringify({
            data: {
              region: {
                variants: [
                  minimalRawVariant('1-55039974-G-T', {
                    gene_id: 'ENSG00000169174',
                    gene_symbol: 'PCSK9',
                  }),
                ],
              },
            },
          }),
          17,
        ),
      ),
      { kind: 'region', value: '1-55039974-55039974' },
    );
    expect(populated.meta).toEqual({ primary: null, gene: null });
    expect(populated.items).toHaveLength(1);

    const nullVariants = await collect(new Response('{"data":{"region":{"variants":null}}}'), {
      kind: 'region',
      value: '1-1-2',
    });
    expect(nullVariants.items).toEqual([]);

    const nullRegion = await collect(new Response('{"data":{"region":null}}'), {
      kind: 'region',
      value: '1-1-2',
    });
    expect(nullRegion.items).toEqual([]);
  });

  it.each(['before', 'after'] as const)(
    'raises retryable upstream_unavailable for transient GraphQL errors %s data',
    async (position) => {
      const body =
        position === 'before'
          ? '{"errors":[{"message":"Service overloaded"}],"data":{"gene":null}}'
          : `{"data":{"gene":{"chrom":"1","gene_id":"ENSG1","symbol":"PCSK9","canonical_transcript_id":null,"mane_select_transcript":null,"variants":[${JSON.stringify(
              minimalRawVariant('1-1-A-T'),
            )}]}},"errors":[{"message":"Request timed out"}]}`;

      await expect(
        collect(chunkedResponse(splitBytes(body, 19)), { kind: 'gene', value: 'PCSK9' }),
      ).rejects.toMatchObject({
        code: JsonRpcErrorCode.ServiceUnavailable,
        data: { reason: 'upstream_unavailable', retryable: true },
      });
    },
  );

  it.each(['before', 'after'] as const)(
    'raises non-retryable graphql_error for deterministic GraphQL errors %s data',
    async (position) => {
      const body =
        position === 'before'
          ? '{"errors":[{"message":"Syntax Error: Expected Name"}],"data":null}'
          : '{"data":{"region":{"variants":[]}},"errors":[{"message":"Query complexity exceeded"}]}';

      await expect(
        collect(chunkedResponse(splitBytes(body, 15)), { kind: 'region', value: '1-1-2' }),
      ).rejects.toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        data: { reason: 'graphql_error', retryable: false },
      });
    },
  );

  it('raises gene_not_found / transcript_not_found when root is null beside not-found error, and graphql_error when data is null', async () => {
    await expect(
      collect(
        new Response('{"errors":[{"message":"Gene not found"}],"data":{"gene":null}}'),
        { kind: 'gene', value: 'NOPE' },
        'GRCh38',
      ),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      message: expect.stringContaining('GRCh38'),
      data: { reason: 'gene_not_found', retryable: false },
    });

    await expect(
      collect(
        new Response('{"data":{"transcript":null},"errors":[{"message":"Transcript not found"}]}'),
        { kind: 'transcript', value: 'ENST00000000000' },
        'GRCh37',
      ),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      message: expect.stringContaining('GRCh37'),
      data: { reason: 'transcript_not_found', retryable: false },
    });

    await expect(
      collect(new Response('{"errors":[{"message":"Gene not found"}],"data":null}'), {
        kind: 'gene',
        value: 'NOPE',
      }),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'graphql_error', retryable: false },
    });
  });

  it('prioritizes transient errors after data over a null gene root', async () => {
    await expect(
      collect(
        new Response('{"data":{"gene":null},"errors":[{"message":"Service overloaded"}]}'),
        { kind: 'gene', value: 'PCSK9' },
        'GRCh38',
      ),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: { reason: 'upstream_unavailable', retryable: true },
    });
  });

  it.each([
    [
      'chrom before variants',
      `{"data":{"gene":{"chrom":"M","gene_id":"ENSG00000198804","symbol":"MT-CO1","canonical_transcript_id":null,"mane_select_transcript":null,"variants":[${JSON.stringify(
        minimalRawVariant('M-1-A-T'),
      )}]}}}`,
    ],
    [
      'chrom after variants',
      `{"data":{"gene":{"variants":[${JSON.stringify(minimalRawVariant('M-1-A-T'))}],"chrom":"MT"}}}`,
    ],
  ])('rejects mitochondrial gene (%s) without yielding any rows', async (_label, body) => {
    const yielded: RawListVariantT[] = [];
    await expect(
      (async () => {
        for await (const item of streamVariantList(
          chunkedResponse(splitBytes(body, 23)),
          { kind: 'gene', value: 'MT-CO1' },
          'GRCh38',
          () => {},
        )) {
          yielded.push(item);
        }
      })(),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'mitochondrial_unsupported', retryable: false },
    });
    expect(yielded).toEqual([]);
  });

  it.each([
    ['HTML body', '<!doctype html><html><body>502 Bad Gateway</body></html>'],
    ['empty body', ''],
    ['whitespace body', '   \n\t  '],
    ['top-level array', '[]'],
    ['truncated object', '{"data":{"region":{"variants":[{"variant_id":"1-1-A-T"'],
    ['truncated primitive', '{"data":nul'],
    ['trailing garbage', '{"data":{"region":{"variants":[]}}} trailing'],
    [
      'trailing comma in variants',
      `{"data":{"region":{"variants":[${JSON.stringify(minimalRawVariant('1-1-A-T'))},]}}}`,
    ],
    ['trailing comma in object', '{"data":{"region":{"variants":[],}}}'],
    ['missing data', '{}'],
    ['non-object data', '{"data":123}'],
    ['invalid variants type', '{"data":{"region":{"variants":"not-array"}}}'],
    ['invalid variant item schema', '{"data":{"region":{"variants":[{"variant_id":123}]}}}'],
    ['invalid errors schema', '{"errors":"oops","data":{"region":{"variants":[]}}}'],
  ])('rejects %s as invalid_upstream_response', async (_label, body) => {
    await expect(
      collect(chunkedResponse(splitBytes(body, 7)), { kind: 'region', value: '1-1-2' }),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: { reason: 'invalid_upstream_response', retryable: true },
    });
  });

  it('rejects missing chrom on gene or transcript as invalid_upstream_response', async () => {
    await expect(
      collect(chunkedResponse(splitBytes('{"data":{"gene":{"variants":[]}}}', 7)), {
        kind: 'gene',
        value: 'PCSK9',
      }),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: { reason: 'invalid_upstream_response', retryable: true },
    });
    await expect(
      collect(chunkedResponse(splitBytes('{"data":{"transcript":{"variants":[]}}}', 7)), {
        kind: 'transcript',
        value: 'ENST00000302118',
      }),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: { reason: 'invalid_upstream_response', retryable: true },
    });
  });

  it('rejects missing variants key on non-null gene, transcript, or region root while accepting variants: null or []', async () => {
    for (const [target, body] of [
      [
        { kind: 'gene' as const, value: 'PCSK9' },
        '{"data":{"gene":{"chrom":"1","gene_id":"ENSG00000169174","symbol":"PCSK9"}}}',
      ],
      [
        { kind: 'transcript' as const, value: 'ENST00000302118' },
        '{"data":{"transcript":{"chrom":"1","gene_id":"ENSG00000169174","gene":{"symbol":"PCSK9"}}}}',
      ],
      [{ kind: 'region' as const, value: '1-1-2' }, '{"data":{"region":{}}}'],
    ] as const) {
      await expect(collect(chunkedResponse(splitBytes(body, 7)), target)).rejects.toMatchObject({
        code: JsonRpcErrorCode.ServiceUnavailable,
        data: { reason: 'invalid_upstream_response', retryable: true },
      });
    }

    for (const [target, body] of [
      [
        { kind: 'gene' as const, value: 'PCSK9' },
        '{"data":{"gene":{"chrom":"1","gene_id":"ENSG00000169174","symbol":"PCSK9","variants":null}}}',
      ],
      [
        { kind: 'transcript' as const, value: 'ENST00000302118' },
        '{"data":{"transcript":{"chrom":"1","gene_id":"ENSG00000169174","gene":{"symbol":"PCSK9"},"variants":null}}}',
      ],
      [{ kind: 'region' as const, value: '1-1-2' }, '{"data":{"region":{"variants":null}}}'],
      [{ kind: 'region' as const, value: '1-1-2' }, '{"data":{"region":{"variants":[]}}}'],
    ] as const) {
      const result = await collect(chunkedResponse(splitBytes(body, 7)), target);
      expect(result.items).toEqual([]);
    }
  });

  it('rejects a null response.body as invalid_upstream_response', async () => {
    await expect(
      collect(new Response(null), { kind: 'region', value: '1-1-2' }),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: { reason: 'invalid_upstream_response', retryable: true },
    });
  });

  it('classifies mid-stream resets as upstream_unavailable and framework Timeouts as upstream_timeout', async () => {
    const resetResponse = new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode('{"data":{"region":{"variants":['));
          controller.error(new TypeError('connection reset by peer'));
        },
      }),
    );
    await expect(collect(resetResponse, { kind: 'region', value: '1-1-2' })).rejects.toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: { reason: 'upstream_unavailable', retryable: true },
    });

    const timeoutResponse = new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode('{"data":{"region":{"variants":['));
          controller.error(timeout('fetch POST timed out.', { errorSource: 'FetchTimeout' }));
        },
      }),
    );
    await expect(
      collect(timeoutResponse, { kind: 'region', value: '1-1-2' }),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.Timeout,
      data: { reason: 'upstream_timeout', retryable: true },
    });
  });
});

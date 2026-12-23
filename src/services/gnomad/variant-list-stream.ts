/**
 * @fileoverview Incremental UTF-8 JSON stream parser for gnomAD GraphQL variant
 * list replies (`gene`, `transcript`, and `region` targets). Reads `response.body`
 * chunk by chunk so large targets (e.g. TTN with 112k variants / 85.6 MB JSON)
 * never materialize the full reply string or clone the whole variant array in
 * memory: only the small envelope/root metadata outside `variants` is buffered,
 * and each variant object is parsed and validated one at a time.
 * @module services/gnomad/variant-list-stream
 */

import { z } from '@cyanheads/mcp-ts-core';
import { McpError, notFound, validationError } from '@cyanheads/mcp-ts-core/errors';
import {
  invalidUpstreamResponse,
  sanitizeUpstreamError,
  upstreamUnavailable,
} from '@/services/upstream-error.js';
import type { ConsequenceTranscript, GenomeTarget, ReferenceGenome } from './types.js';

const GRAPHQL_ERROR_PREFIX = 'gnomAD GraphQL error: ';
const TRANSIENT_GRAPHQL_MESSAGE =
  /request timed out|service overloaded|rate.?limit|too many requests/i;
const NOT_FOUND_MESSAGE = /\bnot found\b/i;
const MITOCHONDRIAL_CHROMOSOMES: ReadonlySet<string> = new Set(['M', 'MT']);

const RawListFilters = z.array(z.string()).nullish();
const RawListFaf95 = z
  .object({ popmax: z.number().nullable(), popmax_population: z.string().nullable() })
  .nullish();
const RawListFafmax = z
  .object({ faf95_max: z.number().nullable(), faf95_max_gen_anc: z.string().nullable() })
  .nullish();
const RawListPopulation = z.object({
  id: z.string(),
  ac: z.number().nullable(),
  an: z.number().nullable(),
});

const RawListSeqData = z
  .object({
    ac: z.number().nullable(),
    an: z.number().nullable(),
    af: z.number().nullable(),
    homozygote_count: z.number().nullable(),
    hemizygote_count: z.number().nullish(),
    filters: RawListFilters,
    faf95: RawListFaf95,
    fafmax: RawListFafmax,
    populations: z.array(RawListPopulation).nullish(),
  })
  .nullable();

/** One element of `data.{gene|transcript|region}.variants`, validated per item. */
const RawListVariant = z.object({
  variant_id: z.string(),
  gene_id: z.string().nullish(),
  gene_symbol: z.string().nullish(),
  consequence: z.string().nullable(),
  transcript_id: z.string().nullish(),
  lof: z.string().nullish(),
  hgvsc: z.string().nullish(),
  hgvsp: z.string().nullish(),
  lof_filter: z.string().nullish(),
  lof_flags: z.string().nullish(),
  rsids: z.array(z.string()).nullish(),
  flags: z.array(z.string()).nullable(),
  exome: RawListSeqData,
  genome: RawListSeqData,
  joint: RawListSeqData.unwrap().omit({ af: true, filters: true, faf95: true }).nullish(),
});

export type RawListVariantT = z.infer<typeof RawListVariant>;

const GraphqlErrorsSchema = z.array(z.object({ message: z.string() }));

const RawGeneMetadata = z.object({
  chrom: z.string(),
  gene_id: z.string().nullish(),
  symbol: z.string().nullish(),
  canonical_transcript_id: z.string().nullish(),
  mane_select_transcript: z.object({ ensembl_id: z.string() }).nullish(),
});

const RawTranscriptMetadata = z.object({
  chrom: z.string(),
  gene_id: z.string().nullish(),
  gene: z.object({ symbol: z.string() }).nullish(),
});

/** Root-level gene/transcript metadata shared by every normalized row of a target. */
export interface VariantListFeatureMeta {
  gene: { gene_id: string | null; gene_symbol: string | null } | null;
  primary: { id: string; kind: Exclude<ConsequenceTranscript, 'other'> } | null;
}

/** Root metadata keys live gnomAD emits before `variants` on gene and transcript queries. */
const GENE_META_KEYS = [
  'chrom',
  'gene_id',
  'symbol',
  'canonical_transcript_id',
  'mane_select_transcript',
] as const;
const TRANSCRIPT_META_KEYS = ['chrom', 'gene_id', 'gene'] as const;

type ContainerLevel = 'top' | 'data' | 'root';
type CaptureMode = 'none' | 'key' | 'string' | 'composite' | 'primitive';
type ScannerState =
  | 'start'
  | 'obj_first_key_or_end'
  | 'obj_next_key'
  | 'obj_colon'
  | 'obj_value'
  | 'obj_comma_or_end'
  | 'arr_first_item_or_end'
  | 'arr_next_item'
  | 'arr_comma_or_end'
  | 'end';

function isWhitespace(ch: number): boolean {
  return ch === 32 || ch === 9 || ch === 10 || ch === 13;
}

function isPrimitiveDelimiter(ch: number): boolean {
  return (
    isWhitespace(ch) ||
    ch === 44 || // ,
    ch === 125 || // }
    ch === 93 || // ]
    ch === 58 || // :
    ch === 123 || // {
    ch === 91 || // [
    ch === 34 // "
  );
}

function mitochondrialUnsupported(target: GenomeTarget): McpError {
  const subject = `${target.kind === 'transcript' ? 'Transcript' : 'Gene'} "${target.value}"`;
  return validationError(
    `${subject} is on the mitochondrial chromosome. gnomAD models mitochondrial variants and coverage separately (heteroplasmy rather than genotype counts), and this server serves nuclear chromosomes 1–22, X, and Y only.`,
    { reason: 'mitochondrial_unsupported', retryable: false },
  );
}

function resolveFeatureMeta(
  targetKind: GenomeTarget['kind'],
  rootMeta: Record<string, unknown>,
): { chrom?: string; meta: VariantListFeatureMeta } {
  if (targetKind === 'region') {
    return { meta: { primary: null, gene: null } };
  }
  if (targetKind === 'gene') {
    const parsed = RawGeneMetadata.parse(rootMeta);
    const primary = parsed.mane_select_transcript
      ? { id: parsed.mane_select_transcript.ensembl_id, kind: 'mane_select' as const }
      : parsed.canonical_transcript_id
        ? { id: parsed.canonical_transcript_id, kind: 'canonical' as const }
        : null;
    return {
      chrom: parsed.chrom,
      meta: {
        primary,
        gene: { gene_id: parsed.gene_id ?? null, gene_symbol: parsed.symbol ?? null },
      },
    };
  }
  const parsed = RawTranscriptMetadata.parse(rootMeta);
  return {
    chrom: parsed.chrom,
    meta: {
      primary: null,
      gene: { gene_id: parsed.gene_id ?? null, gene_symbol: parsed.gene?.symbol ?? null },
    },
  };
}

function parseJsonValue(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch (err) {
    invalidUpstreamResponse(err, 'gnomAD');
  }
}

function judgeGraphqlErrors(errors: { message: string }[], hasData: boolean): void {
  if (errors.length === 0) return;
  const message = errors.map((e) => e.message).join('; ');
  if (errors.some((e) => TRANSIENT_GRAPHQL_MESSAGE.test(e.message))) {
    upstreamUnavailable(new Error(`${GRAPHQL_ERROR_PREFIX}${message}`), 'gnomAD');
  }
  const allNotFound = errors.every((e) => NOT_FOUND_MESSAGE.test(e.message));
  if (!allNotFound || !hasData) {
    throw validationError(`${GRAPHQL_ERROR_PREFIX}${message}`, {
      reason: 'graphql_error',
      retryable: false,
    });
  }
}

/**
 * Linear-time incremental scanner for gnomAD's GraphQL variant-list envelope.
 * Processes decoded UTF-8 text chunks synchronously and returns any variants
 * ready to yield from each chunk while keeping envelope/root metadata small.
 */
class VariantListScanner {
  private state: ScannerState = 'start';
  private level: ContainerLevel = 'top';
  private currentKey = '';
  private captureMode: CaptureMode = 'none';
  private captureTarget: 'key' | 'value' | 'variant' = 'key';
  private captureParts: string[] = [];
  private captureDepth = 0;
  private inString = false;
  private escaped = false;

  private errors: { message: string }[] | undefined;
  private dataSeen = false;
  private dataIsNull = false;
  private dataIsObject = false;
  private rootSeen = false;
  private rootIsNull = false;
  private variantsSeen = false;
  private readonly rootMeta: Record<string, unknown> = Object.create(null);
  private metaResolved = false;
  private isMitochondrial = false;
  private bufferingVariants = false;
  private bufferedVariants: RawListVariantT[] = [];
  private emittedMeta = false;
  private readonly target: GenomeTarget;
  private readonly referenceGenome: ReferenceGenome;
  private readonly onMeta: (meta: VariantListFeatureMeta) => void;

  constructor(
    target: GenomeTarget,
    referenceGenome: ReferenceGenome,
    onMeta: (meta: VariantListFeatureMeta) => void,
  ) {
    this.target = target;
    this.referenceGenome = referenceGenome;
    this.onMeta = onMeta;
  }

  /** Feed one decoded text chunk and return variants ready to yield. */
  feed(chunk: string): RawListVariantT[] {
    const out: RawListVariantT[] = [];
    const len = chunk.length;
    let i = 0;
    let sliceStart = 0;

    while (i < len) {
      if (this.captureMode !== 'none') {
        if (this.captureMode === 'key' || this.captureMode === 'string') {
          let closed = false;
          while (i < len) {
            const ch = chunk.charCodeAt(i);
            i += 1;
            if (this.escaped) {
              this.escaped = false;
            } else if (ch === 92) {
              this.escaped = true;
            } else if (ch === 34) {
              closed = true;
              break;
            }
          }
          if (!closed) {
            if (sliceStart < len) this.captureParts.push(chunk.slice(sliceStart));
            return out;
          }
          const raw = this.finishCapture(chunk, sliceStart, i);
          this.onCaptured(raw, out);
          continue;
        }

        if (this.captureMode === 'composite') {
          let closed = false;
          while (i < len) {
            const ch = chunk.charCodeAt(i);
            i += 1;
            if (this.inString) {
              if (this.escaped) {
                this.escaped = false;
              } else if (ch === 92) {
                this.escaped = true;
              } else if (ch === 34) {
                this.inString = false;
              }
            } else if (ch === 34) {
              this.inString = true;
            } else if (ch === 123 || ch === 91) {
              this.captureDepth += 1;
            } else if (ch === 125 || ch === 93) {
              this.captureDepth -= 1;
              if (this.captureDepth === 0) {
                closed = true;
                break;
              }
            }
          }
          if (!closed) {
            if (sliceStart < len) this.captureParts.push(chunk.slice(sliceStart));
            return out;
          }
          const raw = this.finishCapture(chunk, sliceStart, i);
          this.onCaptured(raw, out);
          continue;
        }

        // captureMode === 'primitive'
        let ended = false;
        while (i < len) {
          if (isPrimitiveDelimiter(chunk.charCodeAt(i))) {
            ended = true;
            break;
          }
          i += 1;
        }
        if (!ended) {
          if (sliceStart < len) this.captureParts.push(chunk.slice(sliceStart));
          return out;
        }
        const raw = this.finishCapture(chunk, sliceStart, i);
        this.onCaptured(raw, out);
        continue;
      }

      // Skip JSON whitespace between structural tokens.
      const ch = chunk.charCodeAt(i);
      if (isWhitespace(ch)) {
        i += 1;
        continue;
      }

      switch (this.state) {
        case 'start':
          if (ch !== 123) {
            invalidUpstreamResponse(
              new Error('gnomAD returned a non-object JSON or HTML response.'),
              'gnomAD',
            );
          }
          this.level = 'top';
          this.state = 'obj_first_key_or_end';
          i += 1;
          break;

        case 'obj_first_key_or_end':
          if (ch === 125) {
            i += 1;
            this.closeObject(out);
            break;
          }
          if (ch !== 34) {
            invalidUpstreamResponse(new Error('Expected JSON object key.'), 'gnomAD');
          }
          this.beginCapture('key', 'key');
          sliceStart = i;
          i += 1;
          break;

        case 'obj_next_key':
          if (ch !== 34) {
            invalidUpstreamResponse(new Error('Expected JSON object key after comma.'), 'gnomAD');
          }
          this.beginCapture('key', 'key');
          sliceStart = i;
          i += 1;
          break;

        case 'obj_colon':
          if (ch !== 58) {
            invalidUpstreamResponse(new Error('Expected ":" after JSON key.'), 'gnomAD');
          }
          this.state = 'obj_value';
          i += 1;
          break;

        case 'obj_value':
          if (this.level === 'top' && this.currentKey === 'data' && ch === 123) {
            if (this.dataSeen) {
              invalidUpstreamResponse(
                new Error('Duplicate "data" key in GraphQL reply.'),
                'gnomAD',
              );
            }
            this.dataSeen = true;
            this.dataIsObject = true;
            this.level = 'data';
            this.state = 'obj_first_key_or_end';
            i += 1;
            break;
          }
          if (this.level === 'data' && this.currentKey === this.target.kind && ch === 123) {
            if (this.rootSeen) {
              invalidUpstreamResponse(
                new Error(`Duplicate "${this.target.kind}" key in GraphQL data.`),
                'gnomAD',
              );
            }
            this.rootSeen = true;
            this.level = 'root';
            this.state = 'obj_first_key_or_end';
            i += 1;
            break;
          }
          if (this.level === 'root' && this.currentKey === 'variants' && ch === 91) {
            if (this.variantsSeen) {
              invalidUpstreamResponse(new Error('Duplicate "variants" key in root.'), 'gnomAD');
            }
            this.variantsSeen = true;
            this.prepareForVariants();
            this.state = 'arr_first_item_or_end';
            i += 1;
            break;
          }
          sliceStart = i;
          this.beginValueCapture('value', ch);
          i += 1;
          break;

        case 'obj_comma_or_end':
          if (ch === 44) {
            this.state = 'obj_next_key';
            i += 1;
            break;
          }
          if (ch === 125) {
            i += 1;
            this.closeObject(out);
            break;
          }
          invalidUpstreamResponse(new Error('Expected "," or "}" in JSON object.'), 'gnomAD');
          break;

        case 'arr_first_item_or_end':
          if (ch === 93) {
            this.state = 'obj_comma_or_end';
            i += 1;
            break;
          }
          sliceStart = i;
          this.beginValueCapture('variant', ch);
          i += 1;
          break;

        case 'arr_next_item':
          if (ch === 93) {
            invalidUpstreamResponse(new Error('Trailing comma in variants array.'), 'gnomAD');
          }
          sliceStart = i;
          this.beginValueCapture('variant', ch);
          i += 1;
          break;

        case 'arr_comma_or_end':
          if (ch === 44) {
            this.state = 'arr_next_item';
            i += 1;
            break;
          }
          if (ch === 93) {
            this.state = 'obj_comma_or_end';
            i += 1;
            break;
          }
          invalidUpstreamResponse(new Error('Expected "," or "]" in variants array.'), 'gnomAD');
          break;

        case 'end':
          invalidUpstreamResponse(new Error('Trailing data after JSON root object.'), 'gnomAD');
      }
    }

    if (this.captureMode !== 'none' && sliceStart < len) {
      this.captureParts.push(chunk.slice(sliceStart));
    }

    return out;
  }

  /** Validate EOF, GraphQL errors, feature presence, and mitochondrial guard. */
  finish(): void {
    if (this.state !== 'end' || this.captureMode !== 'none') {
      invalidUpstreamResponse(new Error('Truncated JSON response from gnomAD.'), 'gnomAD');
    }
    if (this.errors?.length) {
      judgeGraphqlErrors(this.errors, this.dataSeen && !this.dataIsNull);
    }
    if (!this.dataSeen || !this.dataIsObject) {
      invalidUpstreamResponse(new Error('gnomAD GraphQL reply carried no data object.'), 'gnomAD');
    }
    if (this.rootIsNull && this.target.kind !== 'region') {
      throw notFound(
        `${this.target.kind === 'gene' ? 'Gene' : 'Transcript'} "${this.target.value}" not found in ${this.referenceGenome}.`,
        { reason: `${this.target.kind}_not_found`, retryable: false },
      );
    }
    if (this.rootSeen && !this.rootIsNull && !this.variantsSeen) {
      invalidUpstreamResponse(
        new Error(`gnomAD "${this.target.kind}" root omitted the "variants" field.`),
        'gnomAD',
      );
    }
    if (this.isMitochondrial) {
      throw mitochondrialUnsupported(this.target);
    }
    if (!this.emittedMeta) {
      this.emittedMeta = true;
      this.onMeta({ primary: null, gene: null });
    }
  }

  private beginCapture(mode: CaptureMode, target: 'key' | 'value' | 'variant'): void {
    this.captureMode = mode;
    this.captureTarget = target;
    this.captureParts.length = 0;
    this.captureDepth = mode === 'composite' ? 1 : 0;
    this.inString = false;
    this.escaped = false;
  }

  private beginValueCapture(target: 'value' | 'variant', ch: number): void {
    if (ch === 123 || ch === 91) {
      this.beginCapture('composite', target);
    } else if (ch === 34) {
      this.beginCapture('string', target);
    } else if (ch === 125 || ch === 93 || ch === 44 || ch === 58) {
      invalidUpstreamResponse(new Error('Unexpected JSON token where value expected.'), 'gnomAD');
    } else {
      this.beginCapture('primitive', target);
    }
  }

  private finishCapture(chunk: string, sliceStart: number, end: number): string {
    this.captureMode = 'none';
    if (this.captureParts.length === 0) {
      return chunk.slice(sliceStart, end);
    }
    if (end > sliceStart) this.captureParts.push(chunk.slice(sliceStart, end));
    const joined = this.captureParts.join('');
    this.captureParts.length = 0;
    return joined;
  }

  private onCaptured(raw: string, out: RawListVariantT[]): void {
    const value = parseJsonValue(raw);
    if (this.captureTarget === 'key') {
      if (typeof value !== 'string') {
        invalidUpstreamResponse(new Error('Non-string JSON object key.'), 'gnomAD');
      }
      this.currentKey = value;
      this.state = 'obj_colon';
      return;
    }

    if (this.captureTarget === 'variant') {
      this.state = 'arr_comma_or_end';
      if (this.isMitochondrial) return;
      let parsed: RawListVariantT;
      try {
        parsed = RawListVariant.parse(value);
      } catch (err) {
        invalidUpstreamResponse(err, 'gnomAD');
      }
      if (this.bufferingVariants) {
        this.bufferedVariants.push(parsed);
      } else {
        out.push(parsed);
      }
      return;
    }

    // captureTarget === 'value'
    this.state = 'obj_comma_or_end';
    if (this.level === 'top') {
      if (this.currentKey === 'errors') {
        if (value === null) return;
        let parsedErrors: { message: string }[];
        try {
          parsedErrors = GraphqlErrorsSchema.parse(value);
        } catch (err) {
          invalidUpstreamResponse(err, 'gnomAD');
        }
        this.errors = parsedErrors;
        // Fail fast on transient or fatal GraphQL errors that precede `data`;
        // all-not-found errors wait for `finish()` to confirm `data` is non-null.
        judgeGraphqlErrors(parsedErrors, true);
      } else if (this.currentKey === 'data') {
        if (this.dataSeen) {
          invalidUpstreamResponse(new Error('Duplicate "data" key in GraphQL reply.'), 'gnomAD');
        }
        this.dataSeen = true;
        if (value === null) {
          this.dataIsNull = true;
        }
        // Any non-null non-object `data` (array, primitive) leaves dataIsObject=false and fails in finish().
      }
      return;
    }

    if (this.level === 'data') {
      if (this.currentKey === this.target.kind) {
        if (this.rootSeen) {
          invalidUpstreamResponse(
            new Error(`Duplicate "${this.target.kind}" key in GraphQL data.`),
            'gnomAD',
          );
        }
        this.rootSeen = true;
        if (value === null) {
          this.rootIsNull = true;
        } else {
          invalidUpstreamResponse(
            new Error(`Expected object or null for "${this.target.kind}" in GraphQL data.`),
            'gnomAD',
          );
        }
      }
      return;
    }

    // level === 'root'
    if (this.currentKey === 'variants') {
      if (this.variantsSeen) {
        invalidUpstreamResponse(new Error('Duplicate "variants" key in root.'), 'gnomAD');
      }
      this.variantsSeen = true;
      if (value !== null) {
        invalidUpstreamResponse(new Error('Expected array or null for "variants".'), 'gnomAD');
      }
      return;
    }
    this.rootMeta[this.currentKey] = value;
  }

  private hasCompleteRootMeta(): boolean {
    if (this.target.kind === 'region') return true;
    const expected = this.target.kind === 'gene' ? GENE_META_KEYS : TRANSCRIPT_META_KEYS;
    return expected.every((key) => Object.hasOwn(this.rootMeta, key));
  }

  private prepareForVariants(): void {
    if (this.hasCompleteRootMeta()) {
      this.finalizeRootMeta();
      this.bufferingVariants = false;
    } else {
      // Synthetic fixture with partial or post-variants metadata: buffer until root closes.
      this.bufferingVariants = true;
    }
  }

  private finalizeRootMeta(): void {
    if (this.metaResolved) return;
    this.metaResolved = true;
    let resolved: { chrom?: string; meta: VariantListFeatureMeta };
    try {
      resolved = resolveFeatureMeta(this.target.kind, this.rootMeta);
    } catch (err) {
      invalidUpstreamResponse(err, 'gnomAD');
    }
    if (resolved.chrom !== undefined && MITOCHONDRIAL_CHROMOSOMES.has(resolved.chrom)) {
      this.isMitochondrial = true;
      return;
    }
    this.emittedMeta = true;
    this.onMeta(resolved.meta);
  }

  private closeObject(out: RawListVariantT[]): void {
    if (this.level === 'root') {
      if (!this.metaResolved) {
        this.finalizeRootMeta();
      }
      if (!this.isMitochondrial && this.bufferedVariants.length > 0) {
        for (const variant of this.bufferedVariants) out.push(variant);
      }
      this.bufferedVariants = [];
      this.bufferingVariants = false;
      this.level = 'data';
      this.state = 'obj_comma_or_end';
      return;
    }
    if (this.level === 'data') {
      this.level = 'top';
      this.state = 'obj_comma_or_end';
      return;
    }
    // level === 'top'
    this.state = 'end';
  }
}

/**
 * Stream and validate variants from a 2xx gnomAD GraphQL variant-list response.
 * Invokes `onMeta` once with the target's root metadata before yielding the
 * first variant (or before completing on an empty list). Preserves every
 * upstream error classification: stream resets/timeouts match `readUpstreamText`,
 * GraphQL `errors` before or after `data` trigger retry or `graphql_error`, null
 * gene/transcript roots raise `gene_not_found`/`transcript_not_found`, and
 * mitochondrial targets raise `mitochondrial_unsupported` without yielding rows.
 */
export async function* streamVariantList(
  response: Response,
  target: GenomeTarget,
  referenceGenome: ReferenceGenome,
  onMeta: (meta: VariantListFeatureMeta) => void,
): AsyncGenerator<RawListVariantT> {
  if (!response.body) {
    invalidUpstreamResponse(new Error('gnomAD returned an empty response body.'), 'gnomAD');
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: false });
  const scanner = new VariantListScanner(target, referenceGenome, onMeta);
  let done = false;
  try {
    while (true) {
      let read: Awaited<ReturnType<typeof reader.read>>;
      try {
        read = await reader.read();
      } catch (err) {
        if (err instanceof McpError) sanitizeUpstreamError(err, 'gnomAD');
        upstreamUnavailable(err, 'gnomAD');
      }
      if (read.done) {
        done = true;
        break;
      }
      const text = decoder.decode(read.value, { stream: true });
      if (text.length === 0) continue;
      const items = scanner.feed(text);
      for (const item of items) yield item;
    }
    const tail = decoder.decode();
    if (tail.length > 0) {
      const items = scanner.feed(tail);
      for (const item of items) yield item;
    }
    scanner.finish();
  } finally {
    if (!done) {
      await reader.cancel().catch(() => {});
    }
    reader.releaseLock();
  }
}

/**
 * @fileoverview Resolve alternate spellings and callability without substituting an allele.
 * @module services/gnomad/absent-variants
 */
import { type Context, z } from '@cyanheads/mcp-ts-core';
import { UPSTREAM_CALL_BUDGET_MS } from '@/services/upstream-deadline.js';
import { optionalLookup } from './gene-annotations.js';
import {
  type DatasetContext,
  type GnomadService,
  normalizeVariantTrackCoverage,
  RawCoverage,
} from './gnomad-service.js';
import { COVERAGE_SELECTION } from './queries.js';
import type { VariantRecord } from './types.js';

/** Keep the coverage interval at one base even for long REF sequences. */
const query = `
query GnomadAbsent($chrom: String!, $pos: Int!, $start: Int!, $stop: Int!, $dataset: DatasetId!, $variantDataset: DatasetId!, $referenceGenome: ReferenceGenomeId!, $lookForAlleles: Boolean!) {
  region(chrom: $chrom, start: $pos, stop: $pos, reference_genome: $referenceGenome) { ${COVERAGE_SELECTION} }
  nearby: region(chrom: $chrom, start: $start, stop: $stop, reference_genome: $referenceGenome) @include(if: $lookForAlleles) {
    variants(dataset: $variantDataset) { variant_id }
  }
}`;
const response = z.object({
  region: z.object({ coverage: RawCoverage }).nullable(),
  nearby: z.object({ variants: z.array(z.object({ variant_id: z.string() })) }).nullish(),
});

type Miss = {
  reason:
    | 'variant_not_found'
    | 'variant_not_found_other_build'
    | 'variant_not_normalized'
    | 'rsid_not_found';
  candidates?: string[];
  coverage?: VariantRecord['coverage'];
};

function allele(id: string) {
  const [chrom, position, ref, alt] = id.split('-');
  if (
    !chrom ||
    !position ||
    !ref ||
    !alt ||
    !/^\d+$/.test(position) ||
    !/^[ACGT]+$/.test(ref) ||
    !/^[ACGT]+$/.test(alt)
  )
    return;
  const pos = Number(position);
  if (!Number.isSafeInteger(pos) || pos < 1) return;
  return { chrom, pos, ref, alt, end: pos + ref.length };
}
type Allele = NonNullable<ReturnType<typeof allele>>;

/**
 * Compare the two resulting sequences on the union of their REF spans. REF
 * overlaps must agree. A repeat can bridge a gap only where nearby records
 * supply every intervening base, even if the two alleles look identical.
 */
function equivalentIds(id: string, input: Allele, rows: readonly { variant_id: string }[]) {
  const bases = new Map<number, string>();
  const candidates = new Map<string, Allele>();
  const lengthChange = input.alt.length - input.ref.length;
  for (const { variant_id } of rows) {
    const other = allele(variant_id);
    if (!other || other.chrom !== input.chrom) continue;
    for (let i = 0; i < other.ref.length; i++) {
      const p = other.pos + i;
      const prior = bases.get(p);
      const base = other.ref.charAt(i);
      bases.set(p, prior === undefined || prior === base ? base : '?');
    }
    if (variant_id !== id && other.alt.length - other.ref.length === lengthChange)
      candidates.set(variant_id, other);
  }
  for (let i = 0; i < input.ref.length; i++) {
    const known = bases.get(input.pos + i);
    if (known !== undefined && known !== input.ref[i]) return [];
  }
  const matches: string[] = [];
  for (const [candidate, other] of candidates) {
    const gapStart = Math.min(input.end, other.end);
    const gapEnd = Math.max(input.pos, other.pos);
    let gap = '';
    for (let p = gapStart; p < gapEnd; p++) {
      const b = bases.get(p);
      if (!b || b === '?') break;
      gap += b;
    }
    if (gap.length < gapEnd - gapStart) continue;
    const left = other.pos < input.pos ? other.ref.slice(0, input.pos - other.pos) + gap : '';
    const right =
      other.end > input.end ? gap + other.ref.slice(Math.max(0, input.end - other.pos)) : '';
    const before = input.pos < other.pos ? input.ref.slice(0, other.pos - input.pos) + gap : '';
    const after =
      input.end > other.end ? gap + input.ref.slice(Math.max(0, other.end - input.pos)) : '';
    if (left + input.alt + right === before + other.alt + after) matches.push(candidate);
  }
  return matches;
}

async function atPosition(
  svc: GnomadService,
  id: string,
  ds: DatasetContext,
  ctx: Context,
  deadline: number,
) {
  const a = allele(id);
  if (!a || a.ref === a.alt || a.pos >= 1_000_000_000 || Date.now() >= deadline) return;
  const { chrom, pos, ref, alt } = a;
  const lookForAlleles =
    ref.length !== alt.length || ref[0] === alt[0] || ref.at(-1) === alt.at(-1);
  const variables = {
    chrom,
    pos,
    start: Math.max(1, pos - 200),
    stop: a.end - 1,
    dataset: ds.parent,
    variantDataset: ds.dataset,
    referenceGenome: ds.reference_genome,
    lookForAlleles,
  };
  const data = await optionalLookup(
    () =>
      svc.graphql(query, variables, response, 'gnomad.absent', ctx, {
        deadline,
        maxRetries: 0,
        relayRegionRejections: true,
      }),
    ctx,
  );
  if (!data) return;
  const candidates =
    lookForAlleles && data.nearby ? equivalentIds(id, a, data.nearby.variants) : [];
  const coverage = data.region?.coverage;
  const track = (name: 'exome' | 'genome') =>
    normalizeVariantTrackCoverage(coverage?.[name]?.find((bin) => bin.pos === pos));
  return {
    candidates,
    coverage: coverage ? { exome: track('exome'), genome: track('genome') } : undefined,
  };
}

/** One result per distinct canonical miss. An rsID has neither a build nor a coverage position. */
export async function absentVariants(
  svc: GnomadService,
  ids: readonly string[],
  ds: DatasetContext,
  ctx: Context,
  startedAt: number,
) {
  const misses = new Map<string, Miss>();
  const coords: string[] = [];
  for (const id of new Set(ids)) {
    if (/^rs/i.test(id)) misses.set(id, { reason: 'rsid_not_found' });
    else coords.push(id);
  }
  if (!coords.length) return misses;
  const [lifts, sites] = await Promise.all([
    svc.liftoverCandidates(coords, ds, ctx, { startedAt }),
    Promise.all(
      coords.map((id) => atPosition(svc, id, ds, ctx, startedAt + UPSTREAM_CALL_BUDGET_MS)),
    ),
  ]);
  for (const [i, id] of coords.entries()) {
    const site = sites[i];
    if (site?.candidates.length) {
      misses.set(id, { reason: 'variant_not_normalized', candidates: site.candidates });
      continue;
    }
    const candidates = lifts.get(id);
    const miss: Miss = candidates?.length
      ? { reason: 'variant_not_found_other_build', candidates }
      : { reason: 'variant_not_found' };
    if (site?.coverage) miss.coverage = site.coverage;
    misses.set(id, miss);
  }
  return misses;
}

/** A supplied depth measurement supersedes the default request to look it up. */
export function depthRecovery(reason: Miss['reason']) {
  const build =
    reason === 'variant_not_found_other_build'
      ? 'If the input was written on the other build, retry with a candidate first.'
      : 'Confirm the coordinate is on the dataset’s build.';
  return `${build} Read coverage at the submitted position. Good coverage makes absence more informative. Low, zero-filled or unavailable depth leaves callability uncertain.`;
}

/**
 * @fileoverview Live gnomAD replies carrying `VariantDetails.coverage` (#88)
 * and a fetch fake that executes the sent document's `coverage` selection so a
 * dropped track or metric fails the test.
 * @module tests/helpers/live-variant-coverage
 */

import { readFileSync } from 'node:fs';
import { fakeGnomadGraphql, type GraphqlRequest } from './fake-gnomad-graphql.js';

type Json = Record<string, unknown>;

interface CoverageFixtureFile {
  rsid: Record<string, { data: { variant: Json } }>;
  variant_only: Record<string, { data: { variant: Json } }>;
  variants: Record<string, Json>;
}

const FIXTURE = JSON.parse(
  readFileSync(new URL('../fixtures/gnomad-variant-coverage.live.json', import.meta.url), 'utf8'),
) as CoverageFixtureFile;

/** The 11 GraphQL fields of gnomAD's `Coverage` object on `VariantDetails.coverage`. */
export const COVERAGE_TRACK_FIELDS = [
  'mean',
  'median',
  'over_1',
  'over_5',
  'over_10',
  'over_15',
  'over_20',
  'over_25',
  'over_30',
  'over_50',
  'over_100',
] as const;

const operationOf = (query: string) => /query\s+(\w+)/.exec(query)?.[1];

/** Balanced `{ ... }` body of `field` inside a whitespace-flattened GraphQL document, or null if unselected. */
function selectionBody(document: string, field: string): string | null {
  const match = new RegExp(`\\b${field}\\s*\\{`).exec(document);
  if (!match) return null;
  let depth = 0;
  const open = document.indexOf('{', match.index);
  for (let i = open; i < document.length; i++) {
    if (document[i] === '{') depth++;
    else if (document[i] === '}' && --depth === 0) return document.slice(open + 1, i).trim();
  }
  throw new Error(`Unbalanced ${field} selection`);
}

/**
 * The coverage fields selected on `exome` and `genome` inside a sent variant
 * GraphQL document. Returns `null` for `coverage` when the document omits it.
 */
export function selectedVariantCoverageFields(
  query: string,
): { exome: string[]; genome: string[] } | null {
  const flat = query.replace(/\s+/g, ' ');
  const cov = selectionBody(flat, 'coverage');
  if (cov == null) return null;
  const trackFields = (track: 'exome' | 'genome') => {
    const body = selectionBody(cov, track);
    return body ? body.split(/\s+/).filter(Boolean) : [];
  };
  return { exome: trackFields('exome'), genome: trackFields('genome') };
}

/** Filter a captured coverage object down to only the tracks and fields the sent query selected. */
function applyCoverageSelection(variant: Json, query: string): Json {
  const selected = selectedVariantCoverageFields(query);
  const copy = structuredClone(variant);
  if (!selected) {
    delete copy.coverage;
    return copy;
  }
  const rawCov = copy.coverage as Record<'exome' | 'genome', Json | null> | undefined;
  if (!rawCov) return copy;
  const filterTrack = (track: 'exome' | 'genome') => {
    const fields = selected[track];
    if (fields.length === 0) return;
    const raw = rawCov[track];
    if (raw == null) return null;
    return Object.fromEntries(fields.filter((f) => f in raw).map((f) => [f, raw[f]]));
  };
  copy.coverage = {
    exome: filterTrack('exome'),
    genome: filterTrack('genome'),
  };
  return copy;
}

/** Pad an aliased live record to the full `RawVariant` shape the service parses. */
function toFullRawVariant(entry: Json): Json {
  const padCallset = (c: Json | null) =>
    c && {
      af: c.ac != null && c.an ? Number(c.ac) / Number(c.an) : null,
      homozygote_count: 0,
      hemizygote_count: null,
      filters: [],
      faf95: null,
      populations: [],
      ...c,
    };
  return {
    variant_id: entry.variant_id,
    reference_genome: entry.reference_genome,
    rsids: [],
    flags: [],
    exome: padCallset(entry.exome as Json | null),
    genome: padCallset(entry.genome as Json | null),
    joint: null,
    transcript_consequences: null,
    lof_curations: null,
    in_silico_predictors: null,
    coverage: entry.coverage,
  };
}

/**
 * Fake gnomAD for `GnomadVariant`, `GnomadVariantOnly`, `GnomadVariantByRsid`,
 * and `GnomadClinvar` using the captured live coverage replies. Respects the
 * sent query's `coverage` selection so dropping any field or track is caught.
 */
export function fakeVariantCoverage({ clinvarFails = false } = {}): GraphqlRequest[] {
  const CLINVAR_ERRORS = [{ message: 'Invalid variant ID' }];
  return fakeGnomadGraphql((request) => {
    const operation = operationOf(request.query);
    const { variables } = request;
    if (operation === 'GnomadGeneFlags')
      return Response.json({ data: { g0: { gene_id: variables.g0, flags: [] } } });
    if (operation === 'GnomadClinvar') {
      return Response.json(
        clinvarFails
          ? { errors: CLINVAR_ERRORS, data: { clinvar_variant: null } }
          : { data: { clinvar_variant: null } },
      );
    }
    if (operation === 'GnomadVariantByRsid') {
      const key = `${String(variables.dataset)}:${String(variables.rsid)}`;
      const entry = FIXTURE.rsid[key];
      if (!entry) throw new Error(`No live rsID coverage fixture for ${key}`);
      const variant = applyCoverageSelection(entry.data.variant, request.query);
      return Response.json({ data: { variant } });
    }
    const key = `${String(variables.dataset)}:${String(variables.variantId)}`;
    if (operation === 'GnomadVariantOnly') {
      const entry = FIXTURE.variant_only[key];
      const raw = entry
        ? entry.data.variant
        : FIXTURE.variants[key]
          ? toFullRawVariant(FIXTURE.variants[key])
          : undefined;
      if (!raw) throw new Error(`No live variant-only coverage fixture for ${key}`);
      return Response.json({ data: { variant: applyCoverageSelection(raw, request.query) } });
    }
    if (operation === 'GnomadVariant') {
      const full = FIXTURE.variant_only[key]?.data.variant;
      const raw = full ?? (FIXTURE.variants[key] ? toFullRawVariant(FIXTURE.variants[key]) : null);
      if (!raw) throw new Error(`No live variant coverage fixture for ${key}`);
      const variant = applyCoverageSelection(raw, request.query);
      return Response.json(
        clinvarFails
          ? { errors: CLINVAR_ERRORS, data: { variant, clinvar_variant: null } }
          : { data: { variant, clinvar_variant: null, liftover: [] } },
      );
    }
    throw new Error(`Unmocked gnomAD operation ${String(operation)}`);
  });
}

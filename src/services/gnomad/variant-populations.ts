/**
 * @fileoverview Sex and subpopulation rows on variant details. These overlap
 * the broad ancestry counts and must never contribute to their totals.
 * @module services/gnomad/variant-populations
 */
import type { CallsetSource, SexCounts, SexVector, Subpopulation } from './types.js';

type Row = Omit<SexVector, 'af'> & { id: string };

/** Aggregate the split only over a complete set of contributing callsets. */
export function sexCounts(sources: readonly (Row[] | null)[]): SexCounts {
  if (!sources.length) return null;
  function counts(id: 'XX' | 'XY'): SexVector | null {
    const rows: Row[] = [];
    for (const source of sources) {
      // Joint records repeat both sex totals. Each source contributes at most once.
      const row = source?.find((p) => p.id === id);
      if (!row) return null;
      rows.push(row);
    }
    function sum(key: Exclude<keyof Row, 'id'>) {
      let total = 0;
      for (const row of rows) {
        const value = row[key];
        if (value === null) return null;
        total += value;
      }
      return total;
    }
    const ac = sum('ac');
    const an = sum('an');
    return {
      ac,
      an,
      af: ac != null && an != null && an > 0 ? ac / an : null,
      homozygote_count: sum('homozygote_count'),
      hemizygote_count: sum('hemizygote_count'),
    };
  }
  const xx = counts('XX');
  const xy = counts('XY');
  return xx || xy ? { xx, xy } : null;
}

function populationSet(id: string): Subpopulation['set'] | null {
  // Panels report both a sex total (hgdp:XX) and sex splits of a group (hgdp:han_XX).
  if (id.endsWith('_XX') || id.endsWith('_XY') || id.endsWith(':XX') || id.endsWith(':XY'))
    return null;
  if (id.startsWith('hgdp:')) return 'hgdp';
  if (id.startsWith('1kg:')) return '1kg';
  if (id.startsWith('eas_') || id.startsWith('nfe_')) return 'subcontinental';
  return null;
}

/** Append only groups actually reported by this callset, preserving zero and unknown counts. */
export function appendSubpopulations(
  output: Subpopulation[],
  source: CallsetSource,
  populations: Row[] | null,
  local?: Pick<Row, 'id' | 'ac' | 'an'>[] | null,
) {
  function append(
    { id, ac, an }: Pick<Row, 'id' | 'ac' | 'an'>,
    set: Subpopulation['set'],
    hom: number | null,
  ) {
    output.push({
      id,
      set,
      source,
      ac,
      an,
      af: ac != null && an != null && an > 0 ? ac / an : null,
      homozygote_count: hom,
    });
  }
  for (const row of populations ?? []) {
    const set = populationSet(row.id);
    if (set) append(row, set, row.homozygote_count);
  }
  for (const row of local ?? []) append(row, 'local_ancestry', null);
}

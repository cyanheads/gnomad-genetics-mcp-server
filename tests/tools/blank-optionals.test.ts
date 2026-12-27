/**
 * @fileoverview Exercise form-client blanks through the deployed argument repair pipeline (#95).
 * @module tests/tools/blank-optionals.test
 */
import type { AnyToolDefinition } from '@cyanheads/mcp-ts-core';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { expect, it } from 'vitest';
import { gnomadDataframeDescribe } from '@/mcp-server/tools/definitions/gnomad-dataframe-describe.tool.js';
import { gnomadDataframeQuery } from '@/mcp-server/tools/definitions/gnomad-dataframe-query.tool.js';
import { gnomadGetCoverage } from '@/mcp-server/tools/definitions/gnomad-get-coverage.tool.js';
import { gnomadGetGeneConstraint } from '@/mcp-server/tools/definitions/gnomad-get-gene-constraint.tool.js';
import { gnomadGetVariant } from '@/mcp-server/tools/definitions/gnomad-get-variant.tool.js';
import { gnomadListGeneVariants } from '@/mcp-server/tools/definitions/gnomad-list-gene-variants.tool.js';
import { gnomadSearchClinvar } from '@/mcp-server/tools/definitions/gnomad-search-clinvar.tool.js';

const build = ['reference_genome', 'dataset'];
const page = ['limit', 'offset'];
const gene = { gene: 'PCSK9' };
const cases: [AnyToolDefinition, Record<string, unknown>, string[]][] = [
  [gnomadGetVariant, { variants: ['1-55039974-G-T'] }, build],
  [gnomadGetGeneConstraint, gene, build],
  [gnomadGetCoverage, gene, [...build, 'coverage_source']],
  [
    gnomadListGeneVariants,
    gene,
    [
      ...build,
      ...page,
      'consequence_class',
      'lof_confidence',
      'max_af',
      'max_faf',
      'pass_only',
      'annotations',
      'populations',
      'canvas_id',
    ],
  ],
  [gnomadSearchClinvar, gene, [...page, 'min_review_stars', 'canvas_id']],
  [gnomadDataframeQuery, { canvas_id: 'cnvquery01', sql: 'SELECT 1' }, page],
];

/** Record what reaches the handler, without a network request or a canvas allocation. */
async function parsed(definition: AnyToolDefinition, args: Record<string, unknown>) {
  const calls: unknown[] = [];
  await runToolContract(
    {
      ...definition,
      handler: async (input: unknown) => {
        calls.push(input);
        throw new Error('end of input probe');
      },
    },
    args,
  );
  return calls;
}
for (const [tool, input, fields] of cases) {
  it(`${tool.name} treats each blank optional field and their combination as omitted`, async () => {
    const expected = tool.input.parse(input);
    expect(await parsed(tool, input)).toEqual([expected]);
    for (const key of fields) {
      expect(await parsed(tool, { ...input, [key]: '' }), key).toEqual([expected]);
      expect(await parsed(tool, { ...input, [key]: '!invalid!' }), key).toEqual([]);
    }
    expect(
      await parsed(tool, { ...input, ...Object.fromEntries(fields.map((key) => [key, ''])) }),
    ).toEqual([expected]);
  });
}
it('keeps required fields strict', async () => {
  expect(await parsed(gnomadDataframeDescribe, { canvas_id: '' })).toEqual([]);
  expect(await parsed(gnomadDataframeQuery, { canvas_id: '', sql: 'SELECT 1' })).toEqual([]);
  expect(await parsed(gnomadGetVariant, { variants: [] })).toEqual([]);
});

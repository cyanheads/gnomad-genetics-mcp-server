/**
 * @fileoverview Page and stage the bounded structural and mitochondrial lists.
 * @module mcp-server/tools/variant-page
 */
import { type Context, z } from '@cyanheads/mcp-ts-core';
import { CanvasIdSchema, type ColumnSchema } from '@cyanheads/mcp-ts-core/canvas';
import { isCanvasEnabled } from '@/config/server-config.js';
import { stageRows } from './canvas-staging.js';
import { type CountLimit, clampLimit } from './count-limit.js';

const enabled = isCanvasEnabled();

/** Only name registered tools when the canvas is enabled. */
export const stagingGuidance = enabled
  ? ' At offset 0 large lists stage every match for gnomad_dataframe_describe and gnomad_dataframe_query.'
  : '';

/** The first page replaces a supplied table even for inline results. */
export const pageCanvas = CanvasIdSchema.optional().describe(
  enabled
    ? 'At offset 0 replace this canvas’s table with all matches, dropping it for zero matches. Other pages leave it untouched.'
    : 'Ignored because staging is disabled.',
);

/** Fields common to either list, including pages with no matches. */
export const pageFields = {
  canvas_id: z.string().describe('Canvas used, empty when none.'),
  table_name: z.string().describe('Table holding every match, empty when none was written.'),
  spilled: z.boolean().describe('True if the full list exceeded the inline budget and was staged.'),
  total: z.number().describe('Matching variants across all pages.'),
  truncated: z.boolean().describe('Whether another page remains.'),
  next_offset: z
    .number()
    .nullable()
    .describe('Offset for the next page, null after the last match.'),
};

/** Write one combined notice, including any filtering caveats from the caller. */
export async function variantPage<Row extends Record<string, unknown>>(
  rows: Row[],
  input: { offset: number; limit: number; canvas_id?: string | undefined },
  spec: CountLimit,
  tableName: string,
  schema: ColumnSchema[],
  ctx: Context,
  notices: string[] = [],
) {
  ctx.signal.throwIfAborted();
  const { applied: limit, notice } = clampLimit(ctx, spec, input.limit);
  if (notice) notices.unshift(notice);
  const staged =
    input.offset === 0
      ? await stageRows({
          rows,
          canvasId: input.canvas_id,
          tableName,
          schema,
          ctx,
          previewChars: 14_000,
          previewLimit: limit,
        })
      : {
          preview: rows.slice(input.offset, input.offset + limit),
          total: rows.length,
          canvas_id: '',
          table_name: '',
          spilled: false,
        };
  const end = input.offset + staged.preview.length;
  const next_offset = end < staged.total ? end : null;
  if (!staged.total) notices.push('No matching variants. Check the target and dataset.');
  else if (input.offset >= staged.total)
    notices.push(`offset ${input.offset} is past the end. Use an offset below ${staged.total}.`);
  if (staged.table_name)
    notices.push(
      `All ${staged.total} matches are in ${staged.table_name}. Use gnomad_dataframe_query with canvas_id ${staged.canvas_id}.`,
    );
  else if (next_offset !== null)
    notices.push(`Continue with offset=${next_offset} for the next page.`);
  if (notices.length) ctx.enrich.notice(notices.join(' '));
  return { ...staged, truncated: next_offset !== null, next_offset };
}

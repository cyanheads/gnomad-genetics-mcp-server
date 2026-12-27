/**
 * @fileoverview Canvas staging shared by row-returning tools. Decide fit-vs-spill on
 * the rows before touching the canvas, so a result that fits inline without a
 * canvas_id never mints a canvas, and a supplied canvas_id always leaves the
 * named table holding exactly this call's rows. Supports both materialized
 * arrays (`gnomad_search_clinvar`) and streaming `AsyncIterable<Row>` sources
 * (`gnomad_list_gene_variants` at offset 0), buffering only up to `previewChars`
 * before acquiring a canvas and dropping any freshly minted canvas if staging
 * fails or is cancelled mid-stream. With the canvas disabled every row comes
 * back inline (bounded by `previewLimit` when set). Tables are registered with
 * a column schema declared from the row type, never sniffed from a preview
 * sample. previewLength() is the row-JSON character measure the preview and
 * gnomad_dataframe_query's page ceiling share.
 * @module mcp-server/tools/canvas-staging
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import { type ColumnSchema, type DataCanvas, spillover } from '@cyanheads/mcp-ts-core/canvas';
import { getCanvas } from '@/services/canvas-accessor.js';
import { withTableWrite } from './table-write.js';

/** A row type's declared field names, without its `[key: string]` index signature. */
type DeclaredKeys<Row> = keyof {
  [K in keyof Row as string extends K ? never : number extends K ? never : K]: Row[K];
};

/**
 * The column for one row field. String fields are VARCHAR; numeric fields name
 * DOUBLE (fractional) or BIGINT (integral) explicitly; `nullable` is exactly
 * whether the field's type admits `null`.
 */
interface Column<Value> {
  nullable: null extends Value ? true : false;
  type: [NonNullable<Value>] extends [string]
    ? 'VARCHAR'
    : [NonNullable<Value>] extends [number]
      ? 'DOUBLE' | 'BIGINT'
      : never;
}

/**
 * One column per declared row field — a missing or extra field, a string/number
 * mismatch, or wrong nullability is a compile error. DOUBLE vs BIGINT is not:
 * the type system can't tell fractional from integral numbers, so that choice
 * is the declaration's.
 */
export type RowColumns<Row> = { [K in DeclaredKeys<Row>]: Column<Row[K]> };

/**
 * The canvas schema for a row type, in declaration order (declare the columns
 * in the order the service builds its rows, so describe() matches the row).
 */
export function rowSchema<Row>(columns: RowColumns<Row>): ColumnSchema[] {
  return Object.entries<{ nullable: boolean; type: ColumnSchema['type'] }>(columns).map(
    ([name, { type, nullable }]) => ({ name, type, nullable }),
  );
}

/** The staging fields both tools return verbatim in their output. */
export interface StagedRows<Row> {
  /** Canvas holding table_name, or the supplied canvas_id; '' when no canvas was used. */
  canvas_id: string;
  preview: Row[];
  /** True when the rows exceeded the preview budget, so they were spilled to table_name and the preview is a prefix. */
  spilled: boolean;
  /** Table this call wrote; '' when it wrote none. */
  table_name: string;
  total: number;
}

/** Best-effort cleanup of a freshly minted canvas when staging fails or aborts mid-stream. */
async function dropNewCanvas(canvas: DataCanvas, canvasId: string, ctx: Context): Promise<void> {
  if (typeof canvas.drop === 'function') {
    await canvas.drop(canvasId, ctx).catch(() => {});
  }
}

/**
 * Stage `rows` (an array or an `AsyncIterable`) for one call.
 *
 * - Canvas disabled: returns rows inline (capped at `previewLimit` when set);
 *   `canvas_id` ignored.
 * - Rows fit `previewChars` (their summed JSON length, spillover's own
 *   measure) and no `canvasId`: returns rows inline with no canvas acquired.
 * - Rows exceed the budget: acquire canvas and stream/spill to `tableName`,
 *   replacing any table of that name on the supplied canvas. When `previewLimit`
 *   is set (`gnomad_list_gene_variants`), `preview` holds the first
 *   `previewLimit` rows; otherwise (`gnomad_search_clinvar`) it holds the
 *   longest prefix within `previewChars`.
 * - `canvasId` supplied and rows fit: write them to `tableName` anyway so the
 *   table never holds a previous call's rows; zero rows drop it instead.
 * - Mid-stream failure or cancellation during registration: DuckDB rolls back
 *   its transaction so a reused canvas stays intact, and a freshly minted canvas
 *   (`instance.isNew`) is dropped so no tenant slot leaks.
 *
 * Both writes use `schema`, so a column's type never depends on which rows
 * happened to land in the preview.
 */
interface StageRowsBase {
  canvasId: string | undefined;
  ctx: Context;
  previewChars: number;
  previewLimit?: number;
  schema: ColumnSchema[];
  tableName: string;
}

export function stageRows<Row extends Record<string, unknown>>(
  opts: StageRowsBase & { rows: Row[] | AsyncIterable<Row> },
): Promise<StagedRows<Row>> {
  // An unallocated canvas has no competing writer. Offset pages never reach staging.
  if (opts.canvasId && getCanvas()) {
    return withTableWrite(opts.canvasId, opts.tableName, opts.ctx, () => stage(opts));
  }
  return stage(opts);
}

function stage<Row extends Record<string, unknown>>(
  opts: StageRowsBase & { rows: Row[] | AsyncIterable<Row> },
): Promise<StagedRows<Row>> {
  if (Array.isArray(opts.rows)) {
    return stageArrayRows({ ...opts, rows: opts.rows });
  }
  return stageStreamRows({ ...opts, rows: opts.rows });
}

async function stageArrayRows<Row extends Record<string, unknown>>(
  opts: StageRowsBase & { rows: Row[] },
): Promise<StagedRows<Row>> {
  const { rows, canvasId, tableName, previewChars, previewLimit, schema, ctx } = opts;
  const previewOf = (source: Row[]) =>
    previewLimit === undefined ? source : source.slice(0, previewLimit);
  const inline = {
    preview: previewOf(rows),
    table_name: '',
    spilled: false,
    total: rows.length,
  };
  const canvas = getCanvas();
  if (!canvas) return { ...inline, canvas_id: '' };

  const fits = previewLength(rows, previewChars) === rows.length;
  if (fits && !canvasId) return { ...inline, canvas_id: '' };

  // The signal makes a call cancelled before staging fail ahead of minting, so it holds no tenant slot.
  const instance = await canvas.acquire(canvasId, ctx, { signal: ctx.signal });
  try {
    if (!fits) {
      const result = await spillover<Row>({
        canvas: instance,
        source: rows,
        previewChars,
        schema,
        tableName,
        signal: ctx.signal,
      });
      return {
        preview: previewLimit === undefined ? result.previewRows : previewOf(rows),
        canvas_id: instance.canvasId,
        table_name: result.spilled ? result.handle.tableName : '',
        spilled: result.spilled,
        total: result.spilled ? result.handle.rowCount : rows.length,
      };
    }
    if (rows.length === 0) {
      ctx.signal.throwIfAborted();
      await instance.drop(tableName);
      return { ...inline, canvas_id: instance.canvasId };
    }
    const handle = await instance.registerTable(tableName, rows, { schema, signal: ctx.signal });
    return {
      ...inline,
      canvas_id: instance.canvasId,
      table_name: handle.tableName,
      total: handle.rowCount,
    };
  } catch (err) {
    if (instance.isNew) await dropNewCanvas(canvas, instance.canvasId, ctx);
    throw err;
  }
}

async function stageStreamRows<Row extends Record<string, unknown>>(
  opts: StageRowsBase & { rows: AsyncIterable<Row> },
): Promise<StagedRows<Row>> {
  const { rows, canvasId, tableName, previewChars, previewLimit, schema, ctx } = opts;
  const canvas = getCanvas();
  const iter = rows[Symbol.asyncIterator]();
  let exhausted = false;

  const pull = async (): Promise<IteratorResult<Row>> => {
    try {
      const next = await iter.next();
      if (next.done) exhausted = true;
      return next;
    } catch (err) {
      exhausted = true;
      throw err;
    }
  };

  try {
    if (!canvas) {
      const preview: Row[] = [];
      let total = 0;
      while (true) {
        ctx.signal.throwIfAborted();
        const next = await pull();
        if (next.done) break;
        total += 1;
        if (previewLimit === undefined || preview.length < previewLimit) {
          preview.push(next.value);
        }
      }
      return { preview, canvas_id: '', table_name: '', spilled: false, total };
    }

    // Phase 1: buffer rows only up to `previewChars` before touching the canvas.
    const buffered: Row[] = [];
    let chars = 0;
    let sentinel: { row: Row } | undefined;
    while (true) {
      ctx.signal.throwIfAborted();
      const next = await pull();
      if (next.done) break;
      const row = next.value;
      const rowChars = JSON.stringify(row).length;
      if (chars + rowChars > previewChars) {
        sentinel = { row };
        break;
      }
      buffered.push(row);
      chars += rowChars;
    }

    const preview: Row[] = previewLimit === undefined ? buffered : buffered.slice(0, previewLimit);
    if (!sentinel && !canvasId) {
      return { preview, canvas_id: '', table_name: '', spilled: false, total: buffered.length };
    }

    // The signal makes a call cancelled before staging fail ahead of minting, so it holds no tenant slot.
    const instance = await canvas.acquire(canvasId, ctx, { signal: ctx.signal });
    try {
      if (!sentinel) {
        if (buffered.length === 0) {
          ctx.signal.throwIfAborted();
          await instance.drop(tableName);
          return {
            preview: [],
            canvas_id: instance.canvasId,
            table_name: '',
            spilled: false,
            total: 0,
          };
        }
        const handle = await instance.registerTable(tableName, buffered, {
          schema,
          signal: ctx.signal,
        });
        return {
          preview,
          canvas_id: instance.canvasId,
          table_name: handle.tableName,
          spilled: false,
          total: handle.rowCount,
        };
      }

      // Phase 2: stream buffered prefix + sentinel + remaining rows directly into the table.
      const overflowRow = sentinel.row;
      async function* merged(): AsyncGenerator<Row> {
        for (const row of buffered) {
          ctx.signal.throwIfAborted();
          yield row;
        }
        ctx.signal.throwIfAborted();
        if (previewLimit !== undefined && preview.length < previewLimit) {
          preview.push(overflowRow);
        }
        yield overflowRow;
        while (true) {
          ctx.signal.throwIfAborted();
          const next = await pull();
          if (next.done) return;
          if (previewLimit !== undefined && preview.length < previewLimit) {
            preview.push(next.value);
          }
          yield next.value;
        }
      }

      const handle = await instance.registerTable(tableName, merged(), {
        schema,
        signal: ctx.signal,
      });
      return {
        preview,
        canvas_id: instance.canvasId,
        table_name: handle.tableName,
        spilled: true,
        total: handle.rowCount,
      };
    } catch (err) {
      if (instance.isNew) await dropNewCanvas(canvas, instance.canvasId, ctx);
      throw err;
    }
  } finally {
    if (!exhausted) {
      await iter.return?.().catch(() => {});
    }
  }
}

/**
 * Rows in the longest prefix whose summed JSON length stays within `previewChars`.
 * Also holds a gnomad_dataframe_query page to its ceiling, so a preview and a page measure rows alike.
 */
export function previewLength(rows: Record<string, unknown>[], previewChars: number): number {
  let chars = 0;
  for (const [i, row] of rows.entries()) {
    chars += JSON.stringify(row).length;
    if (chars > previewChars) return i;
  }
  return rows.length;
}

/** The `**Staged:**` line both tools render, keyed on what this call actually wrote. */
export function stagedLine(result: { canvas_id: string; table_name: string }): string {
  if (result.table_name) {
    return `**Staged:** canvas_id \`${result.canvas_id}\`, table \`${result.table_name}\` — inspect with gnomad_dataframe_describe, then query with gnomad_dataframe_query.`;
  }
  return result.canvas_id
    ? `**Staged:** no canvas table for this call (canvas_id \`${result.canvas_id}\`).`
    : '**Staged:** no canvas table for this call.';
}

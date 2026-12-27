/**
 * @fileoverview Overlapping replacements on a real DuckDB canvas (#90).
 * @module tests/integration/concurrent-staging.integration.test
 */
import {
  CanvasRegistry,
  DataCanvas,
  DEFAULT_CANVAS_REGISTRY_OPTIONS,
  DuckdbProvider,
} from '@cyanheads/mcp-ts-core/canvas';
import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { stageRows } from '@/mcp-server/tools/canvas-staging.js';
import { setCanvas } from '@/services/canvas-accessor.js';

let canvas: DataCanvas;
const context = () => createMockContext({ tenantId: 'default' });

beforeEach(() => {
  const provider = new DuckdbProvider({
    defaultRowLimit: 1000,
    exportRootPath: '/tmp/gnomad-canvas-tests',
    memoryLimitMb: 128,
    schemaSniffRows: 100,
  });
  canvas = new DataCanvas(
    provider,
    new CanvasRegistry(provider, { ...DEFAULT_CANVAS_REGISTRY_OPTIONS, sweeperIntervalMs: 0 }),
  );
  setCanvas(canvas);
});

afterEach(async () => {
  setCanvas(undefined);
  await canvas.shutdown(context());
});

const write = (
  canvasId: string,
  rows: { id: number }[] | AsyncIterable<{ id: number }>,
  tableName = 'gene_variants',
  ctx = context(),
) =>
  stageRows({
    ctx,
    canvasId,
    tableName,
    rows,
    previewLimit: 1,
    previewChars: 16,
    schema: [{ name: 'id', type: 'BIGINT', nullable: false }],
  });

async function* stream(id: number) {
  for (let i = 0; i < 640; i++) yield { id };
}

it('replaces a previously staged table, including a small result and an empty replacement', async () => {
  const db = await canvas.acquire(undefined, context());
  expect(await write(db.canvasId, stream(1))).toMatchObject({
    preview: [{ id: 1 }],
    total: 640,
    spilled: true,
  });
  expect(await write(db.canvasId, [{ id: 2 }])).toMatchObject({ total: 1, spilled: false });
  expect((await db.query('select id from gene_variants')).rows).toEqual([{ id: '2' }]);
  await write(db.canvasId, []);
  expect(await db.describe()).toEqual([]);
});

it('returns every page and commits one complete table under concurrent replacements', async () => {
  const db = await canvas.acquire(undefined, context());
  await write(db.canvasId, [{ id: 0 }]);
  const ids = [1, 2, 3, 4, 5, 6];
  const pages = await Promise.all(ids.map((id) => write(db.canvasId, stream(id))));
  expect(pages.map((page) => [page.total, page.preview])).toEqual(ids.map((id) => [640, [{ id }]]));
  expect((await db.query('select id, count(*) as n from gene_variants group by id')).rows).toEqual([
    { id: '6', n: '640' },
  ]);
});

it('releases a failed stream, skips an aborted waiter and keeps other tables writable', async () => {
  const db = await canvas.acquire(undefined, context());
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  async function* blocked() {
    yield { id: 1 };
    yield { id: 1 };
    yield { id: 1 };
    started.resolve();
    await release.promise;
    throw new Error('incomplete stream');
  }
  const stalled = write(db.canvasId, blocked());
  await started.promise;
  const cancel = new AbortController();
  const waiting = write(
    db.canvasId,
    [{ id: 2 }],
    'gene_variants',
    createMockContext({ tenantId: 'default', signal: cancel.signal }),
  );
  cancel.abort();
  try {
    await expect(waiting).rejects.toMatchObject({ name: 'AbortError' });
    expect(await write(db.canvasId, [{ id: 3 }], 'clinvar_variants')).toMatchObject({ total: 1 });
  } finally {
    release.resolve();
    await expect(stalled).rejects.toThrow('incomplete stream');
  }
  expect(await write(db.canvasId, [{ id: 4 }])).toMatchObject({ total: 1 });
  expect((await db.query('select id from gene_variants')).rows).toEqual([{ id: '4' }]);
});

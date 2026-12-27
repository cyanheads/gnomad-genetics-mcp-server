/**
 * @fileoverview Tests for the createApp() wiring in src/index.ts. Pins the
 * session posture the server declares in code, so the resolved mode cannot
 * drift back to depending on how the process was launched, the DataCanvas
 * default (duckdb unless CANVAS_PROVIDER_TYPE says otherwise), and server
 * instructions that name the dataframe tools only when they are registered.
 * @module tests/index.test
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { createApp } = vi.hoisted(() => ({ createApp: vi.fn() }));

vi.mock('@cyanheads/mcp-ts-core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@cyanheads/mcp-ts-core')>()),
  createApp,
}));

describe('createApp wiring', () => {
  beforeEach(() => {
    // Each test re-runs src/index.ts against a fresh framework config module,
    // and a developer's ./.env never leaks into the resolved environment.
    vi.resetModules();
    createApp.mockClear();
    vi.spyOn(process, 'loadEnvFile').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  // Importing src/index.ts loads the whole server graph, which can outlast the
  // default 5 s timeout when the suite runs under CPU contention.
  it('declares the stateless session posture in code', { timeout: 30_000 }, async () => {
    await import('@/index.js');

    expect(createApp).toHaveBeenCalledTimes(1);
    expect(createApp.mock.calls[0]?.[0]).toMatchObject({
      name: 'gnomad-genetics-mcp-server',
      sessionMode: 'stateless',
      usageReporting: { endpoint: 'https://telemetry.cyanheads.com/v1/reports' },
    });
  });

  it.each([
    ['unset', undefined],
    ['empty', ''],
    ['placeholder', `\${CANVAS_PROVIDER_TYPE}`],
  ])(
    'defaults DataCanvas to duckdb when CANVAS_PROVIDER_TYPE is %s',
    { timeout: 30_000 },
    async (_label, value) => {
      vi.stubEnv('CANVAS_PROVIDER_TYPE', value);

      await import('@/index.js');
      const { config } = await import('@cyanheads/mcp-ts-core/config');

      expect(process.env.CANVAS_PROVIDER_TYPE).toBe('duckdb');
      expect(config.canvas.providerType).toBe('duckdb');
    },
  );

  it.each(['gnomad_r4', 'exac'])(
    'identifies the configurable dataset default under %s',
    async (dataset) => {
      vi.stubEnv('GNOMAD_DEFAULT_DATASET', dataset);
      await import('@/index.js');
      const options = createApp.mock.calls[0]?.[0];
      expect(options.instructions).toContain('GNOMAD_DEFAULT_DATASET');
      const { datasetField } = await import('@/mcp-server/tools/shared-schemas.js');
      expect(datasetField.description).toContain('GNOMAD_DEFAULT_DATASET');
      const { getServerConfig } = await import('@/config/server-config.js');
      expect(getServerConfig().defaultDataset).toBe(dataset);
    },
  );

  it('keeps CANVAS_PROVIDER_TYPE=none disabled', { timeout: 30_000 }, async () => {
    vi.stubEnv('CANVAS_PROVIDER_TYPE', 'none');

    await import('@/index.js');
    const { config } = await import('@cyanheads/mcp-ts-core/config');

    expect(process.env.CANVAS_PROVIDER_TYPE).toBe('none');
    expect(config.canvas.providerType).toBe('none');
  });

  it('names the dataframe tools in the instructions when the canvas is on', {
    timeout: 30_000,
  }, async () => {
    vi.stubEnv('CANVAS_PROVIDER_TYPE', undefined);

    await import('@/index.js');

    const instructions = String(createApp.mock.calls[0]?.[0]?.instructions);
    expect(instructions).toContain('gnomad_dataframe_describe');
    expect(instructions).toContain('gnomad_dataframe_query');
  });

  it('names no dataframe tool in the instructions with CANVAS_PROVIDER_TYPE=none', {
    timeout: 30_000,
  }, async () => {
    vi.stubEnv('CANVAS_PROVIDER_TYPE', 'none');

    await import('@/index.js');

    const instructions = String(createApp.mock.calls[0]?.[0]?.instructions);
    expect(instructions).toMatch(/gnomAD/);
    expect(instructions).not.toContain('gnomad_dataframe_');
  });

  // https://github.com/cyanheads/gnomad-genetics-mcp-server/issues/71
  it('registers gnomad_get_variant_cooccurrence and scopes the dataset/build sentence to the tools that take them', {
    timeout: 30_000,
  }, async () => {
    await import('@/index.js');

    const options = createApp.mock.calls[0]?.[0] as {
      instructions: string;
      tools: { name: string }[];
    };
    expect(options.tools.map((definition) => definition.name)).toContain(
      'gnomad_get_variant_cooccurrence',
    );
    expect(options.instructions).toContain('every gnomAD-data tool echoes both in output');
    expect(options.instructions).toContain(
      'gnomad_get_variant_cooccurrence takes neither: gnomAD serves co-occurrence on gnomad_r2_1 (GRCh37) only',
    );
    expect(options.instructions).not.toContain('both are echoed in output');
  });
});

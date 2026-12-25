/**
 * A write that Zilliz refuses must not be reported to the caller as stored.
 * fetch is mocked: nothing here reaches a real Zilliz endpoint.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { TitanMemory } from '../src/titan';
import { MemoryLayer } from '../src/types';
import { LongTermMemoryLayer } from '../src/layers';
import { ZillizClient } from '../src/storage/zilliz-client';
import { resetConfig, updateConfig } from '../src/utils/config';

describe('writes that Zilliz refuses', () => {
  const originalFetch = global.fetch;
  let dir: string;
  let titan: TitanMemory;

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'titan-rejected-'));
    updateConfig({ dataDir: dir, offlineMode: true });
    // Zilliz answers HTTP 200 for a refusal and puts the failure in `code`
    global.fetch = jest.fn(async (url: string) => ({
      ok: true,
      status: 200,
      json: async () => String(url).endsWith('/entities/insert')
        ? { code: 1100, message: 'the length of varchar field content exceeds max length' }
        : { code: 0, data: [] },
    })) as unknown as typeof fetch;

    titan = new TitanMemory();
    const client = new ZillizClient({
      uri: 'https://mock-zilliz.example.com', token: 'test-token', collection: 'test',
    });
    const longTerm = new LongTermMemoryLayer(undefined, client);
    const internals = titan as unknown as {
      longTermLayer: LongTermMemoryLayer;
      layers: Map<MemoryLayer, LongTermMemoryLayer>;
    };
    internals.longTermLayer = longTerm;
    internals.layers.set(MemoryLayer.LONG_TERM, longTerm);
    await titan.initialize();
    jest.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(async () => {
    await titan.close();
    global.fetch = originalFetch;
    jest.restoreAllMocks();
    resetConfig();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('add() rejects when long-term is the only layer for the memory', async () => {
    // Over the 8000-character `content` field, under the 100,000 that add() accepts
    await expect(titan.add('grey cable '.repeat(900))).rejects.toThrow(/exceeds max length/);
  });

  it('add() names the layer that failed when a primary copy was stored', async () => {
    const entry = await titan.add('A capacitor is defined as a part that holds charge');

    expect(entry.layer).toBe(MemoryLayer.FACTUAL);
    expect(await titan.get(entry.id)).not.toBeNull();
    expect(entry.metadata.failedLayers).toEqual(['LONG_TERM']);
  });

  it('addToLayer() names the layer that failed', async () => {
    const entry = await titan.addToLayer(MemoryLayer.EPISODIC, 'Harbour walk at noon');

    expect(entry.metadata.failedLayers).toEqual(['LONG_TERM']);
  });
});

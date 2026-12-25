/**
 * titan_feedback must never remove the memory it rates.
 * Runs offline: vector storage is an in-memory stand-in.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { TitanMemory } from '../src/titan';
import { MemoryEntry, MemoryLayer } from '../src/types';
import { LongTermMemoryLayer } from '../src/layers';
import { IVectorStorage, VectorSearchResult } from '../src/storage/vector-storage';
import { ZillizClient } from '../src/storage/zilliz-client';
import { resetConfig, updateConfig } from '../src/utils/config';

class FakeStorage implements IVectorStorage {
  rows = new Map<string, VectorSearchResult>();
  failWrites = false;

  private write(entry: MemoryEntry): void {
    if (this.failWrites) throw new Error('Voyage API error (429)');
    this.rows.set(entry.id, {
      id: entry.id,
      content: entry.content,
      score: 1,
      metadata: { timestamp: entry.timestamp.toISOString(), ...entry.metadata },
    });
  }
  async initialize() {}
  async insert(entry: MemoryEntry) { this.write(entry); }
  async update(entry: MemoryEntry) { this.write(entry); }
  async search() { return [...this.rows.values()]; }
  async get(id: string) { return this.rows.get(id) ?? null; }
  async getRecent() { return [...this.rows.values()]; }
  async delete(id: string) { return this.rows.delete(id); }
  async count() { return this.rows.size; }
  async close() {}
}

describe('recordFeedback', () => {
  let dir: string;
  let titan: TitanMemory;
  let storage: FakeStorage;

  const open = async () => {
    const t = new TitanMemory();
    const longTerm = new LongTermMemoryLayer(undefined, storage);
    const internals = t as unknown as {
      longTermLayer: LongTermMemoryLayer;
      layers: Map<MemoryLayer, LongTermMemoryLayer>;
    };
    internals.longTermLayer = longTerm;
    internals.layers.set(MemoryLayer.LONG_TERM, longTerm);
    await t.initialize();
    return t;
  };

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'titan-feedback-'));
    updateConfig({ dataDir: dir, offlineMode: true, enableSurpriseFiltering: true });
    storage = new FakeStorage();
    titan = await open();
  });

  afterEach(async () => {
    await titan.close();
    resetConfig();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it.each([
    MemoryLayer.FACTUAL, MemoryLayer.LONG_TERM, MemoryLayer.SEMANTIC, MemoryLayer.EPISODIC,
  ])('keeps the ID and content in layer %i, and the score survives a restart', async (layer) => {
    const { id } = await titan.addToLayer(layer, 'Rack nine uses the grey cable', { tags: ['lab'] });

    const first = await titan.recordFeedback(id, 'helpful');
    const second = await titan.recordFeedback(id, 'harmful');
    expect([first.success, second.success]).toEqual([true, true]);

    await titan.close();
    titan = await open();
    const memory = await titan.get(id);
    expect(memory?.content).toBe('Rack nine uses the grey cable');
    expect(memory?.metadata).toMatchObject({ helpfulCount: 1, harmfulCount: 1, utilityScore: 0.5 });
    // The mirrored copy is the one that vector recall returns
    expect(storage.rows.get(id)?.metadata).toMatchObject({ helpfulCount: 1, tags: ['lab'] });
    expect(storage.rows.size).toBe(1);
  });

  it('keeps a memory that the surprise filter would now reject', async () => {
    const { id } = await titan.addToLayer(MemoryLayer.LONG_TERM, 'Rack nine uses the grey cable');
    // The same text under another ID: storing it again would score as not novel
    storage.rows.set('other', { ...storage.rows.get(id)!, id: 'other' });

    await titan.recordFeedback(id, 'helpful');

    expect(storage.rows.has(id)).toBe(true);
  });

  it('keeps the memory when the write fails, and accepts a retry in the same session', async () => {
    const { id } = await titan.addToLayer(MemoryLayer.LONG_TERM, 'Rack nine uses the grey cable');

    storage.failWrites = true;
    await expect(titan.recordFeedback(id, 'helpful', 's1')).rejects.toThrow(/429/);
    expect(storage.rows.has(id)).toBe(true);

    storage.failWrites = false;
    expect((await titan.recordFeedback(id, 'helpful', 's1')).success).toBe(true);
    expect(storage.rows.get(id)?.metadata.helpfulCount).toBe(1);
  });

  it.each([MemoryLayer.FACTUAL, MemoryLayer.SEMANTIC, MemoryLayer.EPISODIC])(
    'counts feedback once when the local save in layer %i fails after the mirror was updated', async (layer) => {
      const { id } = await titan.addToLayer(layer, 'Rack nine uses the grey cable');
      const target = (titan as unknown as { layers: Map<MemoryLayer, object> }).layers.get(layer) as { saveToDisk(): void; saveLog(): void };
      const save = layer === MemoryLayer.EPISODIC ? 'saveLog' : 'saveToDisk';
      const failing = jest.spyOn(target, save).mockImplementationOnce(() => { throw new Error('ENOSPC'); });

      await expect(titan.recordFeedback(id, 'helpful', 's1')).rejects.toThrow(/ENOSPC/);
      expect(storage.rows.get(id)?.metadata.helpfulCount ?? 0).toBe(0);
      failing.mockRestore();

      expect((await titan.recordFeedback(id, 'helpful', 's1')).success).toBe(true);
      expect(storage.rows.get(id)?.metadata.helpfulCount ?? 1).toBe(1);
      await titan.close();
      titan = await open();
      expect((await titan.get(id))?.metadata.helpfulCount).toBe(1);
    });

  it('keeps feedback and another process\'s write to the same file', async () => {
    const { id } = await titan.addToLayer(MemoryLayer.FACTUAL, 'Rack nine uses the grey cable');
    const other = await open();
    const added = await other.addToLayer(MemoryLayer.FACTUAL, 'Rack ten uses the blue cable');
    await titan.recordFeedback(id, 'helpful');
    await other.close();
    await titan.close();
    titan = await open();
    expect((await titan.get(id))?.metadata.helpfulCount).toBe(1);
    expect((await titan.get(added.id))?.content).toBe('Rack ten uses the blue cable');
  });
});

describe('ZillizClient.update()', () => {
  const originalFetch = global.fetch;
  afterEach(() => { global.fetch = originalFetch; });

  const update = (body: unknown) => {
    const fetchMock = jest.fn().mockResolvedValue({ ok: true, status: 200, json: async () => body });
    global.fetch = fetchMock as unknown as typeof fetch;
    const client = new ZillizClient({
      uri: 'https://mock-zilliz.example.com', token: 'test-token', collection: 'test',
    });
    const result = client.update({
      id: 'm1', content: 'text', layer: MemoryLayer.LONG_TERM, timestamp: new Date(0), metadata: {},
    });
    return { fetchMock, result };
  };

  it('replaces the row in one upsert request', async () => {
    const { fetchMock, result } = update({ code: 0 });
    await result;
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toContain('/entities/upsert');
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).data[0].id).toBe('m1');
  });

  it('rejects when Zilliz refuses with HTTP 200', async () => {
    await expect(update({ code: 1100, message: 'refused' }).result).rejects.toThrow(/code 1100/);
  });
});

/**
 * Two processes share one data directory. Two layer instances stand in for them here: each
 * has its own in-memory copy, which is what made one process overwrite the other.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import Database from 'better-sqlite3';
import { EpisodicMemoryLayer, FactualMemoryLayer, SemanticMemoryLayer } from '../src/layers';
import { BaseMemoryLayer } from '../src/layers/base';
import { resetConfig, updateConfig } from '../src/utils/config';
import { withDirectoryLock } from '../src/utils/shared-file';

const ONE = 'Alpha team ships the billing service on Monday';
const TWO = 'Zebra crossing rules differ in seven countries';
const entry = (content: string) => ({ content, timestamp: new Date(), metadata: {} });

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'titan-concurrent-'));
  updateConfig({ dataDir: dir, offlineMode: true });
});

afterEach(() => {
  jest.restoreAllMocks();
  resetConfig();
  fs.rmSync(dir, { recursive: true, force: true });
});

const today = () => new Date().toISOString().split('T')[0];

describe('daily summary dates', () => {
  it('ignores invalid dates before accessing a log', async () => {
    const layer = new EpisodicMemoryLayer();
    await layer.initialize();
    const folder = path.join(dir, 'episodic');
    const invalidLog = path.join(folder, '2026-02-29.json');
    const original = '{"entries":[]}';
    fs.writeFileSync(invalidLog, original);
    for (const date of ['not-a-date', '2026-02-29', '2026/12/25', '2026-12-25T12:00:00Z']) {
      expect(await layer.generateDailySummary(date)).toBe('');
    }
    expect(fs.readFileSync(invalidLog, 'utf8')).toBe(original);
  });

  it('still summarizes a stored day', async () => {
    const layer = new EpisodicMemoryLayer();
    await layer.initialize();
    await layer.store(entry(ONE));
    expect(await layer.generateDailySummary(today())).toContain('Total entries: 1');
  });
});

describe.each([
  ['semantic', () => new SemanticMemoryLayer(), () => path.join(dir, 'semantic', 'patterns.json')],
  ['factual', () => new FactualMemoryLayer(), () => path.join(dir, 'factual', 'facts.json')],
  ['episodic', () => new EpisodicMemoryLayer(), () => path.join(dir, 'episodic', `${today()}.json`)],
] as Array<[string, () => BaseMemoryLayer, () => string]>)('%s layer', (_name, create, dataFile) => {
  const open = async () => {
    const layer = create();
    await layer.initialize();
    return layer;
  };

  it('keeps what another process stored after this one started', async () => {
    const a = await open();
    const b = await open();
    const one = await a.store(entry(ONE));
    const two = await b.store(entry(TWO));

    const fresh = await open();
    expect((await fresh.get(one.id))?.content).toBe(ONE);
    expect((await fresh.get(two.id))?.content).toBe(TWO);
  });

  it('does not undo another process on close', async () => {
    const a = await open();
    const one = await a.store(entry(ONE));
    const b = await open();
    const two = await b.store(entry(TWO));
    await b.delete(one.id);
    await a.close();

    const fresh = await open();
    expect((await fresh.get(two.id))?.content).toBe(TWO);
    expect(await fresh.get(one.id)).toBeNull();
  });

  it('keeps the rest when a stale process deletes one memory', async () => {
    const a = await open();
    const one = await a.store(entry(ONE));
    const b = await open();
    const two = await b.store(entry(TWO));

    expect(await a.delete(one.id)).toBe(true);

    const fresh = await open();
    expect(await fresh.get(one.id)).toBeNull();
    expect((await fresh.get(two.id))?.content).toBe(TWO);
  });

  it('keeps a copy of a file it cannot parse before it writes a new one', async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    const damaged = '{"entries":[{"id":"precious"';
    fs.mkdirSync(path.dirname(dataFile()), { recursive: true });
    fs.writeFileSync(dataFile(), damaged);

    const layer = await open();
    await layer.store(entry(ONE));

    const folder = path.dirname(dataFile());
    const copies = fs.readdirSync(folder).filter(f => f.includes('.corrupt-'));
    expect(copies).toHaveLength(1);
    expect(fs.readFileSync(path.join(folder, copies[0]), 'utf-8')).toBe(damaged);
  });
});

describe('curated MEMORY.md', () => {
  it('keeps its permissions when an entry is added', async () => {
    const layer = new EpisodicMemoryLayer();
    await layer.initialize();
    const file = path.join(dir, 'MEMORY.md');
    fs.chmodSync(file, 0o600);
    await layer.addToCurated('Prefer tabs');

    expect(fs.readFileSync(file, 'utf-8')).toContain('- Prefer tabs');
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });
});

describe('withDirectoryLock', () => {
  it('holds a lock that another connection cannot take, and releases it on a throw', () => {
    const attempt = () => {
      const db = new Database(path.join(dir, '.write-lock.sqlite'), { timeout: 0 });
      try {
        db.exec('BEGIN IMMEDIATE; COMMIT');
      } finally {
        db.close();
      }
    };

    expect(() => withDirectoryLock(dir, () => {
      expect(attempt).toThrow(/locked/);
      throw new Error('update failed');
    })).toThrow('update failed');
    expect(attempt).not.toThrow();
  });
});

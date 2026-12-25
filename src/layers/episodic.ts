/**
 * Layer 5: Episodic Memory (Clawdbot-inspired)
 * Daily session logs with timestamps, pre-compaction auto-capture,
 * and human-curated MEMORY.md
 */

import * as fs from 'fs';
import * as path from 'path';
import { v4 as uuidv4 } from 'uuid';
import { BaseMemoryLayer } from './base.js';
import { MemoryEntry, MemoryLayer, QueryOptions, QueryResult, CompactionContext } from '../types.js';
import { getProjectPaths, ensureProjectDirectories } from '../utils/config.js';
import { extractInsights, scoreImportance } from '../utils/surprise.js';
import { lshHash } from '../utils/hash.js';
import { UtilityFields } from '../utils/utility.js';
import { fileVersion, readJsonForUpdate, replaceFile, withDirectoryLock } from '../utils/shared-file.js';

interface EpisodeEntry {
  id: string;
  timestamp: Date;
  content: string;
  sessionId: string;
  projectId?: string;
  tags: string[];
  importance: number;
  source: 'auto' | 'manual' | 'compaction';
  utility?: UtilityFields;
}

interface DailyLog {
  date: string;
  entries: EpisodeEntry[];
  summary?: string;
}

export class EpisodicMemoryLayer extends BaseMemoryLayer {
  private logs: Map<string, DailyLog> = new Map(); // date string -> log
  private curatedMemory: string[] = []; // Lines from MEMORY.md
  private indexedContent: Map<string, string[]> = new Map(); // id -> LSH sigs
  private idIndex: Map<string, { date: string; entryIndex: number }> = new Map(); // O(1) id lookup
  private loadedVersions: Map<string, string | null> = new Map(); // date -> file version that memory matches
  private episodicDir: string;
  private memoryMdPath: string;

  constructor(projectId?: string) {
    super(MemoryLayer.EPISODIC, projectId);

    // Use project-specific paths for physical isolation
    const paths = getProjectPaths(projectId);
    this.episodicDir = paths.episodicDir;
    this.memoryMdPath = paths.memoryMdPath;

    // Ensure project directories exist
    ensureProjectDirectories(projectId);
  }

  async initialize(): Promise<void> {
    if (this.initialized) return;

    // Ensure directories exist (using instance paths set in constructor)
    if (!fs.existsSync(this.episodicDir)) {
      fs.mkdirSync(this.episodicDir, { recursive: true });
    }

    // Load existing daily logs
    await this.loadLogs();

    // Load curated MEMORY.md
    await this.loadCuratedMemory();

    this.initialized = true;
  }

  private async loadLogs(): Promise<void> {
    const files = fs.readdirSync(this.episodicDir);
    for (const file of files) {
      if (file.endsWith('.json')) {
        try {
          const filePath = path.join(this.episodicDir, file);
          const date = file.replace('.json', '');
          const version = fileVersion(filePath);
          this.replaceLog(date, JSON.parse(fs.readFileSync(filePath, 'utf-8')));
          this.loadedVersions.set(date, version);
        } catch (error) {
          console.warn(`Failed to load log ${file}:`, error);
        }
      }
    }
  }

  /**
   * Replace the in-memory log of one date, and its indexes, with the content of its file
   */
  private replaceLog(date: string, data: Partial<DailyLog> | null): void {
    const entries = (data?.entries || []).map(e => ({ ...e, timestamp: new Date(e.timestamp) }));

    for (const old of this.logs.get(date)?.entries || []) {
      this.indexedContent.delete(old.id);
      this.idIndex.delete(old.id);
    }

    if (data) {
      this.logs.set(date, { date, entries, summary: data.summary });
    } else {
      this.logs.delete(date);
    }

    // Index entries for search and O(1) id lookup
    entries.forEach((entry, entryIndex) => {
      this.indexedContent.set(entry.id, lshHash(entry.content));
      this.idIndex.set(entry.id, { date, entryIndex });
    });
  }

  /**
   * Run a change against the current file of a date, not against what this process last read
   */
  private updateLog<T>(date: string, change: () => T): T {
    return withDirectoryLock(this.episodicDir, () => {
      const filePath = path.join(this.episodicDir, `${date}.json`);
      if (fileVersion(filePath) !== (this.loadedVersions.get(date) ?? null)) {
        this.replaceLog(date, readJsonForUpdate<DailyLog>(filePath));
      }
      return change();
    });
  }

  private async loadCuratedMemory(): Promise<void> {
    if (fs.existsSync(this.memoryMdPath)) {
      const content = fs.readFileSync(this.memoryMdPath, 'utf-8');
      this.curatedMemory = content
        .split('\n')
        .filter(line => line.trim().length > 0 && !line.startsWith('#'));
    } else {
      // Create default MEMORY.md
      await this.initializeMemoryMd();
    }
  }

  private async initializeMemoryMd(): Promise<void> {
    // Ensure parent directory exists
    const dir = path.dirname(this.memoryMdPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }

    const template = `# MEMORY.md - Curated Knowledge

This file contains human-vetted, critical knowledge that should always be available.
Edit this file to add or remove curated memories.

## User Preferences


## Project Patterns


## Important Decisions


## Common Solutions


## Notes

`;
    fs.writeFileSync(this.memoryMdPath, template);
    this.curatedMemory = [];
  }

  private saveLog(date: string): void {
    const log = this.logs.get(date);
    if (!log) return;

    const filePath = path.join(this.episodicDir, `${date}.json`);
    replaceFile(filePath, JSON.stringify(log, null, 2));
    this.loadedVersions.set(date, fileVersion(filePath));
  }

  private getDateString(date: Date = new Date()): string {
    return date.toISOString().split('T')[0]; // YYYY-MM-DD
  }

  async store(entry: Omit<MemoryEntry, 'id' | 'layer'> & { id?: string }): Promise<MemoryEntry> {
    const id = entry.id || uuidv4();
    const date = this.getDateString(entry.timestamp);

    const episode: EpisodeEntry = {
      id,
      timestamp: entry.timestamp,
      content: entry.content,
      sessionId: (entry.metadata?.sessionId as string) || 'unknown',
      projectId: entry.metadata?.projectId as string,
      tags: (entry.metadata?.tags as string[]) || [],
      importance: scoreImportance(entry.content),
      source: (entry.metadata?.source as 'auto' | 'manual' | 'compaction') || 'auto',
    };

    this.updateLog(date, () => {
      // Get or create today's log
      if (!this.logs.has(date)) {
        this.logs.set(date, { date, entries: [] });
      }
      const log = this.logs.get(date)!;
      log.entries.push(episode);

      // Index for search and O(1) id lookup
      this.indexedContent.set(id, lshHash(entry.content));
      this.idIndex.set(id, { date, entryIndex: log.entries.length - 1 });

      this.saveLog(date);
    });

    return {
      id,
      content: entry.content,
      layer: MemoryLayer.EPISODIC,
      timestamp: entry.timestamp,
      metadata: {
        ...entry.metadata,
        episodeDate: date,
        curated: false,
      },
    };
  }

  /**
   * Pre-compaction flush - save important context before compaction
   */
  async flushPreCompaction(context: CompactionContext): Promise<MemoryEntry[]> {
    const entries: MemoryEntry[] = [];
    const now = new Date();

    // Get insights from either field (importantInsights or insights alias)
    const importantInsights = context.importantInsights || context.insights || [];
    const contextDecisions = context.decisions || [];
    const contextErrors = context.errors || [];
    const contextSolutions = context.solutions || [];

    // Store important insights
    const insights = extractInsights(importantInsights.join('\n'));

    for (const decision of [...contextDecisions, ...insights.decisions]) {
      entries.push(await this.store({
        content: `[Decision] ${decision}`,
        timestamp: now,
        metadata: {
          sessionId: context.sessionId,
          source: 'compaction',
          tags: ['decision', 'pre-compaction'],
        },
      }));
    }

    for (const error of [...contextErrors, ...insights.errors]) {
      entries.push(await this.store({
        content: `[Error] ${error}`,
        timestamp: now,
        metadata: {
          sessionId: context.sessionId,
          source: 'compaction',
          tags: ['error', 'pre-compaction'],
        },
      }));
    }

    for (const solution of [...contextSolutions, ...insights.solutions]) {
      entries.push(await this.store({
        content: `[Solution] ${solution}`,
        timestamp: now,
        metadata: {
          sessionId: context.sessionId,
          source: 'compaction',
          tags: ['solution', 'pre-compaction'],
        },
      }));
    }

    for (const learning of insights.learnings) {
      entries.push(await this.store({
        content: `[Learning] ${learning}`,
        timestamp: now,
        metadata: {
          sessionId: context.sessionId,
          source: 'compaction',
          tags: ['learning', 'pre-compaction'],
        },
      }));
    }

    return entries;
  }

  async query(queryText: string, options?: QueryOptions): Promise<QueryResult> {
    const startTime = performance.now();
    const limit = options?.limit || 10;
    const querySigs = new Set(lshHash(queryText));

    const results: Array<{ entry: EpisodeEntry; date: string; score: number }> = [];

    // Search through logs
    for (const [date, log] of this.logs) {
      // Apply date range filter if specified
      if (options?.dateRange) {
        const logDate = new Date(date);
        if (logDate < options.dateRange.start || logDate > options.dateRange.end) {
          continue;
        }
      }

      for (const entry of log.entries) {
        // Apply project filter
        if (options?.projectId && entry.projectId !== options.projectId) {
          continue;
        }

        // Apply tag filter
        if (options?.tags?.length && !options.tags.some(t => entry.tags.includes(t))) {
          continue;
        }

        // Calculate similarity
        const entrySigs = this.indexedContent.get(entry.id) || lshHash(entry.content);
        const entrySigSet = new Set(entrySigs);
        const intersection = new Set([...querySigs].filter(x => entrySigSet.has(x)));
        const union = new Set([...querySigs, ...entrySigSet]);
        const similarity = union.size > 0 ? intersection.size / union.size : 0;

        if (similarity > 0.1) {
          results.push({
            entry,
            date,
            score: similarity * entry.importance,
          });
        }
      }
    }

    // Also search curated memory
    const curatedResults = this.searchCurated(queryText, querySigs);
    const curatedEntries = curatedResults.map((r, idx) => ({
      entry: {
        id: `curated_${idx}`,
        timestamp: new Date(),
        content: r.content,
        sessionId: 'curated',
        tags: ['curated'],
        importance: 1.0, // Curated = high importance
        source: 'manual' as const,
      },
      date: 'curated',
      score: r.score * 1.5, // Boost curated content
    }));

    // Combine and sort
    const allResults = [...results, ...curatedEntries]
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);

    const queryTimeMs = performance.now() - startTime;

    return {
      memories: allResults.map(r => ({
        id: r.entry.id,
        content: r.entry.content,
        layer: MemoryLayer.EPISODIC,
        timestamp: r.entry.timestamp,
        metadata: {
          episodeDate: r.date,
          sessionId: r.entry.sessionId,
          tags: r.entry.tags,
          importance: r.entry.importance,
          curated: r.date === 'curated',
          ...(r.entry as EpisodeEntry).utility,
        },
      })),
      layer: MemoryLayer.EPISODIC,
      queryTimeMs,
      totalFound: allResults.length,
    };
  }

  private searchCurated(_query: string, querySigs: Set<string>): Array<{ content: string; score: number }> {
    return this.curatedMemory
      .map(line => {
        const lineSigs = new Set(lshHash(line));
        const intersection = new Set([...querySigs].filter(x => lineSigs.has(x)));
        const union = new Set([...querySigs, ...lineSigs]);
        const score = union.size > 0 ? intersection.size / union.size : 0;
        return { content: line, score };
      })
      .filter(r => r.score > 0.1)
      .sort((a, b) => b.score - a.score);
  }

  /**
   * Get entries for a specific date
   */
  async getByDate(date: string | Date): Promise<MemoryEntry[]> {
    const dateStr = typeof date === 'string' ? date : this.getDateString(date);
    const log = this.logs.get(dateStr);

    if (!log) return [];

    return log.entries.map(entry => ({
      id: entry.id,
      content: entry.content,
      layer: MemoryLayer.EPISODIC,
      timestamp: entry.timestamp,
      metadata: {
        episodeDate: dateStr,
        sessionId: entry.sessionId,
        projectId: entry.projectId,
        tags: entry.tags,
        importance: entry.importance,
        curated: false,
        ...entry.utility,
      },
    }));
  }

  /**
   * Get today's entries
   */
  async getToday(): Promise<MemoryEntry[]> {
    return this.getByDate(new Date());
  }

  /**
   * Add to curated MEMORY.md
   * Includes duplicate detection to prevent repeated entries
   */
  async addToCurated(content: string, section?: string): Promise<void> {
    withDirectoryLock(path.dirname(this.memoryMdPath), () => this.writeCurated(content, section));
  }

  private writeCurated(content: string, section?: string): void {
    let memoryMd = fs.readFileSync(this.memoryMdPath, 'utf-8');

    // Duplicate detection: check if this exact content already exists
    const normalizedContent = content.trim().toLowerCase();
    const existingLines = memoryMd.split('\n');
    const isDuplicate = existingLines.some(line => {
      const trimmed = line.replace(/^-\s*/, '').trim().toLowerCase();
      return trimmed === normalizedContent;
    });

    if (isDuplicate) {
      // Already exists, skip adding
      return;
    }

    const targetSection = section || 'Notes';

    // Find section by splitting on headers
    const lines = memoryMd.split('\n');
    let sectionStartIdx = -1;
    let sectionEndIdx = lines.length;

    // Find the target section and the next section
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].startsWith(`## ${targetSection}`)) {
        sectionStartIdx = i;
      } else if (sectionStartIdx >= 0 && lines[i].startsWith('## ')) {
        sectionEndIdx = i;
        break;
      }
    }

    if (sectionStartIdx >= 0) {
      // Find the last non-empty line in the section (excluding trailing blank lines)
      let insertIdx = sectionStartIdx + 1;
      for (let i = sectionEndIdx - 1; i > sectionStartIdx; i--) {
        if (lines[i].trim()) {
          insertIdx = i + 1;
          break;
        }
      }

      // Insert the new entry
      lines.splice(insertIdx, 0, `- ${content}`);
      memoryMd = lines.join('\n');
    } else {
      // Add new section at the end
      memoryMd = memoryMd.trimEnd() + `\n\n## ${targetSection}\n\n- ${content}\n`;
    }

    replaceFile(this.memoryMdPath, memoryMd);

    // Only add to in-memory cache if not already there
    if (!this.curatedMemory.includes(content)) {
      this.curatedMemory.push(content);
    }
  }

  /**
   * Generate daily summary
   */
  async generateDailySummary(date: string): Promise<string> {
    // Only a calendar day can name a log. Reject other input before resolving any file.
    if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return '';
    const day = new Date(date);
    if (!Number.isFinite(day.getTime()) || day.toISOString().slice(0, 10) !== date) return '';
    return this.updateLog(date, () => this.writeDailySummary(date));
  }

  private writeDailySummary(date: string): string {
    const log = this.logs.get(date);
    if (!log) return '';

    const decisions = log.entries.filter(e => e.tags.includes('decision'));
    const errors = log.entries.filter(e => e.tags.includes('error'));
    const solutions = log.entries.filter(e => e.tags.includes('solution'));
    const learnings = log.entries.filter(e => e.tags.includes('learning'));

    const summary = [
      `# Session Summary for ${date}`,
      '',
      `Total entries: ${log.entries.length}`,
      '',
      decisions.length > 0 ? `## Decisions (${decisions.length})` : '',
      ...decisions.map(d => `- ${d.content.replace('[Decision] ', '')}`),
      '',
      errors.length > 0 ? `## Errors (${errors.length})` : '',
      ...errors.map(e => `- ${e.content.replace('[Error] ', '')}`),
      '',
      solutions.length > 0 ? `## Solutions (${solutions.length})` : '',
      ...solutions.map(s => `- ${s.content.replace('[Solution] ', '')}`),
      '',
      learnings.length > 0 ? `## Learnings (${learnings.length})` : '',
      ...learnings.map(l => `- ${l.content.replace('[Learning] ', '')}`),
    ].filter(line => line !== '').join('\n');

    // Save summary to log
    log.summary = summary;
    this.saveLog(date);

    return summary;
  }

  async get(id: string): Promise<MemoryEntry | null> {
    // Check if it's a curated entry
    if (id.startsWith('curated_')) {
      const idx = parseInt(id.replace('curated_', ''));
      if (this.curatedMemory[idx]) {
        return {
          id,
          content: this.curatedMemory[idx],
          layer: MemoryLayer.EPISODIC,
          timestamp: new Date(),
          metadata: { curated: true },
        };
      }
      return null;
    }

    // Use O(1) index lookup instead of linear search through all logs
    const indexEntry = this.idIndex.get(id);
    if (indexEntry) {
      const log = this.logs.get(indexEntry.date);
      if (log && log.entries[indexEntry.entryIndex]?.id === id) {
        const entry = log.entries[indexEntry.entryIndex];
        return {
          id: entry.id,
          content: entry.content,
          layer: MemoryLayer.EPISODIC,
          timestamp: entry.timestamp,
          metadata: {
            episodeDate: log.date,
            sessionId: entry.sessionId,
            projectId: entry.projectId,
            tags: entry.tags,
            importance: entry.importance,
            curated: false,
            ...entry.utility,
          },
        };
      }
    }

    return null;
  }

  async delete(id: string): Promise<boolean> {
    // The date of an entry never changes, so the index is enough to find its file
    const date = this.idIndex.get(id)?.date;
    if (!date) return false;

    return this.updateLog(date, () => {
      const log = this.logs.get(date);
      const idx = this.idIndex.get(id)?.entryIndex;
      if (!log || idx === undefined || log.entries[idx]?.id !== id) {
        return false; // Another process deleted it
      }

      log.entries.splice(idx, 1);

      // Clean up indexes for this entry
      this.indexedContent.delete(id);
      this.idIndex.delete(id);

      // Update indices of all entries that shifted
      for (let i = idx; i < log.entries.length; i++) {
        this.idIndex.set(log.entries[i].id, { date, entryIndex: i });
      }

      this.saveLog(date);
      return true;
    });
  }

  async updateUtility(id: string, utility: UtilityFields): Promise<boolean> {
    const date = this.idIndex.get(id)?.date;
    if (!date) return false;

    return this.updateLog(date, () => {
      const idx = this.idIndex.get(id)?.entryIndex;
      const entry = idx === undefined ? undefined : this.logs.get(date)?.entries[idx];
      if (!entry || entry.id !== id) return false; // Another process deleted it

      const previous = entry.utility;
      entry.utility = utility;
      try {
        this.saveLog(date);
      } catch (error) {
        entry.utility = previous;
        throw error;
      }
      return true;
    });
  }

  async count(): Promise<number> {
    let count = 0;
    for (const log of this.logs.values()) {
      count += log.entries.length;
    }
    return count + this.curatedMemory.length;
  }

  /**
   * Get available dates
   */
  async getAvailableDates(): Promise<string[]> {
    return [...this.logs.keys()].sort().reverse();
  }

  async close(): Promise<void> {
    // Every change is already on disk. Saving here would undo other processes' changes.
    this.loadedVersions.clear();
    this.logs.clear();
    this.curatedMemory = [];
    this.indexedContent.clear();
    this.idIndex.clear(); // Clear the O(1) id index
    this.initialized = false;
  }
}

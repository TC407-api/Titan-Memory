/**
 * Base Memory Layer Abstract Class
 * All memory layers inherit from this
 */

import { MemoryEntry, MemoryLayer, QueryOptions, QueryResult } from '../types.js';
import { UtilityFields } from '../utils/utility.js';

export abstract class BaseMemoryLayer {
  protected layer: MemoryLayer;
  protected initialized: boolean = false;
  protected projectId?: string;

  constructor(layer: MemoryLayer, projectId?: string) {
    this.layer = layer;
    this.projectId = projectId;
  }

  /**
   * Get the project ID for this layer
   */
  getProjectId(): string | undefined {
    return this.projectId;
  }

  /**
   * Initialize the memory layer
   */
  abstract initialize(): Promise<void>;

  /**
   * Store a memory entry
   */
  abstract store(entry: Omit<MemoryEntry, 'id' | 'layer'> & { id?: string }): Promise<MemoryEntry>;

  /**
   * Query memories
   */
  abstract query(queryText: string, options?: QueryOptions): Promise<QueryResult>;

  /**
   * Get a specific memory by ID
   */
  abstract get(id: string): Promise<MemoryEntry | null>;

  /**
   * Delete a memory by ID
   */
  abstract delete(id: string): Promise<boolean>;

  /**
   * Set the feedback fields of a memory in place. Its ID, content and other metadata stay.
   * Returns false if this layer does not hold the memory.
   */
  abstract updateUtility(id: string, utility: UtilityFields): Promise<boolean>;

  /**
   * Get memory count
   */
  abstract count(): Promise<number>;

  /**
   * Get the layer type
   */
  getLayer(): MemoryLayer {
    return this.layer;
  }

  /**
   * Check if initialized
   */
  isInitialized(): boolean {
    return this.initialized;
  }

  /**
   * Cleanup resources
   */
  abstract close(): Promise<void>;
}

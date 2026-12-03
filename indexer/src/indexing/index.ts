/**
 * MediTrace Phase 3C — Step 6: Event Indexing & Ingestion Orchestrator Module
 */

import { createIngestionOrchestrator } from './orchestrator.js';
import type {
  EventIndexerOrchestrator,
  IndexerState,
  IngestionOrchestratorDeps
} from './types.js';

export * from './types.js';
export * from './rpcScanner.js';
export * from './checkpointLease.js';
export * from './orchestrator.js';
export * from './resume.js';

export function createEventIndexer(): IndexerState;
export function createEventIndexer(deps: IngestionOrchestratorDeps): EventIndexerOrchestrator;
export function createEventIndexer(
  deps?: IngestionOrchestratorDeps
): IndexerState | EventIndexerOrchestrator {
  if (!deps) {
    return {
      isRunning: false,
      lastProcessedBlock: 0
    };
  }
  return createIngestionOrchestrator(deps);
}

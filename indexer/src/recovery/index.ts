/**
 * MediTrace Phase 3C — Step 7: Resumable Reorganization Recovery Barrel Module
 */

import { createRecoveryManagerImpl } from './recoveryManager.js';
import type {
  RecoveryJobState,
  RecoveryManager,
  RecoveryManagerDeps
} from './types.js';

export * from './types.js';
export * from './ancestorResolver.js';
export * from './entityRebuilder.js';
export * from './recoveryManager.js';

export function createRecoveryManager(): RecoveryJobState;
export function createRecoveryManager(deps: RecoveryManagerDeps): RecoveryManager;
export function createRecoveryManager(
  deps?: RecoveryManagerDeps
): RecoveryJobState | RecoveryManager {
  if (!deps) {
    return {
      reorgRecoveryInProgress: false
    };
  }
  return createRecoveryManagerImpl(deps);
}

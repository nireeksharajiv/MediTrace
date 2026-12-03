/**
 * MediTrace Phase 3C — Step 5: Sanitized State Materialization Error Hierarchy
 *
 * All errors guarantee sanitized messages without leaking RPC credentials,
 * API keys, raw provider payloads, or secret-bearing URLs.
 */

import { sanitizeErrorMessage } from '../rpc/index.js';

export class MaterializationError extends Error {
  declare public readonly cause?: unknown;
  public readonly isRetryable: boolean = false;

  constructor(message: string, cause?: unknown) {
    super(sanitizeErrorMessage(message));
    this.name = 'MaterializationError';
    if (cause !== undefined) {
      Object.defineProperty(this, 'cause', {
        value: cause,
        enumerable: false,
        writable: true,
        configurable: true
      });
    }
  }
}

/**
 * Thrown when an existing materialization receipt does not match canonical event metadata,
 * affected collections/document IDs, or audit payload.
 * Never embeds stored receipt values or incoming values in the error message.
 */
export class MaterializationReceiptIntegrityError extends MaterializationError {
  public readonly eventId: string;
  public readonly mismatchField: string;

  constructor(eventId: string, mismatchField: string, cause?: unknown) {
    super(
      `Materialization receipt integrity check failed for event "${eventId}": field "${mismatchField}" does not match canonical event identity.`,
      cause
    );
    this.name = 'MaterializationReceiptIntegrityError';
    this.eventId = eventId;
    this.mismatchField = mismatchField;
  }
}

/**
 * Thrown when materialized state and receipt records disagree (missing referenced docs,
 * document order behind receipt high-water mark, or partial write without receipt).
 */
export class InconsistentMaterializationStateError extends MaterializationError {
  public readonly eventId: string;

  constructor(eventId: string, detail: string, cause?: unknown) {
    super(
      `Inconsistent materialization state for event "${eventId}": ${detail}`,
      cause
    );
    this.name = 'InconsistentMaterializationStateError';
    this.eventId = eventId;
  }
}

/**
 * Thrown when persisted state violates contract preconditions for an incoming event
 * (e.g. revoking an uninitialized or inactive participant role, or re-authorizing an active role).
 */
export class InconsistentPersistedStateError extends MaterializationError {
  constructor(message: string, cause?: unknown) {
    super(message, cause);
    this.name = 'InconsistentPersistedStateError';
  }
}

/**
 * Thrown when two distinct events share the same (blockNumber, transactionIndex, logIndex) tuple.
 */
export class ConflictingEventOrderError extends MaterializationError {
  constructor(message: string, cause?: unknown) {
    super(message, cause);
    this.name = 'ConflictingEventOrderError';
  }
}

/**
 * Thrown when an incoming event has an AppliedOrder strictly older than the target document's
 * sequence high-water mark and no matching receipt exists.
 */
export class StaleEventError extends MaterializationError {
  constructor(message: string, cause?: unknown) {
    super(message, cause);
    this.name = 'StaleEventError';
  }
}

/**
 * Thrown when a stored Firestore document or AppliedOrder fails structural invariant validation.
 */
export class CorruptedDocumentError extends MaterializationError {
  constructor(message: string, cause?: unknown) {
    super(message, cause);
    this.name = 'CorruptedDocumentError';
  }
}

/**
 * Thrown when an expected target document (e.g. medicine_units/{id}) does not exist.
 */
export class EntityNotFoundError extends MaterializationError {
  constructor(message: string, cause?: unknown) {
    super(message, cause);
    this.name = 'EntityNotFoundError';
  }
}

/**
 * Thrown when immutable identity fields on an existing entity disagree with the incoming event.
 */
export class ConflictingEntityIdentityError extends MaterializationError {
  constructor(message: string, cause?: unknown) {
    super(message, cause);
    this.name = 'ConflictingEntityIdentityError';
  }
}

/**
 * Thrown when a unit lifecycle event violates allowed state transitions
 * (Registered -> Dispatched -> Received).
 */
export class InvalidLifecycleTransitionError extends MaterializationError {
  constructor(message: string, cause?: unknown) {
    super(message, cause);
    this.name = 'InvalidLifecycleTransitionError';
  }
}

/**
 * Thrown when the receiving distributor does not match the dispatched distributor.
 */
export class DistributorMismatchError extends MaterializationError {
  constructor(message: string, cause?: unknown) {
    super(message, cause);
    this.name = 'DistributorMismatchError';
  }
}

/**
 * Thrown when a batch document identity tuple (batchKey, batchType, gtin, batchNumber, manufacturer)
 * fails cryptographic or structural verification.
 */
export class BatchIdentityMismatchError extends MaterializationError {
  public readonly batchKey: string;

  constructor(batchKey: string, detail: string, cause?: unknown) {
    super(`Batch identity validation failed for "${batchKey}": ${detail}`, cause);
    this.name = 'BatchIdentityMismatchError';
    this.batchKey = batchKey;
  }
}

/**
 * Thrown when an authorization nonce record already exists for a different eventId.
 */
export class ConflictingNonceError extends MaterializationError {
  constructor(message: string, cause?: unknown) {
    super(message, cause);
    this.name = 'ConflictingNonceError';
  }
}

/**
 * Thrown when DefectReported calldata fallback fails any of the 12 verification gates.
 */
export class CalldataVerificationError extends MaterializationError {
  constructor(message: string, cause?: unknown) {
    super(message, cause);
    this.name = 'CalldataVerificationError';
  }
}

/**
 * Thrown when MedicineRegistered pre-transaction RPC cross-validation fails.
 */
export class RpcVerificationError extends MaterializationError {
  constructor(message: string, cause?: unknown) {
    super(message, cause);
    this.name = 'RpcVerificationError';
  }
}

/**
 * Thrown when effectiveSafetyStatus enum value is not 1 (QUARANTINED) or 2 (RECALLED).
 */
export class InvalidSafetyStatusError extends MaterializationError {
  constructor(message: string, cause?: unknown) {
    super(message, cause);
    this.name = 'InvalidSafetyStatusError';
  }
}

/**
 * Thrown when an explicit event timestamp argument disagrees with the canonical block timestamp
 * or is out of safe bounds.
 */
export class EventTimestampMismatchError extends MaterializationError {
  constructor(message: string, cause?: unknown) {
    super(message, cause);
    this.name = 'EventTimestampMismatchError';
  }
}

/**
 * Thrown when an AppliedOrder structure is malformed during order comparison.
 */
export class InvalidOrderError extends MaterializationError {
  constructor(message: string, cause?: unknown) {
    super(message, cause);
    this.name = 'InvalidOrderError';
  }
}

/**
 * Thrown inside a fenced materialization transaction when the worker's checkpoint
 * lease is expired, inside the commit safety guard band, or superseded by another worker.
 */
export class StaleLeaseFencingError extends MaterializationError {
  constructor(message: string, cause?: unknown) {
    super(message, cause);
    this.name = 'StaleLeaseFencingError';
  }
}

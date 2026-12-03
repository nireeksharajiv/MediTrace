/**
 * MediTrace Indexer Shared Utilities
 */

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function logInfo(message: string, context?: Record<string, unknown>): void {
  const timestamp = new Date().toISOString();
  if (context) {
    console.log(`[${timestamp}] [INFO] ${message}`, JSON.stringify(context));
  } else {
    console.log(`[${timestamp}] [INFO] ${message}`);
  }
}

export function logWarn(message: string, context?: Record<string, unknown>): void {
  const timestamp = new Date().toISOString();
  if (context) {
    console.warn(`[${timestamp}] [WARN] ${message}`, JSON.stringify(context));
  } else {
    console.warn(`[${timestamp}] [WARN] ${message}`);
  }
}

export function logError(message: string, error?: unknown): void {
  const timestamp = new Date().toISOString();
  console.error(`[${timestamp}] [ERROR] ${message}`, error);
}

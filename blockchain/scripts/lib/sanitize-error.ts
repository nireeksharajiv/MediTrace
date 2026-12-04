import { inspect } from "node:util";

/**
 * Removes credentials from errors and text before they are logged, saved
 * to the offline queue, or passed to callbacks.
 *
 * RPC client errors (viem HttpRequestError, RpcRequestError, ...) carry the
 * request URL, request body and headers, both as properties and inside the
 * message. A provider URL often embeds an API key (in its path, query
 * string or user info), and headers can carry Authorization tokens. None of
 * that may reach a log, the queue file or a callback.
 *
 * What is removed:
 *   - URLs: user info is dropped, and any path or query string is replaced
 *     by [REDACTED] (only scheme, host and port remain).
 *   - "Request body:" lines of RPC errors.
 *   - Authorization / Proxy-Authorization values, Bearer and Basic tokens.
 *   - Values of secret-named fields (apiKey, token, secret, password,
 *     privateKey, mnemonic, credential, ...) in JSON, key=value and
 *     key: value forms.
 *   - The exact values of secret-named environment variables (for example
 *     SEPOLIA_RPC_URL or SEPOLIA_PRIVATE_KEY), wherever they appear.
 *
 * sanitizeError returns a new error built only from redacted text and
 * scalar fields. The original is not retained: no property, cause or
 * exported function leads back to it. Code that needs the original (error
 * classification in sync-engine.ts) receives it directly from its own
 * catch block and never passes it on.
 */

export const REDACTED = "[REDACTED]";

const SECRET_NAME =
  "(?:api[_-]?key|apikey|access[_-]?key|secret|password|passwd|pwd|private[_-]?key|privatekey|mnemonic|seed[_-]?phrase|credentials?|auth[_-]?token|access[_-]?token|refresh[_-]?token|id[_-]?token|session[_-]?token|token)";

/** "name": "value", 'name': 'value', name=value, name: value */
const SECRET_FIELD = new RegExp(
  `(["']?)([\\w-]*${SECRET_NAME}[\\w-]*)\\1(\\s*[:=]\\s*)("(?:[^"\\\\]|\\\\.)*"|'(?:[^'\\\\]|\\\\.)*'|[^\\s&,;"'}\\]]+)`,
  "gi"
);

const AUTHORIZATION =
  /(["']?)((?:proxy-)?authorization)\1(\s*[:=]\s*)("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^\n,;}\]]+)/gi;

const SCHEME_TOKEN = /\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{4,}/g;

const REQUEST_BODY = /(Request body:\s*)[^\n]*/gi;

const URL_PATTERN = /\b([a-z][a-z0-9+.-]*):\/\/([^\s"'<>`]+)/gi;

const SECRET_ENV_NAME =
  /(KEY|TOKEN|SECRET|PASSWORD|PASSWD|MNEMONIC|CREDENTIAL|RPC_URL)/i;

/** Values of secret-named environment variables, longest first. */
function environmentSecrets(): string[] {
  return Object.entries(process.env)
    .filter(([name, value]) => SECRET_ENV_NAME.test(name) && typeof value === "string" && value.length >= 8)
    // A hex key is also redacted without its 0x prefix.
    .flatMap(([, value]) => (/^0x[0-9a-f]{16,}$/i.test(value!) ? [value!, value!.slice(2)] : [value!]))
    .sort((a, b) => b.length - a.length);
}

function redactUrl(_match: string, scheme: string, rest: string): string {
  // The trailing punctuation of a sentence is not part of the URL.
  const trailing = /[.,;:)\]]+$/.exec(rest)?.[0] ?? "";
  const body = trailing ? rest.slice(0, -trailing.length) : rest;

  const end = body.search(/[/?#]/);
  const authority = end === -1 ? body : body.slice(0, end);
  const remainder = end === -1 ? "" : body.slice(end);
  const host = authority.slice(authority.lastIndexOf("@") + 1);

  const hasDetails = remainder !== "" && remainder !== "/";
  return `${scheme}://${host}${hasDetails ? `/${REDACTED}` : ""}${trailing}`;
}

function redactValue(quoted: string): string {
  const quote = quoted[0] === '"' || quoted[0] === "'" ? quoted[0] : "";
  return `${quote}${REDACTED}${quote}`;
}

/**
 * Removes credentials from a piece of text. knownSecrets are exact values
 * to remove as well (for example the parts of a request URL).
 */
export function redactSecrets(text: string, knownSecrets: readonly string[] = []): string {
  let result = text;

  const exact = [...knownSecrets, ...environmentSecrets()].sort((a, b) => b.length - a.length);
  for (const secret of exact) {
    result = result.split(secret).join(REDACTED);
  }

  return result
    .replace(REQUEST_BODY, `$1${REDACTED}`)
    .replace(AUTHORIZATION, (_m, q: string, name: string, sep: string, value: string) => `${q}${name}${q}${sep}${redactValue(value)}`)
    .replace(SCHEME_TOKEN, `$1 ${REDACTED}`)
    .replace(URL_PATTERN, redactUrl)
    .replace(SECRET_FIELD, (_m, q: string, name: string, sep: string, value: string) => `${q}${name}${q}${sep}${redactValue(value)}`);
}

// ---------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------

/** An error whose message, stack and causes contain no credentials. */
export class SanitizedError extends Error {
  /** Original error class name (for example HttpRequestError). */
  readonly originalName: string;
  /** HTTP status or RPC error code of the original error, if any. */
  readonly status?: number;
  readonly code?: number | string;
  /** viem's short message, sanitized. */
  readonly shortMessage?: string;
  /** viem's details, sanitized. */
  readonly details?: string;

  constructor(
    message: string,
    fields: {
      name: string;
      stack?: string;
      status?: number;
      code?: number | string;
      shortMessage?: string;
      details?: string;
      cause?: SanitizedError;
    }
  ) {
    super(message, fields.cause ? { cause: fields.cause } : undefined);
    this.name = fields.name;
    this.originalName = fields.name;
    if (fields.status !== undefined) this.status = fields.status;
    if (fields.code !== undefined) this.code = fields.code;
    if (fields.shortMessage !== undefined) this.shortMessage = fields.shortMessage;
    if (fields.details !== undefined) this.details = fields.details;
    if (fields.stack !== undefined) this.stack = fields.stack;
  }
}

const MAX_CAUSE_DEPTH = 8;

/** Shortest value treated as a credential when collected from a request. */
const MIN_SECRET_LENGTH = 6;

const SECRET_KEY_NAME = new RegExp(`^[\\w-]*${SECRET_NAME}[\\w-]*$`, "i");

function addSecret(secrets: Set<string>, value: unknown) {
  if (typeof value === "string" && value.length >= MIN_SECRET_LENGTH) {
    secrets.add(value);
    try {
      const decoded = decodeURIComponent(value);
      if (decoded !== value && decoded.length >= MIN_SECRET_LENGTH) secrets.add(decoded);
    } catch {
      // Not URI-encoded.
    }
  }
}

/** Credential parts of a request URL: user info, path segments, query values. */
function urlSecrets(url: string, secrets: Set<string>) {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return;
  }
  addSecret(secrets, parsed.username);
  addSecret(secrets, parsed.password);
  for (const segment of parsed.pathname.split("/")) addSecret(secrets, segment);
  for (const value of parsed.searchParams.values()) addSecret(secrets, value);
}

/** Values of secret-named fields in a request body, at any depth. */
function bodySecrets(body: unknown, secrets: Set<string>, depth = 0) {
  if (depth > 6 || body === null || typeof body !== "object") return;
  for (const [key, value] of Object.entries(body as Record<string, unknown>)) {
    if (SECRET_KEY_NAME.test(key)) {
      if (typeof value === "string") addSecret(secrets, value);
    } else {
      bodySecrets(value, secrets, depth + 1);
    }
  }
}

/**
 * Collects the exact credential values carried by the errors of a cause
 * chain (request URL, Authorization headers, secret body fields), so that
 * a provider message that echoes them is redacted too.
 */
function requestSecrets(error: unknown): string[] {
  const secrets = new Set<string>();
  const seen = new Set<unknown>();
  let current: unknown = error;

  for (let depth = 0; depth <= MAX_CAUSE_DEPTH && current !== null && typeof current === "object" && !seen.has(current); depth += 1) {
    seen.add(current);
    const raw = current as { url?: unknown; headers?: unknown; body?: unknown; cause?: unknown };

    if (typeof raw.url === "string") urlSecrets(raw.url, secrets);

    if (raw.headers && typeof (raw.headers as Headers).forEach === "function") {
      (raw.headers as Headers).forEach((value, name) => {
        if (/authorization|api-?key|token|secret|cookie/i.test(name)) {
          addSecret(secrets, value);
          addSecret(secrets, value.split(/\s+/).pop());
        }
      });
    }

    bodySecrets(raw.body, secrets);
    current = raw.cause;
  }

  return [...secrets];
}

function describe(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return inspect(value, { depth: 3, breakLength: Infinity });
  } catch {
    return String(value);
  }
}

function sanitizeAt(
  error: unknown,
  depth: number,
  seen: Set<unknown>,
  known: readonly string[]
): SanitizedError {
  if (error instanceof SanitizedError) {
    return error;
  }

  const redact = (text: string) => redactSecrets(text, known);

  if (!(error instanceof Error)) {
    return new SanitizedError(redact(describe(error)), { name: "Error" });
  }

  seen.add(error);

  const raw = error as Error & {
    status?: unknown;
    code?: unknown;
    shortMessage?: unknown;
    details?: unknown;
  };

  const nested = raw.cause;
  const cause =
    nested !== undefined && nested !== null && depth < MAX_CAUSE_DEPTH && !seen.has(nested)
      ? sanitizeAt(nested, depth + 1, seen, known)
      : undefined;

  return new SanitizedError(redact(raw.message), {
    name: raw.name,
    stack: raw.stack === undefined ? undefined : redact(raw.stack),
    status: typeof raw.status === "number" ? raw.status : undefined,
    code: typeof raw.code === "number" || typeof raw.code === "string" ? raw.code : undefined,
    shortMessage: typeof raw.shortMessage === "string" ? redact(raw.shortMessage) : undefined,
    details: typeof raw.details === "string" ? redact(raw.details) : undefined,
    cause,
  });
}

/**
 * Returns a copy of error (and of its nested causes) without credentials.
 * Request URLs, bodies and headers held as properties are not copied.
 */
export function sanitizeError(error: unknown): SanitizedError {
  return sanitizeAt(error, 0, new Set(), requestSecrets(error));
}

/** Sanitized one-line message (viem's short message when available). */
export function sanitizedMessage(error: unknown): string {
  const sanitized = sanitizeError(error);
  return sanitized.shortMessage ?? sanitized.message;
}

/** Sanitized text for command-line output: stack, then each cause. */
export function formatError(error: unknown): string {
  const lines: string[] = [];
  let current: unknown = sanitizeError(error);
  let depth = 0;

  while (current instanceof Error && depth <= MAX_CAUSE_DEPTH) {
    const text = current.stack ?? `${current.name}: ${current.message}`;
    lines.push(depth === 0 ? text : `Caused by: ${text}`);
    current = current.cause;
    depth += 1;
  }

  return lines.join("\n");
}

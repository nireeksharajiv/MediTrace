import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { inspect } from "node:util";

import { HttpRequestError, RpcRequestError } from "viem";

import * as sanitizeModule from "../scripts/lib/sanitize-error.js";
import {
  formatError,
  REDACTED,
  redactSecrets,
  SanitizedError,
  sanitizeError,
  sanitizedMessage,
} from "../scripts/lib/sanitize-error.js";
import { classifyError } from "../scripts/lib/sync-engine.js";

const API_KEY = "a1b2c3d4e5f60718293a4b5c6d7e8f90";
const BEARER = "eyJhbGciOiJIUzI1NiJ9.c2VjcmV0LXBheWxvYWQ.sig-value";
const PASSWORD = "hunter2-correct-horse";
const PRIVATE_KEY = `0x${"ab".repeat(32)}`;

const SECRETS = [API_KEY, BEARER, PASSWORD, PRIVATE_KEY, "rpc-user", "rpc-pass"];

function assertClean(text: string, where: string) {
  for (const secret of SECRETS) {
    assert.ok(!text.includes(secret), `${where} leaks ${secret}:\n${text}`);
  }
}

/** A provider error with credentials in the URL, body, headers and a nested cause. */
function leakyRpcError() {
  const transport = new Error(
    `connect ECONNREFUSED; Authorization: Bearer ${BEARER}; retry https://rpc-user:rpc-pass@mainnet.example.io/v3/${API_KEY}?apikey=${API_KEY}`
  );
  return new HttpRequestError({
    url: `https://rpc-user:rpc-pass@mainnet.example.io/v3/${API_KEY}?token=${API_KEY}`,
    body: { method: "eth_call", params: [], apiKey: API_KEY, password: PASSWORD },
    headers: new Headers({ authorization: `Bearer ${BEARER}` }),
    status: 503,
    details: `upstream rejected key ${API_KEY}; privateKey=${PRIVATE_KEY}`,
    cause: transport,
  });
}

describe("Error sanitization", () => {
  it("redacts credential-bearing URLs, query strings and user info", () => {
    const text = redactSecrets(
      `failed https://user:pw@eth.example.io/v2/${API_KEY}?api_key=${API_KEY}&x=1. Then wss://node.example.io/ws/${API_KEY}`
    );
    assert.equal(text, `failed https://eth.example.io/${REDACTED}. Then wss://node.example.io/${REDACTED}`);
    // Local endpoints without credentials stay readable.
    assert.equal(redactSecrets("URL: http://127.0.0.1:8545"), "URL: http://127.0.0.1:8545");
  });

  it("redacts authorization headers, bearer tokens and secret fields", () => {
    const text = redactSecrets(
      [
        `Authorization: Bearer ${BEARER}`,
        `{"authorization":"Basic dXNlcjpwYXNz","apiKey":"${API_KEY}","password":"${PASSWORD}","nonce":"7"}`,
        `token=${API_KEY} private_key: ${PRIVATE_KEY} SECRET='${PASSWORD}'`,
        `Request body: {"jsonrpc":"2.0","params":["${API_KEY}"]}`,
      ].join("\n")
    );
    assertClean(text, "redacted text");
    assert.match(text, /"nonce":"7"/, "non-secret fields are kept");
  });

  it("removes secrets from the message, details, stack and nested causes", () => {
    const sanitized = sanitizeError(leakyRpcError());

    assert.ok(sanitized instanceof SanitizedError);
    assert.equal(sanitized.name, "HttpRequestError");
    assert.equal(sanitized.status, 503);
    assertClean(sanitized.message, "message");
    assertClean(sanitized.details ?? "", "details");
    assertClean(sanitized.stack ?? "", "stack");
    assert.ok(sanitized.cause instanceof SanitizedError, "the cause is sanitized too");
    assertClean((sanitized.cause as Error).message, "cause");

    // Request URL, body and headers are not copied as properties.
    const printed = inspect(sanitized, { depth: 10, showHidden: true });
    assertClean(printed, "inspected error");
    assertClean(formatError(leakyRpcError()), "CLI output");
    assertClean(JSON.stringify(sanitized), "JSON");
  });

  it("does not retain or expose the raw error, its request objects or raw causes", () => {
    const original = leakyRpcError();
    const sanitized = sanitizeError(original);

    // No exported function returns the original.
    assert.ok(!("originalError" in sanitizeModule));
    for (const [name, value] of Object.entries(sanitizeModule)) {
      if (typeof value === "function" && name !== "SanitizedError") {
        let result: unknown;
        try {
          result = (value as (e: unknown) => unknown)(sanitized);
        } catch {
          continue; // not applicable to an error value
        }
        assert.notEqual(result, original, name);
      }
    }

    // Every link of the cause chain is a sanitized copy holding only
    // strings and scalars: no request URL, body, headers or raw objects.
    const allowed = new Set(["name", "message", "stack", "cause", "originalName", "status", "code", "shortMessage", "details"]);
    let link: unknown = sanitized;
    let depth = 0;
    while (link !== undefined) {
      assert.ok(link instanceof SanitizedError, `cause ${depth} is sanitized`);
      assert.notEqual(link, original);
      assert.notEqual(link, original.cause);
      for (const key of Reflect.ownKeys(link)) {
        assert.ok(typeof key === "string" && allowed.has(key), `unexpected property ${String(key)}`);
        const value = (link as unknown as Record<string, unknown>)[key];
        if (key !== "cause") {
          assert.ok(["string", "number", "undefined"].includes(typeof value), `${key} is a ${typeof value}`);
        }
      }
      for (const raw of ["url", "body", "headers", "request"]) {
        assert.equal((link as unknown as Record<string, unknown>)[raw], undefined, raw);
      }
      link = link.cause;
      depth += 1;
    }
    assert.equal(depth, 2, "the nested cause is kept, sanitized");

    // Classification still works on the raw error, where it is caught.
    assert.equal(classifyError(original).kind, "TEMPORARY");
  });

  it("sanitizes RPC request errors, non-Error values and cyclic causes", () => {
    const rpc = new RpcRequestError({
      url: `https://node.example.io/${API_KEY}`,
      body: { method: "eth_sendRawTransaction", params: [], auth_token: API_KEY },
      error: { code: -32000, message: `bad key ${API_KEY}` },
    });
    assertClean(formatError(rpc), "rpc error");

    assertClean(sanitizedMessage({ url: `https://x.io/v3/${API_KEY}`, password: PASSWORD }), "object");

    const cyclic = new Error(`a https://x.io/${API_KEY}`) as Error & { cause?: unknown };
    cyclic.cause = cyclic;
    assertClean(formatError(cyclic), "cyclic error");
  });

  it("redacts the values of secret environment variables wherever they appear", () => {
    const previous = process.env.SEPOLIA_PRIVATE_KEY;
    process.env.SEPOLIA_PRIVATE_KEY = PRIVATE_KEY;
    try {
      const text = redactSecrets(`signer ${PRIVATE_KEY.slice(2)} or ${PRIVATE_KEY}`);
      assert.ok(!text.includes(PRIVATE_KEY.slice(2)), text);
    } finally {
      if (previous === undefined) delete process.env.SEPOLIA_PRIVATE_KEY;
      else process.env.SEPOLIA_PRIVATE_KEY = previous;
    }
  });

  it("classifies with sanitized messages; credential and method failures need action", () => {
    const temporary = classifyError(leakyRpcError());
    assert.equal(temporary.kind, "TEMPORARY");
    assertClean(temporary.message, "classified message");

    const unauthorized = new HttpRequestError({ url: `https://x.io/${API_KEY}`, status: 401, details: "unauthorized" });
    assert.equal(classifyError(unauthorized).kind, "ACTION_REQUIRED");

    const missingMethod = new RpcRequestError({
      url: "http://127.0.0.1:8545",
      body: { method: "eth_x" },
      error: { code: -32601, message: "method not found" },
    });
    assert.equal(classifyError(missingMethod).kind, "ACTION_REQUIRED");
  });
});

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ethers } from 'ethers';
import {
  createRpcClient,
  validateRpcUrl,
  sanitizeRpcUrl,
  sanitizeErrorMessage,
  classifyRpcError,
  executeRpcWithRetry,
  RpcError,
  RpcAuthError,
  RpcRateLimitError,
  RpcTimeoutError,
  RpcNetworkError,
  ChainIdMismatchError,
  ContractNotFoundError,
  ContractInterfaceMismatchError
} from '../src/rpc/index.js';
import type { IndexerConfig } from '../src/config/index.js';
import { EVENT_TOPIC_HASHES } from '../src/contracts/index.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Helper to load real compiled runtime bytecode for tests
function getRealDeployedBytecode(): string {
  const artifactPath = path.resolve(
    __dirname,
    '../../../blockchain/artifacts/contracts/MediTrace.sol/MediTrace.json'
  );
  if (fs.existsSync(artifactPath)) {
    const raw = fs.readFileSync(artifactPath, 'utf8');
    const json = JSON.parse(raw);
    return json.deployedBytecode;
  }
  // Fallback bytecode synthesized with all 19 topic hashes
  let synthesized = '0x60806040';
  for (const hash of Object.values(EVENT_TOPIC_HASHES)) {
    synthesized += '7f' + hash.slice(2); // PUSH32 <topicHash>
  }
  return synthesized;
}

describe('MediTrace Phase 3C — Step 3: RPC Connection & Network Validation Tests', () => {
  const dummyAddress = '0x5FbDB2315678afecb367f032d93F642f64180aa3';
  const realBytecode = getRealDeployedBytecode();

  describe('1. RPC URL Validation and Security Sanitization', () => {
    it('accepts valid HTTP and HTTPS URLs', () => {
      assert.equal(validateRpcUrl('http://127.0.0.1:8545'), 'http://127.0.0.1:8545/');
      assert.equal(validateRpcUrl('https://sepolia.infura.io/v3/key'), 'https://sepolia.infura.io/v3/key');
    });

    it('rejects empty, null, or whitespace-only URLs', () => {
      assert.throws(() => validateRpcUrl(''), /RPC URL is required/);
      assert.throws(() => validateRpcUrl('   '), /RPC URL is required/);
      assert.throws(() => validateRpcUrl(null as unknown as string), /RPC URL is required/);
    });

    it('rejects unsupported protocols (ftp, ws, file)', () => {
      assert.throws(() => validateRpcUrl('ftp://example.com/rpc'), /Only "http:" and "https:" are supported/);
      assert.throws(() => validateRpcUrl('ws://127.0.0.1:8545'), /Only "http:" and "https:" are supported/);
      assert.throws(() => validateRpcUrl('file:///tmp/rpc'), /Only "http:" and "https:" are supported/);
    });

    it('rejects malformed non-URL strings', () => {
      assert.throws(() => validateRpcUrl('not-a-url'), /Malformed RPC URL/);
      assert.throws(() => validateRpcUrl('http://'), /Malformed RPC URL/);
    });

    it('sanitizes basic authentication credentials from URLs', () => {
      const sanitized = sanitizeRpcUrl('http://admin:superSecretPassword@127.0.0.1:8545');
      assert.equal(sanitized, 'http://***:***@127.0.0.1:8545/');
      assert.ok(!sanitized.includes('superSecretPassword'));
      assert.ok(!sanitized.includes('admin'));
    });

    it('sanitizes sensitive query parameter keys and tokens', () => {
      const sanitized = sanitizeRpcUrl('https://rpc.example.com/api?apiKey=999888777&mode=fast&token=secret123');
      assert.ok(!sanitized.includes('999888777'));
      assert.ok(!sanitized.includes('secret123'));
      assert.ok(sanitized.includes('apiKey=***'));
      assert.ok(sanitized.includes('token=***'));
      assert.ok(sanitized.includes('mode=fast'));
    });

    it('sanitizes path-based provider API keys (Alchemy and Infura format)', () => {
      const alchemyUrl = 'https://eth-sepolia.g.alchemy.com/v2/abc12345678901234567890';
      const infuraUrl = 'https://sepolia.infura.io/v3/9aa3d95b3bc440fa88ea12eaa4456161';

      const sanitizedAlchemy = sanitizeRpcUrl(alchemyUrl);
      const sanitizedInfura = sanitizeRpcUrl(infuraUrl);

      assert.equal(sanitizedAlchemy, 'https://eth-sepolia.g.alchemy.com/v2/[REDACTED]');
      assert.equal(sanitizedInfura, 'https://sepolia.infura.io/v3/[REDACTED]');
      assert.ok(!sanitizedAlchemy.includes('abc12345678901234567890'));
      assert.ok(!sanitizedInfura.includes('9aa3d95b3bc440fa88ea12eaa4456161'));
    });

    it('sanitizes credential-bearing URLs and tokens embedded inside error messages', () => {
      const authErr = new Error(
        'server response 401 Unauthorized (requestUrl="https://eth-sepolia.g.alchemy.com/v2/superSecretKey123456", code=401)'
      );
      const sanitizedAuth = sanitizeErrorMessage(authErr);
      assert.ok(!sanitizedAuth.includes('superSecretKey123456'));
      assert.ok(sanitizedAuth.includes('https://eth-sepolia.g.alchemy.com/v2/[REDACTED]'));

      const connErr = new Error(
        'connect ECONNREFUSED http://admin:superSecretPass@127.0.0.1:8545'
      );
      const sanitizedConn = sanitizeErrorMessage(connErr);
      assert.ok(!sanitizedConn.includes('superSecretPass'));
      assert.ok(sanitizedConn.includes('http://***:***@127.0.0.1:8545'));

      const queryErr = new Error(
        'request to https://sepolia.infura.io/v3/9aa3d95b3bc440fa88ea12eaa4456161?apiKey=queryTokenSecret failed'
      );
      const sanitizedQuery = sanitizeErrorMessage(queryErr);
      assert.ok(!sanitizedQuery.includes('9aa3d95b3bc440fa88ea12eaa4456161'));
      assert.ok(!sanitizedQuery.includes('queryTokenSecret'));
      assert.ok(sanitizedQuery.includes('apiKey=***'));
    });

    it('sanitizes username-only basic authentication credentials in URLs and error messages', () => {
      const url = 'https://SECRET_API_TOKEN_XYZ@sepolia.infura.io/v3/key';
      const sanitizedUrl = sanitizeRpcUrl(url);
      assert.ok(!sanitizedUrl.includes('SECRET_API_TOKEN_XYZ'));
      assert.ok(sanitizedUrl.includes('***@sepolia.infura.io'));

      const err = new Error('Failed to connect to https://SECRET_TOKEN_12345@eth-sepolia.g.alchemy.com:8545/v2/test');
      const sanitizedMsg = sanitizeErrorMessage(err);
      assert.ok(!sanitizedMsg.includes('SECRET_TOKEN_12345'), 'Username token must not leak in sanitized message');
      assert.ok(sanitizedMsg.includes('https://***@eth-sepolia.g.alchemy.com'));
    });
  });

  describe('2. Error Classification', () => {
    it('classifies 401 and 403 as AUTH_ERROR', () => {
      assert.equal(classifyRpcError({ status: 401, message: 'Unauthorized' }), 'AUTH_ERROR');
      assert.equal(classifyRpcError({ status: 403, message: 'Forbidden' }), 'AUTH_ERROR');
      assert.equal(classifyRpcError(new Error('server response 401 Unauthorized')), 'AUTH_ERROR');
      assert.equal(classifyRpcError(new Error('Invalid API key provided')), 'AUTH_ERROR');
    });

    it('classifies 429 as RATE_LIMIT', () => {
      assert.equal(classifyRpcError({ status: 429, message: 'Too Many Requests' }), 'RATE_LIMIT');
      assert.equal(classifyRpcError(new Error('Exceeded rate limit for tier')), 'RATE_LIMIT');
    });

    it('classifies timeouts as TIMEOUT', () => {
      assert.equal(classifyRpcError({ code: 'TIMEOUT', message: 'Request timed out' }), 'TIMEOUT');
      assert.equal(classifyRpcError({ code: 'ETIMEDOUT', message: 'Connect timeout' }), 'TIMEOUT');
      assert.equal(classifyRpcError({ code: 'ABORT_ERR', message: 'The operation was aborted' }), 'TIMEOUT');
    });

    it('classifies network connection drops as NETWORK_ERROR', () => {
      assert.equal(classifyRpcError({ code: 'ECONNREFUSED', message: 'connect ECONNREFUSED' }), 'NETWORK_ERROR');
      assert.equal(classifyRpcError({ code: 'ECONNRESET', message: 'socket hang up' }), 'NETWORK_ERROR');
      assert.equal(classifyRpcError({ status: 502, message: 'Bad Gateway' }), 'NETWORK_ERROR');
      assert.equal(classifyRpcError({ status: 503, message: 'Service Unavailable' }), 'NETWORK_ERROR');
    });
  });

  describe('3. Mocked RPC Network & Contract Validation (Hardhat 31337 & Sepolia 11155111)', () => {
    it('successfully validates Hardhat local network (chain 31337) and contract bytecode', async () => {
      let callCount = 0;
      const server = http.createServer((req, res) => {
        let body = '';
        req.on('data', c => (body += c));
        req.on('end', () => {
          callCount++;
          const json = JSON.parse(body);
          let result: unknown = '0x0';

          if (json.method === 'eth_chainId') {
            result = '0x7a69'; // 31337
          } else if (json.method === 'eth_blockNumber') {
            result = '0x64'; // 100
          } else if (json.method === 'eth_getCode') {
            result = realBytecode;
          }

          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ jsonrpc: '2.0', id: json.id, result }));
        });
      });

      await new Promise<void>(resolve => server.listen(0, resolve));
      const port = (server.address() as { port: number }).port;

      const config: IndexerConfig = {
        rpcUrl: `http://127.0.0.1:${port}`,
        chainId: 31337,
        contractAddress: dummyAddress,
        finalityMode: 'CONFIRMATION_DEPTH',
        blockConfirmations: 1,
        maxLagBlocks: 12,
        staleTimeoutMs: 900000,
        pollIntervalMs: 3000,
        blockChunkSize: 500,
        rpcTimeoutMs: 5000,
        rpcMaxRetries: 2,
        rpcRetryDelayMs: 50
      };

      const client = createRpcClient(config);
      const res = await client.validateConnection(31337, dummyAddress);

      assert.equal(res.chainId, 31337);
      assert.equal(res.chainName, 'hardhat');
      assert.equal(res.blockNumber, 100);
      assert.equal(res.contractAddress, dummyAddress.toLowerCase());
      assert.equal(res.verifiedEventsCount, 19);
      assert.equal(res.interfaceVerification, 'HEURISTIC_TOPIC_MATCH');
      assert.equal(res.isCryptographicIdentityVerified, false);
      assert.ok(res.bytecodeLength > 0);

      await new Promise<void>(resolve => server.close(() => resolve()));
    });

    it('successfully validates Sepolia network (chain 11155111)', async () => {
      const server = http.createServer((req, res) => {
        let body = '';
        req.on('data', c => (body += c));
        req.on('end', () => {
          const json = JSON.parse(body);
          let result: unknown = '0x0';

          if (json.method === 'eth_chainId') {
            result = '0xaa36a7'; // 11155111
          } else if (json.method === 'eth_blockNumber') {
            result = '0x500000';
          } else if (json.method === 'eth_getCode') {
            result = realBytecode;
          }

          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ jsonrpc: '2.0', id: json.id, result }));
        });
      });

      await new Promise<void>(resolve => server.listen(0, resolve));
      const port = (server.address() as { port: number }).port;

      const config: IndexerConfig = {
        rpcUrl: `http://127.0.0.1:${port}`,
        chainId: 11155111,
        contractAddress: dummyAddress,
        finalityMode: 'FINALIZED_TAG',
        blockConfirmations: 1,
        maxLagBlocks: 12,
        staleTimeoutMs: 900000,
        pollIntervalMs: 3000,
        blockChunkSize: 500,
        rpcTimeoutMs: 5000,
        rpcMaxRetries: 2,
        rpcRetryDelayMs: 50
      };

      const client = createRpcClient(config);
      const res = await client.validateConnection(11155111, dummyAddress);

      assert.equal(res.chainId, 11155111);
      assert.equal(res.chainName, 'sepolia');
      assert.equal(res.verifiedEventsCount, 19);
      assert.equal(res.interfaceVerification, 'HEURISTIC_TOPIC_MATCH');
      assert.equal(res.isCryptographicIdentityVerified, false);

      await new Promise<void>(resolve => server.close(() => resolve()));
    });

    it('fails immediately with ChainIdMismatchError when RPC reports different chain ID', async () => {
      const server = http.createServer((req, res) => {
        let body = '';
        req.on('data', c => (body += c));
        req.on('end', () => {
          const json = JSON.parse(body);
          if (json.method === 'eth_chainId') {
            // Returns Sepolia 11155111 when Hardhat 31337 is expected
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ jsonrpc: '2.0', id: json.id, result: '0xaa36a7' }));
          }
        });
      });

      await new Promise<void>(resolve => server.listen(0, resolve));
      const port = (server.address() as { port: number }).port;

      const config: IndexerConfig = {
        rpcUrl: `http://127.0.0.1:${port}`,
        chainId: 31337,
        contractAddress: dummyAddress,
        finalityMode: 'CONFIRMATION_DEPTH',
        blockConfirmations: 1,
        maxLagBlocks: 12,
        staleTimeoutMs: 900000,
        pollIntervalMs: 3000,
        blockChunkSize: 500,
        rpcTimeoutMs: 5000,
        rpcMaxRetries: 2,
        rpcRetryDelayMs: 50
      };

      const client = createRpcClient(config);
      await assert.rejects(
        () => client.validateConnection(31337, dummyAddress),
        (err: unknown) => {
          assert.ok(err instanceof ChainIdMismatchError);
          assert.equal((err as ChainIdMismatchError).expectedChainId, 31337);
          assert.equal((err as ChainIdMismatchError).actualChainId, 11155111);
          return true;
        }
      );

      await new Promise<void>(resolve => server.close(() => resolve()));
    });

    it('fails immediately with ContractNotFoundError when contract has no bytecode', async () => {
      const server = http.createServer((req, res) => {
        let body = '';
        req.on('data', c => (body += c));
        req.on('end', () => {
          const json = JSON.parse(body);
          let result: unknown = '0x0';
          if (json.method === 'eth_chainId') result = '0x7a69';
          if (json.method === 'eth_blockNumber') result = '0x10';
          if (json.method === 'eth_getCode') result = '0x'; // EOA or un-deployed

          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ jsonrpc: '2.0', id: json.id, result }));
        });
      });

      await new Promise<void>(resolve => server.listen(0, resolve));
      const port = (server.address() as { port: number }).port;

      const config: IndexerConfig = {
        rpcUrl: `http://127.0.0.1:${port}`,
        chainId: 31337,
        contractAddress: dummyAddress,
        finalityMode: 'CONFIRMATION_DEPTH',
        blockConfirmations: 1,
        maxLagBlocks: 12,
        staleTimeoutMs: 900000,
        pollIntervalMs: 3000,
        blockChunkSize: 500,
        rpcTimeoutMs: 5000,
        rpcMaxRetries: 2,
        rpcRetryDelayMs: 50
      };

      const client = createRpcClient(config);
      await assert.rejects(
        () => client.validateConnection(31337, dummyAddress),
        (err: unknown) => {
          assert.ok(err instanceof ContractNotFoundError);
          assert.equal((err as ContractNotFoundError).contractAddress, dummyAddress);
          return true;
        }
      );

      await new Promise<void>(resolve => server.close(() => resolve()));
    });

    it('fails immediately with ContractInterfaceMismatchError when contract bytecode lacks MediTrace events', async () => {
      const server = http.createServer((req, res) => {
        let body = '';
        req.on('data', c => (body += c));
        req.on('end', () => {
          const json = JSON.parse(body);
          let result: unknown = '0x0';
          if (json.method === 'eth_chainId') result = '0x7a69';
          if (json.method === 'eth_blockNumber') result = '0x10';
          if (json.method === 'eth_getCode') result = '0x6080604052348015600f57600080fd5b50'; // generic dummy contract

          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ jsonrpc: '2.0', id: json.id, result }));
        });
      });

      await new Promise<void>(resolve => server.listen(0, resolve));
      const port = (server.address() as { port: number }).port;

      const config: IndexerConfig = {
        rpcUrl: `http://127.0.0.1:${port}`,
        chainId: 31337,
        contractAddress: dummyAddress,
        finalityMode: 'CONFIRMATION_DEPTH',
        blockConfirmations: 1,
        maxLagBlocks: 12,
        staleTimeoutMs: 900000,
        pollIntervalMs: 3000,
        blockChunkSize: 500,
        rpcTimeoutMs: 5000,
        rpcMaxRetries: 2,
        rpcRetryDelayMs: 50
      };

      const client = createRpcClient(config);
      await assert.rejects(
        () => client.validateConnection(31337, dummyAddress),
        (err: unknown) => {
          assert.ok(err instanceof ContractInterfaceMismatchError);
          assert.equal((err as ContractInterfaceMismatchError).contractAddress, dummyAddress);
          assert.equal((err as ContractInterfaceMismatchError).missingEvents.length, 19);
          assert.ok((err as ContractInterfaceMismatchError).message.includes('heuristic'));
          assert.ok((err as ContractInterfaceMismatchError).message.includes('Proxy deployments'));
          return true;
        }
      );

      await new Promise<void>(resolve => server.close(() => resolve()));
    });
  });

  describe('4. Bounded Retries vs. Authentication Fast-Fail', () => {
    it('halts immediately on HTTP 401 Unauthorized without indefinite retries', async () => {
      let callAttempts = 0;
      const server = http.createServer((req, res) => {
        callAttempts++;
        req.on('data', () => {});
        req.on('end', () => {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Unauthorized: Invalid API Key' }));
        });
      });

      await new Promise<void>(resolve => server.listen(0, resolve));
      const port = (server.address() as { port: number }).port;

      const config: IndexerConfig = {
        rpcUrl: `http://127.0.0.1:${port}`,
        chainId: 31337,
        contractAddress: dummyAddress,
        finalityMode: 'CONFIRMATION_DEPTH',
        blockConfirmations: 1,
        maxLagBlocks: 12,
        staleTimeoutMs: 900000,
        pollIntervalMs: 3000,
        blockChunkSize: 500,
        rpcTimeoutMs: 3000,
        rpcMaxRetries: 3,
        rpcRetryDelayMs: 20
      };

      const client = createRpcClient(config);

      await assert.rejects(
        () => client.getBlockNumber(),
        (err: unknown) => {
          assert.ok(err instanceof RpcAuthError);
          return true;
        }
      );

      // Must fail fast: callAttempts should be exactly 1
      assert.equal(callAttempts, 1);

      await new Promise<void>(resolve => server.close(() => resolve()));
    });

    it('retries on HTTP 429 rate limit and succeeds when rate limit clears', async () => {
      let callAttempts = 0;
      const server = http.createServer((req, res) => {
        callAttempts++;
        let body = '';
        req.on('data', c => (body += c));
        req.on('end', () => {
          let id = 1;
          try {
            id = JSON.parse(body).id;
          } catch {}
          if (callAttempts === 1) {
            res.writeHead(429, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Too Many Requests' }));
          } else {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ jsonrpc: '2.0', id, result: '0x32' })); // block 50
          }
        });
      });

      await new Promise<void>(resolve => server.listen(0, resolve));
      const port = (server.address() as { port: number }).port;

      const config: IndexerConfig = {
        rpcUrl: `http://127.0.0.1:${port}`,
        chainId: 31337,
        contractAddress: dummyAddress,
        finalityMode: 'CONFIRMATION_DEPTH',
        blockConfirmations: 1,
        maxLagBlocks: 12,
        staleTimeoutMs: 900000,
        pollIntervalMs: 3000,
        blockChunkSize: 500,
        rpcTimeoutMs: 3000,
        rpcMaxRetries: 3,
        rpcRetryDelayMs: 30
      };

      const client = createRpcClient(config);
      const block = await client.getBlockNumber();

      assert.equal(block, 50);
      assert.equal(callAttempts, 2);

      await new Promise<void>(resolve => server.close(() => resolve()));
    });

    it('throws RpcRateLimitError when rate limit persists beyond maxRetries', async () => {
      let callAttempts = 0;
      const server = http.createServer((req, res) => {
        callAttempts++;
        req.on('data', () => {});
        req.on('end', () => {
          res.writeHead(429, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Too Many Requests' }));
        });
      });

      await new Promise<void>(resolve => server.listen(0, resolve));
      const port = (server.address() as { port: number }).port;

      const config: IndexerConfig = {
        rpcUrl: `http://127.0.0.1:${port}`,
        chainId: 31337,
        contractAddress: dummyAddress,
        finalityMode: 'CONFIRMATION_DEPTH',
        blockConfirmations: 1,
        maxLagBlocks: 12,
        staleTimeoutMs: 900000,
        pollIntervalMs: 3000,
        blockChunkSize: 500,
        rpcTimeoutMs: 3000,
        rpcMaxRetries: 2,
        rpcRetryDelayMs: 20
      };

      const client = createRpcClient(config);

      await assert.rejects(
        () => client.getBlockNumber(),
        (err: unknown) => {
          assert.ok(err instanceof RpcRateLimitError);
          return true;
        }
      );

      // Initial attempt (1) + 2 retries = 3 attempts total
      assert.equal(callAttempts, 3);

      await new Promise<void>(resolve => server.close(() => resolve()));
    });

    it('retries on transient HTTP 500 server error and succeeds', async () => {
      let callAttempts = 0;
      const server = http.createServer((req, res) => {
        callAttempts++;
        let body = '';
        req.on('data', c => (body += c));
        req.on('end', () => {
          let id = 1;
          try {
            id = JSON.parse(body).id;
          } catch {}
          if (callAttempts === 1) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Internal server error' }));
          } else {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ jsonrpc: '2.0', id, result: '0x64' })); // block 100
          }
        });
      });

      await new Promise<void>(resolve => server.listen(0, resolve));
      const port = (server.address() as { port: number }).port;

      const config: IndexerConfig = {
        rpcUrl: `http://127.0.0.1:${port}`,
        chainId: 31337,
        contractAddress: dummyAddress,
        finalityMode: 'CONFIRMATION_DEPTH',
        blockConfirmations: 1,
        maxLagBlocks: 12,
        staleTimeoutMs: 900000,
        pollIntervalMs: 3000,
        blockChunkSize: 500,
        rpcTimeoutMs: 3000,
        rpcMaxRetries: 2,
        rpcRetryDelayMs: 20
      };

      const client = createRpcClient(config);
      const block = await client.getBlockNumber();

      assert.equal(block, 100);
      assert.equal(callAttempts, 2);

      await new Promise<void>(resolve => server.close(() => resolve()));
    });

    it('ensures credential-bearing URL does not leak in RpcAuthError message and preserves cause', async () => {
      const server = http.createServer((req, res) => {
        req.on('data', () => {});
        req.on('end', () => {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Unauthorized' }));
        });
      });

      await new Promise<void>(resolve => server.listen(0, resolve));
      const port = (server.address() as { port: number }).port;

      const secretKey = 'super_secret_alchemy_key_999';
      const config: IndexerConfig = {
        rpcUrl: `http://127.0.0.1:${port}/v2/${secretKey}`,
        chainId: 31337,
        contractAddress: dummyAddress,
        finalityMode: 'CONFIRMATION_DEPTH',
        blockConfirmations: 1,
        maxLagBlocks: 12,
        staleTimeoutMs: 900000,
        pollIntervalMs: 3000,
        blockChunkSize: 500,
        rpcTimeoutMs: 3000,
        rpcMaxRetries: 2,
        rpcRetryDelayMs: 20
      };

      const client = createRpcClient(config);

      await assert.rejects(
        () => client.getBlockNumber(),
        (err: unknown) => {
          assert.ok(err instanceof RpcAuthError);
          const msg = (err as RpcAuthError).message;
          assert.ok(!msg.includes(secretKey), `Secret leaked in message: ${msg}`);
          assert.ok(msg.includes('[REDACTED]'));
          assert.ok((err as RpcAuthError).cause, 'Original error must be preserved as cause');
          return true;
        }
      );

      await new Promise<void>(resolve => server.close(() => resolve()));
    });

    it('ensures credential-bearing URL does not leak in RpcRateLimitError message and preserves cause', async () => {
      const server = http.createServer((req, res) => {
        req.on('data', () => {});
        req.on('end', () => {
          res.writeHead(429, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Too Many Requests' }));
        });
      });

      await new Promise<void>(resolve => server.listen(0, resolve));
      const port = (server.address() as { port: number }).port;

      const secretToken = 'secret_query_token_777';
      const config: IndexerConfig = {
        rpcUrl: `http://127.0.0.1:${port}?apiKey=${secretToken}`,
        chainId: 31337,
        contractAddress: dummyAddress,
        finalityMode: 'CONFIRMATION_DEPTH',
        blockConfirmations: 1,
        maxLagBlocks: 12,
        staleTimeoutMs: 900000,
        pollIntervalMs: 3000,
        blockChunkSize: 500,
        rpcTimeoutMs: 3000,
        rpcMaxRetries: 1,
        rpcRetryDelayMs: 20
      };

      const client = createRpcClient(config);

      await assert.rejects(
        () => client.getBlockNumber(),
        (err: unknown) => {
          assert.ok(err instanceof RpcRateLimitError);
          const msg = (err as RpcRateLimitError).message;
          assert.ok(!msg.includes(secretToken), `Secret token leaked in message: ${msg}`);
          assert.ok(msg.includes('apiKey=***'));
          assert.ok((err as RpcRateLimitError).cause, 'Original error must be preserved as cause');
          return true;
        }
      );

      await new Promise<void>(resolve => server.close(() => resolve()));
    });

    it('ensures onRetry callback receives sanitized error representation and cannot access original secret', async () => {
      let callAttempts = 0;
      const secretKey = 'super_secret_retry_key_888';
      let capturedAttempt = 0;
      let capturedError: any = null;
      let capturedDelay = 0;

      const server = http.createServer((req, res) => {
        callAttempts++;
        let body = '';
        req.on('data', c => (body += c));
        req.on('end', () => {
          let id = 1;
          try {
            id = JSON.parse(body).id;
          } catch {}
          if (callAttempts === 1) {
            res.writeHead(429, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Too Many Requests' }));
          } else {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ jsonrpc: '2.0', id, result: '0x10' }));
          }
        });
      });

      await new Promise<void>(resolve => server.listen(0, resolve));
      const port = (server.address() as { port: number }).port;

      const rawCredentialUrl = `http://127.0.0.1:${port}/v2/${secretKey}`;
      const fetchReq = new ethers.FetchRequest(rawCredentialUrl);
      fetchReq.retryFunc = async () => false; // disable ethers internal retry to trigger executeRpcWithRetry
      const network = new ethers.Network('hardhat', 31337);
      const provider = new ethers.JsonRpcProvider(fetchReq, network, {
        staticNetwork: network,
        batchMaxCount: 1
      });

      const blockHex = await executeRpcWithRetry(
        () => provider.send('eth_blockNumber', []),
        {
          maxRetries: 2,
          initialDelayMs: 20,
          onRetry: (attempt, err, delayMs) => {
            capturedAttempt = attempt;
            capturedError = err;
            capturedDelay = delayMs;
          }
        }
      );

      assert.equal(blockHex, '0x10');
      assert.equal(callAttempts, 2);
      assert.equal(capturedAttempt, 1);
      assert.equal(capturedDelay, 20);
      assert.ok(capturedError !== null, 'onRetry must be called with an error representation');
      assert.ok(capturedError instanceof RpcError, 'Error passed to onRetry must be an instance of RpcError');

      // Verify that the callback representation CANNOT access the original secret in error.message
      const errorMsg = capturedError.message;
      assert.ok(!errorMsg.includes(secretKey), `Secret key leaked in error.message: ${errorMsg}`);
      assert.ok(errorMsg.includes('[REDACTED]'), 'Error message must contain redacted URL path');

      // Verify that the callback representation CANNOT access the original secret via cause
      if (capturedError.cause) {
        const causeMsg = String((capturedError.cause as any).message || '');
        assert.ok(!causeMsg.includes(secretKey), `Secret key leaked in error.cause: ${causeMsg}`);
      }

      // Verify serialized error object does not expose secret
      assert.ok(!JSON.stringify(capturedError).includes(secretKey), 'Secret leaked in JSON serialization of error');

      // Verify diagnostic information is retained
      assert.equal(capturedError.kind, 'RATE_LIMIT');
      assert.equal(capturedError.name, 'RpcRateLimitError');

      await new Promise<void>(resolve => server.close(() => resolve()));
    });

    it('preserves raw error in .cause non-enumerably without leaking secrets in JSON.stringify(thrownError)', async () => {
      const server = http.createServer((req, res) => {
        req.on('data', () => {});
        req.on('end', () => {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Unauthorized: invalid project key' }));
        });
      });

      await new Promise<void>(resolve => server.listen(0, resolve));
      const port = (server.address() as { port: number }).port;

      const rawSecret = 'super_confidential_alchemy_token_99999';
      const credentialUrl = `http://127.0.0.1:${port}/v2/${rawSecret}`;

      const config: IndexerConfig = {
        rpcUrl: credentialUrl,
        chainId: 31337,
        contractAddress: dummyAddress,
        finalityMode: 'CONFIRMATION_DEPTH',
        blockConfirmations: 1,
        maxLagBlocks: 12,
        staleTimeoutMs: 900000,
        pollIntervalMs: 3000,
        blockChunkSize: 500,
        rpcTimeoutMs: 3000,
        rpcMaxRetries: 2,
        rpcRetryDelayMs: 20
      };

      const client = createRpcClient(config);

      await assert.rejects(
        () => client.getBlockNumber(),
        (err: unknown) => {
          assert.ok(err instanceof RpcAuthError, 'Must be instance of RpcAuthError');
          const rpcErr = err as RpcAuthError;

          // 1. Confirm sanitized error message does NOT contain secret
          assert.ok(!rpcErr.message.includes(rawSecret), 'Message must not contain secret');
          assert.ok(rpcErr.message.includes('[REDACTED]'), 'Message must contain redacted path');

          // 2. Confirm error classification is correct
          assert.equal(rpcErr.kind, 'AUTH_ERROR');
          assert.equal(rpcErr.name, 'RpcAuthError');

          // 3. Confirm original error remains accessible internally via .cause
          assert.ok(rpcErr.cause !== undefined && rpcErr.cause !== null, 'Original error must be accessible via .cause');
          const rawCause = rpcErr.cause as Record<string, unknown>;
          const rawInfo = rawCause.info as Record<string, unknown> | undefined;
          assert.ok(
            String(rawCause.message || '').includes(rawSecret) ||
            String(rawInfo?.requestUrl || '').includes(rawSecret),
            'Raw error inside cause must be preserved internally'
          );

          // 4. Confirm cause is non-enumerable
          const descriptor = Object.getOwnPropertyDescriptor(rpcErr, 'cause');
          assert.equal(descriptor?.enumerable, false, 'cause property descriptor must have enumerable: false');
          assert.ok(!Object.keys(rpcErr).includes('cause'), 'Object.keys() must not contain cause');

          // 5. Confirm JSON.stringify(thrownError) does NOT contain the secret
          const serialized = JSON.stringify(rpcErr);
          assert.ok(!serialized.includes(rawSecret), `JSON.stringify must not leak secret. Serialized was: ${serialized}`);
          assert.ok(!serialized.includes('requestUrl'), 'JSON.stringify must not serialize raw cause.info');

          return true;
        }
      );

      await new Promise<void>(resolve => server.close(() => resolve()));
    });
  });
});

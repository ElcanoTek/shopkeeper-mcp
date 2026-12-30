import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { LEGACY_VERSIONS, MAX_LINE_BYTES, MODERN_VERSION, SERVER_INFO } from '../src/server.mjs';

const BIN = fileURLToPath(new URL('../bin/shopkeeper-mcp.mjs', import.meta.url));
const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');

/** Run the real server, feed it `input`, close stdin, and check that stdout holds only JSON-RPC. */
function run(input) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BIN], { stdio: 'pipe', timeout: 20_000 });
    const out = [];
    const err = [];
    child.stdout.on('data', (d) => out.push(d));
    child.stderr.on('data', (d) => err.push(d));
    child.on('error', reject);
    child.on('close', (code) => {
      try {
        const stdout = Buffer.concat(out).toString('utf8');
        assert.equal(code, 0);
        assert.equal(Buffer.concat(err).toString(), '');
        assert.ok(stdout === '' || stdout.endsWith('\n'));
        const replies = stdout.split('\n').slice(0, -1).map((line) => JSON.parse(line));
        for (const r of replies.flat()) {
          assert.equal(r.jsonrpc, '2.0');
          assert.ok('id' in r);
          assert.ok('result' in r !== 'error' in r);
        }
        resolve(replies);
      } catch (error) {
        reject(error);
      }
    });
    child.stdin.end(input);
  });
}

const lines = (...messages) => messages.map((m) => `${typeof m === 'string' ? m : JSON.stringify(m)}\n`).join('');
const req = (id, method, params) => ({ jsonrpc: '2.0', id, method, ...(params && { params }) });
const init = (protocolVersion = '2025-11-25') =>
  req('init', 'initialize', { protocolVersion, capabilities: {}, clientInfo: { name: 'test', version: '1' } });
const initialized = { jsonrpc: '2.0', method: 'notifications/initialized' };
const call = (id, name, args) => req(id, 'tools/call', { name, arguments: args });
/** Open a legacy session, send messages, and return the replies after `initialize`. */
const session = async (...messages) => (await run(lines(init(), initialized, ...messages))).slice(1);

const CALLS = {
  unit_economics: [{ price: 30, productionCost: 10 }, (r) => assert.equal(r.grossProfit, 18.83)],
  ad_test_budget: [
    { orderValue: 60, grossProfitPerOrder: 30, testBudget: 210, costPerClick: 0.5 },
    (r) => assert.equal(r.breakEvenRoas, 2),
  ],
  book_cover_dimensions: [
    { trimWidthIn: 6, trimHeightIn: 9, pageCount: 300 },
    (r) => assert.equal(r.fullCoverWidth.inches, 12.9256),
  ],
  build_utm_url: [
    { baseUrl: 'https://example.com', source: 'x', medium: 'social', campaign: 'launch' },
    (r) => assert.equal(r.url, 'https://example.com/?utm_source=x&utm_medium=social&utm_campaign=launch'),
  ],
  prelaunch_audit: [
    {
      priceCoversLandedCost: true, testedCheckout: false, refundPolicyReady: true,
      salesTaxChecked: true, humanApprovalForSpend: true, sampleInspected: true,
    },
    (r) => assert.equal(r.readinessScore, 83),
  ],
};

describe('legacy handshake', () => {
  test('initialize, then silence for notifications', async () => {
    const replies = await run(lines(init(), initialized, { jsonrpc: '2.0', method: 'notifications/whatever' }));
    assert.equal(replies.length, 1);
    assert.equal(replies[0].id, 'init');
    assert.equal(replies[0].result.protocolVersion, '2025-11-25');
    assert.deepEqual(replies[0].result.capabilities, { tools: {} });
    assert.deepEqual(replies[0].result.serverInfo, SERVER_INFO);
  });

  test('negotiates known versions and falls back for unknown ones', async () => {
    const asked = [...LEGACY_VERSIONS, '1999-01-01', MODERN_VERSION];
    const replies = await run(lines(...asked.map((v) => init(v))));
    assert.deepEqual(replies.map((r) => r.result.protocolVersion), [...LEGACY_VERSIONS, '2025-11-25', '2025-11-25']);
  });

  test('ping works before initialize, tools do not', async () => {
    const [ping, list, bad] = await run(lines(req(1, 'ping'), req(2, 'tools/list'), req(3, 'initialize', {})));
    assert.deepEqual(ping.result, {});
    assert.equal(list.error.code, -32602);
    assert.equal(bad.error.code, -32602);
  });

  test('tools/list returns the five tools', async () => {
    const [reply] = await session(req(1, 'tools/list'));
    assert.deepEqual(reply.result.tools.map((t) => t.name), Object.keys(CALLS));
    for (const tool of reply.result.tools) {
      assert.equal(tool.inputSchema.type, 'object');
      assert.equal(tool.annotations.readOnlyHint, true);
      assert.ok(!('run' in tool));
    }
  });

  for (const [name, [args, check]] of Object.entries(CALLS)) {
    test(`tools/call ${name}`, async () => {
      const [{ id, result }] = await session(call(7, name, args));
      assert.equal(id, 7);
      assert.equal(result.isError, false);
      check(result.structuredContent);
      assert.equal(result.content[0].text, result.structuredContent.summary);
      assert.deepEqual(JSON.parse(result.content[1].text), result.structuredContent);
    });
  }

  test('batches work only in 2025-03-26', async () => {
    const batch = [req(1, 'ping'), initialized, req(2, 'ping')];
    const old = await run(lines(init('2025-03-26'), batch, [initialized], []));
    assert.deepEqual(old[1].map((r) => r.id), [1, 2]);
    assert.equal(old.length, 3); // the notification-only batch gets no reply
    assert.equal(old[2].error.code, -32600);
    const [current] = await session(batch);
    assert.equal(current.error.code, -32600);
  });
});

describe('modern stateless protocol', () => {
  const meta = (version = MODERN_VERSION) => ({
    'io.modelcontextprotocol/protocolVersion': version,
    'io.modelcontextprotocol/clientCapabilities': {},
  });

  test('discover, list and call without a handshake', async () => {
    const [discover, list, ok, bad] = await run(
      lines(
        req(1, 'server/discover', { _meta: meta() }),
        req(2, 'tools/list', { _meta: meta() }),
        req(3, 'tools/call', { _meta: meta(), name: 'unit_economics', arguments: CALLS.unit_economics[0] }),
        req(4, 'tools/call', { _meta: meta(), name: 'unit_economics', arguments: {} }),
      ),
    );
    assert.ok(discover.result.supportedVersions.includes(MODERN_VERSION));
    assert.equal(list.result.tools.length, 5);
    assert.equal(ok.result.structuredContent.grossProfit, 18.83);
    assert.equal(bad.result.isError, true);
    for (const { result } of [discover, list, ok, bad]) {
      assert.equal(result.resultType, 'complete');
      assert.deepEqual(result._meta['io.modelcontextprotocol/serverInfo'], SERVER_INFO);
    }
    for (const { result } of [discover, list]) {
      assert.ok(result.ttlMs > 0);
      assert.equal(result.cacheScope, 'public');
    }
  });

  test('rejects unknown versions, incomplete metadata and removed methods', async () => {
    const [version, capabilities, ping] = await run(
      lines(
        req(1, 'tools/list', { _meta: meta('1900-01-01') }),
        req(2, 'tools/list', { _meta: { 'io.modelcontextprotocol/protocolVersion': MODERN_VERSION } }),
        req(3, 'ping', { _meta: meta() }),
      ),
    );
    assert.equal(version.error.code, -32022);
    assert.equal(version.error.data.requested, '1900-01-01');
    assert.ok(version.error.data.supported.includes(MODERN_VERSION));
    assert.equal(capabilities.error.code, -32602);
    assert.equal(ping.error.code, -32601);
  });
});

describe('errors', () => {
  test('bad arguments are tool errors the model can fix', async () => {
    const replies = await session(
      call(1, 'unit_economics', { price: -1, productionCost: 1 }),
      '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"unit_economics","arguments":{"price":1e999,"productionCost":1}}}',
      call(3, 'build_utm_url', { baseUrl: 'http://example.com', source: 'a', medium: 'b', campaign: 'c' }),
      call(4, 'prelaunch_audit'),
      call(5, 'prelaunch_audit', [true]),
    );
    assert.equal(replies.length, 5);
    for (const { result } of replies) {
      assert.equal(result.isError, true);
      assert.match(result.content[0].text, /^Invalid input: /);
      assert.ok(!('structuredContent' in result));
    }
  });

  test('protocol errors use standard codes', async () => {
    const replies = await session(
      call(1, 'no_such_tool', {}),
      call(2, '__proto__', {}),
      req(3, 'tools/call'),
      req(4, 'resources/list'),
      { jsonrpc: '2.0', id: 5, method: 'tools/list', params: [1] },
      { jsonrpc: '1.0', id: 6, method: 'ping' },
      { jsonrpc: '2.0', id: null, method: 'ping' },
      { jsonrpc: '2.0', id: { a: 1 }, method: 'ping' },
      '{not json',
      '42',
    );
    assert.deepEqual(
      replies.map((r) => [r.id, r.error.code]),
      [[1, -32602], [2, -32602], [3, -32602], [4, -32601], [5, -32602], [6, -32600], [null, -32600], [null, -32600], [null, -32700], [null, -32600]],
    );
    assert.ok(!JSON.stringify(replies).includes('no_such_tool'));
  });

  test('stray responses are ignored', async () => {
    const replies = await session({ jsonrpc: '2.0', id: 1, result: {} }, req(2, 'ping'));
    assert.deepEqual(replies.map((r) => r.id), [2]);
  });
});

describe('framing', () => {
  test('handles CRLF, blank lines and a missing final newline', async () => {
    const replies = await run(`${JSON.stringify(init())}\r\n\r\n\n${JSON.stringify(req(2, 'ping'))}`);
    assert.deepEqual(replies.map((r) => r.id), ['init', 2]);
  });

  test('survives oversized lines, bad UTF-8 and deep nesting', async () => {
    const replies = await run(
      Buffer.concat([
        Buffer.from(`"${'x'.repeat(MAX_LINE_BYTES * 3)}"\n`),
        Buffer.from([0x22, 0xff, 0xfe, 0x22, 0x0a]),
        Buffer.from(`${'['.repeat(500_000)}\n`),
        Buffer.from(lines(req(9, 'ping'))),
      ]),
    );
    assert.deepEqual(replies.map((r) => r.error?.code), [-32600, -32600, -32700, undefined]);
    assert.equal(replies[3].id, 9);
  });

  test('replies while stdin is still open, even when input arrives in pieces', async () => {
    const child = spawn(process.execPath, [BIN], { stdio: 'pipe', timeout: 20_000 });
    let out = '';
    const reply = new Promise((resolve) => {
      child.stdout.on('data', (d) => {
        out += d;
        if (out.includes('\n')) resolve(JSON.parse(out));
      });
    });
    const closed = new Promise((resolve) => child.on('close', resolve));
    const bytes = Buffer.from(lines({ jsonrpc: '2.0', id: 'é', method: 'ping' }));
    const split = bytes.indexOf(0xc3) + 1; // in the middle of the two-byte é
    child.stdin.write(bytes.subarray(0, split));
    await new Promise((resolve) => setTimeout(resolve, 100));
    child.stdin.write(bytes.subarray(split));
    assert.equal((await reply).id, 'é');
    child.stdin.end();
    assert.equal(await closed, 0);
  });

  test('answers a large burst in order', async () => {
    const ids = Array.from({ length: 3000 }, (_, i) => i);
    const replies = await session(...ids.map((id) => call(id, 'prelaunch_audit', CALLS.prelaunch_audit[0])));
    assert.deepEqual(replies.map((r) => r.id), ids);
  });
});

describe('package', () => {
  const pkg = JSON.parse(read('../package.json'));

  test('version matches and there are no dependencies', () => {
    assert.equal(SERVER_INFO.version, pkg.version);
    for (const key of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) assert.ok(!(key in pkg));
  });

  test('source imports nothing but its own files and uses no network or eval', () => {
    for (const file of ['../src/tools.mjs', '../src/server.mjs', '../bin/shopkeeper-mcp.mjs']) {
      const source = read(file);
      for (const [, from] of source.matchAll(/\bfrom\s+'([^']+)'/g)) assert.match(from, /^\.\.?\//);
      assert.doesNotMatch(source, /\bimport\s*\(|\brequire\s*\(|\bfetch\s*\(|\beval\s*\(|new Function|WebSocket|console\.|getBuiltinModule/);
    }
  });
});

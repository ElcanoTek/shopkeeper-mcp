// MCP over stdio: one JSON-RPC 2.0 message per line. Only protocol messages go to stdout.
//
// Speaks both MCP eras, as the 2026-07-28 spec allows:
//   legacy  the client opens with `initialize` (2025-11-25 and earlier)
//   modern  every request carries its protocol version in `_meta` (2026-07-28)

import { TOOLS, ToolInputError, callTool, hasTool } from './tools.mjs';

export const SERVER_INFO = { name: 'shopkeeper-mcp', title: 'Shopkeeper', version: '0.1.0' };
export const MODERN_VERSION = '2026-07-28';
export const LEGACY_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
export const MAX_LINE_BYTES = 1024 * 1024;
const MAX_BATCH = 50;

const INSTRUCTIONS =
  'Exact math for small shops. Call these tools instead of estimating margins, ad break-evens, book cover sizes or tracking links. Pass on any warnings to the user. Nothing here spends money, saves data or uses the network.';

const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;
const INTERNAL_ERROR = -32603;
const UNSUPPORTED_VERSION = -32022;

const META = 'io.modelcontextprotocol/';
const CAPABILITIES = { tools: {} };
const CACHE = { ttlMs: 3_600_000, cacheScope: 'public' };

const TOOL_LIST = TOOLS.map(({ name, title, description, inputSchema }) => ({
  name,
  title,
  description,
  inputSchema,
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
}));

class RpcError extends Error {
  constructor(code, message, data) {
    super(message);
    this.code = code;
    this.data = data;
  }
}

const isObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);
const isId = (v) => typeof v === 'string' || Number.isSafeInteger(v);
const failure = (id, code, message, data) => ({
  jsonrpc: '2.0',
  id,
  error: { code, message, ...(data && { data }) },
});

function runTool(params) {
  if (typeof params.name !== 'string') throw new RpcError(INVALID_PARAMS, 'tools/call needs a tool name.');
  if (!hasTool(params.name)) {
    throw new RpcError(INVALID_PARAMS, `Unknown tool. Available tools: ${TOOLS.map((t) => t.name).join(', ')}.`);
  }
  try {
    const result = callTool(params.name, params.arguments);
    return {
      content: [
        { type: 'text', text: result.summary },
        { type: 'text', text: JSON.stringify(result, null, 2) },
      ],
      structuredContent: result,
      isError: false,
    };
  } catch (error) {
    if (!(error instanceof ToolInputError)) throw error;
    return { content: [{ type: 'text', text: `Invalid input: ${error.message}` }], isError: true };
  }
}

/** One client connection. `handleLine` takes a line of input and returns a line of output, or null. */
export function createSession() {
  let legacyVersion = null; // set by `initialize`

  function legacy(method, params) {
    if (method === 'ping') return {};
    if (method === 'initialize') {
      if (typeof params.protocolVersion !== 'string') {
        throw new RpcError(INVALID_PARAMS, 'initialize needs a protocolVersion.');
      }
      legacyVersion = LEGACY_VERSIONS.includes(params.protocolVersion) ? params.protocolVersion : LEGACY_VERSIONS[0];
      return {
        protocolVersion: legacyVersion,
        capabilities: CAPABILITIES,
        serverInfo: SERVER_INFO,
        instructions: INSTRUCTIONS,
      };
    }
    if (method !== 'tools/list' && method !== 'tools/call') {
      throw new RpcError(METHOD_NOT_FOUND, 'Method not found.');
    }
    if (!legacyVersion) {
      throw new RpcError(INVALID_PARAMS, `Send initialize first, or include ${META}protocolVersion in _meta.`);
    }
    return method === 'tools/list' ? { tools: TOOL_LIST } : runTool(params);
  }

  function modern(method, params) {
    const version = params._meta[`${META}protocolVersion`];
    if (typeof version !== 'string') {
      throw new RpcError(INVALID_PARAMS, `${META}protocolVersion must be a string.`);
    }
    if (version !== MODERN_VERSION) {
      throw new RpcError(UNSUPPORTED_VERSION, 'Unsupported protocol version', {
        supported: [MODERN_VERSION, ...LEGACY_VERSIONS],
        requested: version.slice(0, 32),
      });
    }
    if (!isObject(params._meta[`${META}clientCapabilities`])) {
      throw new RpcError(INVALID_PARAMS, `${META}clientCapabilities is required in _meta.`);
    }
    const reply = (result) => ({
      resultType: 'complete',
      ...result,
      _meta: { [`${META}serverInfo`]: SERVER_INFO },
    });
    switch (method) {
      case 'server/discover':
        return reply({
          supportedVersions: [MODERN_VERSION, ...LEGACY_VERSIONS],
          capabilities: CAPABILITIES,
          instructions: INSTRUCTIONS,
          ...CACHE,
        });
      case 'tools/list':
        return reply({ tools: TOOL_LIST, ...CACHE });
      case 'tools/call':
        return reply(runTool(params));
      default:
        throw new RpcError(METHOD_NOT_FOUND, 'Method not found.');
    }
  }

  function handleMessage(message) {
    if (!isObject(message)) return failure(null, INVALID_REQUEST, 'Expected a JSON-RPC 2.0 request object.');
    const hasId = Object.hasOwn(message, 'id');
    const id = isId(message.id) ? message.id : null;
    if (message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
      // This server sends no requests, so a stray response needs no answer.
      if (Object.hasOwn(message, 'result') || Object.hasOwn(message, 'error')) return null;
      return failure(id, INVALID_REQUEST, 'Expected a JSON-RPC 2.0 request object.');
    }
    if (!hasId) return null; // notifications never get a response
    if (id === null) return failure(null, INVALID_REQUEST, 'Request id must be a string or a whole number.');

    try {
      const params = message.params ?? {};
      if (!isObject(params)) throw new RpcError(INVALID_PARAMS, 'params must be an object.');
      const isModern = isObject(params._meta) && Object.hasOwn(params._meta, `${META}protocolVersion`);
      const result = isModern ? modern(message.method, params) : legacy(message.method, params);
      return { jsonrpc: '2.0', id, result };
    } catch (error) {
      if (error instanceof RpcError) return failure(id, error.code, error.message, error.data);
      process.stderr.write(`shopkeeper-mcp: internal error: ${error?.stack ?? 'unknown'}\n`);
      return failure(id, INTERNAL_ERROR, 'Internal error.');
    }
  }

  function handleLine(line) {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return JSON.stringify(failure(null, PARSE_ERROR, 'Parse error: each line must be one JSON message.'));
    }
    // Batches exist only in the 2025-03-26 revision.
    if (Array.isArray(message) && legacyVersion === '2025-03-26' && message.length > 0 && message.length <= MAX_BATCH) {
      const replies = message.map(handleMessage).filter(Boolean);
      return replies.length ? JSON.stringify(replies) : null;
    }
    const reply = handleMessage(message);
    return reply && JSON.stringify(reply);
  }

  return { handleLine };
}

/** Yield input lines as text, or null for a line that is too long or is not valid UTF-8. */
async function* readLines(input) {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let parts = [];
  let size = 0; // bytes in the current line, including any that were dropped
  const add = (bytes) => {
    size += bytes.length;
    if (size > MAX_LINE_BYTES) parts = [];
    else parts.push(bytes);
  };
  const take = () => {
    let line = null;
    if (size <= MAX_LINE_BYTES) {
      try {
        line = decoder.decode(Buffer.concat(parts));
      } catch {
        // Not UTF-8: leave it null.
      }
    }
    parts = [];
    size = 0;
    return line;
  };
  for await (const chunk of input) {
    let start = 0;
    for (let end; (end = chunk.indexOf(10, start)) !== -1; start = end + 1) {
      add(chunk.subarray(start, end));
      yield take();
    }
    if (start < chunk.length) add(chunk.subarray(start));
  }
  if (size) yield take();
}

/** Answer requests from `input` on `output` until `input` ends. */
export async function serve(input, output) {
  const session = createSession();
  for await (const line of readLines(input)) {
    if (line !== null && line.trim() === '') continue;
    const reply =
      line === null
        ? JSON.stringify(failure(null, INVALID_REQUEST, `Each message must be UTF-8 and at most ${MAX_LINE_BYTES} bytes.`))
        : session.handleLine(line);
    // Wait for a slow reader instead of queueing replies in memory.
    if (reply && !output.write(`${reply}\n`)) await new Promise((resolve) => output.once('drain', resolve));
  }
}

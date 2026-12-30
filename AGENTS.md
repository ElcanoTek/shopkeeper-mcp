# Working on shopkeeper-mcp

A local MCP server with five pure math tools. Read `README.md` for what it does.

## Commands

```sh
node --test tests/*.test.mjs
node ./bin/shopkeeper-mcp.mjs    # speaks JSON-RPC on stdin and stdout
```

## Layout

- `src/tools.mjs`: the tools, their JSON Schemas and the validator. Pure functions only.
- `src/server.mjs`: JSON-RPC, MCP versions and line framing. No business math.
- `bin/shopkeeper-mcp.mjs`: connects the server to stdin and stdout.
- `tests/`: `tools.test.mjs` checks the math. `server.test.mjs` starts the real process.

## Rules

- No npm dependencies, including dev dependencies. No network, file access, clock or randomness in `src/`.
- Only JSON-RPC goes to stdout. Diagnostics go to stderr.
- Every input needs a type, a description and limits in its schema. The validator enforces them.
- Never repeat caller-supplied text in an error message. It could carry instructions to a model.
- Bad arguments are `isError` tool results. Bad protocol messages are JSON-RPC errors.
- Round for the shopkeeper's safety: minimum prices and break-even ROAS round up, spending caps round down.
- Work out expected test values by hand. Do not paste them from the output.
- Check fees and paper thickness against the vendor's own page before changing them, and update the README table too.
- Keep the version in `package.json` and `SERVER_INFO` the same. A test checks this.
- Keep both MCP eras working: the `initialize` handshake and the stateless 2026-07-28 protocol.

## Voice

Plain, warm and short. Write for someone running a small shop who may not code.

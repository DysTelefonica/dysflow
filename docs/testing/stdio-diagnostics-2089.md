# Recoverable I/O diagnostics on stdio

MCP clients parse each nonempty stdout line as JSON-RPC. CLI consumers may
also parse stdout as machine-readable output. The shared
[diagnostic helper](../../src/core/utils/log-swallowed-io-error.ts) writes to
stderr instead. Capture the streams separately; merging them defeats framing.

A diagnostic such as `[dysflow:swallowed-io:access-operation-registry:read] EACCES`
identifies the failing operation and a safe error category. The helper does not
print exception messages, stack traces or arbitrary error codes. Callers must
use stable site identifiers without paths or user input.

The [stdio regression](../../test/adapters/mcp/stdio-swallowed-io-2089.test.ts)
launches an isolated SDK server with the production size guard and registry.
A denied registry read returns an empty
list and emits a diagnostic. The client then sends a ping and checks its response
ID. No Access instance, database or production registry is required.

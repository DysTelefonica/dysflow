import { registerHooks } from "node:module";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema } from "@modelcontextprotocol/sdk/types.js";

// Resolve local .js imports to TypeScript sources for Node's native type stripping.
const sourceRoot = new URL("../../../../src/", import.meta.url).href;
registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith(".") && specifier.endsWith(".js") && context.parentURL) {
      const url = new URL(specifier, context.parentURL);
      if (url.href.startsWith(sourceRoot)) return next(url.href.replace(/\.js$/, ".ts"), context);
    }
    return next(specifier, context);
  },
});

const { SizeLimitTransform, DEFAULT_MAX_REQUEST_BYTES } = await import(
  "../../../../src/adapters/mcp/stdio-size-guard.js"
);
const { nodeRegistryFileSystem } = await import(
  "../../../../src/adapters/operations/node-registry-file-system.js"
);
const { FileAccessOperationRegistry } = await import(
  "../../../../src/core/operations/access-operation-registry.js"
);

const registry = new FileAccessOperationRegistry({
  filePath: "operations.json",
  fileSystem: {
    ...nodeRegistryFileSystem,
    async readFile() {
      throw Object.assign(new Error("access denied: private-sentinel"), { code: "EACCES" });
    },
  },
});

const server = new McpServer({ name: "registry-probe", version: "1" });
server.server.registerCapabilities({ tools: {} });
server.server.setRequestHandler(CallToolRequestSchema, async () => {
  const records = await registry.listRecent();
  return { content: [{ type: "text", text: JSON.stringify(records) }], isError: false };
});

const input = process.stdin.pipe(new SizeLimitTransform(DEFAULT_MAX_REQUEST_BYTES, process.stdout));
await server.connect(new StdioServerTransport(input, process.stdout));

import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { expect, it } from "vitest";

it("keeps stdout JSON-RPC only and answers the next request after a failed registry read", async () => {
  // A real process exercises Node's console routing, unlike an in-memory SDK transport.
  const child = spawn(process.execPath, ["test/adapters/mcp/fixtures/stdio-swallowed-io-2089.ts"], {
    timeout: 12000,
  });
  const closed = once(child, "close");
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (chunk) => {
    stderr += chunk;
  });
  const send = (request: object) =>
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...request })}\n`);
  const responses = [];
  try {
    send({
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "probe", version: "1" },
      },
    });
    for await (const line of createInterface({ input: child.stdout })) {
      if (!line.trim()) continue;
      const response = JSON.parse(line);
      expect(response.jsonrpc).toBe("2.0");
      responses.push(response);
      if (response.id === 1) {
        send({ method: "notifications/initialized" });
        send({ id: 2, method: "tools/call", params: { name: "read_registry", arguments: {} } });
      } else if (response.id === 2) {
        send({ id: 3, method: "ping" });
      } else if (response.id === 3) {
        child.stdin.end();
      }
    }
    expect(await closed, stderr).toEqual([0, null]);
    expect(responses).toMatchObject([
      { id: 1, result: { serverInfo: { name: "registry-probe" } } },
      { id: 2, result: { content: [{ type: "text", text: "[]" }] } },
      { id: 3, result: {} },
    ]);
    expect(stderr).toContain("[dysflow:swallowed-io:access-operation-registry:read] EACCES");
    expect(stderr).not.toContain("private-sentinel");
    expect(JSON.stringify(responses)).not.toContain("private-sentinel");
  } finally {
    child.kill();
    await closed;
  }
});

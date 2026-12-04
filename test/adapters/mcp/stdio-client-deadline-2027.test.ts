/**
 * Issue #2027 — a long tool call must not leave the MCP client blind.
 * Observable behavior at the MCP port: keepalive progress while a tool runs,
 * and an invocation record when the client abandons the call.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";
import type {
  InvocationTelemetryEntry,
  InvocationTelemetryRecorder,
} from "../../../src/adapters/mcp/invocation-telemetry.js";
import { startWithSdkServer } from "../../../src/adapters/mcp/stdio.js";
import type { DysflowMcpTool } from "../../../src/adapters/mcp/tools.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const okResult = { content: [{ type: "text" as const, text: "done" }], isError: false };

async function harness(tools: DysflowMcpTool[], recorder?: InvocationTelemetryRecorder) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const serverDone = startWithSdkServer(tools, serverTransport, { invocationRecorder: recorder });
  const client = new Client({ name: "deadline-test", version: "1" }, { capabilities: {} });
  await client.connect(clientTransport);
  return {
    client,
    close: async () => {
      await client.close();
      await serverDone.catch(() => undefined);
    },
  };
}

const slowTool = (name: string, ms: number): DysflowMcpTool => ({
  name,
  description: "slow",
  handler: async () => {
    await sleep(ms);
    return okResult;
  },
});

afterEach(() => {
  delete process.env.DYSFLOW_PROGRESS_HEARTBEAT_MS;
  delete process.env.DYSFLOW_ABANDONED_RECORD_GRACE_MS;
});

describe("MCP client deadline keepalive (#2027)", () => {
  it("sends increasing heartbeat progress while a long tool runs", async () => {
    process.env.DYSFLOW_PROGRESS_HEARTBEAT_MS = "20";
    const { client, close } = await harness([slowTool("verify_code", 150)]);
    try {
      const events: Array<{ progress: number; message?: string }> = [];
      const result = await client.callTool({ name: "verify_code", arguments: {} }, undefined, {
        onprogress: (n) => events.push({ progress: n.progress, message: n.message }),
      });
      expect(result.isError).toBeFalsy();
      expect(events.length).toBeGreaterThanOrEqual(2);
      for (let i = 1; i < events.length; i++) {
        expect(events[i]?.progress).toBeGreaterThan(events[i - 1]?.progress ?? 0);
      }
      expect(events[0]?.message).toContain("verify_code");
    } finally {
      await close();
    }
  });

  it("sends no heartbeat without a progressToken-capable call or after completion", async () => {
    process.env.DYSFLOW_PROGRESS_HEARTBEAT_MS = "20";
    const { client, close } = await harness([slowTool("verify_code", 80)]);
    try {
      const events: unknown[] = [];
      await client.callTool({ name: "verify_code", arguments: {} }, undefined, {
        onprogress: (n) => events.push(n),
      });
      const seen = events.length;
      await sleep(100);
      expect(events.length).toBe(seen);
    } finally {
      await close();
    }
  });

  it("leaves test_vba progress to the tool (no heartbeat)", async () => {
    process.env.DYSFLOW_PROGRESS_HEARTBEAT_MS = "20";
    const { client, close } = await harness([slowTool("test_vba", 100)]);
    try {
      const events: unknown[] = [];
      await client.callTool({ name: "test_vba", arguments: {} }, undefined, {
        onprogress: (n) => events.push(n),
      });
      expect(events).toHaveLength(0);
    } finally {
      await close();
    }
  });

  it("records a fallback only when the handler outlives the abort by the grace period", async () => {
    process.env.DYSFLOW_ABANDONED_RECORD_GRACE_MS = "30";
    const recorded: InvocationTelemetryEntry[] = [];
    const recorder: InvocationTelemetryRecorder = {
      record: async (entry) => {
        recorded.push(entry);
      },
    };
    const { client, close } = await harness([slowTool("verify_code", 400)], recorder);
    try {
      const ac = new AbortController();
      const call = client
        .callTool({ name: "verify_code", arguments: {} }, undefined, { signal: ac.signal })
        .catch(() => undefined);
      await sleep(50);
      ac.abort();
      await call;
      await sleep(120);
      expect(recorded).toHaveLength(1);
      expect(recorded[0]).toMatchObject({
        tool: "verify_code",
        outcome: "error",
        errorCode: "MCP_REQUEST_CANCELLED",
      });
      expect(recorded[0]?.durationMs).toBeGreaterThanOrEqual(40);
    } finally {
      await close();
    }
  });

  it("records once with the handler's own outcome when it honors the abort (#1834)", async () => {
    process.env.DYSFLOW_ABANDONED_RECORD_GRACE_MS = "30";
    const recorded: InvocationTelemetryEntry[] = [];
    const tool: DysflowMcpTool = {
      name: "query_sql",
      description: "abortable",
      handler: async (_i, ctx) => {
        await new Promise<void>((r) => ctx?.signal?.addEventListener("abort", () => r()));
        return {
          content: [{ type: "text", text: "RUNNER_ABORTED" }],
          isError: true,
          error: { code: "RUNNER_ABORTED", message: "aborted" },
        };
      },
    };
    const { client, close } = await harness([tool], {
      record: async (e) => {
        recorded.push(e);
      },
    });
    try {
      const ac = new AbortController();
      const call = client
        .callTool({ name: "query_sql", arguments: {} }, undefined, { signal: ac.signal })
        .catch(() => undefined);
      await sleep(30);
      ac.abort();
      await call;
      await sleep(100);
      expect(recorded).toHaveLength(1);
      expect(recorded[0]?.errorCode).toBe("RUNNER_ABORTED");
    } finally {
      await close();
    }
  });

  it("still records exactly one entry for a call that completes normally", async () => {
    const recorded: InvocationTelemetryEntry[] = [];
    const { client, close } = await harness([slowTool("verify_code", 10)], {
      record: async (e) => {
        recorded.push(e);
      },
    });
    try {
      await client.callTool({ name: "verify_code", arguments: {} });
      expect(recorded).toHaveLength(1);
      expect(recorded[0]).toMatchObject({ outcome: "ok", failureClass: "none" });
    } finally {
      await close();
    }
  });
});

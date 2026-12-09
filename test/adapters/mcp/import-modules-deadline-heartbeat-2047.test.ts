/**
 * Issue #2047 — a long multi-module `import_modules` call either stays alive
 * past the MCP client's single-interval request timeout via progress heartbeats,
 * or (when the client does not renew on progress and cancels early) keeps the
 * active transactional import visible on the canonical `.accdb` (`list_access_operations`
 * + `WRITE_LOCKED_BY_RUNNING_OP`) and records its post-cancel completion in `logs`.
 */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { diagnoseProjectConfig } from "../../../src/adapters/config/project-config-diagnostic.js";
import type {
  InvocationTelemetryEntry,
  InvocationTelemetryRecorder,
} from "../../../src/adapters/mcp/invocation-telemetry.js";
import { startWithSdkServer } from "../../../src/adapters/mcp/stdio.js";
import { createDysflowMcpTools } from "../../../src/adapters/mcp/tools.js";
import { nodeRegistryFileSystem } from "../../../src/adapters/operations/node-registry-file-system.js";
import { VbaSyncAdapter } from "../../../src/adapters/vba-sync/vba-sync-adapter.js";
import { successResult } from "../../../src/core/contracts/index.js";
import { createProjectAccessOperationRegistry } from "../../../src/core/operations/access-operation-registry.js";
import { noopPreflightCleanup } from "../../_helpers/noop-preflight-cleanup.js";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("import_modules MCP deadline heartbeats and background transactional tracking (#2047)", () => {
  let root: string;
  let binaryPath: string;
  let srcDir: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "dysflow-2047-"));
    await writeFile(join(root, ".git"), "gitdir: fixture");
    await mkdir(join(root, ".dysflow"), { recursive: true });
    srcDir = join(root, "src");
    await mkdir(join(srcDir, "modules"), { recursive: true });
    binaryPath = join(root, "Expedientes.accdb");
    await writeFile(binaryPath, "seed-binary");
    await writeFile(
      join(root, ".dysflow", "project.json"),
      JSON.stringify({
        id: "expedientes",
        accessPath: "Expedientes.accdb",
        destinationRoot: "src",
        timeoutMs: 300_000,
        capabilities: { allowWrites: true },
      }),
    );
    await writeFile(
      join(srcDir, "modules", "ModBatch.bas"),
      [
        'Attribute VB_Name = "ModBatch"',
        "Option Compare Database",
        "Option Explicit",
        "Public Sub Ping()",
        "End Sub",
        "",
      ].join("\r\n"),
    );
  });

  afterEach(async () => {
    delete process.env.DYSFLOW_PROGRESS_HEARTBEAT_MS;
    delete process.env.DYSFLOW_ABANDONED_RECORD_GRACE_MS;
    await rm(root, { recursive: true, force: true });
  });

  it("keeps a multi-module import_modules call alive past the client request timeout when resetTimeoutOnProgress is enabled", async () => {
    process.env.DYSFLOW_PROGRESS_HEARTBEAT_MS = "20";
    const operationRegistry = createProjectAccessOperationRegistry({
      projectRoot: root,
      fileSystem: nodeRegistryFileSystem,
    });
    const vbaSync = new VbaSyncAdapter({
      cwd: root,
      operationRegistry,
      preflightCleanup: noopPreflightCleanup(),
      env: {},
      executor: async () => {
        // 170 ms exceeds the 75 ms single-interval client timeout by >2x.
        await sleep(170);
        return {
          exitCode: 0,
          stdout: `DYSFLOW_RESULT ${JSON.stringify({
            status: "ok",
            results: [{ module: "ModBatch", status: "ok" }],
          })}`,
          stderr: "",
          durationMs: 170,
          timedOut: false,
        };
      },
    });
    const tools = createDysflowMcpTools({
      services: {
        vbaService: { execute: async () => successResult({}) },
        queryService: { execute: async () => successResult({ rows: [] }) },
        diagnosticsService: { run: async () => successResult({ checks: [] }) },
        vbaSyncToolService: vbaSync,
        operationRegistry,
      },
      writes: true,
      cwd: root,
      writeExecutionPolicy: "safe-by-default",
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const serverDone = startWithSdkServer(tools, serverTransport);
    const client = new Client({ name: "pi-like-client", version: "1.0.0" }, { capabilities: {} });
    await client.connect(clientTransport);

    try {
      const heartbeats: number[] = [];
      const result = await client.callTool(
        {
          name: "import_modules",
          arguments: {
            cwd: root,
            projectId: "expedientes",
            destinationRoot: srcDir,
            moduleNames: ["ModBatch"],
            apply: true,
          },
        },
        undefined,
        {
          timeout: 75,
          resetTimeoutOnProgress: true,
          onprogress: (notification) => {
            heartbeats.push(notification.progress);
          },
        },
      );

      expect(result.isError).toBeFalsy();
      expect(heartbeats.length).toBeGreaterThanOrEqual(3);
    } finally {
      await client.close();
      await serverDone.catch(() => undefined);
    }
  });

  it("tracks an in-flight transactional import_modules on the canonical .accdb and tags its post-cancel completion in telemetry", async () => {
    process.env.DYSFLOW_ABANDONED_RECORD_GRACE_MS = "20";
    const recorded: InvocationTelemetryEntry[] = [];
    const recorder: InvocationTelemetryRecorder = {
      record: async (entry) => {
        recorded.push(entry);
      },
    };
    const operationRegistry = createProjectAccessOperationRegistry({
      projectRoot: root,
      fileSystem: nodeRegistryFileSystem,
    });

    let importStartedResolve!: () => void;
    const importStarted = new Promise<void>((resolve) => {
      importStartedResolve = resolve;
    });
    let releaseImport!: () => void;
    const finishImport = new Promise<void>((resolve) => {
      releaseImport = resolve;
    });

    const vbaSync = new VbaSyncAdapter({
      cwd: root,
      operationRegistry,
      markerPollIntervalMs: 10,
      preflightCleanup: noopPreflightCleanup(),
      runOwnedAccessProcesses: {
        processInspector: { getProcess: async () => undefined },
        processKiller: { kill: async () => undefined },
      },
      env: {},
      executor: async (request) => {
        // Simulate PowerShell writing its running marker against request.accessPath
        // (which is the transactional staging copy path).
        if (request.operationFile !== undefined) {
          await mkdir(dirname(request.operationFile), { recursive: true });
          await writeFile(
            request.operationFile,
            `\uFEFF${JSON.stringify({
              operationId: request.operationId,
              action: "Import",
              accessPath: request.accessPath,
              destinationRootAbs: request.destinationRoot,
              accessPid: 999999,
              processStartTime: new Date().toISOString(),
              status: "running",
              updatedAt: new Date().toISOString(),
            })}`,
            "utf8",
          );
        }
        importStartedResolve();
        await finishImport;
        if (request.accessPath !== undefined) {
          await writeFile(request.accessPath, "imported-16-modules");
        }
        return {
          exitCode: 0,
          stdout: `DYSFLOW_RESULT ${JSON.stringify({
            status: "ok",
            results: [{ module: "ModBatch", status: "ok" }],
          })}`,
          stderr: "",
          durationMs: 120,
          timedOut: false,
        };
      },
    });

    const tools = createDysflowMcpTools({
      services: {
        vbaService: { execute: async () => successResult({}) },
        queryService: { execute: async () => successResult({ rows: [] }) },
        diagnosticsService: { run: async () => successResult({ checks: [] }) },
        vbaSyncToolService: vbaSync,
        operationRegistry,
      },
      writes: true,
      cwd: root,
      writeExecutionPolicy: "safe-by-default",
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const serverDone = startWithSdkServer(tools, serverTransport, { invocationRecorder: recorder });
    const client = new Client(
      { name: "no-heartbeat-client", version: "1.0.0" },
      { capabilities: {} },
    );
    await client.connect(clientTransport);

    try {
      const abortController = new AbortController();
      const pendingCall = client
        .callTool(
          {
            name: "import_modules",
            arguments: {
              cwd: root,
              projectId: "expedientes",
              destinationRoot: srcDir,
              moduleNames: ["ModBatch"],
              transactional: true,
              apply: true,
            },
          },
          undefined,
          { signal: abortController.signal },
        )
        .catch(() => undefined);

      await importStarted;
      await sleep(35);

      // Client abandons the call at its deadline while the transactional import is still running.
      abortController.abort();
      await pendingCall;
      await sleep(45);

      // 1. Cancellation telemetry records MCP_REQUEST_CANCELLED pointing at list_access_operations / logs.
      expect(recorded).toHaveLength(1);
      expect(recorded[0]).toMatchObject({
        tool: "import_modules",
        outcome: "error",
        errorCode: "MCP_REQUEST_CANCELLED",
      });

      // 2. While the background transactional import is still running, both the operation
      //    registry and the project write gate identify the canonical Expedientes.accdb!
      const recentWhileRunning = await operationRegistry.listRecent();
      expect(recentWhileRunning[0]?.accessPath).toBe(binaryPath);
      expect(recentWhileRunning[0]?.metadata).toMatchObject({
        toolName: "import_modules",
        stagingAccessPath: expect.stringMatching(/\.dysflow-transactional/),
      });

      const gateWhileRunning = diagnoseProjectConfig(root);
      expect(gateWhileRunning.status).toBe("write-locked-by-running-op");

      // 3. Let the background import complete and verify post-cancel telemetry is recorded.
      releaseImport();
      const deadline = Date.now() + 2_000;
      while (recorded.length < 2 && Date.now() < deadline) {
        await sleep(15);
      }

      expect(recorded).toHaveLength(2);
      expect(recorded[1]).toMatchObject({
        tool: "import_modules",
        outcome: "ok",
        errorCode: null,
        auditEvents: expect.arrayContaining(["completed_after_client_cancel"]),
      });
    } finally {
      releaseImport();
      await sleep(40);
      await client.close();
      await serverDone.catch(() => undefined);
    }
  });
});

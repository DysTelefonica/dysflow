/**
 * Issue #1908 — verify_code (directly and via sync_binary) exports from a
 * disposable snapshot of the database (%TEMP%\dysflow-vba-verify-db-*), and
 * list_vba_modules enumerates components via Access COM. Every such runner
 * invocation must execute as a tracked Access operation scoped to
 * `request.accessPath` so that:
 *
 * - it appears in `list_access_operations` while running;
 * - its recorded `MSACCESS.EXE` PID is reaped immediately on timeout instead
 *   of leaking an orphaned process holding the disposable snapshot open;
 * - a clean run finishes without killing anything and retires the record.
 */

import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type {
  VbaManagerExecutionRequest,
  VbaManagerExecutor,
} from "../../../src/adapters/vba-sync/vba-sync-adapter";
import { VbaSyncAdapter } from "../../../src/adapters/vba-sync/vba-sync-adapter";
import { AccessOperationPreflightCleanupService } from "../../../src/core/operations/access-operation-preflight";
import {
  type AccessOperationRecord,
  InMemoryAccessOperationRegistry,
} from "../../../src/core/operations/access-operation-registry";

const ACCESS_PID = 31_415;
const ACCESS_START = "2026-12-08T19:40:00.000Z";
const SOURCE = 'Attribute VB_Name = "Calculo"\nPublic Sub Calcular()\n    x = 2\nEnd Sub\n';

async function listOperations(service: VbaSyncAdapter): Promise<AccessOperationRecord[]> {
  const listed = await service.execute("list_access_operations", {});
  if (!listed.ok) throw new Error("expected list_access_operations success");
  return (listed.data as { operations: AccessOperationRecord[] }).operations;
}

async function setup(executor: VbaManagerExecutor) {
  const root = await mkdtemp(join(tmpdir(), "dysflow-1908-verify-"));
  const sourceRoot = join(root, "src");
  await mkdir(join(sourceRoot, "modules"), { recursive: true });
  await writeFile(join(sourceRoot, "modules", "Calculo.bas"), SOURCE, "utf8");
  const accessPath = join(root, "front.accdb");
  await writeFile(accessPath, "binary", "utf8");

  const registry = new InMemoryAccessOperationRegistry();
  const killed: number[] = [];
  const processInspector = {
    getProcess: async (pid: number) =>
      pid === ACCESS_PID && !killed.includes(pid)
        ? { pid, name: "MSACCESS.EXE", startTime: ACCESS_START, mainWindowHandle: 0 }
        : undefined,
  };
  const processKiller = {
    kill: async (pid: number) => {
      if (!killed.includes(pid)) {
        killed.push(pid);
      }
    },
  };
  const preflightCleanup = new AccessOperationPreflightCleanupService({
    registry,
    processInspector,
    processKiller,
  });
  const service = new VbaSyncAdapter({
    operationRegistry: registry,
    preflightCleanup,
    runOwnedAccessProcesses: { processInspector, processKiller },
    executor,
    scriptPath: "scripts/dysflow-vba-manager.ps1",
    accessPath,
    destinationRoot: sourceRoot,
    cwd: root,
    env: {},
  });
  return { service, killed, accessPath };
}

async function writeOperationMarker(request: VbaManagerExecutionRequest): Promise<void> {
  if (request.operationFile === undefined) return;
  await mkdir(join(request.operationFile, ".."), { recursive: true });
  await writeFile(
    request.operationFile,
    JSON.stringify({
      operationId: request.operationId,
      accessPid: ACCESS_PID,
      processStartTime: ACCESS_START,
    }),
    "utf8",
  );
}

describe("verify_code, sync_binary, and list_vba_modules track and reap spawned Access processes (#1908)", () => {
  it("tracks the verify_code snapshot export and reaps its Access PID on timeout", async () => {
    const listedDuringRun: AccessOperationRecord[][] = [];
    const { service, killed, accessPath } = await setup(async (request) => {
      await writeOperationMarker(request);
      listedDuringRun.push(await listOperations(service));
      return {
        exitCode: null,
        stdout: "",
        stderr: "",
        durationMs: request.timeoutMs,
        timedOut: true,
      };
    });

    const result = await service.execute("verify_code", { timeoutMs: 30_000 });

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected verify_code timeout failure");
    expect(result.error.code).toBe("VBA_MANAGER_TIMEOUT");
    expect(listedDuringRun).toHaveLength(1);
    const [operation, ...others] = listedDuringRun[0] ?? [];
    expect(others).toEqual([]);
    expect(operation?.metadata).toEqual(
      expect.objectContaining({ toolName: "verify_code", managerAction: "Export" }),
    );
    expect(operation?.accessPath).not.toBe(accessPath);
    expect(killed).toEqual([ACCESS_PID]);
    expect(await listOperations(service)).toEqual([]);
  });

  it("tracks sync_binary's inner verify_code snapshot export and reaps its Access PID on timeout", async () => {
    const listedDuringRun: AccessOperationRecord[][] = [];
    const { service, killed, accessPath } = await setup(async (request) => {
      await writeOperationMarker(request);
      listedDuringRun.push(await listOperations(service));
      return {
        exitCode: null,
        stdout: "",
        stderr: "",
        durationMs: request.timeoutMs,
        timedOut: true,
      };
    });

    const result = await service.execute("sync_binary", {
      apply: false,
      moduleNames: [],
      timeoutMs: 30_000,
    });

    expect(result.ok).toBe(false);
    expect(listedDuringRun).toHaveLength(1);
    const [operation] = listedDuringRun[0] ?? [];
    expect(operation?.accessPath).not.toBe(accessPath);
    expect(killed).toEqual([ACCESS_PID]);
    expect(await listOperations(service)).toEqual([]);
  });

  it("tracks list_vba_modules and reaps its Access PID on timeout", async () => {
    const listedDuringRun: AccessOperationRecord[][] = [];
    const { service, killed, accessPath } = await setup(async (request) => {
      await writeOperationMarker(request);
      listedDuringRun.push(await listOperations(service));
      return {
        exitCode: null,
        stdout: "",
        stderr: "",
        durationMs: request.timeoutMs,
        timedOut: true,
      };
    });

    const result = await service.execute("list_vba_modules", { timeoutMs: 30_000 });

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected list_vba_modules timeout failure");
    expect(result.error.code).toBe("VBA_MANAGER_TIMEOUT");
    expect(listedDuringRun).toHaveLength(1);
    const [operation] = listedDuringRun[0] ?? [];
    expect(operation?.accessPath).toBe(accessPath);
    expect(operation?.metadata).toEqual(
      expect.objectContaining({
        toolName: "list_vba_modules",
        managerAction: "List-VbaModules",
      }),
    );
    expect(killed).toEqual([ACCESS_PID]);
    expect(await listOperations(service)).toEqual([]);
  });

  it("does not reap anything when verify_code finishes cleanly", async () => {
    const listedDuringRun: AccessOperationRecord[][] = [];
    let accessExited = false;
    const root = await mkdtemp(join(tmpdir(), "dysflow-1908-verify-clean-"));
    const sourceRoot = join(root, "src");
    await mkdir(join(sourceRoot, "modules"), { recursive: true });
    await writeFile(join(sourceRoot, "modules", "Calculo.bas"), SOURCE, "utf8");
    const accessPath = join(root, "front.accdb");
    await writeFile(accessPath, "binary", "utf8");

    const registry = new InMemoryAccessOperationRegistry();
    const killed: number[] = [];
    const processInspector = {
      getProcess: async (pid: number) =>
        pid === ACCESS_PID && !accessExited && !killed.includes(pid)
          ? { pid, name: "MSACCESS.EXE", startTime: ACCESS_START, mainWindowHandle: 0 }
          : undefined,
    };
    const processKiller = {
      kill: async (pid: number) => {
        killed.push(pid);
      },
    };
    const service = new VbaSyncAdapter({
      operationRegistry: registry,
      preflightCleanup: new AccessOperationPreflightCleanupService({
        registry,
        processInspector,
        processKiller,
      }),
      runOwnedAccessProcesses: { processInspector, processKiller },
      executor: async (request) => {
        await writeOperationMarker(request);
        listedDuringRun.push(await listOperations(service));
        await mkdir(join(request.destinationRoot, "modules"), { recursive: true });
        await writeFile(join(request.destinationRoot, "modules", "Calculo.bas"), SOURCE, "utf8");
        accessExited = true;
        return {
          exitCode: 0,
          stdout: JSON.stringify({ ok: true, warnings: [] }),
          stderr: "",
          durationMs: 5,
          timedOut: false,
        };
      },
      scriptPath: "scripts/dysflow-vba-manager.ps1",
      accessPath,
      destinationRoot: sourceRoot,
      cwd: root,
      env: {},
    });

    const result = await service.execute("verify_code", { timeoutMs: 30_000 });

    expect(result.ok).toBe(true);
    expect(listedDuringRun.map((operations) => operations.length)).toEqual([1]);
    expect(killed).toEqual([]);
    expect(await listOperations(service)).toEqual([]);
  });
});

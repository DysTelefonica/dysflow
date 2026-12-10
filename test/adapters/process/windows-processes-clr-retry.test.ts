import { beforeEach, describe, expect, it, vi } from "vitest";

const mockExecFile = vi.fn();
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    execFile: (...args: unknown[]) => mockExecFile(...args),
  };
});

import {
  WindowsMsAccessProcessInspector,
  WindowsMsAccessProcessScanner,
  WindowsProcessKiller,
} from "../../../src/adapters/process/windows-processes";

describe("Windows process adapter CLR transient resilience", () => {
  beforeEach(() => {
    mockExecFile.mockReset();
  });

  it("retries transient non-timeout powershell.exe failures in WindowsMsAccessProcessInspector.getProcess", async () => {
    let calls = 0;
    mockExecFile.mockImplementation(
      (
        _cmd: string,
        _args: string[],
        _opts: object,
        callback: (err: Error | null, res?: { stdout: string }) => void,
      ) => {
        calls += 1;
        if (calls === 1) {
          callback(
            Object.assign(new Error("Command failed: powershell.exe (CLR 0x80004005)"), {
              code: 4294901760,
            }),
          );
          return;
        }
        callback(null, {
          stdout: JSON.stringify({
            ProcessId: 56212,
            Name: "MSACCESS.EXE",
            CreationDate: "20261210183616.464000+000",
            CommandLine:
              '"C:\\Program Files\\Microsoft Office\\Root\\Office16\\MSACCESS.EXE" -Embedding',
            MainWindowHandle: 0,
          }),
        });
      },
    );

    const inspector = new WindowsMsAccessProcessInspector();
    const info = await inspector.getProcess(56212);

    expect(calls).toBe(2);
    expect(info).toMatchObject({
      pid: 56212,
      name: "MSACCESS.EXE",
      startTime: "2026-12-10T18:36:16.464Z",
    });
  });

  it("retries transient non-timeout powershell.exe failures in WindowsMsAccessProcessScanner.listProcesses", async () => {
    if (process.platform !== "win32") return;
    let calls = 0;
    mockExecFile.mockImplementation(
      (
        _cmd: string,
        _args: string[],
        _opts: object,
        callback: (err: Error | null, res?: { stdout: string }) => void,
      ) => {
        calls += 1;
        if (calls === 1) {
          callback(new Error("Command failed: powershell.exe"));
          return;
        }
        callback(null, {
          stdout: JSON.stringify([
            {
              ProcessId: 56212,
              Name: "MSACCESS.EXE",
              CreationDate: "20261210183616.464000+000",
              MainWindowHandle: 0,
            },
          ]),
        });
      },
    );

    const scanner = new WindowsMsAccessProcessScanner();
    const list = await scanner.listProcesses();

    expect(calls).toBe(2);
    expect(list).toHaveLength(1);
    expect(list[0]?.pid).toBe(56212);
  });

  it("falls back to native taskkill.exe when powershell.exe Stop-Process fails in WindowsProcessKiller.kill", async () => {
    const invokedCommands: Array<{ cmd: string; args: string[] }> = [];
    mockExecFile.mockImplementation(
      (
        cmd: string,
        args: string[],
        _opts: object,
        callback: (err: Error | null, res?: { stdout: string }) => void,
      ) => {
        invokedCommands.push({ cmd, args });
        if (cmd === "powershell.exe") {
          callback(new Error("Command failed: powershell.exe (CLR init failed)"));
          return;
        }
        callback(null, { stdout: "SUCCESS: The process with PID 56212 has been terminated." });
      },
    );

    const killer = new WindowsProcessKiller();
    await expect(killer.kill(56212)).resolves.toBeUndefined();

    expect(invokedCommands.map((c) => c.cmd)).toEqual(["powershell.exe", "taskkill.exe"]);
    expect(invokedCommands[1]?.args).toEqual(["/F", "/PID", "56212"]);
  });
});

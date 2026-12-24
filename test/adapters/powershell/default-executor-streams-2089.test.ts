import { EventEmitter, getEventListeners } from "node:events";
import { describe, expect, it, vi } from "vitest";
import {
  createDefaultPowerShellExecutor,
  spawnPowerShellProcess,
} from "../../../src/adapters/powershell/default-executor.js";

const spawnChild = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", async (original) => {
  const { spawn } = await original<typeof import("node:child_process")>();
  return { spawn: spawnChild.mockImplementation(spawn) };
});

function childPort() {
  const child = Object.assign(new EventEmitter(), {
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
    kill: vi.fn(),
  });
  spawnChild.mockReturnValueOnce(child);
  return child;
}

const options = {
  timeoutMs: 5000,
  operationId: "streams",
  accessPath: "unused",
  onAccessProcessCaptured: async () => {},
};

const message = "é€🚀";
const json = JSON.stringify({ message });
const marker = `DYSFLOW_PROGRESS ${JSON.stringify({ percent: 42, message })}`;

describe("PowerShell output streams", () => {
  it("preserves bad ownership diagnostics but captures only the valid split PID once", async () => {
    const child = childPort();
    const onAccessProcessCaptured = vi.fn(async () => {});
    const run = createDefaultPowerShellExecutor()(process.execPath, [], {
      ...options,
      onAccessProcessCaptured,
    });
    const invalid = ["DYSFLOW_ACCESS_PROCESS {", "DYSFLOW_ACCESS_PROCESS {}"];
    const owner = { pid: 4321, processStartTime: "2026-10-27T10:00:00.000Z" };
    const lines = [...invalid, `DYSFLOW_ACCESS_PROCESS ${JSON.stringify(owner)}`];
    for (const byte of Buffer.from(lines.join("\r\n"))) {
      child.stderr.emit("data", Buffer.from([byte]));
    }
    const terminal = `DYSFLOW_RESULT ${json}\n`;
    child.stdout.emit("data", Buffer.from(terminal));
    child.emit("close", 0);
    expect(await run).toMatchObject({ exitCode: 0, stdout: terminal, stderr: invalid.join("") });
    expect(onAccessProcessCaptured.mock.calls).toEqual([[owner]]);
  });

  it("preserves split writes from a local child, including the exit status", async () => {
    const script = `
      const data = Buffer.from(${JSON.stringify(json)});
      let i = 0;
      const timer = setInterval(() => {
        process.stdout.write(data.subarray(i, i + 1));
        process.stderr.write(data.subarray(i, i + 1));
        if (++i === data.length) clearInterval(timer);
      }, 2);
      process.exitCode = 7;
    `;
    const result = await spawnPowerShellProcess({
      command: process.execPath,
      args: ["-e", script],
      timeoutMs: 5000,
    });
    expect(result).toMatchObject({ stdout: json, stderr: json, exitCode: 7 });
  });

  it("decodes every byte boundary independently on interleaved streams", async () => {
    const child = childPort();
    let stdout = "";
    let stderr = "";
    const run = spawnPowerShellProcess({
      args: [],
      command: process.execPath,
      timeoutMs: 5000,
      onStdout: (text) => {
        stdout += text;
      },
      onStderr: (text) => {
        stderr += text;
      },
    });
    const out = Buffer.from(`${json}\r\n${message}`);
    const err = Buffer.from(`${marker}\r\n${message}`);
    for (let i = 0; i < err.length; i++) {
      if (i < out.length) child.stdout.emit("data", out.subarray(i, i + 1));
      child.stderr.emit("data", err.subarray(i, i + 1));
    }
    child.emit("close", 0);
    expect(await run).toMatchObject({
      stdout: out.toString(),
      stderr: err.toString(),
      exitCode: 0,
    });
    expect(stdout).toBe(out.toString());
    expect(stderr).toBe(err.toString());
  });

  it("parses JSON and delivers each CRLF or unterminated marker once", async () => {
    const child = childPort();
    const onProgress = vi.fn();
    const run = createDefaultPowerShellExecutor()(process.execPath, [], { ...options, onProgress });
    for (const byte of Buffer.from(json)) child.stdout.emit("data", Buffer.from([byte]));
    for (const byte of Buffer.from(`${marker}\r\n${marker}`))
      child.stderr.emit("data", Buffer.from([byte]));
    child.emit("close", 0);
    const result = await run;
    expect(JSON.parse(result.stdout)).toEqual({ message });
    expect(result.stderr).toBe("");
    expect(onProgress.mock.calls).toEqual([
      [42, undefined, message],
      [42, undefined, message],
    ]);
  });

  it("replaces malformed input and flushes incomplete characters to callbacks", async () => {
    const child = childPort();
    const bytes = Buffer.from([0xff, 0x61, 0xf0, 0x9f]);
    let received = "";
    const run = spawnPowerShellProcess({
      args: [],
      command: process.execPath,
      timeoutMs: 5000,
      onStdout: (s) => {
        received += s;
      },
    });
    child.stdout.emit("data", bytes);
    child.emit("close", 0);
    expect((await run).stdout).toBe(bytes.toString());
    expect(received).toBe(bytes.toString());
  });

  it.each([1024, 65536, 1048576])(
    "retains complete JSON and diagnostics at %i payload bytes",
    async (size) => {
      const child = childPort();
      let count = 0;
      const run = createDefaultPowerShellExecutor()(process.execPath, [], {
        ...options,
        onProgress: () => {
          count++;
        },
      });
      const payload = "x".repeat(size);
      const data = JSON.stringify({ payload });
      child.stdout.emit("data", Buffer.from(data));
      child.stderr.emit("data", Buffer.from(`${marker}\r\n`.repeat(size / 64)));
      for (let i = 0; i < size; i += 1024) child.stderr.emit("data", Buffer.from("x".repeat(1024)));
      child.emit("close", 0);
      const result = await run;
      expect(Buffer.byteLength(result.stdout)).toBe(size + 14);
      expect(JSON.parse(result.stdout)).toEqual({ payload });
      expect(count).toBe(size / 64);
      expect(result.stderr).toBe(payload);
    },
  );

  it.each(["close", "error", "timeout", "abort"])(
    "finalizes stderr once on %s and ignores late output",
    async (end) => {
      const child = childPort();
      const controller = new AbortController();
      let received = "";
      const run = spawnPowerShellProcess({
        command: process.execPath,
        args: [],
        timeoutMs: end === "timeout" ? 5 : 5000,
        signal: controller.signal,
        onStderr: (s) => {
          received += s;
        },
      });
      const data = Buffer.concat([Buffer.alloc(1048576, 97), Buffer.from([0xe2, 0x82])]);
      child.stderr.emit("data", data);
      if (end === "abort") controller.abort();
      if (end === "error") child.emit("error", new Error("failed"));
      if (end === "close") child.emit("close", 0);
      const result = await run;
      child.stderr.emit("data", Buffer.from("late"));
      child.emit("close", 1);
      expect(result).toMatchObject({
        exitCode: end === "close" ? 0 : null,
        timedOut: end === "timeout",
        aborted: end === "abort",
      });
      expect(result.stderr).toBe(data.toString() + (end === "error" ? "failed" : ""));
      expect(Buffer.byteLength(received)).toBe(1048579);
      expect(received).toBe(data.toString());
      expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
      expect(child.kill).toHaveBeenCalledTimes(end === "timeout" || end === "abort" ? 1 : 0);
    },
  );
});

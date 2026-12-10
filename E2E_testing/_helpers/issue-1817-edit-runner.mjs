// Runs the external Access edit used by the Issue 1817 E2E scenario (#1898).
//
// The default timeout gives 180 s for multi-agent Windows runner contention. Runners that are slow
// to start Access can override it with DYSFLOW_E2E_ACCESS_EDIT_TIMEOUT_MS. Only a
// spawn timeout is retried, and only up to DEFAULT_EDIT_ATTEMPTS attempts: any
// other failure is an assertion result and is returned unchanged.
//
// `create` is not idempotent, so it is retried only when the caller supplies
// `resetCreate` to remove the partial fixture database first (#1974). A create
// that still times out carries a `diagnosis` naming the hung start.
//
// A spawn timeout kills only powershell.exe. The MSACCESS.EXE it started is a DCOM child
// that survives it, so `reapTimedOut` runs after every timed-out attempt to stop that
// attempt's Access before the retry (run 42047588497 leaked two of them).

import { win32 } from "node:path";

export const DEFAULT_EDIT_TIMEOUT_MS = 180000;
export const DEFAULT_EDIT_ATTEMPTS = 2;
export const CREATE_ATTEMPTS = 2;
export const EDIT_TIMEOUT_ENV = "DYSFLOW_E2E_ACCESS_EDIT_TIMEOUT_MS";
export const FIXTURE_MARKER_FILE = ".issue-1817-fixture";
export const FIXTURE_DATABASE_FILES = ["Fixture.accdb", "Fixture.laccdb"];

export function resolveEditTimeoutMs(env) {
  const raw = env[EDIT_TIMEOUT_ENV];
  if (raw === undefined || raw === "") return DEFAULT_EDIT_TIMEOUT_MS;
  if (!/^\d+$/.test(raw) || Number(raw) <= 0) {
    throw new Error(`${EDIT_TIMEOUT_ENV} must be a positive integer (milliseconds), got "${raw}"`);
  }
  return Number(raw);
}

/**
 * Removes the database a timed-out `create` may have left behind (#1974). Mirrors the
 * editor's own guard: the root must sit strictly under the temp directory and carry the
 * fixture marker, and only the fixture database and its lock file are touched.
 * @param {{ root: string, tmpDir: string, exists: (path: string) => boolean, remove: (path: string) => void }} input
 */
export function removePartialFixtureDatabase({ root, tmpDir, exists, remove }) {
  const relative = win32.relative(win32.resolve(tmpDir), win32.resolve(root));
  const underTemp = relative !== "" && !relative.startsWith("..") && !win32.isAbsolute(relative);
  if (!underTemp || !exists(win32.join(root, FIXTURE_MARKER_FILE))) {
    throw new Error(
      `Refusing to remove a fixture database outside the marked disposable fixture: ${root}`,
    );
  }
  for (const name of FIXTURE_DATABASE_FILES) {
    const path = win32.join(root, name);
    if (exists(path)) remove(path);
  }
}

function describeTimeout({ action, attempt, maxAttempts, elapsedMs, note }) {
  const base =
    `action=${action} attempt ${attempt}/${maxAttempts} elapsedMs=${elapsedMs}: ` +
    "the Access start hung (spawn ETIMEDOUT)";
  return note ? `${base}; ${note}` : base;
}

function isTransientClrStartupFailure(result) {
  if (result?.status !== 4294901760 && result?.status !== -65536) return false;
  const compactStderr = String(result?.stderr ?? "").replace(/\s+/g, "");
  return /CLR/i.test(compactStderr) || /80004005/i.test(compactStderr);
}

export function runAccessEdit({
  spawn,
  args,
  env,
  command = "powershell.exe",
  attempts = DEFAULT_EDIT_ATTEMPTS,
  action,
  resetCreate,
  reapTimedOut = () => {},
  now = Date.now,
}) {
  const timeout = resolveEditTimeoutMs(env);
  const isCreate = action === "create";
  // A timed-out create may already have written the database, so a blind retry fails with
  // "already exists" (run 40281030424). It is retried only after resetCreate removed it.
  // A native CLR init failure (0xFFFF0000 / HRESULT 80004005) exits before PowerShell runs
  // any script code, so retrying it is safe even for create without resetCreate.
  const clrMaxAttempts = isCreate ? CREATE_ATTEMPTS : attempts;
  const maxAttempts = isCreate ? (resetCreate ? CREATE_ATTEMPTS : 1) : attempts;
  const upperBound = Math.max(maxAttempts, clrMaxAttempts);
  const startedAt = now();
  let result;
  for (let attempt = 1; attempt <= upperBound; attempt += 1) {
    result = spawn(command, args, { encoding: "utf8", windowsHide: true, timeout });
    if (isTransientClrStartupFailure(result) && attempt < clrMaxAttempts) {
      continue;
    }
    if (result.error?.code !== "ETIMEDOUT") return result;
    reapTimedOut();
    if (!isCreate) {
      if (attempt < maxAttempts) continue;
      break;
    }
    let note;
    if (attempt < maxAttempts) {
      try {
        resetCreate();
        continue;
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        note = `partial fixture removal failed, create not retried: ${reason}`;
      }
    }
    const elapsedMs = now() - startedAt;
    return {
      ...result,
      diagnosis: describeTimeout({ action, attempt, maxAttempts, elapsedMs, note }),
    };
  }
  return result;
}

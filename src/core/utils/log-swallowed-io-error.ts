const safeIoCodes = new Set(["EACCES", "EBUSY", "EIO", "EMFILE", "ENOSPC", "EPERM", "EROFS"]);

/** Error messages can contain file paths, credentials or fragments of malformed input. */
function diagnosticKind(err: unknown): string {
  if (err instanceof SyntaxError) return "SyntaxError";
  if (
    err instanceof Error &&
    "code" in err &&
    typeof err.code === "string" &&
    safeIoCodes.has(err.code)
  ) {
    return err.code;
  }
  return "Error";
}

/**
 * Report a recoverable failure without contaminating MCP or CLI stdout.
 * Callers supply a stable, non-sensitive site identifier and decide which
 * failures are expected (e.g. a missing file on first run).
 */
export function logSwallowedIoError(site: string, err: unknown): void {
  // eslint-disable-next-line no-console
  console.error(`[dysflow:swallowed-io:${site}] ${diagnosticKind(err)}`);
}

import { constants } from "os";

import { SandboxResult, SandboxStatus } from "simple-sandbox";

import { CanceledError } from "../../error";

/** Only normal process exits carry a checker protocol verdict. Resource limits take precedence over the exit code. */
export async function checkerExit(completion: Promise<SandboxResult>): Promise<number | string> {
  let result: SandboxResult;
  try {
    result = await completion;
  } catch (error) {
    if (error instanceof CanceledError) throw error;
    return `Custom checker could not run: ${error instanceof Error ? error.message : String(error)}`;
  }
  if (
    (result.status === SandboxStatus.OK && result.termination !== "signaled") ||
    (result.status === SandboxStatus.RuntimeError && result.termination === "exited")
  )
    return result.code;
  if (result.status === SandboxStatus.RuntimeError && result.termination === "signaled") {
    if (result.code === constants.signals.SIGXFSZ) return "Custom checker encountered a OutputLimitExceeded";
    return `Custom checker encountered a RuntimeError (signal ${result.code})`;
  }
  return `Custom checker encountered a ${SandboxStatus[result.status]}`;
}

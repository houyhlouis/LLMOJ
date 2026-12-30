import { aiSite } from "./configuration/site";

export { localRunnerSocket } from "./configuration/site";

export type AiExecutionMode = "local" | "judges";
export function defaultAiExecutionMode(): AiExecutionMode {
  return aiSite().execution;
}

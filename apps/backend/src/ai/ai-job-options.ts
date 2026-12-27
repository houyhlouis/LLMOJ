import { aiSite, parseAiEnvironment } from "./configuration/site";

// Missing versions on an older job mean legacy behavior.
export function aiJobFeatures(env?: Record<string, string | undefined>) {
  return { ...(env ? parseAiEnvironment(env) : aiSite()).features };
}

import fs from "node:fs";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { apiClient } from "../load.mjs";

const capabilities = [
  "text",
  "action",
  "stream",
  "single",
  "parallel",
  "arguments",
  "roundTrip",
  "structured",
  "continuation",
  "background",
  "retrieval",
  "cancellation",
  "usage",
  "cacheRead",
  "cacheWrite",
  "cacheControl",
  "outputLimit",
  "context",
  "image",
  "reasoning"
];

export function contractOptions(args) {
  const { values } = parseArgs({
    args,
    options: {
      "check-provider": { type: "string" },
      "site-access": { type: "string" },
      role: { type: "string", default: "default" },
      "max-cost": { type: "string" }
    }
  });
  const { role, "check-provider": provider, "site-access": file } = values;
  const cap = /^([A-Z]{3}):(\d{1,9}(?:\.\d{1,9})?)$/.exec(values["max-cost"]);
  if (
    !file ||
    !["chat", "responses", "anthropic", "deepseek"].includes(provider) ||
    !/^[a-z]{1,20}$/.test(role) ||
    !cap ||
    !(Number(cap[2]) > 0)
  )
    throw new Error("EXPLICIT_BUDGET_REQUIRED");
  return { file, role, provider, currency: cap[1], maximum: Number(cap[2]) };
}

export async function checkContract({ role, provider, currency, maximum }, api, consent) {
  const { plan, confirmation, expiresAt } = await api("ai/previewModelCheck", { role });
  const { budget, estimate } = plan;
  const endpoint = new URL(plan.endpoint);
  const observed = plan.provider === "chat" && endpoint.hostname === "api.deepseek.com" ? "deepseek" : plan.provider;
  if (
    observed !== provider ||
    endpoint.protocol !== "https:" ||
    endpoint.username ||
    endpoint.password ||
    endpoint.search ||
    endpoint.hash ||
    !(expiresAt > Date.now()) ||
    !/^[a-f0-9]{64}$/.test(confirmation) ||
    plan.revision !== 4 ||
    plan.capabilities.length !== capabilities.length ||
    capabilities.some(key => !plan.capabilities.includes(key)) ||
    budget.generations !== 14 ||
    budget.seconds !== 60 ||
    budget.inputTokens !== 24576 ||
    budget.outputTokens !== 1792
  )
    throw new Error("UNEXPECTED_CONTRACT");
  if (
    !estimate ||
    estimate.currency !== currency ||
    !Number.isFinite(estimate.cost) ||
    estimate.cost < 0 ||
    estimate.cost > maximum ||
    !/^\d{4}-\d\d-\d\d$/.test(estimate.date)
  )
    throw new Error("PRICE_UNKNOWN_OR_OVER_BUDGET");
  if (
    !(await consent({
      role,
      provider,
      endpoint: endpoint.href,
      model: plan.model,
      reasoning: plan.reasoning,
      retention: plan.retention,
      background: plan.background,
      budget,
      estimate,
      maximum
    }))
  )
    throw new Error("CONSENT_REQUIRED");
  if (expiresAt <= Date.now()) throw new Error("PREVIEW_EXPIRED");
  // A lost reply is uncertain. Never automatically confirm another check.
  const { results } = await api("ai/checkModel", { role, confirmation, expiresAt });
  const summary = {};
  for (const key of capabilities) {
    const status = results?.[key];
    if (!["passed", "failed", "blocked", "untested"].includes(status)) throw new Error("UNKNOWN_RESULT");
    summary[key] = status;
  }
  return summary;
}

function access(file) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.getuid() || stat.mode & 0o077 || stat.size > 16384)
      throw new Error("EXPECTED_PRIVATE_CONFIG");
    const { site, token } = JSON.parse(fs.readFileSync(fd, "utf8"));
    const url = new URL(site);
    if (url.protocol !== "https:" || site !== url.origin || typeof token !== "string" || !token.trim())
      throw new Error("INVALID_SITE_ACCESS");
    return { site, token };
  } finally {
    fs.closeSync(fd);
  }
}

export async function operatorCheck(args) {
  if (process.env.CI || process.env.GITHUB_ACTIONS || !process.stdin.isTTY || !process.stdout.isTTY)
    throw new Error("INTERACTIVE_SESSION_REQUIRED");
  const options = contractOptions(args);
  const { site, token } = access(options.file);
  const client = apiClient({ url: site, timeoutMs: 90000 }, fetch);
  const results = await checkContract(
    options,
    (route, params) => client(route, params, { token }),
    async plan => {
      console.log(JSON.stringify({ site, ...plan }, null, 2));
      console.log(
        "One paid check uses the signed-in account and its saved provider. Sends fixed prompts, one simulated tool and one pixel."
      );
      if (plan.retention !== "none")
        console.log("Includes a synthetic tool result and the provider's previous response.");
      if (plan.background) console.log("Includes temporary provider storage, one retrieval and possible cancellation.");
      console.log(
        "The full allowance is priced using site rates. Enforce the same ceiling at the provider to bound actual charges."
      );
      const tty = createInterface({ input: process.stdin, output: process.stdout });
      try {
        return (await tty.question("With the site owner's consent, type RUN ONCE to continue > ")) === "RUN ONCE";
      } finally {
        tty.close();
      }
    }
  );
  console.log(JSON.stringify(results, null, 2));
  return (
    !Object.values(results).includes("failed") &&
    ["text", "action", "outputLimit"].every(key => results[key] === "passed")
  );
}

import { selfEvalProfiles } from "@libreoj/judge-protocol";

import { checkBatch, duringPreparation } from "./aiBatch";
import type { AiBuilds } from "./aiBuilds";
import { within } from "./aiFailure";
import type { Request } from "./aiRunner";

/** Link both published sources while independent differential checks run.
 * The linked binaries are never installed in a program directory. */
export async function verifySelfEval(
  request: Request,
  builds: AiBuilds,
  checkCanceled: () => void,
  differential: () => Promise<void>,
  compile: (source: string, role: string, link: Request, companion: AiBuilds) => Promise<string>
) {
  const link = { ...request, profiles: selfEvalProfiles(request.profiles) };
  const companion = builds.companion(link);
  const prepare = async () => {
    const results = await Promise.allSettled(
      (["make", "validator"] as const).map(role =>
        within({ phase: `compile-${role}`, role, selfEval: true }, async () => {
          checkCanceled();
          checkBatch();
          await compile(role === "make" ? link.makeCode : link.validatorCode, role, link, companion);
        })
      )
    );
    for (const result of results) if (result.status === "rejected") throw result.reason;
  };
  try {
    await duringPreparation(prepare, differential);
  } finally {
    builds.fresh += companion.fresh;
    builds.reused += companion.reused;
  }
}

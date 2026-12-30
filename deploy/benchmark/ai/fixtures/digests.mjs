import { createHash } from "node:crypto";

import { problems } from "./index.mjs";
import { heldOut } from "./held-out.mjs";

export const fixtureDigests = Object.fromEntries(
  problems.map(fixture => [
    fixture.id,
    createHash("sha256")
      .update(JSON.stringify({ fixture, holdout: heldOut(fixture.id) }))
      .digest("hex")
  ])
);

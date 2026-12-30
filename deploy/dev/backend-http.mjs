// Loaded via --import only by the development backend launcher. The launcher's
// PID records are fixed before this backend can make its first request.
import http from "node:http";
import { guardEndpoints } from "./ownership.mjs";

const targets = new URL(import.meta.url).searchParams.get("targets");
if (targets) guardEndpoints(JSON.parse(targets), http.globalAgent);

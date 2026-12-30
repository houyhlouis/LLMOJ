import { AsyncLocalStorage } from "async_hooks";

import type { GraphRun } from "./engine";

import type { Lease } from "../operation/lease";
import type { Operation } from "../v2/contracts";

export const graphContext = new AsyncLocalStorage<GraphRun>();
export const currentGraph = () => graphContext.getStore();
export const activeNode = new AsyncLocalStorage<{
  lease: Lease;
  operation: Operation;
  acknowledge?: () => Promise<void>;
}>();
export const currentNode = () => activeNode.getStore();

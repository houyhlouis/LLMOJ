import downloadFile from "@/utils/downloadFile";
import type { JudgeDataReport } from "@/components/JudgeDataReport";
import { callProblemAction } from "../files/testDataArchive";

export interface ProblemPackageInfo {
  version: number | string;
  createdWith?: string;
  title: string;
  type: string;
  locales: string[];
  omissions: { path: string; reason: string }[];
}

export interface ProblemPackagePlan {
  id: string;
  expiresAt: string;
  report: JudgeDataReport & { package: ProblemPackageInfo };
}

/** Builds the problem's package on the server and downloads it. Returns what the package leaves out. */
export async function exportProblemPackage(problemId: number): Promise<ProblemPackageInfo> {
  const response = await callProblemAction("exportPackage", { problemId });
  downloadFile(response.download.url);
  return response.package;
}

export async function inspectProblemPackage(uploadSessionId: string): Promise<ProblemPackagePlan> {
  return (await callProblemAction("inspectPackage", { uploadSessionId })).plan;
}

/** Creates the package's problem as a new private problem of the importer; returns its id. */
export async function importProblemPackage(plan: ProblemPackagePlan): Promise<number> {
  return (await callProblemAction("importPackage", { planId: plan.id, digest: plan.report.digest })).problemId;
}

export async function discardProblemPackage(planId: string): Promise<void> {
  await callProblemAction("discardPackage", { planId }).catch(() => null);
}

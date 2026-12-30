import { execFile } from "child_process";
import { createHash } from "crypto";
import fs from "fs/promises";
import path from "path";
import { promisify } from "util";

import { plainToInstance } from "class-transformer";
import { validateSync } from "class-validator";

import { canonicalJson } from "./canonical-json";
import { ProblemStatementDto } from "./dto/problem-statement.dto";
import { ProblemFileEntity, ProblemFileType } from "./problem-file.entity";
import { judgeDataDigest, JudgeDataFile } from "./problem-judge-data-report";
import { privateDataForCopy } from "./problem-test-data-privacy";
import { ProblemType } from "./problem.entity";

import { ArchiveError, extractSafeZip, ZIP_LIMITS } from "../archive/safe-zip";
import { hashLocalFile } from "../file/file.service";
import type { ProblemTypeFactoryService } from "../problem-type/problem-type-factory.service";

const MiB = 1024 ** 2;
const MANIFEST_BYTES = 16 * MiB;
const VERSION = 2;
const units = { time: "ms", memory: "bytes", size: "bytes", points: "percent" };
const run = promisify(execFile);

export interface PackageAsset extends JudgeDataFile {
  type: ProblemFileType;
}

type JsonObject = Record<string, unknown>;

export interface PackageData {
  type: ProblemType;
  submittable: boolean;
  privateTestData: boolean;
  protectedFileHashes: string[];
  statement: Pick<ProblemStatementDto, "difficulty" | "localizedContents" | "samples">;
  judgeInfo: JsonObject;
  files: PackageAsset[];
}

export interface PackageOmission {
  path: string;
  reason: string;
}

export const standardOmissions: PackageOmission[] = [
  { path: "site", reason: "Local tags, source links, access rules, visibility and identities are site-specific." },
  { path: "history", reason: "Submissions, statistics, AI jobs and audit records are private site history." }
];

export function packageInfo(data: PackageData, createdWith: string, omissions: PackageOmission[], version = VERSION) {
  return {
    version,
    createdWith,
    title: data.statement.localizedContents.find(content => content.title.trim())?.title ?? "",
    type: data.type,
    locales: data.statement.localizedContents.map(content => content.locale),
    omissions
  };
}

function invalid(): never {
  throw new ArchiveError("INVALID_PACKAGE");
}

function isObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function onlyKeys(value: unknown, allowed: string[]): value is JsonObject {
  return isObject(value) && Object.keys(value).every(key => allowed.includes(key));
}

// Keep recursive DTO transformation and semantic hashing bounded even for malformed JSON.
function checkTree(value: unknown, depth = 0, budget = { remaining: 200_000 }) {
  if (depth > 24 || --budget.remaining < 0) invalid();
  if (Array.isArray(value)) {
    if (value.length > budget.remaining) invalid();
    for (const item of value) checkTree(item, depth + 1, budget);
  } else if (isObject(value)) {
    for (const key in value) {
      if (!Object.prototype.hasOwnProperty.call(value, key)) continue;
      if (["__proto__", "constructor", "prototype"].includes(key)) invalid();
      checkTree(value[key], depth + 1, budget);
    }
  }
}

export function compareAssets(a: PackageAsset, b: PackageAsset) {
  if (a.type !== b.type) return a.type < b.type ? -1 : 1;
  return a.filename < b.filename ? -1 : Number(a.filename > b.filename);
}

// Convert only fields with memory semantics. Filenames in extraSourceFiles can themselves be "memoryLimit".
function memoryUnits(settings: JsonObject, factor: number) {
  const info = structuredClone(settings);
  const convert = (scope: unknown) => {
    if (!isObject(scope)) return;
    for (const key of ["memoryLimit", "sharedMemorySize"]) {
      if (scope[key] == null) continue;
      const value = scope[key];
      if (
        typeof value !== "number" ||
        !Number.isSafeInteger(value) ||
        value <= 0 ||
        !Number.isSafeInteger(value * factor)
      )
        invalid();
      scope[key] = value * factor;
    }
  };
  convert(info);
  for (const key of ["checker", "interactor", "manager"]) convert(info[key]);
  if (Array.isArray(info.subtasks)) {
    for (const subtask of info.subtasks) {
      convert(subtask);
      if (Array.isArray(subtask?.testcases)) subtask.testcases.forEach(convert);
    }
  }
  if (isObject(info.selfEval) && isObject(info.selfEval.limits)) Object.values(info.selfEval.limits).forEach(convert);
  return info;
}

export function packageDigest(data: PackageData) {
  const testData = data.files.filter(file => file.type === ProblemFileType.TestData);
  const attachments = data.files.filter(file => file.type === ProblemFileType.AdditionalFile).sort(compareAssets);
  const judgeDigest = judgeDataDigest(data.type, data.judgeInfo, testData);
  return createHash("sha256")
    .update(
      canonicalJson({
        version: VERSION,
        judgeDigest,
        privateTestData: data.privateTestData,
        protectedFileHashes: data.protectedFileHashes,
        submittable: data.submittable,
        statement: data.statement,
        attachments
      })
    )
    .digest("hex");
}

export function validatePackageData(
  data: PackageData,
  types: ProblemTypeFactoryService,
  unlimited: boolean,
  strict = false
) {
  if (
    !Object.values(ProblemType).includes(data.type) ||
    typeof data.submittable !== "boolean" ||
    typeof data.privateTestData !== "boolean" ||
    !onlyKeys(data.statement, ["difficulty", "localizedContents", "samples"]) ||
    !Array.isArray(data.statement.localizedContents) ||
    !data.statement.localizedContents.every(
      content => isObject(content) && Array.isArray(content.contentSections) && content.contentSections.every(isObject)
    ) ||
    !Array.isArray(data.statement.samples) ||
    !data.statement.samples.every(isObject) ||
    !isObject(data.judgeInfo) ||
    (data.judgeInfo.runSamples != null && typeof data.judgeInfo.runSamples !== "boolean") ||
    (data.judgeInfo.subtasks != null && !Array.isArray(data.judgeInfo.subtasks)) ||
    !Array.isArray(data.files)
  )
    invalid();
  let statement: ProblemStatementDto;
  try {
    statement = plainToInstance(ProblemStatementDto, { ...data.statement, problemTagIds: [] });
    if (validateSync(statement, { whitelist: true, forbidNonWhitelisted: true }).length) invalid();
  } catch {
    invalid();
  }
  for (const locale of statement.localizedContents) {
    if (
      locale.contentSections.some(
        section =>
          section.type === "Sample" &&
          (!Number.isInteger(section.sampleId) || section.sampleId < 0 || section.sampleId >= statement.samples.length)
      )
    )
      invalid();
  }
  data.statement.difficulty ??= null;
  const names = new Set<string>();
  let bytes = 0;
  for (const file of data.files) {
    if (
      !onlyKeys(file, ["type", "filename", "size", "sha256"]) ||
      !Object.values(ProblemFileType).includes(file.type) ||
      typeof file.filename !== "string" ||
      file.filename.length < 1 ||
      file.filename.length > 256 ||
      file.filename.normalize("NFC") !== file.filename ||
      [".", ".."].includes(file.filename) ||
      // eslint-disable-next-line no-control-regex -- Match the shared ZIP path policy.
      /[\\/:\x00-\x1f\x7f]/.test(file.filename) ||
      !Number.isSafeInteger(file.size) ||
      file.size < 0 ||
      typeof file.sha256 !== "string" ||
      !/^[a-f0-9]{64}$/.test(file.sha256)
    )
      invalid();
    const key = `${file.type}/${file.filename.toLowerCase()}`;
    if (names.has(key)) throw new ArchiveError("ZIP_FILENAME_CONFLICT");
    names.add(key);
    if (file.size > ZIP_LIMITS.fileBytes) throw new ArchiveError("ZIP_FILE_SIZE_LIMIT");
    bytes += file.size;
  }
  if (data.files.length + 1 > ZIP_LIMITS.files) throw new ArchiveError("ZIP_FILE_COUNT_LIMIT");
  if (bytes > ZIP_LIMITS.totalBytes) throw new ArchiveError("ZIP_TOTAL_SIZE_LIMIT");
  const available = new Set(data.files.map(file => file.sha256));
  const protectedHashes = data.protectedFileHashes;
  if (
    !Array.isArray(protectedHashes) ||
    protectedHashes.length > available.size ||
    protectedHashes.some((hash, index) => !available.has(hash) || (index > 0 && hash <= protectedHashes[index - 1]))
  )
    invalid();
  const testData = data.files.filter(file => file.type === ProblemFileType.TestData);
  const settings = structuredClone(data.judgeInfo);
  try {
    types.type(data.type).validateAndFilterJudgeInfo(
      settings,
      testData.map(file => Object.assign(new ProblemFileEntity(), { filename: file.filename })),
      unlimited
    );
  } catch {
    invalid();
  }
  // Persist only the type validator's allowlisted projection, including its legacy default scoring rule.
  if (strict && canonicalJson(data.judgeInfo) !== canonicalJson(settings)) invalid();
  data.judgeInfo = settings;
  const recipe = settings.selfEval;
  if (isObject(recipe)) {
    const hashes = new Map(testData.map(file => [file.filename, file.sha256]));
    for (const role of ["generator", "standard", "validator"]) {
      const filename = recipe[`${role}File`];
      if (typeof filename === "string" && hashes.get(filename) !== recipe[`${role}Sha256`]) invalid();
    }
  }
}

export function packageManifest(data: PackageData, omissions: PackageOmission[]) {
  return {
    version: VERSION,
    createdWith: "LLMOJ",
    units,
    type: data.type,
    submittable: data.submittable,
    privateTestData: data.privateTestData,
    protectedFileHashes: data.protectedFileHashes,
    statement: data.statement,
    judgeInfo: memoryUnits(data.judgeInfo, MiB),
    files: data.files,
    omissions
  };
}

/** The Python standard library writes ZIP64 archives. All paths come from server-assigned numeric indexes. */
export async function writePackageZip(workspace: string, data: PackageData, omissions: PackageOmission[]) {
  const body = packageManifest(data, omissions);
  checkTree(body);
  const manifest = JSON.stringify(body);
  if (Buffer.byteLength(manifest) > MANIFEST_BYTES) invalid();
  if (Buffer.byteLength(manifest) + data.files.reduce((sum, file) => sum + file.size, 0) > ZIP_LIMITS.totalBytes)
    throw new ArchiveError("ZIP_TOTAL_SIZE_LIMIT");
  await fs.writeFile(path.join(workspace, "manifest.json"), manifest, { flag: "wx", mode: 0o600 });
  const writer = [
    "import sys, zipfile",
    "with zipfile.ZipFile('package.zip', 'x', compression=zipfile.ZIP_DEFLATED, compresslevel=1) as archive:",
    "    archive.write('manifest.json')",
    "    for index in range(int(sys.argv[1])):",
    "        archive.write('assets/' + str(index))"
  ].join("\n");
  await run("python3", ["-I", "-c", writer, String(data.files.length)], { cwd: workspace, timeout: 15 * 60_000 });
  const zip = path.join(workspace, "package.zip");
  if ((await fs.stat(zip)).size > ZIP_LIMITS.archiveBytes) throw new ArchiveError("ZIP_SIZE_LIMIT");
  return zip;
}

export async function readPackageZip(
  zip: string,
  destination: string,
  types: ProblemTypeFactoryService,
  unlimited: boolean
) {
  const extracted = await extractSafeZip(zip, destination, {}, undefined, "review").catch(error => {
    if (error instanceof ArchiveError && error.code === "INVALID_ZIP") return invalid();
    if (error instanceof ArchiveError || error?.syscall) throw error;
    return invalid();
  });
  const entries = new Map(extracted.files.map(file => [file.archivePath, file]));
  const metadata = entries.get("manifest.json");
  if (!metadata || metadata.size > MANIFEST_BYTES || extracted.skippedFiles.length) invalid();
  let manifest: unknown;
  try {
    manifest = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(await fs.readFile(metadata.path)));
  } catch {
    invalid();
  }
  if (!isObject(manifest) || !Number.isSafeInteger(manifest.version)) invalid();
  if (manifest.version !== VERSION && manifest.version !== 1) throw new ArchiveError("PACKAGE_VERSION_UNSUPPORTED");
  checkTree(manifest);
  if (
    !onlyKeys(manifest, [
      "version",
      "createdWith",
      "units",
      "type",
      "submittable",
      "privateTestData",
      ...(manifest.version === VERSION ? ["protectedFileHashes"] : []),
      "statement",
      "judgeInfo",
      "files",
      "omissions"
    ]) ||
    ("privateTestData" in manifest && typeof manifest.privateTestData !== "boolean") ||
    canonicalJson(manifest.units) !== canonicalJson(units) ||
    typeof manifest.createdWith !== "string" ||
    !manifest.createdWith.length ||
    manifest.createdWith.length > 120 ||
    !isObject(manifest.judgeInfo) ||
    !Array.isArray(manifest.omissions) ||
    manifest.omissions.length > ZIP_LIMITS.files ||
    !Array.isArray(manifest.files) ||
    manifest.files.length + 1 !== entries.size
  )
    invalid();
  const omissions = manifest.omissions.map(row => {
    if (
      !onlyKeys(row, ["path", "reason"]) ||
      typeof row.path !== "string" ||
      row.path.length > 512 ||
      typeof row.reason !== "string" ||
      row.reason.length > 512
    )
      invalid();
    return { path: row.path, reason: row.reason };
  });
  const data: PackageData = {
    type: manifest.type as ProblemType,
    submittable: manifest.submittable as boolean,
    privateTestData: manifest.privateTestData !== false,
    protectedFileHashes: manifest.version === 1 ? [] : (manifest.protectedFileHashes as string[]),
    statement: manifest.statement as PackageData["statement"],
    judgeInfo: memoryUnits(manifest.judgeInfo, 1 / MiB),
    files: manifest.files as PackageAsset[]
  };
  validatePackageData(data, types, unlimited, true);
  // Version 1 had no provenance. Its test files may still be used for judging.
  if (manifest.version === 1)
    data.protectedFileHashes = [
      ...new Set(data.files.filter(file => file.type === ProblemFileType.TestData).map(file => file.sha256))
    ].sort();
  data.privateTestData = privateDataForCopy(data.privateTestData, data.files);
  const paths: string[] = [];
  for (const [index, file] of data.files.entries()) {
    const entry = entries.get(`assets/${index}`);
    // eslint-disable-next-line no-await-in-loop -- Hash one bounded local file at a time.
    if (!entry || entry.size !== file.size || (await hashLocalFile(entry.path)) !== file.sha256) invalid();
    paths.push(entry.path);
  }
  return { data, paths, info: packageInfo(data, manifest.createdWith, omissions, manifest.version) };
}

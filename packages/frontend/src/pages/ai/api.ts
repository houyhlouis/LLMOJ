import { callApiWithFileUpload, FileUploadApiProgress } from "@/utils/callApiWithFileUpload";
import { appState } from "@/appState";
import { OperationKeys } from "@/utils/operationKey";
import { describeFailure, send } from "@/utils/transport";
import type { AiPublication } from "./AiPublication";
export const aiText = (zh: string, en: string) => (appState.locale === "zh_CN" ? zh : en);
export const judgeErrorMessages: Record<string, [string, string]> = {
  AI_LARGE_INPUT_CONFIRMATION_REQUIRED: [
    "原题含超大输入，请确认使用大文件评测。",
    "Confirm large-file judging for the source bounds."
  ],
  AI_DECIMAL_INPUT_TOO_LARGE: [
    "所需输入超出 32 MiB，请先创建私有草稿并人工设置测试数据。",
    "The input can exceed 32 MiB. Create a private draft and configure its data manually."
  ],
  AI_JUDGE_CONFIRMATION_REQUIRED: ["请确认对评测设置的修改。", "Confirm the changes to judging settings."],
  AI_CHECKER_CONFLICT: [
    "所选检查方式与题面或现有检查器冲突。请核对允许的答案与误差范围。",
    "The checker conflicts with the statement or the existing checker. Review accepted answers and the tolerance rule."
  ],
  AI_ATTACHMENT_CONFIRMATION_REQUIRED: [
    "题目列出了外部附件。请确认可脱离附件评测，或先创建私有草稿并添加评测文件。",
    "The source lists external files. Confirm judging can proceed without them or create a draft and add the required files first."
  ],
  AI_LIMIT_MAPPING_REQUIRED: [
    "原测试点限制不一致。请确认新测试点的统一限制，或在草稿中配置分组限制。",
    "Source cases have different limits. Confirm uniform limits for new cases or set group limits in a private draft."
  ],
  AI_IMPORT_TYPE_REVIEW_REQUIRED: ["请确认交互方式和题目类型。", "Choose the intended problem type and interface."],
  AI_MISSING_IO_REQUIRED: ["请填写缺失的输入输出格式。", "Fill in the missing input and output formats."],
  AI_LINKED_INTERFACE_REVIEW_REQUIRED: [
    "此函数接口需要配置适配器。请先创建私有草稿，并手动核对函数签名与评分规则。",
    "This function interface requires a compatible adapter. Save a private draft to review its signatures and scoring rules."
  ],
  AI_FIXTURE_APPROVAL_REQUIRED: [
    "请提供并明确确认评测机输入。交互记录不能作为隐藏数据。",
    "Provide and approve simulator input. A dialogue cannot act as hidden data."
  ]
};

const tutorialErrors: Record<string, [string, string]> = {
  CODE_NOT_REFERENCE: [
    "改写后的题解没有准确包含标程，题解未被修改。请重试。",
    "The corrected tutorial didn't show exactly the reference solution, so the tutorial wasn't changed. Retry."
  ],
  SCORING_CONTRACT_CONTRADICTION: [
    "题解中的计分说明与当前评测设置不一致。请核对各子任务的分值、计分方式和依赖。",
    "A tutorial claim conflicts with the judge settings. Check the points, scoring method and dependencies for each subtask."
  ],
  UNSUPPORTED_NO_PARTIAL_SCORE_CLAIM: [
    "题解中的部分分说明缺少依据，请重试生成。",
    "The tutorial makes an unsupported claim about partial scoring. Retry generation."
  ],
  UNVERIFIED_SOURCE_PROVENANCE_CLAIM: [
    "题解中的原题来源说明缺少依据，请重试生成。",
    "The tutorial makes an unverified claim about the original source. Retry generation."
  ]
};
const errors: Record<string, [string, string]> = {
  ...tutorialErrors,
  ...judgeErrorMessages,
  // Work on a solution
  AI_SOLUTION_DISABLED: ["本站尚未启用此功能。", "This feature is off on this site."],
  AI_GRAPH_STOPPED: [
    "本站暂停接收此类新任务。请稍后再试，或联系站点管理员。",
    "This site isn't accepting new jobs of this kind right now. Try again later or ask the site administrator."
  ],
  AI_AGENT_STOPPED: [
    "本站暂停接收此类新任务。请稍后再试，或联系站点管理员。",
    "This site isn't accepting new jobs of this kind right now. Try again later or ask the site administrator."
  ],
  AI_INDEPENDENT_REQUIRED: ["本站要求独立核对答案。", "This site requires an independent check."],
  UNSUPPORTED_AI_TASK_CONTRACT: [
    "请使用统一限制和内置比较器的传统题。仅检查样例时需有公开样例。",
    "Use a batch problem with uniform limits and a built-in comparator. Sample-only checks need a public sample."
  ],
  AI_SCOPE_CHANGED: [
    "题目、解法或设置在确认后发生了变化。请恢复原状后继续，或重新确认。",
    "The problem, solution or settings changed after they were confirmed. Restore them to go on, or review again."
  ],
  AI_OPERATION_CONFLICT: [
    "本次操作已有其他内容，请先查看任务列表。",
    "This action already has different details. Check My AI jobs."
  ],
  SOLUTION_UNAVAILABLE: ["此版本不可用，请刷新任务。", "This version is unavailable. Refresh the job."],
  AI_NO_PROGRESS: ["未取得进展，已停止。", "Stopped because no progress was made."],
  AI_UNCHANGED_PATCH: ["未取得进展，已停止。", "Stopped because no progress was made."],
  AI_PROPOSAL_REQUIRED: ["模型未提交可用的解法。", "The model did not submit a usable solution."],
  AI_REVIEW_REQUIRED: ["需要你核对结果。", "The result needs your review."],
  // Review Part V (R1–R5)
  INVALID_AI_TASK_CONTRACT: [
    "无法从题面中提取有效的执行方式（接口、进程生命周期与计分方式）。",
    "The statement's execution model (interface, process lifetime and scoring) couldn't be extracted."
  ],
  AI_TASK_NEEDS_CONFIGURATION: [
    "本站评测机不支持此题的执行方式，已在生成程序之前停止。题面保留为草稿。",
    "This site's judges don't support the task's execution model, so the job stopped before writing programs. The statement stays a draft."
  ],
  AI_INTERFACE_MISMATCH: [
    "生成的程序不符合题目的函数接口（例如自带 main() 或缺少回调函数），没有采用。",
    "A generated program broke the task's function interface (for example it added main() or left out callbacks) and wasn't used."
  ],
  AI_ARTIFACT_COMPILE_FAILED: [
    "生成的程序编译失败，依赖它的步骤没有继续。",
    "A generated program failed to compile, so the steps that depend on it didn't run."
  ],
  AI_NOVEL_TARGET_REQUIRED: [
    "待拦截的错误算法已经会被现有样例拦截，不能作为新增强度的目标。请换一个经过审查的自然错误。",
    "The candidate is already caught by existing samples, so it can't count as a new strengthening target. Replace it with another reviewed natural defect."
  ],
  AI_PLAN_REPAIR_EXHAUSTED: [
    "测试方案的字段修复次数已用完，需要你决定是否重新设计方案。",
    "The testing plan's field repair is used up; decide whether to design a new plan."
  ],
  INVALID_AI_PLAN_FIELD_REPAIR: [
    "模型返回的字段修复无效（修改了未指定的字段或仍不符合规则）。",
    "The model's field repair was invalid (it changed other fields or still broke the rules)."
  ],
  AI_PROVENANCE_POLICY: [
    "按来源核实规则，原题未核实前不发布测试数据。这不是评测故障。",
    "Under the provenance rule, test data isn't published until the source is verified. This isn't a judging failure."
  ],
  source_unverified: [
    "原题检索没有完成，来源标记为未核实；其他步骤照常继续。",
    "The source search didn't finish, so the source is marked unverified; other work carried on."
  ],
  OPTIONAL_REFERENCE_SEARCH_UNAVAILABLE: [
    "题解或难度参考资料检索不可用，已在没有参考资料的情况下继续。",
    "Reference lookup for the tutorial or difficulty was unavailable; the job carried on without it."
  ],
  SOURCE_REVIEW_REQUIRED: [
    "检索到的原题与作者填写的来源不一致，请人工核对。作者填写的来源未被修改。",
    "The verified match differs from the author's source; review it. The author's source wasn't changed."
  ],
  INVALID_ATTACHMENT_TOKEN: [
    "附加文件上传凭据已失效，请重新选择并上传压缩包。",
    "The attachment upload token is invalid or expired. Select and upload the ZIP again."
  ],
  ATTACHMENT_SIZE_LIMIT: ["附加文件 ZIP 不能超过 64 MiB。", "Attachment ZIP archives must not exceed 64 MiB."],
  ATTACHMENT_SIZE_MISMATCH: [
    "附加文件上传大小不匹配，请重新上传。",
    "The uploaded attachment size does not match. Upload it again."
  ],
  ATTACHMENT_REVIEW_CHANGED: [
    "压缩包的内容已变更。请重新检查并选择可公开的文件。",
    "The archive has changed. Review its files and select the public ones again."
  ],
  INVALID_ATTACHMENT_SELECTION: [
    "所选文件不能公开。请重新检查并选择。",
    "The selected files can't be made public. Review and select them again."
  ],
  INVALID_ZIP: [
    "压缩包无法读取，或包含不安全的文件名。请重新制作 ZIP 后上传。",
    "The archive can't be read, or has unsafe file names. Make the ZIP again and upload it."
  ],
  DUPLICATE_ZIP_PATH: [
    "压缩包中有重复的文件路径。请重新制作 ZIP 后上传。",
    "The archive has the same path twice. Make the ZIP again and upload it."
  ],
  ZIP_FILENAME_CONFLICT: [
    "压缩包中有文件会重名，或文件名过长。请重命名后重新上传。",
    "Two files of the archive would get the same name, or a name is too long. Rename them and upload it again."
  ],
  ZIP_FILE_COUNT_LIMIT: ["压缩包为空，或文件数量过多。", "The archive is empty or has too many files."],
  ZIP_FILE_SIZE_LIMIT: ["压缩包中有文件过大。", "A file in the archive is too large."],
  ZIP_TOTAL_SIZE_LIMIT: ["压缩包解压后过大。", "The unpacked archive is too large."],
  ZIP_INSUFFICIENT_STORAGE: [
    "服务器的可用空间不足，无法检查压缩包。请联系站点管理员。",
    "The server has too little free space to check the archive. Ask the site administrator."
  ],
  TOO_MANY_FILES: ["题目的文件数量已达上限。", "The problem has reached its limit of files."],
  TOTAL_SIZE_TOO_LARGE: ["题目的文件总大小已达上限。", "The problem has reached its limit for the size of its files."],
  FILE_ALREADY_EXISTS: ["题目中已有同名文件。", "The problem already has a file with this name."],
  AI_MANIFEST_DISABLED: [
    "站点已停用测试数据的审核与启用功能。请联系站点管理员。",
    "Reviewing and activating generated test data is turned off on this site. Ask the site administrator."
  ],
  NO_CANDIDATE: ["没有等待处理的测试数据。", "There is no generated test data to decide on."],
  CANDIDATE_EXPIRED: [
    "这组数据等待确认超时，已删除。请重新生成。",
    "This data wasn't approved in time and was deleted. Generate it again."
  ],
  CANDIDATE_REGENERATION_REQUIRED: [
    "这组数据是用另一种检查器、文件或限制生成的，不能用于当前的评测设置。请重新生成。",
    "This data was made with another checker, other files or other limits than the problem has now. Generate it again."
  ],
  DISCUSSION_CHANGED_DURING_AI: [
    "题解在改写期间被修改过，因此保留了现有内容。如仍需要，请再试一次。",
    "The tutorial was edited while it was being rewritten, so it was left as it is. Try again if you still want it."
  ],
  CANDIDATE_INCOMPLETE: [
    "必需的提交对比尚未全部完成，暂时不能启用这组数据。",
    "Required comparisons of submissions aren't complete, so this data can't be activated yet."
  ],
  CANDIDATE_COMPARISONS_CHANGED: [
    "对比结果已变更，请重新查看。",
    "The comparison results have changed. Review them again."
  ],
  CANDIDATE_DIGEST_MISMATCH: ["这组数据已变更，请重新查看。", "This data set has changed. Review it again."],
  INVALID_COMPARISON_WAIVER: [
    "豁免无效。请填写具体原因，并确认仍有未完成的对比。",
    "The waiver isn't valid. Give a specific reason, and check that comparisons are still incomplete."
  ],
  HIDDEN_SAMPLE_FILE_MISSING: [
    "附加大样例的输入或输出文件缺失，请检查压缩包。",
    "A large sample's input or output file is missing. Check the archive."
  ],
  SAMPLE_SIZE_LIMIT: [
    "样例文件超出大小限制，请检查附加样例。",
    "Sample files exceed the size limit. Check the attached samples."
  ],
  INVALID_AI_CONCURRENCY: [
    "最大并行任务数须为 1–8 的整数。",
    "Maximum concurrent jobs must be an integer from 1 to 8."
  ],
  INVALID_USAGE_PERIOD: ["统计周期须为 1–366 天。", "The usage period must be from 1 to 366 days."],
  INVALID_RESPONSES_RECOVERY: ["请选择有效的断线恢复模式。", "Choose a valid connection recovery mode."],
  RESPONSES_RECOVERY_UNSUPPORTED: [
    "此服务商不支持后台响应恢复；请使用自动或关闭模式。",
    "This provider does not support background response recovery. Choose Automatic or Off."
  ],
  RESPONSE_RECOVERY_EXPIRED: [
    "服务商保存的响应已过期，无法继续恢复。",
    "The provider's saved response has expired and can no longer be recovered."
  ],
  RESPONSE_RECOVERY_INTERRUPTED: [
    "暂时无法恢复连接，任务已保存响应 ID；网络恢复后可以重试继续获取结果。",
    "The connection could not be recovered yet. The response ID was saved; retry after the network recovers to retrieve the result."
  ],
  INVALID_MAX_TOKENS: [
    "输出 token 上限必须为 512 至 1000000 的整数。",
    "Maximum output tokens must be an integer between 512 and 1000000."
  ],
  DEEPSEEK_MAX_OUTPUT_TOKENS: [
    "DeepSeek 的输出 token 上限为 393216（384K）；1M 是上下文长度，不能作为输出上限。",
    "DeepSeek allows at most 393216 (384K) output tokens. 1M is the context window, not the output limit."
  ],
  INVALID_DEEPSEEK_REASONING: [
    "DeepSeek 推理强度无效，请填写 none、minimal、low、medium、high、xhigh、max 或 ultra。",
    "Invalid DeepSeek reasoning effort. Use none, minimal, low, medium, high, xhigh, max or ultra."
  ],
  INVALID_IMPORT_TARGET: [
    "导入任务必须创建新题目，不能指定已有题目。",
    "Import creates a new problem; an existing problem ID is not allowed."
  ],
  GENERATOR_COMPILE_REPAIR_ATTEMPTED: [
    "生成器编译失败，已尝试一次自动修复。",
    "Generator compilation failed; one automatic repair was attempted."
  ],
  AI_PROGRAM_REPAIRED: [
    "生成过程中有程序失败，任务修复了该程序（见修复记录）。",
    "A program failed during generation and the job repaired it (see Repairs)."
  ],
  AI_REPAIR_REVIEW_REQUIRED: [
    "任务暂停，等待你决定如何处理失败。",
    "The job stopped for your decision about a failure."
  ],
  GENERATOR_FILENAME_CONFLICT: [
    "已有附加源码正在使用 make.cpp、std.cpp、validator.cpp 或 data.yaml，请先重命名冲突文件。",
    "Existing extra source files use make.cpp, std.cpp, validator.cpp or data.yaml. Rename the conflicting file first."
  ],
  NO_SUCH_PROBLEM: ["题目不存在。", "The problem does not exist."],
  NO_SUCH_JOB: ["任务不存在。", "The job does not exist."],
  STALE_REVISION: ["任务已更新，请重新确认。", "The job changed. Review again."],
  STALE_ATTEMPT: ["任务已重新开始，请重新确认。", "The job was started again. Review again."],
  JOB_FINISHED: ["任务已经结束，无需取消。", "The job has already ended. There is nothing to cancel."],
  RETRY_PREVIEW_CHANGED: ["任务已更新，请重新确认。", "The job changed. Review again."],
  ARTIFACT_UNAVAILABLE: [
    "需要的文件已不可用，请刷新后重新选择。",
    "A file it needs is no longer available. Refresh and choose again."
  ],
  WORKSPACE_QUOTA: ["此任务保留的文件已达到上限。", "This job has reached its limit for saved files."],
  INVALID_AI_CONTRACT: ["请求无效，请刷新页面后重试。", "Invalid request. Refresh the page and try again."],
  NO_SUCH_OBSERVATION: ["该失败记录不存在。", "This failure record doesn't exist."],
  EVIDENCE_UNAVAILABLE: [
    "该失败证据未保存或已过期删除。",
    "This failure evidence wasn't kept, or it has expired and was deleted."
  ],
  INVALID_ARTIFACT_RANGE: ["请求的证据范围无效。", "The requested part of the evidence is invalid."],
  JOB_NOT_FAILED: ["只有失败的任务可以重试。", "Only failed jobs can be retried."],
  JOB_CANCELLED: ["任务已取消。", "The job was cancelled."],
  EMPTY_MODEL_OUTPUT: ["模型没有返回有效内容。", "The model returned no content."],
  INVALID_PROVIDER_RESPONSE: ["服务商返回的响应格式无效。", "The provider returned an invalid response."],
  INVALID_SEARCH_RESPONSE: ["搜索服务返回的格式无效。", "The search service returned an invalid response."],
  MCP_ERROR: ["MCP 协议请求失败。", "The MCP protocol request failed."],
  MCP_SEARCH_FAILED: ["MCP 搜索执行失败。", "The MCP search failed."],
  MCP_SEARCH_TOOL_NOT_FOUND: ["没有找到可用的 MCP 搜索工具。", "No usable MCP search tool was found."],
  MODEL_OUTPUT_INCOMPLETE: ["模型未能完整生成结果，请重试。", "The model did not complete the result. Please retry."],
  PROVIDER_RESPONSE_TOO_LARGE: ["服务商的响应超过大小限制。", "The provider response exceeds the size limit."],
  CREATE_PROBLEM_FAILED: ["创建题目失败。", "Problem creation failed."],
  INCOMPLETE_TESTDATA: ["沙箱没有生成完整的输入输出文件。", "The sandbox did not produce all input/output files."],
  INVALID_AI_DIFFICULTY: ["AI 返回的 CF 难度格式无效。", "The AI returned an invalid Codeforces rating."],
  INVALID_AI_RESOURCE_LIMITS: ["AI 返回的时间或内存限制无效。", "The AI returned invalid time or memory limits."],
  INVALID_AI_SAMPLE: ["AI 返回的样例格式无效。", "The AI returned invalid samples."],
  INVALID_AI_SOURCE: ["AI 返回的原题地址无效。", "The AI returned an invalid original-problem URL."],
  UNREADABLE_STATEMENT: [
    "无法辨认题面内容。请上传文字清晰、显示完整的图片，或直接提供 Markdown 题面。",
    "The problem statement could not be read. Upload a clear image with complete, readable text, or provide the statement as Markdown."
  ],
  INVALID_AI_STATEMENT: [
    "AI 返回的题面结构无效，请核对图片或文字是否清晰。",
    "The AI returned an invalid statement. Check that the image or text is readable."
  ],
  INVALID_AI_TAGS: ["AI 返回的中英标签格式无效。", "The AI returned invalid bilingual tags."],
  INVALID_AI_FILE_IO: ["生成的文件输入输出配置无效。", "The generated file I/O configuration is invalid."],
  UNVERIFIED_AI_FILE_IO: [
    "生成的输入输出文件名与题面声明不一致，请检查题面。",
    "The generated input/output filenames do not match the statement. Please check the statement."
  ],
  INVALID_AI_TRANSLATION: ["AI 返回的翻译格式无效。", "The AI returned an invalid translation."],
  INVALID_AI_TUTORIAL: [
    "AI 返回的题解未通过格式或事实校验，请重试生成。",
    "The tutorial failed format or factual validation. Retry generation."
  ],
  AI_TARGET_INFEASIBLE: [
    "需要选择可通过所有公开样例的错误解法。",
    "Choose a feasible challenge that passes all public examples."
  ],
  INVALID_GENERATED_CODE: ["AI 生成的 C++ 源码无效或过大。", "The generated C++ source is invalid or too large."],
  INVALID_GENERATED_JUDGE_INFO: ["生成的评测配置未通过校验。", "The generated judge configuration failed validation."],
  INVALID_SANDBOX_FILE: ["沙箱产物不符合文件或大小要求。", "A sandbox output failed file or size validation."],
  INVALID_SANDBOX_RESPONSE: [
    "沙箱响应或数据验证结果不完整。",
    "The sandbox response or test-data validation is incomplete."
  ],
  INVALID_SUBTASK_SCORES: ["子任务分值之和必须为 100。", "Subtask scores must sum to 100."],
  TEST_COUNT_RATIO_UNREPRESENTABLE: [
    "无法在 1000 个测试点以内按子任务分值精确等分，请调整子任务分值。",
    "The subtask scores cannot be represented by equally weighted tests within 1,000 cases. Adjust the subtask scores."
  ],
  TEST_COUNT_ADJUSTED: [
    "已增加测试点数量，使每个测试点分值相同并符合子任务分值比例。",
    "The test count was increased to preserve equal points per test and the subtask score ratios."
  ],
  TUTORIAL_REFERENCE_UNAVAILABLE: [
    "没有可供讲解的参考程序，已跳过题解。其他步骤不受影响。",
    "The tutorial was left out: there's no reference solution to explain. The other steps aren't affected."
  ],
  AI_TARGET_REJECTED: [
    "用于检验数据的错误解法不合适，未启用新数据。",
    "A wrong solution meant to test the data wasn't suitable. The new data was not activated."
  ],
  CASE_CAPACITY_ADJUSTED: [
    "部分子任务的测试点数量已增加，以便为其中的错误或低效算法构造反例；这些子任务的分值不变，由其测试点平分。",
    "Some subtasks got more test cases so that counterexamples to their wrong or slow algorithms can be built. Their points don't change; their test cases share them."
  ],
  DIFFERENTIAL_INPUTS_REPEATED: [
    "对拍中有重复的输入：检查次数多于不同输入的数量，重复的输入不会增加覆盖。合法输入很少时这是正常的。",
    "Some differential inputs were repeated: there were more checks than distinct inputs, and a repeated input adds no coverage. This is expected when few legal inputs exist."
  ],
  FINAL_CASES_REPEATED: [
    "部分测试点的输入完全相同：重复的测试点不会增加覆盖。",
    "Some test cases have exactly the same input: a repeated test case adds no coverage."
  ],
  INVALID_TEST_COUNT: ["测试数据组数必须为 5 到 1000。", "The number of test cases must be between 5 and 1000."],
  INVALID_TEST_PLAN: ["AI 返回的子任务和数据范围规划无效。", "The AI returned an invalid subtask/constraint plan."],
  INVALID_AI_QUALITY_PLAN: [
    "AI 返回的对拍和对抗测试方案不符合方案规则，已被拒绝，尚未运行任何程序。重试会重新生成方案。",
    "The AI's differential and adversarial testing plan breaks the plan's rules, so it was rejected. No programs have run. Retrying asks for a new plan."
  ],
  TESTDATA_QUALITY_GATE_FAILED: [
    "数据未通过对拍、多种正解验证或错误算法拦截，未启用新数据。请查看任务中的验证失败原因并重试。",
    "Differential testing, alternative correct solutions or adversarial checks failed. The new data was not activated. Review the validation failure in this job and retry."
  ],
  TESTDATA_QUALITY_PROTOCOL_UNSUPPORTED: [
    "交互题和通信题使用协议验证；当前独立对拍和错误算法拦截仅适用于传统题。",
    "Interactive and communication problems use protocol validation. Independent differential and adversarial checks currently apply to traditional problems."
  ],
  AI_CHECKER_CONTROL_FAILED: [
    "检查器未通过独立样例校验，请核对合法解、错解和分值，重新生成或在草稿中配置检查器。",
    "The checker failed a separate test. Review valid alternatives, wrong answers and scores, then regenerate or configure the checker on the draft."
  ],
  PARTIAL_SCORE_CHECKER_NOT_ALLOWED: [
    "当前检查器仅允许通过或失败。如原题有部分分，请在评测预览中选择按题面打分。",
    "This checker requires a pass or fail verdict. If the source awards partial credit, choose partial scoring in the preview."
  ],
  SAMPLES_TOO_LARGE: ["样例和源码请求总大小超过 16 MiB。", "Samples and source exceed the 16 MiB request limit."],
  SANDBOX_DISCONNECTED: ["沙箱连接中断，请重试。", "The sandbox disconnected. Please retry."],
  SANDBOX_TIMEOUT: ["生成任务超过沙箱运行时限。", "Generation exceeded the sandbox time limit."],
  TESTDATA_TOO_LARGE: ["生成的数据超过 8 GiB 上限。", "Generated data exceeds the 8 GiB limit."],
  UNVERIFIED_AI_SOURCE: [
    "搜索结果无法验证 AI 返回的原题地址。",
    "Search results do not verify the original-problem URL returned by AI."
  ],
  UPLOAD_GENERATED_FILE_FAILED: ["保存生成的数据文件失败。", "Saving a generated data file failed."],
  PROBLEM_CHANGED_DURING_AI: [
    "已审核的题面、来源或评测设置发生了变化。请重新核对草稿，从当前版本发起任务。",
    "The reviewed statement, source or judging settings changed. Review the draft and start a task from its current revision."
  ],
  PERMISSION_DENIED: ["没有执行此操作的权限。", "You do not have permission for this action."],
  LLM_NOT_CONFIGURED: ["请先配置 LLM API Key 和模型。", "Configure an LLM API key and model first."],
  MODEL_NOT_CONFIGURED: ["请先选择或输入模型编号。", "Select or enter a model ID first."],
  SEARCH_NOT_CONFIGURED: [
    "尚未配置搜索服务；原题检索需要搜索 API。",
    "Search is not configured; source discovery requires a search API."
  ],
  PROVIDER_HTTP_ERROR: [
    "服务商拒绝了请求，请检查 API 格式、模型、密钥与推理参数。",
    "The provider rejected the request. Check API format, model, key and reasoning settings."
  ],
  PROVIDER_NETWORK_ERROR: ["无法连接到服务商。", "Unable to connect to the provider."],
  PROVIDER_TIMEOUT: ["服务商请求超时，请稍后重试。", "The provider timed out. Please retry."],
  MODEL_DISCOVERY_UNSUPPORTED: [
    "此服务商不支持模型列表，请手工填写模型编号。",
    "Model discovery is unsupported; enter the model ID manually."
  ],
  PRIVATE_ENDPOINT_BLOCKED: [
    "内网或本机 API 地址需要站点管理员在“站点管理”中批准后才能使用。",
    "A private or local API address can be used only once a site administrator approves it in Site management."
  ],
  ENDPOINT_NOT_APPROVED: [
    "本站只允许使用站点管理员批准的 API 地址。请从预设中选择一个，或请管理员批准此地址。",
    "This site allows only API addresses a site administrator approved. Choose one from the presets, or ask an administrator to approve this address."
  ],
  AI_PAUSED: [
    "站点管理员已暂停 AI：排队中的任务会在恢复后继续。",
    "AI is paused by the site administrator. Queued jobs continue when it's resumed."
  ],
  AI_BUSY: [
    "站点的 AI 请求数已满，请稍后重试。",
    "The site is already running as many AI requests as it allows. Try again shortly."
  ],
  AI_BUDGET_EXCEEDED: [
    "你在最近 24 小时内的 AI 用量已达到站点上限。任务已保存进度，额度恢复后可以重试。",
    "You've reached the site's AI limit for the last 24 hours. The job kept its progress; retry once the limit allows."
  ],
  AI_REQUEST_EXCEEDS_BUDGET: [
    "单次请求可能使用的 token 超过了站点的 24 小时上限，请调低输出 token 上限。",
    "One request could use more tokens than the site's 24-hour limit. Lower the maximum output tokens."
  ],
  MODEL_SETTINGS_CHANGED: ["设置已更改。请重新加载并核对修改。", "Settings changed. Reload and review your edits."],
  INVALID_MODEL_SETTINGS: ["请检查模型名称、上限和币种。", "Check the model names, limits and currency."],
  INVALID_SITE_MODEL_POLICY: [
    "站点 AI 设置有误，请联系管理员。",
    "The site's AI settings need administrator attention."
  ],
  AI_CAPABILITY_REQUIRED: ["尚未验证任务所需的能力。", "A required capability has not been verified."],
  PROVIDER_RETENTION_DENIED: ["保留设置不允许此操作。", "Retention settings prevent this operation."],
  AI_PRICE_UNKNOWN: [
    "要应用费用上限，需要所选币种的完整价格。",
    "The spending limit requires complete prices in the selected currency."
  ],
  AI_TOOL_LIMIT: ["已达到上限。已完成的工作已保留。", "Limit reached. Finished work is saved."],
  PROVIDER_MODEL_CHANGED: [
    "服务商已更换此名称对应的模型，请重新检查兼容性。",
    "The provider changed the model behind this name. Check compatibility again."
  ],
  PROVIDER_OUTPUT_LIMIT_EXCEEDED: [
    "服务商返回的内容超出输出上限，未执行该回复中的工具调用。",
    "The provider exceeded the output limit. No tool ran from this reply."
  ],
  PROVIDER_DATA_BLOCKED: [
    "已拦截敏感数据，请检查服务商设置。",
    "Sensitive data was blocked. Review the provider settings."
  ],
  PROVIDER_RATE_LIMITED: [
    "服务商正在限流。请先核对用量，再决定是否重试。",
    "The provider is limiting requests. Review usage before trying again."
  ],
  PROVIDER_ACKNOWLEDGEMENT_UNKNOWN: [
    "服务商可能已对此请求计费。请先核对用量，再决定是否授权新请求。",
    "The provider may have charged for this request. Check usage before authorizing another one."
  ],
  DATABASE_CONFLICT: [
    "数据库繁忙，此步骤未能保存，请重试。",
    "The database was busy and couldn't save this step. Please retry."
  ],
  DATABASE_CONFLICT_UNCERTAIN: [
    "数据库繁忙，服务商的回复可能未保存，但可能已计费。请先核对用量，再决定是否重试。",
    "The database was busy, so the provider's reply may not have been saved, but it may have been charged. Check usage before you retry."
  ],
  PROVIDER_RESULT_UNRECOVERABLE: [
    "无法恢复回复。再次请求可能产生额外费用。",
    "The reply could not be recovered. A new request may cost extra."
  ],
  PROVIDER_CANCEL_UNSUPPORTED: ["服务商无法确认取消。", "The provider cannot confirm cancellation."],
  PROVIDER_REPORTED_ERROR: [
    "服务商请求失败。请先核对用量，再发送新请求。",
    "The provider request failed. Review usage before sending another request."
  ],
  INVALID_MODEL_ACTION: [
    "回复未通过校验，未执行其中的工具调用。",
    "The reply could not be validated. No tool ran from it."
  ],
  INVALID_TOOL_CALL: [
    "回复未通过校验，未执行其中的工具调用。",
    "The reply could not be validated. No tool ran from it."
  ],
  CONTINUATION_UNAVAILABLE: [
    "无法使用已保存的上下文继续此会话。",
    "This session cannot continue with the saved context."
  ],
  CONTINUATION_TOO_LARGE: [
    "无法使用已保存的上下文继续此会话。",
    "This session cannot continue with the saved context."
  ],
  SESSION_UNAVAILABLE: ["无法使用已保存的上下文继续此会话。", "This session cannot continue with the saved context."],
  AI_TOOL_RESULT_LIMIT: ["工具结果超出大小上限。", "The tool result exceeds the allowed size."],
  WORKSPACE_CONFLICT: [
    "草稿已更改，请先重新加载当前版本再编辑。",
    "The draft changed. Reload the current revision before editing."
  ],
  AI_CAPABILITY_UNSUPPORTED: ["暂无支持此操作的评测机。", "No compatible judge is available for this operation."],
  OPERATION_DEADLINE: ["操作已超时。", "The operation reached its time limit."],
  JOB_LEASE_LOST: [
    "当前工作进程已停止，请刷新查看最新状态。",
    "This worker stopped. Refresh to see the current status."
  ],
  OPERATION_LEASE_LOST: [
    "当前工作进程已停止，请刷新查看最新状态。",
    "This worker stopped. Refresh to see the current status."
  ],
  TURN_IDENTITY_CONFLICT: [
    "已保存的调用与结果不匹配，任务已停止，等待核对。",
    "The saved call and result do not match. Work stopped for review."
  ],
  TOOL_RESULT_MISMATCH: [
    "已保存的调用与结果不匹配，任务已停止，等待核对。",
    "The saved call and result do not match. Work stopped for review."
  ],
  OPERATION_DEPENDENCY_CONFLICT: [
    "已保存的调用与结果不匹配，任务已停止，等待核对。",
    "The saved call and result do not match. Work stopped for review."
  ],
  INVALID_MODEL_TURN: [
    "本轮未能完成。请先核对已保存的成果和用量，再继续。",
    "The turn could not finish. Check saved work and usage before continuing."
  ],
  TURN_STORAGE_UNAVAILABLE: [
    "本轮未能完成。请先核对已保存的成果和用量，再继续。",
    "The turn could not finish. Check saved work and usage before continuing."
  ],
  MODEL_TURN_FAILED: [
    "本轮未能完成。请先核对已保存的成果和用量，再继续。",
    "The turn could not finish. Check saved work and usage before continuing."
  ],
  RESPONSE_PROVIDER_BINDING_CHANGED: [
    "服务商配置已更改，请核对后再继续。",
    "The provider configuration changed. Review it before continuing."
  ],
  AI_JOB_REQUEST_LIMIT: [
    "此任务的模型和搜索请求已达到站点允许的数量。",
    "This job has made as many model and search requests as the site allows."
  ],
  AI_DIAGNOSTICS_BUSY: [
    "模型列表或连接测试请求过多，请等待当前请求完成后重试。",
    "Too many model-list or connection-test requests are running. Wait for them to finish and retry."
  ],
  HTTPS_REQUIRED: ["请使用 HTTPS API 地址。", "Use an HTTPS API endpoint."],
  INVALID_BASE_URL: [
    "Base URL 必须是有效地址，不能包含密钥、查询参数或用户名密码。",
    "Base URL must be valid and contain no credentials or query parameters."
  ],
  TOO_MANY_ACTIVE_JOBS: [
    "你已有 100 个运行中或排队的 AI 任务，请等待部分任务完成。",
    "You already have 100 AI jobs running or queued. Wait for some to finish."
  ],
  PROBLEM_AI_BUSY: ["此题已有 AI 任务正在执行。", "An AI job is already running for this problem."],
  SANDBOX_UNAVAILABLE: ["评测沙箱暂不可用，请稍后重试。", "The judging sandbox is unavailable. Please retry."],
  SANDBOX_GENERATION_FAILED: [
    "生成程序编译、运行、输入约束、样例、对拍或对抗测试失败。",
    "Generated code failed compilation, execution, input validation, sample checks, differential testing or adversarial checks."
  ],
  INVALID_MODEL_JSON: [
    "模型返回格式错误，请重试或更换模型。",
    "The model returned invalid JSON. Retry or choose another model."
  ],
  MODEL_OUTPUT_TRUNCATED: [
    "模型输出达到长度上限，请提高输出 token 上限。",
    "Model output was truncated. Increase the output token limit."
  ],
  OUTPUT_CASE_REVIEW_RECOMMENDED: [
    "题面中的大小写要求不明确，已保留 AI 判断，请核对输出格式与判题规则。",
    "The statement does not clearly specify output case rules. The AI decision was kept; review the output format and checker."
  ],
  GENERATED_DATA_REVIEW_RECOMMENDED: [
    "数据已生成并完成可执行验证；仍请审阅约束覆盖和算法正确性。",
    "Data passed executable checks; review constraint coverage and algorithm correctness."
  ],
  AI_PROTOCOL_HELPER_UNSUPPORTED: [
    "当前辅助评测程序的语言或接口不支持 AI 自动生成；请使用受支持的 C++、testlib、标准输入输出协议，或手动配置评测。",
    "The configured judging helper is unsupported by AI generation. Use a supported C++/testlib/stdio protocol or configure judging manually."
  ],
  AI_HELPER_SETTINGS_UNSUPPORTED: [
    "题目自带的评测辅助程序使用了 AI 无法按原设置检验的编译选项或限制（时限至多 60 秒、内存至多 4096 MiB）。请调整其设置后重试。",
    "The problem's own judging helper has compile options or limits that AI generation can't check it with (at most 60 seconds and 4096 MiB). Change its settings and retry."
  ],
  AI_ALLOCATION_REVIEW_REQUIRED: [
    "测试点数量的变化需要你确认，任务会在确认后继续。",
    "The test case counts would change. The job continues once you approve them."
  ],
  ALLOCATION_REVIEW_CHANGED: [
    "建议的测试点数量已经变化，请刷新后重新核对。",
    "The proposed test case counts have changed. Reload the page and check them again."
  ],
  TEST_COUNT_COVERAGE_EXCEEDED: [
    "覆盖全部要求需要超过 1000 个测试点，请减少子任务或要求。",
    "Covering every requirement would take more than 1000 test cases. Use fewer subtasks or requirements."
  ],
  AI_SOURCE_BUDGET_EXHAUSTED: [
    "查找原题已用完允许的模型请求次数。请自行填写来源，或重试。",
    "The search for the original problem used all its model requests. Enter the source yourself or retry."
  ],
  FILE_HASH_MISMATCH: [
    "文件内容与上传时的记录不一致，请重新上传后再试。",
    "A file's content doesn't match what was recorded at upload. Upload it again, then retry."
  ],
  INVALID_AI_ACTION: ["无法用所选步骤开始任务，请重新选择。", "A job can't start with these steps. Choose them again."],
  INVALID_IMPORT_MATERIAL: [
    "导入的内容已失效或发生变化，请重新导入。",
    "The imported content has expired or changed. Import it again."
  ],
  AI_SCORING_REVIEW_REQUIRED: [
    "生成的数据无法按题目现有的计分设置发布。请查看下方的差异：确认后可按新的设置继续，或先在评测设置中修改子任务后重试。",
    "The generated data can't be published with the problem's current scoring settings. Review the difference below: approve it to continue with the new settings, or change the subtasks in the judging settings first and retry."
  ],
  AI_REPLAY_UNSUPPORTED: [
    "无法重放此失败：所需的程序或保存的证据已不存在，或者这类失败无法按单个输入重放。",
    "This failure can't be replayed: a program or the kept evidence it needs is gone, or it isn't a failure of one input."
  ],
  AI_JOB_BUSY: [
    "另一个操作刚刚处理了这个任务，或者它的状态已经改变。请刷新后再试。",
    "Another action just took this job, or its state changed. Refresh it and try again."
  ],
  INVALID_JOB_CURSOR: [
    "任务列表已过期，请刷新页面从头查看。",
    "The job list is out of date. Reload the page to see it from the start."
  ],
  AI_REPLAY_BUSY: [
    "已有一次重放在运行（每个任务、每位用户同时只能运行一次重放），请等它结束。",
    "A replay is already running (one at a time for each job and each user). Wait for it to finish."
  ],
  NO_SUCH_REPAIR: ["这次修复不存在，或没有保存它的修改。", "This repair doesn't exist, or its change wasn't kept."],
  INVALID_RETRY_MODE: [
    "这个任务不能以所选方式重试（例如所选程序不能修复）。请刷新后重新选择。",
    "The job can't be retried that way (e.g. the chosen program can't be repaired). Refresh and choose again."
  ],
  AI_JOB_ACTIVE: [
    "任务正在运行或排队，结束后才能重放其失败。",
    "The job is queued or running. Its failures can be replayed once it stops."
  ],
  AI_PROFILE_MISMATCH: [
    "即将发布的评测设置与检验数据时使用的设置不一致，已停止发布。",
    "The judging settings to be published differ from the ones the data was checked with, so nothing was published."
  ],
  AI_PROTOCOL_HELPER_MISSING: [
    "已配置的辅助评测程序源文件缺失，请上传文件或修正评测配置。",
    "A configured judging helper source file is missing. Upload it or correct the judge settings."
  ],
  PROTOCOL_ATTACHMENT_SAMPLES_NOT_APPLICABLE: [
    "附件已保留；协议题附件中的输入输出对未被当作可执行交互样例。请通过协议评测验证。",
    "Attachments were preserved. Input/output pairs in protocol-task attachments were not treated as executable interaction samples; validate them through the judging protocol."
  ],
  AI_IMPORT_TYPE_UNSUPPORTED: [
    "AI 导入支持传统题、交互题和通信题；提交答案题请手工创建。",
    "AI import supports traditional, interactive and communication problems. Create output-only tasks manually."
  ],
  AI_PROBLEM_TYPE_MISMATCH: [
    "所选题型或通信方式与题面协议不一致，请检查选择和题面。",
    "The selected problem type or communication mode conflicts with the statement. Check your selection and protocol."
  ],
  INVALID_AI_PROTOCOL: [
    "评测协议不完整或无效，请补充交互规则、通信流程和所需接口文件。",
    "The judging protocol is incomplete or invalid. Provide the interaction rules, communication flow and required interface files."
  ],
  REFERENCE_SAMPLES_UNAVAILABLE: [
    "没有适用样例，当前标程尚未通过样例校验。",
    "No applicable samples are available; the reference solution has not passed sample validation."
  ],
  TUTORIAL_CORRECTION_UNAVAILABLE: [
    "现在无法用标程替换题解中的代码。",
    "The tutorials' code can't be replaced by the reference solution now."
  ],
  NO_SUCH_DISCUSSION: ["题解不存在。", "The tutorial doesn't exist."],
  JOB_NOT_COMPLETED: ["任务尚未完成。", "The job hasn't completed."],
  TUTORIAL_REFERENCE_REJECTED: [
    "现有题解代码未通过编译或样例校验，已回退为独立生成标程。",
    "Existing tutorial code failed compilation or sample validation; an independent reference solution was generated instead."
  ],
  AI_IMPORT_TRADITIONAL_ONLY: [
    "此任务使用的导入流程不支持该题型。请选择传统题、交互题或通信题后重新导入；提交答案题请手工创建。",
    "This job used an import flow that did not support its type. Start a new import as traditional, interactive or communication; create output-only tasks manually."
  ],
  TESTDATA_TRADITIONAL_ONLY: [
    "自动数据生成支持传统题、交互题和通信题；提交答案题请手工配置数据。",
    "Automatic test-data generation supports traditional, interactive and communication problems. Configure output-only data manually."
  ],
  INVALID_REASONING_BUDGET: [
    "Anthropic 数字推理预算须至少为 1024，且小于输出 token 上限。",
    "Anthropic reasoning budget must be at least 1024 and below the output token limit."
  ],
  IMPORT_CONTENT_REQUIRED: ["请上传题面图片或输入 Markdown。", "Upload a problem image or enter Markdown."],
  INVALID_IMAGE: ["请使用 PNG、JPEG、WebP 或 GIF 图片。", "Use PNG, JPEG, WebP or GIF images."],
  INTERNAL_ERROR: [
    "后台任务发生错误，请检查服务器日志或重试。",
    "The background task failed. Check server logs or retry."
  ]
};
export function aiError(value: string) {
  const surviving = String(value || "").match(
    /^SANDBOX_GENERATION_FAILED:\s*Data quality insufficient:\s*challenges survived \(([a-z0-9_-]{1,48}(?:, [a-z0-9_-]{1,48}){0,3})\)$/
  );
  if (surviving)
    return aiText(
      `以下错误或低效算法仍能通过：${surviving[1]}。新数据未启用，请重试生成。`,
      `These wrong or slow algorithms still pass: ${surviving[1]}. The new data was not activated. Retry generation.`
    );
  const [code, detail = ""] = String(value || "INTERNAL_ERROR").split(/:\s*/, 2);
  // The plan's rejected fields are listed with the job (AiPlanIssues)
  const invalidFields = code === "INVALID_AI_QUALITY_PLAN" ? /^(\d+) invalid fields?\b/.exec(detail) : null;
  if (invalidFields)
    return aiText(
      `测试方案有 ${invalidFields[1]} 处不符合规则，已被拒绝，尚未运行任何程序。重试会重新生成方案。`,
      `The testing plan has ${invalidFields[1]} invalid ${invalidFields[1] === "1" ? "field" : "fields"}, so it was rejected. No programs have run. Retrying asks for a new plan.`
    );
  if (code === "TUTORIAL_CORRECTION_UNAVAILABLE" && detail === "FILE_IO")
    return aiText(
      "题目要求读写指定文件，而标程使用标准输入输出，不能直接作为题解代码。",
      "The problem reads and writes named files, and the reference solution uses standard input and output: it can't be the tutorials' code as it is."
    );
  if (code === "TUTORIAL_CORRECTION_UNAVAILABLE" && detail === "NOTHING_TO_CORRECT")
    return aiText("题解中的代码已经是标程，无需替换。", "The tutorials' code is already the reference solution.");
  if (code === "INVALID_AI_TUTORIAL" && Object.prototype.hasOwnProperty.call(tutorialErrors, detail))
    return aiText(...tutorialErrors[detail]);
  const status = /^\d{3}$/.test(detail) ? Number(detail) : undefined;
  if (code === "PROVIDER_HTTP_ERROR" && status) {
    const messages: Record<number, [string, string]> = {
      400: [
        "服务商拒绝了参数，请检查模型、推理强度与输出 token 上限。",
        "The provider rejected the parameters. Check the model, reasoning effort and output token limit."
      ],
      401: [
        "服务商未接受 API Key，请检查密钥是否正确或已过期。",
        "The provider rejected the API key. Check whether it is correct or expired."
      ],
      402: ["服务商账户余额不足，请检查账户额度。", "The provider account has insufficient credit. Check its balance."],
      403: ["此 API Key 没有访问所选模型或服务的权限。", "This API key cannot access the selected model or service."],
      404: [
        "服务商接口或模型不存在，请检查 Base URL 和模型编号。",
        "The provider endpoint or model was not found. Check the Base URL and model ID."
      ],
      429: [
        "服务商请求过于频繁或额度已用尽，请稍后重试或检查额度。",
        "The provider rate limit or quota was reached. Retry later or check your quota."
      ]
    };
    return aiText(...(messages[status] || errors.PROVIDER_HTTP_ERROR)) + ` (HTTP ${status})`;
  }
  const translation = errors[code];
  // Error payloads can include provider responses. Never render arbitrary text or credentials.
  return translation
    ? aiText(...translation)
    : aiText("AI 操作失败，请重试或检查服务器日志。", "The AI action failed. Retry or check server logs.");
}

function validationError(data: any) {
  const messages: string[] = Array.isArray(data?.message)
    ? data.message.filter(value => typeof value === "string")
    : [];
  const details = messages
    .map(message => {
      if (/^(?:llm\.)?maxTokens\b/.test(message)) {
        const maximum = message.match(/must not be greater than (\d+)$/)?.[1];
        const minimum = message.match(/must not be less than (\d+)$/)?.[1];
        if (maximum)
          return aiText(`输出 token 上限不能超过 ${maximum}。`, `Maximum output tokens must not exceed ${maximum}.`);
        if (minimum)
          return aiText(`输出 token 上限不能小于 ${minimum}。`, `Maximum output tokens must be at least ${minimum}.`);
        return aiText("输出 token 上限必须为整数。", "Maximum output tokens must be an integer.");
      }
      const field = message.match(/^(llm|search)\.(baseUrl|apiKey|model|reasoning|type|tool)\b/);
      if (field) {
        const names: Record<string, [string, string]> = {
          baseUrl: ["Base URL", "Base URL"],
          apiKey: ["API Key", "API key"],
          model: ["模型编号", "Model ID"],
          reasoning: ["推理强度 / token 预算", "Reasoning effort / token budget"],
          type: ["API 类型", "API format"],
          tool: ["搜索工具名", "Search tool name"]
        };
        return (
          aiText(
            field[1] === "llm" ? "语言模型：" : "搜索服务：",
            field[1] === "llm" ? "Language model: " : "Search: "
          ) +
          aiText(...names[field[2]]) +
          aiText("格式或长度无效。", " has an invalid format or length.")
        );
      }
      return "";
    })
    .filter(Boolean);
  return (
    [...new Set(details)].join(" ") ||
    aiText("请求参数无效，请检查表单中的输入。", "Invalid request parameters. Check the form inputs.")
  );
}

export async function aiCall<T = any>(
  method: string,
  body: any = {},
  options: { signal?: AbortSignal; timeout?: number } = {}
): Promise<T> {
  const reply = await send({
    path: `ai/${method}`,
    method: "post",
    body,
    signal: options.signal,
    timeoutMs: options.timeout
  });
  if (reply.lost === "cancelled") throw new DOMException("AI request cancelled.", "AbortError");
  // An import may have been taken over all the same. The job list knows.
  if (method === "start" && (reply.lost || reply.unconfirmed))
    throw new Error(
      aiText(
        "没有收到服务器的确认，任务可能已经创建。请先检查任务列表，避免重复导入。",
        "The server's confirmation didn't arrive, so the job may already exist. Check the job list before importing again."
      )
    );
  if (reply.lost || reply.unconfirmed) throw new Error(describeFailure(reply));
  const { status, data, requestId } = reply;
  if (status === 400) throw new Error(validationError(data) + " (HTTP 400)");
  const httpErrors: Record<number, [string, string]> = {
    401: ["登录已失效，请重新登录后重试。", "Your session has expired. Sign in again and retry."],
    403: ["没有执行此操作的权限。", "You do not have permission for this action."],
    404: [
      "OJ 的 AI 接口不可用，请联系管理员检查部署。",
      "The OJ AI endpoint is unavailable. Ask the administrator to check the deployment."
    ],
    413: ["请求内容过大，请减小图片或题面的大小。", "The request is too large. Reduce the image or statement size."],
    429: ["OJ 请求过于频繁，请稍后重试。", "Too many OJ requests. Please retry later."],
    502: ["OJ 后端暂时不可用，请稍后重试。", "The OJ backend is temporarily unavailable. Please retry later."],
    503: ["OJ 后端暂时不可用，请稍后重试。", "The OJ backend is temporarily unavailable. Please retry later."],
    504: [
      "OJ 等待服务商响应超时。配置可能已保存，请刷新确认后再测试。",
      "The OJ timed out waiting for the provider. Configuration may already be saved; refresh to confirm before testing again."
    ]
  };
  if (![200, 201].includes(status)) {
    // The server's log quotes the same ID for the failure.
    const errorId = status >= 500 ? requestId : undefined;
    throw new Error(
      aiText(
        ...(httpErrors[status] || [
          "OJ 服务器处理请求失败，请稍后重试。",
          "The OJ server could not process the request. Please retry later."
        ])
      ) + (errorId ? ` (HTTP ${status}, ${aiText("错误编号", "error ID")} ${errorId})` : ` (HTTP ${status})`)
    );
  }
  if (!data || typeof data !== "object")
    throw new Error(
      aiText("OJ 服务器返回了无效响应，请稍后重试。", "The OJ server returned an invalid response. Please retry later.")
    );
  if (data.error) throw Object.assign(new Error(aiError(data.message || data.error)), { code: String(data.error) });
  return data;
}
const jobKeys = new OperationKeys();
/** Starts a job somebody asked for. Sent again after a lost answer, it's the same job. */
export async function startAiJob(
  fields: Record<string, unknown>,
  options?: { signal?: AbortSignal; timeout?: number }
) {
  const result = await aiCall("start", { ...fields, ...jobKeys.of(fields) }, options);
  jobKeys.done();
  return result;
}
export async function uploadAiAttachment(
  file: File,
  onProgress: (value: FileUploadApiProgress) => void,
  signal?: AbortSignal
): Promise<string> {
  let attachmentToken: string;
  const result = await callApiWithFileUpload<any, any>({
    api: async request => {
      if (request.uploadInfo?.uuid) return { response: { attachmentToken } };
      const prepared = await aiCall(
        "prepareAttachment",
        { filename: file.name, size: file.size },
        { signal, timeout: 30000 }
      );
      if (!prepared.signedUploadRequest || !prepared.attachmentToken)
        throw new Error(
          aiText("附加文件上传准备失败，请重试。", "Attachment upload preparation failed. Please retry.")
        );
      attachmentToken = prepared.attachmentToken;
      return { response: prepared };
    },
    request: {},
    file,
    onProgress,
    signal,
    uploadTimeoutMs: 120000,
    uploadAttempts: 1
  });
  if (signal?.aborted || result.uploadCancelled) throw new DOMException("Attachment upload cancelled.", "AbortError");
  if (["ECONNABORTED", "ETIMEDOUT"].includes(result.uploadError?.code))
    throw new Error(
      aiText("附加文件上传超时，请检查网络后重试。", "Attachment upload timed out. Check your connection and retry.")
    );
  if (result.uploadError || result.requestError || !attachmentToken)
    throw new Error(aiText("附加文件上传失败，请重试。", "Attachment upload failed. Please retry."));
  return attachmentToken;
}

export async function startAiAfterSave(problemId: number) {
  if (!appState.currentUserHasPrivilege("UseAi" as any)) return;
  return aiCall("start", { problemId, action: "metadata", automatic: true });
}
export type AiArtifactRole = "input" | "actual" | "expected" | "diagnostics";
export interface AiArtifact {
  name: string;
  role: AiArtifactRole;
  classification: "public" | "author-private" | "hidden-test";
  size: number;
  originalSize: number;
  sha256: string;
  preview: string;
  binary: boolean;
  stored: boolean;
  missing?: string;
}
/** A failed AI run, as kept with its evidence (ai/failures). */
export interface AiObservation {
  id: string;
  /** About a validation case that must stay unknown to whoever writes the programs: only its status is told */
  protected?: true;
  createdAt: string;
  expiresAt: string;
  evidence: "stored" | "partial" | "none" | "unavailable" | "expired";
  current: boolean;
  kind: string;
  fatal: boolean;
  relation?: "small_counterexample";
  context?: "tutorial-reference";
  origin: "local" | "judge" | "backend";
  operation: "generate" | "validate-reference";
  phase: string;
  role?: string;
  candidate?: string;
  subject?: string;
  subtask?: number;
  scenarioIndex?: number;
  verdict?: string;
  expectedBasis?: "official_sample" | "candidate_oracle" | "reference_output";
  execution?: {
    status: string;
    exitCode?: number;
    termination?: string;
    timeMs?: number;
    memoryBytes?: number;
    timeLimitMs?: number;
    memoryLimitBytes?: number;
    // "reused": measured by an earlier run and loaded from its receipt (review Part V, R4); absent on older jobs
    timing?: "fresh" | "reused";
  };
  difference?: {
    unit: "token" | "line" | "byte";
    index: number;
    actualLine?: number;
    expectedLine?: number;
    actual: string;
    expected: string;
  };
  search?: { attempts: number; budget: number; stoppedBy: "budget" | "capacity" };
  summary: string;
  evidenceError?: string;
  artifacts: AiArtifact[];
  profile?: {
    architecture: string;
    compiler: string;
    checker: string;
    auxiliary: { timeLimitMs: number; memoryLimitMiB: number };
    solution: { timeLimitMs: number; memoryLimitMiB: number };
  };
  // Its latest replays, latest last, and whether it can be replayed now
  replays?: AiReplayRecord[];
  replay?: { available: true } | { available: false; reason: string };
}

/** What runs the programs of a job: where, on what, and what it took from earlier attempts. */
export interface AiRuntimeIdentity {
  judgeProgram: string;
  sandboxImage: string;
  arch: string;
}

/** One run of a replay. */
export interface AiReplayRun {
  outcome: "failed" | "passed";
  kind?: string;
  verdict?: string;
  summary: string;
  execution?: AiObservation["execution"];
}

/** A replay of a kept failure (ai/replayFailure), as kept with it. */
export interface AiReplayRecord {
  id: string;
  status: "running" | "failed" | "reproduced" | "not_reproduced" | "unstable" | "different";
  startedAt: string;
  finishedAt?: string;
  check: "compile" | "validate" | "generate" | "run" | "compare" | "checker";
  revision: "same" | "changed" | "unknown";
  profiles: "same" | "changed" | "unknown";
  runs?: AiReplayRun[];
  origin?: "local" | "judge";
  runtime?: AiRuntimeIdentity;
  error?: string;
  // The repair it tested: the job replayed the failure with that repair's program
  repair?: number;
}
// "repair": a program the owner chose (with `role`); "regenerate": every program written again from the same plan
export type AiRetryFrom = "validate-samples" | "std" | "replace-scoring" | "repair" | "regenerate";

/** A program an AI job replaced to repair a failure (review Part III, W04). */
export interface AiRepairRevision {
  round: number;
  role: string;
  by: "automatic" | "owner";
  observationId: string;
  failure: { kind: string; phase: string; subject?: string };
  /** Made for a protected validation case: what was changed isn't told */
  protected?: true;
  from?: string;
  to?: string;
  at: string;
  rejected?: "IDENTICAL" | "INVALID";
  test?: "passed" | "failed" | "unstable" | "untested";
  result?: string;
  // The size of its change; the change itself is read with ai/repairChange
  diff?: { added: number; removed: number; truncated: boolean };
}

/** A run of an AI job's programs, as the job kept it (review Part III, §8.4). */
export interface AiRunRecord {
  at: string;
  operation: "generate" | "replay";
  seconds: number;
  // "passed", the kind of its failure, or a replay's outcome
  result: string;
  origin?: "local" | "judge";
  reuse?: { builds: number; inputs: number };
  // The repair whose program it ran first, or the repair a replay tested
  repair?: number;
}

/** An AI job's model requests for one purpose, as it counted them; tokens are those providers reported. */
/**
 * A purpose's requests as the job counted them (review Part IV, W01): `generations` are paid model generations;
 * `requests` every model request sent, polls recovering a background response included; `unreported` generations whose
 * usage no response reported. Jobs from before count no generations.
 */
export interface AiSpending {
  generations?: number;
  requests: number;
  failed: number;
  searches: number;
  inputTokens: number;
  outputTokens: number;
  unreported: number;
}

/** A job's requests as recorded (ai_usage): the same counts, and the cached and reasoning tokens providers reported */
export interface AiJobUsage extends AiSpending {
  generations: number;
  cachedTokens?: number | null;
  reasoningTokens?: number | null;
  // By what each request was for when it was sent (requests recorded before Part 35 have no purpose)
  purposes?: Record<string, { generations: number; requests: number }>;
}

/** A rule a rejected testing plan broke, at a field (review Part IV, W01) */
export interface AiPlanIssue {
  path: string;
  rule:
    | "required"
    | "type"
    | "const"
    | "enum"
    | "nonEmpty"
    | "maxLength"
    | "pattern"
    | "minItems"
    | "maxItems"
    | "unique"
    | "reserved"
    | "reference"
    | "wrongTarget";
  expected?: string | number;
  actual?: string | number;
  repairClass: "format" | "restatement" | "reference" | "content";
}

/** Why an AI job stopped for its owner instead of repairing a program by itself. */
export interface AiRepairReview {
  reason:
    | "ATTRIBUTION"
    | "PROBLEM_HELPER"
    | "TUTORIAL_REFERENCE"
    | "CAPACITY"
    | "BUDGET"
    | "UNCLASSIFIED"
    | "REPAIR_LIMIT"
    | "UNCHANGED"
    | "IDENTICAL"
    | "INVALID"
    | "STALE"
    | "INFRASTRUCTURE"
    | "EVIDENCE";
  roles: string[];
  observationId?: string;
  kind: string;
  phase?: string;
  role?: string;
  subject?: string;
  at: string;
}

/** A subtask given more test cases than its share of points, so that counterexamples can be built in it. */
export interface AiCaseCapacity {
  subtask: number;
  from: number;
  to: number;
  // The targets that had no test case to be built in
  targets: string[];
}

/** A final test case replaced by a counterexample: one the extra search found, or a small one from differential tests. */
export interface AiCaseReplacement {
  // The test case's number, from 1
  case: number;
  source: "search" | "small_counterexample";
  // The targets the new case rejects, and those whose witness the replaced case was
  kills: string[];
  moved: string[];
}

/** How a problem awards points, as an AI job keeps or replaces it. */
export interface AiScoringPolicy {
  runSamples: boolean;
  subtasks: Array<{
    points: number;
    scoringType: "Sum" | "GroupMin" | "GroupMul";
    dependencies: number[];
    timeLimit?: number;
    memoryLimit?: number;
  }>;
}

export type AiScoringReason =
  | { code: "SUBTASK_COUNT"; current: number; proposed: number }
  | { code: "SUBTASK_POINTS"; subtask: number; current: number; proposed: number }
  | { code: "SUBTASK_ORDER" }
  | { code: "SUBTASK_LIMITS" | "CASE_LIMITS" | "CASE_POINTS"; subtask: number };

/** How far the code of an AI tutorial is tested, up to being the reference program of the data in use */
export type AiTutorialAssurance =
  "untested" | "sample-tested" | "data-tested" | "independently-verified" | "active" | "superseded" | "rejected";

/** An AI tutorial the job published, and what its code passed (review Part III, H08). */
export interface AiTutorialView {
  // Jobs from before it was kept have only the status
  assurance?: AiTutorialAssurance;
  discussionId: number;
  locale: "zh_CN" | "en_US";
  status: "no-code" | "unchecked" | "passed-samples" | "rejected" | "qualified" | "superseded";
  samplesPassed?: number;
  // Why rejected code was rejected
  kind?: string;
  subject?: string;
  reason?: string;
  observationId?: string;
  corrected?: string;
}

/** A task's execution model, as the job extracted it and checked it against the installed runners (review Part V, R1). */
export type AiTaskMode = "batch" | "interactive_stdio" | "sequential_communication" | "persistent_duplex";
export interface AiTaskContract {
  version: 1;
  mode: AiTaskMode;
  lifetime: "single_process" | "single_session" | "two_fresh_processes" | "two_live_isolated_roles";
  interface: {
    headers: { name: string; identity: string }[];
    functions: { name: string; signature: string; owner: "contestant" | "grader"; role: string }[];
  };
  roles: { name: string; permittedInformation: string[] }[];
  framing: string;
  scoring: { scope: "case" | "subtask"; reduction: "binary" | "sum" | "min" | "max"; metric: string };
}
export interface AiRunnerCapabilities {
  version: 1;
  modes: AiTaskMode[];
  lifetimes: AiTaskContract["lifetime"][];
  scoring: string[];
  compileLink: boolean;
  qualification: boolean;
  receipts: boolean;
}

/** One attempt at one stage; retries add attempts instead of overwriting the stage (review Part V, R5/R7). */
export interface AiStageAttempt {
  id: string;
  stage: string;
  attempt: number;
  startedAt: string;
  finishedAt?: string;
  status: "running" | "completed" | "failed" | "interrupted";
  generationId?: string;
  model?: string;
  policy?: string;
  promptBytes?: number;
  outputBytes?: number;
  durationMs?: number;
  requests?: number;
  responsePolls?: number;
  failedRequests?: number;
  reuses: string[];
  invalidates: string[];
}

export type AiBlockingReason =
  | { kind: "needs_configuration"; required: AiTaskContract; available: AiRunnerCapabilities[]; missing: string[] }
  | { kind: "plan_schema"; issues: AiPlanIssue[]; hash: string; remaining: number; status: string }
  | { kind: "plan_feasibility"; issues: AiPlanIssue[] }
  | {
      kind: "interface_mismatch";
      role: string;
      expected: AiTaskContract["interface"];
      proposed: { main: boolean; missing: string[] };
      diagnostics?: string;
    }
  | {
      kind: "candidate_baseline";
      candidate: string;
      corpus: "public_example" | "author_validation";
      sample?: string;
      reason: string;
    }
  | {
      kind: "qualification_failed";
      role?: string;
      observationId?: string;
      failureKind: string;
      subject?: string;
      profile?: { timeLimitMs?: number; memoryLimitMiB?: number; [key: string]: unknown };
      inputSize?: number;
      replay: string;
    }
  | { kind: "provenance_policy"; status: "unverified" | "not_attempted" }
  // Reasons a newer backend may add; shown by their kind
  | { kind: string; [key: string]: unknown };

export interface AiWorkflowState {
  version: 1;
  option: "default" | "qualify_first" | "metadata_only";
  blocking?: AiBlockingReason;
  stages: AiStageAttempt[];
  contract?: {
    status: "verified" | "unverified";
    value?: AiTaskContract;
    snapshot: string;
    available: AiRunnerCapabilities[];
    checkedAt: string;
  };
  provenance: { status: "verified" | "unverified" | "not_attempted"; reason?: string };
  corpus: {
    id: string;
    class: "public_example" | "author_validation" | "sealed_final";
    modelAccess: "private" | "summaries" | "model_visible";
    inputBytes?: number;
    outputBytes?: number;
  }[];
  candidates: {
    id: string;
    role: "baseline" | "novel" | "unqualified";
    status: "compiled" | "qualified" | "rejected";
    claim: string;
    reason?: string;
    source: string;
    qualification?: string;
  }[];
  compiled: Record<string, { source: string; interface?: string; profiles: string; at: string }>;
  regressions: {
    observationId: string;
    role: string;
    kind: string;
    replay: "pending" | "passed" | "failed" | "unstable" | "untested";
  }[];
  receipts?: { executions: number; comparisons: number; legality: number; fresh: number; reusedTiming: number };
}

/** The testing plan's one hash-bound field repair (review Part V, R2). */
export interface AiPlanRepair {
  schemaVersion: number;
  spent: number;
  limit: number;
  status: "pending" | "repairing" | "accepted" | "exhausted" | "review";
  proposalHash?: string;
  rejectedFields: number;
  acceptedRevision?: string;
  generationId?: string;
  structuredOutput: "json_schema" | "prompt_fallback";
}

export interface AiJob {
  id: string;
  problemId?: number;
  action: string;
  status: string;
  progress: number;
  step: string;
  error?: string;
  retryOptions?: AiRetryFrom[];
  // The programs the owner may have repaired (retry "repair")
  repairRoles?: string[];
  result: {
    discussionId?: number;
    discussionIds?: Record<string, number>;
    warnings?: string[];
    difficultyRationale?: string;
    sourceEvidence?: string;
    sourceSearch?: { status: string; searchCount: number };
    referenceSource?: { kind: "tutorial" | "model"; discussionId?: number; samplesPassed: number; validated: boolean };
    requestedCount?: number;
    generatedCount?: number;
    observationCount?: number;
    scoring?: { status: "kept" | "new" | "replaced"; subtasks: number; digest: string; previousDigest?: string };
    // Where the published test data was made, and how its run was come by
    execution?: {
      operation: string;
      origin: "local" | "judge";
      task?: string;
      result: "new" | "resumed" | "collected-again";
      attempt: string;
      runtime: AiRuntimeIdentity;
      startedAt: string;
      finishedAt: string;
      reuse: { builds: number; inputs: number };
    };
    // `distinct`: distinct inputs among the cases (absent before review Part III, W05)
    corpus?: { digest: string; cases: number; adversarial: number; distinct?: number };
    // Subtasks given more test cases than their share of points, so that their targets can be built (review Part III,
    // W05)
    caseCapacity?: AiCaseCapacity[];
    // Its tutorials and what their code passed; whether their code can be replaced by the reference solution
    tutorials?: AiTutorialView[];
    tutorialCorrection?: "available" | "pending" | "NO_REFERENCE" | "FILE_IO";
    // The programs the job replaced, and why it stopped for its owner (review Part III, W04)
    repair?: {
      automatic: number;
      limits: { automatic: number; total: number };
      revisions: AiRepairRevision[];
      review?: AiRepairReview;
      pending?: { role: string; observationId: string };
    };
    // The programs the published test data was made and checked with
    revision?: { digest: string; repairs: number };
    // Its runs, and its model requests by purpose and as recorded (review Part III, §8.4)
    evidence?: { runs: AiRunRecord[]; spending: Record<string, AiSpending>; usage?: AiJobUsage };
    // The testing plan's rejected fields, and how many of the job's plans were rejected (review Part IV, W01)
    planIssues?: AiPlanIssue[];
    planRejections?: number;
    // Contract, stages, corpus, candidates and what blocks the job; the plan's field repair (review Part V, R1–R5)
    workflow?: AiWorkflowState;
    planRepair?: AiPlanRepair;
    helpers?: Array<{
      role: "checker" | "interactor" | "manager";
      origin: "problem" | "ai";
      options: string;
      timeLimitMs: number;
      memoryLimitMiB: number;
    }>;
    scoringReview?: {
      current: AiScoringPolicy;
      proposed: AiScoringPolicy;
      currentDigest: string;
      proposedDigest: string;
      reasons: AiScoringReason[];
    };
    failure?: Pick<
      AiObservation,
      "id" | "kind" | "phase" | "role" | "candidate" | "subject" | "verdict" | "evidence" | "expiresAt"
    >;
    testdataQuality?: {
      version: 1;
      fuzzPassed: number;
      alternativeCount: number;
      alternativesPassed: number;
      challengeCount: number;
      challengesKilled: number;
      extraAttemptsUsed: number;
      // Distinct inputs among the differential cases (absent from older judges' receipts)
      fuzzDistinct?: number;
      challengeResults: Array<{
        id: string;
        kind: "wrong" | "slow";
        killedBy: number;
        verdict: "WA" | "RE" | "TLE" | "MLE";
        // Final cases it was run on, and how many of those rejected it
        tested?: number;
        kills?: number;
      }>;
      replacements?: AiCaseReplacement[];
      search?: { attempts: number; budget: number; found: number; unplaced: number; promoted: number };
      // The final cases challenges were run on: which rejected each one, and which passed it
      matrix?: Array<{ case: number; killed: string[]; passed: string[] }>;
    };
  };
}
export const actionName = (name: string) =>
  ({
    metadata: aiText("自动补全题面信息", "Complete problem metadata"),
    tags: aiText("标签", "Tags"),
    source: aiText("原题检索", "Find original problem"),
    searching: aiText("检索题目特征", "Search problem features"),
    evaluating: aiText("分析搜索结果", "Review search results"),
    verifying: aiText("核对原题内容", "Verify candidate statement"),
    solve: aiText("求解并验证", "Solve and verify"),
    verify: aiText("验证已有解法", "Verify existing solution"),
    difficulty: aiText("难度", "Difficulty"),
    translate: aiText("翻译", "Translate"),
    tutorial: aiText("题解-AI", "Tutorial-AI"),
    testdata: aiText("测试数据", "Test data"),
    all: aiText("一键执行", "Run all"),
    import: aiText("导入题目", "Import problem"),
    queued: aiText("排队中", "Queued"),
    running: aiText("运行中", "Running"),
    failed: aiText("失败", "Failed"),
    completed: aiText("完成", "Completed"),
    cancelled: aiText("已取消", "Cancelled"),
    plan: aiText("分析子任务", "Plan subtasks"),
    "quality-plan": aiText("设计对拍与对抗测试", "Plan differential and adversarial checks"),
    "small-make": aiText("生成小规模对拍数据", "Generate small differential inputs"),
    oracle: aiText("生成独立暴力解", "Generate independent brute-force oracle"),
    alternative: aiText("生成另一种正解", "Generate an alternative correct solution"),
    challenge: aiText("生成待拦截的错误算法", "Generate adversarial candidate solutions"),
    differential: aiText("随机与边界对拍", "Check random and boundary inputs"),
    adversarial: aiText("验证错误与低效算法拦截", "Check rejection of wrong and slow algorithms"),
    "validate-alternatives": aiText("验证多种正确算法", "Validate alternative correct algorithms"),
    "adversarial-search": aiText("搜索针对性反例", "Search for adversarial counterexamples"),
    "quality-differential": aiText("随机与边界对拍", "Check random and boundary inputs"),
    "quality-adversarial": aiText("验证错误与低效算法拦截", "Check rejection of wrong and slow algorithms"),
    "quality-search": aiText("搜索针对性反例", "Search for adversarial counterexamples"),
    "quality-alternatives": aiText("验证多种正确算法", "Validate alternative correct algorithms"),
    make: aiText("生成 make.cpp", "Generate make.cpp"),
    std: aiText("生成 std.cpp", "Generate std.cpp"),
    checker: aiText("生成 SPJ", "Generate SPJ"),
    interactor: aiText("生成交互程序", "Generate interactor"),
    manager: aiText("生成通信管理程序", "Generate communication manager"),
    grader: aiText("生成函数接口 grader", "Generate function grader"),
    "reference-validate": aiText("验证题解标程", "Validate tutorial reference solution"),
    "compile-interactor": aiText("编译交互程序", "Compile interactor"),
    "compile-manager": aiText("编译通信管理程序", "Compile communication manager"),
    "compile-grader": aiText("编译函数接口 grader", "Compile function grader"),
    validator: aiText("生成输入校验器", "Generate input validator"),
    compile: aiText("编译", "Compile"),
    "compile-make": aiText("编译 make.cpp", "Compile make.cpp"),
    "repair-make": aiText("修复生成器编译错误", "Repair generator compilation"),
    "compile-std": aiText("编译 std.cpp", "Compile std.cpp"),
    "compile-checker": aiText("编译 SPJ", "Compile SPJ"),
    "compile-validator": aiText("编译输入校验器", "Compile input validator"),
    "validate-inputs": aiText("验证数据约束", "Validate input constraints"),
    "validate-samples": aiText("验证样例", "Validate samples"),
    "validate-sample-inputs": aiText("验证样例输入约束", "Validate sample input constraints"),
    generate: aiText("运行生成器", "Run generator"),
    upload: aiText("保存数据", "Save test data"),
    samples: aiText("验证样例", "Validate samples"),
    contract: aiText("执行方式", "Execution model"),
    extract: aiText("提取执行方式", "Extract the execution model"),
    verified: aiText("已核对", "Checked"),
    needs_configuration: aiText("需要配置评测机", "Needs a capable judge"),
    corpus: aiText("整理样例与数据集", "Sort samples and data sets"),
    "plan-issues": aiText("检查测试方案字段", "Check the testing plan's fields"),
    "field-repair": aiText("修复测试方案字段", "Repair the testing plan's fields"),
    "compile-failed": aiText("编译失败", "Compilation failed"),
    interface: aiText("核对函数接口", "Check the function interface"),
    "candidate-preflight": aiText("预检待拦截算法", "Pre-check a candidate"),
    "candidate-qualified": aiText("待拦截算法已预检", "Candidate pre-checked"),
    "baseline-target": aiText("已有样例已能拦截", "Already caught by the samples"),
    "qualify-boundaries": aiText("边界规模预检", "Check boundary-size cases"),
    execution: aiText("执行", "Execution"),
    "compiler-fix": aiText("按编译报错修复", "Fix from compiler output"),
    "repair-preflight": aiText("预检修复后的程序", "Pre-check the repaired program"),
    regression: aiText("重放已保留的失败", "Replay kept failures"),
    unverified: aiText("原题未核实", "Source unverified"),
    qualify: aiText("验证程序与数据", "Verify programs and data"),
    "validate-reference": aiText("验证参考解答", "Validate the reference solution"),
    replay: aiText("重放失败", "Replay a failure")
  })[name] ||
  (/^compile-quality-/.test(name)
    ? aiText("编译对拍与对抗测试程序", "Compile differential and adversarial programs")
    : /^compiled-/.test(name)
      ? aiText(`已编译 ${name.slice(9)}`, `Compiled ${name.slice(9)}`)
      : /^compile-/.test(name)
        ? aiText(`编译 ${name.slice(8)}`, `Compile ${name.slice(8)}`)
        : name);

// Compact job rows and job details (review Part V, R7)
export type AiStageKind =
  | "queued"
  | "import"
  | "source"
  | "metadata"
  | "planning"
  | "programs"
  | "qualification"
  | "repair"
  | "publication"
  | "completed"
  | "cancelled"
  | "other";
export interface AiAttention {
  code: string;
  message: string;
  retryable: boolean;
}
export interface AiJobSummary {
  id: string;
  problem: { id: number; displayId: number | null; title: string | null } | null;
  action: string;
  state: "queued" | "running" | "completed" | "failed" | "cancelled";
  stage: { kind: AiStageKind; step: string; startedAt: string | null; elapsedMs: number | null };
  attention: AiAttention | null;
  relevantAction: { kind: "cancel" | "retry" | "details"; jobId: string };
  // In microseconds: the list's order, newest first (by ID among equals)
  createdAt: string;
  updatedAt: string;
  revision: number;
  /** Absent on older servers */
  publication?: AiPublication;
}
export type AiJobSection = "active" | "attention" | "history";
export type AiJobSummaryResponse =
  | { unchanged: true; version: string; section: AiJobSection }
  | {
      unchanged: false;
      version: string;
      section: AiJobSection;
      total: number;
      paused: boolean;
      nextCursor: string | null;
      jobs: AiJobSummary[];
    };
export interface AiTimelineEntry {
  id: string;
  attempt: number;
  stage: AiStageKind;
  step: string;
  startedAt: string;
  endedAt?: string;
  // "step" spans and the model/search dispatches made in them (linked by parentId)
  scope?: "step" | "dispatch";
  parentId?: string;
  workflowAttempt?: number;
  generationId?: string;
  status?: "running" | "completed" | "failed" | "interrupted";
  model?: string;
  policy?: string;
  promptBytes?: number;
  outputBytes?: number;
  durationMs?: number;
  requests?: number;
  responsePolls?: number;
  failedRequests?: number;
  reuses?: string[];
  invalidates?: string[];
  resumptions?: Array<{ attempt: number; startedAt: string; endedAt?: string; status?: string }>;
  deployment?: {
    backendBuild: string | null;
    qualityPolicyVersion: number;
    receiptVersion: number;
    executionProtocolVersion: number;
  };
  outcome?: "advanced" | "completed" | "failed" | "cancelled" | "interrupted";
}
export interface AiRequestDiagnostics {
  httpStatus?: number;
  providerCode?: string;
  requestId?: string;
  requestShapeVersion: number;
  requestMethod?: "GET" | "POST";
  requestFields?: string[];
  requestFieldsOmitted?: number;
  requestBodyBytes?: number;
  providerMessageOmitted?: boolean;
}
export interface AiAllocationReview {
  mode: "coverage" | "score_ratio";
  reason: string;
  digest: string;
  changes: Array<{
    subtask: number;
    scoringType: string;
    previousCount: number;
    proposedCount: number;
    previousPoints: Array<number | null>;
    proposedPointsPerCase: number | null;
  }>;
}
export interface AiProviderGeneration {
  id: string | null;
  stageId: string | null;
  purpose: string | null;
  requestAttempts: number;
  lifecycle: "legacy" | "prepared" | "dispatching" | "pending" | "terminal";
  terminalStatus: string | null;
  status: "not_requested" | "requested" | "confirmed" | "failed" | "unsupported" | "not_needed";
  error: string | null;
  createdAt: string;
  identityStatus: "linked" | "legacy_unlinked";
}
/** Another wording for text that the statement has in this language. It changes nothing until someone takes it over. */
export interface AiTranslationReview {
  /** The statement that the changes were written for. Sections are counted as they are there. */
  revision: string;
  locale: "zh_CN" | "en_US";
  state: "absent" | "untouched" | "partial" | "complete";
  changes: {
    field: "title" | "sectionTitle" | "text";
    sectionIndex?: number;
    current: string;
    proposed: string;
  }[];
}

export interface AiJobDetail {
  authoringValidation?: ApiTypes.AiAuthoringValidationDto;
  /** The person may not read the problem's test data: what could show some of it is left out, or empty */
  testDataWithheld?: boolean;
  /** Absent on older servers */
  publication?: AiPublication;
  /** Of a translation, for those who may edit the statement */
  translationReview?: AiTranslationReview;
  /** Where the statement was read, if it was imported by its link */
  importOrigin?: { judge: string; problemKey: string; canonicalUrl: string; retrievedAt: string };
  /** What the job used (models, requests, phases); null for jobs from before usage was recorded */
  metrics?: import("./AiJobMetrics").AiJobMetricsData | null;
  /** Timing, milestones and accounting; null for jobs without these records or on older servers */
  measurements?: ApiTypes.AiMeasurementsDto | null;
  unchanged: false;
  id: string;
  revision: number;
  // Leads the page; `data` is the typed reason when the workflow recorded one
  blockingReason: (AiAttention & { kind?: string; data?: AiBlockingReason }) | null;
  warnings: string[];
  errorCode: string | null;
  failureDetail?: { reason: string; locale?: string; group?: number };
  challengeCoverage?: Array<{
    ordinal: number;
    group: number;
    passed: number;
    wrong: number;
    resource: number;
    runtime: number;
  }>;
  repeatedZeroPass?: boolean;
  activeCases?: number;
  missingTutorials?: string[];
  requestFailures: Array<{
    id: string;
    purpose: string | null;
    stageId: string | null;
    generationId: string | null;
    operation: string;
    target: "llm" | "search";
    provider: string;
    host: string;
    model: string | null;
    errorCode: string | null;
    diagnostics: AiRequestDiagnostics | null;
    createdAt: string;
  }>;
  summary: AiJobSummary;
  technical: {
    allocationMode: "coverage" | "score_ratio" | null;
    allocationReviewDigest: string | null;
    execution: any;
    taskContract: AiTaskContract | null;
    contractAdmission: AiWorkflowState["contract"] | null;
    workflowOption: AiWorkflowState["option"] | null;
    corpusMembership: AiWorkflowState["corpus"] | null;
    candidates: AiWorkflowState["candidates"] | null;
    compiled: AiWorkflowState["compiled"] | null;
    regressions: AiWorkflowState["regressions"] | null;
    receipts: AiWorkflowState["receipts"] | null;
    planRepair: AiPlanRepair | null;
    provenance: AiWorkflowState["provenance"];
    searchDiagnostics: Array<{
      provider?: string;
      category: string;
      httpStatus?: number;
      code?: string;
      message?: string;
      requestId?: string;
      retryable?: boolean;
      [key: string]: unknown;
    }>;
    searchDiagnosticsOmitted: number;
    protocol: any;
    publicAbi: any;
    problemType?: string;
    protocolMode?: string;
    executionMode: "local" | "judges" | "judge" | null;
    sourceRevision: any;
    profiles: any;
    corpus: any;
    finalCorpus?: Array<{
      index: number;
      subtask: number;
      scenarioIndex: number;
      origin: "generated" | "adversarial";
      input: { sha256: string; size: number };
      output: { sha256: string; size: number };
    }>;
    limits: { timeLimitMs: number | null; memoryLimitMiB: number | null } | null;
  };
  timeline: { entries: AiTimelineEntry[]; omitted: number; legacyHistoryUnavailable: boolean };
  runs: { entries: AiRunRecord[]; limit: number; complete: boolean };
  retry: {
    options: AiRetryFrom[];
    roles: string[];
    reuses: string[];
    invalidates: string[];
    newProviderGeneration: boolean;
  };
  counters: {
    cases: {
      requested: number;
      planned: number | null;
      generated: number | null;
      qualified: number | null;
      activated: number | null;
    };
    logicalGenerations: number;
    legacyGenerationRequests: number;
    responsePolls: number;
    failedProviderRequests: number;
    rejectedPlans: number;
    initialPlanRejections?: number;
    invalidCandidates: number;
    failedQualifications: number;
  };
  usage: {
    reported:
      | (Omit<AiJobUsage, "inputTokens" | "outputTokens"> & {
          inputTokens: number | null;
          outputTokens: number | null;
          polls?: number;
          legacyUnlinkedRequests?: number;
          inputTokensReported?: boolean;
          outputTokensReported?: boolean;
          searchCredits?: number | null;
        })
      | null;
    complete: boolean;
    legacyUnlinkedRequests: number;
    limitations: string[];
  };
  provenance: "verified" | "unverified" | "not_attempted";
  ioProfile: {
    verificationMs: number;
    publicationMs: number;
    bytes: number;
    files: number;
    scope: string;
    complete: boolean;
  } | null;
  providerCancellation: { localCancelled: boolean; truncated: boolean; generations: AiProviderGeneration[] };
  planIssues: AiPlanIssue[];
  planRepair: AiPlanRepair | null;
  allocationReview: AiAllocationReview | null;
  scoringReview: any;
  failures: Array<{ id: string; attemptId: string; kind: string; role?: string; phase?: string; subject?: string }>;
  retention: { observationsTruncated: boolean; runsRetained: number; artifacts: string };
  // The job as the older endpoints serialize it, for the evidence, repair and failure panels
  job?: AiJob;
}

// Steps that the names of their parts don't explain
const steps: Record<string, [string, string]> = {
  "import.extract": ["读取题面", "Read the statement"],
  "import.file-io": ["再次核对图片中的输入输出文件名", "Check the input and output file names in the picture again"],
  "source.review": ["核对检索到的题目", "Check the problems that the search found"],
  "tutorial.correct": ["在题解中改用标程的代码", "Put the reference solution's code into the tutorials"],
  "testdata.plan-repair": ["修正初始测试方案", "Correct the initial test plan"],
  "testdata.challenge-repair": ["补全待拦截的程序", "Complete the challenge program"],
  "testdata.target-replacement": ["替换不适用的错误解法", "Replace unsuitable challenges"],
  "testdata.baseline-target": ["检查现有样例", "Check existing examples"],
  "testdata.candidate-preflight": ["检查错误解法", "Qualify challenge programs"],
  "testdata.repair": ["修复未通过检查的程序", "Repair a program that failed a check"],
  "testdata.generate-data": ["生成测试数据", "Generate the test data"],
  "testdata.publish": ["发布测试数据", "Publish the test data"]
};
export function stepText(step: string) {
  if (steps[step]) return aiText(...steps[step]);
  if (step.startsWith("compile.")) return actionName(step.replace(".", "-"));
  return step.split(".").map(actionName).join(" · ");
}

export const stageKindName = (kind: string) =>
  ({
    queued: aiText("排队中", "Queued"),
    import: aiText("导入", "Import"),
    source: aiText("原题检索", "Source search"),
    metadata: aiText("题目信息", "Metadata"),
    planning: aiText("设计方案", "Planning"),
    programs: aiText("生成程序", "Writing programs"),
    qualification: aiText("验证", "Qualification"),
    repair: aiText("修复", "Repair"),
    publication: aiText("发布", "Publishing"),
    completed: aiText("完成", "Completed"),
    cancelled: aiText("已取消", "Cancelled"),
    other: aiText("其他", "Other")
  })[kind] || kind;

/** A short, translated reason a job needs its owner; unknown codes keep the server's message. */
export const attentionText = (attention: AiAttention) =>
  ({
    needs_configuration:
      attention.message === "This task needs a newer judge."
        ? aiText("评测机需要更新", "The judges need an update")
        : aiText("评测机不支持此题的执行方式", "Judges don't support this task's execution model"),
    draft_changed: aiText("草稿已更改，请重新审核", "Review the changed draft"),
    interface_mismatch: aiText("请检查程序入口和接口", "Check the program entry point and interface"),
    plan_repair: aiText("测试方案的字段需要修复", "Testing plan fields need repair"),
    baseline_challenge: aiText("待拦截算法已被现有样例拦截", "A challenge is already caught by existing samples"),
    alternative_timeout: aiText("另一种正解超时", "The alternative solution timed out"),
    source_unverified: aiText("原题未核实", "Source unverified"),
    scoring_review: aiText("需要确认新的计分设置", "New scoring needs your approval"),
    allocation_review: aiText("需要确认测试点数量的变化", "Test case counts need your approval"),
    provider_request_failed: aiText("模型或搜索服务请求失败", "A model or search request failed"),
    provider_recovery: aiText("正在恢复模型服务的回答", "Recovering the model's answer"),
    provider_accounting_unknown: attention.message?.startsWith("A database conflict")
      ? aiText(
          "数据库冲突中断了记录，用量与结果未知",
          "A database conflict interrupted recording; usage and outcome are unknown"
        )
      : aiText(
          "与模型服务的确认丢失，用量与结果未知",
          "The provider's acknowledgement was lost; usage and outcome are unknown"
        ),
    qualification_failed: aiText("程序验证失败", "A program failed qualification"),
    permission_changed: aiText("权限已变化", "Permissions changed"),
    job_failed: aiText("任务失败", "The job failed")
  })[attention.code] || attention.message;

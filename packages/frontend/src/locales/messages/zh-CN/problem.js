return {
  title: "题目",
  meta_labels: {
    non_public: "未公开",
    no_display_id: "未设置 ID",
    archived: "已归档"
  },
  draft_readiness: "此私有题目尚不能接受提交。比赛使用前，请检查测试数据和评测设置。",
  archived_notice: "此题已归档，无法提交新答案。已有记录仍可查看。",
  lifecycle: {
    title: "归档或删除",
    title_archived: "恢复或删除",
    loading: "正在检查关联记录…",
    load_failed: "无法检查关联记录。",
    retry: "重试",
    cancel: "取消",
    linked: {
      contests: "关联比赛",
      retainedGrades: "保留的比赛提交",
      keptVersions: "明确保留的数据版本",
      pendingWork: "等待中或运行中的任务",
      practiceSubmissions: "练习提交",
      hacks: "Hack 记录",
      selfEvals: "自测记录",
      selfEvalSets: "固定自测集",
      aiJobs: "AI 任务",
      teams: "团队",
      studyLists: "题单",
      discussions: "讨论",
      files: "关联文件"
    },
    nothing_linked: "没有关联记录。",
    changed: "关联记录已变化，请重新查看。",
    archive: "归档题目",
    archive_effect: "归档后，题目将从题库和题单中隐藏，并停止接收练习和比赛提交。已有记录、排名和重测不受影响。",
    restore: "恢复题目",
    restore_effect: "恢复后，题目将按原有可见性和提交规则重新开放。",
    delete: "永久删除",
    delete_blocked: "仍有关联比赛、比赛提交、明确保留的数据版本或未完成的任务，无法永久删除。",
    delete_effect: "永久删除将移除此题、练习提交和讨论，且无法撤销。请输入题目编号 {id} 确认。",
    delete_confirmation: "题目编号",
    done: {
      archive: "已归档。",
      restore: "已恢复。",
      delete: "已删除。"
    }
  },
  fileio: {
    fileio: "文件 IO",
    input: "输入文件",
    output: "输出文件"
  },
  show_tags: "显示标签",
  hide_tags: "隐藏标签",
  type: {
    Traditional: "传统",
    Interaction: "交互",
    Communication: "通信",
    SubmitAnswer: "提交答案"
  },
  statistic: {
    submissions: "提交",
    accepted: "通过"
  },
  action: {
    solutions: "题解",
    submit: "提交",
    login_to_submit: "请登录后提交",
    submission: "提交记录",
    statistics: "统计",
    discussion: "讨论",
    files: "文件",
    download_statement: "下载题面（.md）",
    download_statement_title: "以 Markdown 文件（.md）下载题面",
    edit: "编辑",
    judge_settings: "评测设置",
    permission_manage: "权限管理",
    permission_manager_description: "题目 {idString}",
    set_display_id: "设置题目 ID",
    set_display_id_new: "新 ID（留空或为 0 则清除 ID）",
    set_display_id_submit: "设置",
    set_public: "设为公开",
    set_non_public: "取消公开",
    set_public_confirm: "确认公开",
    set_non_public_confirm: "确认取消公开",
    archive_or_delete: "归档或删除",
    restore_or_delete: "恢复或删除"
  },
  error: {
    PERMISSION_DENIED: "权限不足。",
    NO_SUCH_PROBLEM: "无此题目。",
    PROBLEM_IN_USE: "题目仍在使用中。",
    PROBLEM_ARCHIVED: "此题已归档，不再接收新提交。",
    NO_DISPLAY_ID: "请先设置题目 ID。",
    INVALID_DISPLAY_ID: "ID 必须为整数。",
    PUBLIC_PROBLEM_MUST_HAVE_DISPLAY_ID: "已公开的题目必须拥有 ID。",
    DUPLICATE_DISPLAY_ID: "ID {displayId} 已被使用。"
  },
  upload_error: "上传失败：{error}",
  submit: {
    last_submission: "上次提交",
    back_to_statement: "返回题面",
    skip_samples: "跳过样例",
    upload_files: "上传文件",
    choose_files: "选择 ...",
    selected_archive: "已选择归档文件。",
    selected_valid_files: "已选择 {all} 个文件，其中 {valid} 个有效。",
    selected_files: "已选择 {all} 个文件。",
    cancel_select_files: "取消选择文件",
    clear_editor_to_use_upload_left: "",
    clear_editor: "清除编辑器内容",
    clear_editor_to_use_upload_right: "以使用文件上传功能。",
    fill_in_editor_or_upload_file: "在编辑器中填写答案，或者上传文件。",
    submit: "提交"
  },
  permission_level: {
    read: "只读",
    write: "读写"
  },
  sample: {
    input: "输入",
    output: "输出",
    copy: "复制",
    copied: "已复制",
    failed_to_copy: "复制失败"
  }
};

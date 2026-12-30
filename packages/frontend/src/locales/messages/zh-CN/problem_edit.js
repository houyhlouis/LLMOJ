return {
  title_edit: "编辑题目",
  title_new: "新建题目",
  header_edit: "编辑题目 {idString}",
  header_new: "新建题目",
  back_to_problem: "返回",
  confirm_back_to_problem: "放弃修改并返回",
  submit: "提交",
  no_submit_permission: "无提交权限",
  submit_success: "提交成功。",
  error: {
    FAILED: "未知错误。",
    NO_SUCH_PROBLEM: "无此题目。",
    PERMISSION_DENIED: "权限不足。",
    NO_SUCH_PROBLEM_TAG: "其中一个标签已不存在。请移除后重新提交。",
    OPERATION_CONFLICT: "之前的一次提交已用其他内容创建了此题目。请在题库中查找。",
    OPERATION_OWNER_CHANGED: "此浏览器现已登录其他账号。请刷新页面后再提交。",
    difficulty: "难度须为 0–4000 的整数。",
    untitled: "请至少填写一种语言的题目标题。"
  },
  unconfirmed: {
    attempt: "上一次提交没有收到回复，题目可能已经创建。请再次提交以确认，不会创建第二道题目。",
    forget: "不再确认那次提交",
    forget_risk: "如果那次提交已创建题目，再次提交会创建第二道。请先在题库中查找。",
    confirm_forget: "确定",
    incomplete: "服务器的回复不完整。请再次提交，不会创建第二道题目。",
    found: "之前的一次提交已创建此题目。你在此后填写的内容已作为草稿保留在这里，请提交以保存。"
  },
  difficulty: "难度（Codeforces 标准）",
  original_problem: "原题",
  original_problem_placeholder: "原题链接、编号或出处",
  untitled_default: {
    header: "默认语言没有标题",
    content: "题面没有读者所用的语言时，会显示默认语言。目前的默认语言是{language}，但只有{titled}填写了标题。",
    use_titled: "将{titled}设为默认并提交",
    stay: "返回编辑"
  },
  draft: {
    none: "没有未提交的修改。",
    unsaved: "有尚未提交的修改。",
    saved: "草稿已保存在此浏览器中（{time}）。",
    restored: "已恢复你在 {time} 尚未提交的修改。",
    rules: "退出登录、其他账号在此浏览器登录，或 {days} 天未修改时，草稿会被删除。",
    discard: "放弃草稿",
    confirm_discard: "放弃我的修改",
    not_kept: "此浏览器无法保存这份题面的草稿：题面超过 1 MiB，或浏览器的存储已满或已停用。请在离开前提交修改。",
    ended: "此页面已停止保存草稿：此浏览器中已退出登录，或有其他账号登录。请刷新页面。"
  },
  review: {
    changed: "你打开此页面后，题目被其他人或 AI 任务修改过。你的修改仍保留在这里。",
    open: "查看对方的修改",
    header: "题目在你编辑期间被修改",
    intro: "请为对方修改过的内容选择要保留的版本。只有你修改过的内容会保留。提交前不会保存任何内容。",
    mine: "保留我的版本",
    theirs: "采用对方的版本",
    all_mine: "全部保留我的版本",
    all_theirs: "全部采用对方的版本",
    both_changed: "双方都修改过",
    only_theirs: "仅对方修改过",
    missing: "此版本中没有",
    undecided: "还有 {count} 项需要选择。",
    apply: "应用",
    cancel: "暂不处理",
    applied: "双方的修改已合并。请提交以保存。",
    same: "已采用对方的版本，没有需要提交的修改。",
    part: {
      language: "{language}（整个题面）",
      title: "{language}：标题",
      sections: "{language}：栏目",
      text: "{language}：{heading}",
      no_heading: "第 {number} 个栏目",
      samples: "样例",
      tags: "标签",
      difficulty: "难度",
      originalProblem: "原题",
      defaultLocale: "默认语言"
    }
  },
  suggestions: {
    loading: "正在读取翻译建议…",
    failed: "无法读取翻译建议：{message}",
    retry: "重试",
    outdated: "生成这些翻译建议后，题面又有修改。请重新运行翻译以获得新的建议。",
    none: "目前的题面没有对应的翻译建议。",
    available: "{language}题面有 {count} 条翻译建议。题面尚未因此改变。",
    open: "查看建议",
    header: "{language}题面的翻译建议",
    intro: "请选择要采用的建议。提交前不会保存任何内容。",
    now: "当前内容",
    proposed: "建议",
    edited: "你在此后修改过",
    part_heading: "{language}：标题“{heading}”",
    use: "采用这条建议",
    all: "全选",
    none_selected: "全不选",
    apply: "采用 {count} 条",
    applied: "所选建议已填入题面。请提交以保存。"
  },
  header_samples: "样例",
  header_tags: "标签",
  tags_placeholder: "搜索标签 …",
  no_addable_tags: "没有可以添加的标签。",
  content_editor: {
    title: "标题",
    preview_all: "预览",
    default: "设为默认语言",
    fill_template: "标准栏目",
    template_missing: "将添加以下栏目。已有的栏目及其顺序保持不变。",
    template_add: "添加",
    template_complete: "标准栏目已齐全。",
    note_empty: "空",
    note_default: "默认",
    note_removed: "将移除",
    untouched: "尚未填写此语言的内容，因此不会保存。",
    unlinked: "此栏目原是某个样例的说明，但该样例已删除，或无法确定是哪一个。将类型改为“样例”即可重新关联。",
    remove: "移除此语言",
    confirm_remove: "移除{language}",
    removed: "提交后，题目将不再包含{language}。",
    keep: "保留",
    add_first_section: "添加栏目",
    section_title: "栏目标题",
    preview: "预览",
    add_section: {
      before_this_section: "在此栏目前",
      after_this_section: "在此栏目后"
    },
    section_content: "栏目内容",
    new_sample: "新建样例",
    sample_input: "样例输入",
    sample_output: "样例输出",
    sample_explanation: "样例解释",
    section_options: {
      move_up: "上移",
      move_down: "下移",
      delete: "删除",
      confirm_delete: "确认删除"
    },
    section_type: {
      label: "栏目类型",
      text: "文本",
      sample: "样例"
    }
  },
  sample_editor: {
    add_sample_when_empty: "添加样例",
    sample_id: "样例编号",
    name: "样例 {number}",
    warning: {
      label: "并非每种语言都恰好引用此样例一次",
      not_referenced: "未在语言「{language}」中引用过",
      multiple_references: "在语言「{language}」中引用了 {referenceCount} 次"
    },
    add_sample: {
      before_this_sample: "在此样例前",
      after_this_sample: "在此样例后"
    },
    options: {
      move_up: "上移",
      move_down: "下移",
      delete: "删除",
      confirm_delete: "确认删除"
    }
  }
};

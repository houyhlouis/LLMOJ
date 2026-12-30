return {
  navbar: {
    study_lists: "题单",
    home: "首页",
    problem_set: "题库",
    contests: "比赛",
    teams: "团队",
    solutions: "题解",
    submissions: "评测",
    hacks: "Hack",
    members: "用户",
    discussion: "讨论"
  },
  header: {
    user: {
      login: "登录",
      register: "注册",
      profile: "我的资料",
      submissions: "我的提交",
      hacks: "我的 Hack",
      problems: "我的题目",
      discussions: "我的讨论",
      teams: "我的团队",
      groups: "我的用户组",
      edit_profile: "编辑资料",
      preference: "偏好设置",
      site_management: "网站管理",
      registration_reviews: "注册审核",
      summaries: "我的总结",
      permissions: "权限管理",
      ai_configuration: "AI API 配置",
      logout: "注销",
      menu: "{username} 的账户菜单"
    },
    open_menu: "打开菜单"
  },
  skip_to_content: "跳到主要内容",
  pagination: {
    previous: "上一页",
    next: "下一页",
    top: "回到列表最前面"
  },
  controls: {
    remove: "移除",
    remove_filter: "移除此筛选条件",
    download: "下载",
    rename: "重命名",
    delete: "删除",
    add_reaction: "添加表情回应",
    more_actions: "更多操作",
    add: "添加"
  },
  main_navigation: "主导航",
  site_menu: "网站菜单",
  toast: {
    success: "成功",
    info: "提示",
    warning: "警告",
    error: "错误"
  },
  localized_content_unavailable: "该内容没有您偏好的语言版本，已为您显示{display_locale}版本。",
  footer: {
    judge_machine: "评测机状态",
    locale: "语言",
    github: "LLMOJ 开源项目（GitHub）"
  },
  invalid_url: "无效的 URL。",
  request_error: {
    400: "无效的请求。",
    401: "验证失败，请刷新后重试。",
    403: "请求被拒绝，请检查访问权限或重新完成人机验证。",
    404: "内容不存在或无权访问。",
    409: "内容已更新，请刷新页面后重试。",
    413: "请求内容过大。",
    429: "请求过于频繁，请稍后重试。",
    500: "服务器错误，请稍后重试。",
    502: "无法连接到服务器，请稍后重试。",
    503: "无法连接到服务器，请稍后重试。",
    504: "连接服务器超时，请稍后重试。",
    server_error_with_id: "服务器错误，请稍后重试。如果一直出现，请把错误编号告诉管理员：{id}",
    reauthentication_required: "请先确认密码再进行此更改。",
    unknown: "请求出错：{text}",
    code: {
      DATA_VERSION_UNAVAILABLE: "题目的评测数据暂时不可用，请稍后重试。",
      HACK_TARGET_DATA_UNAVAILABLE:
        "被 Hack 的提交所用的评测数据已不存在，无法重现这次 Hack。请选择其他参考提交，或请管理员恢复数据。",
      SESSION_STORE_UNAVAILABLE: "服务器暂时无法检查你的登录状态。你仍处于登录状态，请稍后重试。",
      SESSION_REVOCATION_UNAVAILABLE: "服务器无法确认你的会话已经结束。"
    }
  },
  sign_out_unconfirmed: {
    header: "你已在此设备上退出登录",
    message: "服务器无法确认该会话已结束，也没能记下稍后重试。请稍后登录，在“编辑资料 → 安全”中结束该会话。"
  },
  sign_out_pending: {
    header: "你已在此设备上退出登录",
    message: "服务器暂时无法确认该会话已结束，会继续重试。你可以稍后登录，在“编辑资料 → 安全”中查看会话。"
  },
  session_ended: {
    message: "登录会话已结束，你已退出登录。请重新登录后继续。",
    sign_in: "登录"
  },
  confirm_navigation: "确定要离开当前页面吗？您的修改将不被保存。",
  live_updates: {
    reconnecting: "实时更新已中断，正在重新连接……",
    offline: "实时更新无法连接到服务器，页面内容可能不是最新的。",
    reload: "刷新页面",
    resumed: "实时更新已恢复。"
  }
};

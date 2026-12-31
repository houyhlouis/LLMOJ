return {
  title: "Site management",
  introduction: "Settings for the whole site. Only site administrators can change them, and changes apply at once.",
  registration_title: "Registration",
  permission_denied: "Only site administrators can manage site settings.",
  registration_mode: "Registration mode",
  modes: { open: "Open registration", approval: "Administrator approval", closed: "Registration closed" },
  descriptions: {
    open: "Users can sign in after registering. Existing requirements such as email verification still apply.",
    approval:
      "Users submit an application and wait for approval before a site account is created. Administrators can separately delegate registration review access.",
    closed:
      "New applications are not accepted. Existing accounts can sign in and existing applications can still be reviewed."
  },
  effective_mode: "Last confirmed effective mode: {mode}",
  configured_mode: "Server-configured mode: {mode}",
  using_override: "Using the mode saved in site management.",
  using_configuration: "Using server configuration, with no site management override.",
  unsaved: "This selection is not saved and does not change the effective mode.",
  save: "Save",
  restore: "Restore server configuration",
  restore_note:
    "Restoring server configuration removes the saved override and replaces any unsaved selection. Refresh other open pages to see a change.",
  refresh: "Reload settings",
  discard_changes: "Reloading will discard your unsaved selection. Continue?",
  saved: "Registration mode saved and now effective.",
  restored: "Server configuration restored. The displayed mode is now effective.",
  loading: "Loading site settings…",
  request_failed: "The request did not complete. Please try again.",
  invalid_response: "The server returned unrecognized settings. Reload and try again.",
  save_unconfirmed:
    "Could not confirm the save result: {error} Reload settings to check; your current selection has been kept.",
  diagnostics: {
    title: "Diagnostic bundle",
    introduction:
      "One JSON file with what someone supporting this site needs to look into a problem. It's built from a fixed list of facts:",
    includes: {
      deployment: "the site's version, Node.js version, platform, uptime and a summary of its non-secret settings",
      health: "the health of the database, Redis and storage",
      judging: "the judge machines (state, protocol, architecture, capacity) and the judge queue",
      errors:
        "recent unexpected errors of the backend process that answers: request IDs, times, routes and error classes",
      ai: "the AI pause and limits, and the status of recent failed AI jobs",
      selected: "if you name them below, the metadata of particular submissions and AI jobs"
    },
    never:
      "It never contains code, test data, inputs or outputs, compiler or checker messages, prompts, passwords, keys or other secrets, not even for the submissions and jobs you name. Each download is recorded in the audit log.",
    submission_ids: "Submission IDs (optional)",
    submission_ids_note:
      "Separated by spaces or commas; at most {limit}. Their status, timings, data version and judge machine, without code or test data.",
    ai_job_ids: "AI job IDs (optional)",
    ai_job_ids_note:
      "Separated by spaces or commas; at most {limit}. Their status, stage and failure codes, without prompts or results.",
    download: "Download diagnostic bundle",
    handoff_failed: "The browser could not start the download. Check download permissions and try again.",
    downloaded: "Bundle download started ({size}).",
    missing: "Not found: {ids}.",
    invalid_ids: "Submission IDs are numbers, and AI job IDs look like 1b4e28ba-2fa1-4d2b-883f-0016d3cca427.",
    too_many: "Name at most {limit} submissions and {limit} AI jobs."
  },
  test_data: {
    title: "Removed test data",
    introduction:
      "When a problem's test data is replaced or removed, its files stay while something needs them, so results judged with them can be judged again with the same data. Waiting submissions, hacks and self-evaluations, and data versions a problem manager keeps on a submission's page, always keep them. Here you choose how long contests and results keep them. A data version missing a file shows as deleted: its results stay readable, but can't be reproduced.",
    fields: {
      contestDays: "Days to keep after a contest ends",
      resultDays: "Days to keep for judged results"
    },
    notes: {
      contestDays:
        "Test data that submissions to a contest were judged with stays while the contest runs and this many days after it ends, for appeals and corrections. 0 keeps it only while the contest runs.",
      resultDays:
        "Test data that results were judged with stays this many days after it's removed, and after a rejudge replaces such a result. 0 deletes it once nothing waits for it."
    },
    invalid: "Enter whole numbers within the allowed ranges.",
    saved: "Saved. The next cleanup uses it.",
    refresh: "Look again",
    dry_run: "What the next cleanup does",
    nothing_removed: "No removed test data is waiting to be deleted.",
    summary:
      "Removed test data that still exists: {files} files, {size}. The next cleanup (every {minutes} minutes) deletes {deleteFiles} files ({deleteSize}) and keeps {keepFiles} ({keepSize}).",
    kept_because: "Kept because",
    files: "Files",
    size: "Size",
    file: "File",
    removed_at: "Removed",
    next_cleanup: "Next cleanup",
    why: "Why",
    no_problem: "no data version",
    unnamed: "(unnamed)",
    version: "version #{version}",
    until: " (until {date})",
    deleted_user: "a deleted user",
    used_again: "A problem uses it again",
    nothing_needs_it: "Nothing needs it any more",
    showing: "Showing {shown} of {total} removed files: those deleted first, then the largest kept.",
    actions: {
      Delete: "Deletes it",
      Keep: "Keeps it while needed",
      KeepUntil: "Keeps it until {date}",
      Release: "Keeps it: in use again"
    },
    reason_kinds: {
      Grace: "Removed less than 15 minutes ago",
      WaitingSubmission: "A waiting submission",
      WaitingHack: "A waiting hack",
      WaitingSelfEval: "A waiting self-evaluation",
      Contest: "A contest's days",
      Result: "Judged results' days",
      EarlierResult: "Earlier results' days",
      Kept: "Kept by a problem manager"
    },
    reasons: {
      Grace: "Removed less than 15 minutes ago",
      WaitingSubmission: "A waiting submission needs {version}",
      WaitingHack: "A waiting hack needs it",
      WaitingSelfEval: "A waiting self-evaluation needs it",
      Contest: "Contest {contest} judged with {version}",
      Result: "Results judged with {version}",
      EarlierResult: "An earlier result judged with {version}",
      Kept: "{username} keeps {version}"
    }
  },
  judging: {
    title: "Judging",
    introduction:
      "How judge machines choose their next task. Submissions to contests that haven't ended always come first, then other new submissions, rejudges, hacks and self-evaluation, and AI runs. Changes apply within a few seconds.",
    fields: {
      contestReservedThreads: "Task threads each judge machine keeps for running contests",
      agingMinutes: "Minutes before a waiting task is moved ahead"
    },
    notes: {
      contestReservedThreads:
        "While a contest is running, each judge machine leaves this many of its task threads for contest submissions once its other tasks fill the rest, so a long rejudge or AI run can't delay a contest. A judge machine needs more task threads than this to keep any. 0 keeps none.",
      agingMinutes:
        "Once a task has waited this long, it gets every fifth free task thread, whatever its kind, so nothing waits forever behind newer work. Contest submissions still go first. 0 turns this off."
    },
    invalid: "Enter whole numbers within the allowed ranges.",
    saved: "Judging settings saved. Judge machines use them within a few seconds."
  },
  ai_endpoints: {
    title: "AI addresses",
    introduction:
      "Which provider, search and MCP addresses accounts may use in their AI configuration. A private or local address (such as a model server on your network) is reached from this server, not from the user's browser, so it needs your approval. Site administrators can use any address.",
    custom_label: "Addresses that aren't approved",
    custom: {
      public: "Allow public addresses; private and local ones need approval",
      approved: "Allow only approved addresses"
    },
    custom_notes:
      "With only approved addresses, users choose from the list below, and a configuration with another address isn't saved or used. Changes apply within a few seconds.",
    approved_title: "Approved addresses",
    none_approved: "No address is approved.",
    name: "Name shown to users",
    type: "API",
    base_url: "Base URL",
    remove: "Remove",
    remove_named: "Remove {name}",
    add: "Add address",
    approved_notes:
      "An approved Base URL covers every request at or below its path on the same scheme, host and port. Hosts listed in the server's HYHOJ_AI_PRIVATE_HOSTS are approved as well.",
    invalid: "Each approved address needs a name and an http or https Base URL without a password, query or fragment.",
    saved: "AI addresses saved. They apply within a few seconds.",
    usage_title: "Addresses in use",
    usage_introduction:
      "The addresses accounts saved in their AI configuration, and whether they can use them. Loading resolves each host once.",
    usage_load: "Show addresses in use",
    usage_reload: "Reload",
    usage_none: "No account has saved an AI configuration.",
    accounts: "Accounts",
    accounts_with_administrators: "{count} (administrators: {administrators})",
    status: "Status",
    statuses: {
      approved: "Approved",
      public: "Public address",
      private: "Private: administrators only",
      not_approved: "Not approved: administrators only"
    },
    unresolved: "The host name didn't resolve.",
    approve: "Approve",
    approval_unsaved: "Added above; save to approve."
  },
  ai: {
    title: "AI",
    introduction:
      "Limits on requests to AI providers. They apply to the account whose AI configuration a request uses, whether it comes from a job or from the AI configuration page.",
    paused: "Pause AI",
    paused_notes:
      "While AI is paused, no AI request starts. Requests already running finish; queued and running jobs wait and continue where they stopped when AI is resumed.",
    fields: {
      userDailyTokens: "Tokens per account in 24 hours",
      userDailyRequests: "Model and search requests per account in 24 hours",
      jobRequests: "Model and search requests per job",
      concurrentRequests: "AI requests at the same time"
    },
    notes: {
      userDailyTokens:
        "Input and output tokens the provider reports, over any 24 hours. Each request counts the most it could use (its output limit plus an estimate of its input) until the provider reports what it used; requests whose usage isn't reported keep counting at that maximum. 0 for no limit.",
      userDailyRequests:
        "Model generations and web searches (including connection tests), over any 24 hours. Model lists and progress checks don't count. 0 for no limit.",
      jobRequests: "Across all attempts of one job, including retries. 0 for no limit.",
      concurrentRequests:
        "For the whole site (each backend process). Jobs wait for a free place; model lists and connection tests are refused when none is free."
    },
    invalid: "Enter whole numbers within the allowed ranges.",
    saved: "AI settings saved and now effective."
  },
  rollout: {
    title: "AI rollout",
    introduction:
      "Choose who gets the graph engine and the agent for new jobs. A job that has started keeps its engine.",
    stopAgent: "Stop new agent jobs",
    stopGraph: "Stop new jobs of the graph engine",
    stop_notes:
      "Running jobs go on. New jobs use the old engine where it can do the work, and are refused otherwise. Turn this off and save to allow new jobs again.",
    stopped: {
      agent: "New agent jobs are stopped.",
      graph: "New jobs of the graph engine are stopped."
    },
    targets: {
      agent: "Agent",
      graph: "Graph engine"
    },
    reasons: {
      manual: "Stopped by an administrator",
      incorrectActivation: "Incorrect test data was activated",
      publicationCheck: "A check failed after publication",
      errors: "Infrastructure or protocol errors",
      cost: "Cost over the limit",
      time: "Time over the limit",
      submissions: "Ordinary submissions waiting over 30 s"
    },
    works: {
      import: "Import and metadata",
      tutorial: "Tutorials",
      data: "Test data",
      solve: "Solve and verify",
      protocol: "Interactive and communication problems"
    },
    own: "Own rules for this kind of work",
    defaults: {
      legacy: "The site's configuration decides: old engine.",
      graph: "The site's configuration decides: graph engine.",
      "legacy-agent": "The site's configuration decides: old engine, agent allowed.",
      "graph-agent": "The site's configuration decides: graph engine, agent allowed."
    },
    administrators: "Administrators",
    listed: "Listed accounts",
    accounts: "Account IDs, separated by commas (up to 1,000)",
    share: "Share of the other accounts",
    sample: "They get",
    choices: {
      skip: "No rule of their own",
      legacy: "Old engine",
      graph: "Graph engine",
      "graph-agent": "Graph engine and agent",
      "legacy-agent": "Old engine, agent allowed"
    },
    others:
      "All other accounts use the old engine without the agent. A larger share keeps the accounts that already have it.",
    review: "Generated data has to be approved before it's used",
    signals: {
      title: "Signals of the last 15 minutes",
      notes: "New jobs are stopped by themselves when one of these passes its threshold.",
      none: "No samples",
      count: "{count} of {total}",
      threshold: "Stops at {percent}% after at least {minimum} samples",
      accounts: ", if at least {accounts} accounts are affected",
      excluded: "Not counted: {excluded} failures of providers and accounts"
    },
    incident: {
      open: "Report an incident",
      question: "Stop new jobs of the agent and the graph engine now?",
      reason: "What happened",
      confirm: "Stop both now",
      cancel: "Cancel",
      done: "New jobs of the agent and the graph engine are stopped."
    },
    limits: {
      title: "Effective limits",
      task: "Work",
      turns: "Turns",
      toolCalls: "Tool calls",
      context: "Context tokens",
      workspace: "Workspace",
      jobSeconds: "Seconds per job",
      jobRequests: "Requests per job",
      artifactDays: "Days to keep files",
      traceDays: "Days to keep traces",
      verification: "Verification",
      execution: "Execution",
      providerRetention: "Kept by the provider",
      tokens: "Tokens",
      outputTokens: "Output tokens",
      cost: "Cost"
    },
    no_limit: "No extra limit",
    changed: "The settings were changed in the meantime. Reload them before saving.",
    reload: "Reload and discard my changes",
    invalid: "Check the account IDs.",
    saved: "Saved. New jobs follow these settings."
  }
};

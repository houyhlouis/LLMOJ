return {
  title: "Problem",
  meta_labels: {
    non_public: "Non-Public",
    no_display_id: "No ID",
    archived: "Archived"
  },
  draft_readiness:
    "This private problem cannot accept submissions yet. Check the test data and judging settings before using it in a contest.",
  archived_notice: "This problem is archived. New submissions are closed. You can still view existing records.",
  lifecycle: {
    title: "Archive or delete",
    title_archived: "Restore or delete",
    loading: "Checking linked records…",
    load_failed: "Could not check linked records.",
    retry: "Retry",
    cancel: "Cancel",
    linked: {
      contests: "Linked contests",
      retainedGrades: "Retained contest submissions",
      keptVersions: "Explicitly kept data versions",
      pendingWork: "Pending or running tasks",
      practiceSubmissions: "Practice submissions",
      hacks: "Hacks",
      selfEvals: "Self evaluations",
      selfEvalSets: "Fixed evaluation sets",
      aiJobs: "AI jobs",
      teams: "Teams",
      studyLists: "Study lists",
      discussions: "Discussions",
      files: "Linked files"
    },
    nothing_linked: "No linked records.",
    changed: "Linked records changed. Review the updated counts.",
    archive: "Archive problem",
    archive_effect:
      "Archiving hides the problem from the problem set and study lists and stops practice and contest submissions. Existing records, rankings and rejudging remain available.",
    restore: "Restore problem",
    restore_effect: "Restoring reopens the problem under its existing visibility and submission rules.",
    delete: "Delete permanently",
    delete_blocked:
      "Linked contests, retained contest submissions, kept data versions or unfinished tasks prevent permanent deletion.",
    delete_effect:
      "Permanent deletion removes this problem, practice submissions and discussions. This cannot be undone. Enter problem ID {id} to confirm.",
    delete_confirmation: "Problem ID",
    done: {
      archive: "Problem archived.",
      restore: "Problem restored.",
      delete: "Problem deleted."
    }
  },
  fileio: {
    fileio: "File IO",
    input: "Input",
    output: "Output"
  },
  show_tags: "Show Tags",
  hide_tags: "Hide Tags",
  type: {
    Traditional: "Traditional",
    Interaction: "Interaction",
    Communication: "Communication",
    SubmitAnswer: "Submit Answer"
  },
  statistic: {
    submissions: "Subs.",
    accepted: "AC."
  },
  action: {
    solutions: "Solutions",
    submit: "Submit",
    login_to_submit: "Login to submit",
    submission: "Submissions",
    statistics: "Statistics",
    discussion: "Discussion",
    files: "Files",
    download_statement: "Download statement (.md)",
    download_statement_title: "The statement as a Markdown file (.md)",
    edit: "Edit",
    judge_settings: "Judge Settings",
    permission_manage: "Permissions",
    permission_manager_description: "Problem {idString}",
    set_display_id: "Set ID",
    set_display_id_new: "New ID (empty or 0 to clear ID)",
    set_display_id_submit: "Set",
    set_public: "Make Public",
    set_non_public: "Make non-public",
    set_public_confirm: "Confirm make public",
    set_non_public_confirm: "Confirm make non-public",
    archive_or_delete: "Archive or delete",
    restore_or_delete: "Restore or delete"
  },
  error: {
    PERMISSION_DENIED: "Permission denied.",
    NO_SUCH_PROBLEM: "No such problem.",
    PROBLEM_IN_USE: "The problem is still in use.",
    PROBLEM_ARCHIVED: "This problem is archived and takes no new submissions.",
    NO_DISPLAY_ID: "Please set ID first.",
    INVALID_DISPLAY_ID: "ID must be an integer.",
    PUBLIC_PROBLEM_MUST_HAVE_DISPLAY_ID: "A public problem must have an ID.",
    DUPLICATE_DISPLAY_ID: "ID {displayId} has already used."
  },
  upload_error: "Failed to upload file: {error}",
  submit: {
    last_submission: "Last Sub.",
    back_to_statement: "Back to Statement",
    skip_samples: "Skip Samples",
    upload_files: "Upload files",
    choose_files: "Choose ...",
    selected_archive: "Selected a archive file.",
    selected_valid_files: "Selected {all} file(s). {valid} of them are valid.",
    selected_files: "Selected {all} file(s).",
    cancel_select_files: "Cancel selected files",
    clear_editor_to_use_upload_left: "To use file uploading, please ",
    clear_editor: "clear the editor's contents",
    clear_editor_to_use_upload_right: ".",
    fill_in_editor_or_upload_file: "Fill in the editor(s) with your answer or upload file(s).",
    submit: "Submit"
  },
  permission_level: {
    read: "Read Only",
    write: "Read/Write"
  },
  sample: {
    input: "Input",
    output: "Output",
    copy: "Copy",
    copied: "Copied",
    failed_to_copy: "Failed to copy"
  }
};

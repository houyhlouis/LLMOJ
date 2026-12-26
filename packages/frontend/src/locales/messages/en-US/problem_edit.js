return {
  title_edit: "Edit Problem",
  title_new: "New Problem",
  header_edit: "Edit Problem {idString}",
  header_new: "New Problem",
  back_to_problem: "Back",
  confirm_back_to_problem: "Discard Changes and Back",
  submit: "Submit",
  no_submit_permission: "No Permission",
  submit_success: "Successfully submitted.",
  error: {
    FAILED: "Unknown error.",
    NO_SUCH_PROBLEM: "No such problem.",
    PERMISSION_DENIED: "Permission denied.",
    NO_SUCH_PROBLEM_TAG: "One of the tags doesn't exist anymore. Remove it and submit again.",
    OPERATION_CONFLICT: "An earlier attempt created this problem with other content. Look for it in the problem set.",
    OPERATION_OWNER_CHANGED: "This browser is signed in as someone else now. Reload the page before you submit.",
    difficulty: "The difficulty must be a whole number from 0 to 4000.",
    untitled: "Enter a title in at least one language."
  },
  unconfirmed: {
    attempt:
      "The answer to your last attempt was lost, so the problem may exist already. Submit again to find out: this never creates a second one.",
    forget: "Forget that attempt",
    forget_risk:
      "If that attempt did create the problem, submitting again creates a second one. Look for it in the problem set first.",
    confirm_forget: "Forget it",
    incomplete: "The server's answer was incomplete. Submit again; no second problem is created.",
    found:
      "Your earlier attempt had created the problem. What you entered after it is here as a draft. Submit to save it."
  },
  difficulty: "Difficulty (Codeforces rating)",
  original_problem: "Original problem",
  original_problem_placeholder: "URL, ID, or source",
  untitled_default: {
    header: "The default language has no title",
    content:
      "Readers whose language is missing see the default language. That is {language}, but only {titled} has a title.",
    use_titled: "Make {titled} the default and submit",
    stay: "Go back"
  },
  draft: {
    none: "No unsaved changes.",
    unsaved: "You have unsaved changes.",
    saved: "Draft saved in this browser ({time}).",
    restored: "Your unsaved changes from {time} are back.",
    rules:
      "Drafts are deleted when you sign out, when another account signs in on this browser, or after {days} days without changes.",
    discard: "Discard draft",
    confirm_discard: "Discard my changes",
    not_kept:
      "This browser can't keep a draft of this statement: it's over 1 MiB, or the browser's storage is full or turned off. Submit your changes before you leave.",
    ended:
      "This page has stopped keeping drafts: someone signed out, or another account signed in, on this browser. Reload the page."
  },
  review: {
    changed:
      "This problem was changed after you opened it, by someone else or by an AI task. Your own changes are still here.",
    open: "Review their changes",
    header: "The problem was changed while you were editing",
    intro:
      "Choose which version to keep where they changed something. What only you changed stays. Nothing is saved until you submit.",
    mine: "Keep mine",
    theirs: "Take theirs",
    all_mine: "Keep all of mine",
    all_theirs: "Take all of theirs",
    both_changed: "Both of you changed this",
    only_theirs: "Only they changed this",
    missing: "Not in this version",
    undecided: "Choose a version for {count} more.",
    apply: "Apply",
    cancel: "Not now",
    applied: "The changes are combined. Submit to save them.",
    same: "You took their version. There is nothing left to submit.",
    part: {
      language: "{language} as a whole",
      title: "{language}: title",
      sections: "{language}: sections",
      text: "{language}: {heading}",
      no_heading: "section {number}",
      samples: "Samples",
      tags: "Tags",
      difficulty: "Difficulty",
      originalProblem: "Original problem",
      defaultLocale: "Default language"
    }
  },
  suggestions: {
    loading: "Loading the translation suggestions…",
    failed: "The translation suggestions couldn't be loaded: {message}",
    retry: "Try again",
    outdated:
      "The statement has changed since these translation suggestions were made. Run the translation again for new ones.",
    none: "There are no translation suggestions for the statement as it is now.",
    available: "There are translation suggestions for {language}: {count}. They haven't changed the statement.",
    open: "Review the suggestions",
    header: "Translation suggestions for {language}",
    intro: "Choose the suggestions to take over. Nothing is saved until you submit.",
    now: "Now",
    proposed: "Suggestion",
    edited: "You have changed this since",
    part_heading: "{language}: the heading “{heading}”",
    use: "Use the suggestion",
    all: "Select all",
    none_selected: "Select none",
    apply: "Take over {count}",
    applied: "The suggestions you chose are in the statement. Submit to save them."
  },
  header_samples: "Samples",
  header_tags: "Tags",
  tags_placeholder: "Search tags to add ...",
  no_addable_tags: "No tags to add.",
  content_editor: {
    title: "Title",
    preview_all: "Preview",
    default: "Default language",
    fill_template: "Standard sections",
    template_missing: "These sections will be added. What is there stays as it is, in its order.",
    template_add: "Add them",
    template_complete: "All standard sections are there.",
    note_empty: "empty",
    note_default: "default",
    note_removed: "will be removed",
    untouched: "Nothing is entered in this language yet, so it isn't saved.",
    unlinked:
      "This explained a sample that was deleted or can't be told from the others. Set the type to Sample to link it again.",
    remove: "Remove this language",
    confirm_remove: "Remove {language}",
    removed: "{language} will be removed from the problem when you submit.",
    keep: "Keep it",
    add_first_section: "Add a section",
    section_title: "Section Title",
    preview: "Preview",
    add_section: {
      before_this_section: "Before this section",
      after_this_section: "After this section"
    },
    section_content: "Section Content",
    new_sample: "New Sample",
    sample_input: "Input",
    sample_output: "Output",
    sample_explanation: "Explanation",
    section_options: {
      move_up: "Move Up",
      move_down: "Move Down",
      delete: "Delete",
      confirm_delete: "Confirm Delete"
    },
    section_type: {
      label: "Section type",
      text: "Text",
      sample: "Sample"
    }
  },
  sample_editor: {
    add_sample_when_empty: "Add Sample",
    sample_id: "Sample ID",
    name: "Sample {number}",
    warning: {
      label: "Not every language shows this sample once",
      not_referenced: 'Not referenced in language "{language}"',
      multiple_references: 'Referenced {referenceCount} times in language "{language}"'
    },
    add_sample: {
      before_this_sample: "Before this sample",
      after_this_sample: "After this sample"
    },
    options: {
      move_up: "Move Up",
      move_down: "Move Down",
      delete: "Delete",
      confirm_delete: "Confirm Delete"
    }
  }
};

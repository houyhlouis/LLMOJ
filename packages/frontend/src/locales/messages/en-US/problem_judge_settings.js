return {
  title: "Judge Settings",
  header: "Settings",
  back_to_problem: "Back",
  confirm_back_to_problem: "Discard Changes and Back",
  submit: "Submit",
  no_submit_permission: "No Permission",
  submit_success: "Successfully submitted.",
  error: {
    NO_SUCH_PROBLEM: "No such problem.",
    PERMISSION_DENIED: "Permission denied.",
    PROBLEM_HAS_SUBMISSION: "The type of a problem with submissions can't be switched.",
    INVALID_JUDGE_INFO: {
      INVALID_COMMUNICATION_MANAGER: "Configure a communication manager using the run-twice protocol.",
      INVALID_COMMUNICATION_GRADER:
        "Choose a C++ grader file with a .cpp extension and a filename other than main.cpp.",
      NO_SUCH_GRADER_FILE: "The grader file {1} does not exist.",

      INVALID_TIME_LIMIT_TASK: "Invalid time limit.",
      TIME_LIMIT_TOO_LARGE_TASK: "The time limit {3} ms is too large, please contact the admin.",
      INVALID_TIME_LIMIT_SUBTASK: "The time limit of subtask {1} is invalid.",
      TIME_LIMIT_TOO_LARGE_SUBTASK: "The time limit {3} ms of subtask {1} is too large, please contact the admin.",
      INVALID_TIME_LIMIT_TESTCASE: "The time limit of subtask {1}'s testcase {2} is invalid.",
      TIME_LIMIT_TOO_LARGE_TESTCASE:
        "The time limit {3} ms of subtask {1}'s testcase {2} is too large, please contact the admin.",
      INVALID_MEMORY_LIMIT_TASK: "Invalid memory limit.",
      MEMORY_LIMIT_TOO_LARGE_TASK: "The memory {3} MiB is too large, please contact the admin.",
      INVALID_MEMORY_LIMIT_SUBTASK: "The memory limit of subtask {1} is invalid.",
      MEMORY_LIMIT_TOO_LARGE_SUBTASK: "The memory limit {3} MiB of subtask {1} is too large, please contact the admin.",
      INVALID_MEMORY_LIMIT_TESTCASE: "The memory limit of subtask {1}'s testcase {2} is invalid.",
      MEMORY_LIMIT_TOO_LARGE_TESTCASE:
        "The memory limit {3} MiB of subtask {1}'s testcase {2} is too large, please contact the admin.",
      INVALID_FILEIO_FILENAME: "The input or output filename {1} is invalid.",
      NO_TESTCASES: "No testcases.",
      SUBTASK_HAS_NO_TESTCASES: "Subtask {1} has no testcases.",
      INVALID_SCORING_TYPE: "Unknown error.",
      INVALID_POINTS_SUBTASK: "Subtask {1}'s percentage points {2} is invalid.",
      INVALID_POINTS_TESTCASE: "Subtask {1}'s testcase {2}'s percentage points {3} is invalid.",
      POINTS_SUM_UP_TO_LARGER_THAN_100_SUBTASKS:
        "The sum of all subtasks' points is {1}, exceeding the full points 100.",
      POINTS_SUM_UP_TO_LARGER_THAN_100_TESTCASES:
        "The sum of subtask {1}'s all testcases' points is {2}, exceeding the full points 100.",
      POINTS_SUM_UP_TO_LESS_THAN_100_SUBTASKS:
        "The scores of all subtasks add up to {1}, not 100. Change them, or leave one empty to give it the rest.",
      POINTS_SUM_UP_TO_LESS_THAN_100_TESTCASES:
        "The scores of subtask {1}'s testcases add up to {2}, not 100. Change them, or leave one empty to give it the rest.",
      INVALID_DEPENDENCY: "Subtask {1}'s dependency subtask ID {2} is invalid",
      NO_SUCH_INPUT_FILE: "Input file {3} referenced by subtask {1}'s testcase {2} doesn't exist.",
      NO_SUCH_OUTPUT_FILE: "Output file {3} referenced by subtask {1}'s testcase {2} doesn't exist.",
      INVALID_USER_OUTPUT_FILENAME: "The user output file {3} required by subtask {1}'s testcase {2} is invalid.",
      DUPLICATE_USER_OUTPUT_FILENAME:
        "The user output file {3} required by subtask {1}'s testcase {2} is also required by subtask {4}'s testcase {5}.",
      INVALID_CHECKER_TYPE: "Unknown error.",
      INVALID_CHECKER_OPTIONS: "Unknown error.",
      INVALID_CHECKER_INTERFACE: "Unknown error.",
      INVALID_CHECKER_LANGUAGE: "Unknown error.",
      NO_SUCH_CHECKER_FILE: "The checker file {1} doesn't exist.",
      INVALID_CHECKER_COMPILE_AND_RUN_OPTIONS: "Unknown error.",
      INVALID_TIME_LIMIT_CHECKER: "Invalid time limit for checker.",
      INVALID_MEMORY_LIMIT_CHECKER: "Invalid memory limit for checker.",
      TIME_LIMIT_TOO_LARGE_CHECKER: "The time limit for checker {1} ms is too large, please contact the admin.",
      MEMORY_LIMIT_TOO_LARGE_CHECKER: "The memory limit for checker {1} ms is too large, please contact the admin.",
      INVALID_INTERACTOR: "Unknown error",
      INVALID_INTERACTOR_INTERFACE: "Unknown error",
      INVALID_INTERACTOR_SHARED_MEMORY_SIZE: "Unknown error",
      INVALID_INTERACTOR_COMPILE_AND_RUN_OPTIONS: "Unknown error",
      INVALID_INTERACTOR_LANGUAGE: "Unknown error",
      NO_SUCH_INTERACTOR_FILE: "The interactor file {1} doesn't exist.",
      INVALID_TIME_LIMIT_INTERACTOR: "Invalid time limit for interactor.",
      INVALID_MEMORY_LIMIT_INTERACTOR: "Invalid time limit for interactor.",
      TIME_LIMIT_TOO_LARGE_INTERACTOR: "The time limit for interactor {1} ms is too large, please contact the admin.",
      MEMORY_LIMIT_TOO_LARGE_INTERACTOR:
        "The memory limit for interactor {1} ms is too large, please contact the admin.",
      INVALID_EXTRA_SOURCE_FILES: "Unknown error.",
      INVALID_EXTRA_SOURCE_FILES_LANGUAGE: "Unknown error.",
      INVALID_EXTRA_SOURCE_FILES_DST: "Extra source files {3}'s destination filename is invalid.",
      NO_SUCH_EXTRA_SOURCE_FILES_SRC: "Extra source files {3} doesn't exist.",
      CYCLICAL_SUBTASK_DEPENDENCY: "Cyclical subtask dependency.",
      TOO_MANY_TESTCASES: "Too many testcases, please contact the admin.",
      AMBIGUOUS_TESTCASE_FILES:
        "The file {1} can be paired in more than one way ({2}). Choose which files belong together below, then submit again."
    }
  },
  conflict: {
    header: "The problem changed while you were editing",
    description: "Your settings weren't saved. Since you opened this page:",
    changed: {
      type: "The problem type was changed. It's now {type}.",
      judgeInfo: "The judge settings were changed.",
      submittable: "Whether the problem accepts submissions was changed.",
      files: "The testdata files were changed."
    },
    type_changed:
      "Your settings are for the old problem type, so they can't be saved. Copy what you still need before reloading.",
    saved_now: "Saved now",
    yours: "Your settings",
    loading: "Loading the saved settings",
    load_failed: "Couldn't load the saved settings: {message}",
    retry: "Retry",
    keep_editing: "Back to Editing",
    reload: "Reload",
    confirm_reload: "Discard my settings and reload",
    save_yours: "Save Mine Instead"
  },
  edit_raw: {
    edit_raw: "Edit Raw",
    parse_error: "YAML Parsing Error",
    cancel: "Cancel",
    confirm_cancel: "Discard changes",
    ok: "OK"
  },
  problem_type: "Problem type",
  switch_type: "Switch",
  submittable: "Submittable",
  confirm_switch_type: "Confirm switch type",
  switch_type_success: "Successfully switched problem type.",
  meta: {
    time_limit: "Time limit",
    memory_limit: "Memory limit",
    input_file: "Input file",
    output_file: "Output file",
    use_standard_io: "Use standard IO",
    run_samples: "Run samples when judging"
  },
  checker: {
    checker: "Checker",
    types: {
      integers: "Integers",
      floats: "Floats",
      tokens: "Tokens",
      lines: "Lines",
      binary: "Binary",
      custom: "Custom"
    },
    config: {
      tokens: {
        description:
          "Compares whitespace-separated tokens exactly. Spaces, tabs and line breaks may differ; token order and content must match."
      },
      floats: {
        precision: "Precision",
        description:
          "The participant's answer is considered correct if its absolute or relative error to the jury's answer is less than {value}."
      },
      lines: {
        case_sensitive: "Case Sensitive",
        description: "The blank characters in the end of each line and empty lines in the end of file are ignored."
      },
      custom: {
        interface: "Interface",
        interfaces: {
          testlib: "Testlib",
          legacy: "SYZOJ 2",
          lemon: "Lemon",
          hustoj: "HustOJ",
          qduoj: "QDUOJ",
          domjudge: "DOMjudge"
        },
        filename: "File",
        filename_no_file: "No file"
      }
    }
  },
  communication: {
    submission_grader:
      "Submit C++ implementations of both communication functions (such as Alice/Bob), without main. The supplied grader provides the entry point; include the headers specified in the statement.",
    manager: "Communication manager",
    description:
      "The program runs twice in isolated processes. The manager exchanges messages with each run, keeps the permitted communication state and determines the score.",
    filename: "Manager source file",
    use_grader: "Use a function-interface grader (C++ submissions only)",
    grader_description:
      "The grader is linked with the submitted C++ code. It provides main and calls the required Alice/Bob or encode/decode functions. Add required header files below; contestants submit the function implementation.",
    grader_filename: "Grader source file"
  },
  interactor: {
    grader_description:
      "Link a C++ adapter that provides main and the callbacks. Keep private inputs, limits and scores in the separate interactor. Use standard streams and add the declared public headers below.",
    submission_grader:
      "Submit the required C++ function without main. The grader provides the callbacks and calls your function. Include the header specified in the statement.",
    interactor: "Interactor",
    interfaces: {
      stdio: "Standard Input/Output",
      shm: "Shared Memory"
    },
    shm_size: "Shared Memory Size",
    filename: "File",
    filename_no_file: "No file"
  },
  subtasks: {
    auto_testcases:
      "Detect testcases from testdata files (Match <code>.in</code> files with <code>.out</code> or <code>.ans</code> files automatically)",
    auto_testcases_no_output: "Detect testcases from testdata files (Match <code>.in</code> files automatically)",
    cannot_detect_testcases_from_testdata: "Cannot detect testcases from testdata",
    ambiguous: {
      header: "Some files can be paired in more than one way",
      description:
        "Choose which files belong together. The testcases are then listed one by one, so files uploaded later don't change them.",
      choose_for_all: "Use the {extension} files for all",
      choose: "The file that belongs to {file}",
      placeholder: "Choose a file",
      leave_out: "Leave this testcase out",
      use: "Use These Testcases"
    },
    allocation: {
      subtasks_over: "The scores of the subtasks add up to {sum}%. They can't exceed 100%.",
      subtasks_under:
        "The scores of the subtasks add up to {sum}%, not 100%. Change them, or leave one empty to give it the rest.",
      testcases_over: "The scores of this subtask's testcases add up to {sum}%. They can't exceed 100%.",
      testcases_under:
        "The scores of this subtask's testcases add up to {sum}%, not 100%. Change them, or leave one empty to give it the rest."
    },
    subtask: "Subtask",
    single_subtask: "Single Subtask",
    subtask_testcases_count: "{count} Cases",
    subtask_type: {
      Sum: "Sum of score of each testcase",
      GroupMin: "Minimal score in each testcase",
      GroupMul: "Product of percentage score of each testcase"
    },
    subtask_options: {
      sort: "Sort",
      move_up: "Move up",
      move_down: "Move down",
      add_before: "Add subtask before this",
      add_after: "Add subtask after this",
      add_testcase: "Add testcase",
      delete: "Delete",
      confirm_delete: "Confirm delete"
    },
    auto_add_testcases: {
      auto_add_testcases: "Add testcases automatically",
      subtask: "Subtask",
      help: "Enter the regexes to match the filenames. Use capturing groups for the common parts of input/output filenames.\nIf two filenames are matched respectively by the input/output regexes and their capturing groups' text are equal, they become a testcase.",
      help_no_output:
        "Enter the regexes to match the filenames. Each matched file will become a testcase's input file.",
      input_file: "Input File",
      output_file: "Output File",
      can_not_compile_for_input: "Couldn't compile your regex for input file: {message}",
      can_not_compile_for_output: "Couldn't compile your regex for output file: {message}",
      no_capturing_groups:
        "No capturing groups. You need to add capturing groups to the regexes to help us associate the input/output files.",
      capturing_groups_do_not_match:
        "The number of capturing groups doesn't match. There're {countInInputFilename} in the regex for input file while {countInOutputFilename} in the regex for output file.",
      empty_regex: "Enter regexes to match the filenames.",
      matches_count: "{count} testcases matched.",
      ambiguous: "These files match in more than one way, so they aren't added. Make the regexes more specific.",
      ambiguous_file: "{input}: {outputs}",
      ambiguous_more: "And {count} more",
      column_input_file: "Input file",
      column_output_file: "Output file",
      close: "Close",
      append: "Append testcases",
      replace: "Replace subtask",
      confirm_replace: "Confirm replace"
    },
    expand_testcases: "Expand testcases",
    hide_testcases: "Hide testcases",
    no_testcases: "No testcases",
    testcase: {
      input_file: "Input file",
      input_file_not_needed: "Input file is not needed",
      output_file: "Output file",
      output_file_not_needed: "Output file is not needed",
      user_output_filename: "User output filename"
    },
    testcase_add: {
      before: "Before this testcase",
      after: "After this testcase"
    },
    testcase_options: {
      move_up: "Move up",
      move_down: "Move down",
      delete: "Delete",
      confirm_delete: "Confirm delete"
    },
    dependencies: "Subtasks dependent by this subtask"
  },
  file_selector: {
    no_matching_files: "No matching files.",
    file_not_found_warning: "File not found.",
    empty: "Empty"
  },
  extra_source_files: {
    option: "Add extra source files when compiling",
    title: "Extra source files",
    src: "Source",
    dst: "Destination",
    delete: "Delete",
    confirm_delete: "Confirm delete"
  }
};

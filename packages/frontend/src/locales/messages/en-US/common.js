return {
  navbar: {
    study_lists: "Study Lists",
    home: "Home",
    problem_set: "Problem Set",
    contests: "Contests",
    teams: "Teams",
    solutions: "Solutions",
    submissions: "Submissions",
    hacks: "Hack",
    members: "Members",
    discussion: "Discussion"
  },
  header: {
    user: {
      login: "Login",
      register: "Register",
      profile: "My profile",
      submissions: "My submissions",
      hacks: "My hacks",
      problems: "My problems",
      discussions: "My discussions",
      teams: "My teams",
      groups: "My groups",
      edit_profile: "Edit profile",
      preference: "Preference",
      site_management: "Site management",
      registration_reviews: "Registration reviews",
      summaries: "My Summaries",
      permissions: "Permissions",
      ai_configuration: "AI API Configuration",
      logout: "Logout",
      menu: "Account menu of {username}"
    },
    open_menu: "Open menu"
  },
  skip_to_content: "Skip to main content",
  pagination: {
    previous: "Previous page",
    next: "Next page",
    top: "To the top of the list"
  },
  controls: {
    remove: "Remove",
    remove_filter: "Remove this filter",
    download: "Download",
    rename: "Rename",
    delete: "Delete",
    add_reaction: "Add a reaction",
    more_actions: "More actions",
    add: "Add"
  },
  main_navigation: "Main",
  site_menu: "Site menu",
  toast: {
    success: "Success",
    info: "Info",
    warning: "Warning",
    error: "Error"
  },
  localized_content_unavailable:
    "This content is not available in your preferred language, here is the {display_locale} version.",
  footer: {
    judge_machine: "Judge Machine",
    locale: "Language",
    github: "LLMOJ on GitHub"
  },
  invalid_url: "Invalid URL.",
  request_error: {
    400: "Invalid request.",
    401: "Verification failed. Please refresh and try again.",
    403: "Request denied. Check your permissions or retry verification.",
    404: "Not found or unavailable.",
    409: "The content has changed. Reload the page and try again.",
    413: "The request is too large.",
    429: "Too many requests. Please try again later.",
    500: "Server error. Please try again later.",
    502: "Couldn't connect to the server. Please try again later.",
    503: "Couldn't connect to the server. Please try again later.",
    504: "Timeout connecting to the server. Please try again later.",
    server_error_with_id:
      "Server error. Please try again later. If it keeps happening, give the administrator this error ID: {id}",
    reauthentication_required: "Confirm your password to make this change.",
    unknown: "Request error: {text}",
    code: {
      DATA_VERSION_UNAVAILABLE: "The problem's judging data is temporarily unavailable. Please try again in a moment.",
      HACK_TARGET_DATA_UNAVAILABLE:
        "The judging data of the challenged submission is no longer available, so this challenge can't be reproduced. Choose another reference or ask a manager to restore the data.",
      SESSION_STORE_UNAVAILABLE:
        "The server can't check your session right now. You're still signed in; please try again in a moment.",
      SESSION_REVOCATION_UNAVAILABLE: "The server couldn't confirm that your session ended."
    }
  },
  sign_out_unconfirmed: {
    header: "You're signed out on this device",
    message:
      "The server couldn't confirm that it ended your session, and couldn't record it to retry. Sign in later and end the session in Edit profile → Security."
  },
  sign_out_pending: {
    header: "You're signed out on this device",
    message:
      "The server couldn't confirm that it ended your session. It will keep trying. To check, sign in later and look at your sessions in Edit profile → Security."
  },
  session_ended: {
    message: "Your session has ended, so you're now signed out. Sign in again to continue.",
    sign_in: "Sign in"
  },
  confirm_navigation: "Be sure to leave this page? Your changes will not be saved.",
  live_updates: {
    reconnecting: "Live updates are interrupted. Reconnecting…",
    offline: "Live updates can't reach the server, so this page may be out of date.",
    reload: "Reload page",
    resumed: "Live updates resumed."
  }
};

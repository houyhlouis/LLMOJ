/**
 * Signing out reloads the page. When the server couldn't confirm that it ended its session, the next page of this tab
 * says so; the tab's storage carries that over the reload.
 */
const KEY = "llmoj.signOutPending.v1";

export type SignOutNoticeKind = "pending" | "unconfirmed";

/** "pending": the server keeps trying to end the session; "unconfirmed": it couldn't even record that. */
export function keepSignOutNotice(kind: SignOutNoticeKind = "pending") {
  try {
    sessionStorage.setItem(KEY, kind === "unconfirmed" ? kind : "1");
  } catch {
    // Blocked storage: there's nowhere to keep it
  }
}

export function hasSignOutNotice(): boolean {
  return signOutNoticeKind() !== null;
}

export function signOutNoticeKind(): SignOutNoticeKind | null {
  try {
    const value = sessionStorage.getItem(KEY);
    return value === null ? null : value === "unconfirmed" ? "unconfirmed" : "pending";
  } catch {
    return null;
  }
}

export function clearSignOutNotice() {
  try {
    sessionStorage.removeItem(KEY);
  } catch {
    // Blocked storage keeps nothing
  }
}

import { useCallback, useState } from "react";

import { appState } from "@/appState";

/** An answer and the session it was asked for in. Somebody else may be signed in by the time it's here, or nobody. */
export interface SessionAnswer<T> {
  token: string;
  value: T;
}

/** For what a page asks for before it's shown */
export async function askForSession<T>(ask: () => Promise<T>): Promise<SessionAnswer<T>> {
  const { token } = appState;
  return { token, value: await ask() };
}

type Next<T> = T | null | ((previous: T | null) => T | null);

/**
 * State that belongs to the account that's signed in, such as an answer that only it may see. As soon as somebody else
 * is signed in, or nobody, it's `null`, and what the earlier account's requests still bring is dropped. The component
 * must be an observer.
 */
export function useSessionState<T extends object>(
  initial: SessionAnswer<T> | null = null
): [T | null, (next: Next<T>) => void] {
  const { token } = appState;
  const [state, setState] = useState<SessionAnswer<T | null>>(initial ?? { token, value: null });
  const set = useCallback(
    (next: Next<T>) =>
      setState(previous => {
        if (token !== appState.token) return previous;
        const current = previous.token === token ? previous.value : null;
        return { token, value: typeof next === "function" ? next(current) : next };
      }),
    [token]
  );
  return [state.token === token ? state.value : null, set];
}

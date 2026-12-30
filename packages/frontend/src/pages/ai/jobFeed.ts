import { useCallback, useEffect, useRef, useState } from "react";

import { appState } from "@/appState";
import { AiJobError, AiJobEvent, AiJobStatus, followJob, readJob } from "./jobClient";

/** How far one kind of the current work is, as last reported */
export interface AiJobCount {
  attempt: number;
  count: number;
  total: number | null;
}

export interface JobFeedState {
  status: AiJobStatus | null;
  counts: ReadonlyMap<string, AiJobCount>;
  /** The last request brought nothing: what's shown is what was known before */
  behind: boolean;
  /** The connection ended, which may mean that the access did. What's private isn't shown until it's known. */
  checking: boolean;
  /** The job isn't there for this account */
  denied: AiJobError | null;
}

export const NO_JOB: JobFeedState = { status: null, counts: new Map(), behind: false, checking: false, denied: null };

const POLL_MS = 3000;
const REFRESH_MS = 30 * 1000;
const HIDDEN_FACTOR = 5;
// The server sends something every 12 s at least
const SILENT_MS = 25 * 1000;
const RECONNECT_MS = [3000, 6000, 12000, 24000, 30000];

/** Whether the job goes on by itself, which is worth a connection */
const moves = ({ status, cancellation }: AiJobStatus) =>
  status === "queued" || status === "running" || ["requested", "stopping"].includes(cancellation?.state);
/** Whether something about the job may change that its own record doesn't tell: the site's pause, a newer problem */
const mayChangeElsewhere = ({ paused, publication, phase }: AiJobStatus) =>
  paused || phase === "review" || !["none", "unknown"].includes(publication.state);

/**
 * Keeps one job up to date while its page is open. As long as the job goes on, its changes come over one connection.
 * Without one (it's being opened again, or there are too many) the job is read every few seconds, and a job that has
 * stopped is read now and then. A hidden page has no connection.
 */
export class JobFeed {
  private state = NO_JOB;

  private readonly life = new AbortController();

  private connection?: AbortController;

  private live = false;

  private cursor = "";

  private failures = 0;

  private connectAfter = 0;

  private reading = false;

  /** How many streams have ended: that may be because the access is gone */
  private closures = 0;

  /** Asked for during a request: what follows it */
  private next?: "changes" | "everything";

  private timer?: ReturnType<typeof setTimeout>;

  constructor(
    private readonly id: string,
    private readonly show: (state: JobFeedState) => void
  ) {
    document.addEventListener("visibilitychange", this.visibility);
    void this.read("everything");
  }

  close() {
    this.life.abort();
    this.disconnect();
    clearTimeout(this.timer);
    document.removeEventListener("visibilitychange", this.visibility);
  }

  /** Reads the job again now, also what doesn't show in its revision */
  refresh() {
    void this.read("everything");
  }

  private readonly visibility = () => {
    if (document.hidden) {
      this.disconnect();
      this.plan();
    } else this.refresh();
  };

  private set(change: Partial<JobFeedState>) {
    this.state = { ...this.state, ...change };
    this.show(this.state);
  }

  private async read(what: "changes" | "everything") {
    if (this.life.signal.aborted || this.state.denied) return;
    if (this.reading) {
      if (this.next !== "everything") this.next = what;
      return;
    }
    clearTimeout(this.timer);
    this.reading = true;
    const { closures } = this;
    try {
      const reply = await readJob(
        this.id,
        this.life.signal,
        what === "changes" ? this.state.status?.revision : undefined
      );
      if (this.life.signal.aborted) return;
      // An answer from before the stream was closed says nothing about the access now. Another reading follows.
      if (closures === this.closures) {
        if (reply.unchanged === false) this.take(reply, reply.cursor);
        this.set({ behind: false, checking: false });
      }
    } catch (error) {
      if (this.life.signal.aborted) return;
      if (error instanceof AiJobError && error.denied) return this.deny(error);
      // Whether the access is still there isn't known by this: what's private stays covered
      this.set({ behind: true });
    } finally {
      this.reading = false;
    }
    const { next } = this;
    this.next = undefined;
    if (next) void this.read(next);
    else this.plan();
  }

  /** An older state never replaces a newer one, except where the server starts over */
  private take(status: AiJobStatus, cursor: string, startOver = false) {
    const previous = this.state.status;
    if (previous && status.revision < previous.revision && !startOver) return;
    if (startOver || !this.cursor || BigInt(cursor) > BigInt(this.cursor)) this.cursor = cursor === "0" ? "" : cursor;
    this.set({
      status,
      ...(startOver || previous?.attempt !== status.attempt ? { counts: new Map() } : {})
    });
  }

  private deny(denied: AiJobError) {
    this.disconnect();
    clearTimeout(this.timer);
    this.set({ ...NO_JOB, denied });
  }

  /** What comes next, from what is known now */
  private plan() {
    clearTimeout(this.timer);
    if (this.life.signal.aborted || this.state.denied) return;
    const { status, behind } = this.state;
    const after = (ms: number, what: "changes" | "everything") => {
      this.timer = setTimeout(() => void this.read(what), ms);
    };
    const active = !status || behind || moves(status);
    if (document.hidden) {
      if (active) after(POLL_MS * HIDDEN_FACTOR, "changes");
      return;
    }
    if (!status || !moves(status)) {
      this.disconnect();
      after(active ? POLL_MS : REFRESH_MS, active ? "changes" : "everything");
      return;
    }
    if (!this.connection && Date.now() >= this.connectAfter) void this.connect();
    if (!this.live) after(POLL_MS, "changes");
    else if (mayChangeElsewhere(status)) after(REFRESH_MS, "everything");
  }

  private disconnect() {
    this.connection?.abort();
    this.connection = undefined;
    this.live = false;
  }

  private async connect() {
    const connection = new AbortController();
    this.connection = connection;
    const opened = Date.now();
    let watchdog: ReturnType<typeof setTimeout>;
    const onAlive = () => {
      clearTimeout(watchdog);
      watchdog = setTimeout(() => connection.abort(), SILENT_MS);
    };
    onAlive();
    let failure: AiJobError,
      retry = 0;
    try {
      retry = await followJob(this.id, this.cursor, connection.signal, {
        onAlive,
        onEvent: ({ event, id, data }) => {
          if (this.connection === connection) this.receive(event, id, JSON.parse(data));
        }
      });
    } catch (error) {
      failure = error instanceof AiJobError ? error : new AiJobError("");
    }
    clearTimeout(watchdog);
    // Closed here, because nothing more is expected
    if (this.connection !== connection) return;
    const ended = this.live;
    this.disconnect();
    // One that held for a while was a good one
    if (ended && Date.now() - opened > REFRESH_MS) this.failures = 0;
    const wait = RECONNECT_MS[Math.min(this.failures++, RECONNECT_MS.length - 1)];
    this.connectAfter = Date.now() + Math.max(wait, retry, failure?.code === "STREAM_LIMIT" ? REFRESH_MS : 0);
    if (failure?.code === "INVALID_JOB_CURSOR") this.cursor = "";
    if (ended) {
      this.closures++;
      this.set({ checking: true });
    }
    void this.read("everything");
  }

  private receive(event: string, id: string | undefined, data: any) {
    if (event === "snapshot" || event === "reset") {
      this.live = true;
      this.take(data as AiJobStatus, id ?? data.cursor, event === "reset");
      this.set({ behind: false, checking: false });
      this.plan();
    } else if (event === "change" && id) {
      const { jobId, payload } = data as AiJobEvent & { jobId: string };
      if (jobId !== this.id || (this.cursor && BigInt(id) <= BigInt(this.cursor))) return;
      this.cursor = id;
      // The state that these changes lead to follows. Only counts say more than it does.
      if (payload.kind !== "progress" || payload.attempt < (this.state.status?.attempt ?? 0)) return;
      const { attempt, count, total, obligation } = payload;
      this.set({ counts: new Map(this.state.counts).set(obligation, { attempt, count, total }) });
    }
  }
}

/** The job as it is now, and a function that reads it again at once. Nothing is read while it isn't `enabled`. */
export function useJobFeed(id: string, enabled: boolean) {
  const [state, setState] = useState(NO_JOB);
  const feed = useRef<JobFeed>(null);
  useEffect(() => {
    setState(NO_JOB);
    if (!enabled) return undefined;
    const current = new JobFeed(id, setState);
    feed.current = current;
    return () => {
      current.close();
      feed.current = null;
    };
    // Another account, or the same one signed in again, sees what it may see
  }, [id, enabled, appState.token]);
  return { ...state, refresh: useCallback(() => feed.current?.refresh(), []) };
}

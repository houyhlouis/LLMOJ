import {
  AI_RUNNER_CAPABILITIES,
  JUDGE_PROTOCOL_VERSION,
  AI_QUALITY_POLICY_VERSION,
  AI_RECEIPT_VERSION,
  AiProgressWindow,
  JudgeClientCapabilities,
  JudgeTaskType,
  JudgeUploadRequest,
  JudgeUploadTarget
} from "@libreoj/judge-protocol";
import SocketIO, { Socket } from "socket.io-client";
import winston from "winston";
import lodashDebounce from "lodash.debounce";
import SocketIOParser from "socket.io-msgpack-parser";

import config, { updateServerSideConfig } from "./config";
import taskHandler, { supportedTaskTypes, Task } from "./task";
import { executionScheduler } from "./taskQueue";

import getSystemInfo from "./systemInfo";
import getRuntimeInfo from "./runtimeIdentity";
import { C_ARCHITECTURES } from "./architecture";
import { CanceledError } from "./error";

// Storing a result may first wait for the problem's and submission's locks (up to about 30 seconds).
const FINAL_PROGRESS_ACK_TIMEOUT = 120 * 1000;

// Sent by the server as the third argument of "ready" (see apps/backend/src/judge/judge.gateway.ts).
// Older servers send none, which means none of these are supported.
interface JudgeServerCapabilities {
  // A "progress" message is acknowledged once the server has processed (for a final result: stored) it.
  progressAck?: boolean;
  executionScheduling?: 1;
}

export class RPC {
  // eslint-disable-next-line no-undef
  private socket: Socket;

  /**
   * For each task:
   * * Functions to stop all the sandboxes and reject sandbox promises with CanceledErrors
   *   if the task is running sandboxes
   * * Otherwise a empty set
   */
  private pendingTaskCancelCallback: Map<string, Set<() => void>> = new Map();

  private serverCapabilities: JudgeServerCapabilities = {};
  private executionReportTimer?: ReturnType<typeof setInterval>;

  async connect() {
    winston.info("Trying to connect to the server...");

    clearInterval(this.executionReportTimer);
    if (this.socket) {
      this.socket.removeAllListeners();
      this.socket.close();
    }

    let { serverUrl } = config;
    while (serverUrl.endsWith("/")) serverUrl = serverUrl.slice(0, -1);
    this.socket = SocketIO(`${serverUrl}/judge`, {
      path: "/api/socket",
      transports: ["websocket"],
      query: {
        key: config.key
      },
      ...{
        maxHttpBufferSize: 1e9,
        parser: SocketIOParser
      }
    });

    this.socket.on("connect", () => {
      winston.info("Successfully connected to the server, awaiting authorization");
    });

    this.socket.on("disconnect", () => {
      clearInterval(this.executionReportTimer);
      this.restart();
    });

    this.socket.on("cancel", (taskId: string) => this.cancelTask(taskId));

    this.socket.on("authenticationFailed", () => {
      winston.error("Failed to authentication to server, please check your key");
      process.exit(1);
    });

    await this.withTimeout(
      new Promise<void>(resolve => {
        this.socket.on("ready", async (name: string, serverSideConfig: unknown, capabilities?: unknown) => {
          winston.info(`Successfully authorized as ${name}`);
          updateServerSideConfig(serverSideConfig);
          // Older servers don't send capabilities.
          this.serverCapabilities =
            capabilities && typeof capabilities === "object" ? (capabilities as JudgeServerCapabilities) : {};
          this.socket.emit("systemInfo", await getSystemInfo());
          // Older servers ignore it
          const announced: JudgeClientCapabilities = {
            protocolVersion: JUDGE_PROTOCOL_VERSION,
            exactSubmissionScoring: true,
            executionScheduling: 1,
            aiCleanupAck: 1,
            aiCapabilities: AI_RUNNER_CAPABILITIES,
            aiQualityPolicyVersions: [AI_QUALITY_POLICY_VERSION],
            aiReceiptVersions: [AI_RECEIPT_VERSION],
            taskTypes: supportedTaskTypes,
            consumerThreads: config.taskConsumingThreads,
            executionSlots: executionScheduler.slots,
            memoryBudget: executionScheduler.memoryBudget,
            aiExecutionSlots: executionScheduler.aiSlots,
            runtime: await getRuntimeInfo(),
            architectures: [...C_ARCHITECTURES]
          };
          this.socket.emit("capabilities", announced);
          clearInterval(this.executionReportTimer);
          if (this.serverCapabilities.executionScheduling === 1) {
            const report = () => this.socket.volatile.emit("executionStatus", executionScheduler.snapshot());
            report();
            this.executionReportTimer = setInterval(report, 5000);
            this.executionReportTimer.unref();
          }

          resolve();
        });
      })
    );
  }

  restart() {
    winston.error("Disconnected from server, restarting");
    this.cancelAllTasks();
    process.exit(100);
  }

  async withTimeout<T>(promise: Promise<T>, timeout = config.rpcTimeout): Promise<T> {
    return await new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        winston.error(`Timed out after ${timeout} milliseconds, assuming disconnected`);
        this.restart();
      }, timeout);

      function onPromiseReady(action: () => void) {
        clearTimeout(timer);
        action();
      }

      promise.then(result => onPromiseReady(() => resolve(result))).catch(error => onPromiseReady(() => reject(error)));
    });
  }

  onCancel(taskId: string, callback: () => void): () => void {
    const callbacks = this.pendingTaskCancelCallback.get(taskId);
    if (!callbacks) {
      // Already canceled
      callback();
      return () => null;
    }
    callbacks.add(callback);
    return () => callbacks.delete(callback);
  }

  private cancelTask(taskId: string) {
    winston.info(`Canceling task ${taskId}`);
    const callbacks = this.pendingTaskCancelCallback.get(taskId);
    if (callbacks) {
      // No such task or already canceled
      this.pendingTaskCancelCallback.delete(taskId);
      callbacks.forEach(f => f());
    }
  }

  private cancelAllTasks() {
    this.pendingTaskCancelCallback.forEach((callbacks, taskId) => {
      winston.info(`Canceling task ${taskId} since connection lost`);
      callbacks.forEach(f => f());
    });
  }

  isCanceled(taskId: string) {
    return !this.pendingTaskCancelCallback.has(taskId);
  }

  ensureNotCanceled(taskId: string) {
    if (this.isCanceled(taskId)) {
      winston.info(`Task ${taskId} canceled`);
      throw new CanceledError();
    }
  }

  /** Judge-only qualification. Give the sandbox and answer extractor a live task without connecting to a site. */
  async runOfflineSubmission(task: Task<unknown, unknown>) {
    if (this.socket || task.type !== "Submission" || !task.taskId || this.pendingTaskCancelCallback.has(task.taskId))
      throw new Error("Expected a new submission on an offline judge");
    this.pendingTaskCancelCallback.set(task.taskId, new Set());
    try {
      await taskHandler(task);
    } finally {
      this.pendingTaskCancelCallback.delete(task.taskId);
    }
  }

  async requestFiles(fileUuids: string[]) {
    winston.info(`Requesting for ${fileUuids.length} files from server`);

    const urls = await this.withTimeout(
      new Promise<string[]>(resolve => {
        winston.info(`Request sent for ${fileUuids.length} files`);
        this.socket.emit("requestFiles", fileUuids, (responseUrls: string[]) => {
          winston.info(`Got download URLs for ${fileUuids.length} files`);
          resolve(responseUrls);
        });
      })
    );

    return urls;
  }

  /** Where to upload the files a task generated; the server answers with nothing if it refuses. */
  async requestUploads(request: JudgeUploadRequest): Promise<JudgeUploadTarget[]> {
    winston.info(`Requesting uploads of ${request.files.length} files of task ${request.taskId}`);
    return await this.withTimeout(
      new Promise<JudgeUploadTarget[]>(resolve => {
        this.socket.emit("requestUploads", request, (targets: JudgeUploadTarget[]) => resolve(targets));
      })
    );
  }

  async startTaskConsumerThread(threadId: number) {
    for (;;) {
      this.socket.emit("consumeTask", threadId);
      winston.info(`[Thread ${threadId}] Consuming task`);

      const taskAndAck = await new Promise<{ task: Task<unknown, unknown>; ack: () => void }>(resolve => {
        const onTask = (threadIdOfTask: number, task: Task<unknown, unknown>, ack: () => void) => {
          if (threadIdOfTask !== threadId) return;
          this.socket.off("task", onTask);
          resolve({ task, ack });
        };

        this.socket.on("task", onTask);
      });

      const { task, ack } = taskAndAck;
      const taskInfo = `{ taskId: ${task.taskId}, type: ${task.type} }`;
      winston.info(`[Thread ${threadId}] Got task: ${taskInfo}`);

      let canceled = false;
      this.pendingTaskCancelCallback.set(
        task.taskId,
        new Set([
          () => {
            canceled = true;
          }
        ])
      );

      const sendProgress = (progress: unknown): Promise<boolean> => {
        winston.verbose(`[Thread ${threadId}] Reporting progress for task ${taskInfo}`);
        const message = { taskMeta: { taskId: task.taskId, type: task.type }, progress };
        if (!this.serverCapabilities.progressAck) {
          this.socket.emit("progress", message);
          return Promise.resolve(true);
        }
        return new Promise<boolean>(resolve => {
          this.socket.emit("progress", message, (accepted: boolean) => resolve(accepted !== false));
        });
      };
      let lastProgressProcessed = Promise.resolve(true);
      const reportProgress = lodashDebounce(
        (progress: unknown) => {
          lastProgressProcessed = sendProgress(progress);
        },
        100,
        { maxWait: 1000 }
      );
      const counters =
        task.type === JudgeTaskType.AiExecution
          ? new AiProgressWindow(value => sendProgress({ finished: false, ...value }))
          : null;
      if (counters) this.onCancel(task.taskId, () => counters.cancel());
      task.reportProgressRaw = (progress: unknown) => {
        if (canceled) throw new CanceledError();
        if (!counters) reportProgress(progress);
        else if ((progress as { finished?: boolean })?.finished === true) {
          // Do not wait for an interim ACK to enqueue the result. Only the
          // result's own ACK releases the consumer thread.
          counters.finishSending();
          lastProgressProcessed = sendProgress(progress);
        } else counters.push(progress);
      };

      try {
        await taskHandler(task);
      } catch (e) {
        if (!(e instanceof CanceledError)) {
          winston.error(`Unexpected error while handling task ${taskInfo}`);
        }
      }

      // The last progress is the task's result. Send it now rather than after the debounce delay, and make sure
      // the server has stored it before acknowledging the task: an acknowledged task is never judged again.
      // If the server doesn't confirm in time, we restart and the server puts the unacknowledged task back.
      counters?.cancel();
      reportProgress.flush();
      await this.withTimeout(lastProgressProcessed, Math.max(config.rpcTimeout, FINAL_PROGRESS_ACK_TIMEOUT));

      this.pendingTaskCancelCallback.delete(task.taskId);

      ack();
      winston.info(`[Thread ${threadId}] Sent ack for finished task ${taskInfo}`);
    }
  }
}

export default new RPC();

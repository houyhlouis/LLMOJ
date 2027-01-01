import { forwardRef, Inject, OnModuleDestroy, OnModuleInit, Optional } from "@nestjs/common";
import {
  ConnectedSocket,
  MessageBody,
  SubscribeMessage,
  WebSocketGateway,
  WebSocketServer,
  OnGatewayConnection,
  OnGatewayDisconnect
} from "@nestjs/websockets";

import { Server, Socket } from "socket.io"; // eslint-disable-line import/no-extraneous-dependencies
import SocketIOParser from "socket.io-msgpack-parser";
import { Redis } from "ioredis";
import proxyAddr from "proxy-addr";

import {
  AI_EXECUTION_PROTOCOL_VERSION,
  AI_QUALITY_POLICY_VERSION,
  AI_RECEIPT_VERSION,
  AiExecutionProgress,
  AiProgressWindow,
  type AiRunnerCapabilities,
  currentRunnerCapabilities,
  type ExecutionSnapshot,
  judgeWorkClass,
  parseExecutionSnapshot,
  JudgeClientCapabilities,
  JudgeClientSystemInfo,
  JudgeTaskMeta,
  type JudgeTaskPayload,
  JudgeTaskType,
  legacyExecutionGroups,
  type ScoringSubtask,
  JudgeUploadRequest,
  JudgeUploadTarget
} from "@libreoj/judge-protocol";

import { linkedSubmission, seededPreparation, skippedAiRequirements } from "./ai-requirements";
import { collectTaskFileUuids } from "./judge-task-files";
import { JudgeClientChange, JudgeClientService, REDIS_CHANNEL_JUDGE_CLIENT_CHANGED } from "./judge-client.service";

import { JudgeClientEntity } from "./judge-client.entity";
import { registerExecutionMetrics } from "./judge-execution-metrics";

import {
  JudgeClaimOptions,
  JudgeJobLease,
  judgeTaskPriorityTypeOf,
  nextJudgePoll,
  JudgeQueueService,
  isFinalProgress,
  LEASE_RENEW_INTERVAL,
  LeasedJudgeTask
} from "./judge-queue.service";
import { JudgeJobAttemptOutcome } from "./judge-job.entity";
import { JudgeRuntimeService, parseJudgeRuntime } from "./judge-runtime.service";
import { C_ARCHITECTURES, judgeClientArchitectures, parseArchitectures } from "./judge-architecture";

import { logger } from "../logger";
import { MinioSignFor, FileService, JUDGE_FILE_DOWNLOAD_EXPIRE_TIME } from "../file/file.service";
import { SubmissionProgress } from "../submission/submission-progress.interface";
import { ConfigService } from "../config/config.service";
import { EventReportService, EventReportType } from "../event-report/event-report.service";
import { RedisService } from "../redis/redis.service";
import { LockService } from "../redis/lock.service";
import { assertLockLeasesHeld, LockLeaseLostError } from "../redis/lock-lease";
import { writeWithLockLeases } from "../redis/lease-redis-command";
import { MetricsService } from "../metrics/metrics.service";
import { JudgePolicyService } from "../settings/judge-policy.service";
import { SOCKET_IO_MAX_MESSAGE_SIZE } from "../socket-io.constants";

// A task sent to a judge client connection, under the lease with this fence.
interface JudgeTaskAssignment extends LeasedJudgeTask {
  finished?: boolean;
  cancelled?: boolean;
  aiProgress?: AiProgressWindow;
  waitForCleanupAck?: boolean;
  deliveredAt?: number;
  submissionWaitMs?: number;
  cleanupWatchdog?: ReturnType<typeof setTimeout>;
  // What it's judged with, recorded with its result
  judgeRuntimeId: number;
}

type LeaseClass = Pick<JudgeTaskPayload<unknown>, "type" | "priorityType"> & { submissionWaitMs?: number };

interface PendingRelease {
  fence: number;
  outcome:
    | JudgeJobAttemptOutcome.Disconnected
    | JudgeJobAttemptOutcome.Abandoned
    | JudgeJobAttemptOutcome.Incompatible
    | JudgeJobAttemptOutcome.NotPrepared;
}

interface JudgeClientState {
  socket: Socket;
  judgeClient: JudgeClientEntity;
  // As announced by the judge client; null for one that announces nothing (protocol version 1)
  capabilities: JudgeClientCapabilities;
  execution?: { at: number; snapshot: ExecutionSnapshot };
  // The record of the runtime it announced (protocol version 3), once recorded; null for none
  judgeRuntimeId: Promise<number>;
  // Tasks sent to this client, by task ID: until it acknowledges them, plus a grace time.
  // A client may only report progress for, and download files of, its own assigned tasks.
  assignedTasks: Map<string, JudgeTaskAssignment>;
  preparing: Map<JudgeJobLease, LeaseClass>;
  empty: Map<string, { version: number; until: number; waiting?: Promise<void> }>;
  capacity?: AbortController;
  submissionTurn?: ReturnType<typeof setTimeout>;
  // The chain ends when a successful lease counts against its actual class.
  claimFinished: Promise<void>;
  // A failed release still owns SQL capacity. Retry it before granting any other lease on this connection.
  pendingReleases: Map<string, PendingRelease>;
}

interface SubmissionProgressMessage {
  taskMeta: JudgeTaskMeta;
  progress: SubmissionProgress | AiExecutionProgress;
}

// If a judge client is disconnected temporarily (within 1 minute), don't report it with event reporter
const REDIS_KEY_JUDGE_CLIENT_TEMPORARILY_DISCONNENTED = "judge-client-temporarily-disconnected:%d";
const JUDGE_CLIENT_TEMPORARILY_DISCONNENTED_MAX_TIME = 60;

const REDIS_LOCK_JUDGE_CLIENT_CONNECT_DISCONNECT = "judge-client-connect-disconnect:%d";

const REDIS_CHANNEL_CANCEL_TASK = "cancel-task";

// Judge clients send a task's result before acknowledging the task. Older ones (without progress acknowledgement)
// may send it a moment after, so an acknowledged task stays assigned to its client for a short while. A lease still
// held after that ended without a result, and its job is queued again.
const ACKNOWLEDGED_TASK_GRACE_TIME = 10 * 1000;

// The worker sent its terminal report. Allow five minutes to unlink
// local scratch files, well beyond the worker's two-minute result timeout.
const AI_CLEANUP_TIMEOUT = 5 * 60 * 1000;

const MAX_FILES_PER_REQUEST = 10000;

const CONSUME_TASK_RETRY_DELAY = 1000;

// Socket.IO disconnects clients during Nest shutdown, after the lock service has stopped.
function logJudgeLockFailure(message: string, error: unknown): void {
  if (!LockLeaseLostError.isShutdown(error)) logger.error(`${message}: ${error}`);
}

// Sent as the third argument of "ready"; judge clients that predate it ignore it (see apps/judge/src/rpc.ts).
// progressAck: a "progress" message is acknowledged once processed (for a final result: stored).
const SERVER_CAPABILITIES = {
  progressAck: true,
  executionScheduling: 1
};

// Judge clients older than protocol version 2 announce nothing and are sent only submissions.
const LEGACY_TASK_TYPES = [JudgeTaskType.Submission];

const MAX_UPLOADS_PER_REQUEST = 20000;

function backgroundLimit(capabilities: JudgeClientCapabilities): number {
  return Math.max(
    1,
    Math.min(capabilities.aiExecutionSlots || 1, capabilities.consumerThreads - 1, capabilities.executionSlots - 1)
  );
}

// A judge must advertise the required AI protocol, capabilities, quality policy and receipt version before it can
// take an AI task. Its AI slots are capped to reserve at least one task thread for other work.
export function aiExecutionLimit(capabilities: JudgeClientCapabilities): number {
  if (!capabilities || capabilities.consumerThreads < 2) return 0;
  if (
    !(capabilities.protocolVersion >= AI_EXECUTION_PROTOCOL_VERSION) ||
    !currentRunnerCapabilities(capabilities.aiCapabilities) ||
    !capabilities.aiQualityPolicyVersions?.includes(AI_QUALITY_POLICY_VERSION) ||
    !capabilities.aiReceiptVersions?.includes(AI_RECEIPT_VERSION)
  )
    return 0;
  return backgroundLimit(capabilities);
}

const isCount = (value: unknown, maximum: number) =>
  Number.isSafeInteger(value) && (value as number) >= 0 && (value as number) <= maximum;

// The announced capabilities, or null if they aren't valid. An invalid runtime is left out.
function parseCapabilities(value: unknown): JudgeClientCapabilities {
  const capabilities = value as JudgeClientCapabilities;
  const runtime = capabilities && typeof capabilities === "object" ? parseJudgeRuntime(capabilities.runtime) : null;
  const architectures =
    capabilities && typeof capabilities === "object" ? parseArchitectures(capabilities.architectures) : undefined;
  const taskTypes = Object.values(JudgeTaskType) as unknown[];
  if (
    !capabilities ||
    typeof capabilities !== "object" ||
    !isCount(capabilities.protocolVersion, 1000) ||
    capabilities.protocolVersion < 2 ||
    !Array.isArray(capabilities.taskTypes) ||
    capabilities.taskTypes.length > 100 ||
    !isCount(capabilities.consumerThreads, 1024) ||
    !isCount(capabilities.executionSlots, 1024) ||
    !isCount(capabilities.memoryBudget, 1024 * 1024 * 1024) ||
    !isCount(capabilities.aiExecutionSlots, 1024)
  )
    return null;
  return {
    protocolVersion: capabilities.protocolVersion,
    ...(capabilities.protocolVersion >= 9 &&
      capabilities.executionScheduling === 1 && { executionScheduling: 1 as const }),
    ...(capabilities.protocolVersion >= AI_EXECUTION_PROTOCOL_VERSION &&
      capabilities.aiCleanupAck === 1 && { aiCleanupAck: 1 as const }),
    ...(capabilities.exactSubmissionScoring === true && { exactSubmissionScoring: true as const }),
    ...(currentRunnerCapabilities(capabilities.aiCapabilities) ? { aiCapabilities: capabilities.aiCapabilities } : {}),
    ...(Array.isArray(capabilities.aiQualityPolicyVersions)
      ? { aiQualityPolicyVersions: capabilities.aiQualityPolicyVersions.filter(v => isCount(v, 1000)).slice(0, 32) }
      : {}),
    ...(Array.isArray(capabilities.aiReceiptVersions)
      ? { aiReceiptVersions: capabilities.aiReceiptVersions.filter(v => isCount(v, 1000)).slice(0, 32) }
      : {}),
    // Unknown types are newer than this backend
    taskTypes: [...new Set(capabilities.taskTypes.filter(type => taskTypes.includes(type)))],
    consumerThreads: capabilities.consumerThreads,
    executionSlots: capabilities.executionSlots,
    memoryBudget: capabilities.memoryBudget,
    aiExecutionSlots: capabilities.aiExecutionSlots,
    ...(runtime ? { runtime } : {}),
    ...(architectures ? { architectures } : {})
  };
}

function isJudgeTaskMeta(value: unknown): value is JudgeTaskMeta {
  const taskMeta = value as JudgeTaskMeta;
  return (
    !!taskMeta &&
    typeof taskMeta.taskId === "string" &&
    (Object.values(JudgeTaskType) as unknown[]).includes(taskMeta.type)
  );
}

@WebSocketGateway({
  maxHttpBufferSize: SOCKET_IO_MAX_MESSAGE_SIZE,
  namespace: "judge",
  path: "/api/socket",
  transports: ["websocket"],
  parser: SocketIOParser
})
export class JudgeGateway implements OnGatewayConnection, OnGatewayDisconnect, OnModuleInit, OnModuleDestroy {
  @WebSocketServer()
  private server: Server;

  private mapSessionIdToJudgeClient: Map<string, JudgeClientState> = new Map();

  private mapTaskIdToSocket: Map<string, Socket> = new Map();

  private redis: Redis;

  // To subscribe the "cancel task" event
  private redisForSubscribe: Redis;

  private leaseRenewalTimer: ReturnType<typeof setInterval>;

  @Optional() @Inject(MetricsService) private readonly metricsService: MetricsService;

  @Optional() @Inject(JudgeRuntimeService) private readonly judgeRuntimeService: JudgeRuntimeService;

  @Optional() @Inject(JudgePolicyService) private readonly judgePolicyService: JudgePolicyService;

  constructor(
    private readonly judgeClientService: JudgeClientService,
    private readonly judgeQueueService: JudgeQueueService,
    private readonly fileService: FileService,
    private readonly configService: ConfigService,
    @Inject(forwardRef(() => EventReportService))
    private readonly eventReportService: EventReportService,
    private readonly redisService: RedisService,
    private readonly lockService: LockService
  ) {
    this.redis = this.redisService.getClient();

    this.redisForSubscribe = this.redisService.getClient();

    this.redisForSubscribe.on("message", (channel: string, message: string) => {
      if (channel === REDIS_CHANNEL_JUDGE_CLIENT_CHANGED)
        this.onJudgeClientChanged(message).catch(e => logger.error(`Failed to apply a judge client change: ${e}`));
      else this.onCancelTask(message);
    });
    this.redisForSubscribe.subscribe(REDIS_CHANNEL_CANCEL_TASK, REDIS_CHANNEL_JUDGE_CLIENT_CHANGED);
  }

  onModuleInit(): void {
    if (this.metricsService)
      registerExecutionMetrics(this.metricsService, () => this.mapSessionIdToJudgeClient.values());
    // Judge clients connected to this process
    this.metricsService?.gauge("libreoj_judge_clients", ["state"], gauge => {
      const states = [...this.mapSessionIdToJudgeClient.values()];
      gauge.set({ state: "accepting" }, states.filter(state => !state.judgeClient.draining).length);
      gauge.set({ state: "draining" }, states.filter(state => state.judgeClient.draining).length);
    });
    this.leaseRenewalTimer = setInterval(() => {
      this.renewLeases().catch(e => logger.error(`Failed to renew judge task leases: ${e}`));
      const connected = [...this.mapSessionIdToJudgeClient.values()].filter(state => state.socket.connected);
      // Diagnostics are best effort; a Redis outage must not hold up the database lease renewal.
      this.judgeClientService
        .noteConnected(connected.map(state => ({ id: state.judgeClient.id, sessionId: state.socket.id })))
        .catch(() => {
          // Leave the last known time available. The next sampling tick retries.
        });
    }, LEASE_RENEW_INTERVAL);
    this.leaseRenewalTimer.unref();
  }

  onModuleDestroy(): void {
    clearInterval(this.leaseRenewalTimer);
  }

  // Preparation can take longer than a lease, for example during a storage outage.
  private async renewLeases(): Promise<void> {
    const leases = [...this.mapSessionIdToJudgeClient].flatMap(([connectionId, state]) => [
      ...[...state.assignedTasks].map(([taskId, { fence }]) => ({ taskId, connectionId, fence })),
      ...[...state.preparing.keys()].map(({ job, fence }) => ({ taskId: job.taskId, connectionId, fence }))
    ]);
    await this.judgeQueueService.renewLeases(leases);
  }

  async availableAiCapabilities(): Promise<AiRunnerCapabilities[]> {
    const states = await this.judgeClientService.fleetStates();
    return states
      .filter(
        s =>
          s.online &&
          s.revoked === false &&
          s.capabilities?.taskTypes.includes(JudgeTaskType.AiExecution) &&
          aiExecutionLimit(s.capabilities) > 0
      )
      .map(s => s.capabilities.aiCapabilities);
  }

  // The resource transaction has already ended the lease. Notify connected workers after commit.
  async notifyCancellation(taskId: string): Promise<void> {
    assertLockLeasesHeld();
    try {
      await writeWithLockLeases(this.redis, "publish", REDIS_CHANNEL_CANCEL_TASK, taskId);
    } catch (e) {
      if (e instanceof LockLeaseLostError) throw e;
      logger.error(`Failed to announce cancellation of judge task ${taskId}: ${e}`);
    }
  }

  // Cleanup may encounter a retired task whose old backend never canceled its job.
  async cancelTask(taskId: string, retryOnFailure = false): Promise<void> {
    assertLockLeasesHeld();
    try {
      await this.judgeQueueService.cancel(taskId);
      await writeWithLockLeases(this.redis, "publish", REDIS_CHANNEL_CANCEL_TASK, taskId);
    } catch (e) {
      if (retryOnFailure || e instanceof LockLeaseLostError) throw e;
      logger.error(`Failed to cancel judge task ${taskId}: ${e}`);
    }
  }

  // A revoked judge client (its key was reset, or it was deleted) is disconnected at once, in every backend process;
  // its unfinished tasks are queued again. A drained or resumed one gets its new state.
  async onJudgeClientChanged(message: string): Promise<void> {
    let change: JudgeClientChange;
    try {
      change = JSON.parse(message);
    } catch {
      return;
    }
    const states = [...this.mapSessionIdToJudgeClient.values()].filter(state => state.judgeClient.id === change.id);
    if (states.length === 0) return;
    const judgeClient = change.revoked ? null : await this.judgeClientService.findJudgeClientById(change.id);
    for (const state of states) {
      if (!judgeClient) {
        logger.log(`Disconnecting judge client ${state.socket.id} (${state.judgeClient.name}): its key was revoked`);
        state.socket.disconnect(true);
      } else {
        state.judgeClient = judgeClient;
        logger.log(
          `Judge client ${state.socket.id} (${judgeClient.name}) ${judgeClient.draining ? "drains" : "resumes"}`
        );
      }
    }
    if (judgeClient && !judgeClient.draining) this.judgeQueueService.notifyJobsAvailable();
  }

  onCancelTask(taskId: string): void {
    const client = this.mapTaskIdToSocket.get(taskId);
    if (!client) return;

    const current = this.mapSessionIdToJudgeClient.get(client.id)?.assignedTasks.get(taskId);
    if (current?.task.type === JudgeTaskType.AiExecution) {
      current.cancelled = true;
      current.aiProgress?.cancel();
    }
    client.emit("cancel", taskId);
  }

  private async checkConnection(client: Socket): Promise<boolean> {
    if (!client.connected) return false;

    const state = this.mapSessionIdToJudgeClient.get(client.id);
    if (!state) return false;
    if (!(await this.judgeClientService.checkJudgeClientSession(state.judgeClient, client.id))) {
      client.disconnect(true);
      return false;
    }
    return client.connected && this.mapSessionIdToJudgeClient.get(client.id) === state;
  }

  async handleConnection(client: Socket): Promise<void> {
    const key = (client.handshake.query.key as string).split(" ").pop();
    const judgeClient = await this.judgeClientService.findJudgeClientByKey(key);

    if (!judgeClient) {
      logger.verbose(`Client ${client.id} connected with invalid key`);
      client.emit("authenticationFailed");
      // Delay the disconnection to make the authenticationFailed event able to be sent to the client
      setImmediate(() => client.disconnect(true));
      return;
    }

    // Maybe the socket "disconnect" event is emitted before the query finished
    if (!client.connected) return;

    try {
      await this.lockService.lock(REDIS_LOCK_JUDGE_CLIENT_CONNECT_DISCONNECT.format(judgeClient.id), async () => {
        await this.judgeClientService.setJudgeClientOnlineSessionId(judgeClient, client.id);
        // What it leased through an earlier connection ended with it (e.g. this backend restarted meanwhile)
        await this.judgeQueueService.releaseEarlierLeases(judgeClient.id, client.id);
        if (!client.connected) {
          await this.judgeClientService.disconnectJudgeClient(judgeClient);
          return;
        }

        assertLockLeasesHeld();
        this.mapSessionIdToJudgeClient.set(client.id, {
          socket: client,
          judgeClient,
          capabilities: null,
          judgeRuntimeId: Promise.resolve(null),
          assignedTasks: new Map(),
          claimFinished: Promise.resolve(),
          preparing: new Map(),
          empty: new Map(),
          pendingReleases: new Map()
        });
      });
    } catch (error) {
      // Nest's connection lifecycle hooks have no request awaiting their rejection.
      logJudgeLockFailure(`Failed to initialize judge client ${judgeClient.id}`, error);
      this.mapSessionIdToJudgeClient.delete(client.id);
      client.disconnect(true);
      await this.judgeClientService
        .forgetDisconnectedSession(judgeClient, client.id)
        .catch(e => logger.error(`Failed to clear disconnected judge session: ${e}`));
      return;
    }

    if (!client.connected) {
      return;
    }

    // Now we are ready for consuming task
    client.emit("ready", judgeClient.name, this.configService.config.judge, SERVER_CAPABILITIES);

    const message = `Judge client ${client.id} (${judgeClient.name}) connected from ${proxyAddr(
      client.request,
      this.configService.config.server.trustProxy
    )}.`;
    logger.log(message);
    const reconnect = await this.redis
      .del(REDIS_KEY_JUDGE_CLIENT_TEMPORARILY_DISCONNENTED.format(judgeClient.id))
      .catch(e => {
        logger.error(`Failed to read judge reconnect status: ${e}`);
        return null;
      });
    if (reconnect === 0) {
      // If the judge client is NOT temporarily disconnected, report it with event-reporter
      this.eventReportService.report({
        type: EventReportType.Success,
        message
      });
    }
  }

  async handleDisconnect(client: Socket): Promise<void> {
    const state = this.mapSessionIdToJudgeClient.get(client.id);
    if (!state) {
      logger.log(`Judge client ${client.id} disconnected before initialized, ignoring`);
      return; // Initialization has not been complated
    }

    const message = `Judge client ${client.id} (${state.judgeClient.name}) disconnected.`;
    logger.log(message);

    this.mapSessionIdToJudgeClient.delete(client.id);
    state.capacity?.abort();
    clearTimeout(state.submissionTurn);
    for (const assignment of state.assignedTasks.values()) {
      if (assignment.cleanupWatchdog) clearTimeout(assignment.cleanupWatchdog);
      assignment.aiProgress?.cancel();
    }

    // Another "connect" may be fired before the disconnect event
    // So directly call "disconnectJudgeClient" will disconnect the newly connected client
    try {
      await this.lockService.lock(REDIS_LOCK_JUDGE_CLIENT_CONNECT_DISCONNECT.format(state.judgeClient.id), async () => {
        // Ensure if this session holds the client
        if (await this.judgeClientService.checkJudgeClientSession(state.judgeClient, client.id))
          await this.judgeClientService.disconnectJudgeClient(state.judgeClient);
      });
    } catch (error) {
      logJudgeLockFailure(`Failed to clear judge client ${state.judgeClient.id} under its lock`, error);
      await this.judgeClientService
        .forgetDisconnectedSession(state.judgeClient, client.id)
        .catch(e => logger.error(`Failed to clear disconnected judge session: ${e}`));
    }

    if (state.assignedTasks.size !== 0) {
      logger.log(
        `Releasing ${state.assignedTasks.size} tasks of judge client ${client.id} (${state.judgeClient.name}).`
      );
      // Queue unfinished tasks again (a finished task's lease is no longer current, so it's left alone)
      await Promise.all(
        Array.from(state.assignedTasks.values()).map(async ({ task, fence }) => {
          if (this.mapTaskIdToSocket.get(task.taskId) === client) this.mapTaskIdToSocket.delete(task.taskId);
          try {
            await this.judgeQueueService.release(task.taskId, fence, client.id, JudgeJobAttemptOutcome.Disconnected);
          } catch (e) {
            // The lease is no longer renewed, so it expires and is reclaimed
            logJudgeLockFailure(`Failed to release judge task ${task.taskId}`, e);
          }
        })
      );
      state.assignedTasks.clear();
    }

    // Report event
    await this.redis
      .setex(
        REDIS_KEY_JUDGE_CLIENT_TEMPORARILY_DISCONNENTED.format(state.judgeClient.id),
        JUDGE_CLIENT_TEMPORARILY_DISCONNENTED_MAX_TIME,
        "1"
      )
      .catch(e => logger.error(`Failed to record judge disconnect status: ${e}`));
    setTimeout(() => {
      this.judgeClientService
        .isJudgeClientOnline(state.judgeClient)
        .then(online =>
          online ? undefined : this.eventReportService.report({ type: EventReportType.Warning, message })
        )
        .catch(e => logger.error(`Failed to check disconnected judge client: ${e}`));
    }, JUDGE_CLIENT_TEMPORARILY_DISCONNENTED_MAX_TIME * 1000).unref();
  }

  @SubscribeMessage("systemInfo")
  async onSystemInfo(
    @ConnectedSocket() client: Socket,
    @MessageBody() systemInfo: JudgeClientSystemInfo
  ): Promise<void> {
    const state = this.mapSessionIdToJudgeClient.get(client.id);
    if (!state) {
      logger.warn(`"systemInfo" emitted from an unknown client ${client.id}, ignoring`);
      return;
    }

    await this.judgeClientService.updateJudgeClientSystemInfo(state.judgeClient, systemInfo);
  }

  @SubscribeMessage("executionStatus")
  onExecutionStatus(@ConnectedSocket() client: Socket, @MessageBody() message: unknown): void {
    const state = this.mapSessionIdToJudgeClient.get(client.id);
    if (state?.capabilities?.executionScheduling !== 1) return;
    const snapshot = parseExecutionSnapshot(message);
    if (snapshot) state.execution = { at: Date.now(), snapshot };
  }

  @SubscribeMessage("capabilities")
  async onCapabilities(@ConnectedSocket() client: Socket, @MessageBody() message: unknown): Promise<void> {
    const state = this.mapSessionIdToJudgeClient.get(client.id);
    if (!state) {
      logger.warn(`"capabilities" emitted from an unknown client ${client.id}, ignoring`);
      return;
    }
    const capabilities = parseCapabilities(message);
    if (!capabilities) {
      logger.warn(`Invalid "capabilities" from judge client ${client.id} (${state.judgeClient.name}), ignoring`);
      return;
    }
    // Each parsed object identifies a new capability generation, even after a change back.
    state.capabilities = capabilities;
    state.empty.clear();
    state.capacity?.abort();
    state.execution = undefined;
    // Before anything is awaited, so that the tasks this connection is sent next are recorded with it
    state.judgeRuntimeId = capabilities.runtime
      ? this.recordRuntime(state, capabilities.runtime)
      : Promise.resolve(null);
    logger.log(
      `Judge client ${client.id} (${state.judgeClient.name}) judges ${capabilities.taskTypes.join(", ")} (protocol ${
        capabilities.protocolVersion
      })`
    );
    await this.judgeClientService.updateJudgeClientCapabilities(state.judgeClient, capabilities, client.id);
    await state.judgeRuntimeId;
  }

  private async recordRuntime(state: JudgeClientState, runtime: JudgeClientCapabilities["runtime"]): Promise<number> {
    if (!this.judgeRuntimeService) return null;
    try {
      return await this.judgeRuntimeService.record(state.judgeClient.id, runtime);
    } catch (e) {
      // Its results are then recorded without their runtime
      logger.error(`Failed to record the runtime of judge client ${state.socket.id} (${state.judgeClient.name}): ${e}`);
      return null;
    }
  }

  @SubscribeMessage("requestFiles")
  async onRequestFiles(@ConnectedSocket() client: Socket, @MessageBody() fileUuids: string[]): Promise<string[]> {
    const state = this.mapSessionIdToJudgeClient.get(client.id);
    if (!state) {
      logger.warn(`"requestFiles" emitted from an unknown client ${client.id}, ignoring`);
      return [];
    }

    if (
      !Array.isArray(fileUuids) ||
      fileUuids.length > MAX_FILES_PER_REQUEST ||
      !fileUuids.every(fileUuid => typeof fileUuid === "string")
    ) {
      logger.warn(`Invalid "requestFiles" from judge client ${client.id} (${state.judgeClient.name}), ignoring`);
      return [];
    }

    const allowedFileUuids = new Set<string>();
    state.assignedTasks.forEach(({ task }) => collectTaskFileUuids(task, allowedFileUuids));
    const deniedCount = fileUuids.filter(fileUuid => !allowedFileUuids.has(fileUuid)).length;
    if (deniedCount > 0) {
      logger.warn(
        `Judge client ${client.id} (${state.judgeClient.name}) requested ${deniedCount} files not referenced by its assigned tasks, refusing`
      );
      return [];
    }

    logger.log(`Judge client ${client.id} (${state.judgeClient.name}) requested ${fileUuids.length} files`);
    return await Promise.all(
      fileUuids.map(
        async fileUuid =>
          await this.fileService.signDownloadLink({
            uuid: fileUuid,
            downloadFilename: null,
            expiresSeconds: JUDGE_FILE_DOWNLOAD_EXPIRE_TIME,
            signFor: MinioSignFor.Judge
          })
      )
    );
  }

  @SubscribeMessage("requestUploads")
  async onRequestUploads(
    @ConnectedSocket() client: Socket,
    @MessageBody() request: JudgeUploadRequest
  ): Promise<JudgeUploadTarget[]> {
    const state = this.mapSessionIdToJudgeClient.get(client.id);
    if (!state) {
      logger.warn(`"requestUploads" emitted from an unknown client ${client.id}, ignoring`);
      return [];
    }
    const assignment = typeof request?.taskId === "string" ? state.assignedTasks.get(request.taskId) : null;
    if (
      !assignment ||
      !Array.isArray(request.files) ||
      request.files.length > MAX_UPLOADS_PER_REQUEST ||
      !request.files.every(file => file && typeof file.name === "string" && Number.isSafeInteger(file.size))
    ) {
      logger.warn(`Invalid "requestUploads" from judge client ${client.id} (${state.judgeClient.name}), refusing`);
      return [];
    }
    try {
      return await this.judgeQueueService.signTaskUploads(
        { taskId: assignment.task.taskId, type: assignment.task.type },
        request.files.map(({ name, size }) => ({ name, size })),
        request.evidence === true
      );
    } catch (e) {
      logger.error(`Failed to sign uploads of judge task ${assignment.task.taskId}: ${e}`);
      return [];
    }
  }

  // The architectures other judge clients build that this one doesn't: the tasks that need them wait for those. With
  // none, it's sent them too, and they end with a compilation error that says why.
  private async skippedArchitectures(state: JudgeClientState): Promise<string[]> {
    const own = judgeClientArchitectures(state.capabilities);
    if (C_ARCHITECTURES.every(architecture => own.includes(architecture))) return [];
    const fleet = await this.judgeClientService.getFleetArchitectures();
    return fleet.filter(architecture => !own.includes(architecture));
  }

  /**
   * While a contest is running, a judge machine keeps the policy's number of task threads for its submissions: once
   * its other tasks fill the rest, a thread asking for a task gets only those. It needs more threads than it keeps.
   */
  private async claimOptions(state: JudgeClientState, active: LeaseClass[]): Promise<JudgeClaimOptions> {
    const skipRequirements = await this.skippedArchitectures(state);
    if (aiExecutionLimit(state.capabilities) > 0)
      skipRequirements.push(...skippedAiRequirements(state.capabilities.aiCapabilities));
    else if (
      state.capabilities?.taskTypes?.includes(JudgeTaskType.SelfEvalPrepare) &&
      state.capabilities.aiCapabilities?.datasetSeeds !== 1
    )
      skipRequirements.push(seededPreparation);
    if (
      (state.capabilities?.taskTypes ?? LEGACY_TASK_TYPES).includes(JudgeTaskType.Submission) &&
      state.capabilities?.aiCapabilities?.linkedCpp !== 1 &&
      !skipRequirements.includes(linkedSubmission)
    )
      skipRequirements.push(linkedSubmission);
    const threads = state.capabilities?.consumerThreads ?? 0;
    const background =
      active.filter(task => judgeWorkClass(task) === "background").length + (state.submissionTurn ? 1 : 0);
    const limits = {
      ...(skipRequirements.length ? { skipRequirements } : {}),
      ...(threads > 1 && background >= backgroundLimit(state.capabilities) ? { excludeBackground: true } : {})
    };
    if (!this.judgePolicyService) return limits;
    const policy = await this.judgePolicyService.current();
    const reserved = policy.contestReservedThreads;
    const otherTasks = active.filter(task => judgeWorkClass(task) !== "live_contest").length;
    return {
      ...limits,
      liveContestOnly:
        reserved > 0 &&
        threads > reserved &&
        otherTasks >= threads - reserved &&
        (await this.judgeQueueService.liveContestRunning()),
      agingSeconds: policy.agingMinutes * 60
    };
  }

  private async releaseForClient(
    client: Socket,
    state: JudgeClientState,
    taskId: string,
    release: PendingRelease
  ): Promise<void> {
    if (state.pendingReleases.get(taskId)?.fence > release.fence) return;
    state.pendingReleases.set(taskId, release);
    await this.judgeQueueService.release(taskId, release.fence, client.id, release.outcome);
    if (state.pendingReleases.get(taskId) === release) state.pendingReleases.delete(taskId);
  }

  private async tryAssign(
    client: Socket,
    state: JudgeClientState,
    threadId: number,
    lease: JudgeJobLease,
    capabilities: JudgeClientCapabilities
  ): Promise<boolean> {
    const { job, fence, owner } = lease;
    const work: LeaseClass = { type: job.type, priorityType: judgeTaskPriorityTypeOf(job.priority) };
    const kind = judgeWorkClass(work);
    // Both timestamps come from the queue's clock, before preparation.
    if (capabilities?.aiCleanupAck === 1 && (kind === "ordinary" || kind === "live_contest"))
      work.submissionWaitMs = +job.selectedAt - +job.availableAt;
    state.preparing.set(lease, work);
    let assignment: JudgeTaskAssignment;
    let release = true;
    try {
      if (capabilities !== state.capabilities) return false;
      const ready = await this.judgeQueueService.prepare(lease);
      if (!ready) {
        release = false;
        return false;
      }
      const { task } = ready;
      let payload: JudgeTaskPayload<unknown> = task;
      if (task.type === JudgeTaskType.Submission && !state.capabilities?.exactSubmissionScoring) {
        // Change only the provisional arithmetic on the wire. Keep the assigned
        // judge info intact for scoring, acknowledgements and recovery.
        const { judgeInfo } = (task.extraInfo ?? {}) as { judgeInfo?: { subtasks?: ScoringSubtask[] } };
        if (judgeInfo?.subtasks?.length) {
          const subtasks = legacyExecutionGroups(judgeInfo.subtasks);
          payload = { ...task, extraInfo: { ...task.extraInfo, judgeInfo: { ...judgeInfo, subtasks } } };
        }
      }
      if (!(await this.checkConnection(client)) || !(await this.judgeQueueService.ownsLease(lease))) return false;
      if (
        !client.connected ||
        this.mapSessionIdToJudgeClient.get(client.id) !== state ||
        state.judgeClient.draining ||
        capabilities !== state.capabilities ||
        state.assignedTasks.get(task.taskId)?.fence > fence
      )
        return false;
      assignment = {
        ...ready,
        judgeRuntimeId: owner.judgeRuntimeId,
        submissionWaitMs: work.submissionWaitMs,
        // Pin the worker's promise at assignment, even across later announcements.
        ...(task.type === JudgeTaskType.AiExecution &&
          capabilities?.aiCleanupAck === 1 && { waitForCleanupAck: true, deliveredAt: performance.now() })
      };
      const previousWatchdog = state.assignedTasks.get(task.taskId)?.cleanupWatchdog;
      if (previousWatchdog) clearTimeout(previousWatchdog);
      state.assignedTasks.set(task.taskId, assignment);
      this.mapTaskIdToSocket.set(task.taskId, client);
      client.emit("task", threadId, payload, () => this.onTaskAcknowledged(client, state, assignment));
      release = false;
      assignment.observation?.delivered?.();
      return true;
    } finally {
      try {
        if (release) {
          if (assignment && state.assignedTasks.get(job.taskId) === assignment) {
            state.assignedTasks.delete(job.taskId);
            if (this.mapTaskIdToSocket.get(job.taskId) === client) this.mapTaskIdToSocket.delete(job.taskId);
          }
          await this.releaseForClient(client, state, job.taskId, {
            fence,
            outcome:
              capabilities === state.capabilities
                ? JudgeJobAttemptOutcome.Disconnected
                : JudgeJobAttemptOutcome.Incompatible
          });
        }
      } finally {
        state.preparing.delete(lease);
        if (!assignment || release) state.capacity?.abort();
      }
    }
  }

  @SubscribeMessage("consumeTask")
  async onConsumeTask(@ConnectedSocket() client: Socket, @MessageBody() threadId: number): Promise<void> {
    const state = this.mapSessionIdToJudgeClient.get(client.id);
    if (!state) {
      logger.warn(`"consumeTask" emitted from an unknown client ${client.id}, ignoring`);
      return;
    }

    /* eslint-disable no-await-in-loop */
    for (;;) {
      const previous = state.claimFinished;
      let next: () => void;
      state.claimFinished = new Promise(resolve => {
        next = resolve;
      });
      await previous;
      try {
        if (!client.connected || this.mapSessionIdToJudgeClient.get(client.id) !== state) return;
        if (!state.capacity || state.capacity.signal.aborted) state.capacity = new AbortController();
        const { signal } = state.capacity;
        const { capabilities } = state;
        for (const [id, release] of state.pendingReleases) await this.releaseForClient(client, state, id, release);
        const active = [
          ...[...state.assignedTasks.values()].filter(a => !a.finished).map(a => a.task),
          ...state.preparing.values()
        ];
        const options =
          !state.judgeClient.draining && (!capabilities || active.length < capabilities.consumerThreads)
            ? await this.claimOptions(state, active)
            : null;
        const types =
          options &&
          (capabilities?.taskTypes ?? LEGACY_TASK_TYPES).filter(
            type =>
              type !== JudgeTaskType.AiExecution ||
              (!options.liveContestOnly && !options.excludeBackground && aiExecutionLimit(capabilities) > 0)
          );
        if (signal.aborted) continue;
        const queue = this.judgeQueueService;
        const key = JSON.stringify([types, options]);
        let empty = state.empty.get(key);
        if (!empty || empty.version !== queue.availabilityVersion || empty.until <= Date.now()) {
          const judgeRuntimeId = options && (await state.judgeRuntimeId);
          if (options && !(await this.checkConnection(client))) return;
          if (signal.aborted) continue;
          const version = queue.availabilityVersion;
          if (options) {
            const lease = await queue.select(
              { connectionId: client.id, judgeClientId: state.judgeClient.id, judgeRuntimeId },
              types,
              options,
              (taskId, fence) =>
                state.pendingReleases.set(taskId, { fence, outcome: JudgeJobAttemptOutcome.NotPrepared })
            );
            if (lease) {
              // tryAssign counts the lease before its first await. Legacy clients
              // report no capacity, so serialize their preparation too.
              const assigned = this.tryAssign(client, state, threadId, lease, capabilities);
              if (capabilities) next();
              if (await assigned) return;
              continue;
            }
          }
          empty = { version, until: nextJudgePoll() };
          state.empty.set(key, empty);
        }
        // A capacity change can wake several consumers without changing what they
        // can take. Keep the original expiry when they find the same miss.
        const miss = empty;
        miss.waiting ??= queue.waitForJobs(miss.version, signal, miss.until).finally(() => {
          miss.waiting = null;
          if (!signal.aborted && state.empty.get(key) === miss) state.empty.delete(key);
        });
        next();
        await miss.waiting;
      } catch (e) {
        if (!client.connected || this.mapSessionIdToJudgeClient.get(client.id) !== state) throw e;
        logger.error(`Failed to consume judge queue for client ${client.id} (${state.judgeClient.name}): ${e}`);
        next();
        await new Promise(resolve => setTimeout(resolve, CONSUME_TASK_RETRY_DELAY));
      } finally {
        next();
      }
    }
    /* eslint-enable no-await-in-loop */
  }

  private onTaskAcknowledged(client: Socket, state: JudgeClientState, assignment: JudgeTaskAssignment): void {
    const { task, fence } = assignment;
    if (state.assignedTasks.get(task.taskId) !== assignment) return;
    logger.verbose(
      `Judge client ${client.id} (${state.judgeClient.name}) acknowledged task { taskId: ${task.taskId}, type: ${task.type} }`
    );
    if (assignment.cleanupWatchdog) clearTimeout(assignment.cleanupWatchdog);
    if (task.type === JudgeTaskType.AiExecution && (!assignment.finished || assignment.cancelled))
      this.judgeQueueService
        .acknowledgeStopped(task.taskId, fence, client.id)
        .catch(() => logger.warn(`Failed to record stop of judge task ${task.taskId}`));
    // AI work and cancellations release their consumer here. Keep the
    // assignment through the grace period for late progress from old clients.
    if (!assignment.finished) {
      assignment.finished = true;
      // A long assignment can leave a stream of submissions one turn behind,
      // even though the queue briefly empties at each dispatch. Lend one
      // background slot for the delay of work still in flight. New arrivals
      // cannot extend it or consume the next background turn's allowance.
      if (assignment.waitForCleanupAck && !assignment.cancelled && client.connected && !state.submissionTurn) {
        let delay = 0;
        for (const current of state.assignedTasks.values())
          if (!current.finished && current.submissionWaitMs > delay) delay = current.submissionWaitMs;
        for (const current of state.preparing.values())
          if (current.submissionWaitMs > delay) delay = current.submissionWaitMs;
        // At most one second and a quarter of the preceding assignment's duration.
        const duration = Math.min(delay, 1000, (performance.now() - assignment.deliveredAt) / 4);
        if (duration >= 1) {
          state.submissionTurn = setTimeout(() => {
            state.submissionTurn = undefined;
            state.capacity?.abort();
          }, duration);
          state.submissionTurn.unref();
        }
      }
      state.capacity?.abort();
    }
    if (this.mapTaskIdToSocket.get(task.taskId) === client) this.mapTaskIdToSocket.delete(task.taskId);
    setTimeout(async () => {
      if (state.assignedTasks.get(task.taskId) !== assignment) return;
      assignment.aiProgress?.cancel();
      state.assignedTasks.delete(task.taskId);
      try {
        // A no-op once the result has been stored
        await this.releaseForClient(client, state, task.taskId, { fence, outcome: JudgeJobAttemptOutcome.Abandoned });
      } catch (e) {
        logJudgeLockFailure(`Failed to release judge task ${task.taskId}`, e);
      }
    }, ACKNOWLEDGED_TASK_GRACE_TIME).unref();
  }

  /**
   * The returned value is sent as the message's acknowledgement after the progress has been processed
   * (see `SERVER_CAPABILITIES.progressAck`). If processing throws, no acknowledgement is sent.
   */
  @SubscribeMessage("progress")
  async onProgress(
    @ConnectedSocket() client: Socket,
    @MessageBody() message: SubmissionProgressMessage
  ): Promise<boolean> {
    const state = this.mapSessionIdToJudgeClient.get(client.id);
    if (!state) {
      logger.warn(`"progress" emitted from an unknown client ${client.id}, ignoring`);
      return false;
    }

    if (!isJudgeTaskMeta(message?.taskMeta)) {
      logger.warn(`Invalid "progress" from judge client ${client.id} (${state.judgeClient.name}), ignoring`);
      return false;
    }

    const assignment = state.assignedTasks.get(message.taskMeta.taskId);
    if (!assignment || assignment.task.type !== message.taskMeta.type) {
      logger.warn(
        `Judge client ${client.id} (${state.judgeClient.name}) reported progress for task ${message.taskMeta.taskId} not assigned to it, ignoring`
      );
      return false;
    }

    const { taskId, type } = assignment.task;
    const lease = { fence: assignment.fence, connectionId: client.id, judgeRuntimeId: assignment.judgeRuntimeId };
    if (type === JudgeTaskType.AiExecution) {
      const value = message.progress as AiExecutionProgress;
      if (!value || typeof value !== "object" || Array.isArray(value)) return false;
      if (isFinalProgress(value) && value.finished !== true) return false;
      // Older workers can still send every case. Scope the buffer to this
      // assignment so a reconnect always starts with the new fence.
      assignment.aiProgress ??= new AiProgressWindow(async counter => {
        const current = () =>
          this.mapSessionIdToJudgeClient.get(client.id) === state && state.assignedTasks.get(taskId) === assignment;
        if (!current()) return false;
        const accepted = await this.judgeQueueService.onTaskProgress({ taskId, type }, lease, {
          finished: false,
          ...counter
        });
        if (!accepted && current()) client.emit("cancel", taskId);
        return accepted;
      });
      if (value.finished !== true) return await assignment.aiProgress.push(value);
    }
    try {
      if (type === JudgeTaskType.AiExecution) {
        // A worker can have spent resources even if the buffered progress or
        // fenced completion below has since been superseded by another lease.
        assignment.observation?.report?.(message.progress as AiExecutionProgress);
        if (!(await assignment.aiProgress.finish())) return false;
      }
      // Only the server's assignment contains the pinned settings, including the contest overlay.
      const notCanceled = await this.judgeQueueService.onTaskProgress(assignment.task, lease, message.progress);
      if (!assignment.waitForCleanupAck && !assignment.finished && isFinalProgress(message.progress)) {
        assignment.finished = true;
        state.capacity?.abort();
      }
      if (!notCanceled) {
        logger.log(`Emitting cancel event for task ${taskId} from judge client ${client.id}`);
        client.emit("cancel", taskId);
      }
      return notCanceled;
    } finally {
      // Interim AI counters return above. Even if cancellation prevented the
      // terminal write, the worker still has to finish cleanup and acknowledge.
      if (assignment.waitForCleanupAck && !assignment.cleanupWatchdog) {
        const current = () =>
          client.connected &&
          this.mapSessionIdToJudgeClient.get(client.id) === state &&
          state.assignedTasks.get(taskId) === assignment &&
          !assignment.finished;
        if (current())
          assignment.cleanupWatchdog = setTimeout(() => {
            if (!current()) return;
            logger.warn(`Disconnecting judge client ${client.id} after AI cleanup timed out for task ${taskId}`);
            client.disconnect(true);
          }, AI_CLEANUP_TIMEOUT).unref();
      }
    }
  }
}

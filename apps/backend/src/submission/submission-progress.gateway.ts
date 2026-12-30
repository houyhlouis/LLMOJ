import { Inject, forwardRef } from "@nestjs/common";
import { WebSocketGateway, WebSocketServer, OnGatewayConnection, OnGatewayDisconnect } from "@nestjs/websockets";

import { Namespace, Socket } from "socket.io"; // eslint-disable-line import/no-extraneous-dependencies
import jwt from "jsonwebtoken";
// With text diffs of long strings, as jsondiffpatch 0.4 made by default and the pages apply
import { diff } from "jsondiffpatch/with-text-diffs";
import SocketIOParser from "socket.io-msgpack-parser";

import { SubmissionStatus } from "@libreoj/judge-protocol";

import { SubmissionProgress, SubmissionProgressType } from "./submission-progress.interface";
import { canViewSubmissionEvidence, withoutTestData } from "./submission-redaction";
import { submissionDisplayProgress } from "./submission-display-progress";
import { SubmissionService } from "./submission.service";
import { SubmissionAccessService, SubmissionPermissionType } from "./submission-access.service";
import type { ProgressSubmission } from "./submission-progress-reader";
import type { ProgressAttempt } from "./submission-progress-snapshot";
import { SubmissionEventType } from "./submission-progress.service";

import { SubmissionEntity } from "./submission.entity";

import { SubmissionBasicMetaDto } from "./dto";

import { requestContext } from "../common/request-context";
import { AuthSessionService } from "../auth/auth-session.service";
import { SOCKET_IO_MAX_MESSAGE_SIZE } from "../socket-io.constants";
import { UserPrivilegeService, UserPrivilegeType } from "../user/user-privilege.service";
import { ProblemService } from "../problem/problem.service";
import { ProblemAccessService, ProblemPermissionType } from "../problem/problem-access.service";

import { MetricsService } from "../metrics/metrics.service";
import { ConfigService } from "../config/config.service";
import { logger } from "../logger";

export enum SubmissionProgressSubscriptionType {
  Meta,
  Detail,
  DetailWithoutTestData
}

export interface SubmissionProgressSubscription {
  type: SubmissionProgressSubscriptionType;
  submissionIds: number[];
  userId: number | null;
  sessionId: number | null;
  exp?: number;
}

interface SubmissionProgressMessage {
  // These properties exist if NOT finished
  // "progressMeta" always exists while "progressDetail" only exists when the client subscribes the detail
  // null if the task is still waiting in queue
  progressMeta?: {
    progressType: SubmissionProgressType;
    resultMeta?: SubmissionBasicMetaDto;
  };
  // status and score are not calculated to reduce server load
  progressDetail?: SubmissionProgress;
}

interface PendingDelivery {
  progress?: SubmissionProgress;
  attempt?: ProgressAttempt;
}

const kinds = [
  SubmissionProgressSubscriptionType.Meta,
  SubmissionProgressSubscriptionType.Detail,
  SubmissionProgressSubscriptionType.DetailWithoutTestData
];

@WebSocketGateway({
  maxHttpBufferSize: SOCKET_IO_MAX_MESSAGE_SIZE,
  namespace: "submission-progress",
  path: "/api/socket",
  transports: ["websocket"],
  parser: SocketIOParser
})
export class SubmissionProgressGateway implements OnGatewayConnection, OnGatewayDisconnect {
  @WebSocketServer()
  private server: Namespace;

  private secret: string;

  private clientSubscriptions = new Map<string, SubmissionProgressSubscription>();

  // Authorization is asynchronous. Keep a submission's events in their arrival order.
  private eventQueues = new Map<number, Promise<void>>();

  private pendingEvents = new Map<number, PendingDelivery>();
  private lastAttempts = new Map<string, Map<number, ProgressAttempt>>();
  private reconciliation: ReturnType<typeof setTimeout>;
  private nextRoom = 0;

  // We don't use Socket.IO rooms since we push message additionally
  // rooms: each set is created on first joins and deleted on last leaves
  private rooms: Map<string, Set<string>> = new Map();

  // clientJoinedRooms: each set is created and deleted on the client connects and disconnects
  private clientJoinedRooms: Map<string, Set<string>> = new Map();

  // This map of arraies is used to store the last message sent to each client,
  // to help us calculate the delta with jsondiffpatch
  // clientId => (submissionId => message)
  private clientLastMessages: Map<string, Map<number, SubmissionProgressMessage>> = new Map();

  constructor(
    private readonly configService: ConfigService,
    @Inject(forwardRef(() => SubmissionService))
    private readonly submissionService: SubmissionService,
    private readonly metricsService: MetricsService,
    @Inject(forwardRef(() => AuthSessionService))
    private readonly authSessionService: AuthSessionService,
    @Inject(forwardRef(() => UserPrivilegeService))
    private readonly userPrivilegeService: UserPrivilegeService,
    @Inject(forwardRef(() => ProblemService))
    private readonly problemService: ProblemService,
    @Inject(forwardRef(() => ProblemAccessService))
    private readonly problemAccess: ProblemAccessService,
    @Inject(forwardRef(() => SubmissionAccessService))
    private readonly submissionAccessService: SubmissionAccessService
  ) {
    // Use a different key with session secret to prevent someone attempt to use the session key
    // as subscription key
    this.secret = `${this.configService.config.security.sessionSecret}SubmissionProgress`;
  }

  private readonly metricCurrentClientCount = this.metricsService.gauge(
    "libreoj_submission_progress_current_client_count"
  );

  private readonly metricTotalClientConnected = this.metricsService.gauge(
    "libreoj_submission_progress_total_client_connected"
  );

  private readonly metricTotalMessageDelivered = this.metricsService.counter(
    "libreoj_submission_progress_total_message_delivered"
  );

  // Limit replay lifetime and bind the capability to the issuing account/session.
  // Current authorization is still checked before every message, including reconnects.
  encodeSubscription(subscription: SubmissionProgressSubscription): string {
    return jwt.sign(subscription, this.secret, {
      algorithm: "HS256",
      issuer: "libreoj:submission-progress",
      expiresIn: "24h"
    });
  }

  decodeSubscription(subscriptionKey: string): SubmissionProgressSubscription {
    try {
      const subscription = jwt.verify(subscriptionKey, this.secret, {
        algorithms: ["HS256"],
        issuer: "libreoj:submission-progress"
      }) as SubmissionProgressSubscription;
      const validId = (id: number) => Number.isSafeInteger(id) && id > 0;
      if (
        ![
          SubmissionProgressSubscriptionType.Meta,
          SubmissionProgressSubscriptionType.Detail,
          SubmissionProgressSubscriptionType.DetailWithoutTestData
        ].includes(subscription.type) ||
        !Array.isArray(subscription.submissionIds) ||
        !subscription.submissionIds.length ||
        !subscription.submissionIds.every(validId) ||
        !Number.isFinite(subscription.exp) ||
        !(
          (subscription.userId === null && subscription.sessionId === null) ||
          (validId(subscription.userId) && validId(subscription.sessionId))
        )
      )
        return null;
      return subscription;
    } catch (e) {
      logger.log("Invalid submission progress subscription key");
      return null;
    }
  }

  /**
   * Checks the subscription's session and site-wide permissions once, and returns the check for one submission:
   * a connection authorizes all of its submissions with one session lookup.
   */
  private async authorize(
    subscription: SubmissionProgressSubscription
  ): Promise<(submission: SubmissionEntity) => Promise<boolean>> {
    const denied = async () => false;
    if (subscription.exp * 1000 <= Date.now()) return denied;
    const user =
      subscription.userId === null
        ? null
        : await this.authSessionService.accessSessionById(subscription.userId, subscription.sessionId);
    if (subscription.userId !== null && !user) return denied;
    if (
      !(await this.userPrivilegeService.userHasPrivilege(user, UserPrivilegeType.ViewSite)) ||
      !(await this.userPrivilegeService.userHasPrivilege(user, UserPrivilegeType.ViewSubmission))
    )
      return denied;
    let managesProblems: Promise<boolean>;
    const teams = new Map<string, Promise<boolean>>();
    const evidence = new Map<number, Promise<boolean>>();
    const views = new Map<number, Promise<boolean>>();
    return async submission => {
      if (!submission) return false;
      const resource = submission.contestId ? `c${submission.contestId}` : `p${submission.problemId}`;
      if (!teams.has(resource))
        teams.set(resource, this.submissionAccessService.userHasTeamResourceAccess(user, submission));
      if (!(await teams.get(resource))) return false;
      // Disconnect a formerly detailed stream. A deletion delta would repeat the previous private data.
      const problem =
        subscription.type === SubmissionProgressSubscriptionType.Detail ? await submission.problem : undefined;
      if (problem) {
        if (!evidence.has(problem.id))
          evidence.set(problem.id, canViewSubmissionEvidence(this.problemAccess, user, problem));
        if (!(await evidence.get(problem.id))) return false;
      } else if (subscription.type === SubmissionProgressSubscriptionType.Detail) return false;
      if (subscription.type === SubmissionProgressSubscriptionType.Meta && !submission.contestId) {
        if (submission.isPublic || user?.id === submission.submitterId) return true;
        managesProblems ??= this.userPrivilegeService.userHasPrivilege(user, UserPrivilegeType.ManageProblem);
        if (await managesProblems) return true;
        const id = submission.problemId;
        if (!views.has(id))
          views.set(
            id,
            this.problemService
              .findProblemById(id)
              .then(p => this.problemAccess.userHasPermission(user, p, ProblemPermissionType.View))
          );
        return await views.get(id);
      }
      return await this.submissionAccessService.userHasPermission(
        user,
        submission,
        SubmissionPermissionType.View,
        problem
      );
    };
  }

  private getRoom(subscriptionType: SubmissionProgressSubscriptionType, submissionId: number) {
    return `${subscriptionType}_${submissionId}`;
  }

  private joinRoom(client: Socket, room: string) {
    logger.log(`Joining client ${client.id} to room ${room}`);
    const joinedRooms = this.clientJoinedRooms.get(client.id);
    if (!joinedRooms) {
      // Already disconnected
      return;
    }

    joinedRooms.add(room);
    if (!this.rooms.has(room)) this.rooms.set(room, new Set());
    this.rooms.get(room).add(client.id);
  }

  private leaveRoom(client: Socket, room: string) {
    logger.log(`Leaving client ${client.id} from room ${room}`);
    const joinedRooms = this.clientJoinedRooms.get(client.id);
    if (!joinedRooms) {
      // Already disconnected
      return;
    }

    joinedRooms.delete(room);
    const roomClients = this.rooms.get(room);
    if (!roomClients) {
      // Already leaved and room became empty
      return;
    }
    roomClients.delete(client.id);
    if (roomClients.size === 0) this.rooms.delete(room);

    if (joinedRooms.size === 0) client.disconnect(true);
  }

  private clearRoom(room: string) {
    for (const clientId of [...(this.rooms.get(room) || [])]) {
      const client = this.server.sockets.get(clientId);
      if (client) this.leaveRoom(client, room);
    }
    this.rooms.delete(room);
  }

  private async sendMessage(
    client: Socket,
    submission: ProgressSubmission,
    message: SubmissionProgressMessage,
    authorized: Promise<boolean>,
    attempt?: ProgressAttempt,
    initial = false
  ) {
    const subscription = this.clientSubscriptions.get(client.id);
    const submissionId = submission.id;
    if (!subscription) return;
    try {
      if (!(await authorized) || subscription.exp * 1000 <= Date.now()) {
        client.disconnect(true);
        return;
      }
      const messages = this.clientLastMessages.get(client.id);
      const room = this.getRoom(subscription.type, submissionId);
      if (initial && messages?.has(submissionId)) return;
      if (!messages || !this.clientJoinedRooms.get(client.id)?.has(room)) return;
      if (attempt) {
        const seen = this.lastAttempts.get(client.id);
        const prior = seen.get(submissionId);
        if (
          prior?.taskId === attempt.taskId &&
          (prior.fence > attempt.fence || (prior.fence === attempt.fence && prior.sequence >= attempt.sequence))
        )
          return;
        seen.set(submissionId, attempt);
      }
      const delta = diff(messages.get(submissionId), message);
      messages.set(submissionId, message);
      if (delta) {
        this.metricTotalMessageDelivered.inc();
        this.server.to(client.id).emit("message", submissionId, delta);
      }
      if (!attempt) this.leaveRoom(client, room);
    } catch {
      logger.error("Failed to authorize submission progress");
      client.disconnect(true);
    }
  }

  private async message(
    submission: ProgressSubmission,
    kind: SubmissionProgressSubscriptionType,
    progress?: SubmissionProgress
  ): Promise<SubmissionProgressMessage> {
    const pending = submission.status === SubmissionStatus.Pending;
    const meta = pending
      ? { progressType: progress.progressType }
      : {
          progressType: SubmissionProgressType.Finished,
          resultMeta: await this.submissionService.getSubmissionBasicMeta(submission)
        };
    if (kind === SubmissionProgressSubscriptionType.Meta) return { progressMeta: meta };
    const displayed = pending
      ? progress
      : submissionDisplayProgress(submission, (await submission.detail)?.result ?? null);
    return {
      progressMeta: meta,
      progressDetail:
        kind === SubmissionProgressSubscriptionType.DetailWithoutTestData ? withoutTestData(displayed) : displayed
    };
  }

  handleDisconnect(client: Socket): void {
    const rooms = this.clientJoinedRooms.get(client.id);
    if (rooms) {
      this.metricCurrentClientCount.dec();
      this.clientJoinedRooms.delete(client.id);
      for (const room of rooms) {
        const members = this.rooms.get(room);
        members?.delete(client.id);
        if (members?.size === 0) this.rooms.delete(room);
      }
    }
    this.clientSubscriptions.delete(client.id);
    this.clientLastMessages.delete(client.id);
    this.lastAttempts.delete(client.id);
  }

  async handleConnection(client: Socket) {
    const subscription = this.decodeSubscription(client.handshake.query.subscriptionKey as string);
    if (!subscription) {
      client.disconnect(true);
      return;
    }
    const ids = [...new Set(subscription.submissionIds)];
    const problem = subscription.type === SubmissionProgressSubscriptionType.Detail;
    const result = subscription.type !== SubmissionProgressSubscriptionType.Meta;
    try {
      const allowed = await requestContext.run({}, async () => {
        const first = await this.submissionService.findSubmissionsByExistingIds(ids, { problem, result: false });
        const check = await this.authorize(subscription);
        return (await Promise.all(first.map(check))).every(Boolean);
      });
      if (!allowed || !client.connected) {
        client.disconnect(true);
        return;
      }
      this.clientSubscriptions.set(client.id, subscription);
      this.metricCurrentClientCount.inc();
      this.metricTotalClientConnected.inc();
      this.clientJoinedRooms.set(client.id, new Set());
      this.clientLastMessages.set(client.id, new Map());
      this.lastAttempts.set(client.id, new Map());
      for (const id of ids) this.joinRoom(client, this.getRoom(subscription.type, id));
      this.scheduleReconciliation();

      // Join before observing the durable verdict again. A socket racing a live
      // completion can only consume one terminal message since it leaves its room.
      await requestContext.run({}, async () => {
        const current = await this.submissionService.findSubmissionsByExistingIds(ids, { problem, result });
        const check = await this.authorize(subscription);
        await Promise.all(
          current.map(async (row, i) => {
            if (!row) {
              this.leaveRoom(client, this.getRoom(subscription.type, ids[i]));
              return;
            }
            if (row.status === SubmissionStatus.Pending) return;
            const message = await this.message(row, subscription.type);
            await this.sendMessage(client, row, message, check(row), undefined, true);
          })
        );
      });
    } catch {
      logger.error("Failed to initialize submission progress");
      client.disconnect(true);
    }
  }

  private scheduleReconciliation() {
    if (this.reconciliation || !this.rooms.size) return;
    this.reconciliation = setTimeout(async () => {
      try {
        await this.reconcile();
      } catch {
        logger.warn("Submission progress reconciliation deferred");
      } finally {
        this.reconciliation = undefined;
        this.scheduleReconciliation();
      }
    }, 5000);
    this.reconciliation.unref();
  }

  // Pub/sub can miss an entire commit. Rotate through active rooms even after
  // cleanup or publication fails. A reconnect always performs its own read.
  private async reconcile() {
    const ids = [...new Set([...this.rooms.keys()].map(room => Number(room.split("_")[1])))];
    if (!ids.length) return;
    const start = this.nextRoom % ids.length;
    const page = ids.slice(start, start + 100);
    this.nextRoom = (start + page.length) % ids.length;
    const rows = await this.submissionService.findSubmissionsByExistingIds(page, { problem: false, result: false });
    await Promise.all(
      rows.map((row, i) =>
        row?.status === SubmissionStatus.Pending
          ? undefined
          : this.onSubmissionEvent(page[i], SubmissionEventType.Progress)
      )
    );
  }

  async onSubmissionEvent(
    submissionId: number,
    _type: SubmissionEventType,
    progress?: SubmissionProgress,
    attempt?: ProgressAttempt
  ): Promise<void> {
    if (!kinds.some(kind => this.rooms.has(this.getRoom(kind, submissionId)))) return;
    const event = { progress, attempt };
    const active = this.eventQueues.get(submissionId);
    if (active) {
      const pending = this.pendingEvents.get(submissionId);
      if (
        !pending ||
        !attempt ||
        (pending.attempt &&
          (attempt.taskId !== pending.attempt.taskId ||
            attempt.fence > pending.attempt.fence ||
            (attempt.fence === pending.attempt.fence && attempt.sequence > pending.attempt.sequence)))
      )
        this.pendingEvents.set(submissionId, event);
      await active;
      return;
    }
    const drain = async () => {
      try {
        let next: PendingDelivery = event;
        while (next) {
          const delivery = next;
          // eslint-disable-next-line no-await-in-loop -- Serialize each submission, coalescing only replaceable updates.
          await requestContext.run({}, () => this.deliverSubmissionEvent(submissionId, delivery));
          next = this.pendingEvents.get(submissionId);
          this.pendingEvents.delete(submissionId);
        }
      } catch {
        logger.error("Failed to deliver submission progress");
        for (const kind of kinds) this.clearRoom(this.getRoom(kind, submissionId));
      } finally {
        this.eventQueues.delete(submissionId);
        this.pendingEvents.delete(submissionId);
      }
    };
    const work = Promise.resolve().then(drain);
    this.eventQueues.set(submissionId, work);
    await work;
  }

  private async deliverSubmissionEvent(id: number, { progress, attempt }: PendingDelivery) {
    const clients = kinds.flatMap(kind => [...(this.rooms.get(this.getRoom(kind, id)) ?? [])]);
    if (!clients.length) return;
    const [submission]: ProgressSubmission[] = await this.submissionService.findSubmissionsByExistingIds([id], {
      problem: this.rooms.has(this.getRoom(SubmissionProgressSubscriptionType.Detail, id)),
      result: clients.some(
        client => this.clientSubscriptions.get(client)?.type !== SubmissionProgressSubscriptionType.Meta
      )
    });
    if (!submission) {
      for (const kind of kinds) this.clearRoom(this.getRoom(kind, id));
      return;
    }
    const pending = submission.status === SubmissionStatus.Pending;
    if (
      pending &&
      (!attempt ||
        !progress ||
        progress.progressType === SubmissionProgressType.Finished ||
        submission.taskId !== attempt.taskId ||
        submission.progressJob?.fence !== attempt.fence)
    )
      return;
    const permissions = new Map<string, Promise<boolean>>();
    const messages = new Map<SubmissionProgressSubscriptionType, Promise<SubmissionProgressMessage>>();
    await Promise.all(
      clients.map(async clientId => {
        const sub = this.clientSubscriptions.get(clientId);
        const client = this.server.sockets.get(clientId);
        if (!client || !sub) return;
        if (!messages.has(sub.type)) messages.set(sub.type, this.message(submission, sub.type, progress));
        const message = await messages.get(sub.type);
        const key = [sub.userId, sub.sessionId, sub.type, sub.exp].join(":");
        if (!permissions.has(key))
          permissions.set(
            key,
            this.authorize(sub).then(check => check(submission))
          );
        await this.sendMessage(client, submission, message, permissions.get(key), pending ? attempt : undefined);
      })
    );
  }
}

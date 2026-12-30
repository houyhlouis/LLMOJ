import crypto from "crypto";

import { Injectable } from "@nestjs/common";
import { InjectRepository } from "@nestjs/typeorm";

import { Repository } from "typeorm";
import { Redis } from "ioredis";

import { JudgeClientCapabilities, JudgeClientSystemInfo } from "@libreoj/judge-protocol";

import { JudgeClientEntity } from "./judge-client.entity";
import { JudgeClientInfoDto } from "./dto/judge-client-info.dto";
import { JudgeJobEntity, JudgeJobState } from "./judge-job.entity";
import { C_ARCHITECTURES, judgeClientArchitectures } from "./judge-architecture";

import { workerProvenance } from "../health/deployment-identity";
import { RedisService } from "../redis/redis.service";
import { writeWithLockLeases } from "../redis/lease-redis-command";

const JUDGE_CLIENT_KEY_BYTE_LENGTH = 30;

function generateKey(): string {
  return crypto.randomBytes(JUDGE_CLIENT_KEY_BYTE_LENGTH).toString("base64");
}

const REDIS_KEY_JUDGE_CLIENT_SESSION_ID = "judge-client-session-id:%d";
const REDIS_KEY_JUDGE_CLIENT_SYSTEM_INFO = "judge-client-system-info:%s";
const lastSeenKey = (id: number) => `judge-client-last-seen:${id}`;
const revokedKey = (id: number) => `judge-client-session-revoked:${id}`;
const REDIS_KEY_JUDGE_CLIENT_CAPABILITIES = "judge-client-capabilities:%d";
const liveCapabilitiesKey = (id: number) => `judge-client-live-capabilities:${id}`;
// Two missed 30-second renewal ticks. This timeout never extends a task lease.
export const JUDGE_PRESENCE_MS = 60000;
const refreshPresence = `
  if redis.call("GET", KEYS[1]) == ARGV[1] then
    redis.call("SET", KEYS[2], ARGV[2])
  end
`;

// The judge clients' architectures are read again after this long
const FLEET_ARCHITECTURES_CACHE = 10 * 1000;

// Tells every backend process that a judge client changed: its key was reset or it was deleted (`revoked`: its
// connections are closed), or it was drained or resumed.
export const REDIS_CHANNEL_JUDGE_CLIENT_CHANGED = "judge-client-changed";

export interface JudgeClientChange {
  id: number;
  revoked: boolean;
}

@Injectable()
export class JudgeClientService {
  private readonly redis: Redis;

  private fleetArchitectures: { value: Promise<string[]>; until: number } = null;

  constructor(
    @InjectRepository(JudgeClientEntity)
    private readonly judgeClientRepository: Repository<JudgeClientEntity>,
    @InjectRepository(JudgeJobEntity)
    private readonly judgeJobRepository: Repository<JudgeJobEntity>,
    private readonly redisService: RedisService
  ) {
    this.redis = this.redisService.getClient();
  }

  async findJudgeClientById(id: number): Promise<JudgeClientEntity> {
    return await this.judgeClientRepository.findOneBy({ id });
  }

  async findJudgeClientByKey(key: string): Promise<JudgeClientEntity> {
    return await this.judgeClientRepository.findOneBy({ key });
  }

  async listJudgeClients(): Promise<JudgeClientEntity[]> {
    return await this.judgeClientRepository.find();
  }

  async getJudgeClientInfo(
    judgeClient: JudgeClientEntity,
    showSensitive = false,
    showKey = showSensitive
  ): Promise<JudgeClientInfoDto> {
    const { online, capabilities } = await this.displayState(judgeClient);
    return {
      id: judgeClient.id,
      name: judgeClient.name,
      key: showSensitive && showKey ? judgeClient.key : null,
      allowedHosts: !showSensitive ? null : judgeClient.allowedHosts,
      online,
      systemInfo: await this.getJudgeClientSystemInfo(judgeClient),
      draining: judgeClient.draining,
      runningTasks: await this.judgeJobRepository.countBy({
        judgeClientId: judgeClient.id,
        state: JudgeJobState.Leased
      }),
      capabilities: capabilities ?? undefined,
      provenance: showSensitive ? workerProvenance(capabilities?.runtime?.judgeProgram) : undefined
    };
  }

  async addJudgeClient(name: string, allowedHosts: string[]): Promise<JudgeClientEntity> {
    const judgeClient = new JudgeClientEntity();
    judgeClient.name = name;
    judgeClient.key = generateKey();
    judgeClient.allowedHosts = allowedHosts;
    await this.judgeClientRepository.save(judgeClient);

    return judgeClient;
  }

  // The old key stops working at once: connections using it are closed, and their tasks are queued again.
  async resetJudgeClientKey(judgeClient: JudgeClientEntity): Promise<void> {
    judgeClient.key = generateKey();
    await this.judgeClientRepository.save(judgeClient);
    const replies = await this.redis
      .multi()
      .del(REDIS_KEY_JUDGE_CLIENT_SESSION_ID.format(judgeClient.id))
      .set(revokedKey(judgeClient.id), "1")
      .exec();
    if (replies[0][0]) throw replies[0][0]; // Preserve failure reporting if invalidating the old session failed.
    await this.publishChange({ id: judgeClient.id, revoked: true });
  }

  async deleteJudgeClient(judgeClient: JudgeClientEntity): Promise<void> {
    await this.judgeClientRepository.delete({
      id: judgeClient.id
    });
    await this.redis.del(
      REDIS_KEY_JUDGE_CLIENT_SESSION_ID.format(judgeClient.id),
      lastSeenKey(judgeClient.id),
      REDIS_KEY_JUDGE_CLIENT_CAPABILITIES.format(judgeClient.id),
      liveCapabilitiesKey(judgeClient.id),
      revokedKey(judgeClient.id)
    );
    await this.publishChange({ id: judgeClient.id, revoked: true });
  }

  async setJudgeClientDraining(judgeClient: JudgeClientEntity, draining: boolean): Promise<void> {
    await this.judgeClientRepository.update({ id: judgeClient.id }, { draining });
    judgeClient.draining = draining;
    await this.publishChange({ id: judgeClient.id, revoked: false });
  }

  private async publishChange(change: JudgeClientChange): Promise<void> {
    await this.redis.publish(REDIS_CHANNEL_JUDGE_CLIENT_CHANGED, JSON.stringify(change));
  }

  async setJudgeClientOnlineSessionId(judgeClient: JudgeClientEntity, sessionId: string): Promise<void> {
    await writeWithLockLeases(
      this.redis,
      "mset",
      REDIS_KEY_JUDGE_CLIENT_SESSION_ID.format(judgeClient.id),
      sessionId,
      revokedKey(judgeClient.id),
      "0",
      lastSeenKey(judgeClient.id),
      JSON.stringify({ sessionId, seenAt: Date.now() }),
      // Reset both views atomically, even if lease recovery fails immediately after registration.
      REDIS_KEY_JUDGE_CLIENT_CAPABILITIES.format(judgeClient.id),
      "null",
      liveCapabilitiesKey(judgeClient.id),
      JSON.stringify({ sessionId, capabilities: null })
    );
  }

  async disconnectJudgeClient(judgeClient: JudgeClientEntity): Promise<void> {
    await writeWithLockLeases(this.redis, "del", REDIS_KEY_JUDGE_CLIENT_SESSION_ID.format(judgeClient.id));
  }

  /** Clean up a disconnected socket even if its lock was lost after it registered its session. */
  async forgetDisconnectedSession(judgeClient: JudgeClientEntity, sessionId: string): Promise<void> {
    await this.redis.eval(
      'if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) end',
      1,
      REDIS_KEY_JUDGE_CLIENT_SESSION_ID.format(judgeClient.id),
      sessionId
    );
  }

  async checkJudgeClientSession(judgeClient: JudgeClientEntity, sessionId: string): Promise<boolean> {
    return sessionId === (await this.redis.get(REDIS_KEY_JUDGE_CLIENT_SESSION_ID.format(judgeClient.id)));
  }

  async updateJudgeClientSystemInfo(judgeClient: JudgeClientEntity, systemInfo: JudgeClientSystemInfo): Promise<void> {
    await this.redis.set(REDIS_KEY_JUDGE_CLIENT_SYSTEM_INFO.format(judgeClient.id), JSON.stringify(systemInfo));
  }

  async updateJudgeClientCapabilities(
    judgeClient: JudgeClientEntity,
    capabilities: JudgeClientCapabilities,
    sessionId: string
  ): Promise<void> {
    await writeWithLockLeases(
      this.redis,
      "session",
      REDIS_KEY_JUDGE_CLIENT_SESSION_ID.format(judgeClient.id),
      sessionId,
      // Architecture discovery and the installer still read the last announcement as plain JSON.
      REDIS_KEY_JUDGE_CLIENT_CAPABILITIES.format(judgeClient.id),
      JSON.stringify(capabilities),
      liveCapabilitiesKey(judgeClient.id),
      JSON.stringify({ sessionId, capabilities })
    );
  }

  async getJudgeClientCapabilities(judgeClient: JudgeClientEntity): Promise<JudgeClientCapabilities> {
    try {
      return JSON.parse(await this.redis.get(REDIS_KEY_JUDGE_CLIENT_CAPABILITIES.format(judgeClient.id)));
    } catch {
      return null;
    }
  }

  /**
   * The architectures the site's judge clients build C and C++ programs for (see judge-architecture.ts), by what each
   * announced when it last connected, online or not. All of them while none has announced anything, as before any
   * judge client ran on arm64.
   */
  async getFleetArchitectures(): Promise<string[]> {
    if (!this.fleetArchitectures || this.fleetArchitectures.until < Date.now()) {
      const value = (async () => {
        const announced = (
          await Promise.all((await this.listJudgeClients()).map(client => this.getJudgeClientCapabilities(client)))
        ).filter(capabilities => capabilities && typeof capabilities === "object");
        if (announced.length === 0) return [...C_ARCHITECTURES];
        const built = new Set(announced.flatMap(judgeClientArchitectures));
        return C_ARCHITECTURES.filter(architecture => built.has(architecture));
      })();
      this.fleetArchitectures = { value, until: Date.now() + FLEET_ARCHITECTURES_CACHE };
      value.catch(() => {
        if (this.fleetArchitectures?.value === value) this.fleetArchitectures = null;
      });
    }
    return await this.fleetArchitectures.value;
  }

  private samplingPresence = false;

  /** Last observed open connection, refreshed by the same timer that renews its task leases. */
  async noteConnected(sessions: { id: number; sessionId: string }[]): Promise<void> {
    if (!sessions.length || this.samplingPresence) return;
    this.samplingPresence = true;
    try {
      const seenAt = Date.now();
      const pipeline = this.redis.pipeline();
      for (const { id, sessionId } of sessions)
        pipeline.eval(
          refreshPresence,
          2,
          REDIS_KEY_JUDGE_CLIENT_SESSION_ID.format(id),
          lastSeenKey(id),
          sessionId,
          JSON.stringify({ sessionId, seenAt })
        );
      await pipeline.exec();
    } finally {
      this.samplingPresence = false;
    }
  }

  /** Read the live state of machines eligible for new work without loading their authentication keys. */
  async fleetStates() {
    const clients = await this.judgeClientRepository.find({ select: ["id"], where: { draining: false } });
    const states: Awaited<ReturnType<JudgeClientService["diagnosticStates"]>> = [];
    for (let i = 0; i < clients.length; i += 100) {
      // eslint-disable-next-line no-await-in-loop -- Bound the number of in-flight Redis reads.
      states.push(...(await this.diagnosticStates(clients.slice(i, i + 100).map(c => c.id))));
    }
    return states;
  }

  /** One atomic read per client. A session ID on its own can outlive the backend holding the socket. */
  async diagnosticStates(ids: number[]) {
    const pipeline = this.redis.pipeline();
    for (const id of ids) {
      pipeline.mget(
        REDIS_KEY_JUDGE_CLIENT_SESSION_ID.format(id),
        liveCapabilitiesKey(id),
        lastSeenKey(id),
        revokedKey(id)
      );
    }
    const values = await pipeline.exec();
    const now = Date.now();
    return ids.map((id, i) => {
      const [error, result] = values[i];
      if (error || !Array.isArray(result)) return { id, online: null, capabilities: null, seenAt: null, revoked: null };
      const [sessionId, announcement, presence, flag] = result;
      const revoked = flag === "1" ? true : flag === "0" ? false : null;
      let seenAt: number = null;
      try {
        const last = JSON.parse(presence);
        seenAt = Number.isSafeInteger(last?.seenAt) ? last.seenAt : null;
        if (sessionId && last?.sessionId === sessionId && seenAt && seenAt <= now && now - seenAt < JUDGE_PRESENCE_MS) {
          const live = JSON.parse(announcement);
          if (live?.sessionId === sessionId && live.capabilities !== undefined) {
            const { capabilities }: { capabilities: JudgeClientCapabilities } = live;
            return { id, online: !revoked, capabilities, seenAt, revoked };
          }
        }
      } catch {
        // Missing, old or damaged records are not proof of a live session.
      }
      return { id, online: false, capabilities: null, seenAt, revoked };
    });
  }

  async getJudgeClientSystemInfo(judgeClient: JudgeClientEntity): Promise<JudgeClientSystemInfo> {
    const str = await this.redis.get(REDIS_KEY_JUDGE_CLIENT_SYSTEM_INFO.format(judgeClient.id));
    try {
      return JSON.parse(str);
    } catch (e) {
      return null;
    }
  }

  async isJudgeClientOnline(judgeClient: JudgeClientEntity): Promise<boolean> {
    const [state] = await this.diagnosticStates([judgeClient.id]);
    return !!state.online && state.revoked === false;
  }

  async displayState(judgeClient: JudgeClientEntity) {
    const [state] = await this.diagnosticStates([judgeClient.id]);
    const online = !!state.online && state.revoked === false;
    // An offline machine's last build is still useful on the administrator's deployment page.
    return { online, capabilities: online ? state.capabilities : await this.getJudgeClientCapabilities(judgeClient) };
  }
}

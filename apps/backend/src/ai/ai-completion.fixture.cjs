// A fresh process and Nest container per backend. Only SQL and the Redis transport are in-memory adapters.
require("./ai-runner-contract.fixture.cjs");
const { EventEmitter } = require("node:events");
const { Module, Inject, forwardRef } = require("@nestjs/common");
const { NestFactory } = require("@nestjs/core");
const { DataSource } = require("typeorm");
const { JudgeQueueService } = require("../judge/judge-queue.service.ts");
const { JudgeGateway } = require("../judge/judge.gateway.ts");
const { RedisService } = require("../redis/redis.service.ts");
const { AiExecutionService } = require("./ai-execution.service.ts");
const { AiJobCoordinator } = require("./ai-job-coordinator.service.ts");
const { SubmissionJudgingService } = require("../submission/submission-judging.service.ts");

async function backend(send) {
  const queue = { taskServices: new Map(), registerTaskType: JudgeQueueService.prototype.registerTaskType };
  const bus = Object.assign(new EventEmitter(), { subscribe: async () => {}, disconnect() {} });
  const publisher = { publish: async (channel, message) => send({ channel, message }), disconnect() {} };
  const row = { state: "Running" };
  let reads = 0;
  const db = {
    getRepository: () => ({
      findOneBy: async () => {
        reads++;
        return { ...row };
      }
    }),
    transaction: async (_, fn) => {
      const value = await fn({
        update: async (_entity, _where, patch) => {
          Object.assign(row, patch);
          return { affected: 1 };
        }
      });
      send({ committed: row.state });
      return value;
    }
  };
  // Retain the circular dependency, including the real forwardRef decorator.
  class Gateway {
    constructor(execution) {
      this.execution = execution;
    }
  }
  Inject(forwardRef(() => AiExecutionService))(Gateway, undefined, 0);
  class Root {}
  const providers = new Map();
  for (const service of [AiExecutionService, SubmissionJudgingService]) {
    const types = [...Reflect.getMetadata("design:paramtypes", service)];
    for (const { index, param } of Reflect.getMetadata("self:paramtypes", service) || [])
      types[index] = param.forwardRef?.() || param;
    for (const type of types) if (type) providers.set(type, { histogram: () => ({}) });
  }
  providers.set(DataSource, db);
  providers.set(AiJobCoordinator, {});
  providers.set(JudgeQueueService, queue);
  providers.set(RedisService, { getClient: options => (options ? publisher : bus) });
  providers.delete(JudgeGateway);
  Module({
    providers: [
      ...[...providers].map(([provide, useValue]) => ({ provide, useValue })),
      AiExecutionService,
      SubmissionJudgingService,
      { provide: JudgeGateway, useClass: Gateway }
    ]
  })(Root);
  const app = await NestFactory.createApplicationContext(Root, { logger: false, abortOnError: false });
  const service = app.get(AiExecutionService);
  const submission = app.get(SubmissionJudgingService);
  return {
    app,
    service,
    submission,
    queue,
    row,
    bus,
    reads: () => reads,
    finish: taskId =>
      queue.taskServices.get("AiExecution").onTaskProgress(taskId, { finished: true, status: "Failed" }),
    wait: taskId =>
      service.waitFor(
        taskId,
        { cases: [] },
        undefined,
        async () => {},
        async () => {},
        async row => row.state
      )
  };
}
module.exports = { backend };

if (require.main === module) {
  process.once("message", async taskId => {
    const receiver = await backend(data => process.send(data));
    try {
      await receiver.finish(taskId);
    } finally {
      await receiver.app.close();
      process.disconnect();
    }
  });
}

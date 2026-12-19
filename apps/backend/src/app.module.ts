import { Module, forwardRef, NestModule, MiddlewareConsumer, RequestMethod } from "@nestjs/common";

import { AppController } from "./app.controller";
import { AppService } from "./app.service";
import { ErrorFilter } from "./error.filter";
import { AuthMiddleware } from "./auth/auth.middleware";
import { RequestIdMiddleware } from "./common/request-id.middleware";
import { MetricsMiddleware } from "./metrics/metrics.middleware";

import { SharedModule } from "./shared.module";
import { RedisModule } from "./redis/redis.module";
import { DatabaseModule } from "./database/database.module";
import { UserModule } from "./user/user.module";
import { AuthModule } from "./auth/auth.module";
import { CorsModule } from "./cors/cors.module";
import { GroupModule } from "./group/group.module";
import { ProblemModule } from "./problem/problem.module";
import { ProblemTypeModule } from "./problem-type/problem-type.module";
import { LocalizedContentModule } from "./localized-content/localized-content.module";
import { PermissionModule } from "./permission/permission.module";
import { FileModule } from "./file/file.module";
import { SubmissionModule } from "./submission/submission.module";
import { JudgeModule } from "./judge/judge.module";
import { DiscussionModule } from "./discussion/discussion.module";
import { MigrationModule } from "./migration/migration.module";
import { EventReportModule } from "./event-report/event-report.module";
import { HomepageModule } from "./homepage/homepage.module";
import { MetricsModule } from "./metrics/metrics.module";

import { AccessModule } from "./access/access.module";
import { StudyListModule } from "./study-list/study-list.module";
import { ContestModule } from "./contest/contest.module";
import { AiModule } from "./ai/ai.module";
import { SiteManagementModule } from "./site-management/site-management.module";
import { TeamModule } from "./team/team.module";
import { HackModule } from "./hack/hack.module";
import { SelfEvalModule } from "./self-eval/self-eval.module";
import { HealthModule } from "./health/health.module";

@Module({
  imports: [
    SharedModule,
    forwardRef(() => DatabaseModule),
    forwardRef(() => RedisModule),
    forwardRef(() => UserModule),
    forwardRef(() => AuthModule),
    forwardRef(() => CorsModule),
    forwardRef(() => GroupModule),
    forwardRef(() => ProblemModule),
    forwardRef(() => ProblemTypeModule),
    forwardRef(() => LocalizedContentModule),
    forwardRef(() => PermissionModule),
    forwardRef(() => FileModule),
    forwardRef(() => SubmissionModule),
    forwardRef(() => JudgeModule),
    forwardRef(() => DiscussionModule),
    forwardRef(() => EventReportModule),
    forwardRef(() => HomepageModule),
    forwardRef(() => MigrationModule),
    forwardRef(() => MetricsModule),
    AccessModule,
    StudyListModule,
    ContestModule,
    AiModule,
    SiteManagementModule,
    TeamModule,
    HackModule,
    SelfEvalModule,
    HealthModule
  ],
  controllers: [AppController],
  providers: [AppService, ErrorFilter]
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    // Every route, the root included (Express 5's route syntax names the wildcard)
    consumer.apply(RequestIdMiddleware).forRoutes({
      path: "{*splat}",
      method: RequestMethod.ALL
    });
    consumer.apply(AuthMiddleware).exclude({ path: "auth/logout", method: RequestMethod.POST }).forRoutes({
      path: "{*splat}",
      method: RequestMethod.ALL
    });
    consumer.apply(MetricsMiddleware).forRoutes({
      path: "{*splat}",
      method: RequestMethod.ALL
    });
  }
}

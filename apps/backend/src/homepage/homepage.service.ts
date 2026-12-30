import { Injectable } from "@nestjs/common";

import { HomepageSettings } from "./homepage-settings.interface";

import { ProblemService } from "../problem/problem.service";
import { SettingsService } from "../settings/settings.service";
import { UserService } from "../user/user.service";
import { ConfigService } from "../config/config.service";
import { ProblemEntity } from "../problem/problem.entity";

@Injectable()
export class HomepageService {
  constructor(
    private configService: ConfigService,
    private settingsService: SettingsService,
    private userService: UserService,
    private problemService: ProblemService
  ) {}

  async getSettings(): Promise<HomepageSettings> {
    return await this.settingsService.get(HomepageSettings);
  }

  async setSettings(settings: HomepageSettings): Promise<void> {
    await this.settingsService.set(settings);
  }

  async getTopUsers() {
    return await this.userService.getTopUsers(
      this.configService.config.preference.misc.sortUserByRating ? "rating" : "acceptedProblemCount",
      this.configService.config.preference.pagination.homepageUserList
    );
  }

  async getLatestUpdatedProblems(): Promise<ProblemEntity[]> {
    return await this.problemService.getLatestUpdatedProblems(
      this.configService.config.preference.pagination.homepageProblemList
    );
  }
}

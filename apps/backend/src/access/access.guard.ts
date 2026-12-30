import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable
} from "@nestjs/common";

import { defaultUserPermissions } from "./permission-catalog";

import { operationOwnerChanged } from "../common/operation-owner";
import { UserPrivilegeService, UserPrivilegeType as P } from "../user/user-privilege.service";

/** Capabilities constrain routes; domain services still enforce object ownership and visibility. */
@Injectable()
export class AccessGuard implements CanActivate {
  constructor(private readonly privileges: UserPrivilegeService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (context.getType() !== "http") return true;
    const req = context.switchToHttp().getRequest();
    const user = req.session?.user;
    // Express routes are case-insensitive and accept a trailing slash. Match its registered
    // route, not attacker-controlled URL spelling, so equivalent URLs have identical checks.
    const path = String(req.route?.path ?? req.path)
      .replace(/^\/?api\//i, "")
      .replace(/^\/+|\/+$/g, "")
      .toLowerCase();
    // Stop before even the site privilege lookup. A stale tab gets the same reply for a
    // missing session, a different account or one without permission to view the site.
    if (
      [
        "problem/createproblem",
        "submission/submit",
        "submission/getsubmissionreceipt",
        "contest/submit",
        "hack/create",
        "hack/rejudge",
        "selfeval/create"
      ].includes(path) &&
      operationOwnerChanged(user, (path === "contest/submit" ? req.body?.data : req.body)?.expectedOwnerId)
    )
      throw new HttpException({ error: "OPERATION_OWNER_CHANGED" }, HttpStatus.OK);
    // Health checks answer monitors on private sites too.
    if (/^(auth|proofofwork|captcha|judge|health)\//.test(path)) return true;
    const board = ["contest/detail", "contest/ranklist", "contest/export"].includes(path);
    // With ViewSite enabled by default only an explicit deny can restrict
    // a signed-in user. The board checks again after refreshing the viewer.
    const siteAccess =
      board && user && typeof req.session.siteDenied === "boolean" && defaultUserPermissions.has(P.ViewSite)
        ? user.isAdmin || !req.session.siteDenied
        : await this.privileges.userHasPrivilege(user, P.ViewSite);
    if (!siteAccess) throw new ForbiddenException();
    const [area, action] = path.split("/");
    const map: Record<string, P> = {
      "problem/createproblem": P.CreateProblem,
      "discussion/creatediscussion": P.CreateDiscussion,
      "discussion/creatediscussionreply": P.ReplyDiscussion,
      "discussion/togglereaction": P.ReactDiscussion,
      "submission/submit": P.SubmitProblem,
      "submission/getsubmissionreceipt": P.ViewSubmission,
      "submission/preparefileupload": P.SubmitProblem,
      "submission/querysubmission": P.ViewSubmission,
      "submission/getsubmissiondetail": P.ViewSubmission,
      "submission/downloadsubmissionfile": P.ViewSubmission,
      "submission/querysubmissionstatistics": P.ViewSubmission,
      "user/getusermeta": P.ViewUsers,
      "user/getuserlist": P.ViewUsers,
      "user/getuserdetail": P.ViewUsers,
      "user/searchuser": P.ViewUsers,
      "contest/submit": P.SubmitProblem,
      "contest/prepareupload": P.SubmitProblem,
      "contest/submissions": P.ViewSubmission,
      "contest/submission": P.ViewSubmission
    };
    if (area === "problem" && !(await this.privileges.userHasPrivilege(user, P.ViewProblem)))
      throw new ForbiddenException();
    if (area === "discussion" && !(await this.privileges.userHasPrivilege(user, P.ViewDiscussion)))
      throw new ForbiddenException();
    let permission = map[path];
    if (area === "studylist") permission = P.ManageStudyLists;
    if (
      area === "problem" &&
      ["addproblemfile", "renameproblemfile", "removeproblemfiles", "updateproblemjudgeinfo"].includes(action)
    )
      permission = P.EditProblemData;
    if (area === "problem" && action === "downloadproblemfiles")
      permission = req.body?.type === "TestData" ? P.ReadProblemData : P.DownloadProblemAttachments;
    if (permission === P.ReadProblemData) {
      if (!(await this.privileges.permissionDecision(user, permission, true))) throw new ForbiddenException();
    } else if (permission && !(await this.privileges.userHasPrivilege(user, permission))) {
      // A keyed submit may only recover a receipt after submission rights are revoked.
      // SubmissionOperationService requires SubmitProblem again before every new admission.
      const operationId =
        path === "submission/submit"
          ? req.body?.operationId
          : path === "contest/submit"
            ? req.body?.data?.operationId
            : undefined;
      if (!user || typeof operationId !== "string" || !(await this.privileges.userHasPrivilege(user, P.ViewSubmission)))
        throw new ForbiddenException();
    }
    return true;
  }
}

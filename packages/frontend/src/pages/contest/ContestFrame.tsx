import React, { useEffect } from "react";
import { Header, Menu, Label } from "semantic-ui-react";
import { observer } from "mobx-react";
import { appState } from "@/appState";
import { Link } from "@/utils/hooks";
import { tr, formatDate } from "./api";
import style from "./ContestPages.module.less";
import { ruleLabel } from "./contest-rules";
import { VirtualRunBanner, virtualRunActive } from "./VirtualRun";

export default observer(function ContestFrame({
  detail,
  tab,
  children
}: {
  detail: any;
  tab: string;
  children: React.ReactNode;
}) {
  const { contest } = detail;
  useEffect(() => {
    appState.enterNewPage(`${contest.title} - ${tr("比赛", "Contests")}`, "contests");
  }, [contest.id, appState.locale]);
  const base = `/contest/${contest.id}`;
  return (
    <>
      <Header as="h1">
        {contest.title}
        <Header.Subheader>
          <Label>{ruleLabel(contest.rule)}</Label> {formatDate(contest.startTime)} — {formatDate(contest.endTime)}
        </Header.Subheader>
      </Header>
      <VirtualRunBanner run={detail.virtualParticipation?.run} />
      <Menu pointing secondary className={style.contestMenu}>
        <Menu.Item as={Link} href={base} active={tab === "overview"}>
          {tr("概览", "Overview")}
        </Menu.Item>
        {detail.canRank && (
          <Menu.Item as={Link} href={`${base}/ranklist`} active={tab === "ranklist"}>
            {tr("排名", "Standings")}
          </Menu.Item>
        )}
        <Menu.Item as={Link} href={`${base}/submissions`} active={tab === "submissions"}>
          {tr("提交记录", "Submissions")}
        </Menu.Item>
        {/* No hacks during a virtual run */}
        {!virtualRunActive(detail) && (
          <Menu.Item as={Link} href={`${base}/hacks`} active={tab === "hacks"}>
            Hack
          </Menu.Item>
        )}
        {detail.clarifications && (
          <Menu.Item as={Link} href={`${base}/clarifications`} active={tab === "clarifications"}>
            {tr("提问", "Questions")}
            {detail.clarifications.unread > 0 && (
              <Label size="mini" color="red">
                {detail.clarifications.unread}
              </Label>
            )}
          </Menu.Item>
        )}
        {appState.currentUser && (
          <Menu.Item as={Link} href={`${base}/summary`} active={tab === "summary"}>
            {tr("比赛总结", "Summary")}
          </Menu.Item>
        )}
        {detail.manager && (
          <Menu.Item as={Link} href={`${base}/edit`} active={tab === "edit"}>
            {tr("管理", "Manage")}
          </Menu.Item>
        )}
        <Menu.Menu position="right">
          <Menu.Item as={Link} href="/contests">
            {tr("全部比赛", "All contests")}
          </Menu.Item>
        </Menu.Menu>
      </Menu>
      <div className={style.pageContent}>{children}</div>
    </>
  );
});

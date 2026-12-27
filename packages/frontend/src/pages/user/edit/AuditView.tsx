import { actionName } from "@/pages/ai/api";
import React, { useState, useEffect } from "react";
import { Header, Button, Form, Segment, Icon, Comment, Divider, Label, Message } from "semantic-ui-react";
import { observer } from "mobx-react";
import replace from "string-replace-to-array";
import { URLDescriptor } from "navi";

import style from "./UserEdit.module.less";

import api from "@/api";
import { appState } from "@/appState";
import { useLocalizer, useNavigationChecked, Link } from "@/utils/hooks";
import { pageCursors, pageNeighbours, pageOf } from "@/utils/pageCursors";
import { RouteError } from "@/AppRouter";
import UserAvatar from "@/components/UserAvatar";
import UserLink from "@/components/UserLink";
import { HighlightedCodeBox } from "@/components/CodeBox";
import formatDateTime from "@/utils/formatDateTime";
import fixChineseSpace from "@/utils/fixChineseSpace";
import { hasMorePages, Pagination } from "@/components/Pagination";
import { UserMeta } from "@/interfaces/UserMeta";
import PseudoLink from "@/components/PseudoLink";
import copyToClipboard from "@/utils/copyToClipboard";
import { actsAsButton } from "@/utils/keyboard";
import { getProblemDisplayName, getProblemUrl } from "@/pages/problem/utils";
import { getDiscussionDisplayTitle, getDiscussionUrl } from "@/pages/discussion/utils";
import { makeToBeLocalizedText } from "@/locales";
import { EmojiRenderer } from "@/components/EmojiRenderer";

const AUDIT_LOGS_PER_PAGE = appState.serverPreference.pagination.userAuditLogs;

interface AuditQuery {
  actionQuery?: string;
  ip?: string;
  firstObjectId?: number;
  secondObjectId?: number;
  // The first and the last day, as the viewer's calendar has them
  from?: string;
  until?: string;
  page?: number;
}

const isDate = (value: string) => /^\d{4}-\d{2}-\d{2}$/.test(value ?? "") && !Number.isNaN(Date.parse(value));
/** The moment a day starts here, or the one after `days` more. */
const startOfDay = (value: string, days = 0) => {
  const [year, month, day] = value.split("-").map(Number);
  return new Date(year, month - 1, day + days).toISOString();
};

function normalizeQuery(rawQuery: Record<string, string>): AuditQuery {
  const result: AuditQuery = {
    actionQuery: rawQuery.actionQuery?.trim() ? rawQuery.actionQuery.trim().substr(0, 40) : null,
    ip: rawQuery.ip?.trim() ? rawQuery.ip.trim().substr(0, 45) : null,
    firstObjectId: Number.isSafeInteger(Number(rawQuery.firstObjectId)) ? Number(rawQuery.firstObjectId) : null,
    secondObjectId: Number.isSafeInteger(Number(rawQuery.secondObjectId)) ? Number(rawQuery.secondObjectId) : null,
    from: isDate(rawQuery.from) ? rawQuery.from : null,
    until: isDate(rawQuery.until) && !(isDate(rawQuery.from) && rawQuery.until < rawQuery.from) ? rawQuery.until : null,
    page: pageOf(rawQuery.page)
  };
  return Object.fromEntries(Object.entries(result).filter(([key, value]) => value != null));
}

export async function fetchData(username: string, rawQuery: Record<string, string>) {
  const query = normalizeQuery(rawQuery);
  const { page } = query;
  const list = ["audit", username, { ...query, page: undefined }];

  const result = {
    query,
    response: {}
  };

  for (const { requestError, response } of await Promise.all([
    api.user.getUserMeta({ username }),
    api.user.queryAuditLogs({
      username,
      actionQuery: query.actionQuery,
      ip: query.ip,
      firstObjectId: query.firstObjectId,
      secondObjectId: query.secondObjectId,
      ...(query.from ? { from: startOfDay(query.from) } : {}),
      ...(query.until ? { until: startOfDay(query.until, 1) } : {}),
      skipCount: AUDIT_LOGS_PER_PAGE * ((page ?? 1) - 1),
      takeCount: AUDIT_LOGS_PER_PAGE,
      locale: appState.locale,
      ...pageCursors.at(list, page)
    })
  ])) {
    if (requestError || response.error) pageCursors.forget(list);
    if (requestError) throw new RouteError(requestError, { showRefresh: true, showBack: true });
    else if (response.error) throw new RouteError(makeToBeLocalizedText(`user_edit.errors.${response.error}`));
    Object.assign(result.response, response);
  }

  pageCursors.learn(list, page, result.response);
  return result;
}

/** What an entry changed, read only when somebody opens it and gone when it's closed. */
function AuditDetails({ id, username }: { id: number; username: string }) {
  const _ = useLocalizer("user_edit.audit");
  const [details, setDetails] = useState<object>(undefined),
    [error, setError] = useState("");
  useEffect(() => {
    let current = true;
    void api.user
      .queryAuditLogs({ username, detailId: id, takeCount: 1, locale: appState.locale })
      .then(({ requestError, response }) => {
        if (!current) return;
        if (requestError) setError(requestError(_));
        else if (response.error) setError(_(`user_edit.errors.${response.error}`));
        else setDetails(response.results[0]?.details ?? null);
      });
    return () => {
      current = false;
    };
  }, [id, username]);

  if (error)
    return (
      <Message negative role="alert">
        {error}
      </Message>
    );
  if (details === undefined) return <p role="status">{_(".loading_details")}</p>;
  if (!details || !Object.keys(details).length) return <p>{_(".no_details")}</p>;
  const { oldStatement, newStatement, ...rest } = details as Record<string, unknown>;
  const box = (value: unknown, title?: string) => {
    const code = typeof value === "string" ? value : JSON.stringify(value, null, 2);
    return (
      <div className={style.auditVersion}>
        {title && <strong>{title}</strong>}
        <HighlightedCodeBox
          segmentClassName={style.codeboxSegment + " " + style.scrollableCodeBoxSegment}
          code={code}
          language="json"
        >
          <div
            {...actsAsButton}
            className={style.copyDetailsJson}
            title={_(".copy_details")}
            onClick={() => copyToClipboard(code)}
          >
            <Icon name="copy" />
          </div>
        </HighlightedCodeBox>
      </div>
    );
  };
  return (
    <>
      {(oldStatement != null || newStatement != null) && (
        <div className={style.auditVersions}>
          {box(oldStatement ?? null, _(".before"))}
          {box(newStatement ?? null, _(".after"))}
        </div>
      )}
      {Object.keys(rest).length > 0 && box(rest)}
    </>
  );
}

interface AuditViewProps {
  query: AuditQuery;
  response: ApiTypes.QueryAuditLogsResponseDto & ApiTypes.GetUserMetaResponseDto;
}

const AuditView: React.FC<AuditViewProps> = props => {
  const _ = useLocalizer("user_edit.audit");
  const navigation = useNavigationChecked();

  useEffect(() => {
    appState.enterNewPage(`${_(`.title`)} - ${props.response.meta.username}`, null);
  }, [appState.locale, props.response]);

  const [actionQuery, setActionQuery] = useState(props.query.actionQuery);
  const [ip, setIp] = useState(props.query.ip);
  const [firstObjectId, setFirstObjectId] = useState(
    props.query.firstObjectId == null ? "" : props.query.firstObjectId.toString()
  );
  const [secondObjectId, setSecondObjectId] = useState(
    props.query.secondObjectId == null ? "" : props.query.secondObjectId.toString()
  );

  const [from, setFrom] = useState(props.query.from ?? "");
  const [until, setUntil] = useState(props.query.until ?? "");
  const wrongDates = !!from && !!until && until < from;
  const [opened, setOpened] = useState<number>(null);
  useEffect(() => setOpened(null), [props.response]);
  const pages = {
    totalCount: props.response.count,
    itemsPerPage: AUDIT_LOGS_PER_PAGE,
    neighbours: pageNeighbours(props.response, props.response.results)
  };

  function getFilterUrl(queryOverride?: Partial<AuditQuery>): Partial<URLDescriptor> {
    const query: Partial<AuditQuery> = {};
    if (actionQuery) query.actionQuery = actionQuery;
    if (ip) query.ip = ip;
    if (firstObjectId !== "") query.firstObjectId = Number(firstObjectId);
    if (secondObjectId !== "") query.secondObjectId = Number(secondObjectId);
    if (from) query.from = from;
    if (until && !wrongDates) query.until = until;

    return {
      query: Object.fromEntries(
        Object.entries({
          ...query,
          ...queryOverride
        }).map(([key, value]) => [key, value.toString()])
      )
    };
  }

  function onFilter(queryOverride?: Partial<AuditQuery>) {
    navigation.navigate(getFilterUrl(queryOverride));
  }

  function renderObject(
    whichObject: 1 | 2,
    objectType: ApiTypes.QueryAuditLogsResponseItemDto["firstObjectType"],
    objectId: number,
    object: unknown
  ) {
    const wrap = (element: React.ReactNode) => (
      <EmojiRenderer>
        <div
          style={{ display: "inline-block" }}
          onClick={e => {
            e.stopPropagation();
            if (e.ctrlKey) {
              e.preventDefault();
              onFilter(
                whichObject === 1
                  ? {
                      firstObjectId: objectId
                    }
                  : {
                      secondObjectId: objectId
                    }
              );
            }
          }}
        >
          {element}
        </div>
      </EmojiRenderer>
    );

    if (!objectType) return null;
    if (!object)
      return wrap(
        <PseudoLink>
          Deleted {objectType} #{objectId}
        </PseudoLink>
      );

    switch (objectType) {
      case "User": {
        const user = object as UserMeta;
        return wrap(<UserLink user={user} />);
      }
      case "Group": {
        const group = object as ApiTypes.GroupMetaDto;
        return wrap(<PseudoLink>{group.name}</PseudoLink>);
      }
      case "Problem": {
        const [problem, title] = object as [ApiTypes.ProblemMetaDto, string];
        return wrap(<Link href={getProblemUrl(problem)}>{getProblemDisplayName(problem, title, _)}</Link>);
      }
      case "ProblemTag": {
        const problemTag = object as ApiTypes.LocalizedProblemTagDto;
        return wrap(
          <Label
            size="small"
            content={problemTag.name}
            color={problemTag.color as any}
            as={Link}
            href={{
              pathname: "/p",
              query: {
                tagIds: problemTag.id.toString()
              }
            }}
          />
        );
      }
      case "Submission": {
        return wrap(<Link href={`/s/${objectId}`}>#{objectId}</Link>);
      }
      case "Discussion": {
        const discussion = object as ApiTypes.DiscussionMetaDto;
        return wrap(
          <Link href={getDiscussionUrl(discussion)}>
            #{discussion.id} {getDiscussionDisplayTitle(discussion.title, _)}
          </Link>
        );
      }
      case "DiscussionReply": {
        return wrap(<PseudoLink>#{objectId}</PseudoLink>);
      }
      default:
        return wrap(
          <PseudoLink>
            Unknown {objectType} #{objectId}
          </PseudoLink>
        );
    }
  }

  return (
    <>
      <Header className={style.sectionHeader} size="large" content={_(".header")} />
      <Form className={style.queryForm}>
        <Form.Group inline className={style.autoFormGroup}>
          <div className={style.inputs}>
            <Form.Input
              className={style.inputActionQuery}
              icon="settings"
              iconPosition="left"
              placeholder={_(".query.action_query")}
              value={actionQuery}
              onChange={(e, { value }) => setActionQuery(value)}
            />
            <Form.Input
              className={style.inputIp}
              icon="wifi"
              iconPosition="left"
              placeholder={_(".query.ip")}
              value={ip}
              onChange={(e, { value }) => setIp(value)}
            />
            <Form.Input
              className={style.inputObjectId}
              icon="hashtag"
              iconPosition="left"
              placeholder={_(".query.first_object_id")}
              value={firstObjectId}
              onChange={(e, { value }) =>
                value === ""
                  ? setFirstObjectId("")
                  : Number.isSafeInteger(Number(value))
                    ? setFirstObjectId(value)
                    : null
              }
            />
            <Form.Input
              className={style.inputObjectId}
              icon="hashtag"
              iconPosition="left"
              placeholder={_(".query.second_object_id")}
              value={secondObjectId}
              onChange={(e, { value }) =>
                value === ""
                  ? setSecondObjectId("")
                  : Number.isSafeInteger(Number(value))
                    ? setSecondObjectId(value)
                    : null
              }
            />
          </div>
          <Button
            className={"labeled icon " + style.filterButton}
            icon="search"
            content={_(".query.filter")}
            disabled={wrongDates}
            onClick={() => onFilter()}
          />
        </Form.Group>
        <Form.Group inline className={style.auditDates}>
          <Form.Input
            type="date"
            label={_(".query.from")}
            value={from}
            max={until || undefined}
            onChange={(e, { value }) => setFrom(value)}
          />
          <Form.Input
            type="date"
            label={_(".query.until")}
            value={until}
            min={from || undefined}
            error={wrongDates ? { content: _(".query.wrong_dates") } : false}
            onChange={(e, { value }) => setUntil(value)}
          />
        </Form.Group>
      </Form>
      {props.response.results.length === 0 ? (
        <Segment placeholder>
          {Object.values(props.query).some(x => x) ? (
            <>
              <Header icon>
                <Icon name="search" />
                {_(".no_matched_audit_log")}
              </Header>
              <Segment.Inline>
                <Button primary onClick={() => navigation.goBack()}>
                  {_(".goback")}
                </Button>
              </Segment.Inline>
            </>
          ) : (
            <>
              <Header icon>
                <Icon name="list alternate" />
                {_(".no_audit_log")}
              </Header>
            </>
          )}
        </Segment>
      ) : (
        <>
          <Comment.Group className={style.auditLogs}>
            {props.response.results.map((result, i) => (
              <React.Fragment key={result.id}>
                {i !== 0 && <Divider />}
                <Comment className={style.logItem}>
                  {/* Comment.Avatar */}
                  <div className="avatar">
                    <UserAvatar userAvatar={result.user.avatar} imageSize={70} />
                  </div>
                  <Comment.Content>
                    <Comment.Author>
                      <span className={style.user}>
                        <UserLink user={result.user} />
                      </span>
                      <span className={style.action}>
                        <Link href={getFilterUrl({ actionQuery: result.action })}>{result.action}</Link>
                      </span>
                    </Comment.Author>
                    <Comment.Text>
                      {result.action.startsWith("ai.") && (
                        <Label basic size="mini">
                          AI
                          {typeof result.details?.["step"] === "string"
                            ? ` · ${actionName(result.details["step"])}`
                            : ""}
                        </Label>
                      )}
                      {(() => {
                        const message = (
                          replace(_(`user_audit.${result.action}`), /\[(.+?)\]/g, (match: string, key: string) => {
                            switch (key) {
                              case "firstObject":
                                return renderObject(
                                  1,
                                  result.firstObjectType,
                                  result.firstObjectId,
                                  result.firstObject
                                );
                              case "secondObject":
                                return renderObject(
                                  2,
                                  result.secondObjectType,
                                  result.secondObjectId,
                                  result.secondObject
                                );
                              default:
                                return null;
                            }
                          }) as React.ReactNode[]
                        ).map((node, i) => <React.Fragment key={i}>{node}</React.Fragment>);

                        if (!result.canViewDetails) return <div className={style.message}>{message}</div>;
                        const open = opened === result.id;
                        return (
                          <>
                            <div className={style.message}>
                              {message}
                              <Button
                                type="button"
                                basic
                                compact
                                size="mini"
                                className={style.auditDetailsButton}
                                aria-expanded={open}
                                icon={open ? "angle up" : "angle down"}
                                content={_(open ? ".close_details" : ".view_details")}
                                onClick={() => setOpened(open ? null : result.id)}
                              />
                            </div>
                            {open && <AuditDetails id={result.id} username={props.response.meta.username} />}
                          </>
                        );
                      })()}
                    </Comment.Text>
                    <Comment.Actions className={style.info}>
                      <Comment.Action as={Link} className={style.item} href={getFilterUrl({ ip: result.ip })}>
                        {result.ip}
                      </Comment.Action>
                      {result.ipLocation && (
                        <Comment.Action className={style.item} as="span">
                          {fixChineseSpace(result.ipLocation)}
                        </Comment.Action>
                      )}
                      <Comment.Action className={style.item} as="span">
                        {formatDateTime(result.time)[1]}
                      </Comment.Action>
                    </Comment.Actions>
                  </Comment.Content>
                </Comment>
              </React.Fragment>
            ))}
          </Comment.Group>
          {hasMorePages(pages) && (
            <div className={style.pagination}>
              <Pagination
                {...pages}
                currentPage={props.query.page ?? 1}
                pageUrl={page => ({
                  query: Object.fromEntries(
                    Object.entries({ ...props.query, page })
                      .filter(([, value]) => value != null)
                      .map(([key, value]) => [key, value.toString()])
                  )
                })}
              />
            </div>
          )}
        </>
      )}
    </>
  );
};

export const View = observer(AuditView);

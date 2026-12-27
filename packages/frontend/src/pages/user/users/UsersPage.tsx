import React, { useEffect } from "react";
import { Table, Icon, Button } from "semantic-ui-react";
import { observer } from "mobx-react";
import { useCurrentRoute } from "react-navi";
import { v4 as uuid } from "uuid";

import style from "./UsersPage.module.less";

import api from "@/api";
import { UserMeta } from "@/interfaces/UserMeta";
import { useLocalizer, useNavigationChecked, Link } from "@/utils/hooks";
import { appState } from "@/appState";
import { hasMorePages, Pagination } from "@/components/Pagination";
import UserLink from "@/components/UserLink";
import UserSearch from "@/components/UserSearch";
import { pageCursors, pageNeighbours, pageOf } from "@/utils/pageCursors";
import { defineRoute, RouteError } from "@/AppRouter";
import { makeToBeLocalizedText } from "@/locales";
import { EmojiRenderer } from "@/components/EmojiRenderer";
import MarkdownContent from "@/markdown/MarkdownContent";

const USERS_PER_PAGE = appState.serverPreference.pagination.userList;

enum SortBy {
  rating = "rating",
  acceptedProblemCount = "acceptedProblemCount"
}

/** Users with the same value share a rank, also across pages. Older servers don't send it. */
type RankedUser = UserMeta & { rank?: number };

async function fetchData(sortBy: SortBy, page?: number) {
  const list = ["users", sortBy];
  const { requestError, response } = await api.user.getUserList({
    sortBy,
    skipCount: USERS_PER_PAGE * ((page ?? 1) - 1),
    takeCount: USERS_PER_PAGE,
    ...pageCursors.at(list, page)
  });

  if (requestError || response.error) pageCursors.forget(list);
  else pageCursors.learn(list, page, response);
  if (requestError) throw new RouteError(requestError, { showRefresh: true, showBack: true });
  else if (response.error) throw new RouteError(makeToBeLocalizedText(`users.error.${response.error}`));

  return response;
}

interface UsersPageProps {
  response: ApiTypes.GetUserListResponseDto;
  sortBy: SortBy;
  currentPage: number;
}

let UsersPage: React.FC<UsersPageProps> = props => {
  const _ = useLocalizer("users");
  const navigation = useNavigationChecked();
  const currentRoute = useCurrentRoute();
  const users: RankedUser[] = props.response.userMetas;
  const pages = {
    totalCount: props.response.count,
    itemsPerPage: USERS_PER_PAGE,
    neighbours: pageNeighbours(props.response, users)
  };

  useEffect(() => {
    appState.enterNewPage(_(".title"), "members");
  }, [appState.locale]);

  const scrollElement = document.documentElement;
  useEffect(() => {
    scrollElement.scrollTop = 0;
  }, [props.currentPage]);

  return (
    <>
      <div className={style.header}>
        <UserSearch onResultSelect={user => navigation.navigate(`/u/${user.username}`)} />
        {(appState.currentUserHasPrivilege("ManageUserGroup") || appState.currentUserHasPrivilege("CreateGroup")) && (
          <div className={style.manageGroups}>
            <Button primary content={_(".manage_groups")} as={Link} href="/groups" />
          </div>
        )}
      </div>
      <Table unstackable basic="very" textAlign="center" className={style.table}>
        <Table.Header>
          <Table.Row>
            <Table.HeaderCell className={style.columnRank}>{_(".rank")}</Table.HeaderCell>
            <Table.HeaderCell className={style.columnUsername}>{_(".username")}</Table.HeaderCell>
            <Table.HeaderCell className={style.columnBio}>{_(".bio")}</Table.HeaderCell>
            <Table.HeaderCell className={style.columnAcceptedProblemCount}>
              {props.sortBy === SortBy.acceptedProblemCount ? (
                <>
                  {_(".accepted_problem_count")}
                  <Icon name="angle down" />
                </>
              ) : (
                <Link
                  className={style.link}
                  href={{
                    query: {
                      sortBy: SortBy.acceptedProblemCount
                    }
                  }}
                >
                  {_(".accepted_problem_count")}
                </Link>
              )}
            </Table.HeaderCell>
            <Table.HeaderCell className={style.columnRating}>
              {props.sortBy === SortBy.rating ? (
                <>
                  {_(".rating")}
                  <Icon name="angle down" />
                </>
              ) : (
                <Link
                  className={style.link}
                  href={{
                    query: {
                      sortBy: SortBy.rating
                    }
                  }}
                >
                  {_(".rating")}
                </Link>
              )}
            </Table.HeaderCell>
          </Table.Row>
        </Table.Header>
        <Table.Body>
          {users.map((user, i) => (
            <Table.Row key={user.id}>
              <Table.Cell>
                <strong>{user.rank ?? (props.currentPage - 1) * USERS_PER_PAGE + i + 1}</strong>
              </Table.Cell>
              <Table.Cell>
                <UserLink user={user} />
              </Table.Cell>
              <Table.Cell className={style.columnBio}>
                {appState.serverPreference.misc.renderMarkdownInUserBio ? (
                  <MarkdownContent content={user.bio} dontUseContentFont />
                ) : (
                  <EmojiRenderer>
                    <div>{user.bio}</div>
                  </EmojiRenderer>
                )}
              </Table.Cell>
              <Table.Cell>{user.acceptedProblemCount}</Table.Cell>
              <Table.Cell>{user.rating}</Table.Cell>
            </Table.Row>
          ))}
        </Table.Body>
      </Table>
      {hasMorePages(pages) && (
        <div className={style.pagination}>
          <Pagination
            {...pages}
            currentPage={props.currentPage}
            pageUrl={page => {
              const { page: _page, ...query } = currentRoute.url.query;
              return { query: page ? { ...query, page: page.toString() } : query };
            }}
          />
        </div>
      )}
    </>
  );
};

UsersPage = observer(UsersPage);

export default defineRoute(async request => {
  const page = pageOf(request.query.page);

  let sortBy = request.query.sortBy as SortBy;
  if (!(sortBy in SortBy))
    sortBy = appState.serverPreference.misc.sortUserByRating ? SortBy.rating : SortBy.acceptedProblemCount;

  return <UsersPage sortBy={sortBy} response={await fetchData(sortBy, page)} currentPage={page ?? 1} />;
});

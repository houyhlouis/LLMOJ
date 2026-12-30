import React from "react";
import { Pagination as UIPagination, PaginationProps as UIPaginationProps, Icon } from "semantic-ui-react";
import { observer } from "mobx-react";
import { URLDescriptor } from "navi";
import { useCurrentRoute } from "react-navi";

import style from "./Pagination.module.less";
import { Link, useLocalizer, useScreenWidthWithin } from "@/utils/hooks";

interface PatchedUIPaginationProps extends UIPaginationProps {
  /** `type` is the kind of link, e.g. "prevItem" */
  pageUrl: (newPage: number, type: string) => Partial<URLDescriptor>;
}

class PatchedUIPagination extends UIPagination {
  constructor(props: PatchedUIPaginationProps) {
    super(props);

    const originalHandleItemOverrides: Function = this["handleItemOverrides"];
    this["handleItemOverrides"] = (active: boolean, type: string, value: number) => {
      const originalOverrider = originalHandleItemOverrides(active, type, value);
      const isEllipsisItem = type === "ellipsisItem";
      return (predefinedProps: unknown) => ({
        ...originalOverrider(predefinedProps),
        as: isEllipsisItem ? "span" : Link,
        href: isEllipsisItem ? undefined : this.props.pageUrl(value, type),
        onClick: undefined
      });
    };
  }
}

interface PaginationProps {
  totalCount: number;
  itemsPerPage: number;
  currentPage: number;
  /** `null` is the list from its top, for one whose pages tell their `neighbours` */
  pageUrl: (newPage: number | null) => Partial<URLDescriptor>;
  /**
   * Whether entries come before and after those on this page. The count alone can't tell that of a list whose entries
   * may be added or removed while somebody reads it page by page.
   */
  neighbours?: { before: boolean; after: boolean };
}

/** Whether there is more to see than this page */
export const hasMorePages = ({
  totalCount,
  itemsPerPage,
  neighbours
}: Pick<PaginationProps, "totalCount" | "itemsPerPage" | "neighbours">) =>
  totalCount > itemsPerPage || !!neighbours?.before || !!neighbours?.after;

export const Pagination: React.FC<PaginationProps> = observer(props => {
  const _ = useLocalizer("common.pagination");
  const { url } = useCurrentRoute();
  const { currentPage, neighbours } = props;
  const counted = Math.ceil(props.totalCount / props.itemsPerPage);
  const totalPages = !neighbours ? counted : neighbours.after ? Math.max(counted, currentPage + 1) : currentPage;
  const isFirst = neighbours ? !neighbours.before : currentPage === 1;
  // Entries that come before the first page: there's only the list from its top for them
  const hasTop = currentPage === 1 && !isFirst;
  const isLast = neighbours ? !neighbours.after : currentPage === totalPages;

  const screenWidthLessThan376 = useScreenWidthWithin(0, 376);
  const screenWidthLessThan425 = useScreenWidthWithin(0, 425);
  const screenWidthLessThan540 = useScreenWidthWithin(0, 540);
  const screenWidthLessThan640 = useScreenWidthWithin(0, 640);
  const screenWidthLessThan768 = useScreenWidthWithin(0, 768);
  const screenWidthLessThan880 = useScreenWidthWithin(0, 880);
  const screenWidthLessThan1024 = useScreenWidthWithin(0, 1024);

  let siblingRange: number, size: string;
  if (screenWidthLessThan376) {
    siblingRange = 0;
    size = "small";
  } else if (screenWidthLessThan425) {
    siblingRange = 0;
  } else if (screenWidthLessThan540) {
    siblingRange = 1;
  } else if (screenWidthLessThan640) {
    siblingRange = 2;
  } else if (screenWidthLessThan768) {
    siblingRange = 3;
  } else if (screenWidthLessThan880) {
    siblingRange = 4;
  } else if (screenWidthLessThan1024) {
    siblingRange = 5;
  } else {
    siblingRange = 6;
  }

  const element = (
    <PatchedUIPagination
      className={style.pagination}
      activePage={currentPage}
      size={size}
      siblingRange={siblingRange}
      ellipsisItem={{ content: "...", disabled: true, icon: true }}
      firstItem={null}
      lastItem={null}
      prevItem={{
        content: <Icon name="chevron left" />,
        icon: true,
        disabled: isFirst,
        "aria-label": hasTop ? _(".top") : _(".previous")
      }}
      nextItem={{
        content: <Icon name="chevron right" />,
        icon: true,
        disabled: isLast,
        "aria-label": _(".next")
      }}
      totalPages={totalPages}
      pageUrl={(newPage: number, type: string) => ({
        pathname: url.pathname,
        ...props.pageUrl(hasTop && type === "prevItem" ? null : newPage)
      })}
    />
  );

  return element;
});

interface SimplePaginationProps {
  className?: string;
  hasPrevPage: boolean;
  hasNextPage: boolean;
  pageUrl: (direction: -1 | 1) => Partial<URLDescriptor>;
}

export const SimplePagination: React.FC<SimplePaginationProps> = observer(props => {
  const _ = useLocalizer("common.pagination");
  return (
    <div className={style.wrapper + (props.className ? " " + props.className : "")}>
      <PatchedUIPagination
        className={style.pagination + " " + style.simple}
        activePage={2}
        siblingRange={0}
        firstItem={null}
        lastItem={null}
        prevItem={{
          content: <Icon name="chevron left" />,
          icon: true,
          disabled: !props.hasPrevPage,
          "aria-label": _(".previous")
        }}
        nextItem={{
          content: <Icon name="chevron right" />,
          icon: true,
          disabled: !props.hasNextPage,
          "aria-label": _(".next")
        }}
        totalPages={3}
        pageUrl={(page: unknown) => props.pageUrl((Number(page) - 2) as 1 | -1)}
      />
    </div>
  );
});

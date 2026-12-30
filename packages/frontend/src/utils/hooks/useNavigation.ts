import React, { useEffect, useRef, useState } from "react";
import { makeObservable, observable } from "mobx";
import { useNavigation, Link as NaviLink } from "react-navi";
import { LinkProps } from "react-navi/dist/types/Link";

import { useLocalizer } from "./useLocalizer";

class ConfirmNavigationState {
  constructor() {
    makeObservable(this);
  }

  /** Pages with unsaved changes */
  @observable
  count = 0;

  /** Those of them that would lose the changes when the page is shown anew */
  @observable
  lostOnReload = 0;
}

const confirmNavigationState = new ConfirmNavigationState();

window.addEventListener("beforeunload", e => {
  if (confirmNavigationState.count > 0) {
    e.preventDefault();
    e.returnValue = "";
    return "";
  }
});

function useNavigationConfirm() {
  const _ = useLocalizer("common");

  return function confirmNavigation(reloadOnly = false) {
    if ((reloadOnly ? confirmNavigationState.lostOnReload : confirmNavigationState.count) > 0) {
      return confirm(_(".confirm_navigation"));
    }

    return true;
  };
}

export function useNavigationChecked() {
  const navigation = useNavigation();
  const confirmNavigation = useNavigationConfirm();

  function wrap<Method extends keyof typeof navigation>(method: Method): (typeof navigation)[Method] {
    return function () {
      if (!confirmNavigation()) return;
      return (navigation[method] as Function).apply(navigation, arguments);
    } as any;
  }

  return {
    goBack: wrap("goBack"),
    navigate: wrap("navigate"),
    refresh: wrap("refresh"),
    /** Shows the same page anew after `change`, e.g. of the site's language. Changes that the page keeps aren't asked about. */
    reload(change: () => void) {
      if (!confirmNavigation(true)) return;
      change();
      navigation.refresh();
    },
    subscribe: navigation.subscribe.bind(navigation),
    unconfirmed: {
      goBack: navigation.goBack.bind(navigation),
      navigate: navigation.navigate.bind(navigation),
      refresh: navigation.refresh.bind(navigation)
    }
  };
}

/** `keptOnReload`: the page finds its unsaved changes again when it is shown anew */
export function useConfirmNavigation(keptOnReload = false): [boolean, (confirm: boolean) => void] {
  const refConfirm = useRef<boolean>(false);
  const [stateConfirm, setStateConfirm] = useState(false);

  function count(change: 1 | -1) {
    confirmNavigationState.count += change;
    if (!keptOnReload) confirmNavigationState.lostOnReload += change;
  }

  useEffect(
    () => () => {
      if (refConfirm.current) count(-1);
    },
    []
  );

  return [
    stateConfirm,
    (confirm: boolean) => {
      if (confirm != refConfirm.current) {
        refConfirm.current = confirm;
        setStateConfirm(confirm);

        count(confirm ? 1 : -1);
      }
    }
  ];
}

export const Link: React.FC<LinkProps> = props => {
  const confirmNavigation = useNavigationConfirm();

  return React.createElement(NaviLink, {
    ...props,
    onClick: e => {
      if (!confirmNavigation()) e.preventDefault();
      if (props.onClick) return props.onClick(e);
    }
  });
};

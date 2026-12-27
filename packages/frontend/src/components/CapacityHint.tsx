import React, { useEffect, useState } from "react";
import { Icon } from "semantic-ui-react";
import { observer } from "mobx-react";

import style from "./CapacityHint.module.less";

import { appState } from "@/appState";
import { extensionApi } from "@/utils/extensionApi";

interface CapacityHintProps {
  role: "Submission" | "Hack" | "SelfEvalPrepare" | "SelfEval" | "AiExecution";
  /** "32" for 32-bit C and C++ programs */
  architecture?: "64" | "32";
}

/** One line before work that keeps a judge busy: tasks are waiting, or no judge can run this kind. Nothing depends on it. */
const CapacityHint: React.FC<CapacityHintProps> = ({ role, architecture = "64" }) => {
  const [message, setMessage] = useState("");
  const { locale } = appState;
  const userId = appState.currentUser?.id;
  useEffect(() => {
    setMessage("");
    if (!userId) return undefined;
    const controller = new AbortController();
    extensionApi("capacity/hint", { role, architecture, locale }, { signal: controller.signal })
      // An unknown state says nothing that would help the reader
      .then(({ state, message }) => setMessage(["waiting", "unavailable"].includes(state) ? message : ""))
      .catch(() => undefined);
    return () => controller.abort();
  }, [role, architecture, locale, userId]);
  return (
    <p className={style.hint} role="status">
      {message && (
        <>
          <Icon name="hourglass half" aria-hidden="true" />
          {message}
        </>
      )}
    </p>
  );
};

export default observer(CapacityHint);

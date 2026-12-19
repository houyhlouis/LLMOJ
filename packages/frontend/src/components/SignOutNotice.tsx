import React, { useEffect, useState } from "react";
import { observer } from "mobx-react";
import { Message } from "semantic-ui-react";

import { appState } from "@/appState";
import { useLocalizer } from "@/utils/hooks";
import { clearSignOutNotice, signOutNoticeKind } from "@/utils/signOutNotice";

/** On the page after signing out, when the server couldn't confirm that the session ended on its side */
let SignOutNotice: React.FC = () => {
  const _ = useLocalizer("common");
  const [kind] = useState(signOutNoticeKind);
  const [pending, setPending] = useState(kind !== null);
  // Reloading this page again says nothing more
  useEffect(() => clearSignOutNotice(), []);
  // The token, not the user: the user shown first may come from the cache of the session that just ended
  const signedIn = !!appState.token;
  useEffect(() => {
    if (signedIn) setPending(false);
  }, [signedIn]);
  if (!pending || signedIn) return null;

  return (
    <Message warning role="status" onDismiss={() => setPending(false)}>
      <Message.Header>{_(`.sign_out_${kind}.header`)}</Message.Header>
      <p>{_(`.sign_out_${kind}.message`)}</p>
    </Message>
  );
};

SignOutNotice = observer(SignOutNotice);

export default SignOutNotice;

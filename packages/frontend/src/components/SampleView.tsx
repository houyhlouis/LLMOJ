import React, { useEffect, useRef, useState } from "react";
import { Button, Grid, Header, Segment } from "semantic-ui-react";
import { observer } from "mobx-react";

import style from "./SampleView.module.less";

import { useLocalizer } from "@/utils/hooks";
import copyToClipboard from "@/utils/copyToClipboard";
import toast from "@/utils/toast";
import { EmojiRenderer } from "./EmojiRenderer";

interface SampleViewProps {
  input: string;
  output: string;
}

/**
 * One sample of a problem: the input and the output, each labeled, each with its own Copy, and each scrolling sideways
 * in its own box, so a long line is readable on a phone. The text can also be selected.
 */
let SampleView: React.FC<SampleViewProps> = props => {
  const _ = useLocalizer("problem");
  const [copied, setCopied] = useState<"input" | "output" | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(null);
  useEffect(() => () => clearTimeout(timer.current), []);

  async function copy(part: "input" | "output", text: string) {
    if (await copyToClipboard(text)) {
      setCopied(part);
      clearTimeout(timer.current);
      timer.current = setTimeout(() => setCopied(null), 3000);
    } else toast.error(_(".sample.failed_to_copy"));
  }

  // Samples with no output show the input alone
  const parts: ("input" | "output")[] = props.output === "" ? ["input"] : ["input", "output"];
  return (
    <Grid columns="equal" stackable className={style.grid}>
      <Grid.Row>
        {parts.map(part => (
          <Grid.Column key={part} className={style.part}>
            <div className={style.header}>
              <Header size="small">{_(`.sample.${part}`)}</Header>
              <Button
                type="button"
                basic
                compact
                size="mini"
                aria-label={`${_(".sample.copy")}: ${_(`.sample.${part}`)}`}
                onClick={() => copy(part, props[part])}
              >
                {copied === part ? _(".sample.copied") : _(".sample.copy")}
              </Button>
            </div>
            <Segment className={style.data}>
              <EmojiRenderer>
                <pre tabIndex={0} role="region" aria-label={_(`.sample.${part}`)}>
                  <code>{props[part]}</code>
                </pre>
              </EmojiRenderer>
            </Segment>
          </Grid.Column>
        ))}
      </Grid.Row>
    </Grid>
  );
};

SampleView = observer(SampleView);

export default SampleView;

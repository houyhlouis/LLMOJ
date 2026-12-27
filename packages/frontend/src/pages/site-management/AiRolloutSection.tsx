import React, { useEffect, useRef, useState } from "react";
import { Button, Form, Header, Message } from "semantic-ui-react";
import { observer } from "mobx-react";

import { appState } from "@/appState";
import formatDateTime from "@/utils/formatDateTime";
import formatFileSize from "@/utils/formatFileSize";
import { useLocalizer, usePoll } from "@/utils/hooks";
import {
  AI_SHARES,
  AI_WORK,
  AiChoice,
  AiRollout,
  AiRolloutRequestError,
  AiRolloutRule,
  AiStopReason,
  getAiRollout,
  InvalidSiteSettingsResponse,
  reportAiIncident,
  updateAiRollout
} from "./api";
import style from "./SiteManagementPage.module.less";

type Rule = Omit<AiRolloutRule, "accountIds"> & { accounts: string };
interface Draft {
  stopAgent: boolean;
  stopGraph: boolean;
  rules: Rule[];
}
const MAX_ACCOUNTS = 1000;
const REFRESH_MS = 30000;
const INCIDENTS: AiStopReason[] = ["incorrectActivation", "publicationCheck"];

const toDraft = ({ stopAgent, stopGraph, rules }: AiRollout): Draft => ({
  ...{ stopAgent, stopGraph },
  rules: AI_WORK.map(work => {
    const { accountIds, ...rule } = rules.find(entry => entry.work === work);
    return { ...rule, accounts: accountIds.join(", ") };
  })
});

/** The numbers somebody typed, or null if one isn't an account's */
export function accountIdsOf(text: string): number[] | null {
  const ids = text
    .split(/[\s,，、]+/)
    .filter(Boolean)
    .map(part => (/^\d+$/.test(part) ? Number(part) : NaN));
  return ids.length <= MAX_ACCOUNTS &&
    new Set(ids).size === ids.length &&
    ids.every(id => Number.isSafeInteger(id) && id > 0)
    ? ids
    : null;
}

const isOutdated = (error: unknown) =>
  error instanceof AiRolloutRequestError && error.result.requestErrorCode === "AI_ROLLOUT_CHANGED";

const choiceKey = (choice: AiChoice | null) => (choice ? `${choice.engine}${choice.agent ? "-agent" : ""}` : "skip");
const choiceOf = (key: string): AiChoice | null =>
  key === "skip" ? null : { engine: key.startsWith("graph") ? "graph" : "legacy", agent: key.endsWith("-agent") };

/**
 * Who gets the graph engine and the agent for new jobs, what has stopped them and why. Jobs that have begun keep their
 * engine whatever is chosen here.
 */
export default observer(function AiRolloutSection({
  refreshKey,
  onSaved
}: {
  /** Changes when the AI pause was changed elsewhere on the page */
  refreshKey?: unknown;
  onSaved?: () => void;
}) {
  const _ = useLocalizer("site_management");
  const [rollout, setRollout] = useState<AiRollout>(null),
    [draft, setDraft] = useState<Draft>(null),
    [pending, setPending] = useState(false),
    [error, setError] = useState(""),
    [message, setMessage] = useState(""),
    // The settings were changed by somebody else while this draft was made
    [outdated, setOutdated] = useState(false),
    [incident, setIncident] = useState<AiStopReason>(null);
  const saving = useRef(false);

  const text = (value: Draft) => value && JSON.stringify(value);
  const dirty = !!draft && text(draft) !== text(toDraft(rollout));

  function errorMessage(value: unknown) {
    if (value instanceof InvalidSiteSettingsResponse) return _(".invalid_response");
    if (!(value instanceof AiRolloutRequestError)) return _(".request_failed");
    return isOutdated(value) ? _(".rollout.changed") : value.result.requestError(_);
  }
  function adopt(value: AiRollout) {
    setRollout(value);
    setDraft(toDraft(value));
    setOutdated(false);
  }

  const latest = useRef({ rollout, dirty });
  latest.current = { rollout, dirty };
  const readAgain = usePoll(
    async signal => {
      try {
        const value = await getAiRollout(signal);
        if (signal.aborted || saving.current) return;
        const before = latest.current;
        if (!before.dirty) adopt(value);
        else {
          // What is being typed stays, and can't be saved over what somebody else has changed
          setOutdated(value.revision !== before.rollout.revision);
          const { stops, signals, limits } = value;
          setRollout({ ...before.rollout, stops, signals, limits });
        }
        setError(previous => (before.rollout ? previous : ""));
      } catch (value) {
        if (!signal.aborted && !latest.current.rollout) setError(errorMessage(value));
      }
    },
    [refreshKey],
    { intervalMs: REFRESH_MS, hiddenIntervalMs: null }
  );

  async function send(request: () => Promise<AiRollout>, done: string) {
    if (!appState.currentUser?.isAdmin || saving.current) return;
    saving.current = true;
    setPending(true);
    setError("");
    setMessage("");
    try {
      adopt(await request());
      setMessage(done);
      onSaved?.();
    } catch (value) {
      setError(errorMessage(value));
      if (isOutdated(value)) setOutdated(true);
    }
    saving.current = false;
    setPending(false);
  }

  const accounts = draft?.rules.map(rule => accountIdsOf(rule.accounts));
  const invalid = accounts?.findIndex(ids => !ids) ?? -1;
  const save = () => {
    if (invalid >= 0) {
      setError(_(".rollout.invalid"));
      return document.getElementById(`ai-rollout-${draft.rules[invalid].work}-accounts`)?.focus();
    }
    const { stopAgent, stopGraph, rules } = draft;
    const { revision, paused } = rollout;
    return send(
      () =>
        updateAiRollout({
          ...{ revision, paused, stopAgent, stopGraph },
          rules: rules.map(({ accounts: _accounts, ...rule }, index) => ({ ...rule, accountIds: accounts[index] }))
        }),
      _(".rollout.saved")
    );
  };
  const edit = (values: Partial<Draft>) => {
    if (saving.current) return;
    setDraft({ ...draft, ...values });
    setError("");
    setMessage("");
  };
  const editRule = (work: string, values: Partial<Rule>) =>
    edit({ rules: draft.rules.map(rule => (rule.work === work ? { ...rule, ...values } : rule)) });

  /** Which engine a group gets; `skip` is for groups that may have no rule of their own */
  const choice = (
    id: string,
    label: string,
    value: AiChoice | null,
    skip: boolean,
    onChange: (v: AiChoice) => void
  ) => {
    const keys = [...(skip ? ["skip"] : []), "legacy", "graph", "graph-agent"];
    if (!keys.includes(choiceKey(value))) keys.push(choiceKey(value));
    return (
      <Form.Field>
        <label htmlFor={id}>{label}</label>
        <select id={id} value={choiceKey(value)} disabled={pending} onChange={e => onChange(choiceOf(e.target.value))}>
          {keys.map(key => (
            <option key={key} value={key}>
              {_(`.rollout.choices.${key}`)}
            </option>
          ))}
        </select>
      </Form.Field>
    );
  };

  const limit = (value: number | null, unit?: (n: number) => string) =>
    value == null ? _(".rollout.no_limit") : unit ? unit(value) : value.toLocaleString();
  const { limits } = rollout ?? {};

  return (
    <section className={style.section} aria-label={_(".rollout.title")}>
      <Header as="h2">{_(".rollout.title")}</Header>
      <p>{_(".rollout.introduction")}</p>
      {error && <Message negative role="alert" content={error} />}
      {message && <Message positive role="status" content={message} />}
      {outdated && (
        <Message warning role="alert">
          <p>{_(".rollout.changed")}</p>
          <Button
            type="button"
            size="small"
            onClick={() => {
              setDraft(toDraft(rollout));
              setError("");
              // Now that nothing is being typed, the next reading replaces everything
              latest.current.dirty = false;
              readAgain();
            }}
          >
            {_(".rollout.reload")}
          </Button>
        </Message>
      )}
      {rollout && (
        <>
          <div role="alert" className={style.stops}>
            {rollout.stops.map(({ target, at, reason }) => (
              <Message key={target} warning>
                <Message.Header>{_(`.rollout.stopped.${target}`)}</Message.Header>
                <p>
                  {_(`.rollout.reasons.${reason}`)} · {formatDateTime(at)[1]}
                </p>
              </Message>
            ))}
          </div>
          <Form onSubmit={event => event.preventDefault()}>
            {(["stopAgent", "stopGraph"] as const).map(key => (
              <Form.Checkbox
                key={key}
                id={`ai-rollout-${key}`}
                toggle
                label={_(`.rollout.${key}`)}
                checked={draft[key]}
                disabled={pending}
                onChange={(_e, { checked }) => edit({ [key]: !!checked })}
              />
            ))}
            <p className={style.note}>{_(".rollout.stop_notes")}</p>

            {draft.rules.map((rule, index) => {
              const { work } = rule;
              const id = `ai-rollout-${work}`;
              return (
                <fieldset key={work} className={style.rollout} disabled={pending}>
                  <legend>{_(`.rollout.works.${work}`)}</legend>
                  <Form.Checkbox
                    id={`${id}-enabled`}
                    label={_(".rollout.own")}
                    checked={rule.enabled}
                    onChange={(_e, { checked }) => editRule(work, { enabled: !!checked })}
                  />
                  {!rule.enabled ? (
                    <p className={style.note}>
                      {_(`.rollout.defaults.${limits.engine}${limits.agent ? "-agent" : ""}`)}
                    </p>
                  ) : (
                    <>
                      {choice(`${id}-administrators`, _(".rollout.administrators"), rule.administrators, true, value =>
                        editRule(work, { administrators: value })
                      )}
                      {choice(`${id}-listed`, _(".rollout.listed"), rule.listed, true, value =>
                        editRule(work, { listed: value })
                      )}
                      {rule.listed && (
                        <Form.Input
                          id={`${id}-accounts`}
                          label={_(".rollout.accounts")}
                          inputMode="numeric"
                          autoComplete="off"
                          value={rule.accounts}
                          error={!accounts[index]}
                          onChange={(_e, { value }) => editRule(work, { accounts: value })}
                        />
                      )}
                      <Form.Group widths="equal">
                        <Form.Field>
                          <label htmlFor={`${id}-share`}>{_(".rollout.share")}</label>
                          <select
                            id={`${id}-share`}
                            value={rule.share}
                            onChange={e => editRule(work, { share: Number(e.target.value) as Rule["share"] })}
                          >
                            {AI_SHARES.map(share => (
                              <option key={share} value={share}>
                                {share} %
                              </option>
                            ))}
                          </select>
                        </Form.Field>
                        {rule.share > 0 &&
                          choice(`${id}-sample`, _(".rollout.sample"), rule.sample, false, value =>
                            editRule(work, { sample: value })
                          )}
                      </Form.Group>
                      {["data", "protocol"].includes(work) && (
                        <Form.Checkbox
                          id={`${id}-review`}
                          label={_(".rollout.review")}
                          checked={rule.review}
                          onChange={(_e, { checked }) => editRule(work, { review: !!checked })}
                        />
                      )}
                      <p className={style.note}>{_(".rollout.others")}</p>
                    </>
                  )}
                </fieldset>
              );
            })}
            <div className={style.actions}>
              <Button type="button" primary loading={pending} disabled={pending || !dirty || outdated} onClick={save}>
                {_(".save")}
              </Button>
            </div>
          </Form>

          <Header as="h3">{_(".rollout.signals.title")}</Header>
          <p className={style.note}>{_(".rollout.signals.notes")}</p>
          {rollout.signals.length ? (
            <ul className={style.signals}>
              {rollout.signals.map(({ target, reason, count, total, minimum, percent, minimumAccounts, excluded }) => (
                <li key={`${target}-${reason}`}>
                  <strong>{_(`.rollout.targets.${target}`)}</strong> · {_(`.rollout.reasons.${reason}`)}:{" "}
                  {total
                    ? _(".rollout.signals.count", { count: count.toLocaleString(), total: total.toLocaleString() })
                    : _(".rollout.signals.none")}
                  <small>
                    {_(".rollout.signals.threshold", { percent: String(percent), minimum: String(minimum) })}
                    {minimumAccounts > 1 &&
                      _(".rollout.signals.accounts", { accounts: minimumAccounts.toLocaleString() })}
                  </small>
                  {excluded > 0 && (
                    <small>{_(".rollout.signals.excluded", { excluded: excluded.toLocaleString() })}</small>
                  )}
                </li>
              ))}
            </ul>
          ) : (
            <p>{_(".rollout.signals.none")}</p>
          )}

          {incident ? (
            <Message warning>
              <Message.Header>{_(".rollout.incident.question")}</Message.Header>
              <Form onSubmit={event => event.preventDefault()}>
                <Form.Field>
                  <label htmlFor="ai-rollout-incident">{_(".rollout.incident.reason")}</label>
                  <select
                    id="ai-rollout-incident"
                    value={incident}
                    disabled={pending}
                    onChange={e => setIncident(e.target.value as AiStopReason)}
                  >
                    {INCIDENTS.map(reason => (
                      <option key={reason} value={reason}>
                        {_(`.rollout.reasons.${reason}`)}
                      </option>
                    ))}
                  </select>
                </Form.Field>
              </Form>
              <div className={style.actions}>
                <Button
                  type="button"
                  negative
                  disabled={pending}
                  onClick={async () => {
                    await send(() => reportAiIncident(rollout.revision, incident), _(".rollout.incident.done"));
                    setIncident(null);
                  }}
                >
                  {_(".rollout.incident.confirm")}
                </Button>
                <Button type="button" disabled={pending} onClick={() => setIncident(null)}>
                  {_(".rollout.incident.cancel")}
                </Button>
              </div>
            </Message>
          ) : (
            <Button type="button" size="small" disabled={pending} onClick={() => setIncident(INCIDENTS[0])}>
              {_(".rollout.incident.open")}
            </Button>
          )}

          <details className={style.limits}>
            <summary>{_(".rollout.limits.title")}</summary>
            <dl>
              {(
                [
                  ["turns", limit(limits.turns)],
                  ["toolCalls", limit(limits.toolCalls)],
                  ["context", limit(limits.context)],
                  ["workspace", limit(limits.workspaceBytes, n => formatFileSize(n, 1))],
                  ["jobSeconds", limit(limits.jobSeconds)],
                  ["jobRequests", limit(limits.jobRequests || null)],
                  ["artifactDays", limit(limits.artifactDays)],
                  ["traceDays", limit(limits.traceDays)],
                  ["verification", limits.verification],
                  ["execution", limits.execution],
                  ["providerRetention", limits.providerRetention]
                ] as [string, string][]
              ).map(([key, value]) => (
                <React.Fragment key={key}>
                  <dt>{_(`.rollout.limits.${key}`)}</dt>
                  <dd>{value}</dd>
                </React.Fragment>
              ))}
            </dl>
            <div className={style.usageTable}>
              <table className="ui very basic very compact unstackable table">
                <thead>
                  <tr>
                    {["task", "turns", "toolCalls", "jobSeconds", "tokens", "outputTokens", "cost"].map(key => (
                      <th key={key} scope="col">
                        {_(`.rollout.limits.${key}`)}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {limits.tasks.map(task => (
                    <tr key={task.task}>
                      <th scope="row">{task.task}</th>
                      {[task.turns, task.toolCalls, task.wallSeconds, task.tokens, task.outputTokens, task.cost].map(
                        (value, column) => (
                          <td key={column}>{limit(value)}</td>
                        )
                      )}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </details>
        </>
      )}
    </section>
  );
});

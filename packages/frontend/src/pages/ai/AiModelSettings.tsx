import React, { useEffect, useRef, useState } from "react";
import { Button, Form, Header, Message } from "semantic-ui-react";
import { observer } from "mobx-react";
import { appState } from "@/appState";
import { aiCall, aiText } from "./api";
import AiModelCheck from "./AiModelCheck";
import {
  allowedRetentions,
  cleanPreferences,
  formatCount,
  formatMoney,
  Limits,
  limits,
  ModelPrices,
  ModelSettings,
  parseLimit,
  Preferences,
  Retention,
  retentions,
  roles,
  sessionTools,
  tasks,
  withoutRoles
} from "./modelSettings";
import style from "./Ai.module.less";

const limitFields = Object.keys(limits) as (keyof Limits)[];
const same = (a: Preferences, b: Preferences) =>
  JSON.stringify(cleanPreferences(a)) === JSON.stringify(cleanPreferences(b));

/** The saved model's compatibility check, and what an owner may change beyond the basic form. Nobody needs either before the first job. */
const ROLES_ID = "ai-models-by-role";
const roleNames = (names: string[]) =>
  names.map(name => (roles[name] ? aiText(...roles[name]) : name)).join(aiText("、", ", "));

export default observer(function AiModelSettings({
  ready,
  unsaved,
  version
}: {
  /** A provider, key and model are saved */
  ready: boolean;
  /** The basic form differs from what is saved */
  unsaved: boolean;
  /** Grows with every save of the basic form */
  version: number;
}) {
  const [settings, setSettings] = useState<ModelSettings>(null),
    [draft, setDraft] = useState<Preferences>({}),
    [loadError, setLoadError] = useState("");
  const latest = useRef(0);
  // Edits survive a reload: only the revision and what the server knows are replaced
  const load = async (keepDraft = true) => {
    const turn = ++latest.current;
    try {
      const value = await aiCall<ModelSettings>("modelSettings");
      if (turn !== latest.current) return;
      setLoadError("");
      setDraft(previous =>
        keepDraft && settings && !same(previous, settings.preferences)
          ? withoutRoles(previous, value.resetRoles)
          : value.preferences
      );
      setSettings(value);
    } catch (e) {
      if (turn === latest.current) setLoadError(e.message);
    }
  };
  useEffect(() => {
    if (ready) void load();
    return () => {
      latest.current++;
    };
  }, [ready, version]);

  if (!ready)
    return (
      <p className={style.notes}>
        {aiText("请先保存服务商、API 密钥和模型。", "Save a provider, API key and model to get started.")}
      </p>
    );
  if (loadError && !settings)
    return (
      <Message negative>
        <p>
          {aiText("无法加载高级设置。", "Couldn't load the advanced settings.")} {loadError}
        </p>
        <Button type="button" size="small" onClick={() => load()}>
          {aiText("重新加载", "Reload")}
        </Button>
      </Message>
    );
  if (!settings) return <p role="status">{aiText("正在加载 AI 设置…", "Loading AI settings…")}</p>;
  const main = settings.roles.find(({ role }) => role === "default");
  return (
    <section className={style.modelSettings}>
      <Header as="h2" size="small">
        {aiText("兼容性", "Compatibility")}
      </Header>
      {main?.status === "unchecked" && (
        <p className={style.notes}>
          {aiText(
            "可以开始使用。兼容性检查为可选项，会向服务商发送少量测试请求。",
            "Ready to use. Compatibility checks are optional and send a few test requests to the provider."
          )}
        </p>
      )}
      {main && <AiModelCheck settings={settings} model={main} unsaved={unsaved} onRefresh={load} />}
      <div role="status">
        {settings.resetRoles?.length > 0 && (
          <Message info>
            <p>
              {aiText(
                `${roleNames(settings.resetRoles)} 已改用默认模型。用量上限和留存设置保持不变。`,
                `${roleNames(settings.resetRoles)} now use the default model. Your limits and retention settings are unchanged.`
              )}
            </p>
            <Button
              type="button"
              size="small"
              onClick={() => {
                const heading = document.getElementById(ROLES_ID);
                heading.closest("details").open = true;
                heading.focus();
              }}
            >
              {aiText("查看各角色使用的模型", "View models by role")}
            </Button>
          </Message>
        )}
      </div>
      <Advanced
        settings={settings}
        draft={draft}
        unsavedModel={unsaved}
        onChange={setDraft}
        onSaved={value => {
          latest.current++;
          setSettings(value);
          setDraft(value.preferences);
        }}
        onReload={load}
      />
    </section>
  );
});

function Advanced({
  settings,
  draft,
  unsavedModel,
  onChange,
  onSaved,
  onReload
}: {
  settings: ModelSettings;
  draft: Preferences;
  unsavedModel: boolean;
  onChange: (value: Preferences) => void;
  onSaved: (value: ModelSettings) => void;
  onReload: () => Promise<void>;
}) {
  const [pending, setPending] = useState(false),
    [error, setError] = useState(""),
    [saved, setSaved] = useState(false),
    // The server has newer settings, or nobody knows what it has
    [reload, setReload] = useState(false),
    // Limits as typed, so that a half-typed number isn't changed under the cursor
    [typed, setTyped] = useState<Record<string, string>>({});
  const dirty = !same(draft, settings.preferences);
  const invalid = Object.entries(typed).find(
    ([key, text]) => parseLimit(key.split(".")[1] as keyof Limits, text) === null
  );
  const change = (value: Partial<Preferences>) => {
    setSaved(false);
    onChange({ ...draft, ...value });
  };
  const save = async () => {
    if (invalid) {
      document.getElementById(`ai-limit-${invalid[0]}`)?.focus();
      return;
    }
    setPending(true);
    setError("");
    try {
      const value = await aiCall<ModelSettings>("saveModelSettings", {
        revision: settings.revision,
        preferences: cleanPreferences(draft)
      });
      setTyped({});
      setReload(false);
      setSaved(true);
      onSaved(value);
    } catch (e) {
      // Refused for another reason than its content, or lost on the way: look at what is saved first
      setReload(e.code === "MODEL_SETTINGS_CHANGED" || !e.code);
      setError(
        e.code
          ? e.message
          : `${e.message} ${aiText("保存状态未知。请重新加载并确认后再保存。", "Save status unknown. Reload to check before saving again.")}`
      );
    } finally {
      setPending(false);
    }
  };
  return (
    <details className={style.foldout}>
      <summary>
        {aiText("高级设置", "Advanced")}
        {dirty && ` · ${aiText("有未保存的更改", "Unsaved changes")}`}
      </summary>
      <Form onSubmit={e => e.preventDefault()} autoComplete="off">
        <Roles
          settings={settings}
          draft={draft}
          unsavedModel={unsavedModel || dirty}
          onChange={change}
          onReload={onReload}
        />
        <Behaviour settings={settings} draft={draft} onChange={change} />
        <Budgets settings={settings} draft={draft} typed={typed} onTyped={setTyped} onChange={change} />
        {appState.currentUser?.isAdmin && <SessionTools />}
        <div aria-live="polite">
          {error && (
            <Message negative>
              <p>{error}</p>
              {reload && (
                <Button
                  type="button"
                  size="small"
                  onClick={async () => {
                    await onReload();
                    setReload(false);
                    setError("");
                  }}
                >
                  {aiText("重新加载", "Reload")}
                </Button>
              )}
            </Message>
          )}
          {saved && !dirty && <Message positive>{aiText("设置已保存。", "Settings saved.")}</Message>}
        </div>
        <div className={style.actions}>
          <Button type="button" primary loading={pending} disabled={pending || !dirty || reload} onClick={save}>
            {aiText("保存高级设置", "Save advanced settings")}
          </Button>
          <Button
            type="button"
            disabled={pending || same(draft, {})}
            onClick={() => {
              setTyped({});
              setSaved(false);
              onChange({});
            }}
          >
            {aiText("使用站点默认值", "Use site defaults")}
          </Button>
        </div>
      </Form>
    </details>
  );
}

function SessionTools() {
  return (
    <details className={style.foldout}>
      <summary>{aiText("会话工具说明", "How session tools work")}</summary>
      <p className={style.notes}>
        {aiText(
          "服务器按任务和角色选择工具。兼容性检查不会授予访问权限。",
          "The server selects tools for each task and role. A compatibility check grants no access."
        )}
      </p>
      {sessionTools.map(({ name, note, tools }) => (
        <section key={name[1]}>
          <h4>{aiText(...name)}</h4>
          {note && <p className={style.notes}>{aiText(...note)}</p>}
          <ul className={style.runList}>
            {tools.map(tool => (
              <li key={tool[1]}>{aiText(...tool)}</li>
            ))}
          </ul>
        </section>
      ))}
    </details>
  );
}

interface SectionProps {
  settings: ModelSettings;
  draft: Preferences;
  onChange: (value: Partial<Preferences>) => void;
}

/** One role at a time: which model it uses, and that model's check and prices. */
function Roles({
  settings,
  draft,
  unsavedModel,
  onChange,
  onReload
}: SectionProps & { unsavedModel: boolean; onReload: () => Promise<void> }) {
  const [role, setRole] = useState("solver");
  const chosen = draft.roles?.[role];
  const inherited = settings.roles.find(row => row.role === "default");
  const saved = settings.roles.find(row => row.role === role);
  const update = (value: { model: string; reasoning?: string }) => {
    const next = { ...draft.roles };
    if (value) next[role] = value;
    else delete next[role];
    onChange({ roles: next });
  };
  const own = Object.entries(draft.roles ?? {}).filter(([, value]) => value.model.trim());
  return (
    <fieldset className={style.settingsGroup}>
      <legend id={ROLES_ID} tabIndex={-1}>
        {aiText("各角色使用的模型", "Models by role")}
      </legend>
      <p className={style.notes}>
        {aiText(
          "所有角色默认使用已保存的模型，也可以为某个角色选择同一服务商的其他模型。",
          "All roles use your saved model unless you choose another model from the same provider."
        )}
      </p>
      {own.length > 0 && (
        <ul className={style.overrides}>
          {own.map(([name, value]) => (
            <li key={name}>
              <Button type="button" basic compact size="tiny" onClick={() => setRole(name)}>
                {`${roles[name] ? aiText(...roles[name]) : name} · ${value.model}${value.reasoning ? ` · ${value.reasoning}` : ""}`}
              </Button>
            </li>
          ))}
        </ul>
      )}
      <Form.Group widths="equal">
        <Form.Select
          label={aiText("角色", "Role")}
          value={role}
          options={Object.entries(roles)
            .filter(([name]) => name !== "default")
            .map(([value, name]) => ({ value, text: aiText(...name) }))}
          onChange={(_e, { value }) => setRole(String(value))}
        />
        <Form.Input
          label={aiText("模型", "Model")}
          maxLength={200}
          value={chosen?.model ?? ""}
          placeholder={inherited?.model}
          onChange={(_e, { value }) => update(value ? { ...chosen, model: value } : null)}
        />
        <Form.Input
          label={aiText("推理设置", "Reasoning")}
          maxLength={50}
          disabled={!chosen}
          value={chosen?.reasoning ?? ""}
          placeholder={inherited?.reasoning}
          onChange={(_e, { value }) => update({ ...chosen, reasoning: value })}
        />
      </Form.Group>
      {saved && saved.configured && (
        <AiModelCheck settings={settings} model={saved} unsaved={unsavedModel} onRefresh={onReload} />
      )}
      {saved?.prices && <Prices prices={saved.prices} model={saved.model} />}
    </fieldset>
  );
}

function Prices({ prices, model }: { prices: ModelPrices; model: string }) {
  const rates: [string, number | null][] = [
    [aiText("未缓存输入", "Uncached input"), prices.input],
    [aiText("缓存读取", "Cache read"), prices.read],
    [aiText("缓存写入", "Cache write"), prices.write],
    [aiText("输出", "Output"), prices.output],
    [aiText("推理", "Reasoning"), prices.reasoning]
  ];
  return (
    <p className={style.notes}>
      {aiText(
        `站点价格 · ${prices.date} · ${model} · 每百万 token：`,
        `Site prices · ${prices.date} · ${model} · per million tokens: `
      )}
      {rates.map(([name, value]) => `${name} ${formatMoney(value, prices.currency)}`).join(aiText("，", ", "))}
    </p>
  );
}

/** What the provider may keep, and what happens without a verified capability. */
function Behaviour({ settings, draft, onChange }: SectionProps) {
  const chosen = draft.retention ?? settings.siteRetention;
  return (
    <fieldset className={style.settingsGroup}>
      <legend>{aiText("服务商数据保留", "Provider retention")}</legend>
      <p className={style.notes}>
        {aiText(
          "你可以选择比站点更严格的设置。服务商自身的数据政策仍然适用。",
          "You can choose a stricter setting than the site allows. The provider's own data policy still applies."
        )}
      </p>
      <Form.Select
        label={aiText("保留范围", "What may be kept")}
        value={draft.retention ?? "site"}
        options={[
          {
            value: "site",
            text: aiText(
              `站点默认：${retentions[settings.siteRetention].name[0]}`,
              `Site default: ${retentions[settings.siteRetention].name[1]}`
            )
          },
          ...allowedRetentions(settings.siteRetention).map(value => ({
            value,
            text: aiText(...retentions[value].name)
          }))
        ]}
        onChange={(_e, { value }) => onChange({ retention: value === "site" ? undefined : (value as Retention) })}
      />
      <p className={style.notes}>{aiText(...retentions[chosen].note)}</p>
      <Form.Select
        label={aiText("能力未验证时", "When a capability is unverified")}
        value={draft.fallback ?? "action"}
        options={[
          {
            value: "action",
            text: aiText("尽可能每次使用一个经过校验的操作", "Use one validated action at a time when possible")
          },
          { value: "refuse", text: aiText("在产生费用前停止", "Stop before spending") }
        ]}
        onChange={(_e, { value }) => onChange({ fallback: value === "refuse" ? "refuse" : undefined })}
      />
      <p className={style.notes}>
        {aiText(
          "如果必需的能力不可用，任务会停止。",
          "Jobs with mandatory requirements stop if those capabilities are unavailable."
        )}
      </p>
    </fieldset>
  );
}

/** One kind of task at a time: the site's limits, the owner's own ones, and what applies in the end. */
function Budgets({
  settings,
  draft,
  typed,
  onTyped,
  onChange
}: SectionProps & { typed: Record<string, string>; onTyped: (value: Record<string, string>) => void }) {
  const [task, setTask] = useState("solve");
  const row = settings.budgets.find(budget => budget.task === task);
  const prices = settings.roles.find(({ role }) => role === "default")?.prices;
  const priced = !!prices && [prices.input, prices.output].every(value => value != null);
  const currency = prices?.currency ?? draft.currency ?? "";
  const own = draft.budgets?.[task] ?? {};
  const set = (field: keyof Limits, text: string) => {
    onTyped({ ...typed, [`${task}.${field}`]: text });
    const value = parseLimit(field, text);
    if (value === null) return;
    const next = { ...own };
    if (value === undefined) delete next[field];
    else next[field] = value;
    onChange({ budgets: { ...draft.budgets, [task]: next }, ...(field === "cost" && currency ? { currency } : {}) });
  };
  const show = (field: keyof Limits, value: number | null) =>
    field === "cost"
      ? value == null
        ? aiText("无额外上限", "No additional limit")
        : formatMoney(value, currency)
      : formatCount(value);
  return (
    <fieldset className={style.settingsGroup}>
      <legend>{aiText("各类任务的上限", "Limits by task")}</legend>
      <p className={style.notes}>
        {aiText(
          "留空以继承上限，填 0 表示不允许使用。站点、个人和任务上限中取最小值。",
          "Leave a field empty to inherit its limit. Zero means none allowed. The lowest site, personal or job limit applies."
        )}{" "}
        {aiText(
          "同一任务的所有会话共用任务额度，待确认的费用也计入其中。",
          "All sessions share the job’s limits. Pending charges count toward them."
        )}{" "}
        {aiText(
          "站点上限和价格由服务器设置。你可以在此调低个人上限。",
          "Site limits and prices are set on the server. Here you can lower your own limits."
        )}
      </p>
      <Form.Select
        label={aiText("任务", "Task")}
        value={task}
        options={settings.budgets.map(budget => ({
          value: budget.task,
          text: tasks[budget.task] ? aiText(...tasks[budget.task]) : budget.task
        }))}
        onChange={(_e, { value }) => setTask(String(value))}
      />
      {row && (
        <div className={style.limits} role="table" aria-label={aiText("各类任务的上限", "Limits by task")}>
          <div role="row">
            <span role="columnheader">{aiText("项目", "Limit")}</span>
            <span role="columnheader">{aiText("站点上限", "Site limit")}</span>
            <span role="columnheader">{aiText("我的上限", "My limit")}</span>
            <span role="columnheader">{aiText("实际上限", "Effective limit")}</span>
          </div>
          {limitFields.map(field => {
            const key = `${task}.${field}`;
            const text = typed[key] ?? (own[field] == null ? "" : String(own[field]));
            const wrong = parseLimit(field, text) === null;
            const name = `${aiText(...limits[field])}${field === "cost" && currency ? ` (${currency})` : ""}`;
            return (
              <div role="row" key={field}>
                <span role="rowheader">{name}</span>
                <span role="cell" data-label={aiText("站点上限", "Site limit")}>
                  {show(field, row.site[field])}
                </span>
                <span role="cell">
                  <Form.Input
                    id={`ai-limit-${key}`}
                    aria-label={aiText(`我的上限：${name}`, `My limit: ${name}`)}
                    inputMode={field === "cost" ? "decimal" : "numeric"}
                    // An existing cap can always be cleared, also when the site has no prices any more
                    disabled={field === "cost" && !priced && own.cost == null}
                    value={text}
                    placeholder={aiText("继承", "Inherited")}
                    error={
                      wrong
                        ? {
                            content: aiText(
                              "请输入不小于 0 的数字。",
                              field === "cost" ? "Enter a number from 0 up." : "Enter a whole number from 0 up."
                            )
                          }
                        : false
                    }
                    onChange={(_e, { value }) => set(field, value)}
                  />
                </span>
                <span role="cell" data-label={aiText("实际上限", "Effective limit")}>
                  {show(field, row.effective[field])}
                </span>
              </div>
            );
          })}
        </div>
      )}
      {!priced && (
        <p className={style.notes}>
          {aiText(
            "价格表不完整。设置费用上限前请联系管理员。",
            "No complete price table. Ask the administrator before setting a spending limit."
          )}
        </p>
      )}
    </fieldset>
  );
}

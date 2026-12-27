import React, { useEffect, useRef, useState } from "react";
import { Button, Icon, List, Message, Modal } from "semantic-ui-react";
import { observer } from "mobx-react";
import { appState } from "@/appState";
import formatDateTime from "@/utils/formatDateTime";
import { aiCall, aiText } from "./api";
import {
  capabilities,
  CapabilityResult,
  capabilityResults,
  CheckPreview,
  formatCount,
  formatMoney,
  ModelSettings,
  RoleModel
} from "./modelSettings";
import style from "./Ai.module.less";

const time = (value: string) => formatDateTime(value)[1];

function statusText({ status, check }: RoleModel): string {
  if (status === "current" && check) {
    const passed = Object.values(check.results).filter(result => result === "passed").length;
    return aiText(
      `已验证 ${passed} 项能力 · 检查于 ${time(check.checkedAt)} · ${time(check.expiresAt)} 到期`,
      `${passed} capabilities verified · Checked ${time(check.checkedAt)} · Expires ${time(check.expiresAt)}`
    );
  }
  if (status === "stale")
    return aiText(
      "设置、模型或适配器已更改。请重新检查以验证能力。",
      "The settings, model or adapter changed. Check again to verify capabilities."
    );
  if (status === "expired" && check)
    return aiText(`检查结果已于 ${time(check.expiresAt)} 到期。`, `Check expired on ${time(check.expiresAt)}.`);
  return aiText("尚未检查", "Not checked");
}

/** What the check of one role's model found, and the way to a new one. Nothing is sent before the owner confirms the preview. */
export default observer(function AiModelCheck({
  settings,
  model,
  unsaved,
  onRefresh
}: {
  settings: ModelSettings;
  model: RoleModel;
  unsaved: boolean;
  onRefresh: () => Promise<void>;
}) {
  const [open, setOpen] = useState(false),
    [refreshing, setRefreshing] = useState(false);
  const running = !!settings.runningUntil && Date.parse(settings.runningUntil) > Date.now();
  const refresh = async () => {
    setRefreshing(true);
    await onRefresh();
    setRefreshing(false);
  };
  const { check, status } = model;
  return (
    <div className={style.modelCheck}>
      <div className={style.modelCheckLine}>
        <span role="status">
          <Icon
            name={running ? "circle notch" : status === "current" ? "check circle outline" : "info circle"}
            loading={running}
            aria-hidden="true"
          />
          {running ? aiText("正在检查兼容性…", "Checking compatibility…") : statusText(model)}
        </span>
        {running ? (
          <Button type="button" size="small" loading={refreshing} disabled={refreshing} onClick={refresh}>
            {aiText("刷新", "Refresh")}
          </Button>
        ) : (
          <Button type="button" size="small" disabled={unsaved} onClick={() => setOpen(true)}>
            {aiText("检查兼容性", "Check compatibility")}
          </Button>
        )}
      </div>
      {unsaved && (
        <p className={style.notes}>
          {aiText("请先保存更改，再检查此模型。", "Save your changes before checking this model.")}
        </p>
      )}
      {check && (
        <details className={style.foldout}>
          <summary>
            {aiText(`查看结果 · 适配器版本 ${check.revision}`, `View results · Adapter revision ${check.revision}`)}
          </summary>
          {status !== "current" && <p className={style.notes}>{statusText(model)}</p>}
          <ul className={style.capabilities}>
            {/* A check of an older version doesn't tell about what was added since */}
            {Object.keys({ ...capabilities, ...check.results }).map(name => (
              <li key={name}>
                <span>{capabilities[name] ? aiText(...capabilities[name]) : name}</span>
                <CapabilityState result={check.results[name] ?? "untested"} />
              </li>
            ))}
          </ul>
          <p className={style.notes}>
            {aiText(
              "小规模测试无法确定最大上下文长度、最大输出量或缓存命中率。",
              "These small tests don't establish the maximum context length, output size or cache hit rate."
            )}
          </p>
        </details>
      )}
      {open && (
        <CheckDialog
          role={model.role}
          onClose={() => {
            setOpen(false);
            void onRefresh();
          }}
          onFinished={async () => {
            setOpen(false);
            await onRefresh();
          }}
          onRefresh={onRefresh}
        />
      )}
    </div>
  );
});

const icons = { passed: "check", failed: "times", untested: "minus", blocked: "lock" } as const;
const CapabilityState = ({ result }: { result: CapabilityResult }) => (
  <span data-result={result}>
    <Icon name={icons[result] ?? "minus"} aria-hidden="true" />
    {aiText(...(capabilityResults[result] ?? capabilityResults.untested))}
  </span>
);

/** Shows what would be sent and what it may cost; only its button starts the check. */
function CheckDialog({
  role,
  onClose,
  onFinished,
  onRefresh
}: {
  role: string;
  onClose: () => void;
  onFinished: () => Promise<void>;
  onRefresh: () => Promise<void>;
}) {
  const [preview, setPreview] = useState<CheckPreview>(null),
    [error, setError] = useState(""),
    [running, setRunning] = useState(false),
    // The answer to a check that may have been paid for got lost
    [uncertain, setUncertain] = useState(false);
  const alive = useRef(true);
  const load = async () => {
    setError("");
    setPreview(null);
    try {
      const value = await aiCall<CheckPreview>("previewModelCheck", { role });
      if (alive.current) setPreview(value);
    } catch (e) {
      if (alive.current) setError(e.message);
    }
  };
  useEffect(() => {
    alive.current = true;
    void load();
    return () => {
      alive.current = false;
    };
  }, []);
  const start = async () => {
    setRunning(true);
    setError("");
    try {
      await aiCall(
        "checkModel",
        { role, confirmation: preview.confirmation, expiresAt: preview.expiresAt },
        { timeout: 120000 }
      );
      // The dialog may have been closed meanwhile; the check went on
      await (alive.current ? onFinished() : onRefresh());
    } catch (e) {
      // The server refused it (a code), or nobody knows whether it ran
      if (alive.current) {
        setUncertain(!e.code);
        setError(e.code ? e.message : "");
        setPreview(null);
        setRunning(false);
      }
      await onRefresh();
    }
  };
  const { plan } = preview ?? {};
  return (
    <Modal open size="small" closeOnDimmerClick={false} onClose={onClose}>
      <Modal.Header>{aiText("确认兼容性检查", "Review compatibility check")}</Modal.Header>
      <Modal.Content scrolling>
        {error && <Message negative>{error}</Message>}
        {uncertain && (
          <Message warning>
            {aiText(
              "检查状态未知。请先刷新，再决定是否重新进行付费检查。",
              "Check status unknown. Refresh before starting another paid check."
            )}
          </Message>
        )}
        {!plan && !error && !uncertain && (
          <p role="status">
            <Icon name="circle notch" loading aria-hidden="true" />
            {aiText("正在加载…", "Loading…")}
          </p>
        )}
        {plan && (
          <>
            <p className={style.checkTarget}>
              {aiText(
                `计费账号 · ${appState.currentUser?.username ?? ""}`,
                `Charged account · ${appState.currentUser?.username ?? ""}`
              )}
              <br />
              {aiText(`发送至 ${plan.endpoint} · ${plan.model}`, `Send to ${plan.endpoint} · ${plan.model}`)}
            </p>
            <List bulleted relaxed>
              <List.Item>
                {aiText(
                  "将发送简短的测试提示、模拟工具定义和一张单像素图片。不会发送题目数据或文件。",
                  "We'll send short test prompts, a simulated tool definition and a one-pixel image. No problem data or files are sent."
                )}
              </List.Item>
              {(plan.sends.includes("syntheticResult") || plan.sends.includes("providerContinuation")) && (
                <List.Item>
                  {aiText(
                    "将把模拟工具结果和服务商的上一条回复一同发回。",
                    "We'll send a simulated tool result back with the provider's previous response."
                  )}
                </List.Item>
              )}
              {plan.background && (
                <List.Item>
                  {aiText(
                    "服务商可能临时保存一条测试回复，用于测试取回和取消。",
                    "The provider may temporarily store a test response for retrieval and cancellation."
                  )}
                </List.Item>
              )}
              <List.Item>
                {aiText(
                  "仅保存能力检查结果和用量，不保存回复正文。",
                  "We save capability results and usage. We don't save the reply text."
                )}
              </List.Item>
              <List.Item>
                {aiText(
                  `最多在 ${plan.budget.seconds} 秒内生成 ${plan.budget.generations} 次。预计输入额度为 ${formatCount(plan.budget.inputTokens)} 个 token，输出额度为 ${formatCount(plan.budget.outputTokens)} 个 token。`,
                  `Up to ${plan.budget.generations} generations in ${plan.budget.seconds} seconds. Allowance of ${formatCount(plan.budget.inputTokens)} estimated input tokens and ${formatCount(plan.budget.outputTokens)} output tokens.`
                )}
              </List.Item>
            </List>
            <p>
              <strong>
                {plan.estimate
                  ? aiText(
                      `按 ${plan.estimate.date} 的价格，用满额度预计花费 ${formatMoney(plan.estimate.cost, plan.estimate.currency)}。实际费用可能不同。`,
                      `Estimated cost at the full allowance · ${formatMoney(plan.estimate.cost, plan.estimate.currency)} at ${plan.estimate.date} rates. Actual charges may differ.`
                    )
                  : aiText(
                      "费用未知。价格信息不全，服务商可能对本次检查收费。",
                      "Cost unknown. A price is missing. The provider may charge for this check."
                    )}
              </strong>
            </p>
          </>
        )}
      </Modal.Content>
      <Modal.Actions>
        <Button type="button" autoFocus onClick={onClose}>
          {running || uncertain ? aiText("关闭", "Close") : aiText("取消", "Cancel")}
        </Button>
        {(error || uncertain) && (
          <Button
            type="button"
            onClick={async () => {
              setUncertain(false);
              await onRefresh();
              await load();
            }}
          >
            {aiText("刷新", "Refresh")}
          </Button>
        )}
        {plan && (
          <Button type="button" primary loading={running} disabled={running} onClick={start}>
            {aiText("开始检查（可能收费）", "Run check · may incur charges")}
          </Button>
        )}
      </Modal.Actions>
    </Modal>
  );
}

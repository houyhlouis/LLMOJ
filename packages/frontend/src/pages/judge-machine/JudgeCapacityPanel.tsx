import React, { useEffect, useState } from "react";
import { Button, Header, Icon, Table } from "semantic-ui-react";
import { observer } from "mobx-react";

import style from "./JudgeMachinePage.module.less";

import toast from "@/utils/toast";
import formatDateTime from "@/utils/formatDateTime";
import { extensionApi } from "@/utils/extensionApi";
import { useAsyncCallbackPending, useLocalizer } from "@/utils/hooks";

interface CapacityRow {
  role: string;
  architecture: string;
  requiredProtocol: number;
  compatibleJudges: number;
  slots: number;
  protocols: number[];
  hosts: string[];
  queued: number;
  oldestEligibleAt: string | null;
  ageSeconds: number | null;
}
interface CapacityStatus {
  status: "ok" | "unknown";
  checkedAt?: string;
  onlineJudges?: number;
  rows?: CapacityRow[];
}

const stuck = (row: CapacityRow) => row.queued > 0 && row.compatibleJudges === 0;

/** For site administrators: which kinds of tasks the judges that are online can take, and what waits for them. */
const JudgeCapacityPanel: React.FC = () => {
  const _ = useLocalizer("judge_machine.capacity");
  const [status, setStatus] = useState<CapacityStatus>(null);

  const [pending, refresh] = useAsyncCallbackPending(async () => {
    try {
      setStatus(await extensionApi("capacity/status", {}));
    } catch (e) {
      toast.error(e.message);
    }
  });
  useEffect(() => {
    refresh();
  }, []);

  // What nobody can judge comes first; kinds without a queue and without a judge say nothing new
  const rows = [...(status?.rows ?? [])].sort((a, b) => Number(stuck(b)) - Number(stuck(a)));
  return (
    <>
      <div className={style.headerWrapper + " " + style.queueHeader}>
        <Header as="h2" icon="dashboard" className={style.header + " withIcon"} content={_(".header")} />
        <Button
          icon="refresh"
          content={_("judge_machine.refresh")}
          labelPosition="left"
          loading={pending}
          onClick={refresh}
        />
      </div>
      {status?.status === "unknown" && <p className={style.queueSummary}>{_(".unknown")}</p>}
      {status?.status === "ok" && (
        <>
          <p className={style.queueSummary}>
            {[
              _(".online", { count: String(status.onlineJudges) }),
              _(".checked", { time: formatDateTime(status.checkedAt)[1] })
            ].join("   ·   ")}
          </p>
          <div className={style.capacityTable}>
            <Table basic="very" unstackable compact>
              <Table.Header>
                <Table.Row>
                  {["role", "target", "judges", "slots", "queued", "oldest", "protocols"].map(name => (
                    <Table.HeaderCell key={name}>{_(`.columns.${name}`)}</Table.HeaderCell>
                  ))}
                </Table.Row>
              </Table.Header>
              <Table.Body>
                {rows.map(row => (
                  <Table.Row key={`${row.role} ${row.architecture}`} negative={stuck(row)}>
                    <Table.Cell>{_(`.roles.${row.role}`)}</Table.Cell>
                    <Table.Cell>{_(".bits", { bits: row.architecture })}</Table.Cell>
                    <Table.Cell>
                      {row.compatibleJudges === 0 ? (
                        <>
                          <Icon name="warning sign" aria-hidden="true" />
                          {_(".none")}
                        </>
                      ) : (
                        `${row.compatibleJudges} (${row.hosts.join(", ")})`
                      )}
                    </Table.Cell>
                    <Table.Cell>{row.slots}</Table.Cell>
                    <Table.Cell>{row.queued}</Table.Cell>
                    <Table.Cell>{row.oldestEligibleAt ? formatDateTime(row.oldestEligibleAt)[1] : "—"}</Table.Cell>
                    <Table.Cell>
                      {_(".protocol", {
                        required: String(row.requiredProtocol),
                        online: row.protocols.join(", ") || "—"
                      })}
                    </Table.Cell>
                  </Table.Row>
                ))}
              </Table.Body>
            </Table>
          </div>
          <p className={style.queueSummary}>
            {_(".shared")} {rows.some(stuck) && _(".advice")}
          </p>
        </>
      )}
    </>
  );
};

export default observer(JudgeCapacityPanel);

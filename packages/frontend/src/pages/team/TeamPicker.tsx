import React, { useEffect, useState } from "react";
import { Form } from "semantic-ui-react";

import { appState } from "@/appState";
import { teamApi, tr } from "./api";

interface Choice {
  id: number;
  text: string;
}
interface PickerProps {
  teamId: number;
  label: string;
  required?: boolean;
  multiple?: boolean;
  value: number[];
  /** E.g. who already is the owner */
  exclude?: number;
  onChange: (chosen: Choice[]) => void;
}

/**
 * A field that finds things of a team by a part of their name: a large team isn't loaded as a whole. What is chosen
 * stays in the list, also when the text in the field finds something else.
 */
function TeamPicker({
  teamId,
  label,
  required,
  multiple,
  value,
  exclude,
  onChange,
  find,
  resolve
}: PickerProps & {
  find: (search: string, signal: AbortSignal) => Promise<Choice[]>;
  /** The names of what was chosen earlier and comes with its number only, at most 100 at once */
  resolve?: (ids: number[], signal: AbortSignal) => Promise<Choice[]>;
}) {
  const [search, setSearch] = useState(""),
    [loading, setLoading] = useState(false),
    [found, setFound] = useState<Choice[]>([]);
  // Names of everything seen so far, for what is chosen
  const [names, setNames] = useState<ReadonlyMap<number, string>>(new Map());
  const remember = (choices: Choice[]) =>
    setNames(previous => new Map([...previous, ...choices.map(({ id, text }): [number, string] => [id, text])]));
  useEffect(() => {
    const controller = new AbortController();
    const timer = setTimeout(
      async () => {
        setLoading(true);
        try {
          const choices = await find(search.trim(), controller.signal);
          remember(choices);
          setFound(choices);
        } catch {
          // The field keeps what it has; saving says what is wrong
        } finally {
          if (!controller.signal.aborted) setLoading(false);
        }
      },
      search ? 300 : 0
    );
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [teamId, search, appState.token]);

  const unnamed = value.filter(id => !names.has(id)).slice(0, 100);
  useEffect(() => {
    if (!unnamed.length || !resolve) return undefined;
    const controller = new AbortController();
    resolve(unnamed, controller.signal)
      // Whoever has left since keeps the number, and isn't asked for again
      .then(choices => remember([...unnamed.map(id => ({ id, text: `#${id}` })), ...choices]))
      .catch(() => {});
    return () => controller.abort();
  }, [unnamed.join()]);

  const choice = (id: number): Choice => ({ id, text: names.get(id) ?? `#${id}` });
  // What was found comes first: the field keeps showing what is chosen as long as that's among the choices
  const ids = [...new Set([...found.map(({ id }) => id), ...value])].filter(id => id !== exclude);
  return (
    <Form.Select
      required={required}
      multiple={multiple}
      clearable={!required}
      // The server has searched already
      search={options => options}
      loading={loading}
      label={label}
      noResultsMessage={loading ? tr("正在搜索…", "Searching…") : tr("没有符合条件的结果。", "No matches.")}
      value={multiple ? value : (value[0] ?? "")}
      options={ids.map(id => ({ value: id, text: choice(id).text }))}
      onSearchChange={(_, { searchQuery }) => setSearch(String(searchQuery ?? ""))}
      onChange={(_, data) =>
        onChange((multiple ? (data.value as number[]) : data.value === "" ? [] : [Number(data.value)]).map(choice))
      }
    />
  );
}

async function readMembers(body: object, signal: AbortSignal): Promise<Choice[]> {
  const { members } = await teamApi("members", { status: "active", ...body }, { signal });
  return members.map((member: any) => ({
    id: member.userId,
    text: `${member.note || member.userMeta?.username || member.userId} (#${member.userId})`
  }));
}
export const MemberPicker = ({ teamId, ...props }: PickerProps) => (
  <TeamPicker
    {...props}
    teamId={teamId}
    find={(search, signal) => readMembers({ teamId, pageSize: 30, ...(search ? { search } : {}) }, signal)}
    resolve={(userIds, signal) => readMembers({ teamId, userIds, pageSize: 100 }, signal)}
  />
);

export const TeamProblemPicker = (props: PickerProps) => (
  <TeamPicker
    {...props}
    find={async (search, signal) => {
      const { resources } = await teamApi(
        "get",
        { teamId: props.teamId, resource: "problems", archived: false, ...(search ? { search } : {}) },
        { signal }
      );
      return resources.problems.map((problem: any) => ({
        id: problem.id,
        text: `${problem.title || `#${problem.id}`} (#${problem.id})`
      }));
    }}
  />
);

// Initialize the same empty private draft in every benchmark arm. Imports
// create their own problem inside the job, before any editor call is possible.
export const draftPolicy = "private-unsubmittable-v1";

export function draftSetup() {
  const fresh = new WeakMap();
  const clear = ({ queryRunner }) => fresh.delete(queryRunner);
  return {
    afterInsert({ metadata, entity, queryRunner }) {
      if (
        metadata.tableName === "problem" &&
        queryRunner.isTransactionActive &&
        entity?.isPublic === false &&
        ["Traditional", "Interaction", "Communication"].includes(entity.type) &&
        Number.isSafeInteger(entity.id) &&
        entity.id > 0
      )
        fresh.set(queryRunner, entity.id);
    },
    beforeInsert({ metadata, entity, queryRunner }) {
      if (metadata.tableName !== "problem_judge_info" || !fresh.has(queryRunner)) return;
      const id = fresh.get(queryRunner);
      fresh.delete(queryRunner);
      if (
        queryRunner.isTransactionActive &&
        entity?.problemId === id &&
        entity.submittable === undefined &&
        entity.judgeInfo?.subtasks === null &&
        !entity.judgeInfo.hiddenSamples?.length &&
        !entity.judgeInfo.interactor &&
        !entity.judgeInfo.manager &&
        !entity.judgeInfo.grader &&
        !entity.judgeInfo.extraSourceFiles &&
        !entity.judgeInfo.selfEval &&
        (!entity.judgeInfo.checker || entity.judgeInfo.checker.type === "lines")
      )
        entity.submittable = false;
    },
    afterTransactionCommit: clear,
    afterTransactionRollback: clear
  };
}

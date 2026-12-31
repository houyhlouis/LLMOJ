/** Only application-defined role labels can appear in operational telemetry. */
const ROLE =
  /^(?:import\.(?:extract|file-io)|source\.(?:review|search)|translate|(?:tags|difficulty)(?:\.search)?|tutorial(?:\.(?:correct|search))?|testdata\.(?:contract|plan|quality-plan|plan-repair|challenge-repair|target-replacement|field-repair|compiler-fix|repair|make|checker|validator|std|grader|interactor|manager|small-make|oracle|alternative|challenge))$/;

export function modelRole(value: unknown) {
  return typeof value === "string" && ROLE.test(value) ? value : undefined;
}

export function operationRole(value: unknown) {
  return typeof value === "string" &&
    /^(?:responses\.poll|initialize|notifications\/initialized|tools\/(?:list|call)|search|qualify|generate|validate-reference|replay|compile\.(?:make|std|validator|checker|interactor|manager|quality-(?:small-make|oracle|(?:alt|challenge)-[0-9]{1,3})))$/.test(
      value
    )
    ? value
    : modelRole(value);
}

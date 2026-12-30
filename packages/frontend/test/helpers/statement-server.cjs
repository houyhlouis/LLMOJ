// A small model of the server's statement routes for the editor's tests: revisions, conflicts, languages that are only
// deleted when a save names them, and one problem per operation. Answers for startPhoneSite's site.
const { LOST } = require("./phone-site.cjs");

const TAGS = ["Dynamic programming", "Graphs", "Greedy"].map((name, i) => ({ id: i + 1, name, color: "blue" }));
const clone = value => JSON.parse(JSON.stringify(value));

/**
 * `statement` is what the problem starts with. While `lose` is set, the connection breaks in every save: before a
 * "request" arrives, or before the "answer" to one that was carried out. (One that is lost only once goes unnoticed,
 * since Chrome sends it again.) Saves wait for the promise in `hold`.
 */
function statementServer(statement) {
  const server = {
    statement: clone(statement),
    revision: 1,
    lose: null,
    hold: null,
    created: new Map(),
    snapshot() {
      return { revision: `r${server.revision}`, ...clone(server.statement) };
    },
    /** Someone else saves something */
    change(change) {
      change(server.statement);
      server.revision++;
    }
  };

  function lossy(answer) {
    return async (state, body) => {
      if (server.lose === "request") return LOST;
      const reply = answer(state, body);
      await server.hold;
      return server.lose === "answer" ? LOST : reply;
    };
  }

  /** Every request has to be one that the server's validation accepts */
  function check({ localizedContents, samples, problemTagIds, difficulty, originalProblem }) {
    const fail = message => {
      throw new Error(`Invalid statement: ${message}`);
    };
    if (!localizedContents.some(content => content.title.trim())) fail("no title");
    if (![samples, problemTagIds].every(Array.isArray) || typeof originalProblem !== "string") fail("shape");
    if (difficulty !== null && !Number.isInteger(difficulty)) fail("difficulty");
    for (const { contentSections } of localizedContents)
      for (const section of contentSections) {
        const allowed = ["sectionTitle", "type", "text", ...(section.type === "Sample" ? ["sampleId"] : [])];
        if (Object.keys(section).some(key => !allowed.includes(key))) fail(Object.keys(section).join());
        if (section.type === "Sample" && !samples[section.sampleId]) fail(`sample ${section.sampleId}`);
      }
  }

  const answers = {
    "problem/getAllProblemTags": () => ({ tags: TAGS }),
    "problem/getProblem": ({ locale }, { localizedContentsOfAllLocales }) => {
      const { revision, localizedContents, samples, problemTagIds, difficulty, originalProblem } = server.snapshot();
      const locales = localizedContents.map(content => content.locale);
      return {
        meta: {
          id: 1,
          displayId: 1001,
          type: "Traditional",
          isPublic: true,
          publicTime: "2026-11-20T10:00:00.000Z",
          ownerId: 7,
          locales,
          difficulty,
          originalProblem,
          submissionCount: 10,
          acceptedSubmissionCount: 3
        },
        ...(localizedContentsOfAllLocales
          ? { localizedContentsOfAllLocales: localizedContents, statementRevision: revision }
          : { localizedContentsOfLocale: localizedContents.find(c => c.locale === locale) ?? localizedContents[0] }),
        tagsOfLocale: TAGS.filter(tag => problemTagIds.includes(tag.id)),
        samples,
        permissionOfCurrentUser: ["View", "Modify", "ManagePermission", "ManagePublicness", "Delete"]
      };
    },
    "problem/updateStatement": lossy((state, { problemId, revision, removedLocales = [], ...statement }) => {
      check(statement);
      if (revision !== undefined && revision !== `r${server.revision}`)
        return { error: "STATEMENT_CHANGED", current: server.snapshot() };
      const sent = statement.localizedContents.map(content => content.locale);
      const kept = server.statement.localizedContents.filter(
        ({ locale }) => !sent.includes(locale) && !removedLocales.includes(locale)
      );
      server.statement = clone({ ...statement, localizedContents: [...statement.localizedContents, ...kept] });
      server.revision++;
      return { revision: `r${server.revision}` };
    }),
    "problem/createProblem": lossy((state, { operationId, statement }) => {
      check(statement);
      const replayed = server.created.has(operationId);
      if (!replayed) {
        server.created.set(operationId, new Date().toISOString());
        server.statement = clone(statement);
        server.revision++;
      }
      return { id: 1, operationId, acceptedAt: server.created.get(operationId), replayed };
    }),
    "ai/jobs": () => ({ jobs: [], total: 0 })
  };
  return Object.assign(server, { answers });
}

module.exports = { TAGS, statementServer };

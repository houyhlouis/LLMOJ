const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const ts = require('typescript');
require('reflect-metadata');
require.extensions['.ts'] = (m, f) => m._compile(ts.transpileModule(fs.readFileSync(f, 'utf8'), {
  compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS, esModuleInterop: true,
    experimentalDecorators: true, emitDecoratorMetadata: true }
}).outputText, f);
const { aiServices } = require('./ai-test-services.cjs');
const { AiError } = require('./ai.types.ts');
const { withWorkflowModels, withDispatchRole, workflowText } = require('./ai-model-policy.ts');
const { withAiRuntime, meterProviderRequest } = require('./ai-runtime.ts');
const { recoverableResponse } = require('./ai-responses.ts');
const { syncWorkflowTimeline } = require('./ai-job-view.ts');
const { tallyWorkflowRequest } = require('./ai-workflow-state.ts');
const { jobMetrics, recordExecutionWork, recordObjectBytes, diagnosticMetrics } = require('./ai-job-metrics.ts');
const provider = require('./ai-provider.ts');
const user = {id: 5};
function fixture(t, workflow = 'default') {
  let job = {id: 'dispatch-job', ownerId: 5, action: 'import', attempt: 1, state: {completed: []},
    step: 'queued', progress: 0, input: {count: 10, markdown: 'Compute A+B', workflow, features: {dispatch: 1}}};
  const config = {llm: {type: 'responses', baseUrl: 'https://fixture.invalid/v1', model: 'owner-default'},
    modelPolicies: {metadata: {model: 'small'}, reasoning: {model: 'large'}}, search: {}, sourcePolicy: 'off'};
  const journal = new Map(), records = [];
  const runtime = {ownerId: 5, jobId: job.id, record: async record => {
    records.push(record); tallyWorkflowRequest(job.state, record);
  }, loadResponse: async key => structuredClone(journal.get(key) || null),
    saveResponse: async (key, value) => journal.set(key, structuredClone(value))};
  const f = {job, config, records, runtime, journal, interrupt: false,
    restart() { job = f.job = structuredClone(job); job.attempt++; job.step = 'contract.verified'; }};
  t.mock.method(provider, 'generateText', async (selected, system, prompt) => {
    const result = await recoverableResponse(selected, {model: selected.model, instructions: system, prompt}, async (_suffix, _body, operation, identity) => {
      const response = await meterProviderRequest({target: 'llm', provider: 'responses', host: 'fixture.invalid', model: selected.model, operation, ...identity}, async () => {
        if (operation === 'generate') return {data: {id: 'fixture', object: 'response', status: 'queued'}};
        if (f.interrupt) throw new AiError('JOB_LEASE_LOST');
        return {data: {id: 'fixture', object: 'response', status: 'completed', output_text: f.output ? f.output(prompt) : '{}',
          usage: {input_tokens: 79, input_tokens_details: {cached_tokens: 8}, output_tokens: 17}}};
      });
      return response.data;
    }, {pollMs: 1});
    return result.output_text;
  });
  return f;
}

for (const mode of ['default', 'qualify_first', 'metadata_only']) {
  test('real import producers route model and usage despite moved progress labels: '+mode, async t => {
    const f = fixture(t, mode);
    const { job, config } = f;
    const svc = aiServices({}, {}, {}, {permissionDecision: async () => true}, {
      getAllProblemTags: async () => []
    }, {userHasCreateDiscussionPermission: async () => true}, {});
    svc.config = async () => config;
    svc.checkpoint = async (j, step) => { j.step = step; syncWorkflowTimeline(j); };
    svc.assertJob = svc.assertImportAuthorization = async () => user;
    svc.editable = async () => ({type: 'Traditional'});
    svc.snapshot = async () => ({judgeInfo: {}, samples: [], statements: [{locale: 'en_US', title: 'Addition', contentSections: []}]});
    svc.execution = {availableCapabilities: async () => [require('@libreoj/judge-protocol').AI_RUNNER_CAPABILITIES]};
    svc.recordAiAudit = svc.acknowledgeRuns = svc.requirePrivilege = async () => {};
    // Each real producer runs through its dispatched, metered response. Omit database publication from this fixture.
    const recorded = new Error('fixture stopped after paid generation');
    const roleModel = svc.roleModel;
    svc.roleModel = async (...args) => { await roleModel(...args); throw recorded; };
    for (const method of ['edit', 'testdata', 'importProblem']) {
      const original = svc[method];
      svc[method] = async (...args) => {
        try { await original(...args); } catch (error) { if (error !== recorded) throw error; }
      };
    }
    await withAiRuntime(f.runtime, () => svc.execute(job));
    const stages = job.state.workflow.stages;
    const expected = mode === 'metadata_only' ? ['import.extract','translate','tags','difficulty'] :
      mode === 'qualify_first' ? ['import.extract','testdata.plan','translate','tags','tutorial','difficulty'] :
      ['import.extract','translate','tags','difficulty','tutorial','testdata.plan'];
    assert.deepEqual(stages.map(s => s.stage), expected);
    for (const s of stages) {
      const purpose = s.stage === 'import.extract' ? 'import' : s.stage === 'testdata.plan' ? 'plan' : s.stage;
      const model = ['translate','tags'].includes(purpose) ? 'small' : 'large';
      assert.equal(s.model, model);
      assert.equal(s.requestedModel, 'owner-default');
      assert.match(s.renderedDigest, /^[a-f0-9]{64}$/);
      assert.equal(s.purpose, purpose);
      const requests = f.records.filter(r => r.stageId === s.id);
      assert.deepEqual(requests.map(r => [r.operation, r.model, r.purpose]), [
        ['generate', model, purpose], ['responses.poll', model, purpose]
      ]);
      const metrics = jobMetrics(job).roles.find(r => r.role === s.stage);
      assert.equal(metrics.generations, 1); assert.equal(metrics.polls, 1);
      assert.deepEqual(metrics.tokens, {input: 79, cachedInput: 8, output: 17});
    }
  });
}
test('all ten generation-fixture requests retain independent plan and C++ role identities', async t => {
  const {generationFixture} = require('./ai-prompt-replay.fixture.cjs');
  const {svc, source, plan, quality, job} = generationFixture('10', {dispatch: 1, prompts: 1});
  const f = fixture(t);
  Object.assign(f.job, job);
  f.output = prompt => prompt.startsWith('Design a test-data plan') ? JSON.stringify(plan)
    : prompt.startsWith('Independently analyze') ? JSON.stringify(quality) : 'int main(){return 0;}';
  await assert.rejects(withAiRuntime(f.runtime, () => withWorkflowModels(f.job, f.config, async () => syncWorkflowTimeline(f.job), () =>
    svc.testdata(f.job, user, {id: 1, type:'Traditional'}, f.config, source, 0, 100))), /FIXTURE_STOP/);
  const rows = f.records.filter(record => record.operation === 'generate');
  assert.equal(rows.length, 10);
  const roles = rows.map(r => f.job.state.workflow.stages.find(stage => stage.id === r.stageId).stage);
  assert.deepEqual(roles.sort(), [
    'alternative','challenge','challenge','make','oracle','plan','quality-plan','small-make','std','validator'
  ].map(role => 'testdata.'+role));
  assert.equal(new Set(rows.map(r => r.generationId)).size, 10);
  const counts = Object.fromEntries(jobMetrics(f.job).roles.map(r => [r.role, [r.purpose, r.generations]]));
  assert.deepEqual(counts['testdata.plan'], ['plan', 1]);
  assert.deepEqual(counts['testdata.quality-plan'], ['plan', 1]);
  assert.deepEqual(counts['testdata.challenge'], ['programs', 2]);
  assert(rows.every(r => r.model === 'large'));
});

test('resuming a paid handle retains its model, generation, purpose and ordinal after policy change and retry', async t => {
  const f = fixture(t);
  const run = (prompt = 'private problem') => withAiRuntime(f.runtime, () =>
    withWorkflowModels(f.job, f.config, async () => syncWorkflowTimeline(f.job), () =>
      withDispatchRole('testdata.std', () => workflowText(f.config.llm, 'private instructions', prompt))));
  f.interrupt = true;
  await assert.rejects(run(), /JOB_LEASE_LOST/);
  const id = f.records[0].generationId;
  f.restart(); f.config.modelPolicies.reasoning.model = 'changed'; f.interrupt = false;
  const { retainedOperations, describeAiRetry } = require('./ai-retry-preview.ts');
  const interrupted = { ...f.job, action: "testdata", error: "RESPONSE_RECOVERY_INTERRUPTED", step: "testdata.std" };
  const manager = { find: async (_entity, { where, select }) => {
    assert.equal(where.jobId, interrupted.id);
    assert.equal(where.ownerId, interrupted.ownerId);
    assert(!select.responseId);
    return Array.from(f.journal, ([requestHash, row]) => ({ ...row, requestHash }));
  } };
  const resumptions = await retainedOperations(interrupted, manager);
  assert.deepEqual(resumptions, ["testdata.std"]);
  const preview = describeAiRetry(interrupted, { ...interrupted.state, generationFailure: "failed" },
    undefined, undefined, undefined, undefined, { resumptions });
  const fresh = describeAiRetry({ ...interrupted, error: "RESPONSE_RECOVERY_EXPIRED" },
    { ...interrupted.state, generationFailure: "failed" });
  assert.equal(preview.newGenerations.maximum + 1, fresh.newGenerations.maximum);
  assert(preview.repeats.some(row => row.step === "testdata.std" && row.reason === "resume_provider"));
  await assert.rejects(run('different statement'), /PROVIDER_ACKNOWLEDGEMENT_UNKNOWN/);
  await run();
  assert.deepEqual(f.records.map(r => [r.model, r.purpose, r.generationId, r.requestAttempt]), [
    ['large','programs',id,1], ['large','programs',id,2], ['large','programs',id,3]
  ]);
  assert.equal(f.job.state.workflow.stages.length, 1);
  const metrics = jobMetrics(f.job);
  assert.deepEqual(metrics.roles.map(r => [r.generations, r.resumptions, r.polls, r.retries]), [[1,1,2,1]]);
  assert.doesNotMatch(JSON.stringify(metrics), /private instructions|private problem/);
  assert.equal(jobMetrics({...f.job, input: {}}), null);
});
test('duplicate collection and legacy runs preserve measured counts and bundle redaction', () => {
  const job = {input: {features: {dispatch: 1}}, state: {}};
  const execution = {attemptId: 'first', reuse: {builds: 2, inputs: 5}, work: {freshBuilds: 4, freshSeeds: 3}};
  recordExecutionWork(job, execution); recordExecutionWork(job, execution);
  recordExecutionWork(job, {attemptId:'old', reuse:{builds: 1, inputs:0}});
  recordObjectBytes(job, 999);
  const metrics = jobMetrics(job);
  assert.deepEqual(metrics.phases.compilations, {fresh:4,reused:3});
  assert.deepEqual(metrics.phases.seedRuns, {fresh:3,reused:5});
  assert.equal(metrics.phases.objectBytes, 999);
  assert.equal(metrics.phases.unmeasuredRuns, 1);
  assert.deepEqual(diagnosticMetrics(JSON.stringify({...metrics, rawPrompt:'private contents'})), metrics);
});

test('a verified administrator sees only compact metrics on another owner’s job, including conditional polling', async () => {
  const {AiJobViewService} = require('./ai-job-view.service.ts');
  const {AiJobEntity} = require('./ai.entity.ts');
  const {UserEntity} = require('../user/user.entity.ts');
  const view = Object.create(AiJobViewService.prototype);
  const metrics = jobMetrics({input:{features:{dispatch:1}}, state:{}});
  const sql = [];
  view.db = {getRepository: type => type === UserEntity ? {
    findOneBy: async where => ({isAdmin: where.id === 7})
  } : type === AiJobEntity ? {
    findOneBy: async where => {assert.ok(where.ownerId); return null;},
    findOne: async options => {sql.push(options.select); return {id:'the-job',revision:12,projection:{metrics,
      attention:{message:'private evidence'}}};}
  } : assert.fail('administrative detail read private tables')};
  const read = (user, ifRevision) => view.detail(user, {id:'the-job',ifRevision});
  await assert.rejects(read({id:2},12), /NO_SUCH_JOB/);
  await assert.rejects(read({id:3,isAdmin:true},12), /PERMISSION_DENIED/);
  assert.equal(sql.length, 0);
  assert.deepEqual(await read({id:7,isAdmin:true}), {unchanged:false,id:'the-job',revision:12,metrics});
  assert.deepEqual(await read({id:7,isAdmin:true},12), {unchanged:true,id:'the-job',revision:12});
  assert(sql.every(fields => fields.join(',') === 'id,revision,projection'));
});

test('an unresolved operation is never posted to a different provider account', async t => {
  const f = fixture(t);
  const run = () => withAiRuntime(f.runtime, () => withWorkflowModels(f.job, f.config, async () => {},
    () => withDispatchRole('testdata.oracle', () => workflowText(f.config.llm, 'sys', 'prompt'))));
  f.interrupt = true; await assert.rejects(run(), /JOB_LEASE_LOST/);
  f.restart(); f.interrupt = false; f.config.llm.baseUrl = 'https://other.invalid';
  await assert.rejects(run(), /RESPONSE_PROVIDER_BINDING_CHANGED/);
  assert.equal(f.records.filter(r => r.operation === 'generate').length, 1);
  assert.equal(f.journal.size, 1);
});

test("a confirmed expired handle is terminal and eligible for an explicit semantic retry", async () => {
  const { dispatch } = require("./ai-model-dispatch.ts");
  const { providerBindingHash } = require("./ai-responses.ts");
  const config = {type: "responses", baseUrl: "https://fixture.invalid/v1", model: "first"};
  let saved = {responseId:"retired", lifecycle:"pending", createdAt:Date.now(), bindingHash:providerBindingHash(config)};
  const ctx = {ownerId:1, jobId:"job", loadResponse:async()=>saved, saveResponse:async(_key, value)=>{saved=value;}};
  await assert.rejects(withAiRuntime(ctx, () => dispatch.run({operationKey:"original"}, () =>
    recoverableResponse(config, {}, async (_suffix,_body,operation) => {
      assert.equal(operation,"responses.poll");
      throw new AiError("PROVIDER_HTTP_ERROR","410");
    }))), /RESPONSE_RECOVERY_EXPIRED/);
  assert.equal(saved.lifecycle,"terminal");
  assert.equal(saved.terminalStatus,"expired");
});

for (const role of ["plan-repair", "challenge-repair", "target-replacement"]) {
  test("a pending " + role + " recovers only its own paid generation", async t => {
    const f = fixture(t);
    f.job.input.authoring=1;
    f.job.input.features.authoringRecovery=1;
    f.job.state.authoringRepairs = { [role]: {status:"pending"} };
    const run = () => withAiRuntime(f.runtime, () => withWorkflowModels(f.job, f.config, async () => {},
      () => withDispatchRole("testdata."+role, () => workflowText(f.config.llm, "system", "same task"))));
    f.interrupt=true;
    await assert.rejects(run(),/JOB_LEASE_LOST/);
    const retained = require("./ai-authoring-validation.ts").retainedCorrections;
    const id=f.records[0].generationId;
    assert.deepEqual(retained(f.job.state),[id]);
    f.restart();
    f.interrupt=false;
    const checkpoint=[...f.journal][0];
    f.journal.clear();
    await assert.rejects(run(), /AI_PLAN_REPAIR_EXHAUSTED/);
    f.journal.set(...checkpoint);
    assert.equal(await run(),"{}");
    assert.equal(f.records.filter(r=>r.operation==="generate").length,1);
    assert(f.records.every(r=>r.generationId===id && r.purpose==="repairs"));
    f.job.state.authoringRepairs[role].status="accepted";
    assert.deepEqual(retained(f.job.state),[]);
  });
}

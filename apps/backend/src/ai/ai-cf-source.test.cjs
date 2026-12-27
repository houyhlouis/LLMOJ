/* Pure tests: synthetic extraction only; no provider, database or judge requests. */
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const ts=require('typescript');
require('reflect-metadata');
require.extensions['.ts']=(module,filename)=>module._compile(ts.transpileModule(fs.readFileSync(filename,'utf8'),{compilerOptions:{target:ts.ScriptTarget.ES2019,module:ts.ModuleKind.CommonJS,esModuleInterop:true,experimentalDecorators:true,emitDecoratorMetadata:true}}).outputText,filename);
const {normalizeProblemSource,problemSourceLabel}=require('../problem/problem-source.ts');
const {exactCodeforcesRating}=require('./codeforces-calibration.ts');
const { aiServices, bareAiServices } = require("./ai-test-services.cjs");

test('verified Luogu CF mirror URLs canonicalize and use the official CF rating snapshot',()=>{
 for(const source of ['https://www.luogu.com.cn/problem/CF868F','https://luogu.com.cn/problem/cf868f?lang=en','https://www.luogu.org/problem/CF868F/']){
  assert.equal(normalizeProblemSource(source),'https://codeforces.com/problemset/problem/868/F');
  assert.equal(exactCodeforcesRating(source),2500);
  assert.equal(problemSourceLabel(source,'Yet Another Minimization Problem'),'Codeforces 868F Yet Another Minimization Problem');
 }
});

test('CF rating lookup rejects lookalike hosts, credentials, ports and unrelated paths instead of guessing',()=>{
 for(const source of ['https://luogu.com.cn.evil.example/problem/CF868F','https://www.luogu.com.cn:444/problem/CF868F','https://user@www.luogu.com.cn/problem/CF868F','https://www.luogu.com.cn/problem/CF868F/solution','https://www.luogu.com.cn/problem/P868','ftp://codeforces.com/problemset/problem/868/F','https://codeforces.com:444/problemset/problem/868/F']) assert.equal(exactCodeforcesRating(source),null,source);
});

test('difficulty action for a verified CF mirror updates official 2500 without model or search calls',async()=>{
 const service=bareAiServices(), writes=[];
 service.assertSnapshot=async()=>({id:4});
 service.db={getRepository:()=>({update:async(id,data)=>writes.push({id,data})})};
 service.model=async()=>assert.fail('official rating must bypass inference');
 service.references=async()=>assert.fail('official rating needs no search');
 const job={state:{}}, problem={id:7,originalProblem:'https://www.luogu.com.cn/problem/CF868F'}, snapshot={statements:[],samples:[]};
 require('./ai-commit.fixture.cjs').commitFixture(service,job,problem,snapshot,async(id,data)=>writes.push({id,data}));
 await service.edit(job,{id:4},problem,{},snapshot,'difficulty');
 assert.deepEqual(writes,[{id:7,data:{difficulty:2500}}]);assert.match(job.state.difficultyRationale,/Official Codeforces/);
});

const { calibrationExamples, renderCalibration, CALIBRATION } = require('./codeforces-calibration.ts');
const { difficultyEvidence, shortlistCalibration } = require('./ai-difficulty.ts');

test('compact v2 retains all 280 official ids, ratings, titles and tags, within 20,934 UTF-8 bytes', () => {
  const compact = renderCalibration(calibrationExamples, true);
  assert.equal(calibrationExamples.length, 280);
  assert(Buffer.byteLength(compact) <= 20934, Buffer.byteLength(compact));
  assert.equal(Buffer.byteLength(CALIBRATION), 41265);
  assert.doesNotMatch(compact, /https?:\/\/|\d{4}-\d{2}-\d{2}/);
  for (const row of calibrationExamples)
    assert(compact.includes([row.id, row.rating, row.title, row.tags.join(',')].join('|')));
});

test('shortlist spans neighboring bands and expands when the local query is underrepresented', () => {
  const hits = shortlistCalibration('two pointers binary search implementation sortings graphs math');
  const sparse = shortlistCalibration('私有题目');
  const bands = rows => [...new Set(rows.map(row => row.rating))].sort();
  assert.deepEqual(bands(hits), bands(calibrationExamples));
  assert.deepEqual(bands(sparse), bands(hits));
  assert.equal(sparse.length, 56);
  assert(hits.length < sparse.length);
  assert(renderCalibration(hits, false).includes(hits[0].officialProblemUrl), 'shortlist and compact switches are independent');
});

test('calibrated writes accept only evidence bounded to the actual offered ids and rating', async () => {
  const offered = shortlistCalibration('graph coloring');
  const full = { difficulty: 1700, confidence: 'low', range: [1500, 1900], rationale: 'Proof / 证明',
    solutionOutline: 'Color each graph component in linear time.', comparisonAnchors: offered.slice(0,3).map(x=>x.id) };
  assert.equal(difficultyEvidence(full, offered).kind, 'calibrated');
  for (const change of [{ difficulty: 4001 }, { range: [1600, 1500] }, { confidence: 'certain' },
      { solutionOutline: 'a'.repeat(2001) }, { rationale: '' }, { comparisonAnchors: [offered[0].id] },
      { comparisonAnchors: [offered[0].id, offered[1].id, offered[0].id] },
      { comparisonAnchors: [offered[0].id, offered[1].id, calibrationExamples.find(row => !offered.includes(row)).id] }])
    assert.throws(() => difficultyEvidence({...full, ...change}, offered), /INVALID_AI_DIFFICULTY/);
  const service = bareAiServices(), job = { state: {}, input: {features:{compactCalibration:1}} }, problem = {id:3};
  const snapshot = {statements:[], samples:[]}, writes=[];
  service.assertSnapshot = async()=>({id:1});
  service.model = async()=>({...full, confidence:'certain'});
  require('./ai-commit.fixture.cjs').commitFixture(service,job,problem,snapshot,async(id,data)=>writes.push({id,data}));
  await assert.rejects(service.edit(job,{id:1},problem,{},snapshot,'difficulty'), /INVALID_AI_DIFFICULTY/);
  assert.equal(writes.length, 0);
  assert.equal(job.state.difficultyEvidence, undefined);
  let calls=0;
  service.model = async()=>{calls++; return {difficulty:1200};};
  await service.edit(job,{id:1},problem,{},snapshot,'difficulty');
  assert.deepEqual(writes,[{id:3,data:{difficulty:1200}}]);
  assert.equal(calls, 1);
  assert.deepEqual(job.state.difficultyEvidence, {kind:'rating_only'});
  assert.equal(job.state.difficultyRationale, '');
  service.model = async()=>full;
  await service.edit(job,{id:1},problem,{},snapshot,'difficulty');
  assert.deepEqual(job.state.difficultyEvidence, {kind:'calibrated', ...Object.fromEntries(Object.entries(full).filter(([k])=>k!=='difficulty'))});
});

test('dated evaluation removes held-out rows and earlier duplicates and only scores supplied model estimates', () => {
  const {cohorts,evaluate}=require('../../test/ai-calibration-evaluation.cjs');
  const cases=cohorts(), held=new Set(cases.map(x=>x.target.id));
  for(const {target,full,shortlist} of cases){
    assert(full.every(row=>!held.has(row.id) && row.contestDateUTC<target.contestDateUTC));
    assert(shortlist.every(row=>full.includes(row)));
  }
  assert.equal(evaluate().estimates,undefined);
  const mock=cases.map(({target})=>({id:target.id,full:target.rating,shortlist:target.rating+100,setter:target.rating}));
  const {estimates}=evaluate(mock);
  assert.equal(estimates.full.medianAbsoluteError,0);
  assert.equal(estimates.shortlist.meanAbsoluteError,100);
  assert.equal(estimates.shortlist.perBandBias['900'],100);
  assert.equal(estimates.full.setterExactAgreement,1);
  assert.equal(estimates.shortlist.setterExactAgreement,0);
  assert.throws(()=>evaluate(mock.slice(1)),/Expected/);
});

test('translated topics recover corresponding terms and every dated band without inferred setter labels',()=>{
  const {calibrationTerms}=require('./ai-difficulty.ts');
  const {multilingual}=require('../../test/ai-calibration-evaluation.cjs');
  assert(calibrationTerms('用二分查找、双指针和动态规划').has('binary'));
  assert(calibrationTerms('用二分查找、双指针和动态规划').has('dp'));
  for(const result of Object.values(multilingual())){
    assert.equal(result.heldOut,28);
    assert.equal(result.bandCoverage,1);
    assert(result.recall>0 && result.meanAbsoluteError>0);
    assert.equal(result.setterAgreement,null);
  }
});

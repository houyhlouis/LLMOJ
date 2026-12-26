const {test}=require('node:test');const assert=require('node:assert/strict');const fs=require('node:fs');const os=require('node:os');const path=require('node:path');const crypto=require('node:crypto');const ts=require('typescript');require('reflect-metadata');
require.extensions['.ts']=(m,f)=>m._compile(ts.transpileModule(fs.readFileSync(f,'utf8'),{compilerOptions:{target:ts.ScriptTarget.ES2019,module:ts.ModuleKind.CommonJS,esModuleInterop:true,experimentalDecorators:true,emitDecoratorMetadata:true}}).outputText,f);
const { aiServices, bareAiServices } = require("./ai-test-services.cjs");
const {qualityState,qualityReceipt}=require('./ai-quality.fixture.cjs');
const cpp='int main(){return 0;}';
async function fixture(type,mode,body){const directory=fs.mkdtempSync(path.join(os.tmpdir(),'hyhoj-ai-protocol-test-')),old=process.env.HYHOJ_AI_GENERATED_DIR,oldSamples=process.env.HYHOJ_AI_SAMPLE_INPUTS_DIR;process.env.HYHOJ_AI_GENERATED_DIR=directory;process.env.HYHOJ_AI_SAMPLE_INPUTS_DIR=directory;
 const writes=[],publications=[],requests=[],user={id:4},problem={id:8,type},snapshot={id:8,type,statements:[],samples:[{inputData:'dialogue example',outputData:'not a hidden state'}],judgeInfo:{timeLimit:1700,memoryLimit:128}},job={id:crypto.randomUUID(),input:{count:5},state:{plan:{subtasks:[{id:1,points:100,constraints:'n=1',coverage:['minimum']}],needsSpj:false,timeLimitMs:1700,memoryLimitMiB:128,protocolInputFormat:'A single hidden integer.',protocolDescription:'Respond to permitted queries.',publicInterface:'void Alice(int); void Bob();'},makeCode:cpp,stdCode:mode==='grader'?'void Alice(int){} void Bob(){}':cpp,validatorCode:cpp,interactorCode:type==='Interaction'?cpp:undefined,managerCode:type==='Communication'?cpp:undefined,graderCode:mode==='grader'?cpp:undefined,protocolExtraSourceFiles:mode==='grader'?{'public.h':'void Alice(int); void Bob();'}:undefined,communicationMode:mode,protocolSamples:[]}};
 const service=aiServices({}, {}, {}, {userHasPrivilege:async()=>true,permissionDecision:async()=>true},{userHasPermission:async()=>true,getProblemFiles:async()=>[],addProblemFilesFromDisk:async(_p,type,files,options)=>{assert.equal(type,"AdditionalFile");assert.equal(options.replaceExisting,false);await options.authorize();for(const file of files)writes.push({name:file.filename,bytes:fs.readFileSync(file.path),type});},updateProblemJudgeInfo:async(_p,info)=>{publications.push(info);return null;}},{},{});service.assertJob=service.assertSnapshot=async()=>user;service.checkpoint=async()=>{};service.cleanupSandbox=async()=>{};service.putFile=async(_p,name,bytes)=>writes.push({name,bytes});service.runSandbox=async(_,request)=>{requests.push(request);const out=path.join(directory,job.id);fs.mkdirSync(out,{recursive:true});const files=[];for(let i=1;i<=5;i++)for(const ext of ['in','out']){const name=i+'.'+ext;fs.writeFileSync(path.join(out,name),ext==='in'?'1\n':'');files.push(name);}return {directory:out,files,validation:{samplesPassed:type==='Traditional'?1:0,sampleInputsPassed:type==='Traditional'?1:job.state.protocolSamples.length,inputsPassed:5,protocolCasesPassed:type==='Traditional'?0:5,protocolSamplesPassed:job.state.protocolSamples.length,...(type==='Traditional'?{quality:qualityReceipt(request)}:{})}};};
 if(type==='Traditional')Object.assign(job.state,qualityState());
 job.state.testdataSnapshotHash=service.testdataFingerprint(snapshot);
 try{await body({service,job,snapshot,problem,user,writes,publications,requests,run:()=>service.testdata(job,user,problem,{},snapshot,0,100)});}finally{if(old===undefined)delete process.env.HYHOJ_AI_GENERATED_DIR;else process.env.HYHOJ_AI_GENERATED_DIR=old;if(oldSamples===undefined)delete process.env.HYHOJ_AI_SAMPLE_INPUTS_DIR;else process.env.HYHOJ_AI_SAMPLE_INPUTS_DIR=oldSamples;fs.rmSync(directory,{recursive:true,force:true});}}
for(const[type,mode]of[['Interaction',undefined],['Communication','run-twice'],['Communication','grader']])test(type+' '+(mode||'stdio')+' publishes real protocol judging with immutable helper files and input-only cases',()=>fixture(type,mode,async f=>{await f.run();const r=f.requests[0],info=f.publications[0];assert.equal(r.problemType,type);assert.deepEqual(r.samples,[]);assert.deepEqual(r.protocolSamples,[]);assert.equal(r.stdTimeLimitMs,1700);assert.equal(r.stdMemoryLimitMiB,128);assert.equal(info.runSamples,false);assert.equal(info.subtasks[0].testcases.length,5);assert(info.subtasks[0].testcases.every(c=>Object.keys(c).join(',')==='inputFile'));const role=type==='Interaction'?'interactor':'manager';assert.equal(info[role].interface,type==='Interaction'?'stdio':'run-twice');assert(f.writes.some(w=>w.name===info[role].filename));assert(f.job.state.warnings.includes('REFERENCE_SAMPLES_UNAVAILABLE'));if(mode==='grader'){assert(info.grader.filename.endsWith('grader.cpp'));assert(f.writes.some(w=>w.name===info.grader.filename));assert(info.extraSourceFiles.cpp['public.h'].endsWith('public.h'));assert.equal(r.graderCode,cpp);}}));
test('protocol sample and generated-case validation counts are both required before publication',()=>fixture('Interaction',undefined,async f=>{f.job.state.protocolSamples=[{input:'1\n'}];await f.run();assert.equal(f.requests[0].protocolSamples.length,1);assert(!f.job.state.warnings?.includes('REFERENCE_SAMPLES_UNAVAILABLE'));f.publications.length=0;delete f.job.state.testdataManifestId;f.service.runSandbox=async()=>({directory:'/not-used',files:[],validation:{samplesPassed:0,sampleInputsPassed:1,inputsPassed:5,protocolSamplesPassed:1,protocolCasesPassed:4}});await assert.rejects(f.run(),/INVALID_SANDBOX_RESPONSE/);assert.equal(f.publications.length,0);}));
test('an unknown protocol plan fails before source generation or publication',()=>fixture('Interaction',undefined,async f=>{delete f.job.state.plan.protocolInputFormat;await assert.rejects(f.run(),/INVALID_AI_PROTOCOL/);assert.equal(f.requests.length,0);assert.equal(f.publications.length,0);}));
test('traditional preflight and formal judging receive the exact established checker despite conflicting suggestions',async()=>{for(const checker of [{type:'integers'},{type:'binary'},{type:'tokens',caseSensitive:true},{type:'tokens',caseSensitive:false},{type:'lines',caseSensitive:true},{type:'lines',caseSensitive:false},{type:'floats',precision:6}])await fixture('Traditional',undefined,async f=>{f.snapshot.judgeInfo.checker=checker;Object.assign(f.job.state.plan,{outputComparison:checker.type==='lines'?'tokens':'lines',caseSensitive:!checker.caseSensitive,needsSpj:true,builtinChecker:{type:'binary'}});f.job.state.checkerCode=cpp;f.job.state.testdataSnapshotHash=f.service.testdataFingerprint(f.snapshot);await f.run();assert.deepEqual(f.requests[0].checker,checker);assert.equal(f.requests[0].checkerCode,undefined);assert.equal(f.job.state.plan.builtinChecker,undefined);assert.deepEqual(f.publications[0].checker,checker);});});
test('existing uploaded grader and public headers are read as bounded sources without rewriting their content',async()=>{const base=fs.mkdtempSync(path.join(os.tmpdir(),'hyhoj-ai-helper-test-')),old=process.env.HYHOJ_AI_SAMPLE_INPUTS_DIR;process.env.HYHOJ_AI_SAMPLE_INPUTS_DIR=base;const bytes={manager:cpp,grader:'#include "public.h"\n'+cpp,header:'void Alice(int);'};const svc=aiServices({}, {}, {}, {}, {getProblemFiles:async()=>[{filename:'manager.cpp',uuid:'manager'},{filename:'grader.cpp',uuid:'grader'},{filename:'public.h',uuid:'header'}]}, {}, {downloadFileToPath:async(uuid,target,limit)=>{assert.equal(limit,256*1024);fs.writeFileSync(target,bytes[uuid]);return bytes[uuid].length;}});svc.assertSnapshot=async()=>({id:4});try{const result=await svc.readExistingAiHelpers({state:{}},{id:8},{judgeInfo:{manager:{filename:'manager.cpp',language:'cpp',interface:'run-twice'},grader:{filename:'grader.cpp'},extraSourceFiles:{cpp:{'public.h':'public.h'}}}});assert.equal(result.managerCode,bytes.manager);assert.equal(result.graderCode,bytes.grader);assert.deepEqual(result.extraSourceFiles,{'public.h':bytes.header});assert.deepEqual(fs.readdirSync(base),[]);}finally{if(old===undefined)delete process.env.HYHOJ_AI_SAMPLE_INPUTS_DIR;else process.env.HYHOJ_AI_SAMPLE_INPUTS_DIR=old;fs.rmSync(base,{recursive:true,force:true});}});

test('a resumed grader plan preserves a structured public API with exact signatures',()=>fixture('Communication','grader',async f=>{const api={publicHeaderFilenames:['communication.h'],header:'communication.h',functions:[{name:'Alice',signature:'std::string Alice(int n);'},{name:'Bob',signature:'int Bob(std::string message);'}],callbacks:[]};f.job.state.plan.publicInterface=api;await f.run();assert.deepEqual(JSON.parse(f.job.state.plan.publicInterface),api);assert.equal(f.publications.length,1);}));
test('malformed structured public interfaces cannot reach source generation',async()=>{for(const api of [{},{functions:[{name:'Alice',signature:''}]},{functions:[{name:'Alice',signature:'void Alice(int);'}],publicHeaderFilenames:['../private.h']},{functions:[{name:'Alice',signature:'void Alice(int);'}],callbacks:[{}]},' '.repeat(3),'x'.repeat(32769)])await fixture('Communication','grader',async f=>{f.job.state.plan.publicInterface=api;await assert.rejects(f.run(),/INVALID_AI_PROTOCOL/);assert.equal(f.requests.length,0);assert.equal(f.publications.length,0);});});

test('actual SPJ/interactor/manager generation requests preserve legal integer and whitespace forms',async()=>{const provider=require('./ai-provider.ts'),original=provider.generateText;try{for(const type of ['Traditional','Interaction','Communication'])await fixture(type,type==='Communication'?'run-twice':undefined,async f=>{const role=type==='Traditional'?'checker':type==='Interaction'?'interactor':'manager';delete f.job.state[role+'Code'];if(type==='Traditional')f.job.state.plan.needsSpj=true;let requests=0;provider.generateText=async(_config,_system,prompt)=>{requests++;assert(prompt.startsWith('Generate ONLY '+role+'.cpp'));assert.match(prompt,/parse the complete signed decimal token by value/);assert.match(prompt,/accept leading zeros and an optional plus sign/);assert.match(prompt,/strict formatting ONLY to explicitly stated exact syntax/);assert.match(prompt,/do not weaken required literal protocol commands/);return cpp;};await f.run();assert.equal(requests,1);assert.equal(f.publications.length,1);});}finally{provider.generateText=original;}});

test('grader plan and both generated bridge roles preserve exact typed string bytes and lengths',()=>fixture('Communication','grader',async f=>{const provider=require('./ai-provider.ts'),original=provider.generateText,plan=f.job.state.plan;delete f.job.state.plan;delete f.job.state.managerCode;delete f.job.state.graderCode;delete f.job.state.protocolExtraSourceFiles;const seen=[];const inspect=(role,prompt)=>{seen.push(role);assert.match(prompt,/both manager and grader MUST implement that same framing/);assert.match(prompt,/explicit byte length and exactly that many raw bytes/);assert.match(prompt,/Never use operator>> token extraction, trim, split, strlen/);assert.match(prompt,/actual complete function return value/);assert.match(prompt,/any whitespace\/NUL byte or a 17-byte value is invalid/);assert.match(prompt,/Preserve exact public function signatures/);assert.match(prompt,/NEVER to the contents or length of a typed string/);};f.service.model=async(_config,prompt)=>{if(prompt.startsWith('Design a test-data plan')){inspect('plan',prompt);return plan;}assert(prompt.startsWith('Generate a GCC 14 C++17 communication grader'));inspect('grader',prompt);return{graderCode:cpp,extraSourceFiles:[{filename:'public.h',code:'void Alice(int); void Bob();'}]};};provider.generateText=async(_config,_system,prompt)=>{assert(prompt.startsWith('Generate ONLY manager.cpp'));inspect('manager',prompt);return cpp;};try{await f.run();assert.deepEqual(seen,['plan','manager','grader']);assert.equal(f.publications.length,1);}finally{provider.generateText=original;}}));

// Review Part III, W02: the protocol path keeps the problem's scoring with the same builder, and its own interactor's
// settings, which its checks run with
test('protocol regeneration keeps the scoring and the interactor settings it was checked with', () =>
  fixture('Interaction', undefined, async f => {
    const { existingScoring } = require('./ai-judging-contract.ts');
    const interactor = {
      interface: 'stdio',
      language: 'cpp',
      compileAndRunOptions: { compiler: 'clang++', std: 'c++20', O: '3', m: '64' },
      filename: 'interactor.cpp',
      timeLimit: 3000,
      memoryLimit: 64,
      sharedMemorySize: 8
    };
    f.snapshot.judgeInfo = {
      timeLimit: 1700,
      memoryLimit: 128,
      runSamples: false,
      subtasks: [{ points: 100, scoringType: 'GroupMin', testcases: [{ inputFile: 'old.in' }] }],
      interactor
    };
    f.job.state.testdataSnapshotHash = f.service.testdataFingerprint(f.snapshot);
    await f.run();
    const [info] = f.publications;
    assert.deepEqual(info.subtasks.map(({ testcases, ...settings }) => settings), [{ points: 100, scoringType: 'GroupMin' }]);
    assert.equal(existingScoring(info).digest, existingScoring(f.snapshot.judgeInfo).digest);
    assert.deepEqual({ ...info.interactor, filename: 'interactor.cpp' }, interactor);
    assert.deepEqual(f.requests[0].profiles.roles.interactor, {
      language: 'cpp',
      compileAndRunOptions: interactor.compileAndRunOptions,
      timeLimitMs: 3000,
      memoryLimitMiB: 64,
      cpu: 'Interactor',
      testlib: true,
      extraSources: true,
      sharedMemorySize: 8,
      origin: 'problem'
    });
  }));

test('a generated interactor is checked with the limits it is published with', () =>
  fixture('Interaction', undefined, async f => {
    await f.run();
    const [info] = f.publications;
    const profile = f.requests[0].profiles.roles.interactor;
    assert.deepEqual([info.interactor.timeLimit, info.interactor.memoryLimit], [5000, 256]);
    assert.deepEqual([profile.timeLimitMs, profile.memoryLimitMiB, profile.origin], [5000, 256, 'ai']);
    assert.equal(f.requests[0].profiles.roles.checker, undefined);
  }));

test('regeneration keeps the default standard streams despite named instructions and a contrary model plan', async () => {
  const provider = require('./ai-provider.ts');
  const original = provider.generateText;
  const {types} = require('../problem/archive-plan-harness.cjs').judgeTypes();
  const named = {inputFilename:'homework.in',outputFilename:'homework.out'};
  try {
    for (const prompts of [0, 1]) await fixture('Traditional', undefined, async f => {
      f.snapshot.judgeInfo = types.type('Traditional').getDefaultJudgeInfo();
      assert.equal('fileIo' in f.snapshot.judgeInfo, false);
      f.snapshot.statements = [{locale:'en_US',title:'Task',contentSections:[
        {type:'Text',sectionTitle:'Input',text:'Input file: homework.in'},
        {type:'Text',sectionTitle:'Output',text:'Output file: homework.out'}
      ]}];
      f.job.input.features = {prompts};
      f.job.state.testdataSnapshotHash = f.service.testdataFingerprint(f.snapshot);
      for (const key of ['plan','qualityPlan','makeCode','stdCode','validatorCode']) delete f.job.state[key];
      f.job.state.generationFailure = 'INVALID_AI_FILE_IO';
      const generated = [];
      f.service.model = async (_config, prompt) => {
        if (prompt.startsWith("Independently analyze")) {
          assert.match(prompt, /"fileIo":null/);
          generated.push('quality');
          return qualityState().qualityPlan;
        }
        assert.match(prompt, /effective judging fileIo is already verified as null/);
        assert.match(prompt, /homework\.in/);
        generated.push('plan');
        return {subtasks:[{id:1, points:100, constraints:'n=1',coverage:['minimum']}],
          needsSpj:false, timeLimitMs:1000, memoryLimitMiB:128, fileIo:named};
      };
      const reference = '#include <iostream>\nint main(){int x;std::cin>>x;std::cout<<x;}';
      provider.generateText = async (_config, _system, prompt) => {
        const role = prompt.match(/^Generate ONLY ([\w-]+)\.cpp/)[1];
        assert.match(prompt, /"fileIo":null/);
        assert.doesNotMatch(prompt, /"inputFilename":"homework.in"/);
        if (role === 'std') assert.match(prompt, /Read stdin and write stdout, no freopen/);
        generated.push(role);
        return role === 'std' ? reference : cpp;
      };
      await f.run();
      assert.deepEqual(generated.sort(), ['plan','quality','make','validator','std','small-make','oracle','alternative','challenge'].sort());
      assert.equal(f.job.state.plan.fileIo, null);
      assert.equal(f.job.state.judging.fileIo, null);
      assert.ok(f.requests.length > 0);
      for (const run of f.requests) {
        assert.equal(run.stdCode, reference);
        assert.equal(run.stdFileIo, null);
        assert.equal(run.profiles.roles.std.fileIo, undefined);
      }
      assert.equal(f.publications.length, 1);
      assert.equal(f.publications[0].fileIo, null);
      assert.equal(f.publications[0].selfEval?.standardFileIo, undefined);
    });
  } finally {
    provider.generateText = original;
  }
});

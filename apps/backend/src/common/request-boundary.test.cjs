const assert = require("node:assert/strict");
const {test}=require("node:test");
const {EventEmitter}=require("node:events");
const fs=require("node:fs");
const path=require("node:path");
const ts=require("typescript");
require("../metrics/site-query-harness.cjs");
const {Logger,ForbiddenException,ConflictException,HttpException}=require("@nestjs/common");
const {RequestIdMiddleware}=require("./request-id.middleware.ts");
const {ErrorFilter}=require("../error.filter.ts");
const marker="do-not-echo-private-data";
const uuid=crypto.randomUUID();

test("accept a single UUID and log the registered route once, even when a response closes after finish",t=>{
  const logs=[];
  t.mock.method(Logger.prototype,"warn",message=>logs.push(message));
  let now=0;
  t.mock.method(performance,"now",()=>now);
  function begin(value,distinct){
    const res=Object.assign(new EventEmitter(),{statusCode:204,setHeader(key,id){assert.equal(key,"X-Request-Id");this.id=id;}});
    const req={headers:{"x-request-id":value,authorization:marker},headersDistinct:distinct,body:{x:marker},
      route:{path:"/api/user/:id"},originalUrl:"/api/user/"+marker};
    new RequestIdMiddleware().use(req,res,()=>assert.equal(res.id,req.requestId));
    return res;
  }
  for(const [id,distinct] of [[undefined],[uuid+"\n"],[uuid+"x"],[uuid+","+uuid],[[uuid]],[uuid,{"x-request-id":[uuid,uuid]}],[marker]]) {
    const res=begin(id,distinct);
    assert.match(res.id,/^[0-9a-f-]{36}$/);
    assert.notEqual(res.id,uuid);
    res.emit("finish");
  }
  assert.deepEqual(logs,[]);
  const res=begin(uuid);
  assert.equal(res.id,uuid);
  res.emit("close");
  res.emit("finish");
  const slow=begin(uuid);
  now=60001;
  slow.emit("finish");
  slow.emit("close");
  assert.deepEqual(logs,[`[${uuid}] /api/user/:id client gone 0ms`,`[${uuid}] /api/user/:id 204 60001ms`]);
});

test("HTTP errors expose codes and typed recovery fields only",()=>{
  const filter=new ErrorFilter({}, {counter:()=>({inc(){}})});
  for(const [error,code,extra] of [
    [new ForbiddenException(marker),"FORBIDDEN",{}],
    [new HttpException({error:marker,details:marker,stack:marker},500),"INTERNAL_ERROR",{}],
    [new ConflictException({error:"REJUDGE_IN_PROGRESS",batchId:7,message:marker}),"REJUDGE_IN_PROGRESS",{batchId:7}],
    [new HttpException({error:"OPERATION_OWNER_CHANGED",stack:marker},200),"OPERATION_OWNER_CHANGED",{}]
  ]){
    const response={status(status){assert.equal(status,error.getStatus());return this;},send(value){this.body=value;}};
    filter.catch(error,{getType:()=>"http",switchToHttp:()=>({getRequest:()=>({requestId:uuid,body:{x:marker},headers:{authorization:marker}}),getResponse:()=>response})});
    assert.deepEqual(response.body,{requestId:uuid,error:code,statusCode:error.getStatus(),...extra});
  }
});

test("a bootstrap failure gives localized text and an ID, with no headers, body or stack in the answer or diagnostics",async t=>{
  const source=fs.readFileSync(path.join(__dirname,"../../../../packages/bootstrap-core/src/index.ts"),"utf8");
  const code=ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2020,esModuleInterop:true}}).outputText;
  const output={};
  const logs=[];
  t.mock.method(console,"error",(...values)=>logs.push(values.join(" ")));
  const config={get responseDataForRegion(){return new Proxy({},{get(){throw new Error(marker);}});},buildInfo:{buildTime:marker,buildCommit:marker}};
  new Function("require","exports",code)(()=>config,output);
  for(const lang of ["zh-CN","en-US"]){
    const req=new Request("https://example.invalid/"+marker,{method:"POST",body:marker,headers:{"X-Verbose":"1","Accept-Language":lang,authorization:marker}});
    const response=output.handleRequest(req,{ipRegion:marker});
    const body=await response.text(),id=response.headers.get("X-Request-Id");
    assert.equal(response.status,500);
    assert.match(id,/^[0-9a-f-]{36}$/);
    assert.ok(body.includes(id)&&logs.at(-1).includes(id));
    assert.match(body,lang==="zh-CN"?/错误编号/:/Error ID/);
    assert.doesNotMatch(JSON.stringify([logs,body,[...response.headers]]),/do-not-echo|Error:|\\n +at /);
  }
  assert.equal(logs.length,2);
  assert.ok(logs.every(line=>line.length<100));
});

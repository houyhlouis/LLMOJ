const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { spawn, spawnSync, execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const numeric = { framing: "line", payloadBytes: 16, integer: { min: 0, max: 99 }, incoming: [] };
const query = {
  ...numeric,
  queries: { command: "?", answer: "!", max: 2 },
  incoming: [{ oneOf: ["8\n"] }, { oneOf: ["0\n", "1\n"] }]
};
const header = "int Encode(int);\nint Decode(int);\nvoid Put(int);\n";
const functions = [
  { name: "Encode", signature: "int Encode(int value);", owner: "contestant", role: "sender" },
  { name: "Decode", signature: "int Decode(int word);", owner: "contestant", role: "receiver" },
  { name: "Put", signature: "void Put(int word);", owner: "grader", role: "sender" }
];
const grader =
  '#include "relay.h"\n#include <iostream>\nvoid Put(int) {}\nint main(){ int s,x; if(!(std::cin>>s>>x))return 2; std::cout<<(s==1?Encode(x):Decode(x))<<std::endl; }\n';
const solution =
  '#include "relay.h"\n#include <cstdio>\nstatic int retained;\nint Encode(int x){retained=x;std::fclose(std::fopen("sender","w"));return x+1;}\nint Decode(int word){if(retained || std::fopen("sender","r"))return 0; return word-1;}\n';
const state = randomUUID();
const referee =
  "#include <cstdio>\n#include <cstdlib>\n#include <csignal>\n#include <poll.h>\n" +
  'int reject(){std::fputs("wrong answer\\n",stderr);return 1;}\n' +
  "int main(int argc,char **argv){signal(SIGPIPE,SIG_IGN); int stage = argc==5?std::atoi(argv[4]):0; int x=8;\n" +
  'if(stage==2){auto file=std::fopen(argv[3],"r"); if(!file||std::fscanf(file,"%d",&x)!=1)return 3;std::fclose(file);}\n' +
  'if(stage)std::printf("%d ",stage);std::printf("%d\\n",x);if(std::fflush(stdout)!=0)return reject();\n' +
  "pollfd f{0,POLLIN,0};if(poll(&f,1,2000)!=1)return reject();\n" +
  "char s[64]={};if(!std::fgets(s,sizeof s,stdin))return reject();int value;char c;\n" +
  'if(std::sscanf(s,stage?"%d%c":"! %d%c",&value,&c)!=2||c!=10||value!=(stage==1?9:8))return reject();\n' +
  'if(stage==1){auto file=std::fopen(argv[3],"w");std::fprintf(file,"%d\\n",value);std::fclose(file);}\n' +
  'std::fprintf(stderr,"ok %s\\n","' +
  state +
  '"); }\n';
const interactive = '#include <iostream>\nint main(){int x;std::cin>>x;std::cout<<"! "<<x<<std::endl;}\n';

// Trusted tiny source fixtures only. Use Linux FIFO endpoints so that the exact
// libuv relay sees short reads, EOF and broken pipes from real child processes.
function native(stubs, root, calls, load) {
  const status = stubs["simple-sandbox"].SandboxStatus;
  delete stubs["./posixUtils"];
  stubs.bindings = () => ({
    fcntl_set_cloexec() {},
    close: fs.closeSync,
    pipe() {
      const pipe = path.join(root, randomUUID());
      execFileSync("mkfifo", [pipe], { stdio: "ignore" });
      const temp = fs.openSync(pipe, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
      const write = fs.openSync(pipe, fs.constants.O_WRONLY);
      const read = fs.openSync(pipe, fs.constants.O_RDONLY);
      fs.closeSync(temp);
      fs.unlinkSync(pipe);
      return { read, write };
    }
  });
  const sandbox = stubs["./sandbox"];
  sandbox.CpuAffinityStrategy = { Compiler: "Compiler", UserProgram: "UserProgram", Interactor: "Interactor" };
  const adapt = options => name => {
    const mount = options.extraMounts.find(m => name.startsWith(m.mappedPath.inside));
    return mount ? path.join(mount.mappedPath.outside, name.slice(mount.mappedPath.inside.length)) : name;
  };
  const exit = (code, signal) => ({
    code,
    termination: signal ? "signaled" : "exited",
    status: code === 0 ? status.OK : status.RuntimeError,
    time: 1e6,
    memory: 8192
  });
  sandbox.runSandbox = async (_, options) => {
    const outside = adapt(options);
    const args = options.parameters.filter(v => v != null).map(outside);
    const stdout = fs.openSync(outside(options.stdout), "w");
    const stderr = options.stdout === options.stderr ? stdout : fs.openSync(outside(options.stderr), "w");
    const out = spawnSync(options.executable, args, {
      timeout: 15000,
      cwd: outside(options.workingDirectory),
      stdio: ["ignore", stdout, stderr]
    });
    fs.closeSync(stdout);
    if (stderr !== stdout) fs.closeSync(stderr);
    if (out.error) throw out.error;
    calls.compiled.push({ command: options.executable, status: out.status });
    return exit(out.status, out.signal);
  };
  const active = new Set();
  calls.active = active;
  sandbox.startSandbox = async (_, options) => {
    const outside = adapt(options);
    const cwd = outside(options.workingDirectory);
    const helper = options.cpuAffinity === "Interactor";
    if (!helper) {
      assert.deepEqual(fs.readdirSync(cwd), []);
      assert.equal(options.extraMounts.length, 2);
      assert.equal(options.extraMounts[0].readOnly, true);
      assert.equal(path.basename(options.extraMounts[0].mappedPath.outside), "std");
      assert.deepEqual(fs.readdirSync(options.tempDirectoryOutside), []);
      assert.equal(options.parameters.length, 0);
    }
    const err = fs.openSync(outside(options.stderr), "w");
    const child = spawn(outside(options.executable), options.parameters.map(outside), {
      cwd,
      env: options.environments,
      stdio: [options.stdin.fd, options.stdout.fd, err]
    });
    fs.closeSync(err);
    active.add(child.pid);
    const stopped = new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", (code, signal) => {
        active.delete(child.pid);
        resolve(exit(code, signal));
      });
    });
    const scope = load("cancelScope.ts").currentCancelScope();
    const off = scope?.onCancel(() => child.kill("SIGKILL"));
    const timer = setTimeout(() => child.kill("SIGKILL"), 6000);
    stopped.finally(() => {
      clearTimeout(timer);
      off?.();
    });
    calls.executed.push({
      pid: child.pid,
      cwd,
      helper,
      memory: options.memory,
      time: options.time,
      temp: options.tempDirectoryOutside
    });
    calls.started?.(child, helper);
    return {
      waitForStop: async () => {
        const result = await stopped;
        if (scope?.isCanceled()) throw scope.error();
        return result;
      },
      stop: () => {
        if (active.has(child.pid)) child.kill("SIGKILL");
      }
    };
  };
}

module.exports = { numeric, query, header, functions, grader, solution, state, referee, interactive, native };

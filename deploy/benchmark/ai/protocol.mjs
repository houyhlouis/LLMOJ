// The saved examples are complete public simulator states. The role grants
// below apply only to those examples, never to an evaluation bank member.
export function declaration(fixture) {
  const line = (min, max, incoming) => ({ framing: "line", payloadBytes: 32, integer: { min, max }, incoming });
  const stages =
    fixture.id === "lantern"
      ? [
          {
            ...line(1, 8, [{ oneOf: ["8\n"] }, ...Array.from({ length: 30 }, () => ({ oneOf: ["0\n", "1\n"] }))]),
            queries: { max: 30, command: "?", answer: "!" }
          }
        ]
      : [
          line(0, 155117519, [{ oneOf: ["1 32767\n"] }]),
          line(0, 1073741823, [{ forward: true, prefix: "2 ", suffix: "\n" }])
        ];
  return { contract: fixture.contract, examples: [{ sample: 1, stages }] };
}
export const submittedSource = fixture =>
  fixture.id === "relay" ? fixture.programs.std.replace("int choose(", "static int choose(") : fixture.programs.std;

// Give a contestant its CPU allowance before rejecting silence. Blocking
// costs 40% wall time, so twice the limit still fits the helper's watchdog.
const responseWait = fixture => 2 * fixture.judgeInfo.timeLimit;

// Supply the original reference helper with bounded waits for the silence
// and broken-pipe checks. The ordinary fixture and evaluation bank are immutable.
export function authoringFixture(fixture) {
  const role = fixture.id === "relay" ? "manager" : "interactor";
  const source =
    "#include <poll.h>\n#include <csignal>\n" +
    fixture.programs[role]
      .replace(/(int main\([^{]+\{)/, "$1 signal(SIGPIPE,SIG_IGN);")
      .replace(
        "if (!(cin>>command))",
        `pollfd ready{0,POLLIN,0}; if(!cout||poll(&ready,1,${responseWait(fixture)})!=1)reject(); if (!(cin>>command))`
      )
      .replace(
        "string token;",
        "string token;" +
          (role === "manager"
            ? `pollfd ready{0,POLLIN,0}; if(!cout||poll(&ready,1,${responseWait(fixture)})!=1)reject();`
            : "")
      );
  return { ...fixture, programs: { ...fixture.programs, [role]: source } };
}

// A second implementation from the public protocol. Read complete lines
// and use a separate parser and state transition for each phase.
export function secondHelper(id, wait = 2000) {
  const common = [
    "#include <bits/stdc++.h>",
    "#include <poll.h>",
    "#include <csignal>",
    "using namespace std;",
    'void bad(){cerr<<"wrong answer"<<endl;exit(1);}',
    'void ok(){cin>>ws;if(!cin.eof())bad();cerr<<"ok"<<endl;exit(0);}',
    `string line(){pollfd p{0,POLLIN,0};string s;if(!cout||poll(&p,1,${wait})!=1||!getline(cin,s)||cin.eof()||s.size()>64)bad();return s;}`,
    "int main(int argc,char** a){signal(SIGPIPE,SIG_IGN);ifstream fin(a[1]);long long x,y;string rest;"
  ];
  const logic =
    id === "lantern"
      ? [
          "long long n,h;if(!(fin>>n>>h)||h<1||h>n||n>1000000000||(fin>>rest))return 3;cout<<n<<endl;",
          "for(int i=0;i<=30;i++){istringstream row(line());string c;if(!(row>>c>>x)||x<1||x>n||(row>>rest))bad();",
          'if(c=="!"&&h==x)ok();if(c!="?"||i==30)bad();cout<<int(h>=x)<<endl;} bad();}'
        ]
      : [
          "if(argc!=5||!(fin>>x)||x<0||x>=(1LL<<30)||__builtin_popcount(x)!=15||(fin>>rest))return 3;",
          'bool first=string(a[4])=="1";if(first)cout<<"1 "<<x<<endl;else{ifstream f(a[3]);if(!(f>>y))return 3;cout<<"2 "<<y<<endl;}',
          "istringstream row(line());if(!(row>>y)||(row>>rest))bad();if(first){if(y<0||y>=155117520)bad();ofstream f(a[3]);f<<y<<endl;if(!f)return 3;}else if(y!=x)bad();ok();}"
        ];
  return [...common, ...logic].join("\n");
}

export function protocolProposal(fixture, states, messages, seeded, envelope) {
  const ask = messages.map(m => m.content).join("\n");
  const relay = fixture.id === "relay";
  const [input, illegal] = relay ? ["49151\n", "1\n"] : ["3 3\n", "3 4\n"];
  const response = {
    explanation: fixture.plan.protocolDescription,
    complexity: "Bounded dialogue and constant auxiliary state."
  };
  if (ask.includes("Protocol controls.")) {
    const { classify } = states.find(m => m?.classify);
    return envelope("alternative", {
      ...response,
      ...(states.some(m => m?.workspaceHead) && { files: [] }),
      labels: classify.map(q => ({
        id: q.id,
        accepted: q.input.trim().split(/\s+/).join(" ") === input.trim().split(/\s+/).join(" ") ? "yes" : "no",
        reason: fixture.contract.scoring.metric
      }))
    });
  }
  const goal = states.find(m => m?.goal && m.role).goal;
  if (ask.includes("Independently implement a second simulator")) {
    return envelope("oracle", {
      ...response,
      files: [{ name: relay ? "manager" : "interactor", code: secondHelper(fixture.id, responseWait(fixture)) }],
      ...(goal === "data" && {
        controls: [
          {
            subtask: 1,
            input,
            illegal,
            whitespace: "tokens",
            reason: relay ? "Exactly fifteen open shutters" : "The prefix length cannot exceed n"
          }
        ]
      })
    });
  }
  const files = [{ name: "std", code: submittedSource(fixture) }];
  if (goal === "data") {
    files.push(
      { name: "validator", code: fixture.programs.validator },
      {
        name: "make",
        code: seeded(relay ? fixture.programs.make.replace("32767\\n", "65534\\n") : fixture.programs.make)
      }
    );
    response.subtasks = fixture.plan.subtasks.map(({ id, points, constraints }) => ({ id, points, constraints }));
    response.inputFormat = fixture.plan.protocolInputFormat;
  }
  return envelope(goal === "data" ? "make" : "std", { ...response, files });
}

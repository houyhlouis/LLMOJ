import type { AiTaskContract } from "@libreoj/judge-protocol";

import type { TestPlan } from "../ai-test-plan";

// APIO 2025, Hack! https://qoj.ac/download.php?id=9205&type=statement
// This module supplies only the judging infrastructure. Never put an answer,
// a hidden case assignment or the private manager in the contestant process.
export const hackContract: AiTaskContract = {
  version: 1,
  mode: "interactive_stdio",
  lifetime: "single_session",
  linked: {
    version: 1,
    style: "linked_cpp",
    entryPoint: "hack",
    callbacks: ["collisions"],
    result: "score",
    cost: {
      metric: "vector_elements",
      reset: "invocation",
      maximum: 1000000,
      invocations: 10,
      aggregate: "group_max",
      curve: "apio-2025-hack-v1"
    }
  },
  roles: [
    { name: "contestant", permittedInformation: ["Only the results of collisions for the current fixed scenario."] }
  ],
  interface: {
    headers: [{ name: "hack.h", identity: "APIO 2025 Hack! C++ interface" }],
    functions: [
      { name: "hack", signature: "int hack()", role: "contestant", owner: "contestant" },
      {
        name: "collisions",
        signature: "long long collisions(std::vector<long long> x)",
        role: "contestant",
        owner: "grader"
      }
    ]
  },
  framing:
    "One C++ process. The grader invokes hack() 1 to 10 times. Each call has independent state and a fresh budget. Each vector must contain distinct values in [1, 10^18]. Each query starts empty.",
  scoring: {
    scope: "subtask",
    reduction: "min",
    metric:
      "All answers must be correct and all interactions valid. Subtasks 1 and 2 have binary credit. Subtask 3 uses the largest total query length of any invocation, with full credit up to 110000."
  }
};

export function hackPlan(limits: { timeLimit?: number; memoryLimit?: number }): TestPlan {
  return {
    subtasks: [500000, 1000000, 1000000000].map((limit, i) => ({
      id: i + 1,
      points: [8, 17, 75][i],
      constraints: `1 <= t <= 10, 2 <= n <= ${limit}`,
      coverage: ["Minimum and maximum n, repeated calls, near-boundary and independent interior values."],
      scoringType: "GroupMin",
      dependencies: [],
      timeLimitMs: null,
      memoryLimitMiB: null
    })),
    timeLimitMs: limits.timeLimit ?? 3000,
    memoryLimitMiB: limits.memoryLimit ?? 1024,
    needsSpj: false,
    outputComparison: "tokens",
    caseSensitive: true,
    fileIo: null,
    protocolInputFormat:
      "t followed by t fixed bucket counts, then the private group number (1 to 3). Reviewed sample grader inputs can omit this last field.",
    protocolDescription: `${hackContract.framing} ${hackContract.scoring.metric}`,
    publicInterface: JSON.stringify(hackContract.interface)
  };
}

export const hackHeader = `#pragma once
#include <vector>
int hack();
long long collisions(std::vector<long long> x);
`;

// The wire carries only acknowledgements, the requested vectors, their
// collision counts and the submitted answers. Both processes run on the
// same machine. A negative frame length terminates one invocation.
export const hackGrader = String.raw`#include "hack.h"
#include <cstdint>
#include <cstdlib>
#include <unistd.h>
namespace {
void sendBytes(const void* p, size_t len) {
    const char* b = static_cast<const char*>(p);
    while (len) {
        auto sent = ::write(1, b, len);
        if (sent <= 0) std::_Exit(0);
        len -= sent;
        b += sent;
    }
}
long long receive() {
    long long value;
    size_t offset = 0;
    while (offset < sizeof(value)) {
        auto count = ::read(0, reinterpret_cast<char*>(&value)+offset, sizeof(value)-offset);
        if (count <= 0) std::_Exit(0);
        offset += count;
    }
    return value;
}
}
long long collisions(std::vector<long long> x) {
    long long len = x.size();
    sendBytes(&len, sizeof(len));
    if (len <= 1000000) sendBytes(x.data(), x.size()*sizeof(long long));
    return receive();
}
int main() {
    while (receive() == 1) {
        const long long end[2] = {-1, hack()};
        sendBytes(end, sizeof(end));
    }
    return 0;
}
`;

const caseReader = String.raw`#include <bits/stdc++.h>
using namespace std;
bool readCase(istream& in, int expected, int& group, vector<int>& values) {
    int t;
    if (!(in >> t) || t < 1 || t > 10) return false;
    values.resize(t);
    for (auto &n : values)
        if (!(in >> n) || n < 2 || n > 1000000000) return false;
    in >> ws;
    group = 3;
    if (expected || !in.eof()) {
        if (!(in >> group) || group < 1 || group > 3 || (expected && group != expected)) return false;
        in >> ws;
    }
    const int maximum[] = {0, 500000, 1000000, 1000000000};
    return in.eof() && *max_element(values.begin(), values.end()) <= maximum[group];
}
`;
export const hackValidator =
  caseReader +
  String.raw`int main(int argc, char** argv) {
    int group;
    vector<int> values;
    return !readCase(cin, argc>1 ? atoi(argv[1]) : 0, group, values);
}
`;
export const hackInteractor =
  caseReader +
  String.raw`
[[noreturn]] void reject(const char* why) {
    fprintf(stderr, "wrong answer %s\n", why);
    exit(1);
}
long long receive() {
    long long x;
    if (fread(&x, sizeof(x), 1, stdin) != 1) reject("missing frame");
    return x;
}
void reply(long long value) {
    if (fwrite(&value, sizeof(value), 1, stdout) != 1 || fflush(stdout)) reject("incomplete exchange");
}

int main(int argc, char** argv) {
    signal(SIGPIPE, SIG_IGN);
    ifstream input(argv[1]);
    int group;
    vector<int> values;
    if (!readCase(input, 0, group, values)) {
        fprintf(stderr, "FAIL invalid test data\n");
        return 3;
    }
    long long peak = 0;
    for (int n : values) {
        long long cost = 0;
        reply(1);
        for (;;) {
            const long long k = receive();
            if (k == -1) {
                if (receive() != n) reject("incorrect return value");
                break;
            }
            if (k < 0 || k > 1000000 - cost) reject("invalid length or cost exceeded");
            cost += k;
            vector<long long> x(k);
            if (k && fread(x.data(), sizeof(long long), k, stdin) != size_t(k)) reject("incomplete query");
            sort(x.begin(), x.end());
            if (k && (x.front() < 1 || x.back() > 1000000000000000000LL)) reject("value out of range");
            if (adjacent_find(x.begin(), x.end()) != x.end()) reject("duplicate value");
            for (auto& v : x) v %= n;
            sort(x.begin(), x.end());
            long long result = 0;
            for (int i=0, first=0; i<k; ++i) {
                if (x[i] != x[first]) first=i;
                result += i-first;
            }
            reply(result);
        }
        peak = max(peak, cost);
    }
    reply(0);
    if (fgetc(stdin) != EOF) reject("trailing frame");
    // The curve is decreasing, so the minimum percentage across files
    // equals the percentage at the group's largest per-invocation cost.
    if (group != 3 || peak <= 110000) {
        fprintf(stderr, "ok\n");
        return 0;
    }
    const double points = 100.0 * log(1000000.0/(peak-90000)) / log(50.0);
    fprintf(stderr, "points %.14f\n", points);
    return 7;
}
`;

export const hackGenerator = String.raw`#include <bits/stdc++.h>
using namespace std;
int main(int argc, char** argv) {
    if (argc < 3) return 1;
    const int group = atoi(argv[1]), index = atoi(argv[2]);
    if (group < 1 || group > 3 || index < 1) return 1;
    const int maximum[] = {0, 500000, 1000000, 1000000000};
    const int limit = maximum[group];
    string line;
    getline(cin, line);
    seed_seq seed(line.begin(), line.end());
    mt19937 random(seed);
    auto pick = [&](int l, int r) { return uniform_int_distribution<int>(l,r)(random); };
    const int t = index==1 ? 10 : index==2 ? 1 : pick(2,10);
    vector<int> values(t);
    for (auto& n:values) n=pick(2,limit);
    if(index==1) {
        values[0]=2; values[1]=limit; values[2]=limit-1;
        values[3]=3; values[4]=limit; values[5]=limit/2;
    } else if(index>2) {
        if(index%3==0) values[0]=limit-pick(0,100);
        if(index%3==1) values[0]=pick(2,2048);
        if(index%3==2) values[0]=1<<pick(1,group==3?29:18);
    }
    cout<<t<<'\n';
    for(int n : values) cout<<n<<'\n';
    cout<<group<<'\n';
}
`;

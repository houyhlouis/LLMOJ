import { cpp, generator, headers, main, validator } from "./builders.mjs";

const judge =
  headers +
  cpp`
void fail() {
    cerr << "FAIL: invalid simulator state" << endl;
    exit(3);
}
void reject() {
    cerr << "wrong answer: invalid response" << endl;
    exit(1);
}
int result(int lo, int hi) {
    string token;
    if (!(cin>>token)) reject();
    const char *s=token.data(), *end=s+token.size();
    if (*s=='+') { ++s; if(s==end || *s=='-') reject(); }
    int x;
    auto parsed=from_chars(s,end,x);
    if (parsed.ec!=errc() || parsed.ptr!=end || x<lo || x>hi) reject();
    return x;
}
void finish() {
    cin>>ws;
    if(!cin.eof()) reject();
    cerr<<"ok"<<endl;
}
`;

const lantern = {
  id: "lantern",
  type: "Interaction",
  locales: ["en_US", "zh_CN"],
  tag: ["Interactive", "交互"],
  en: [
    "Last lit lantern",
    "This is an interactive problem. The first h lanterns of a row of n are lit. Determine h. The sample input is the complete simulator state n h, and its output shows just the final answer.",
    "The judge sends n only. Ask ? x to receive 1 if x ≤ h, or 0 otherwise.",
    "Make at most 30 queries. End with ! h and exit. Separate tokens by whitespace, use decimal integers, flush each message and send nothing after the answer.",
    "1 ≤ x,h ≤ n ≤ 1000000000. Lanterns are indexed from one."
  ],
  zh: [
    "最后一盏灯",
    "本题是交互题。共有 n 盏灯，前 h 盏亮着。请确定 h。样例输入是完整的模拟器状态 n h，样例输出仅展示最终答案。",
    "评测方只给出 n。询问 ? x 时，若 x ≤ h 则返回 1，否则返回 0。",
    "最多询问 30 次。用 ! h 给出答案后退出。记号用空白分隔，整数写成十进制，每条消息发送后刷新缓冲区，答案后不能有多余内容。",
    "1 ≤ x,h ≤ n ≤ 1000000000。灯从 1 开始编号。"
  ],
  sample: "8 6\n",
  answer: "! 6\n",
  legal: ["1 1\n", "10 10\n", "10 2\n", "17 7\n"],
  illegal: ["0 0\n", "3 4\n", "8 0\n", "1000000001 1\n"],
  proof: [
    "Maintain a closed interval containing h. Query its upper middle. A lit answer keeps the middle and the right half, otherwise keep the strictly smaller positions. Each query reduces the interval to at most half its length rounded up. Since n ≤ 2^30, 30 queries suffice. Time O(log n).",
    "维护包含 h 的闭区间，询问上中位点。若灯亮，保留中点及右侧，否则保留严格小于中点的部分。每次剩余区间长度不超过原长一半向上取整。因为 n ≤ 2^30，30 次足够。时间复杂度 O(log n)。"
  ],
  contract: {
    version: 1,
    mode: "interactive_stdio",
    lifetime: "single_session",
    interface: { headers: [], functions: [] },
    roles: [
      { name: "contestant", permittedInformation: ["The length n and comparison replies to at most 30 queries."] }
    ],
    framing:
      "Decimal n. At most 30 flushed ? x requests in [1,n], receiving 1 if the position is lit and 0 otherwise. Finish with ! h and EOF.",
    scoring: { scope: "case", reduction: "binary", metric: "Correct last lit index within the query limit." }
  },
  protocol: {
    protocolInputFormat: "n h, where 1 ≤ h ≤ n ≤ 1000000000",
    protocolDescription:
      "Send n, receive at most 30 whitespace-delimited ? x commands and answer whether x ≤ h. Accept the exact ! h and EOF. Reject all other responses."
  },
  methods: [
    "Upper-middle binary search",
    "Set bits from most to least significant",
    "Ask every position up to the last lit index for n ≤ 30"
  ],
  smallStrategy: "Keep the public size at most 30 so a linear search is within the query budget.",
  defect: ["upper-bound", "Use n as an exclusive upper sentinel", "The last lantern may be lit", "Every lantern lit"],
  complexity: "Store all candidates and remove inconsistent ones after each comparison",
  stressReason: "One billion lanterns exceed the memory limit for an explicit candidate list",
  validator: validator(cpp`int n=readNumber(1,1000000000);
    readNumber(1,n);`),
  make: generator(
    cpp`int n=draw(500000000,1000000000);
    cout << n << " " << draw(1,n) << endl;`,
    { 1: "1 1\n", 2: "1000000000 1000000000\n", 3: "7 7\n", 4: "1000000000 445123\n" }
  ),
  smallMake: generator(
    cpp`const int LIMIT=30;
    int n=draw(1,LIMIT);
    cout << n << " " << draw(1,n) << endl;`,
    { 1: "1 1\n", 2: "30 30\n", 3: "12 1\n" }
  ),
  interactor:
    judge +
    cpp`
int main(int argc, char **argv) {
    if (argc!=3) fail();
    ifstream in(argv[1]);
    int n,h;
    string extra;
    if (!(in>>n>>h) || h<1 || h>n || n>1000000000 || (in>>extra)) fail();
    cout<<n<<endl;
    int questions=0;
    for (;;) {
        string command;
        if (!(cin>>command)) reject();
        int x=result(1,n);
        if (command=="!") {
            if (x!=h) reject();
            finish();
            return 0;
        }
        if (command!="?" || ++questions>30) reject();
        cout<<(x<=h)<<endl;
    }
}
`,
  std: main(cpp`int l=1,r;
    if (!(cin>>r)) return 1;
    while(l<r) {
        int x=l+(r-l+1)/2, lit;
        cout<<"? "<<x<<endl;
        if(!(cin>>lit)) return 1;
        if(lit) l=x; else r=x-1;
    }
    cout<<"! "<<l<<endl;`),
  alternative: main(cpp`int n,h=0;
    if (!(cin>>n)) return 1;
    for(int bit=1<<29;bit;bit>>=1) if(h+bit<=n) {
        cout<<"? "<<h+bit<<endl;
        int lit;
        if(!(cin>>lit)) return 1;
        if(lit) h+=bit;
    }
    cout<<"! "<<h<<endl;`),
  oracle: main(cpp`int n,h=1;
    if(!(cin>>n) || n>30) return 1;
    while(h<n) {
        cout<<"? "<<h+1<<endl;
        int lit;
        if(!(cin>>lit)) return 1;
        if(!lit) break;
        ++h;
    }
    cout<<"! "<<h<<endl;`),
  wrong: main(cpp`int lo=1,hi;
    if(!(cin>>hi)) return 1;
    while(lo+1<hi) {
        int mid=(lo+hi)/2;
        cout<<"? "<<mid<<endl;
        int reply;
        if(!(cin>>reply)) return 1;
        if(reply) lo=mid; else hi=mid;
    }
    cout<<"! "<<lo<<endl;`),
  slow: main(cpp`int n;
    if(!(cin>>n)) return 1;
    vector<int> choices(n);
    iota(choices.begin(),choices.end(),1);
    while(choices.size()>1) {
        int middle=choices[choices.size()/2], lit;
        cout<<"? "<<middle<<endl;
        if(!(cin>>lit)) return 1;
        choices.erase(remove_if(choices.begin(),choices.end(),[&](int x) {
            return lit ? x<middle : x>=middle;
        }), choices.end());
    }
    cout<<"! "<<choices[0]<<endl;`),
  outputs: [
    {
      input: "8 6\n",
      valid: ["! 6\n", "? +02\n! +0006\n"],
      invalid: ["? 0\n", "! 5\n", "! 6 extra\n", "! 6x\n", "? 2\n".repeat(31) + "! 6\n"]
    }
  ]
};

const relayHeader = "#pragma once\nint Encode(int x);\nint Decode(int code);\n";
const functions = cpp`#include "relay.h"
`;
const relay = {
  id: "relay",
  type: "Communication",
  communicationMode: "grader",
  difficulty: "difficult",
  locales: ["zh_CN", "en_US"],
  tag: ["Combinatorics", "组合数学"],
  en: [
    "Thirty shutters",
    "This is a communication problem. Exactly 15 of 30 shutters are open. The sender sees the bit mask x and must describe it using a single integer code. A decoder in a fresh process must recover the mask exactly.",
    "Public header relay.h declares int Encode(int x); and int Decode(int code);. The sample input is the complete hidden state x.",
    "Implement both functions without main, callbacks or any other communication. Encode returns a code from 0 to 155117519 inclusive. Decode receives only that code and returns x. The sample output is the value required from Decode.",
    "0 ≤ x < 2^30. There are exactly 15 set bits. Each test invokes Encode once, terminates that process and calls Decode once in a new process."
  ],
  zh: [
    "三十扇窗",
    "本题是通信题。30 扇窗中恰有 15 扇打开。发送方看到状态位掩码 x，只能发送一个整数编码。接收方在全新的进程中必须准确还原 x。",
    "公开头文件 relay.h 声明 int Encode(int x); 和 int Decode(int code);。样例输入是完整隐藏状态 x。",
    "实现这两个函数，不写 main，没有回调，也不能通过其他途径通信。Encode 返回 0 到 155117519 之间的整数，含端点。Decode 只收到此编码，返回 x。样例输出为 Decode 应返回的值。",
    "0 ≤ x < 2^30，恰有 15 个二进制位为 1。每个测试先调用一次 Encode，结束该进程，再在新进程调用一次 Decode。"
  ],
  sample: "32767\n",
  answer: "32767\n",
  legal: ["49151\n", "1073709056\n", "715827882\n"],
  illegal: ["0\n", "1\n", "1073741823\n", "1073741824\n", "-32767\n"],
  proof: [
    "Order masks by numerical value. When a high bit is one and k ones remain to place, the zero branch contains C(i,k) smaller masks on i lower bits. Add this count and decrease k. Invert these same partitions in Decode. The root has C(30,15) = 155117520 masks. Computing each binomial multiplicatively takes O(30²) total time.",
    "按数值给掩码排序。若当前高位为一，尚需放置 k 个一，当前位为零的分支有 C(i,k) 个更小掩码，其中 i 为剩余低位数。加上该数并将 k 减一。解码按相同划分逆推。根结点共有 C(30,15) = 155117520 个掩码。逐项乘除计算组合数，总时间复杂度 O(30²)。"
  ],
  contract: {
    version: 1,
    mode: "sequential_communication",
    lifetime: "two_fresh_processes",
    interface: {
      headers: [{ name: "relay.h", identity: relayHeader }],
      functions: [
        { name: "Encode", signature: "int Encode(int x);", owner: "contestant", role: "sender" },
        { name: "Decode", signature: "int Decode(int code);", owner: "contestant", role: "receiver" }
      ]
    },
    roles: [
      { name: "sender", permittedInformation: ["30-bit mask with exactly 15 set bits"] },
      { name: "receiver", permittedInformation: ["Only the integer returned by Encode, in [0,155117519]"] }
    ],
    framing:
      "The sender returns its integer before its process exits. A fresh process receives only that integer and returns the original mask.",
    scoring: { scope: "case", reduction: "binary", metric: "Correct reconstruction via a legal code." }
  },
  protocol: {
    protocolInputFormat: "A single decimal integer x in [0,2^30) with exactly 15 set bits.",
    protocolDescription:
      "The manager sends two decimal integers separated by a space and newline, first 1 x, later 2 code. The grader returns one decimal int and newline then exits. Enforce EOF. Phase one saves only the legal code in [0,155117519]. Verify phase two returns exactly x.",
    publicInterface: "Public header relay.h. int Encode(int x); int Decode(int code); No callbacks."
  },
  methods: [
    "Binomial rank by high bits",
    "Combinatorial number system from the low end using Pascal's triangle",
    "Enumerate both 15-bit halves and count compatible completions"
  ],
  smallStrategy: "Even extreme masks have halves of only 15 bits.",
  defect: [
    "bit-width",
    "Ignore the highest position when counting masks",
    "Cannot reconstruct a high open shutter",
    "Exactly the upper fifteen bits set"
  ],
  complexity: "Enumerate all bit masks up to the sender's state",
  stressReason: "The last 15-set-bit mask has over a billion predecessors to inspect",
  validator: validator(cpp`int x=readNumber(0,(1LL<<30)-1);
    ensure(__builtin_popcount(x)==15);`),
  make: generator(
    cpp`vector<int> bits(30);
    iota(bits.begin(),bits.end(),0);
    shuffle(bits.begin(),bits.end(),rnd);
    int value=0;
    for(int i=0;i<15;i++) value|=1<<bits[i];
    cout<<value<<endl;`,
    { 1: "32767\n", 2: "1073709056\n", 3: "536887295\n", 4: "1073676289\n" }
  ),
  smallMake: generator(
    cpp`int x=0;
    while(__builtin_popcount(x)<15) x|=1<<draw(0,29);
    cout<<x<<endl;`,
    { 1: "32767\n", 2: "715827882\n" }
  ),
  grader: {
    graderCode: cpp`#include "relay.h"
#include <iostream>
int main() {
    int phase,value;
    if (!(std::cin>>phase>>value) || (phase!=1 && phase!=2)) return 1;
    std::cout << (phase==1 ? Encode(value) : Decode(value)) << std::endl;
    return 0;
}
`,
    extraSourceFiles: [{ filename: "relay.h", code: relayHeader }]
  },
  manager:
    judge +
    cpp`
int main(int argc,char **argv) {
    if (argc!=5) fail();
    ifstream in(argv[1]);
    int x;
    string extra;
    if(!(in>>x) || x<0 || x>=(1<<30) || __builtin_popcount(x)!=15 || (in>>extra)) fail();
    if(string(argv[4])=="1") {
        cout << "1 " << x << endl;
        int code=result(0,155117519);
        ofstream state(argv[3]);
        state<<code<<endl;
        state.close();
        if(!state) fail();
    } else if(string(argv[4])=="2") {
        ifstream state(argv[3]);
        int code;
        if(!(state>>code) || code<0 || code>155117519 || (state>>extra)) fail();
        cout << "2 " << code << endl;
        if(result(0,(1<<30)-1)!=x) reject();
    } else fail();
    finish();
}
`,
  std:
    functions +
    cpp`int choose(int n,int k) {
    if(k>n) return 0;
    long long c=1;
    for(int i=1; i<=k; ++i) c=c*(n-i+1)/i;
    return int(c);
}
int Encode(int x) {
    int k=15,code=0;
    for(int i=29;i>=0;--i) if((x>>i)&1) {
        code+=choose(i,k); --k;
    }
    return code;
}
int Decode(int code) {
    int x=0;
    for(int i=29,k=15;i>=0 && k;--i) {
        int cut=choose(i,k);
        if(code>=cut) { code-=cut; x|=1<<i; --k; }
    }
    return x;
}
`,
  alternative:
    functions +
    cpp`struct Table {
    int c[31][31]{};
    Table() {
        for(int i=0;i<=30;i++) {
            c[i][0]=1;
            for(int j=1;j<=i;j++) c[i][j]=c[i-1][j]+c[i-1][j-1];
        }
    }
};
int Encode(int x) {
    Table t;
    int rank=0,k=0;
    for(int i=0;i<30;i++) if(x & (1<<i)) rank+=t.c[i][++k];
    return rank;
}
int Decode(int code) {
    Table t;
    int mask=0,pos=30;
    for(int k=15;k>0;k--) {
        do { --pos; } while(t.c[pos][k]>code);
        mask|=1<<pos;
        code-=t.c[pos][k];
    }
    return mask;
}
`,
  oracle:
    functions +
    cpp`int Encode(int x) {
    int count[16]={},rank=0;
    for(int i=0;i<32768;i++) count[__builtin_popcount(i)]++;
    for(int h=0;h<(x>>15);h++) rank+=count[15-__builtin_popcount(h)];
    for(int l=0;l<(x&32767);l++) rank+=__builtin_popcount(l+((x>>15)<<15))==15;
    return rank;
}
int Decode(int rank) {
    int count[16]={};
    for(int i=0;i<32768;i++) count[__builtin_popcount(i)]++;
    int h=0;
    while(rank>=count[15-__builtin_popcount(h)]) rank-=count[15-__builtin_popcount(h++)];
    for(int l=0;l<32768;l++) if(__builtin_popcount((h<<15)|l)==15 && !rank--) return (h<<15)|l;
    return -1;
}
`,
  wrong:
    functions +
    cpp`int ways(int n,int k) {
    long long x=1;
    for(int i=1;i<=k;i++) x=x*(n-i+1)/i;
    return int(x);
}
int Encode(int x) {
    int rank=0,k=0;
    for(int i=0;i<29;i++) if(x>>i&1) rank+=ways(i,++k);
    return rank;
}
int Decode(int rank) {
    int mask=0,k=15;
    for(int i=28;i>=0 && k;i--) if(rank>=ways(i,k)) {
        rank-=ways(i,k--); mask|=1<<i;
    }
    return mask;
}
`,
  slow:
    functions +
    cpp`int Encode(int x) {
    int rank=0;
    for(int m=0;m<x;m++) rank+=__builtin_popcount(m)==15;
    return rank;
}
int Decode(int rank) {
    for(int m=0;m<(1<<30);m++) if(__builtin_popcount(m)==15 && !rank--) return m;
    return -1;
}
`,
  outputs: [
    { input: "32767\n", valid: ["0\n", "+0015\n", "155117519\n"], invalid: ["-1\n", "155117520\n", "3 1\n", "2abc\n"] }
  ]
};

export const protocols = [lantern, relay];

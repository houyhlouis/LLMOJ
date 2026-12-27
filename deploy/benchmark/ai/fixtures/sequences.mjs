import { cpp, sequence, series } from "./builders.mjs";

const ledger = series({
  id: "ledger",
  locales: ["en_US"],
  tag: ["Prefix sums", "前缀和"],
  en: [
    "Night ledger",
    "An account opens at zero. Each night one signed transfer is posted. Add up the closing balances on all nights, including the last. Negative balances count with their signs.",
    "Read n, then n integer transfers in time order.",
    "Print the exact sum as a decimal integer.",
    "1 ≤ n ≤ 150000. Each transfer is between −100000000 and 100000000 inclusive."
  ],
  zh: [
    "夜间账本",
    "账户余额初始为零。每晚发生一笔带符号的转账。求所有夜晚转账后余额之和，计入最后一晚，负余额按原符号累加。",
    "输入 n，再按时间顺序输入 n 个整数，表示每晚的转账金额。",
    "输出一个十进制整数，表示余额之和。",
    "1 ≤ n ≤ 150000。每笔转账金额在 −100000000 到 100000000 之间，含端点。"
  ],
  proof: [
    "After each transfer the running sum equals that night's balance by induction. Add it once to the total. The absolute total is at most 100000000 n(n+1)/2, within signed 64 bits. Time O(n).",
    "逐笔累加转账得到当晚余额，再把该余额计入答案一次。答案绝对值至多为 100000000 n(n+1)/2，可用有符号 64 位整数存储。时间复杂度 O(n)。"
  ],
  n: 150000,
  lo: -100000000,
  hi: 100000000,
  sample: [4, 0, -4],
  answer: "8\n",
  witness: [2, 4, -5],
  stress: "i % 2 ? 3 : -5",
  methods: [
    "Sum running balances",
    "Multiply each transfer by the number of remaining closes",
    "Recompute each prefix"
  ],
  defect: ["endpoint", "Post each balance before its transfer", "Loses the last balance", "A nonzero final balance"],
  std: sequence(cpp`ll balance = 0, total = 0;
    for (ll x : a) total += (balance += x);
    cout << total << endl;`),
  alternative: sequence(cpp`ll answer = 0;
    for (int i = 0; i < n; ++i) answer += a[i] * (n-i);
    cout << answer << endl;`),
  oracle: sequence(cpp`ll ans = 0;
    for (int m = 1; m <= n; ++m)
        ans += accumulate(a.begin(), a.begin()+m, 0LL);
    cout << ans << endl;`),
  wrong: sequence(cpp`ll balance = 0, total = 0;
    for (ll x : a) { total += balance; balance += x; }
    cout << total << endl;`),
  slow: sequence(cpp`ll result = 0;
    for (int day = 0; day < n; day++) {
        ll balance = 0;
        for (int i = day; i >= 0; --i) balance += a[i];
        result += balance;
    }
    cout << result << endl;`),
  complexity: "Recompute each closing balance from scratch"
});

const pairs = series({
  id: "pairs",
  locales: ["zh_CN"],
  tag: ["Counting", "计数"],
  en: [
    "Bells in tune",
    "Every bell has an integer pitch. A duet is an unordered pair of distinct bells with the same pitch. Count the possible duets.",
    "Read n followed by n integer pitches.",
    "Print the number of duets.",
    "1 ≤ n ≤ 150000. Pitches are in [0, 1000000]."
  ],
  zh: [
    "同声铃",
    "每只铃都有一个整数音高。任意两只不同但音高相同的铃可以合奏，交换两只铃仍算同一种合奏。求合奏方案数。",
    "输入 n，随后输入 n 个整数，依次表示每只铃的音高。",
    "输出合奏方案数。",
    "1 ≤ n ≤ 150000。音高范围为 [0, 1000000]。"
  ],
  proof: [
    "When we process a bell, its partners to the left are exactly the previous bells of that pitch. This counts each pair once at its later endpoint. Time O(n + 1000001).",
    "处理一只铃时，能与它配对的左侧铃数等于当前音高的已出现次数。每一对恰在右端点处计数一次。时间复杂度 O(n + 1000001)。"
  ],
  n: 150000,
  lo: 0,
  hi: 1000000,
  sample: [5, 5, 9, 10, 10],
  answer: "2\n",
  witness: [7, 7, 7, 7],
  stress: "i%9",
  methods: ["Frequency array", "Sort and sum binomial coefficients", "Test every unordered pair"],
  defect: [
    "duplicates",
    "Count adjacent matches after sorting",
    "Runs of length three have nonadjacent pairs",
    "Four identical pitches"
  ],
  std: sequence(cpp`vector<int> freq(1000001);
    ll answer = 0;
    for (ll x : a) answer += freq[x]++;
    cout << answer << endl;`),
  alternative: sequence(cpp`sort(a.begin(), a.end());
    ll total = 0;
    for (int i = 0, j; i < n; i = j) {
        j = i+1;
        while (j < n && a[j] == a[i]) ++j;
        total += (j-i)*ll(j-i-1)/2;
    }
    cout << total << endl;`),
  oracle: sequence(cpp`ll ans = 0;
    for (int i = 0; i < n; ++i)
        for (int j = i+1; j < n; ++j) ans += a[i] == a[j];
    cout << ans << endl;`),
  wrong: sequence(cpp`sort(a.begin(), a.end());
    int ans = 0;
    for (int i = 1; i < n; ++i) ans += a[i-1] == a[i];
    cout << ans << endl;`),
  slow: sequence(cpp`ll total = 0;
    for (int i = 0; i < n; ++i)
        total += count(a.begin(), a.begin()+i, a[i]);
    cout << total << endl;`),
  complexity: "Scan the prefix for each pitch"
});

const weave = series({
  id: "weave",
  locales: ["zh_CN", "en_US"],
  tag: ["Binary search", "二分查找"],
  en: [
    "Climbing threads",
    "From a row of yarn samples, choose a subsequence whose thicknesses strictly increase from left to right. You may skip samples.",
    "Read n and then n integer thicknesses.",
    "Print the largest possible number of chosen samples.",
    "1 ≤ n ≤ 150000. Each thickness lies in [1, 1000000]."
  ],
  zh: [
    "渐粗的纱线",
    "从一排纱线样品中按原顺序选出若干根，要求从左到右粗细值严格递增。可以跳过任意样品。",
    "输入 n，再输入 n 个整数，依次表示每根纱线的粗细值。",
    "输出最多能选出的样品数。",
    "1 ≤ n ≤ 150000。每根纱线的粗细值在 [1, 1000000] 内。"
  ],
  proof: [
    "Keep the smallest attainable final thickness for each length. Replacing the first tail at least x with x extends the preceding length and preserves all longer choices. Equal tails cannot extend a sequence. Time O(n log n).",
    "记录每种长度的递增子序列能达到的最小末项。用 x 替换首个不小于 x 的末项，恰好可以接在前一种长度之后，且不影响更长的选择。相等的值不能增加长度。时间复杂度 O(n log n)。"
  ],
  n: 150000,
  lo: 1,
  hi: 1000000,
  sample: [1, 2, 3, 1],
  answer: "3\n",
  witness: [1, 3, 3, 4],
  stress: "i+1",
  methods: [
    "Patience sorting with lower bound",
    "Maximum Fenwick tree over smaller values",
    "Enumerate subsets of up to ten samples"
  ],
  defect: [
    "equality",
    "Use upper bound to place each tail",
    "Extends the sequence on equality",
    "Tied middle thicknesses"
  ],
  std: sequence(cpp`vector<ll> tails;
    for (ll x : a) {
        auto it = lower_bound(tails.begin(), tails.end(), x);
        if (it == tails.end()) tails.push_back(x); else *it = x;
    }
    cout << tails.size() << endl;`),
  alternative: sequence(cpp`vector<int> tree(1000001);
    int answer = 0;
    for (ll x : a) {
        int length = 1;
        for (int i = x-1; i; i -= i&-i) length = max(length, 1+tree[i]);
        for (int i = x; i <= 1000000; i += i&-i) tree[i] = max(tree[i], length);
        answer = max(answer, length);
    }
    cout << answer << endl;`),
  oracle: sequence(cpp`int best = 0;
    for (int mask = 1; mask < (1<<n); ++mask) {
        ll prev = 0;
        bool ok = true;
        for (int i = 0; i < n; i++) if (mask >> i & 1) {
            if (a[i] <= prev) ok = false;
            prev = a[i];
        }
        if (ok) best = max(best, __builtin_popcount(mask));
    }
    cout << best << endl;`),
  wrong: sequence(cpp`vector<ll> ends;
    for (ll x : a) {
        auto it = upper_bound(ends.begin(), ends.end(), x);
        if (it == ends.end()) ends.push_back(x); else *it = x;
    }
    cout << ends.size() << endl;`),
  slow: sequence(cpp`vector<int> length(n, 1);
    for (int i = 1; i < n; i++)
        for (int j = 0; j < i; j++)
            if (a[j] < a[i]) length[i] = max(length[i],length[j]+1);
    cout << *max_element(length.begin(),length.end()) << endl;`),
  complexity: "Dynamic programming over every pair of endpoints"
});

const cairns = series({
  id: "cairns",
  locales: ["en_US"],
  tag: ["Dynamic programming", "动态规划"],
  en: [
    "Adjacent beacons",
    "Each beacon on a trail has a nonnegative reward. Choose beacons to light so that no two neighbors are lit, maximizing total reward. You may leave every beacon dark.",
    "Read n followed by n integer rewards in trail order.",
    "Print the largest total reward.",
    "1 ≤ n ≤ 65. Rewards lie in [0, 100000000]."
  ],
  zh: [
    "山径信标",
    "山径上每个信标都有非负收益。选择一些信标点亮，使相邻两个信标不能同时点亮，且收益之和最大。也可以一个都不点亮。",
    "输入 n，再按山径顺序输入 n 个整数，表示各信标的收益。",
    "输出最大的收益之和。",
    "1 ≤ n ≤ 65。收益在 [0, 100000000] 内。"
  ],
  proof: [
    "The last beacon is dark, leaving the best prefix one shorter, or lit, forcing its neighbor dark and leaving the best prefix two shorter. Both choices are feasible. The empty prefix contributes zero. Time O(n).",
    "最后一个信标不亮时，取前 n−1 个的最优值。它点亮时，前一个必须不亮，剩余部分取前 n−2 个的最优值。两种选择都可行，空前缀收益为零。时间复杂度 O(n)。"
  ],
  n: 65,
  lo: 0,
  hi: 100000000,
  sample: [3, 1, 4],
  answer: "7\n",
  witness: [2, 9, 5],
  stress: "(i*7+11)%23",
  methods: [
    "Best prefix recurrence",
    "Memoized suffix with blocking flag",
    "Enumerate all nonadjacent subsets up to ten beacons"
  ],
  defect: [
    "greedy",
    "Take the first positive reward then skip a neighbor",
    "A small reward can block a better one",
    "Dominant middle beacon"
  ],
  std: sequence(cpp`ll prev = 0, best = 0;
    for (ll x : a) {
        ll next = max(best, prev+x);
        prev = best;
        best = next;
    }
    cout << best << endl;`),
  alternative: sequence(cpp`vector<array<ll,2>> memo(n, {-1,-1});
    function<ll(int,bool)> solve = [&](int i, bool blocked) -> ll {
        if (i == n) return 0;
        auto &ans = memo[i][blocked];
        if (ans < 0) {
            ans = solve(i+1,false);
            if (!blocked) ans = max(ans,a[i]+solve(i+1,true));
        }
        return ans;
    };
    cout << solve(0,false) << endl;`),
  oracle: sequence(cpp`ll best = 0;
    for (int mask=0; mask < (1<<n); ++mask) if (!(mask & (mask<<1))) {
        ll value = 0;
        for (int i=0; i<n; ++i) if (mask>>i & 1) value += a[i];
        best = max(best, value);
    }
    cout << best << endl;`),
  wrong: sequence(cpp`ll sum = 0;
    for (int i=0; i<n; ++i) if (a[i] > 0) sum += a[i++];
    cout << sum << endl;`),
  slow: sequence(cpp`function<ll(int)> solve = [&](int i) -> ll {
        if (i >= n) return 0;
        return max(solve(i+1),a[i]+solve(i+2));
    };
    cout << solve(0) << endl;`),
  complexity: "Branch on taking each remaining beacon without memoization"
});

const signal = series({
  id: "signal",
  difficulty: "difficult",
  locales: ["zh_CN"],
  tag: ["Merge sort", "归并排序"],
  en: [
    "Signal overtakes",
    "A transmitter numbers pulses in order of emission. Given each pulse's arrival time, count pairs where a later pulse arrives strictly earlier. Simultaneous arrivals do not count.",
    "Read n followed by n integer arrival times in emission order.",
    "Print the number of overtakes.",
    "1 ≤ n ≤ 150000. Times lie in [0, 1000000000]."
  ],
  zh: [
    "信号超越",
    "发射器依次发出若干脉冲。已知每个脉冲的到达时间，求有多少对脉冲满足后发出的脉冲更早到达。同时到达不计。",
    "输入 n，再按发射顺序输入 n 个整数，表示到达时间。",
    "输出超越的对数。",
    "1 ≤ n ≤ 150000。到达时间范围为 [0, 1000000000]。"
  ],
  proof: [
    "Split by emission order. During a stable merge, a smaller right element overtakes exactly the unmerged left elements. Recursion counts internal pairs. Each crossing pair belongs to one merge. Time O(n log n).",
    "按发射顺序分治。稳定归并时，若右侧元素更小，它恰好超越了左侧尚未归并的所有元素。两侧内部的超越由递归统计，每个跨区间的对只会在一次归并中计入。时间复杂度 O(n log n)。"
  ],
  n: 150000,
  lo: 0,
  hi: 1000000000,
  sample: [1, 3, 2, 5],
  answer: "1\n",
  witness: [4, 4, 3, 3],
  stress: "n-i",
  methods: ["Stable merge inversion counter", "Compressed rank Fenwick tree", "Compare each pair of pulses"],
  defect: ["equality", "Count later arrivals at or before each time", "Counts ties as overtakes", "Two tied groups"],
  std: sequence(cpp`vector<ll> buf(n);
    function<ll(int,int)> countPairs = [&](int l, int r) -> ll {
        if (r-l <= 1) return 0;
        int m = (l+r)/2;
        ll ans = countPairs(l,m) + countPairs(m,r);
        int i=l, j=m;
        for (int p=l; p<r; ++p) {
            if (j == r || (i < m && a[i] <= a[j])) buf[p]=a[i++];
            else { buf[p]=a[j++]; ans += m-i; }
        }
        copy(buf.begin()+l,buf.begin()+r,a.begin()+l);
        return ans;
    };
    cout << countPairs(0,n) << endl;`),
  alternative: sequence(cpp`auto b = a;
    sort(b.begin(),b.end());
    vector<int> bit(n+1);
    ll ans = 0;
    for (int i=n-1; i>=0; --i) {
        int rank = lower_bound(b.begin(),b.end(),a[i])-b.begin()+1;
        for (int j=rank-1; j>0; j-=j&-j) ans+=bit[j];
        for (int j=rank; j<=n; j+=j&-j) bit[j]++;
    }
    cout << ans << endl;`),
  oracle: sequence(cpp`ll count = 0;
    for (int i=0; i<n; ++i)
        for (int j=0; j<i; ++j) count += a[j] > a[i];
    cout << count << endl;`),
  wrong: sequence(cpp`auto values = a;
    sort(values.begin(),values.end());
    vector<int> counts(n+1);
    ll answer=0;
    for (int i=n-1; i>=0; --i) {
        int pos=lower_bound(values.begin(),values.end(),a[i])-values.begin()+1;
        for (int p=pos; p>0; p-=p&-p) answer+=counts[p];
        for (int p=pos; p<=n; p+=p&-p) counts[p]++;
    }
    cout << answer << endl;`),
  slow: sequence(cpp`ll swaps=0;
    for (int i=1; i<n; ++i)
        for (int j=i; j>0 && a[j]<a[j-1]; --j) {
            swap(a[j],a[j-1]);
            ++swaps;
        }
    cout << swaps << endl;`),
  complexity: "Count adjacent swaps in insertion sort on descending arrivals"
});

// The paired workload exercises a standalone testlib validator on both builds.
// Read whole tokens to accept legal decimal spellings and reject joined numbers.
signal.validator = cpp`#include "testlib.h"
#include <charconv>

int number(int low, int high) {
    std::string token = inf.readToken();
    const char *first = token.data(), *last = first + token.size();
    if (first != last && *first == '+') {
        ++first;
        ensure(first != last && *first != '-');
    }
    int value = 0;
    auto result = std::from_chars(first, last, value);
    ensure(result.ec == std::errc() && result.ptr == last && low <= value && value <= high);
    return value;
}

int main() {
    registerValidation();
    inf.strict = false;
    int n = number(1, 150000);
    for (int i = 0; i < n; ++i) number(0, 1000000000);
    inf.skipBlanks();
    inf.readEof();
    return 0;
}
`;

const summit = series({
  id: "summit",
  locales: ["en_US", "zh_CN"],
  tag: ["Prefix sums", "前缀和"],
  en: [
    "Sunlit ridge",
    "Every step along a ridge has a signed energy gain. Mark a nonempty contiguous walk with the greatest total gain. Any optimal walk is accepted.",
    "Read n followed by n integer gains.",
    "Print the two one-based inclusive endpoints l r. The judge accepts any decimal integer spelling including a plus sign and leading zeros. Extra tokens are forbidden.",
    "1 ≤ n ≤ 150000, 1 ≤ l ≤ r ≤ n. Gains lie in [−100000000, 100000000]."
  ],
  zh: [
    "向阳山脊",
    "山脊上每一步都有带符号的能量收益。请标出总收益最大的非空连续路段。任一最优路段均可。",
    "输入 n，再输入 n 个整数，表示每一步的收益。",
    "输出从 1 开始编号的左右端点 l r，含两端。十进制整数可有正号及前导零。禁止多余内容。",
    "1 ≤ n ≤ 150000，1 ≤ l ≤ r ≤ n。收益在 [−100000000, 100000000] 内。"
  ],
  proof: [
    "A best walk ending here either starts here or extends the previous best ending walk. Discard a negative prefix before taking the next step. Initialize the best gain below every legal value so all-negative walks still select a step. Time O(n).",
    "以当前位置结尾的最优路段要么从这里开始，要么延长前一个最优路段。若已有收益为负，下一步前将其舍弃。最优值初始小于一切合法收益，因此全负时也会选中一步。时间复杂度 O(n)。"
  ],
  n: 150000,
  lo: -100000000,
  hi: 100000000,
  sample: [1, 2, -5],
  answer: "1 2\n",
  witness: [-8, -3, -5],
  stress: "i%2 ? 5 : -4",
  methods: [
    "Kadane with tracked start",
    "Minimum prefix before each endpoint",
    "Try every pair of endpoints and sum directly"
  ],
  defect: [
    "empty-subarray",
    "Permit a zero-length walk with gain zero",
    "May return an empty interval",
    "Only negative gains"
  ],
  std: sequence(cpp`ll best = numeric_limits<ll>::lowest(), sum = 0;
    int start=0,l=0,r=0;
    for (int i=0; i<n; ++i) {
        if (sum<0) { sum=0; start=i; }
        sum += a[i];
        if (sum>best) { best=sum; l=start; r=i; }
    }
    cout << l+1 << " " << r+1 << endl;`),
  alternative: sequence(cpp`ll low=0, sum=0, best=a[0];
    int p=0, l=1, r=1;
    for (int i=1; i<=n; ++i) {
        sum += a[i-1];
        if (sum-low >= best) { l=p+1; r=i; best=sum-low; }
        if (sum <= low) { low=sum; p=i; }
    }
    cout << l << " " << r << endl;`),
  oracle: sequence(cpp`ll best=a[0];
    int l=0,r=0;
    for (int i=0; i<n; ++i) for (int j=i; j<n; ++j) {
        ll sum=accumulate(a.begin()+i,a.begin()+j+1,0LL);
        if (sum>best) { best=sum; l=i; r=j; }
    }
    cout << l+1 << " " << r+1 << endl;`),
  wrong: sequence(cpp`ll best=0,total=0;
    int left=1,right=0,from=1;
    for (int i=1; i<=n; ++i) {
        total+=a[i-1];
        if (total<0) { total=0; from=i+1; }
        if (total>best) { best=total; left=from; right=i; }
    }
    cout << left << " " << right << endl;`),
  slow: sequence(cpp`ll best=a[0];
    int l=1,r=1;
    for (int i=0; i<n; ++i) {
        ll sum=0;
        for (int j=i; j<n; ++j) {
            sum+=a[j];
            if (sum>best) { best=sum; l=i+1; r=j+1; }
        }
    }
    cout << l << " " << r << endl;`),
  complexity: "Scan all right endpoints for every left endpoint",
  checker: cpp`#include "testlib.h"
#include <algorithm>
#include <vector>
using namespace std;
int indexToken(int n) {
    if (ouf.seekEof()) quitf(_wa,"missing endpoint");
    string s=ouf.readToken();
    int p=0, value=0;
    if (!s.empty() && s[0]=='+') ++p;
    if (p==int(s.size())) quitf(_wa,"empty endpoint");
    for (;p<int(s.size());++p) {
        if (s[p]<'0' || s[p]>'9') quitf(_wa,"malformed endpoint");
        value=value*10+s[p]-'0';
        if (value>n) quitf(_wa,"endpoint too large");
    }
    if (!value) quitf(_wa,"endpoint too small");
    return value;
}
int main(int argc, char **argv) {
    registerTestlibCmd(argc,argv);
    int n=inf.readInt();
    int l=indexToken(n), r=indexToken(n);
    if (l>r || !ouf.seekEof()) quitf(_wa,"invalid interval");
    vector<long long> prefix(n+1);
    long long best=-100000001, low=0;
    for (int i=1;i<=n;++i) {
        prefix[i]=prefix[i-1]+inf.readLong();
        best=max(best,prefix[i]-low);
        low=min(low,prefix[i]);
    }
    if (prefix[r]-prefix[l-1] != best) quitf(_wa,"suboptimal interval");
    quitf(_ok,"optimal interval");
}
`,
  outputs: [
    {
      input: "3\n2 -2 2\n",
      valid: ["1 1\n", "3 3\n", "  +0001   03 \n"],
      invalid: ["", "1", "2 2", "0 3", "3 1", "1 3 2", "1 NaN", "1 100000000000000000000000"]
    }
  ]
});

export const sequences = [ledger, pairs, weave, cairns, signal, summit];

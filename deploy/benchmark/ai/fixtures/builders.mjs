// All source templates produce standalone GCC C++17 programs.
export const cpp = String.raw;
export const headers = cpp`#include <algorithm>
#include <array>
#include <charconv>
#include <cstdlib>
#include <fstream>
#include <functional>
#include <iostream>
#include <limits>
#include <map>
#include <numeric>
#include <queue>
#include <random>
#include <set>
#include <string>
#include <tuple>
#include <vector>
using namespace std;
using ll = long long;
`;

export function main(body) {
  return (
    headers +
    cpp`
int main(int argc, char **argv) {
    ios::sync_with_stdio(false);
    cin.tie(nullptr);
    ${body}
    return 0;
}
`
  );
}

export function sequence(body) {
  return main(cpp`int n;
    cin >> n;
    vector<ll> a(n);
    for (ll &x : a) cin >> x;
    ${body}`);
}

// Parse whole tokens before applying numeric bounds. Stream extraction alone would
// accept adjacent tokens such as "1-2" without the required separator.
export function validator(body) {
  return (
    headers +
    cpp`
void ensure(bool valid) {
    if (!valid) {
        cerr << "Invalid input" << endl;
        exit(1);
    }
}
ll readNumber(ll lo, ll hi) {
    string token;
    ensure(bool(cin >> token));
    const char *start = token.data(), *end = start + token.size();
    if (*start == '+') {
        ++start;
        ensure(start != end && *start != '-');
    }
    ll value;
    auto parsed = from_chars(start, end, value);
    ensure(parsed.ec == errc() && parsed.ptr == end && lo <= value && value <= hi);
    return value;
}
int main(int argc, char **argv) {
    ios::sync_with_stdio(false);
    cin.tie(nullptr);
    const int subtask = argc > 1 ? atoi(argv[1]) : 0;
    ${body}
    cin >> ws;
    ensure(cin.eof());
    return 0;
}
`
  );
}

export function generator(body, fixed = {}) {
  const cases = Object.entries(fixed)
    .map(([k, value]) => `if (k == ${Number(k)}) { cout << ${JSON.stringify(value)}; return 0; }`)
    .join("\n    ");
  return main(cpp`if (argc != 3) return 1;
    const int subtask = atoi(argv[1]), k = atoi(argv[2]);
    ${cases}
    std::random_device rd;
    const auto seed = rd();
    std::mt19937_64 rnd(seed);
    auto draw = [&](ll lo, ll hi) { return uniform_int_distribution<ll>(lo, hi)(rnd); };
    ${body}`);
}

export function values(xs) {
  return xs.length + "\n" + xs.join(" ") + "\n";
}

export function series({ n, lo, hi, sample, witness, small = 10, stress, boundary, ...rest }) {
  const smallCases = [values([0 < lo ? lo : 0]), values([lo, hi]), values(witness), values(sample)];
  const legal = [...new Set(smallCases)];
  const common = cpp`cout << n << endl;
    for (int i = 0; i < n; ++i) {
        ll x = k % 3 == 0 ? draw(${lo}, ${hi}) : draw(${Math.max(lo, -5)}, 5);
        cout << x << (i + 1 == n ? '\n' : ' ');
    }`;
  return {
    ...rest,
    sample: values(sample),
    legal,
    illegal: ["0\n", values([lo - 1]), values([hi + 1]), "2\n1\n", n + 1 + "\n", "1-1\n"],
    validator: validator(cpp`int n = readNumber(1, ${n});
    for (int i = 0; i < n; i++) readNumber(${lo}, ${hi});`),
    make: generator(
      cpp`const int n = (k == 2 || k == 4) ? ${n} : draw(${Math.ceil(n * 0.75)}, ${n});
    if (k == 2 || k == 4) {
        cout << n << endl;
        for (int i = 0; i < n; ++i)
            cout << (k == 2 ? ${boundary ?? hi} : ${stress}) << (i + 1 == n ? '\n' : ' ');
        return 0;
    }
    ${common}`,
      { 1: smallCases[0], 3: smallCases[2] }
    ),
    smallMake: generator(
      cpp`const int LIMIT = ${small};
    int n = draw(1, LIMIT);
    ${common}`,
      { 1: smallCases[0], 2: smallCases[1], 3: smallCases[2], 4: smallCases[3] }
    )
  };
}

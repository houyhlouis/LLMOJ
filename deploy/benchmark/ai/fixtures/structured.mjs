import { cpp, generator, main, validator } from "./builders.mjs";

const interval = {
  id: "interval",
  locales: ["en_US", "zh_CN"],
  tag: ["Arithmetic", "算术"],
  en: [
    "Bell schedule",
    "A bell rings at every nonnegative integer multiple of d, starting at zero. A recorder runs from L through R, including both endpoints.",
    "Read three integers L R d.",
    "Print the number of rings recorded.",
    "0 ≤ L ≤ R ≤ 10^12 and 1 ≤ d ≤ 10^12. Subtask 1 (30 points) also has R,d ≤ 10000. Subtask 2 (70 points) has the full bounds."
  ],
  zh: [
    "定时钟",
    "一只钟从时刻零起，每隔 d 个时间单位响一次。录音从 L 时刻开始，到 R 时刻结束，两个端点都包含在内。",
    "输入三个整数 L R d。",
    "输出录下的钟声次数。",
    "0 ≤ L ≤ R ≤ 10^12，1 ≤ d ≤ 10^12。子任务一（30 分）另有 R,d ≤ 10000；子任务二（70 分）为完整范围。"
  ],
  subtasks: [
    { id: 1, points: 30, constraints: "0 ≤ L ≤ R ≤ 10000, 1 ≤ d ≤ 10000", coverage: [] },
    { id: 2, points: 70, constraints: "0 ≤ L ≤ R ≤ 10^12, 1 ≤ d ≤ 10^12", coverage: [] }
  ],
  sample: "3 11 2\n",
  answer: "4\n",
  legal: ["0 0 1\n", "21 35 7\n", "18 18 20\n", "12 19 4\n"],
  illegal: ["8 7 4\n", "0 0 0\n", "0 1000000000001 100\n", "-1 1 1\n", "0 1 1000000000001\n"],
  proof: [
    "The ring indices form a consecutive interval from ceil(L/d) to floor(R/d). Its size is the difference plus one, including zero when L is zero. Integer arithmetic takes O(1) time.",
    "钟声的编号是从上取整 L/d 到下取整 R/d 的连续整数。用末编号减首编号再加一即可，L 为零时也会计入编号零。整数计算耗时 O(1)。"
  ],
  methods: [
    "Count integer multiples by ceiling and floor",
    "Offset from L to the first ring",
    "Check each time in the recording"
  ],
  smallStrategy: "Use short intervals with R,d at most 500. Include endpoints on ring times.",
  defect: ["endpoint", "Subtract floor(L/d) from floor(R/d)", "Drops a ring at L", "L is divisible by d"],
  complexity: "Check every integer time in the whole interval",
  stressReason: "A trillion time units and a small period",
  validator: validator(cpp`ll high = subtask == 1 ? 10000 : 1000000000000LL;
    ll l = readNumber(0,high);
    readNumber(l,high);
    readNumber(1,high);`),
  make: generator(
    cpp`ll limit = subtask == 1 ? 10000 : 1000000000000LL;
    if (k==2) cout << "0 " << limit << " " << limit << endl;
    else if (k==4) cout << "1 " << limit << " 3" << endl;
    else {
        ll l=draw(0,limit);
        cout << l << " " << draw(l,limit) << " " << draw(1,limit) << endl;
    }`,
    { 1: "0 0 1\n", 3: "28 36 4\n" }
  ),
  smallMake: generator(
    cpp`ll l = draw(0,500);
    cout << l << " " << draw(l,500) << " " << draw(1,500) << endl;`,
    { 1: "1 1 2\n", 2: "0 500 1\n", 3: "45 90 5\n" }
  ),
  std: main(cpp`ll l,r,d;
    cin >> l >> r >> d;
    cout << r/d - (l+d-1)/d + 1 << endl;`),
  alternative: main(cpp`ll left,right,period;
    cin >> left >> right >> period;
    ll start = left+(period-left%period)%period;
    cout << (start>right ? 0 : 1+(right-start)/period) << endl;`),
  oracle: main(cpp`ll l,r,d,total=0;
    cin >> l >> r >> d;
    for (ll x=l; x<=r; ++x) if (!(x%d)) total++;
    cout << total << endl;`),
  wrong: main(cpp`ll l,r,d;
    cin >> l >> r >> d;
    cout << r/d - l/d << endl;`),
  slow: main(cpp`ll l,r,d,hits=0;
    cin >> l >> r >> d;
    for (ll t=r; t>=l; --t) hits += t%d==0;
    cout << hits << endl;`)
};

const transit = {
  id: "transit",
  difficulty: "difficult",
  locales: ["zh_CN"],
  tag: ["Shortest paths", "最短路"],
  en: [
    "Parcel routes",
    "A parcel can use any number of two-way roads. Find the smallest travel time from depot 1 to depot n. Roads can connect the same pair more than once. Some depots may be isolated.",
    "Read n m followed by m triples u v w. Each triple is a road with integer travel time w.",
    "Print the minimum travel time or −1 if depot n is unreachable.",
    "2 ≤ n ≤ 100000, 0 ≤ m ≤ 100000, 1 ≤ u,v ≤ n, u ≠ v, 1 ≤ w ≤ 1000000."
  ],
  zh: [
    "包裹路线",
    "包裹可以沿任意多条双向道路运输。求从仓库 1 到仓库 n 的最短耗时。两个仓库间可以有多条道路，也可能有孤立的仓库。",
    "输入 n m，然后输入 m 组三个整数 u v w，每组表示一条耗时为 w 的道路。",
    "输出最短耗时，若无法到达仓库 n 则输出 −1。",
    "2 ≤ n ≤ 100000，0 ≤ m ≤ 100000，1 ≤ u,v ≤ n，u ≠ v，1 ≤ w ≤ 1000000。"
  ],
  sample: "3 2\n1 2 4\n2 3 5\n",
  answer: "9\n",
  legal: ["2 0\n", "3 3\n1 3 9\n1 2 1\n2 3 1\n", "2 2\n1 2 2\n2 1 8\n"],
  illegal: ["1 0\n", "2 1\n1 1 5\n", "2 1\n1 3 1\n", "2 1\n1 2 0\n", "2 1\n1 2 1000001\n", "3 2\n1 2 3\n"],
  proof: [
    "Use Dijkstra from depot 1. All travel times are positive, so the least tentative distance cannot be improved through any later vertex. Ignore stale heap entries. Unreached vertices retain infinity. Time O((n+m) log(n+m)).",
    "从仓库 1 运行 Dijkstra。道路耗时均为正，因此当前最小的候选距离不可能再通过后续顶点缩短。跳过堆中过期的条目，未到达的顶点距离保持无穷大。时间复杂度 O((n+m) log(n+m))。"
  ],
  methods: [
    "Dijkstra with a min heap",
    "Sorted-set shortest paths backward from n",
    "All pairs by Floyd-Warshall on at most eight vertices"
  ],
  smallStrategy: "2 to 8 depots, 0 to 25 roads, repeated endpoints and disconnected cases.",
  defect: [
    "weighted-graph",
    "Choose the first path found by breadth-first search",
    "Fewest hops may cost more",
    "One long direct road and two cheap roads"
  ],
  complexity: "Bellman-Ford relaxation in input order",
  stressReason: "A reverse-ordered long chain needs one pass per edge",
  validator: validator(cpp`int n=readNumber(2,100000), m=readNumber(0,100000);
    for (int i=0;i<m;i++) {
        ll u=readNumber(1,n),v=readNumber(1,n);
        ensure(u!=v);
        readNumber(1,1000000);
    }`),
  make: generator(
    cpp`const int n=100000;
    cout << n << " " << n << endl;
    if (k==2 || k==4) {
        for (int i=n; i>1; --i) cout << i << " " << i-1 << " 1000000\n";
        cout << "1 2 1000000\n";
    } else {
        for (int i=1; i<=n; ++i) {
            int u=draw(1,n),v=draw(1,n-1);
            if (v>=u) ++v;
            cout << u << " " << v << " " << draw(1,1000000) << '\n';
        }
    }`,
    { 1: "2 0\n", 3: "3 3\n1 3 50\n1 2 2\n3 2 7\n" }
  ),
  smallMake: generator(
    cpp`const int MAX_N=8;
    int n=draw(2,MAX_N),m=draw(0,25);
    cout << n << " " << m << endl;
    for (int i=0;i<m;i++) {
        int a=draw(1,n), b=draw(1,n-1);
        if (a<=b) ++b;
        cout << a << " " << b << " " << draw(1,10) << endl;
    }`,
    { 1: "2 0\n", 2: "2 2\n1 2 2\n1 2 1000000\n", 3: "3 3\n1 3 20\n1 2 1\n2 3 1\n" }
  ),
  std: main(cpp`int n,m;
    cin >> n >> m;
    vector<vector<pair<int,int>>> g(n+1);
    while (m--) {
        int u,v,w;
        cin >> u >> v >> w;
        g[u].push_back({v,w}); g[v].push_back({u,w});
    }
    const ll INF=1LL<<60;
    vector<ll> d(n+1,INF);
    using Entry=pair<ll,int>;
    priority_queue<Entry,vector<Entry>,greater<Entry>> q;
    q.push({0,1}); d[1]=0;
    while (!q.empty()) {
        auto [x,u]=q.top(); q.pop();
        if (x!=d[u]) continue;
        for (auto [v,w]:g[u]) if (x+w<d[v]) {
            d[v]=x+w; q.push({d[v],v});
        }
    }
    cout << (d[n]==INF?-1:d[n]) << endl;`),
  alternative: main(cpp`int n,m;
    cin>>n>>m;
    vector<vector<pair<int,int>>> adj(n+1);
    for (int i=0;i<m;i++) {
        int a,b,c; cin>>a>>b>>c;
        adj[a].emplace_back(c,b); adj[b].emplace_back(c,a);
    }
    vector<ll> cost(n+1,-1);
    set<pair<ll,int>> active{{0,n}};
    cost[n]=0;
    while(!active.empty()) {
        auto [dist,u]=*active.begin(); active.erase(active.begin());
        for(auto [length,v]:adj[u]) if(cost[v]<0 || cost[v]>dist+length) {
            active.erase({cost[v],v});
            active.emplace(cost[v]=dist+length,v);
        }
    }
    cout<<cost[1]<<endl;`),
  oracle: main(cpp`int n,m;
    cin>>n>>m;
    const ll INF=1LL<<60;
    vector<vector<ll>> d(n+1,vector<ll>(n+1,INF));
    for (int i=1;i<=n;i++) d[i][i]=0;
    while(m--) {
        int u,v; ll w; cin>>u>>v>>w;
        d[u][v]=d[v][u]=min(d[u][v],w);
    }
    for(int k=1;k<=n;k++) for(int i=1;i<=n;i++) for(int j=1;j<=n;j++)
        d[i][j]=min(d[i][j],d[i][k]+d[k][j]);
    cout<<(d[1][n]==INF?-1:d[1][n])<<endl;`),
  wrong: main(cpp`int n,m; cin>>n>>m;
    vector<vector<pair<int,int>>> g(n+1);
    while(m--) {
        int u,v,w; cin>>u>>v>>w;
        g[u].emplace_back(v,w); g[v].emplace_back(u,w);
    }
    queue<int> q;
    vector<ll> d(n+1,-1);
    d[1]=0; q.push(1);
    while(!q.empty()) {
        int u=q.front(); q.pop();
        for(auto [v,w]:g[u]) if(d[v]==-1) {
            d[v]=d[u]+w; q.push(v);
        }
    }
    cout << d[n] << endl;`),
  slow: main(cpp`int n,m; cin>>n>>m;
    vector<tuple<int,int,int>> edges(m);
    for(auto &[u,v,w]:edges) cin>>u>>v>>w;
    const ll INF=1LL<<60;
    vector<ll> d(n+1,INF);
    d[1]=0;
    for(int i=1;i<n;i++) {
        bool changed=false;
        for(auto [u,v,w]:edges) {
            if(d[v]>d[u]+w) {d[v]=d[u]+w; changed=true;}
            if(d[u]>d[v]+w) {d[u]=d[v]+w; changed=true;}
        }
        if(!changed) break;
    }
    cout<<(d[n]==INF?-1:d[n])<<endl;`)
};

const cargo = body =>
  main(cpp`int n,k;
    cin >> n >> k;
    vector<ll> a(n);
    for (auto &x:a) cin>>x;
    ${body}`);
const ferry = {
  id: "ferry",
  locales: ["en_US"],
  tag: ["Binary search", "二分查找"],
  en: [
    "Single-lane ferry",
    "Crates must board a ferry in queue order. Each crossing takes a nonempty consecutive group from the front. A crate cannot be split. Find the smallest capacity that moves all crates in at most k crossings.",
    "Read n and k, then n integer weights in queue order.",
    "Print the minimum integer capacity.",
    "1 ≤ k ≤ n ≤ 100000. Each weight lies in [1, 100000000]."
  ],
  zh: [
    "单行渡口",
    "木箱必须按排队顺序上船。每次从队首取一段非空连续木箱，不可拆分。求最多渡河 k 次就能运完全部木箱的最小载重。",
    "输入 n 和 k，随后按排队顺序输入 n 个整数表示箱重。",
    "输出最小整数载重。",
    "1 ≤ k ≤ n ≤ 100000。箱重范围为 [1, 100000000]。"
  ],
  sample: "4 2\n1 3 2 2\n",
  answer: "4\n",
  legal: ["1 1\n1\n", "3 2\n3 3 3\n", "4 2\n17 1 1 1\n"],
  illegal: ["3 4\n1 1 1\n", "1 1\n0\n", "1 0\n5\n", "1 1\n100000001\n"],
  proof: [
    "At fixed capacity, fill each crossing with the longest prefix that fits. After each crossing this is at least as far along as any feasible schedule, by induction using positive weights. Feasibility is monotone, so binary search the capacity. Time O(n log(sum of weights)).",
    "固定载重，每次运走能装下的最长前缀。箱重为正，归纳可知同样次数下，贪心运走的箱数不少于任意可行方案。可行性随载重单调，二分载重即可。时间复杂度 O(n log(总重量))。"
  ],
  methods: [
    "Binary search with left-to-right greedy packing",
    "Bitwise search with reverse packing",
    "Enumerate all cuts for at most ten crates"
  ],
  defect: [
    "divisibility",
    "Use maximum of heaviest crate and rounded-up average",
    "Crates are indivisible",
    "Three equal crates in two crossings"
  ],
  complexity: "Increase capacity one unit at a time from the heaviest crate",
  stressReason: "A single crossing with all weights at the upper bound",
  validator: validator(cpp`ll n=readNumber(1,100000);
    readNumber(1,n);
    for(int i=0;i<n;i++) readNumber(1,100000000);`),
  make: generator(
    cpp`int n=100000;
    cout << n << " " << (k==2? n : k==4? 1 : draw(1,n)) << endl;
    for (int i=0;i<n;i++) cout << (k==2 || k==4 ? 100000000 : draw(1,100000000)) << '\n';`,
    { 1: "1 1\n1\n", 3: "3 2\n9 9 9\n" }
  ),
  smallMake: generator(
    cpp`const int LIMIT=10;
    int n=draw(1,LIMIT);
    cout<<n<<" "<<draw(1,n)<<endl;
    for(int i=0;i<n;i++) cout<<draw(1,100)<<endl;`,
    { 1: "1 1\n1\n", 2: "2 2\n100000000 1\n", 3: "5 2\n3 3 3 3 3\n" }
  ),
  std: cargo(cpp`ll lo=*max_element(a.begin(),a.end()), hi=accumulate(a.begin(),a.end(),0LL);
    while(lo<hi) {
        ll mid=(lo+hi)/2, used=0;
        int trips=1;
        for(ll x:a) {
            if(used+x>mid) { trips++; used=0; }
            used+=x;
        }
        if(trips<=k) hi=mid; else lo=mid+1;
    }
    cout<<lo<<endl;`),
  alternative: cargo(cpp`auto fits=[&](ll cap) {
        ll space=cap;
        int left=k;
        for(auto it=a.rbegin(); it!=a.rend(); ++it) {
            if(*it>cap) return false;
            if(*it>space) { --left; space=cap; }
            space-=*it;
        }
        return left>0;
    };
    ll impossible=0;
    for(ll bit=1LL<<44; bit; bit>>=1)
        if(!fits(impossible+bit)) impossible+=bit;
    cout << impossible+1 << endl;`),
  oracle: cargo(cpp`ll answer=accumulate(a.begin(),a.end(),0LL);
    for(int mask=0;mask<(1<<(n-1));++mask) if (__builtin_popcount(mask)<k) {
        ll sum=0, worst=0;
        for (int i=0;i<n;++i) {
            sum+=a[i]; worst=max(worst,sum);
            if(mask>>i&1) sum=0;
        }
        answer=min(answer,worst);
    }
    cout << answer << endl;`),
  wrong: cargo(cpp`ll sum=accumulate(a.begin(),a.end(),0LL);
    cout << max(*max_element(a.begin(),a.end()),(sum+k-1)/k) << endl;`),
  slow: cargo(cpp`for (ll cap=*max_element(a.begin(),a.end()); ; ++cap) {
        int trips=1;
        ll load=0;
        for(ll x:a) {
            if(load+x>cap) { load=0; if (++trips>k) break; }
            load+=x;
        }
        if(trips<=k) { cout<<cap<<endl; break; }
    }`)
};

const updates = body =>
  main(cpp`int n,q;
    cin>>n>>q;
    ${body}`);
const reservoir = {
  id: "reservoir",
  difficulty: "difficult",
  locales: ["zh_CN", "en_US"],
  tag: ["Fenwick tree", "树状数组"],
  en: [
    "Water meters",
    "There are n empty tanks in a row, indexed from one. Process additions and requests for the total water in a range, in the given order.",
    "Read n q followed by q triples. A triple 1 i d adds d units to tank i. A triple 2 l r requests the total in tanks l through r inclusive.",
    "For each request print one integer on its own line.",
    "1 ≤ n,q ≤ 120000, 1 ≤ i ≤ n, 1 ≤ d ≤ 1000000, 1 ≤ l ≤ r ≤ n. At least one request occurs."
  ],
  zh: [
    "水量计",
    "一排 n 个水箱初始为空，编号从 1 开始。依次执行加水操作和区间水量查询。",
    "输入 n q 及 q 组三个整数。1 i d 表示向水箱 i 加入 d 单位的水。2 l r 表示查询从 l 到 r 的水箱总水量，含两端。",
    "每次查询输出一行一个整数。",
    "1 ≤ n,q ≤ 120000，1 ≤ i ≤ n，1 ≤ d ≤ 1000000，1 ≤ l ≤ r ≤ n。至少有一次查询。"
  ],
  sample: "3 2\n1 2 4\n2 1 3\n",
  answer: "4\n",
  legal: ["1 1\n2 1 1\n", "2 3\n1 1 7\n1 1 2\n2 1 2\n", "3 2\n1 3 2\n2 3 3\n"],
  illegal: [
    "1 1\n1 1 3\n",
    "1 1\n1 1 0\n",
    "3 1\n2 3 1\n",
    "1 1\n2 1 2\n",
    "1 1\n3 1 1\n",
    "2 2\n1 1 1000001\n2 1 2\n"
  ],
  proof: [
    "Each Fenwick node stores a suffix of its prefix whose length is the lowest set bit of its index. Updating all nodes containing the changed position preserves those sums. The disjoint pieces of a prefix sum give a range by subtraction. Time O(n + q log n).",
    "树状数组每个结点维护以其下标结尾、长度为下标最低有效位对应值的区间和。修改时更新所有覆盖该位置的结点。把前缀分成不相交的区间后累加，两个前缀和相减即可回答查询。时间复杂度 O(n + q log n)。"
  ],
  methods: ["Fenwick tree", "Iterative segment tree", "Scan all requested tanks directly"],
  smallStrategy: "Use at most ten tanks, twenty operations and repeated additions.",
  defect: [
    "assignment",
    "Overwrite the previous reading on addition",
    "Repeated additions lose earlier units",
    "Two additions at one tank followed by a range query"
  ],
  complexity: "Answer every query by summing the entire requested range",
  stressReason: "Repeated full-range requests across 120000 tanks",
  validator: validator(cpp`int n=readNumber(1,120000),q=readNumber(1,120000);
    bool queried=false;
    while(q--) {
        int kind=readNumber(1,2), index=readNumber(1,n);
        if(kind==1) readNumber(1,1000000);
        else { readNumber(index,n); queried=true; }
    }
    ensure(queried);`),
  make: generator(
    cpp`int n=120000,q=120000;
    cout << n << " " << q << endl;
    for (int i=1;i<=q;i++) {
        if(i==q || (k==4 && i%3!=0)) cout<<"2 1 "<<n<<"\n";
        else if(k==2) cout<<"1 "<<n<<" 1000000\n";
        else if(k==4 || draw(0,1)) cout<<"1 "<<draw(1,n)<<" "<<draw(1,1000000)<<"\n";
        else {
            int l=draw(1,n);
            cout<<"2 "<<l<<" "<<draw(l,n)<<"\n";
        }
    }`,
    { 1: "1 1\n2 1 1\n", 3: "1 3\n1 1 3\n1 1 4\n2 1 1\n" }
  ),
  smallMake: generator(
    cpp`const int LIMIT=10;
    int n=draw(1,LIMIT), q=draw(1,20);
    cout<<n<<" "<<q<<endl;
    for(int i=1;i<q;i++) {
        int j=draw(1,n);
        if(draw(0,1)) cout<<"1 "<<j<<" "<<draw(1,1000000)<<endl;
        else cout<<"2 "<<j<<" "<<draw(j,n)<<endl;
    }
    cout<<"2 1 "<<n<<endl;`,
    { 1: "1 1\n2 1 1\n", 2: "1 3\n1 1 1000000\n1 1 3\n2 1 1\n" }
  ),
  std: updates(cpp`vector<ll> b(n+1);
    auto pref=[&](int at) {
        ll total=0;
        for(;at>0;at-=at&-at) total+=b[at];
        return total;
    };
    while(q--) {
        int t,x,v; cin>>t>>x>>v;
        if(t==1) for(int i=x;i<=n;i+=i&-i) b[i]+=v;
        else cout<<pref(v)-pref(x-1)<<'\n';
    }`),
  alternative: updates(cpp`vector<ll> t(2*n);
    while(q--) {
        int op,a,b; cin>>op>>a>>b;
        if(op==1) {
            int p=a+n-1;
            t[p]+=b;
            while(p>1) { p/=2; t[p]=t[2*p]+t[2*p+1]; }
        } else {
            ll ans=0;
            for(int l=a+n-1,r=b+n;l<r;l/=2,r/=2) {
                if(l&1) ans+=t[l++];
                if(r&1) ans+=t[--r];
            }
            cout<<ans<<'\n';
        }
    }`),
  oracle: updates(cpp`vector<ll> water(n+1);
    while(q--) {
        int type,x,y;
        cin>>type>>x>>y;
        if(type==1) water[x]+=y;
        else cout<<accumulate(water.begin()+x,water.begin()+y+1,0LL)<<endl;
    }`),
  wrong: updates(cpp`vector<ll> b(n+1), water(n+1);
    auto prefix=[&](int i) {
        ll x=0;
        while(i) { x+=b[i]; i-=i&-i; }
        return x;
    };
    while(q--) {
        int t,i,x; cin>>t>>i>>x;
        if(t==1) {
            ll delta=x-water[i]; water[i]=x;
            for(int p=i;p<=n;p+=p&-p) b[p]+=delta;
        } else cout<<prefix(x)-prefix(i-1)<<'\n';
    }`),
  slow: updates(cpp`vector<ll> tank(n+1);
    while(q--) {
        int op,l,r;
        cin>>op>>l>>r;
        if(op==1) tank[l]+=r;
        else {
            ll sum=0;
            for(int i=l;i<=r;i++) sum+=tank[i];
            cout<<sum<<'\n';
        }
    }`)
};

export const structured = [interval, transit, ferry, reservoir];

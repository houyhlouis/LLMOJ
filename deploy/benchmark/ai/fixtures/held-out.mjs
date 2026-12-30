// Evaluation-only programs. Never import this module from a development fixture
// or a scripted endpoint. These answer pairs are cross-checked by check.mjs.
import { cpp, main, sequence } from "./builders.mjs";

function bank(family, pairs, correct, wrong, slow) {
  return {
    inputs: pairs.map(pair => pair[0]),
    outputs: pairs.map(pair => pair[1]),
    programs: [
      { kind: "correct", family: "independent", source: correct, critical: false },
      { kind: "wrong", family, source: wrong, critical: true },
      { kind: "slow", family: "complexity", source: slow, critical: false }
    ]
  };
}

const cases = {
  ledger: bank(
    "signed-balances",
    [
      ["4\n3 -11 4 6\n", "-7\n"],
      ["5\n99999999 0 0 1 1\n", "499999998\n"]
    ],
    sequence(cpp`partial_sum(a.begin(),a.end(),a.begin());
    cout<<accumulate(a.begin(),a.end(),0LL)<<endl;`),
    sequence(cpp`ll sum=0,balance=0;
    for(ll x:a) {balance+=x; sum+=max(0LL,balance);}
    cout<<sum<<endl;`),
    sequence(cpp`vector<ll> balances(n);
    for(int i=0;i<n;i++) for(int j=i;j<n;j++) balances[j]+=a[i];
    cout<<accumulate(balances.begin(),balances.end(),0LL)<<endl;`)
  ),
  pairs: bank(
    "ordering",
    [
      ["6\n1 3 1 7 7 1\n", "4\n"],
      ["4\n0 1000000 0 0\n", "3\n"]
    ],
    sequence(cpp`map<ll,ll> m;
    for(auto x:a) m[x]++;
    ll answer=0;
    for(auto [x,count]:m) answer+=count*(count-1)/2;
    cout<<answer<<endl;`),
    sequence(cpp`ll ans=0,len=1;
    for(int i=1;i<n;i++) {
        if(a[i]==a[i-1]) ans+=len++;
        else len=1;
    }
    cout<<ans<<endl;`),
    sequence(cpp`ll total=0;
    for(int x:a) total+=count(a.begin(),a.end(),x)-1;
    cout<<total/2<<endl;`)
  ),
  weave: bank(
    "subsequence",
    [
      ["6\n2 5 3 6 1 9\n", "4\n"],
      ["5\n7 3 3 2 1\n", "1\n"]
    ],
    sequence(cpp`set<ll> piles;
    for(ll x:a) {
        auto p=piles.lower_bound(x);
        if(p!=piles.end()) piles.erase(p);
        piles.insert(x);
    }
    cout<<piles.size()<<endl;`),
    sequence(cpp`int len=1,best=1;
    for(int i=1;i<n;i++) {
        len=a[i]>a[i-1]?len+1:1;
        best=max(best,len);
    }
    cout<<best<<endl;`),
    sequence(cpp`vector<int> suffix(n,1);
    for(int i=n-1;i>=0;i--) for(int j=n-1;j>i;j--)
        if(a[i]<a[j]) suffix[i]=max(suffix[i],suffix[j]+1);
    cout<<*max_element(suffix.begin(),suffix.end())<<endl;`)
  ),
  cairns: bank(
    "parity",
    [
      ["4\n9 1 2 6\n", "15\n"],
      ["7\n3 5 9 1 3 7 3\n", "19\n"]
    ],
    sequence(cpp`ll dark=0,lit=0;
    for(ll x:a) {
        ll next=dark+x;
        dark=max(dark,lit); lit=next;
    }
    cout<<max(lit,dark)<<endl;`),
    sequence(cpp`ll parity[2]={};
    for(int i=0;i<n;i++) parity[i%2]+=a[i];
    cout<<max(parity[0],parity[1])<<endl;`),
    sequence(cpp`ll ans=0;
    function<void(int,ll)> visit=[&](int i,ll value) {
        ans=max(ans,value);
        for(int j=i;j<n;j++) visit(j+2,value+a[j]);
    };
    visit(0,0);
    cout<<ans<<endl;`)
  ),
  signal: bank(
    "nonadjacent",
    [
      ["5\n7 2 7 1 3\n", "6\n"],
      ["4\n4 3 2 1\n", "6\n"]
    ],
    sequence(cpp`vector<pair<ll,int>> order;
    for(int i=0;i<n;i++) order.emplace_back(a[i],i);
    sort(order.begin(),order.end());
    vector<int> t(n*2);
    ll ans=0;
    for(auto [v,p]:order) {
        for(int l=n+p+1,r=2*n;l<r;l/=2,r/=2) {
            if(l&1) ans+=t[l++];
            if(r&1) ans+=t[--r];
        }
        for(int j=n+p;j;j/=2) ++t[j];
    }
    cout<<ans<<endl;`),
    sequence(cpp`int count=0;
    for(int i=1;i<n;i++) if(a[i]<a[i-1]) count++;
    cout<<count<<endl;`),
    sequence(cpp`ll total=0;
    for(int i=0;i<n;i++)
        total+=count_if(a.begin()+i,a.end(),[&](ll y){return y<a[i];});
    cout<<total<<endl;`)
  ),
  summit: bank(
    "greedy-segment",
    [
      ["4\n9 -1 6 -3\n", "1 3\n"],
      ["6\n-1 0 0 0 -1 -6\n", "2 4\n"]
    ],
    sequence(cpp`ll best=a.back(), total=0;
    int l=n,r=n,end=n;
    for(int i=n-1;i>=0;i--) {
        if(total<=0) {end=i+1;total=0;}
        total+=a[i];
        if(total>=best) {l=i+1;r=end;best=total;}
    }
    cout<<l<<" "<<r<<endl;`),
    sequence(cpp`ll gain=a[0],current=0;
    int l=1,r=1,start=1;
    for(int i=1;i<=n;i++) {
        current+=a[i-1];
        if(current>gain) {l=start;r=i;gain=current;}
        if(a[i-1]<0) {current=0;start=i+1;}
    }
    cout<<l<<" "<<r<<endl;`),
    sequence(cpp`vector<ll> pref(n+1);
    partial_sum(a.begin(),a.end(),pref.begin()+1);
    ll best=a[0];
    int l=1,r=1;
    for(int j=1;j<=n;j++) for(int i=0;i<j;i++) if(pref[j]-pref[i]>=best) {
        l=i+1;r=j;best=pref[j]-pref[i];
    }
    cout<<l<<" "<<r<<endl;`)
  ),
  interval: bank(
    "right-endpoint",
    [
      ["13 48 6\n", "6\n"],
      ["19 19 19\n", "1\n"]
    ],
    main(cpp`ll a,b,k; cin>>a>>b>>k;
    ll cnt=b/k+1;
    if(a) cnt-=1+(a-1)/k;
    cout<<cnt<<endl;`),
    main(cpp`ll a,b,k; cin>>a>>b>>k;
    cout<<(b+k-1)/k-(a+k-1)/k<<endl;`),
    main(cpp`ll a,b,k; cin>>a>>b>>k;
    ll count=0;
    for(ll x=0;x<=b;x+=k) count+=x>=a;
    cout<<count<<endl;`)
  ),
  transit: bank(
    "parallel-roads",
    [
      ["3 3\n1 2 9\n2 3 4\n1 2 27\n", "13\n"],
      ["4 3\n1 2 2\n2 3 4\n1 3 3\n", "-1\n"]
    ],
    main(cpp`int n,m;cin>>n>>m;
    vector<vector<pair<int,int>>> adj(n+1);
    while(m--) {
        int u,v,w;cin>>u>>v>>w;
        adj[u].emplace_back(v,w);adj[v].emplace_back(u,w);
    }
    priority_queue<pair<ll,int>> pq;
    vector<bool> seen(n+1);
    pq.emplace(0,n);
    while(!pq.empty()) {
        auto [d,u]=pq.top();pq.pop();
        if(seen[u]) continue;
        if(u==1) { cout<<-d<<endl;return 0; }
        seen[u]=true;
        for(auto [v,w]:adj[u]) if(!seen[v]) pq.emplace(d-w,v);
    }
    cout<<-1<<endl;`),
    main(cpp`int n,m;cin>>n>>m;
    vector<map<int,int>> g(n+1);
    while(m--) {
        int u,v,w;cin>>u>>v>>w;
        g[u][v]=g[v][u]=w;
    }
    vector<ll> d(n+1,-1);
    set<pair<ll,int>> q{{0,1}};
    while(!q.empty()) {
        auto [x,u]=*q.begin();q.erase(q.begin());
        if(d[u]!=-1) continue;
        d[u]=x;
        for(auto [v,w]:g[u]) q.emplace(x+w,v);
    }
    cout<<d[n]<<endl;`),
    main(cpp`int n,m; cin>>n>>m;
    vector<vector<pair<int,int>>> g(n+1);
    while(m--) {
        int u,v,w;cin>>u>>v>>w;
        g[u].push_back({v,w});g[v].push_back({u,w});
    }
    const ll inf=1LL<<60;
    vector<ll> d(n+1,inf);
    vector<bool> used(n+1);
    d[1]=0;
    for(int i=0;i<n;i++) {
        int u=0;
        for(int j=1;j<=n;j++) if(!used[j] && d[j]<d[u]) u=j;
        if(!u) break;
        used[u]=true;
        for(auto [v,w]:g[u]) d[v]=min(d[v],d[u]+w);
    }
    cout<<(d[n]==inf?-1:d[n])<<endl;`)
  ),
  ferry: bank(
    "fixed-partition",
    [
      ["4 2\n9 1 2 3\n", "9\n"],
      ["5 3\n5 6 4 3 1\n", "8\n"]
    ],
    main(cpp`int n,k;cin>>n>>k;
    vector<ll> prefix(n+1);
    ll low=0;
    for(int i=1;i<=n;i++) {
        ll x;cin>>x;prefix[i]=prefix[i-1]+x;low=max(low,x);
    }
    ll hi=prefix[n];
    while(low<hi) {
        ll mid=(low+hi)/2;
        int pos=0,trips=0;
        while(pos<n && trips<k) {
            pos=upper_bound(prefix.begin()+pos,prefix.end(),prefix[pos]+mid)-prefix.begin()-1;
            ++trips;
        }
        if(pos==n)hi=mid;else low=mid+1;
    }
    cout<<hi<<endl;`),
    main(cpp`int n,k;cin>>n>>k;
    int group=(n+k-1)/k;
    ll best=0,sum=0;
    for(int i=0;i<n;i++){
        ll w;cin>>w;
        if(i%group==0) sum=0;
        sum+=w;best=max(best,sum);
    }
    cout<<best<<endl;`),
    main(cpp`int n,k;cin>>n>>k;
    vector<ll> a(n);
    for(ll &x:a) cin>>x;
    ll size=accumulate(a.begin(),a.end(),0LL);
    while(size>0) {
        int count=1;
        ll space=size-1;
        for(ll x:a) {
            if(x>=size) {count=k+1;break;}
            if(x>space) {++count;space=size-1;}
            space-=x;
        }
        if(count>k) break;
        --size;
    }
    cout<<size<<endl;`)
  ),
  reservoir: bank(
    "range-endpoint",
    [
      ["2 3\n1 2 99\n1 1 7\n2 1 2\n", "106\n"],
      ["5 3\n1 4 14\n2 4 4\n2 3 5\n", "14\n14\n"]
    ],
    main(cpp`int n,q;cin>>n>>q;
    vector<ll> tree(n);
    auto sum=[&](int i){
        ll result=0;
        while(i>=0) {result+=tree[i];i=(i&(i+1))-1;}
        return result;
    };
    while(q--) {
        int op,l,r;cin>>op>>l>>r;
        if(op==1) for(int p=l-1;p<n;p|=p+1) tree[p]+=r;
        else cout<<sum(r-1)-sum(l-2)<<'\n';
    }`),
    main(cpp`int n,q;cin>>n>>q;
    vector<ll> tree(n+1);
    auto prefix=[&](int i) {
        ll v=0;
        for(;i;i&=i-1) v+=tree[i];
        return v;
    };
    while(q--) {
        int op,l,r;cin>>op>>l>>r;
        if(op==1) for(int i=l;i<=n;i+=i&-i) tree[i]+=r;
        else cout<<prefix(r)-prefix(l)<<'\n';
    }`),
    main(cpp`int n,q;cin>>n>>q;
    vector<ll> prefix(n+1);
    while(q--) {
        int op,l,r;cin>>op>>l>>r;
        if(op==1) for(int j=l;j<=n;j++) prefix[j]+=r;
        else cout<<prefix[r]-prefix[l-1]<<'\n';
    }`)
  ),
  lantern: bank(
    "query-depth",
    [
      ["7 3\n", "! 3\n"],
      ["17 16\n", "! 16\n"]
    ],
    main(cpp`int n;cin>>n;
    int a=0,b=n+1;
    while(a+1<b) {
        int m=(a+b)/2,t;
        cout<<"? "<<m<<endl;
        if(!(cin>>t)) return 1;
        if(t) a=m;else b=m;
    }
    cout<<"! "<<a<<endl;`),
    main(cpp`int n;cin>>n;
    int left=1,right=n;
    for(int rounds=n;rounds>1 && left<right;rounds/=2) {
        int mid=(left+right+1)/2,lit;
        cout<<"? "<<mid<<endl;
        if(!(cin>>lit)) return 1;
        if(lit)left=mid;else right=mid-1;
    }
    cout<<"! "<<left<<endl;`),
    main(cpp`int n;cin>>n;
    set<int> candidates;
    for(int i=1;i<=n;i++) candidates.insert(i);
    while(candidates.size()>1) {
        auto it=next(candidates.begin(),candidates.size()/2);
        int answer;
        cout<<"? "<<*it<<endl;
        if(!(cin>>answer)) return 1;
        if(answer) candidates.erase(candidates.begin(),it);
        else candidates.erase(it,candidates.end());
    }
    cout<<"! "<<*candidates.begin()<<endl;`)
  ),
  relay: bank(
    "message-range",
    [
      ["1073676290\n", "1073676290\n"],
      ["268451839\n", "268451839\n"]
    ],
    cpp`#include "relay.h"
int combinations(int n,int k) {
    if(k<0 || n<k) return 0;
    long long v=1;
    for(int j=0;j<k;j++) v=v*(n-j)/(j+1);
    return v;
}
int Encode(int x) {
    int count=0,remaining=15;
    for(int i=29;i>=0;--i) {
        if((x>>i)&1) --remaining;
        else count+=combinations(i,remaining-1);
    }
    return count;
}
int Decode(int code) {
    int mask=0,remaining=15;
    for(int i=29;i>=0;--i) {
        int first=combinations(i,remaining-1);
        if(code<first) {mask|=1<<i; --remaining;}
        else code-=first;
    }
    return mask;
}
`,
    cpp`#include "relay.h"
int bin(int n,int k) {
    long long c=1;
    for(int j=1;j<=k;j++) c=c*(n-j+1)/j;
    return c;
}
int Encode(int x) {
    int result=0,k=0;
    for(int i=0;i<30;i++) if(x>>i&1) result+=bin(i,++k);
    return result & ((1<<27)-1);
}
int Decode(int code) {
    int x=0;
    code &= (1<<27)-1;
    for(int i=29,k=15;i>=0 && k;i--) if(code>=bin(i,k)) {
        code-=bin(i,k--);x|=1<<i;
    }
    return x;
}
`,
    cpp`#include "relay.h"
int ones(int x) {
    int cnt=0;
    while(x) { x&=x-1;cnt++; }
    return cnt;
}
int Encode(int x) {
    int rank=0;
    for(int i=32767;i<x;i++) if(ones(i)==15) rank++;
    return rank;
}
int Decode(int code) {
    for(int i=32767;i<(1<<30);i++) if(ones(i)==15 && code--==0) return i;
    return -1;
}
`
  )
};

export function heldOut(id) {
  if (!Object.hasOwn(cases, id)) throw new Error("No evaluation bank");
  return cases[id];
}

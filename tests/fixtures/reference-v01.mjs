export const STATES=['collect','wish','do'];
export const key=(...v)=>JSON.stringify(v);
export function rng(seed=42){let x=Number(seed)>>>0;return ()=>{x=(x+0x6D2B79F5)>>>0;let t=x;t=Math.imul(t^(t>>>15),t|1);t^=t+Math.imul(t^(t>>>7),t|61);return ((t^(t>>>14))>>>0)/4294967296;};}
export function shuffle(a,seed){a=[...a];const r=rng(seed);for(let i=a.length-1;i>0;i--){let j=Math.floor(r()*(i+1));[a[i],a[j]]=[a[j],a[i]];}return a;}
export function discover(N,m,s){if(![N,m,s].every(Number.isSafeInteger)||N<0||m<0||s<0||m>N||s>N)throw Error('无效抽样参数');if(!m||!s)return 0;if(s>N-m)return 1;let l=0;for(let i=0;i<s;i++)l+=Math.log1p(-m/(N-i));return -Math.expm1(l);}
export function unseenRisk(N,m,s,T){if(!Number.isFinite(T)||T<0||m<1)return null;if(s>N-m)return 0;let l=0;for(let i=0;i<s;i++)l+=Math.log1p(-m/(N-i));return Math.min(1,Math.floor(T/m)*Math.exp(l));}
export function unseenUpper(N,s,T,alpha=.05){if(T==null)return N-s;if(!Number.isSafeInteger(T)||T<0)throw Error('T 必须是非负整数');let lo=1,hi=N+1;while(lo<hi){let mid=(lo+hi)>>1;if(mid>N||unseenRisk(N,mid,s,T)<=alpha)hi=mid;else lo=mid+1;}return Math.min(N-s,lo-1);}
const logs=[0];function lf(n){for(let i=logs.length;i<=n;i++)logs[i]=logs[i-1]+Math.log(i);return logs[n];}
function lc(n,k){return k<0||k>n?-Infinity:lf(n)-lf(k)-lf(n-k);}
export function logHyper(N,m,s,x){return lc(m,x)+lc(N-m,s-x)-lc(N,s);}
// Uniform prior over total successes: beta-binomial predictive, Ville's inequality.
export function confidence(N,s,x,alpha=.05){if(!s)return [0,N];if(s===N)return [x,x];let lower=null,upper=null;const threshold=Math.log(alpha)-Math.log(s+1);for(let m=x;m<=N-s+x;m++){if(logHyper(N,m,s,x)>threshold-1e-10){lower??=m;upper=m;}}return [lower??x,upper??N-s+x];}
export function samplePlan(users,self,group,seed){return shuffle(users.filter(u=>u.id!==self&&(!group||u.group===group)).map(u=>u.id).sort(),seed);}
export function scopeFull(u,status){return u?.coverage?.[status]==='complete';}
export function canonical(id,aliases={}){let seen=new Set();while(Object.hasOwn(aliases,id)&&aliases[id]!==id){if(seen.has(id))throw Error('版本归并出现循环');seen.add(id);id=aliases[id];}return id;}
export function analyze(data,opts={}){
 const {workspace:w,users,albums,collections,prefs=[]}=data;
 const alias=Object.fromEntries(prefs.filter(p=>p.alias).map(p=>[p.album,p.alias]));
 const group=opts.group||'', all=users.filter(u=>u.id!==w.self&&(!group||u.group===group));
 const N=all.length, sampled=opts.mode==='sample';const order=samplePlan(users,w.self,group,opts.seed??42);
 const requested=sampled?order.slice(0,Math.max(0,opts.sample??30)):order;
 const requestedSet=new Set(requested), byUser=new Map(users.map(u=>[u.id,u]));
 const full=new Set(requested.filter(id=>scopeFull(byUser.get(id),'collect')));
 const s=requested.length, failures=requested.filter(id=>!full.has(id));
 const canEstimate=sampled&&s>0&&!failures.length&&!!w.rosterComplete;
 const meta=new Map(albums.map(a=>[a.id,a])); const own=new Map(), rows=new Map();
 const preference=new Map(prefs.map(p=>[p.album,p]));
 const versions=new Map();for(const a of albums){let id=canonical(a.id,alias);if(id!==a.id){if(!versions.has(id))versions.set(id,[id]);versions.get(id).push(a.id);}}
 function get(id){if(!rows.has(id))rows.set(id,{id,album:meta.get(id)||{id,title:id},versions:versions.get(id)||[id],members:new Map(),neg:new Set()});return rows.get(id);}
 for(const c of collections){const id=canonical(c.album,alias);if(c.user===w.self){let o=own.get(id);if(!o){o={states:new Set(),ratings:[]};own.set(id,o);}o.states.add(c.status);if(c.status==='collect'&&c.rating!=null)o.ratings.push(c);continue;}
  if(!requestedSet.has(c.user))continue;const a=get(id);if(c.status==='collect'){let p=a.members.get(c.user);if(!p||c.at>p.at||(c.at===p.at&&c.album<p.album))a.members.set(c.user,c);}else if(!versions.has(id))a.neg.add(c.user);
 }
 const self=byUser.get(w.self);const exclude=['collect',...(opts.excludeWish===false?[]:['wish']),...(opts.excludeDo===false?[]:['do'])];
 const selfComplete=exclude.every(t=>scopeFull(self,t));
 let priorSum=0,priorCount=0;for(const a of rows.values())for(const c of a.members.values())if(c.rating!=null){priorSum+=c.rating;priorCount++;}
 const prior=priorCount?priorSum/priorCount:3;
 const out=[];for(const a of rows.values()){
  const L=a.members.size;if(!L)continue;let known=full.size;for(const id of a.members.keys())if(!full.has(id))known++;for(const id of a.neg)if(!full.has(id)&&!a.members.has(id))known++;
  const U=L+N-known;let rated=0,sum=0,five=0,sq=0,low=0,high=0;const hist=[0,0,0,0,0];
  for(const c of a.members.values())if(c.rating!=null){rated++;sum+=c.rating;sq+=c.rating*c.rating;five+=c.rating===5;low+=c.rating<=2;high+=c.rating>=4;hist[c.rating-1]++;}
  const o=own.get(a.id);let ownState=o?.states.has('collect')?'collect':o?.states.has('wish')?'wish':o?.states.has('do')?'do':'none';const avg=rated?sum/rated:null;
  const personalRating=o?.ratings.sort((a,b)=>b.at.localeCompare(a.at)||a.album.localeCompare(b.album))[0]?.rating??null;
  const global=a.versions.length===1?a.album.globalCount??null:null;
  const pr=preference.get(a.id)||{};
  out.push({id:a.id,...a.album,versions:a.versions,L,U,known,rated,avg,five,fiveRatio:rated?five/rated:null,bayes:rated?(sum+5*prior)/(rated+5):null,sd:rated?Math.sqrt(Math.max(0,sq/rated-avg*avg)):null,polar:rated?Math.min(low,high)/rated:null,hist,personalRating,gap:personalRating!=null&&avg!=null?Math.abs(personalRating-avg):null,ownState,excluded:!!o&&exclude.some(t=>o.states.has(t)),globalCount:global,share:global>0&&L<=global?L/global:null,globalInconsistent:global!=null&&global<L,coverage:N?L/N:0,estimate:canEstimate?N*L/s:null,flags:pr.flags||{},listeners:[...a.members.keys()]});
 }
 // A frozen discovery prefix (10 users) selects candidates; validation uses the rest.
 const discoveryN=sampled?Math.min(10,s):0;const discoverySet=new Set(requested.slice(0,discoveryN));
 let candidateCount=0;if(canEstimate&&s>discoveryN){for(const a of out){a.discovery=a.listeners.reduce((n,id)=>n+Number(discoverySet.has(id)),0);if(a.discovery)candidateCount++;}for(const a of out){if(a.discovery){a.validatedEstimate=a.discovery+(N-discoveryN)*(a.L-a.discovery)/(s-discoveryN);}}}
 const eligible=out.filter(a=>!a.excluded), observedTop=out.slice().sort((a,b)=>b.L-a.L||a.id.localeCompare(b.id));
 const ownCounts={collect:0,wish:0,do:0};for(const o of own.values())for(const t of STATES)if(o.states.has(t))ownCounts[t]++;
 const times=[...new Set(users.flatMap(u=>Object.values(u.coverageAt||{})))].filter(Boolean).sort();
 return {rows:out,N,s,discoveryN,candidateCount,full:full.size,failures,canEstimate,selfComplete,rosterComplete:!!w.rosterComplete,ownCounts,ownSize:own.size,unseen:N-full.size,prior,observedTop:observedTop.slice(0,100).map(r=>({id:r.id,L:r.L,ownState:r.ownState})),timeRange:[times[0]||null,times.at(-1)||null],eligible:eligible.length};
}
export function ranking(rows,{view='miss',sort='L',min=1,minRated=0,search='',type='',showHidden=false,flags='',globalMax=10000}={}){
 let q=search.toLocaleLowerCase().trim();let a=rows.filter(r=>(view==='coverage'||view==='gap'||!r.excluded)&&(showHidden||(!r.flags.hidden&&!r.flags.uninterested))&&r.L>=min&&r.rated>=minRated&&(!q||`${r.title} ${r.artist||''} ${r.year||''} ${r.id} ${r.genre||''}`.toLocaleLowerCase().includes(q))&&(!type||r.type===type)&&(!flags||r.flags[flags]));
 if(view==='high')a=a.filter(r=>r.rated>0);if(view==='rare')a=a.filter(r=>r.globalCount==null||r.globalCount<=globalMax);if(view==='gap')a=a.filter(r=>r.gap!=null);if(['five','low','polar'].includes(view))a=a.filter(r=>r.rated>0);
 const direction=sort==='lowAvg'||sort==='globalCount'?1:-1, k=sort==='lowAvg'?'avg':sort;
 return a.sort((x,y)=>{let vx=x[k],vy=y[k];if(vx==null&&vy!=null)return 1;if(vy==null&&vx!=null)return -1;return (vx==null?0:direction*(vx-vy))||y.L-x.L||x.id.localeCompare(y.id);});
}
export function certify(rows,k,unseen){let sorted=rows.slice().sort((a,b)=>b.L-a.L||a.id.localeCompare(b.id));if(sorted.length<k)return false;let cutoff=sorted[k-1].L,max=unseen;for(let i=k;i<sorted.length;i++)max=Math.max(max,sorted[i].U);return cutoff>max;}
export function csvEncode(rows,keys){const esc=v=>'"'+String(v??'').replace(/^[\s]*[=+\-@]/,m=>"'"+m).replaceAll('"','""')+'"';return [keys.map(esc).join(','),...rows.map(r=>keys.map(k=>esc(r[k])).join(','))].join('\r\n');}
export function parseCSV(text){let rows=[],row=[],v='',quoted=false,closed=false;for(let i=0;i<text.length;i++){let c=text[i];if(quoted){if(c==='"'){if(text[i+1]==='"'){v+='"';i++;}else{quoted=false;closed=true;}}else v+=c;continue;}if(c==='"'&&!v&&!closed){quoted=true;continue;}if(c===','||c==='\n'||c==='\r'){row.push(v);v='';closed=false;if(c!==','){if(c==='\r'&&text[i+1]==='\n')i++;if(row.some(Boolean))rows.push(row);row=[];}continue;}if(closed||c==='"')throw Error('CSV 引号格式错误');v+=c;}if(quoted)throw Error('CSV 引号未闭合');row.push(v);if(row.some(Boolean))rows.push(row);let header=rows.shift();if(!header)return [];header[0]=header[0].replace(/^\uFEFF/,'');if(new Set(header).size!==header.length)throw Error('CSV 重复列名');return rows.map(r=>{if(r.length!==header.length)throw Error('CSV 列数不一致');return Object.fromEntries(header.map((h,i)=>[h,r[i]]));});}

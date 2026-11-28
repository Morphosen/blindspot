import test from 'node:test';
import assert from 'node:assert/strict';
import {fromCSV,validate} from '../extension/schema.js';
import {validateArchive} from '../extension/archive.js';
import {unseenUpper,unseenRisk,analyze,rng} from '../extension/core.js';
import {qualityBounds} from '../extension/quality.js';
import {prefixRank,verifyPrefixCertificate} from '../extension/acquisition.js';
import {refinementPlan} from '../extension/refinement.js';
import {synthetic} from '../extension/synthetic.js';
import {assertWorkspaceVersion,mergeAlbumMetadata,assertImportTarget} from '../extension/db.js';
import {normalizeTaskScope} from '../extension/scopes.js';
import {posteriorTopK} from '../extension/ratings.js';
import {prepareCohort} from '../extension/cohort-import.js';
const at='2026-01-01T00:00:00.000Z', w=JSON.stringify(['demo','a']);
const opts={account:'a',self:'me',at};
const raw={schema:1,kind:'demo',account:'a',self:'me',observedAt:at,rosterComplete:true,users:[{id:'me'},{id:'u',coverage:{collect:'complete'}}],albums:[{id:'x',title:'X'}],collections:[{user:'u',album:'x',status:'collect',rating:5}]};
function archive(){const d=validate(raw),bid='a'.repeat(64);return {format:'blindspot-archive-v1',exportedAt:'2026-02-01',workspace:{id:w,kind:'demo',account:'a',self:'me',rosterComplete:true,rosterAt:at,updated:at,revision:1},users:d.users.map(u=>({...u,w,lastAt:Object.keys(u.coverage).length?at:null,coverageAt:Object.fromEntries(Object.keys(u.coverage).map(k=>[k,at]))})),albums:d.albums.map(a=>({...a,w,at})),collections:d.collections.map(c=>({...c,w,batch:bid})),batches:[{w,id:bid,at,created:at,count:1,users:2}],prefs:[],tasks:[]};}
function prefix(){return {format:'blindspot-rating-prefix-v1',kind:'demo',account:'a',self:'me',scope:'all-music',snapshot:'s',observedAt:at,rosterComplete:true,selfComplete:true,excludeIds:[],users:[{id:'u',threshold:1,fullCollect:true,records:[{album:'x',rating:5}]}]};}
function selfProof(p){return {...p,selfEvidence:{kind:p.kind,userId:p.self,account:p.account,scope:p.scope,snapshot:p.snapshot,observedAt:p.observedAt,complete:true,statuses:['collect','wish','do'],excludeIds:[...p.excludeIds]}};}

test('BS-01 explicit exclusions remain valid, unmarked requires exact declared self scope',()=>{
 const p=prefix(),o={goal:'quality',k:1,minRated:1};
 assert.equal(prefixRank(p,o).exactTopK,true);
 assert.equal(prefixRank(p,{...o,queryKind:'unmarked'}).exactTopK,false);
 const complete=selfProof(p);const ranked=prefixRank(complete,{...o,queryKind:'unmarked'});
 assert.equal(ranked.exactTopK,true);assert.equal(ranked.certificate.selfVerified,true);
 assert.equal(verifyPrefixCertificate(complete,ranked).matches,true);
 assert.equal(verifyPrefixCertificate(complete,{...ranked,top:['wrong']}).matches,false);
 for(const broken of [{...complete,excludeIds:undefined},{...complete,selfEvidence:{...complete.selfEvidence,snapshot:'other'}},{...complete,selfEvidence:{...complete.selfEvidence,userId:'other'}},{...complete,excludeIds:['z']}])assert.equal(prefixRank(broken,{...o,queryKind:'unmarked'}).scopeCertified,false);
});
test('BS-02 roster with complete flag needs observation date, valid legacy reconstructs history',()=>{
 const a=archive();assert.equal(validateArchive(a).workspace.rosterHistory.length,1);
 a.workspace.rosterAt=null;assert.throws(()=>validateArchive(a),/名册/);
 const b=archive();b.users[1].active='false';assert.throws(()=>validateArchive(b),/active/);
});
test('BS-03 failed scope rejects contemporaneous positive but preserves older observation',()=>{
 const a=archive(),u=a.users[1];u.coverage.collect='failed';assert.throws(()=>validateArchive(a),/冲突/);
 u.lastAt=u.coverageAt.collect='2026-01-02T00:00:00.000Z';assert.equal(validateArchive(a).collections.length,1);
});
test('BS-05 revision and generation are mandatory; old lifecycle token rejected',()=>{
 const ws={revision:1,generation:'fresh'};assert.doesNotThrow(()=>assertWorkspaceVersion(ws,1,'fresh'));
 for(const [r,g] of [[2,'fresh'],[1,'old'],[1,null],[null,'fresh']])assert.throws(()=>assertWorkspaceVersion(ws,r,g),/另一窗口/);
});
test('BS-06 and Gemini CSV whitespace, field enrichment and conflict handling',()=>{
 const csv='user_id,album_id,status,title,artist,year,rating,user_name,group,global_count\nu, x ,collect,,, , ,,, \n u ,x,collect,Title,Artist,2000, ,Name,Classical,0\n v,x,collect,Title,Artist,2000,5,Other,,0';
 const d=validate(fromCSV(csv,opts));assert.equal(d.users.length,3);assert.equal(d.collections.length,2);assert.equal(d.albums[0].artist,'Artist');assert.equal(d.albums[0].globalCount,0);assert.equal(d.collections[0].rating,null);assert.equal(d.users[0].name,'Name');
 assert.throws(()=>fromCSV('user_id,album_id,status,title,year\nu,x,collect,A,2000\nv,x,collect,B,2020',opts),/元数据冲突/);
 assert.throws(()=>fromCSV('user_id,album_id,status',opts),/无有效/);
});
test('BS-07 large K avoids argument spread limits',()=>{
 const p=prefix(),n=150000;p.users[0].records=Array.from({length:n},(_,i)=>({album:'a'+i,rating:5}));
 const r=prefixRank(p,{goal:'five',k:n});assert.equal(r.top.length,n);assert.equal(r.cutoff,1);assert.equal(r.exactTopK,true);
});
test('BS-08 incompatible histogram extrema rejected',()=>{
 assert.throws(()=>qualityBounds(0,0,[0,1,0,0,0,0],.5,1,[0,0,0,0,0,1]),/不可行/);
 assert.throws(()=>qualityBounds(1,3.5,[0,0,0,0,0,0]),/参数/);
 assert.throws(()=>qualityBounds(0,0,[1,1,0,0,0,0],.5,1,[0,1,0,0,0,0]),/不可行/);
});
test('BS-09 invalid population or alpha rejected even without T; legal zero cases',()=>{
 for(const p of [[10,-1,100],[10,11,null],[10,1,100,NaN],[10,1,100,1],[10,1,100,0],[10.5,1,100],[2**32,0,null]])assert.throws(()=>unseenUpper(...p),/抽样/);
 assert.throws(()=>unseenRisk(10,11,1,100),/抽样/);assert.equal(unseenUpper(0,0,0),0);assert.equal(unseenUpper(10,10,null),0);assert.equal(unseenUpper(10,0,0),0);
});
test('BS-10 exact capacity and near saturation without duplicate relationships',()=>{
 for(const [N,total,catalog] of [[10,100,10],[10,99,10],[3,3,1],[3,0,10],[100,9900,100]])for(const seed of [0,1,42,88]){
  const d=synthetic({N,total,catalog,seed});const friend=d.collections.filter(c=>c.user!==d.self);assert.equal(friend.length,total);assert.equal(new Set(friend.map(c=>JSON.stringify([c.user,c.album]))).size,total);
 }
});
test('explicit empty user scope is not an assertion of complete unknown roster',()=>{
 const d=validate({...raw,rosterComplete:false});const a=analyze({workspace:{self:'me',rosterComplete:false},...d,prefs:[]},{userIds:[],mode:'sample',sample:1});assert.equal(a.rosterComplete,false);assert.equal(a.canEstimate,false);
});
test('global count missing in a later import does not erase dated evidence',()=>{
 const old={id:'x',title:'X',globalCount:77,at};const newer='2026-01-03T00:00:00.000Z';
 const m=mergeAlbumMetadata(old,{id:'x',title:'x',globalCount:null},w,newer);assert.equal(m.title,'X');assert.equal(m.globalCount,77);assert.equal(m.globalCountAt,at);assert.equal(m.at,newer);
 const n=mergeAlbumMetadata(m,{id:'x',title:'X',globalCount:0},w,newer);assert.equal(n.globalCount,0);assert.equal(n.globalCountAt,newer);
});
function evidence(matrix,threshold=5){const raw={format:'blindspot-count-evidence-v1',kind:'demo',account:'a',scope:'all-music',snapshot:'s',observedAt:at,rosterComplete:true,users:matrix.map((rs,i)=>{const h=Array(6).fill(0);for(const r of rs)if(r!==undefined)h[r??0]++;return {id:'u'+i,profile:{userId:'u'+i,kind:'demo',account:'a',scope:'all-music',snapshot:'s',observedAt:at,complete:true,total:h.reduce((a,b)=>a+b,0),unrated:h[0],histogram:h.slice(1)},records:rs.flatMap((r,j)=>r!==undefined&&(threshold===0||(r??0)>=threshold)?[{album:'a'+j,rating:r}]:[])};})};
 const check=album=>({format:'blindspot-album-check-v1',kind:raw.kind,account:raw.account,scope:raw.scope,snapshot:raw.snapshot,observedAt:at,complete:true,album,states:matrix.map((rs,i)=>{const r=rs[+album.slice(1)];return {userId:'u'+i,state:r===undefined?'absent':r===null?'unrated':'rated',rating:r??null};})});return {raw,check};}
test('refinement consumes remaining rating capacity globally, eliminates impossible unseen competitors',()=>{
 const {raw,check}=evidence([[5,5],[1,undefined]]);const o={goal:'quality',k:1,minRated:1};
 const before=refinementPlan(raw,[],o),after=refinementPlan(raw,[check('a0')],o);
 assert.ok(before.unseenUpper!==null);assert.equal(after.unseenUpper,null);assert.equal(after.top[0],'a1');assert.equal(after.certified,true);assert.equal(after.topRows[0].lower,4.5);
});
test('refinement preserves calibrated relative score using full histogram',()=>{
 const {raw,check}=evidence([[5,...Array(30).fill(3)],[4,...Array(30).fill(3)]]);const r=refinementPlan(raw,[check('a0')],{goal:'quality',k:1,minRated:1});assert.equal(r.topRows[0].relativeN,2);assert.ok(r.topRows[0].relative>0.7);
});
test('task scope normalization preserves explicit members and legacy unknown scope',()=>{
 assert.equal(normalizeTaskScope(undefined),null);const s=normalizeTaskScope({group:'',groupMode:'any',groups:['Jazz','Classical','Jazz'],userIds:['b','a','a']});assert.deepEqual(s.userIds,['a','b']);assert.deepEqual(s.groups,['Classical','Jazz']);assert.throws(()=>normalizeTaskScope({...s,group:1}),/范围/);
});
test('tiny positive Dirichlet alpha sampled in log space, zero prior rejected',()=>{
 const rows=[{id:'a',hist:[0,0,0,0,1]},{id:'b',hist:[0,0,0,1,0]}],prior={strength:1e-7,prob:[.2,.2,.2,.2,.2]};const out=posteriorTopK(rows,prior,{k:1,draws:64});assert.ok(out.rows.every(r=>Number.isFinite(r.probability)));assert.equal(out.rows.reduce((n,r)=>n+r.probability,0),1);assert.throws(()=>posteriorTopK(rows,{...prior,strength:0},{k:1}),/正先验/);
});
test('authorized normalized personal exports preserve separate observation dates, never fake full roster',()=>{
 const files=['u','v','me'].map((id,i)=>({schema:1,kind:'demo',account:id,self:id,observedAt:`2026-01-0${i+1}`,users:[{id,coverage:{collect:'complete'}}],albums:[{id:'x',title:'X'}],collections:[{user:id,album:'x',status:'collect',rating:i+3}]}));
 const o={account:'cohort',self:'me',kind:'demo',authorized:true},r=prepareCohort(files,o);assert.deepEqual(r.userIds,['u','v']);assert.equal(r.selfIncluded,true);assert.equal(r.batches.length,3);assert.ok(r.batches.every(b=>!b.rosterComplete&&validate(b).collections.length===1));assert.equal(r.batches[0].observedAt,'2026-01-01T00:00:00.000Z');assert.throws(()=>prepareCohort(files,{...o,authorized:false}),/授权/);assert.throws(()=>prepareCohort([files[0],files[0]],o),/重复/);
});

test('UI import compare-and-set guards missing/new and recreated workspaces',()=>{const old={revision:1,generation:'old'},fresh={revision:1,generation:'fresh'};assert.doesNotThrow(()=>assertImportTarget(old,old));assert.doesNotThrow(()=>assertImportTarget(undefined,null));assert.throws(()=>assertImportTarget(fresh,old),/另一窗口/);assert.throws(()=>assertImportTarget(fresh,null),/另一窗口/);assert.throws(()=>assertImportTarget(undefined,old),/另一窗口/);});

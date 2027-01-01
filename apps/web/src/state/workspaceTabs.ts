import type { SessionUser } from '@campus-ai/shared';

const key='cas:workspace:v1';
type Snapshot={owner:string;order:string[];recent:string[];epoch:string};
export function clearWorkspace(){
 try{sessionStorage.removeItem(key)}catch{ /* Storage is optional. */ }
}
function read(owner:string): Snapshot {
 try{
 const data=JSON.parse(sessionStorage.getItem(key)??'null');
 if(data?.owner===owner && typeof data.epoch==='string' && Array.isArray(data.order)&&Array.isArray(data.recent))return data;
 }catch{ /* Start at home. */ }
 return {owner,order:[],recent:[],epoch:crypto.randomUUID()};
}
export class WorkspaceTabs {
 private snapshot:Snapshot;
 constructor(user: SessionUser){
 this.snapshot=read(JSON.stringify([user.tenantId,user.userId,user.role]));
 }
 get order(){return this.snapshot.order}
 get recent(){return this.snapshot.recent}
 get current(){return this.recent[0]??'home'}
 reconcile(valid:(id:string)=>boolean){
 const ids=this.order.filter(id=>typeof id==='string' && id.length<1024 && valid(id));
 this.snapshot.order=[...new Set(['home',...ids])];
 this.snapshot.recent=[...new Set([...this.recent.filter(id=>this.order.includes(id)),...this.order])];
 }
 activate(id:string,mode:'push'|'replace'|'history'='push'){
 const same=id===this.current;
 if(!this.order.includes(id))this.order.push(id);
 this.snapshot.recent=[id,...this.recent.filter(x=>x!==id)];
 if(mode!=='history'){
 const state={...history.state,workspace:{epoch:this.snapshot.epoch,id}};
 if(same||mode==='replace')history.replaceState(state,'');
 else history.pushState(state,'');
 }
 this.persist();
 }
 close(id:string){
 if(id==='home'||!this.order.includes(id))return;
 const active=this.current===id;
 this.snapshot.order=this.order.filter(x=>x!==id);
 this.snapshot.recent=this.recent.filter(x=>x!==id);
 if(active)this.activate(this.current,'replace');
 else this.persist();
 }
 historyTarget(state:unknown){
 const entry=(state as {workspace?:{epoch:string;id:string}}|null)?.workspace;
 return entry?.epoch===this.snapshot.epoch && typeof entry.id==='string'?entry.id:undefined;
 }
 private persist(){
 try{sessionStorage.setItem(key,JSON.stringify(this.snapshot))}catch{ /* Memory-only session. */ }
 }
}

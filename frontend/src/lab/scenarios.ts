export const mint = 'var(--mint)', red = 'var(--red)', amber = 'var(--amber)', purple = 'var(--indigo)';

type Decision = '' | 'choose' | 'clean' | 'slow';
export type Health = 'Healthy' | 'Suspected' | 'Down' | 'Recovering' | 'Degraded' | 'Stale';
type Snapshot = { health: Health; api: string; obs: string; incident: string; emails: number;
  queue: string; worker: string; mail: string };
export type Step = Snapshot & { t: number; title: string; desc: string; tech: string; edges: number[];
  color: string; event: string; mailEvent: string; branch: Decision };

export const parts = [
['Scheduler','Due in 5 s','Priority + aging','Reserves a due check. When several checks are due, Critical work gets priority. Waiting jobs gain rank so older work can compete.',-1],
['Queue','Ready','Redis · BullMQ','Holds a job for a worker. Its ID combines the run and dispatch attempt. A delayed live job keeps its identity so a retry cannot invalidate it prematurely.',4],
['Worker','Ready','Node.js · token','Claims a run with a lease before probing. The current token protects the final write. A worker that lost its lease cannot overwrite newer work.',3],
['Identity API','HTTP 200','GET /health','This simulated API usually responds in 126 ms. A response over 500 ms is slow. An HTTP 500 is a failure. Try an outage to see why the first error sends no email.',0],
['Incident rules','Monitoring','State machine','The first scheduled failure raises suspicion. Two consecutive failures open an incident. Two qualifying successes resolve it. A failed recovery keeps the original incident open.',1],
['PostgreSQL','In sync','Atomic commit','The result, monitor state, incident transition and pending email are saved together when applicable. An interrupted transaction rolls back.',-1],
['Dashboard','Connected','SSE + REST','A refresh signal tells the browser to fetch current state. After reconnecting the dashboard reads a fresh snapshot. The scheduled checks run independently of the browser.',-1],
['Email worker','Idle','SMTP · retries','Claims queued notifications independently of monitoring. A temporary delivery error can trigger a bounded retry without opening a second incident.',5],
['Inbox','0 messages','Mail preview','This is a simulated mailbox. In a real system SMTP acceptance alone cannot prove a message reached the recipient.',-1]] as const
export const scenarios = ['API outage', 'Single failure', 'Slow API', 'Worker crash', 'Queue loss', 'Email retry'] as const;

export function buildScenario(mode: number, flaky = false): Step[] {
 const steps: Step[] = []
 let state: Snapshot = {health:'Healthy',api:'HTTP 200',obs:'200 · 126 ms',incident:'None',emails:0,queue:'Ready',worker:'Ready',mail:'Idle'}
 function add(t: number, title: string, desc: string, tech: string, edges: number[], color = mint,
   update: Partial<Snapshot> = {}, event = '', mailEvent = '', branch: Decision = ''){
 state={...state,...update};steps.push({...state,t,title,desc,tech,edges,color,event,mailEvent,branch})}
 add(0,'Everything is healthy','Trigger a fault or select a component on the map. The timeline and inbox follow every decision you make.','PRIORITY · CRITICAL · 5 s base interval · GET /health · 2 s deadline',[0,1,2])
 const bad=[0,1,5].includes(mode)
 if(bad)add(1,'The API starts failing','The target now returns an error. The owner still sees the last healthy observation until a scheduled check finishes.','Target HTTP 500 · last committed observation HTTP 200',[2],red,{api:'HTTP 500'})
 if(mode===2)add(1,'The API slows down','Responses now take 820 ms. The configured threshold is 500 ms and the request deadline is two seconds.','820 ms > 500 ms · headers still within 2,000 ms',[2],amber,{api:'Slow · 820 ms'})
 add(2,'The scheduler reserves a check','Pulse selects the due monitor and publishes one job. The queue holds it until a worker is available.','example-run · dispatch attempt 1 · BullMQ job example-run-1',[0],mint,{queue:'1 waiting'})
 if(mode===4){
 add(3,'The queued job disappears','The database still has a pending run. A missing job is a monitoring problem, so Pulse leaves the API health alone.','Redis job missing · example-run remains PENDING · no HTTP sample',[0],amber,{queue:'Job missing'},'Queue entry lost')
 add(6,'The scheduler checks again','After the retry delay, the scheduler verifies the job is absent. A valid job still waiting in Redis would have kept its place.','Reconcile example-run · confirm missing · compare current attempt before retry',[9,0],amber,{queue:'Retry eligible'})
 add(6,'The job is published again','The same run gets a fresh dispatch attempt. A late delivery of the old attempt cannot claim the new slot.','example-run-2 · same runId · attempt 1 fenced',[0,1],mint,{queue:'1 waiting'},'Queue entry restored')
 }
 add(mode===4?6:2,'A worker claims the job','The worker takes a time-limited lease. Only its current execution token can save the result.','PENDING → RUNNING · lease token A · lock released before HTTP',[1],mint,{queue:'Claimed',worker:'Lease A'})
 if(mode===3){
 add(3,'The worker stops responding','The active worker crashes. Pulse waits for its lease to expire. A missing response from a worker cannot prove an API outage.','Execution A interrupted · lease still valid · no endpoint failure',[1],amber,{worker:'Offline'},'Worker lost')
 add(13,'The lease expires','In this example the run is too old to retry. Pulse records a coverage gap and marks the last observation stale.','Expired lease · GAP · stale token A rejected · incident count unchanged',[9,5,6],amber,{health:'Stale',worker:'Restarting',queue:'Released',obs:'GAP · no sample'},'Coverage gap recorded')
 add(18,'A fresh check takes over','The restarted worker claims the next run. A late write from the original worker cannot overwrite it.','New scheduled run · token B · old token A remains invalid',[0,1,2],mint,{worker:'Lease B',queue:'Claimed'},'New run claimed')
 }
 if(!bad){
 const t=mode===2?3:mode===3?19:7
 if(mode===2){
 add(t,'Slow but reachable','HTTP 200 arrives in 820 ms. This counts as a successful response for availability, although its latency exceeds the threshold.','200 · 820 ms · outcome DEGRADED · no failure streak',[2,3,4],amber,{worker:'820 ms'})
 add(t,'The monitor turns amber','The dashboard refreshes with a degraded result. No incident opens and no email is sent.','COMMIT → SSE refresh → GET monitor · notification count 0',[5,6],amber,{health:'Degraded',obs:'200 · 820 ms',worker:'Ready',queue:'Ready'},'Latency threshold crossed','','slow')
 }
 add(t+ (mode===2?5:0),'A healthy result is committed','The scheduled check completes successfully. The dashboard reads the new result and the inbox stays empty.','HEALTHY · HTTP 200 · one committed observation · no alerts',[2,3,4,5,6],mint,{api:'HTTP 200',obs:'200 · 118 ms',health:'Healthy',worker:'Ready',queue:'Ready'},'Healthy check recorded')
 return steps
 }
 add(2,'The first probe fails','An HTTP 500 is a real failed response. Pulse records it and waits for confirmation before it alerts the owner.','GET /health → HTTP 500 · 96 ms · failure 1 of 2',[2,3,4],red,{worker:'HTTP 500'})
 add(2,'Suspected, with no email yet','The dashboard refreshes. Pulse schedules a confirmation two seconds after the failed check completes.','COMMIT SUSPECTED · SSE refresh · confirmation due in 2 s',[5,6],amber,{health:'Suspected',obs:'500 · 96 ms',worker:'Ready',queue:'Ready'},'First failure observed')
 add(4,'Time to check again','A fresh run tests whether the error has cleared. It follows the same queue and worker path.','New scheduled run · GET /health · confirmation probe',[0,1,2],mint,{api:mode===1?'HTTP 200':'HTTP 500',worker:'Probing'})
 if(mode===1){
 add(4,'The error clears on its own','The confirmation succeeds. Pulse clears the suspicion without creating an incident or sending a false alarm.','HTTP 200 · failure streak reset · no incident or email',[3,4,5,6],mint,{health:'Healthy',obs:'200 · 118 ms',worker:'Ready'},'Confirmation succeeded')
 return steps
 }
 add(4,'Two failures confirm an outage','The second failure opens incident #042. The result, incident and pending email are saved in one transaction.','500 · 104 ms · OPENED #042 · notification PENDING · COMMIT',[3,4,5],red,{health:'Down',obs:'500 · 104 ms',incident:'Open #042',mail:'Pending',worker:'Ready'},'Incident #042 opened')
 add(4,'One event, two paths','A refresh signal tells the dashboard to fetch the committed change. The email worker can deliver the alert independently.','SSE refresh → REST snapshot · separate notification claim',[6,7],purple,{mail:'Sending'},'Dashboard refreshed')
 if(mode===5){
 add(5,'Mail delivery stalls','The first send fails. The same notification will be retried while scheduled checks continue.','SMTP temporary failure · attempt 1 · retry pending',[7],amber,{mail:'Retry pending'},'Email delayed')
 add(9,'Monitoring continues','A scheduled check still sees HTTP 500. There is already an open incident, so Pulse avoids a second opening alert.','Scheduled HTTP 500 · existing incident #042 · no extra alert',[0,1,2,3,4],red,{obs:'500 · 99 ms'},'Outage still active')
 }
 add(mode===5?10:5,mode===5?'The retry succeeds':'The opening alert arrives','Try restoring the service or let it fail once more during recovery. Watch the incident number and email count.','SMTP accepted · #042 OPENED · one simulated inbox message',[7,8],purple,{emails:1,mail:'Sent'},'Opening alert sent','Identity API is down',mode===5?'clean':'choose')
 const t=mode===5?14:9
 const recover = (t: number) => add(t,'The first recovery check passes','The API is responding again. Pulse keeps #042 open until a second qualifying check succeeds.','HTTP 200 · RECOVERING · success 1 of 2 · #042 stays open',[3,4,5,6],mint,{api:'HTTP 200',health:'Recovering',obs:'200 · 118 ms'},'Recovery started')
 recover(t)
 if(flaky&&mode===0){
 add(t+5,'The service fails again','The recovery streak resets. Incident #042 stays open. The owner receives no duplicate opening email.','HTTP 500 · RECOVERY_FAILED · #042 · notification count unchanged',[3,4,5,6],red,{api:'HTTP 500',health:'Down',obs:'500 · 99 ms'},'Recovery failed','','clean')
 recover(t+10)}
 let end=t+(flaky&&mode===0?15:5)
 add(end,'The second success closes #042','The original incident is resolved. Pulse saves the healthy state and queues one resolution message.','HTTP 200 · RESOLVED #042 · COMMIT · SSE refresh',[3,4,5,6],mint,{health:'Healthy',obs:'200 · 103 ms',incident:'Resolved #042',mail:'Pending'},'Incident #042 resolved')
 add(end+1,'One incident. Two emails.','Compare the timeline with the inbox. The owner received one outage alert and one all-clear for the same incident.','SMTP accepted · #042 RESOLVED · 2 simulated messages',[7,8],purple,{emails:2,mail:'Sent'},'Resolution alert sent','Identity API has recovered')
 return steps
}

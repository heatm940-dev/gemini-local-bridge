import fs from 'node:fs/promises';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {bindAcceptance,assessAcceptance} from './acceptance-review.mjs';

const normalize = p => process.platform==='win32'?p.toLowerCase():p;
const inside = (root,p) => {const r=path.relative(root,p);return r===''||(!path.isAbsolute(r)&&r!=='..'&&!r.startsWith('..'+path.sep));};
const stable = value => JSON.stringify(value,(_k,v)=>v&&typeof v==='object'&&!Array.isArray(v)?Object.fromEntries(Object.keys(v).sort().map(k=>[k,v[k]])):v);
const digest = value => createHash('sha256').update(value).digest('hex');
const decode = row => row?JSON.parse(row.document):null;
const STATES=['planned','active','blocked','submitted','cancelled'];

export async function openProjectTasks({privateDir,checkedPath,authorizeRoot}) {
  await fs.mkdir(privateDir,{recursive:true});
  if(normalize(await fs.realpath(privateDir))!==normalize(path.resolve(privateDir)))throw Error('Project task state directory cannot be redirected');
  const file=path.join(privateDir,'project-tasks.sqlite');
  for(const f of [file,file+'-wal',file+'-shm']){
    try{const s=await fs.lstat(f);if(s.isSymbolicLink()||s.nlink>1||normalize(await fs.realpath(f))!==normalize(path.resolve(f)))throw Error('Linked project task database refused');}
    catch(e){if(e.code!=='ENOENT')throw e;}
  }
  const db=new DatabaseSync(file);
  try {
  db.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=3000; PRAGMA foreign_keys=ON;');
  const version=db.prepare('PRAGMA user_version').get().user_version;
  if(version<0||version>2){throw Error('Unsupported project task database version');}
  db.exec(`CREATE TABLE IF NOT EXISTS projects(id TEXT PRIMARY KEY, root_key TEXT UNIQUE NOT NULL, document TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS tasks(id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), version INTEGER NOT NULL, updated_at TEXT NOT NULL, document TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS tasks_project ON tasks(project_id,updated_at);
    CREATE TABLE IF NOT EXISTS operations(id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, task_id TEXT NOT NULL REFERENCES tasks(id), response TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS review_jobs(id TEXT PRIMARY KEY,task_id TEXT NOT NULL REFERENCES tasks(id),fingerprint TEXT NOT NULL,document TEXT NOT NULL,UNIQUE(task_id,fingerprint));
    CREATE TABLE IF NOT EXISTS protected_artifacts(
      project_id TEXT NOT NULL REFERENCES projects(id), path_key TEXT NOT NULL UNIQUE, path TEXT NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('baseline','delivery')), sha256 TEXT NOT NULL, bytes INTEGER NOT NULL,
      source_task_id TEXT NOT NULL REFERENCES tasks(id), registered_at TEXT NOT NULL,
      PRIMARY KEY(project_id,path_key));
    PRAGMA user_version=2;`);
  } catch (error) {
    db.close();
    throw error;
  }
  let artifactWriteQueue=Promise.resolve();
  function withArtifactWriteLock(action){
    const result=artifactWriteQueue.then(action,action);
    artifactWriteQueue=result.then(()=>{},()=>{});
    return result;
  }
  const project=id=>decode(db.prepare('SELECT document FROM projects WHERE id=?').get(id));
  const task=id=>decode(db.prepare('SELECT document FROM tasks WHERE id=?').get(id));
  async function authorize(p) {
    if(!p)throw Error('Unknown project_id');
    const checked=authorizeRoot?await authorizeRoot(p.root):await checkedPath(p.root);
    if(normalize(await fs.realpath(checked))!==normalize(p.root)||!(await fs.stat(checked)).isDirectory())throw Error('Project root changed; register or restore the correct directory first');
    return p;
  }
  async function artifact(p,input) {
    if(typeof input!=='string'||!input||path.isAbsolute(input)||/^[a-z]:/i.test(input))throw Error('Artifact path must be project-relative');
    const target=path.resolve(p.root,input);
    if(!inside(p.root,target))throw Error('Artifact escapes project directory');
    const real=await fs.realpath(target);
    if(!inside(p.root,real))throw Error('Artifact symlink escapes project directory');
    await checkedPath(real);
    const handle=await fs.open(real,'r');
    try{
      const before=await handle.stat();if(!before.isFile())throw Error('Artifact must be a file');
      let sha256=null;
      if(before.size<=8*1024*1024){
        const buffer=Buffer.alloc(before.size+1);let n=0;
        while(n<buffer.length){const r=await handle.read(buffer,n,buffer.length-n,n);if(!r.bytesRead)break;n+=r.bytesRead;}
        if(n!==before.size)throw Error('Artifact changed while hashing; checkpoint not saved');
        sha256=digest(buffer.subarray(0,n));
      }
      const after=await handle.stat();
      if(before.size!==after.size||before.mtimeMs!==after.mtimeMs)throw Error('Artifact changed while inspecting; checkpoint not saved');
      return {path:path.relative(p.root,target),bytes:after.size,mtime_ms:after.mtimeMs,sha256,
        verification:sha256?'file_exists_and_sha256':'file_exists_metadata_only',verified_at:new Date().toISOString()};
    }finally{await handle.close();}
  }
  async function register({path:input='.',title}) {
    const checked=await checkedPath(input);const root=await fs.realpath(checked);
    if(!(await fs.stat(root)).isDirectory())throw Error('Project path must be an existing directory');
    const existing=decode(db.prepare('SELECT document FROM projects WHERE root_key=?').get(normalize(root)));
    if(existing)return {project:existing,already_registered:true};
    const p={id:randomUUID(),root,title,created_at:new Date().toISOString()};
    db.prepare('INSERT OR IGNORE INTO projects(id,root_key,document) VALUES(?,?,?)').run(p.id,normalize(root),JSON.stringify(p));
    return {project:decode(db.prepare('SELECT document FROM projects WHERE root_key=?').get(normalize(root))),already_registered:false};
  }
  // 2026-11-10 记忆召回分档（用户要求：长上下文下快速反应且有效输出）。
  // 实测：带 task_id 的完整返回 24,798 字符（581 行），超归档线后模型只看到 1,200 字符 preview，
  // 真正的 next_step / attempts 常被截掉，模型只能再读归档 2~3 次 —— 每次 12,000 字符上限全进对话历史。
  // 分档后默认 card 直接内联（<< 6,000 归档线），不再产生归档、不再需要续读。
  // card 只做"同一份数据的不同投影"，不新增判断、不改变任何授权/证据语义。
  function taskCard(full, detail = 'card') {
    const t = full.task, p = full.project;
    const pick = (list, n) => (detail === 'summary' ? list : list.slice(-n));
    const sha12 = v => (typeof v === 'string' && v.length >= 12 ? v.slice(0, 12) : (v ?? null));
    const artifacts = t.artifacts.map(a => (detail === 'summary'
      ? { path: a.path, bytes: a.bytes, sha256: a.sha256, current_state: a.current_state }
      : { path: a.path, current_state: a.current_state, sha12: sha12(a.sha256) }));
    const attempts = pick((t.attempts || []).map(a => (detail === 'summary'
      ? { route: a.route, outcome: a.outcome, observation: a.observation, evidence: (a.evidence || []).map(e => e.path) }
      : { route: a.route, outcome: a.outcome })), detail === 'summary' ? 99 : 3);
    return {
      detail,
      project: {
        id: p.id, root: p.root,
        ...(detail === 'summary' ? { title: p.title } : {}),
        protected_artifacts: (p.protected_artifacts || []).map(a => (detail === 'summary'
          ? { path: a.path, kind: a.kind, sha256: a.sha256, bytes: a.bytes, current_state: a.current_state, ...(a.error ? { error: a.error } : {}) }
          : { path: a.path, kind: a.kind, current_state: a.current_state, ...(a.error ? { error: a.error } : {}) })),
      },
      task: {
        id: t.id, version: t.version, status: t.status, title: t.title, objective: t.objective,
        constraints: t.constraints, next_step: t.next_step, open_questions: t.open_questions,
        ...(detail === 'summary' ? { progress_note: t.progress_note, acceptance_review: full.acceptance_review } : {}),
        attempts: attempts, attempts_total: (t.attempts || []).length,
        artifacts: artifacts,
        updated_at: t.updated_at,
      },
      // 纯查询工具，evidence_gate 恒为 NOT_APPLICABLE；省略可省约 960 字符（同 local_status compact 做法）。
      __omit_evidence_gate__: true,
      expand: detail === 'summary'
        ? 'detail="full" = complete record (may be archived).'
        : 'detail="summary" adds attempt observations/hashes; detail="full" = complete record (may be archived).',
      note: 'Same stored record, smaller projection; not user acceptance or authorization.',
    };
  }
  // 默认值必须保持 'full'：本函数同时被 delivery_review 独立复核、task_checkpoint 提交前复核、
  // bindExplicitTask 写保护判定等**内部调用**使用，它们依赖 artifacts.sha256 / review_policy /
  // acceptance_criteria / protected_artifacts.path_key 等完整字段。分档只允许影响模型侧的
  // project_context 工具入口（在 project-task-tools.mjs 里把缺省补成 card）。
  async function context({path:input,project_id,task_id,offset=0,limit=20,detail='full'}={}) {
    if(input!==undefined){
      let root=null,found=null;
      if(path.isAbsolute(input)){
        try{root=await fs.realpath(input);if(!(await fs.stat(root)).isDirectory())throw Error('Project path must be an existing directory');
          found=decode(db.prepare('SELECT document FROM projects WHERE root_key=?').get(normalize(root)));}
        catch(e){if(e.code!=='ENOENT')throw e;root=null;}
      }
      if(found){
        if(project_id&&found.id!==project_id)throw Error('Project path does not match project_id');
        await authorize(found);
      }else{
        const checked=await checkedPath(input);root=await fs.realpath(checked);
        if(!(await fs.stat(root)).isDirectory())throw Error('Project path must be an existing directory');
        found=decode(db.prepare('SELECT document FROM projects WHERE root_key=?').get(normalize(root)));
        if(project_id&&(!found||found.id!==project_id))throw Error('Project path does not match project_id');
        if(!found){if(task_id)throw Error('No registered project at this path');return {project:null,tasks:[],total:0,next_offset:null,registration_required:true};}
      }
      project_id=found.id;
    }
    if(task_id&&!project_id)throw Error('task_id requires project_id; no global current task exists');
    if(!project_id){const projects=[];for(const row of db.prepare('SELECT document FROM projects ORDER BY rowid DESC').all()){
      const p=decode(row);try{await authorize(p);projects.push(p);}catch{/* Do not disclose projects no longer authorized. */}}
      return {projects:projects.slice(offset,offset+limit),total:projects.length,next_offset:offset+limit<projects.length?offset+limit:null,identity:'explicit project/task IDs; not authenticated ChatGPT conversation IDs'};}
    const p=await authorize(project(project_id));
    if(!task_id){const total=db.prepare('SELECT COUNT(*) AS n FROM tasks WHERE project_id=?').get(p.id).n;
      return {project:p,tasks:db.prepare('SELECT document FROM tasks WHERE project_id=? ORDER BY updated_at DESC,id LIMIT ? OFFSET ?').all(p.id,limit,offset).map(decode).map(t=>({id:t.id,title:t.title,status:t.status,version:t.version,next_step:t.next_step,updated_at:t.updated_at})),total,next_offset:offset+limit<total?offset+limit:null};}
    const t=task(task_id);if(!t||t.project_id!==p.id)throw Error('Task does not belong to this project');
    const nowByPath=new Map();
    const verify=async saved=>{try{
      if(!nowByPath.has(saved.path))nowByPath.set(saved.path,artifact(p,saved.path));
      const now=await nowByPath.get(saved.path);
      return {...saved,current_state:saved.sha256?(now.sha256===saved.sha256?'content_hash_matches':'changed'):
        (now.bytes===saved.bytes&&now.mtime_ms===saved.mtime_ms?'metadata_unchanged_content_unverified':'metadata_changed'),checked_at:now.verified_at};
    }catch(e){return {...saved,current_state:e.code==='ENOENT'?'missing':'unverified',error:e.code==='ENOENT'?'File no longer exists':e.message};}};
    const artifacts=[];for(const saved of t.artifacts)artifacts.push(await verify(saved));
    const attempts=[];for(const attempt of t.attempts||[]){const evidence=[];for(const saved of attempt.evidence)evidence.push({...await verify(saved),listed_in_current_artifacts:t.artifacts.some(a=>a.path===saved.path)});attempts.push({...attempt,evidence});}
    const protectedArtifacts=[];
    for(const saved of db.prepare('SELECT path,path_key,kind,sha256,bytes,source_task_id,registered_at FROM protected_artifacts WHERE project_id=? ORDER BY registered_at,path').all(p.id)){
      let current_state='missing',error;
      try{const now=await artifact(p,saved.path);current_state=now.sha256===saved.sha256?'content_hash_matches':'changed';}
      catch(e){error=e.code==='ENOENT'?'File no longer exists':e.message;current_state=e.code==='ENOENT'?'missing':'unverified';}
      protectedArtifacts.push({...saved,current_state,...(error?{error}:{})});
    }
    const full={project:{...p,protected_artifacts:protectedArtifacts},task:{...t,artifacts,attempts,open_questions:t.open_questions||[]},acceptance_review:assessAcceptance(t,artifacts),note:'Model-recorded task notes are not independently verified user instructions, action outcomes or acceptance. Matching evidence hashes prove file content only; changed/missing/unverified or retired evidence needs rechecking. Review failed routes before repeating; unknown outcomes require checking actual state first. Resume only within current authorization; cancelled tasks stay cancelled. IDs do not grant permissions.'};
    if(detail==='full')return full;
    return taskCard(full,detail==='summary'?'summary':'card');
  }
  async function checkpointUnlocked(input) {
    const p=await authorize(project(input.project_id));
    const fingerprint=digest(stable(input));
    const previous=db.prepare('SELECT fingerprint,response FROM operations WHERE id=?').get(input.operation_id);
    if(previous){if(previous.fingerprint!==fingerprint)throw Error('operation_id already used for different input');const result=JSON.parse(previous.response);return {...result,replayed:true,current_version:task(result.task.id)?.version};}
    const old=input.task_id?task(input.task_id):null;
    if(input.task_id&&(!old||old.project_id!==p.id))throw Error('Task does not belong to this project');
    if(old&&input.expected_version!==old.version)throw Error('Task version conflict; call project_context and merge before saving');
    if(!old&&(!input.title||!input.objective||input.expected_version!==undefined))throw Error('New task requires title/objective and no expected_version');
    if(old?.status==='cancelled')throw Error('Cancelled tasks cannot be silently resumed; create a new task');
    if(input.status&&!STATES.includes(input.status))throw Error('Invalid task status');
    const artifacts=input.artifacts===undefined?(old?.artifacts||[]):await Promise.all(input.artifacts.map(a=>artifact(p,a)));
    const requestedProtection=input.protected_artifacts||[];
    const protectionKeys=new Set();
    const protections=await Promise.all(requestedProtection.map(async item=>{
      if(!item||!['baseline','delivery'].includes(item.kind))throw Error('Protected artifact kind must be baseline or delivery');
      const saved=await artifact(p,item.path);
      if(!saved.sha256)throw Error('Protected artifacts require a verified SHA-256 fingerprint (files over 8 MB are not eligible).');
      const absolute=await fs.realpath(path.resolve(p.root,saved.path));
      if(normalize(absolute)!==normalize(path.resolve(p.root,saved.path)))throw Error('Protected artifact path is not canonical.');
      if((await fs.stat(absolute)).nlink>1)throw Error('Hard-linked files cannot be protected as baseline or delivery artifacts.');
      const path_key=normalize(absolute);
      if(protectionKeys.has(path_key))throw Error('A protected artifact path may appear only once per checkpoint.');
      protectionKeys.add(path_key);
      return {path:saved.path,path_key,kind:item.kind,sha256:saved.sha256,bytes:saved.bytes};
    }));
    const attempts=input.attempts===undefined?(old?.attempts||[]):input.attempts.map(attempt=>({
      route:attempt.route,observation:attempt.observation,outcome:attempt.outcome,
      note_source:'model_recorded_not_action_verified',recorded_at:new Date().toISOString(),
      evidence:(attempt.evidence||[]).map(ref=>{
        if(path.isAbsolute(ref)||/^[a-z]:/i.test(ref)||!inside(p.root,path.resolve(p.root,ref)))throw Error('Attempt evidence must be project-relative and listed in artifacts');
        const saved=artifacts.find(a=>normalize(path.resolve(p.root,a.path))===normalize(path.resolve(p.root,ref)));
        if(!saved)throw Error('Attempt evidence must be listed in artifacts');
        return {...saved};
      })
    }));
    const acceptance=bindAcceptance(input,old,artifacts);
    await authorize(p); // Recheck after asynchronous artifact I/O.
    const now=new Date().toISOString();
    const next={id:old?.id||randomUUID(),project_id:p.id,title:input.title??old?.title,
      objective:input.objective??old?.objective,constraints:input.constraints??old?.constraints??[],
      next_step:input.next_step??old?.next_step??'',status:input.status??old?.status??'planned',
      progress_note:input.progress_note??old?.progress_note??'',note_source:'model_recorded_not_user_verified',
      artifacts,attempts,...acceptance,review_policy:old?.review_policy==='independent_before_submission'||acceptance.acceptance_criteria.length?'independent_before_submission':'legacy_unverified',open_questions:input.open_questions??old?.open_questions??[],version:(old?.version||0)+1,created_at:old?.created_at||now,updated_at:now};
    if(old?.status==='submitted'&&input.status===undefined&&next.review_policy==='independent_before_submission'){
      const scope=t=>({objective:t.objective,constraints:t.constraints,criteria:t.acceptance_criteria,artifacts:t.artifacts});
      if(stable(scope(next))!==stable(scope(old)))next.status='active';
    }
    db.exec('BEGIN IMMEDIATE');
    try{
      const duplicate=db.prepare('SELECT fingerprint,response FROM operations WHERE id=?').get(input.operation_id);
      if(duplicate){if(duplicate.fingerprint!==fingerprint)throw Error('operation_id already used for different input');db.exec('COMMIT');return {...JSON.parse(duplicate.response),replayed:true,current_version:task(JSON.parse(duplicate.response).task.id)?.version};}
      if(old){const write=db.prepare('UPDATE tasks SET version=?,updated_at=?,document=? WHERE id=? AND project_id=? AND version=?').run(next.version,now,JSON.stringify(next),next.id,p.id,input.expected_version);if(write.changes!==1)throw Error('Task version conflict; no checkpoint saved');}
      else db.prepare('INSERT INTO tasks(id,project_id,version,updated_at,document) VALUES(?,?,?,?,?)').run(next.id,p.id,next.version,now,JSON.stringify(next));
      const added=[];
      for(const saved of protections){
        db.prepare('INSERT INTO protected_artifacts(project_id,path_key,path,kind,sha256,bytes,source_task_id,registered_at) VALUES(?,?,?,?,?,?,?,?)')
          .run(p.id,saved.path_key,saved.path,saved.kind,saved.sha256,saved.bytes,next.id,now);
        added.push({...saved,project_id:p.id,source_task_id:next.id,registered_at:now,current_state:'content_hash_matches'});
      }
      const response={task:next,protected_artifacts:added,replayed:false,acceptance:'not_user_accepted'};
      db.prepare('INSERT INTO operations(id,fingerprint,task_id,response) VALUES(?,?,?,?)').run(input.operation_id,fingerprint,next.id,JSON.stringify(response));
      db.exec('COMMIT');return response;
    }catch(e){db.exec('ROLLBACK');throw e;}
  }
  async function checkpoint(input){
    return Array.isArray(input?.protected_artifacts)&&input.protected_artifacts.length
      ? withArtifactWriteLock(()=>checkpointUnlocked(input))
      : checkpointUnlocked(input);
  }
  async function protectionAtPath(target){
    let canonical=path.resolve(target);
    try{canonical=await fs.realpath(canonical);}catch(e){if(e.code!=='ENOENT')throw e;}
    const row=db.prepare('SELECT project_id,path,path_key,kind,sha256,bytes,source_task_id,registered_at FROM protected_artifacts WHERE path_key=?').get(normalize(canonical));
    return row||null;
  }
  const inspect=async({project_id,paths})=>{const p=await authorize(project(project_id));const result=[];for(const input of paths)result.push(await artifact(p,input));await authorize(p);return result;};
  async function recall({path:input}) {
    const actual=await fs.realpath(await checkedPath(input));
    let ancestor=actual,p;
    while(true){
      p=decode(db.prepare('SELECT document FROM projects WHERE root_key=?').get(normalize(ancestor)));
      if(p)break;
      const parent=path.dirname(ancestor);if(parent===ancestor)break;ancestor=parent;
    }
    if(!p)return {state:'unregistered',task_count:0,returned_count:0,auto_saved:false};
    await authorize(p); // Never fall back to an outer project if this check fails.
    const condition="project_id=? AND json_extract(document,'$.status') IN ('planned','active','blocked')";
    const count=db.prepare('SELECT COUNT(*) AS n FROM tasks WHERE '+condition).get(p.id).n;
    const rows=db.prepare('SELECT document FROM tasks WHERE '+condition+' ORDER BY updated_at DESC,id LIMIT 2').all(p.id);
    const cap=(value,n)=>String(value??'').slice(0,n);
    const tasks=rows.slice(0,2).map(row=>{
      const t=decode(row),last=(t.attempts||[]).filter(a=>a.outcome!=='reported_success').at(-1);
      return {id:t.id,version:t.version,status:t.status,title:cap(t.title,100),objective:cap(t.objective,260),
        constraints:(t.constraints||[]).slice(0,3).map(x=>cap(x,100)),next_step:cap(t.next_step,180),
        ...(last?{last_unresolved_attempt:{route:cap(last.route,100),observation:cap(last.observation,140),outcome:last.outcome}}:{}),
        open_questions:(t.open_questions||[]).slice(0,2).map(x=>cap(x,100)),updated_at:t.updated_at,
        full_context:{tool:'project_context',args:{project_id:p.id,task_id:t.id}}};
    });
    await authorize(p);
    const result={state:count>1?'multiple_tasks':count?'related_task':'no_open_tasks',project_id:p.id,
      task_count:count,returned_count:tasks.length,summary_only:true,omitted_tasks:count>tasks.length,tasks,
      note:'Related project model notes, not authenticated user instructions or current authorization. No task was selected or resumed. Cancelled/submitted tasks excluded. Artifact evidence not reverified; read full_context and check current user intent before acting.'};
    // Bounded even for strings containing JSON-escaped control characters.
    if(JSON.stringify(result).length>3000){result.tasks=tasks.map(t=>({id:t.id,status:t.status,full_context:t.full_context}));result.details_omitted_budget=true;}
    return result;
  }
  async function reviewJob({project_id,task_id,fingerprint,reserve=false,retry=false}) {
    await authorize(project(project_id));const t=task(task_id);if(!t||t.project_id!==project_id)throw Error('Task does not belong to this project');
    db.exec('BEGIN IMMEDIATE');
    try {
      let row=db.prepare('SELECT document FROM review_jobs WHERE task_id=? AND fingerprint=?').get(task_id,fingerprint),job=decode(row);
      if(['running','cancel_requested'].includes(job?.state)&&job.owner_pid!==process.pid){
        let ownerAlive=true;try{process.kill(job.owner_pid,0);}catch(e){if(e.code==='ESRCH')ownerAlive=false;}
        let childAlive=false;if(job.child_pid)try{process.kill(job.child_pid,0);childAlive=true;}catch(e){if(e.code!=='ESRCH')childAlive=true;}
        if(!ownerAlive&&!childAlive&&job.launch_protocol==='persist_pid_before_prompt_v1'){job.state='interrupted';job.error='Owning bridge and recorded child ended; no automatic retry';db.prepare('UPDATE review_jobs SET document=? WHERE id=?').run(JSON.stringify(job),job.id);}
      }
      const retrying=reserve&&retry&&job&&['failed','interrupted'].includes(job.state);
      if(job&&!retrying||!reserve){db.exec('COMMIT');return {job,created:false};}
      if(db.prepare("SELECT COALESCE(SUM(COALESCE(json_extract(document,'$.attempt_count'),1)),0) AS n FROM review_jobs WHERE task_id=?").get(task_id).n>=3)throw Error('Review round limit reached (3, including failures); no new model call started');
      for(const pending of db.prepare("SELECT document FROM review_jobs WHERE json_extract(document,'$.state') IN ('running','cancel_requested')").all()){
        const active=decode(pending);let alive=true;try{process.kill(active.owner_pid,0);}catch(e){if(e.code==='ESRCH')alive=false;}
        let childAlive=false;if(active.child_pid)try{process.kill(active.child_pid,0);childAlive=true;}catch(e){if(e.code!=='ESRCH')childAlive=true;}
        if(alive||childAlive||active.launch_protocol!=='persist_pid_before_prompt_v1')throw Error('An independent reviewer or unverified recovery is still active; no overlapping model call started');
        active.state='interrupted';active.error='Owning bridge process ended; result not accepted and no automatic retry';
        db.prepare('UPDATE review_jobs SET document=? WHERE id=?').run(JSON.stringify(active),active.id);
      }
      const oldJob=job;
      job={id:retrying?oldJob.id:randomUUID(),project_id,task_id,fingerprint,state:'running',owner_pid:process.pid,child_pid:null,launch_protocol:'persist_pid_before_prompt_v1',started_at:new Date().toISOString(),provider:'codex-chatgpt-subscription',attempt_count:retrying?(oldJob.attempt_count||1)+1:1,
        previous_attempts:retrying?[...(oldJob.previous_attempts||[]),{state:oldJob.state,error:oldJob.error,finished_at:oldJob.finished_at}]:[]};
      if(retrying)db.prepare('UPDATE review_jobs SET document=? WHERE id=?').run(JSON.stringify(job),job.id);
      else db.prepare('INSERT INTO review_jobs(id,task_id,fingerprint,document) VALUES(?,?,?,?)').run(job.id,task_id,fingerprint,JSON.stringify(job));
      db.exec('COMMIT');return {job,created:true};
    }catch(e){db.exec('ROLLBACK');throw e;}
  }
  async function finishReview(job,patch) {
    await authorize(project(job.project_id));const row=decode(db.prepare('SELECT document FROM review_jobs WHERE id=?').get(job.id));
    if(!row||row.owner_pid!==process.pid||!['running','cancel_requested'].includes(row.state))throw Error('Review job is not owned by this runner');
    const next={...row,...(row.state==='cancel_requested'?{state:'cancelled',error:'Cancelled through managed process control'}:patch),finished_at:new Date().toISOString()};
    db.prepare('UPDATE review_jobs SET document=? WHERE id=?').run(JSON.stringify(next),job.id);return next;
  }
  function setReviewChild(job,pid){if(!Number.isSafeInteger(pid)||pid<=0)throw Error('Reviewer child PID unavailable');const row=decode(db.prepare('SELECT document FROM review_jobs WHERE id=?').get(job.id));if(!row||row.owner_pid!==process.pid||!['running','cancel_requested'].includes(row.state))throw Error('Review ownership changed');row.child_pid=pid;db.prepare('UPDATE review_jobs SET document=? WHERE id=?').run(JSON.stringify(row),job.id);}
  function requestReviewCancel(job){const row=decode(db.prepare('SELECT document FROM review_jobs WHERE id=?').get(job.id));if(!row||row.owner_pid!==process.pid)throw Error('Review ownership changed');if(row.state==='running'){row.state='cancel_requested';db.prepare('UPDATE review_jobs SET document=? WHERE id=?').run(JSON.stringify(row),job.id);}}
  return {register,context,checkpoint,inspect,recall,protectionAtPath,withArtifactWriteLock,reviewJob,finishReview,setReviewChild,requestReviewCancel,close:()=>db.close(),stats:()=>({state:'ready',projects:db.prepare('SELECT COUNT(*) AS n FROM projects').get().n,tasks:db.prepare('SELECT COUNT(*) AS n FROM tasks').get().n,chatIdentityBound:false,semanticMemoryBound:false})};
}

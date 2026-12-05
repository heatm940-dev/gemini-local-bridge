import fs from 'node:fs/promises';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import MiniSearch from '../vendor/minisearch/minisearch.mjs';

const MAX_FILES=10000,MAX_DIRS=1000,MAX_BYTES=24*1024*1024;
const SKIP=new Set(['.git','node_modules','.venv','venv','__pycache__','.cache','tool-results']);
const normalized=p=>process.platform==='win32'?p.toLowerCase():p;
const inside=(root,p)=>{const r=path.relative(root,p);return r===''||(!path.isAbsolute(r)&&r!=='..'&&!r.startsWith('..'+path.sep));};
const relativeFile=p=>typeof p==='string'&&p.length>0&&p.length<=4096&&!path.isAbsolute(p)&&!/^[a-z]:/i.test(p)&&!p.split(/[\\/]/).includes('..');
const segmenter=new Intl.Segmenter('zh',{granularity:'word'});
const tokenize=text=>[...segmenter.segment(String(text).replace(/[_./\\-]+/g,' '))].filter(s=>s.isWordLike).map(s=>s.segment.toLowerCase());
const options={fields:['name','path','extension'],storeFields:['path','name','extension','bytes','mtime_ms'],tokenize,
  searchOptions:{prefix:true,combineWith:'AND',boost:{name:3,extension:2}}};
const engine=docs=>{const index=new MiniSearch(options);index.addAll(docs);return index;};

export async function createFileIndex({privateDir,projects,checkedPath}) {
  const indexDir=path.join(privateDir,'file-index'),cache=new Map(),building=new Set();
  const remember=(id,value)=>{cache.delete(id);cache.set(id,value);if(cache.size>8)cache.delete(cache.keys().next().value);return value;};
  async function guardDirectory(dir,create=false){
    if(create)await fs.mkdir(dir,{recursive:true});
    const s=await fs.lstat(dir);
    if(s.isSymbolicLink()||!s.isDirectory()||normalized(await fs.realpath(dir))!==normalized(path.resolve(dir)))throw Error('Redirected index directory refused');
  }
  async function guardFile(file,missingOkay=false){try{
    const s=await fs.lstat(file);
    if(s.isSymbolicLink()||s.nlink>1||!s.isFile()||normalized(await fs.realpath(file))!==normalized(path.resolve(file)))throw Error('Linked index file refused');
    if(s.size>MAX_BYTES)throw Error('Index exceeds 24 MiB');return s;
  }catch(e){if(missingOkay&&e.code==='ENOENT')return null;throw e;}}
  async function storage(){await guardDirectory(privateDir);await guardDirectory(indexDir,true);}
  async function projectAt(input){const c=await projects.context({path:input});if(!c.project)return null;return c.project;}
  async function scan(p){
    const documents=[],queue=[p.root],coverage={truncated:false,visited_directories:0,skipped_links:0,excluded_directories:0,unreadable:0};
    while(queue.length){
      if(coverage.visited_directories>=MAX_DIRS){coverage.truncated=true;break;}
      const dir=queue.shift();
      try{
        const real=await fs.realpath(await checkedPath(dir));if(!inside(p.root,real))throw Error('Directory escaped project');
        coverage.visited_directories++;
        const handle=await fs.opendir(real);
        for await(const entry of handle){
          if(entry.isSymbolicLink()){coverage.skipped_links++;continue;}
          const full=path.join(real,entry.name);
          if(entry.isDirectory()){if(SKIP.has(entry.name)||normalized(path.resolve(full))===normalized(path.resolve(privateDir))){coverage.excluded_directories++;continue;}
            if(queue.length+coverage.visited_directories>=MAX_DIRS){coverage.truncated=true;continue;}queue.push(full);continue;}
          if(!entry.isFile())continue;
          if(documents.length>=MAX_FILES){coverage.truncated=true;return {documents,coverage};}
          try{const s=await fs.lstat(full);if(!s.isFile()||s.nlink!==1||s.isSymbolicLink()){coverage.skipped_links++;continue;}
            const rel=path.relative(p.root,full);if(!relativeFile(rel))throw Error('Unsupported relative path');
            documents.push({id:rel,path:rel,name:entry.name,extension:path.extname(entry.name).slice(1).toLowerCase(),bytes:s.size,mtime_ms:s.mtimeMs});
          }catch{coverage.unreadable++;}
        }
      }catch(e){if(dir===p.root)throw Error('Could not read project root; previous index retained');coverage.unreadable++;}
    }
    return {documents,coverage};
  }
  async function build({path:input='.',title}){
    const started=performance.now();
    const p=(await projects.register({path:input,title:title||'Indexed project'})).project;
    if(building.has(p.id))throw Error('This project index is already being built; no duplicate scan started');
    building.add(p.id);let temp;
    try{
      await storage();const {documents,coverage}=await scan(p);
      await projects.context({project_id:p.id});
      const data={schema_version:1,project_id:p.id,root:p.root,built_at:new Date().toISOString(),coverage,documents};
      const json=JSON.stringify(data);if(Buffer.byteLength(json)>MAX_BYTES)throw Error('Index exceeds 24 MiB; previous snapshot retained');
      const index=engine(documents),file=path.join(indexDir,p.id+'.json');await guardFile(file,true);
      temp=path.join(indexDir,p.id+'.'+randomUUID()+'.tmp');await fs.writeFile(temp,json,{flag:'wx'});
      await storage();await projects.context({project_id:p.id});await guardFile(file,true);await fs.rename(temp,file);temp=null;
      const stat=await guardFile(file);remember(p.id,{data,index,stamp:stat.mtimeMs+':'+stat.size});
      return {project_id:p.id,root:p.root,indexed_files:documents.length,built_at:data.built_at,coverage,elapsed_ms:Math.round(performance.now()-started),
        engine:'MiniSearch 7.2.0',scope:'File names, paths, extensions and saved metadata only; no file content or semantic understanding.'};
    }finally{building.delete(p.id);if(temp)await fs.unlink(temp).catch(()=>{});}
  }
  async function load(p){
    await guardDirectory(privateDir);try{await guardDirectory(indexDir);}catch(e){if(e.code==='ENOENT')return null;throw e;}
    const file=path.join(indexDir,p.id+'.json'),s=await guardFile(file,true);if(!s)return null;
    const stamp=s.mtimeMs+':'+s.size;if(cache.get(p.id)?.stamp===stamp)return remember(p.id,cache.get(p.id));
    const handle=await fs.open(file,'r');let data;
    try{const before=await handle.stat();if(before.size>MAX_BYTES)throw Error('Index exceeds 24 MiB');
      const buffer=Buffer.alloc(before.size+1);let n=0;
      while(n<buffer.length){const r=await handle.read(buffer,n,buffer.length-n,n);if(!r.bytesRead)break;n+=r.bytesRead;}
      const after=await handle.stat();if(n!==before.size||before.size!==after.size||before.mtimeMs!==after.mtimeMs)throw Error('Index changed while loading');
      data=JSON.parse(buffer.subarray(0,n).toString('utf8'));
    }finally{await handle.close();}
    if(data.schema_version!==1||data.project_id!==p.id||typeof data.root!=='string'||normalized(data.root)!==normalized(p.root)||!Array.isArray(data.documents)||data.documents.length>MAX_FILES||typeof data.built_at!=='string'||!Number.isFinite(Date.parse(data.built_at))||typeof data.coverage?.truncated!=='boolean')throw Error('Invalid or mismatched project index');
    const ids=new Set();for(const d of data.documents){if(!relativeFile(d.path)||d.id!==d.path||ids.has(d.id)||typeof d.name!=='string'||typeof d.extension!=='string'||!Number.isFinite(d.bytes)||d.bytes<0||!Number.isFinite(d.mtime_ms))throw Error('Invalid index document');ids.add(d.id);}
    return remember(p.id,{data,index:engine(data.documents),stamp});
  }
  async function find({path:input='.',query='',extension,limit=8,verify_sha256=false}){
    const started=performance.now(),p=await projectAt(input);
    if(!p)return {index_state:'not_registered',matches:[],next_action:'Call file_index with this authorized project path first; no project was created by this read.'};
    const loaded=await load(p);if(!loaded)return {index_state:'not_built',project_id:p.id,matches:[],next_action:'Call file_index; finding files never silently rebuilds the index.'};
    const ext=extension?.replace(/^\./,'').toLowerCase();
    let hits=query.trim()?loaded.index.search(query).map(r=>({...r,score:Math.round(r.score*1000)/1000})):loaded.data.documents;
    if(ext)hits=hits.filter(d=>d.extension===ext);
    if(!query.trim())hits=[...hits].sort((a,b)=>b.mtime_ms-a.mtime_ms);
    const total=hits.length,matches=[];
    for(const hit of hits.slice(0,limit)){
      const record={path:hit.path,local_path:path.join(p.root,hit.path),indexed_bytes:hit.bytes,indexed_mtime_ms:hit.mtime_ms,...(hit.score===undefined?{}:{score:hit.score})};
      try{
        if(!relativeFile(hit.path))throw Error('Invalid relative index path');
        const real=await fs.realpath(await checkedPath(record.local_path));if(!inside(p.root,real))throw Error('File now escapes indexed project');
        const current=await fs.stat(real);if(!current.isFile())throw Error('Target is no longer a file');
        Object.assign(record,{current_bytes:current.size,current_mtime_ms:current.mtimeMs,
          state:current.size===hit.bytes&&current.mtimeMs===hit.mtime_ms?'metadata_unchanged_content_unverified':'changed'});
        if(verify_sha256){const [evidence]=await projects.inspect({project_id:p.id,paths:[hit.path]});
          Object.assign(record,{current_bytes:evidence.bytes,current_mtime_ms:evidence.mtime_ms,state:evidence.bytes===hit.bytes&&evidence.mtime_ms===hit.mtime_ms?'metadata_unchanged_content_unverified':'changed',current_sha256:evidence.sha256,hash_verification:evidence.verification});
          record.content_comparison='No indexed content hash; current hash is not proof of unchanged content.';}
      }catch(e){record.state=e.code==='ENOENT'?'missing':'unverified';record.error=e.code==='ENOENT'?'File no longer exists':e.message;}
      matches.push(record);
    }
    await projects.context({project_id:p.id});
    const refreshRecommended = total === 0 || matches.some(match => match.state === 'missing' || match.state === 'changed');
    return {index_state:'ready', refresh_recommended:refreshRecommended,
      ...(refreshRecommended ? {next_action:'Call file_index on the authorized project root to refresh names and paths, then repeat file_find. A new or renamed file may be absent from this snapshot.'} : {}),project_id:p.id,root:p.root,built_at:loaded.data.built_at,indexed_files:loaded.data.documents.length,coverage:loaded.data.coverage,
      query,total_index_matches:total,matches,elapsed_ms:Math.round(performance.now()-started),
      limits:'Only this saved index was searched. New files and unvisited/excluded paths are unknown; no match does not prove absence. Metadata equality does not verify content. Refresh with file_index when needed.'};
  }
  return {build,find};
}

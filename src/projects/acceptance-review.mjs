import path from 'node:path';
import {createHash} from 'node:crypto';
import {z} from 'zod';

export const acceptanceCriteria=z.array(z.object({id:z.string().min(1).max(60),requirement:z.string().min(1).max(400),kind:z.enum(['technical','visual'])}).strict()).max(12);
export const criterionReviews=z.array(z.object({criterion_id:z.string().min(1).max(60),verdict:z.enum(['pass','fail','unknown']),
  observation:z.string().trim().min(1).max(500),next_action:z.string().trim().max(400).default(''),
  evidence:z.array(z.string().min(1).max(1024)).min(1).max(2)}).strict()
  .refine(r=>r.verdict==='pass'||r.next_action.length>0,{message:'Failed/unknown review requires next_action'})).max(12);
const key=p=>process.platform==='win32'?path.normalize(p).toLowerCase():path.normalize(p);
const fingerprint=c=>createHash('sha256').update(JSON.stringify([c.id,c.requirement,c.kind])).digest('hex');

export function bindAcceptance(input,old,artifacts) {
  const criteria=input.acceptance_criteria===undefined?(old?.acceptance_criteria||[]):acceptanceCriteria.parse(input.acceptance_criteria);
  if(new Set(criteria.map(c=>c.id)).size!==criteria.length)throw Error('Duplicate acceptance criterion ID');
  if(input.criterion_reviews===undefined)return {acceptance_criteria:criteria,criterion_reviews:old?.criterion_reviews||[]};
  const reviews=criterionReviews.parse(input.criterion_reviews);
  if(new Set(reviews.map(r=>r.criterion_id)).size!==reviews.length)throw Error('Duplicate criterion review');
  return {acceptance_criteria:criteria,criterion_reviews:reviews.map(r=>{
    const c=criteria.find(c=>c.id===r.criterion_id);if(!c)throw Error('Review references unknown acceptance criterion');
    return {...r,criterion_fingerprint:fingerprint(c),note_source:'model_recorded_not_independent_review',recorded_at:new Date().toISOString(),
      evidence:r.evidence.map(ref=>{
        if(path.isAbsolute(ref)||/^[a-z]:/i.test(ref))throw Error('Review evidence must be project-relative and listed in artifacts');
        const a=artifacts.find(a=>key(a.path)===key(ref));if(!a)throw Error('Review evidence must be listed in current artifacts');
        return {...a};
      })};
  })};
}

// Checks linkage/completeness only; it cannot grade design or authenticate evaluators.
export function assessAcceptance(task,artifacts) {
  const criteria=task.acceptance_criteria||[],reviews=task.criterion_reviews||[];
  const items=criteria.map(c=>{
    const r=reviews.find(r=>r.criterion_id===c.id);
    if(!r)return {...c,state:'unreviewed',next_action:'Inspect actual output against this requirement and record observation/evidence.'};
    const evidence=r.evidence.map(saved=>{
      const now=artifacts.find(a=>key(a.path)===key(saved.path));
      const state=!now?'retired':!saved.sha256?'metadata_only_unverified':now.current_state!=='content_hash_matches'?now.current_state:
        now.sha256===saved.sha256?'content_hash_matches':'changed_since_review';
      return {path:saved.path,reviewed_sha256:saved.sha256,current_state:state};
    });
    const stale=r.criterion_fingerprint!==fingerprint(c)||evidence.some(e=>e.current_state!=='content_hash_matches');
    return {...c,state:stale?'stale_review':r.verdict==='pass'?'model_reported_pass':r.verdict==='fail'?'failed':'unknown',
      observation:r.observation,next_action:stale?'Review current requirement/artifact again; old conclusions do not transfer.':r.next_action,evidence,
      reviewer_source:'model_recorded_not_independent_review',recorded_at:r.recorded_at};
  });
  const state=!items.length?'criteria_missing':items.some(i=>i.state==='stale_review')?'evidence_stale':items.some(i=>i.state==='failed')?'rework_required':
    items.some(i=>i.state!=='model_reported_pass')?'review_required':'model_review_complete';
  return {state,criteria_count:items.length,items,quality:'not_independently_assessed',acceptance:'not_user_accepted',
    next_action:state==='model_review_complete'?'Present bounded model findings for independent/user evaluation where needed.':
      state==='criteria_missing'?'Map actual user requirements to explicit criteria before completion claims.':'Resolve listed gaps, continue authorized corrections, and recheck affected evidence.',
    method:{tool:'read_file',args:{path:'skill://verification-before-completion'}},
    limitation:'Checks self-reported review linkage only. Script-written PASS, image delivery, matching hash and exitCode 0 are not independent quality verdicts or permission grants.'};
}

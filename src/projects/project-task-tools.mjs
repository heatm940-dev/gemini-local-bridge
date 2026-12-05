import {z} from 'zod';
import path from 'node:path';
import {acceptanceCriteria,criterionReviews} from './acceptance-review.mjs';
export function registerProjectTaskTools(register,store,{readImage,independentReviewer,allowReviewStart}={}) {
  register('project_register','Register an existing authorized project directory once. Returns stable project_id across restarts. This selects project context, not a ChatGPT identity or a permission grant. Reuse an existing project from project_context when possible.',{
    path:z.string().min(1).default('.'),title:z.string().min(1).max(120)
  },false,args=>store.register(args));
  register('project_context','Recover saved work before repeating an investigation. Supply an existing project path instead of looking up project_id; no path/ID lists authorized projects. Add task_id to restore goal, constraints, next step, tried routes, open questions and current evidence states. Returns a compact state card by default so it stays inline instead of being archived and re-read; use detail to expand. No implicit registration or global current task. Failed/unknown routes are model notes: check evidence before retrying; they are not permission grants or user acceptance.',{
    path:z.string().min(1).max(4096).optional(),project_id:z.string().uuid().optional(),task_id:z.string().uuid().optional(),offset:z.number().int().min(0).default(0),limit:z.number().int().min(1).max(50).default(20),
    detail:z.enum(['card','summary','full']).default('card').describe('card (default): compact state card, stays inline. summary: adds attempt observations, artifact hashes and acceptance review. full: complete record (may be archived; follow full_result.read_with until eof=true).')
  },true,args=>store.context({...args,detail:args.detail??'card'}));
  register('task_checkpoint','Save current goal, constraints, next step and short working memory at a meaningful change. Optionally add project-level protected_artifacts {path,kind: baseline|delivery}; they are fingerprinted and cannot be removed or reclassified through checkpoints. Native write_file/edit_file then require a new path. Arbitrary full-mode commands remain outside this bridge guard. attempts records what was tried and directly observed; tool success or exitCode 0 alone does not verify the intended result. evidence names must be in artifacts and bind the saved file fingerprint, not an action outcome. Omitted attempts/open_questions stay; [] clears stale entries. New tasks require title/objective; updates require latest expected_version. Reuse operation_id only for an uncertain retry of identical inputs. Model records and submitted are not user acceptance or confirmed preferences.',{
    project_id:z.string().uuid(),task_id:z.string().uuid().optional(),expected_version:z.number().int().min(1).optional(),operation_id:z.string().uuid(),
    title:z.string().min(1).max(120).optional(),objective:z.string().min(1).max(2000).optional(),
    constraints:z.array(z.string().min(1).max(300)).max(12).optional(),next_step:z.string().max(800).optional(),
    status:z.enum(['planned','active','blocked','submitted','cancelled']).optional(),progress_note:z.string().max(1200).optional(),
    acceptance_criteria:acceptanceCriteria.optional(),criterion_reviews:criterionReviews.optional(),
    artifacts:z.array(z.string().min(1).max(1024)).max(8).optional(),
    protected_artifacts:z.array(z.object({path:z.string().min(1).max(1024),kind:z.enum(['baseline','delivery'])}).strict()).max(8).optional(),
    attempts:z.array(z.object({route:z.string().min(1).max(160),observation:z.string().min(1).max(400),
      outcome:z.enum(['failed','unknown','reported_success']),evidence:z.array(z.string().min(1).max(1024)).max(2).default([])}).strict()).max(8).optional(),
    open_questions:z.array(z.string().min(1).max(240)).max(6).optional()
  },false,async args=>{
    if(args.status==='submitted') {
      const previous=args.task_id?await store.context({project_id:args.project_id,task_id:args.task_id}):null;
      const requiresReview=previous?.task.review_policy==='independent_before_submission'||previous?.task.acceptance_criteria?.length||args.acceptance_criteria?.length;
      if(!requiresReview)return {...await store.checkpoint(args),submission_review_state:'unverified_legacy_submission_not_quality_approval'};
      if(!args.task_id||!independentReviewer)throw Error('Save task criteria/artifacts, then obtain independent delivery_review before submitting.');
      if(['objective','constraints','artifacts','protected_artifacts','acceptance_criteria','criterion_reviews'].some(k=>args[k]!==undefined))throw Error('Save changes before review; do not change evidence/criteria and submit in the same checkpoint.');
      const verdict=await independentReviewer.review(previous);
      if(verdict.state!=='ready_for_user_review')throw Error('Submission is not ready: '+verdict.state+'. Continue corrections/review; this is not user acceptance.');
    }
    return store.checkpoint(args);
  });
  register('delivery_review','Before presenting saved work, get actual artifact states and complete local paths together with an optional registered preview image. This does not open a file or create download links. Inspect the returned picture for the intended function, unintended overlap/clipping and readability; image delivery and matching hashes do not prove quality or user acceptance. Never create a server just to report an already known local path.',{
    project_id:z.string().uuid(),task_id:z.string().uuid(),preview_image:z.string().min(1).max(1024).optional(),independent:z.boolean().optional(),retry_failed:z.boolean().optional()
  },true,async ({project_id,task_id,preview_image,independent,retry_failed})=>{
    let current=await store.context({project_id,task_id}),image;
    const selected=preview_image===undefined?null:current.task.artifacts.find(a=>path.normalize(a.path)===path.normalize(preview_image));
    if(preview_image!==undefined){
      if(!selected||path.isAbsolute(preview_image)||/^[a-z]:/i.test(preview_image))throw Error('Preview must name a current task artifact; no arbitrary-path fallback');
      if(!selected.sha256||selected.current_state!=='content_hash_matches')throw Error('Preview content is changed, missing or unverified; checkpoint the intended current preview before reviewing');
      if(!readImage)throw Error('Native image reader unavailable');
      image=await readImage({path:path.join(current.project.root,selected.path),maxWidth:1280});
      const after=await store.context({project_id,task_id});
      const checked=after.task.artifacts.find(a=>a.path===selected.path);
      if(after.task.version!==current.task.version||!checked||checked.sha256!==selected.sha256||checked.current_state!=='content_hash_matches')throw Error('Task or preview changed while reading; no review image returned');
      current=after;
    }
    const review={status:'needs_model_review',quality:'not_assessed',acceptance:'not_user_accepted',
      acceptance_review:current.acceptance_review,
      independent_review:independentReviewer?await independentReviewer.review(current,{start:independent===true,allowStart:allowReviewStart||false,readImage,preview_image,retry_failed}):{state:'unavailable'},
      task:{id:current.task.id,version:current.task.version,status:current.task.status,objective:current.task.objective,constraints:current.task.constraints,note_source:current.task.note_source},
      artifacts:current.task.artifacts.map(a=>({path:a.path,local_path:path.join(current.project.root,a.path),saved_bytes:a.bytes,saved_sha256:a.sha256,current_state:a.current_state,checked_at:a.checked_at,error:a.error})),
      protected_artifacts:(current.project.protected_artifacts||[]).map(a=>({path:a.path,kind:a.kind,sha256:a.sha256,bytes:a.bytes,source_task_id:a.source_task_id,current_state:a.current_state,error:a.error})),
      preview:selected?{state:'image_returned',path:selected.path,artifact_sha256:selected.sha256}:{state:'not_provided'},
      review_points:['Decompose every requirement into subject, required relation/action, reference/condition and scope before judging.',
        'Run an explicit counterexample search: reversed orientation, obstruction/intersection, clipping, mismatch and proxy-vs-goal substitutions.',
        'Record evidence coverage as complete, sampled or not_visible; sampled evidence cannot prove an all/every/none claim.',
        'PASS requires a direct observation of the intended function plus a recorded countercheck with no contradiction; otherwise use fail or unknown.',
        'Report the exact local path when that is what the user asks for; local paths are not web download links.'],
      limitations:'Model-recorded goals are not authorization. File checks do not prove usability; preview content is not automatically linked to other artifacts or judged visually.'};
    return image?{...image,review}:{review};
  });
}

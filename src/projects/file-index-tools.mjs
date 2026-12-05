import {z} from 'zod';
import path from 'node:path';
export function registerFileIndexTools(register,index,{getOperationContext,checkedPath}={}){
  const projectArgs = async args => {
    const scope = getOperationContext?.();
    if (!scope?.projectRoot) return args;
    const target = await checkedPath(args.path || '.');
    const root = path.resolve(scope.projectRoot);
    const resolved = path.resolve(target);
    const same = process.platform === 'win32' ? root.toLowerCase() === resolved.toLowerCase() : root === resolved;
    if (!same) throw new Error('file_index/file_find use the task_context project root; nested paths cannot register another project.');
    return { ...args, path: scope.projectRoot };
  };
  register('file_index','Build or explicitly refresh an authorized project file-name/path/type index using local MiniSearch. Registers this project if needed. Skips links and dependency/cache directories; reports truncation and unreadable coverage. Does not read file contents, modify project files, start a watcher or call a model.',{
    path:z.string().min(1).max(4096).default('.'),title:z.string().min(1).max(120).optional()
  },false,async args=>index.build(await projectArgs(args)));
  register('file_find','Find indexed files in one project and check current paths, sizes and modification times in the same call. query searches names/paths/types; omit it with extension to list recently indexed files of that type. Never rescans silently. New files remain unknown until file_index refreshes. Metadata equality is not content verification; optional SHA hashes only current files up to 8 MiB, with no indexed hash comparison.',{
    path:z.string().min(1).max(4096).default('.'),query:z.string().max(240).default(''),extension:z.string().regex(/^\.?[a-zA-Z0-9]{1,16}$/).optional(),
    limit:z.number().int().min(1).max(20).default(8),verify_sha256:z.boolean().default(false)
  },true,async args=>index.find(await projectArgs(args)));
}

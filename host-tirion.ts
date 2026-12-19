import { execFile } from 'node:child_process';
import { lstat, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { promisify } from 'node:util';

export type ApprovedTarget = {repository:string;project:string;sha:string};
type ChatGPTAuth = {id:string;home:string} | {file:string};
export type HostTirion = {binary:string;model:string;auth:ChatGPTAuth};

export function selectHostTirion(env:NodeJS.ProcessEnv,target?:ApprovedTarget,platform=process.platform):HostTirion|undefined {
  const mode=env.NIGHTOPS_MODEL_WORKER ?? 'docker';
  if(mode==='docker') return undefined;
  if(mode!=='macos-chatgpt' || platform!=='darwin' || !target ||
      !/^[\w.-]+\/[\w.-]+$/.test(target.repository) || !/^[\w.:-]+$/.test(target.project) || !/^[a-f0-9]{40}$/.test(target.sha) ||
      target.repository!==env.NIGHTOPS_GITHUB_REPO || target.project!==env.SONAR_PROJECT_KEY ||
      env.NIGHTOPS_HOST_APPROVED_TARGET!==`${target.repository} ${target.project} ${target.sha}`) {
    throw Error('Host Tirion requires macOS and an exact approved demo repository, project and base SHA');
  }
  const binary=env.NIGHTOPS_HOST_TIRION_BIN, model=env.NIGHTOPS_CHATGPT_MODEL;
  const id=env.NIGHTOPS_CHATGPT_ACCOUNT_ID, file=env.NIGHTOPS_CHATGPT_AUTH_FILE;
  const home=env.NIGHTOPS_CHATGPT_TIRION_HOME ?? join(homedir(),'.tirion');
  const absolute=(p:string|undefined):p is string=>!!p && isAbsolute(p) && !/[\x00-\x1f\x7f]/.test(p);
  if (!absolute(binary) || !model || /[^a-zA-Z0-9._-]/.test(model) || model.length>100 ||
      Boolean(id)===Boolean(file) || (id && (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(id) || /\s/.test(id) || !absolute(home))) ||
      (file && !absolute(file))) throw Error('Invalid host Tirion ChatGPT configuration');
  return {binary,model,auth:id?{id,home}:{file:file!}};
}

function within(parent:string,path:string) {
  const rel=relative(parent,path);
  return rel!=='..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

const exec=promisify(execFile);
export type HostProcess=(binary:string,args:string[],cwd:string,env:NodeJS.ProcessEnv)=>Promise<string>;
const execute:HostProcess=async(binary,args,cwd,env)=>{
  const proc=exec(binary,args,{cwd,env,encoding:'utf8',timeout:100_000,killSignal:'SIGKILL',maxBuffer:1024*1024});
  proc.child.stdin?.end();
  return (await proc).stdout;
};

// Native inference is deliberately separate from the checkout and Docker validator.
// Node never reads/copies account tokens; only the trusted Tirion binary resolves them.
export async function runHostTirion(settings:HostTirion, args:string[], forbiddenRoots:string[], launch:HostProcess=execute) {
  try {
    const safePath=async(path:string)=>{
      const canonical=await realpath(path);
      if (forbiddenRoots.some(root=>within(root,canonical))) throw Error('Path is within repair data');
      return canonical;
    };
    const binary=await safePath(settings.binary), executable=await lstat(binary);
    if(!executable.isFile() || !(executable.mode&0o111) || (executable.mode&0o022) ||
      (executable.uid!==0 && executable.uid!==process.getuid?.())) throw Error('Untrusted Tirion executable');
    const base=await safePath(tmpdir());
    for(let dir=base;;dir=dirname(dir)) {
      for(const entry of ['.git','tirion-settings.toml']) {
        const exists=await lstat(join(dir,entry)).catch(error=>{
          if((error as NodeJS.ErrnoException).code!=='ENOENT') throw error;
          return undefined;
        });
        if(exists) throw Error('Unsafe temporary workspace ancestry');
      }
      if(dir===dirname(dir)) break;
    }
    const temp=await mkdtemp(join(base,'nightops-chatgpt-'));
    try {
      const cwd=join(temp,'empty'), home=join(temp,'home'), tirionHome=join(temp,'tirion');
      const config=join(tirionHome,'config');
      await mkdir(cwd,{mode:0o700});await mkdir(home,{mode:0o700});await mkdir(config,{recursive:true,mode:0o700});
      let auth:string;
      if('id' in settings.auth) {
        const accounts=await safePath(join(settings.auth.home,'auth','accounts'));
        const stat=await lstat(accounts);
        if(!stat.isDirectory() || (stat.mode&0o022) || stat.uid!==process.getuid?.()) throw Error('Untrusted Tirion account store');
        await mkdir(join(tirionHome,'auth'),{mode:0o700});
        await symlink(accounts,join(tirionHome,'auth','accounts'),'dir');
        auth=`source = "oauth", scope = "user", id = ${JSON.stringify(settings.auth.id)}`;
      } else {
        const file=await safePath(settings.auth.file), stat=await lstat(file);
        if(!stat.isFile() || (stat.mode&0o077) || stat.uid!==process.getuid?.()) throw Error('Untrusted ChatGPT token file');
        auth=`source = "oauth_file", path = ${JSON.stringify(file)}`;
      }
      await writeFile(join(config,'user-settings.toml'),`[hooks]\nenabled = false\n\n[provider_profiles.nightops-chatgpt]\nservice = "openai_codex"\nauthentication = { primary = { ${auth} } }\n\n[model_profiles.nightops-chatgpt]\nprovider_profile = "nightops-chatgpt"\nbase_model = ${JSON.stringify(settings.model)}\n\n[roles]\nbuild = "nightops-chatgpt"\nselection_version = 1\n`,{flag:'wx',mode:0o600});
      return await launch(binary,args,cwd,{HOME:home,TIRION_HOME:tirionHome,TMPDIR:temp,PATH:'/usr/bin:/bin',LANG:'C'});
    } finally {await rm(temp,{recursive:true,force:true});}
  } catch {throw Error('Host Tirion ChatGPT invocation failed');}
}

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, writeFile, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const exec = promisify(execFile);
type Env = Record<string, string | undefined>;
const fail = (): never => { throw new Error('GitHub publication checks failed'); };
const exact = (s: unknown, re: RegExp) => typeof s === 'string' && !/[\r\n]/.test(s) && re.test(s);
function config(e: Env) {
  const repo = e.NIGHTOPS_GITHUB_REPO ?? '', base = e.NIGHTOPS_BASE_BRANCH ?? '';
  if (!exact(repo, /^[A-Za-z0-9-]+\/[A-Za-z0-9_.-]+$/) || ['.', '..'].includes(repo.split('/')[1]) || !exact(base, /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/) || base.split('/').some(p => !p || p.startsWith('.') || p.endsWith('.') || p.endsWith('.lock')) || base.includes('..') || !exact(e.GH_TOKEN, /^[A-Za-z0-9_]+$/)) fail();
  return { repo, base, url: `https://github.com/${repo}.git` };
}
function identity(e: Env, branch: string, sha: string) {
  const c = config(e);
  if (!exact(branch, /^nightops\/[0-9a-f]{32}$/) || branch === c.base || !exact(sha, /^[0-9a-f]{40}$/)) fail();
  return c;
}
async function git(dir: string, args: string[], extra: Env = {}) {
  try {
    const {stdout} = await exec('git', args, {cwd: dir, timeout: 45000, killSignal: 'SIGKILL', maxBuffer: 65536, env: {PATH:'/usr/bin:/bin:/usr/local/bin', HOME:'/dev/null', GIT_CONFIG_NOSYSTEM:'1', GIT_CONFIG_GLOBAL:'/dev/null', GIT_TERMINAL_PROMPT:'0', GIT_NO_REPLACE_OBJECTS:'1', ...extra}});
    return stdout.replace(/\n$/, '');
  } catch { return fail(); }
}
async function api(e: Env, path: string, body?: object, allow404 = false): Promise<any> {
  try {
    const res = await fetch(`https://api.github.com/repos/${config(e).repo}${path}`, {redirect:'error', signal: AbortSignal.timeout(15000), method:body ? 'POST' : 'GET', headers:{Authorization:`Bearer ${e.GH_TOKEN}`, Accept:'application/vnd.github+json', 'Content-Type':'application/json'}, body:body && JSON.stringify(body)});
    if (allow404 && res.status === 404) { await res.body?.cancel(); return null; }
    if (!res.ok || !res.body || res.headers.get('link')?.includes('rel="next"')) { await res.body?.cancel(); return fail(); }
    const chunks: Uint8Array[] = []; let size = 0;
    for await (const chunk of res.body as any) { size += chunk.length; if (size > 262144) fail(); chunks.push(chunk); }
    return JSON.parse(Buffer.concat(chunks).toString());
  } catch { return fail(); }
}
async function target(e: Env, dir: string) {
  const {repo,base,url} = config(e);
  for (const args of [['remote','get-url','--all','origin'], ['remote','get-url','--push','--all','origin']]) if (await git(dir,args) !== url) fail();
  const r = await api(e,'');
  if (r.full_name !== repo || r.default_branch !== base || r.archived !== false || r.permissions?.push !== true) fail();
}
export async function preflight(e: Env, dir: string, baseSha: string): Promise<void> {
  if (!exact(baseSha,/^[0-9a-f]{40}$/)) fail();
  await target(e,dir);
  if (await git(dir,['cat-file','-t',baseSha]) !== 'commit' || (await api(e,`/branches/${encodeURIComponent(config(e).base)}`)).commit?.sha !== baseSha) fail();
}
const remote = (e: Env, branch: string) => api(e,`/branches/${encodeURIComponent(branch)}`,undefined,true);
export async function requireSeedHead(e: Env, branch: string, baseSha: string): Promise<void> {
  identity(e,branch,baseSha);
  const existing=await remote(e,branch);
  if(existing?.name!==branch || existing.protected!==false || existing.commit?.sha!==baseSha) fail();
}
export async function stage(e: Env, dir: string, branch: string, sha: string, objectRepo: string = dir, expectedBaseSha?: string): Promise<void> {
  const {url} = identity(e,branch,sha);
  await target(e,dir);
  if (await git(objectRepo,['cat-file','-t',sha]) !== 'commit') fail();
  if (expectedBaseSha !== undefined) {
    if (!exact(expectedBaseSha,/^[0-9a-f]{40}$/)) fail();
    // Read the object headers, not graftable revision-walk ancestry.
    const raw = await git(objectRepo,['cat-file','commit',sha]);
    const parents = raw.split('\n\n',1)[0].split('\n').filter(line => line.startsWith('parent '));
    if (parents.length !== 1 || parents[0] !== `parent ${expectedBaseSha}`) fail();
  }
  const prior = await remote(e,branch);
  if (prior !== null) {
    if (prior.name !== branch || prior.protected !== false) fail();
    if (prior.commit?.sha === sha) return;
    if (!expectedBaseSha || prior.commit?.sha !== expectedBaseSha) fail();
  } else if (expectedBaseSha) fail(); // the verified seed ref disappeared
  const expectedOld = expectedBaseSha ?? '0'.repeat(40);
  const rules = await api(e,`/rules/branches/${encodeURIComponent(branch)}`);
  if (!Array.isArray(rules) || rules.length) fail();
  // Isolate network Git from target config, hooks, helpers and URL rewrites.
  const objects = await realpath(await git(objectRepo,['rev-parse','--path-format=absolute','--git-path','objects']));
  if (/[\r\n:]/.test(objects)) fail();
  const tmp = await mkdtemp(join(tmpdir(),'nightops-push-'));
  try {
    await git(tmp,['init','--bare','--template=','.']);
    // Fail closed if another writer created the ref since our GitHub read.
    await writeFile(join(tmp,'pre-push'), `#!/bin/sh\nwhile read local lsha remote old; do\n [ "$old" = "${expectedOld}" ] || exit 1\ndone\n`, {mode:0o700});
    const auth = Buffer.from(`x-access-token:${e.GH_TOKEN}`).toString('base64');
    await git(tmp,['-c',`core.hooksPath=${tmp}`,'-c','http.followRedirects=false','push','--no-follow-tags',url,`${sha}:refs/heads/${branch}`], {GIT_ALTERNATE_OBJECT_DIRECTORIES:objects,GIT_CONFIG_COUNT:'1',GIT_CONFIG_KEY_0:'http.https://github.com/.extraHeader',GIT_CONFIG_VALUE_0:`Authorization: Basic ${auth}`});
  } finally { await rm(tmp,{recursive:true,force:true}); }
  const staged = await remote(e,branch);
  if (staged?.name !== branch || staged?.protected !== false || staged?.commit?.sha !== sha) fail();
}
export async function draft(e: Env, branch: string, sha: string): Promise<{url:string}> {
  const {repo,base} = identity(e,branch,sha);
  const staged = await remote(e,branch);
  if (staged?.name !== branch || staged.protected !== false || staged.commit?.sha !== sha) fail();
  const lookup = async () => {
    const prs = await api(e,`/pulls?${new URLSearchParams({state:'all',head:`${repo.split('/')[0]}:${branch}`,per_page:'100'})}`);
    if (!Array.isArray(prs) || prs.length > 1) fail();
    return prs[0];
  };
  const validate = (p:any) => {
    if (p?.state !== 'open' || p.draft !== true || p.head?.sha !== sha || p.head?.ref !== branch || p.head?.repo?.full_name !== repo || p.base?.repo?.full_name !== repo || p.base?.ref !== base || !Number.isSafeInteger(p.number) || p.number < 1) fail();
    return {url:`https://github.com/${repo}/pull/${p.number}`};
  };
  const old = await lookup();
  if (old !== undefined) return validate(old);
  let created;
  try { created = await api(e,'/pulls',{head:branch,base,title:`NightOps verified repair ${branch.slice(9,17)}`,body:`Verified candidate commit: ${sha}. Human review required.`,draft:true}); }
  catch { return validate(await lookup()); } // ambiguous write: reconcile, never retry POST here
  return validate(created);
}

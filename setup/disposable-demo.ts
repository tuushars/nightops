import { mkdtempSync, mkdirSync, writeFileSync, copyFileSync, realpathSync, readFileSync, rmSync, lstatSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync, spawnSync } from 'node:child_process';
import { checkFixedReply, fixedPromptArgs, planNaNRepair, repairLocal } from '../repair-local.ts';

const [mode, fixture, ...extra] = process.argv.slice(2);
const host = mode === '--run-host';
if (extra.length || (host ? fixture !== undefined : (
  (mode !== '--prepare-only' && mode !== '--run') || (fixture !== undefined && fixture !== '--s7773')
))) throw Error('Specify --prepare-only [--s7773], --run [--s7773], or --run-host; custom paths are not accepted');
const measurement = host || fixture === '--s7773';
const model = process.env.NIGHTOPS_DEMO_MODEL;
if (host && (!model || !/^[a-z0-9][a-z0-9._:/-]{0,127}$/i.test(model) || /\s/.test(model) || model.toLowerCase().endsWith(':cloud'))) {
  throw Error('Set NIGHTOPS_DEMO_MODEL to the name of an installed local Ollama model');
}
const measurementPath = 'src/measurement.js';
const measurementLine = 5;
const gitEnv = {PATH:'/usr/local/bin:/usr/bin:/bin',HOME:'/nonexistent',GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_NOSYSTEM:'1'};
const manifest = JSON.stringify({private:true,type:'module',scripts:{test:'node check.js test',lint:'node check.js lint'}});
// All repo, state, and checkout paths descend from a fresh OS-allocated directory.
const tempBase = realpathSync(tmpdir());
if (host) {
  // A caller's TMPDIR must not put the tool-free session inside another
  // repository or under a shared settings file (including a symlink).
  for (let dir=tempBase;;dir=dirname(dir)) {
    for (const entry of ['.git','tirion-settings.toml']) {
      if (lstatSync(join(dir,entry),{throwIfNoEntry:false})) throw Error('Host preview requires a temporary directory outside repositories and shared Tirion settings');
    }
    if (dir===dirname(dir)) break;
  }
}
function trustedTirion() {
  const configured = process.env.NIGHTOPS_HOST_TIRION_BIN;
  if (!configured || !isAbsolute(configured)) throw Error('Set NIGHTOPS_HOST_TIRION_BIN to an absolute executable path');
  const binary = realpathSync(configured);
  const stat = lstatSync(binary);
  if (!stat.isFile() || !(stat.mode & 0o111) || (stat.mode & 0o022) || (stat.uid !== 0 && stat.uid !== process.getuid?.())) {
    throw Error('Untrusted Tirion executable');
  }
  return binary;
}
const hostBinary = host ? trustedTirion() : undefined;
const root = mkdtempSync(join(tempBase, 'nightops-demo-'));
console.log('Disposable demo directory:', root);
const repo = join(root, 'target');
mkdirSync(join(repo,'src'), {recursive:true});
const git = (...args:string[]) => execFileSync('git',['-c','core.hooksPath=/dev/null',...args],{cwd:repo,encoding:'utf8',env:gitEnv}).trim();
writeFileSync(join(repo,'package.json'), manifest);
mkdirSync(join(repo,'.github/workflows'),{recursive:true});
copyFileSync(new URL('./demo-check.yml',import.meta.url),join(repo,'.github/workflows/check.yml'));
if (measurement) {
  copyFileSync(new URL('./fixtures/measurement.js.txt',import.meta.url),join(repo,measurementPath));
  copyFileSync(new URL('./fixtures/check-measurement.js.txt',import.meta.url),join(repo,'check.js'));
} else {
  writeFileSync(join(repo,'src/value.js'),`export function median(values) {
  if (!Array.isArray(values) || !values.length || !values.every(Number.isFinite)) throw new TypeError('Expected finite numbers');
  const sorted = [...values].sort((a,b)=>a-b);;
  const middle = Math.floor(sorted.length/2);
  return sorted.length%2 ? sorted[middle] : (sorted[middle-1]+sorted[middle])/2;
}
// TODO: add a streaming variant for large datasets.
`);
  writeFileSync(join(repo,'check.js'), `import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {median} from './src/value.js';
if(process.argv[2]==='test') {
  const input=[10,-3,1]; assert.equal(median(input),1);assert.deepEqual(input,[10,-3,1]);
  assert.equal(median([8,2]),5);assert.equal(median([42]),42);
  for(const invalid of [[],null,[NaN],[Infinity],['1']]) assert.throws(()=>median(invalid),TypeError);
}
else assert.doesNotMatch(readFileSync(new URL('./src/value.js',import.meta.url),'utf8'),/;;/);
`);
}
git('init','--template=','-b','main','--object-format=sha1'); git('add','.');
git('-c','user.name=NightOps Demo','-c','user.email=demo@localhost','commit','--no-gpg-sign','-m','Disposable fixture');
if (mode === '--run') {
  const issue = measurement ? {rule:'javascript:S7773',path:measurementPath,line:measurementLine}
                            : {rule:'javascript:S1116',path:'src/value.js',line:3};
  const result = await repairLocal(repo, git('rev-parse','HEAD'), 'nightops/'+'d'.repeat(32), {issueId:'demo',...issue,decision:'candidate',reason:'synthetic fixture'}, join(root,'state'), process.env);
  console.log(JSON.stringify(result));
} else if (host) {
  runHostFixture(model!, hostBinary!);
}

// This path has no caller-supplied repository, issue, filename or source. It runs
// the installed CLI only on the bundled fixture, not as a production worker.
function runHostFixture(model: string, binary: string) {
  const {fixed, prompt, expected} = planNaNRepair(readFileSync(join(repo,measurementPath)),measurementLine,measurementPath);
  const run = mkdtempSync(join(root,'host-tirion-'));
  const cwd = join(run,'empty');
  const home = join(run,'home');
  const tirionHome = join(home,'.tirion');
  const config = join(tirionHome,'config');
  mkdirSync(cwd);
  mkdirSync(config,{recursive:true});
  writeFileSync(join(config,'user-settings.toml'),`[hooks]
enabled = false

[provider_profiles.demo]
service = "ollama"
base_url = "http://127.0.0.1:11434/api"

[model_profiles.demo]
provider_profile = "demo"
base_model = ${JSON.stringify(model)}

[roles]
build = "demo"
selection_version = 1
`);
  try {
    const result = spawnSync(binary,fixedPromptArgs(prompt,'required'),{
      cwd, env:{PATH:'/usr/bin:/bin:/usr/sbin:/sbin',HOME:home,TIRION_HOME:tirionHome,TIRION_OFFLINE:'1',TMPDIR:run},
      encoding:'utf8', timeout:100_000, killSignal:'SIGKILL', maxBuffer:1024*1024,
    });
    if (result.error || result.status !== 0) throw Error('Fixture Tirion invocation failed; check the installed CLI, required sandbox, and local Ollama model');
    checkFixedReply(result.stdout,expected);
  } finally {
    rmSync(run,{recursive:true,force:true});
  }

  // Verify only our trusted fixture code, in a separate directory; do not modify
  // the seed Git repository. This is not the worker's Docker validation path.
  const preview = join(root,'host-preview');
  mkdirSync(join(preview,'src'),{recursive:true});
  writeFileSync(join(preview,'package.json'),manifest);
  writeFileSync(join(preview,measurementPath),fixed);
  copyFileSync(join(repo,'check.js'),join(preview,'check.js'));
  for (const check of ['test','lint']) execFileSync(process.execPath,['check.js',check],{cwd:preview,env:gitEnv,timeout:5_000,stdio:'ignore'});
  console.log(JSON.stringify({fixtureOnly:true,preview}));
}

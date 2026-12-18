import { mkdtempSync, mkdirSync, writeFileSync, copyFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { repairLocal } from '../repair-local.ts';

if (!(process.argv.length===3 || (process.argv.length===4 && process.argv[2]==='--prepare-only')) || !['--prepare-only','--run'].includes(process.argv[2])) throw Error('Specify --prepare-only [NEW_DIRECTORY] or --run');
const root = process.argv[3] ?? mkdtempSync(join(tmpdir(), 'nightops-demo-'));
if(process.argv[3]) mkdirSync(root,{mode:0o700}); // never populate an existing directory
console.log('Disposable demo directory:', root);
const repo = join(root, 'target');
mkdirSync(join(repo,'src'), {recursive:true});
const git = (...args:string[]) => execFileSync('git',['-c','core.hooksPath=/dev/null',...args],{cwd:repo,encoding:'utf8',env:{PATH:'/usr/local/bin:/usr/bin:/bin',HOME:'/nonexistent',GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_NOSYSTEM:'1'}}).trim();
writeFileSync(join(repo,'package.json'), JSON.stringify({private:true,type:'module',scripts:{test:'node check.js test',lint:'node check.js lint'}}));
mkdirSync(join(repo,'.github/workflows'),{recursive:true});
copyFileSync(new URL('./demo-check.yml',import.meta.url),join(repo,'.github/workflows/check.yml'));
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
git('init','--template=','-b','main','--object-format=sha1'); git('add','.');
git('-c','user.name=NightOps Demo','-c','user.email=demo@localhost','commit','--no-gpg-sign','-m','Disposable fixture');
if(process.argv[2]==='--run') {
  const result = await repairLocal(repo, git('rev-parse','HEAD'), 'nightops/'+'d'.repeat(32), {issueId:'demo',rule:'javascript:S1116',path:'src/value.js',line:3,decision:'candidate',reason:'synthetic fixture'}, join(root,'state'), process.env);
  console.log(JSON.stringify(result));
}

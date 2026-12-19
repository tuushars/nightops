import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';

// Every provider request in the child must match a read fixture. No network fallback.
const fixtures = `import assert from 'node:assert/strict';
  globalThis.fetch = async (input, options) => {
    const url = new URL(input);
    assert.equal(options?.method ?? 'GET', 'GET');
    assert.equal(options.redirect, 'error');
    if (url.origin === 'https://api.github.com') {
      assert.equal(options.headers.Authorization, 'Bearer mock_github');
      if (url.pathname === '/repos/fixture/demo') return Response.json({full_name:'fixture/demo', default_branch:'main', archived:false, permissions:{push:true}});
      if (url.pathname === '/repos/fixture/demo/branches/main') return Response.json({commit:{sha:process.env.FIXTURE_SHA}});
    }
    if (url.origin === 'https://sonarcloud.io') {
      assert.equal(options.headers.Authorization, 'Bearer mock_sonar');
      if (url.pathname === '/api/project_branches/list') return Response.json({branches:[{isMain:true,name:'main'}]});
      if (url.pathname === '/api/project_analyses/search') return Response.json({analyses:[{key:'baseline',revision:process.env.FIXTURE_SHA}]});
      if (url.pathname === '/api/issues/search') {
        if (process.env.FIXTURE_FAIL) return new Response(null,{status:503});
        return Response.json({paging:{total:0,pageIndex:1,pageSize:100},issues:[]});
      }
    }
    throw Error('Unexpected fixture request');
  };
`;

async function workspace(t: TestContext) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'nightops-maintenance-cli-'));
  t.after(() => rm(root, {recursive:true,force:true}));
  const cwd = join(root,'runner');
  await mkdir(cwd);
  const invoke = (cli:string,args:string[], overrides:NodeJS.ProcessEnv={}) => spawnSync(process.execPath,[
    '--import',`data:text/javascript,${encodeURIComponent(fixtures)}`,
    fileURLToPath(new URL(cli,import.meta.url)),...args
  ],{cwd,env:{TMPDIR:root,SONAR_PROJECT_KEY:'fixture',SONAR_TOKEN:'mock_sonar',NIGHTOPS_DURATION_SECONDS:'1',NIGHTOPS_SCAN_INTERVAL_SECONDS:'1',NODE_V8_COVERAGE:process.env.NODE_V8_COVERAGE,...overrides},encoding:'utf8',timeout:10000});
  return {root,cwd,invoke};
}

test('overnight CLI reports a real scheduled scan result and distinguishes a provider failure', async t => {
  const {cwd,invoke}=await workspace(t);
  assert.equal(invoke('./overnight-cli.ts',['--help']).status,0);
  assert.equal(invoke('./overnight-cli.ts',['--approved-target','fixture/demo','wrong','a'.repeat(40),'refused']).status,1);
  assert.deepEqual(await readdir(cwd),[]);
  for (const fail of [false,true]) {
    const result=invoke('./overnight-cli.ts',['--dry-run', fail?'failure':'success'],{FIXTURE_FAIL:fail?'1':undefined});
    assert.equal(result.status,Number(fail),result.stderr);
    const {report}=JSON.parse(result.stdout);
    const morning=JSON.parse(await readFile(join(cwd,report),'utf8'));
    assert.equal(morning.failedCycles,Number(fail));
    assert.equal(morning.cycles.length,1);
    if (fail) assert.equal(morning.cycles[0].result,null);
    else assert.equal(morning.cycles[0].result.issuesFound,0);
  }
});

test('approved repair modes pin the local base and report an empty fixture scan without publishing', async t => {
  const {root,cwd,invoke}=await workspace(t);
  const repo=join(root,'target');await mkdir(repo);
  const git=(...args:string[])=>execFileSync('git',['-c','core.hooksPath=/dev/null',...args],{cwd:repo,env:{PATH:process.env.PATH,GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_NOSYSTEM:'1'},encoding:'utf8'}).trim();
  git('init','-q','--template=','-b','main','--object-format=sha1');
  git('-c','user.name=Fixture','-c','user.email=fixture@localhost','commit','-q','--allow-empty','--no-gpg-sign','-m','base');
  git('remote','add','origin','https://github.com/fixture/demo.git');
  const sha=git('rev-parse','HEAD');
  const env={FIXTURE_SHA:sha,GH_TOKEN:'mock_github',NIGHTOPS_GITHUB_REPO:'fixture/demo',NIGHTOPS_TARGET_DIR:repo,NIGHTOPS_BASE_BRANCH:'main'};
  const approved=['--approved-target','fixture/demo','fixture',sha,'fixture-run'];
  const help=invoke('./repair-cli.ts',['--help']);assert.equal(help.status,0,help.stderr);assert.match(help.stdout,/--approved-target/);
  assert.equal(invoke('./repair-cli.ts',approved,{...env,NIGHTOPS_GITHUB_REPO:'wrong/repo'}).status,2);
  assert.equal(invoke('./repair-cli.ts',approved,{...env,NIGHTOPS_TARGET_DIR:cwd}).status,1);
  const repair=invoke('./repair-cli.ts',approved,env);
  if(repair.status!==0) {
    const dir=join(cwd,'runs','repair');
    const logs=await readdir(dir).catch(()=>[]);
    for(const name of logs.filter(name=>name.endsWith('-events.jsonl'))) t.diagnostic(await readFile(join(dir,name),'utf8'));
  }
  assert.equal(repair.status,0,repair.stderr);
  assert.deepEqual(JSON.parse(repair.stdout).decisions,[]);
  const scheduled=invoke('./overnight-cli.ts',approved,env);
  assert.equal(scheduled.status,0,scheduled.stderr);
  const {report}=JSON.parse(scheduled.stdout);
  const morning=JSON.parse(await readFile(join(cwd,report),'utf8'));
  assert.equal(morning.cycles[0].result.baseSha,sha);
  assert.equal(morning.verifiedFixes,0);
  assert.deepEqual(morning.pendingReview,[]);
});

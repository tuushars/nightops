// Treat all provider fields as untrusted; never forward issue messages or response bodies.
export type Decision = {
  issueId: string; rule: string | null; path: string | null; line: number | null;
  decision: 'candidate' | 'defer'; reason: string;
};
const endpoint = 'https://sonarcloud.io';
const size = 100, maxIssues = 1000;
export function repairKind(rule:string|null,path:string) {
  const language = path.endsWith('.ts') ? 'typescript' : 'javascript';
  if (rule === `${language}:S1116`) return 'redundant-semicolon';
  if (rule === `${language}:S7773`) return 'global-nan';
  return null;
}
function record(x: unknown): x is Record<string, unknown> {
  return typeof x === 'object' && x !== null && !Array.isArray(x);
}
function token(x: unknown, pattern: RegExp, max: number): x is string {
  return typeof x === 'string' && x.length > 0 && x.length <= max && !/[^!-~]/.test(x) && pattern.test(x);
}
function classify(x: unknown, project: string): Decision {
  if (!record(x) || !token(x.key, /^[A-Za-z0-9_-]+$/, 128)) throw Error('Invalid Sonar issue identity');
  const rule = token(x.rule, /^[a-z0-9_-]+:[A-Za-z0-9_-]+$/, 100) ? x.rule : null;
  const prefix = project + ':';
  const raw = typeof x.component === 'string' && x.component.startsWith(prefix) ? x.component.slice(prefix.length) : null;
  const path = token(raw, /^[A-Za-z0-9_.\/-]+$/, 240) && raw.split('/').every(s => /^[A-Za-z0-9_]/.test(s)) ? raw : null;
  const line = typeof x.line === 'number' && Number.isSafeInteger(x.line) && x.line > 0 ? x.line : null;
  const decision: Decision = {issueId:x.key, rule, path, line, decision:'defer', reason:'rule-not-allowlisted'};
  // Allowlisted rules in ordinary JS/TS source only; local validation checks the exact edit.
  if (!path || !line || !/^src\/(?:[\w-]+\/)*[\w-]+\.(?:js|ts)$/.test(path) || /auth|secur|crypt|secret|token|passw|payment|billing|migrat|deploy|config|vendor|generated|script|test|admin|permission|session|credential|policy|signing/i.test(path)) decision.reason = 'outside-safe-source';
  else if (x.status !== 'OPEN' || x.resolution != null || x.type !== 'CODE_SMELL' || !['MINOR','INFO'].includes(String(typeof x.severity === 'string' ? x.severity : '')) || !Array.isArray(x.tags) || x.tags.some(t => typeof t !== 'string' || /secur|cwe|owasp|cert/i.test(t))) decision.reason = 'issue-not-low-risk';
  else {
    const kind=repairKind(rule,path);
    if (kind) return {...decision,decision:'candidate',reason:kind};
  }
  return decision;
}
async function payload(url: URL, secret: string): Promise<unknown> {
  let status: number | undefined;
  try {
    const r = await fetch(url, {method:'GET', headers:{Authorization:`Bearer ${secret}`, Accept:'application/json'}, redirect:'error', signal:AbortSignal.timeout(15000)});
    if (!r.ok) {status = r.status; await r.body?.cancel(); throw Error();}
    if (!r.body) throw Error();
    const reader = r.body.getReader();
    const parts: Uint8Array[] = []; let n = 0;
    for (;;) {
      const chunk = await reader.read(); if (chunk.done) break;
      n += chunk.value.byteLength;
      if (n > 2_000_000) {await reader.cancel(); throw Error();}
      parts.push(chunk.value);
    }
    return JSON.parse(Buffer.concat(parts).toString('utf8'));
  } catch { throw Error(status === undefined ? 'SonarCloud request failed (network or invalid body)' : `SonarCloud request failed (HTTP ${status})`); }
}
export async function scan(env: NodeJS.ProcessEnv): Promise<Decision[]> {
  const project = env.SONAR_PROJECT_KEY, secret = env.SONAR_TOKEN;
  if (!token(project, /^[A-Za-z0-9][A-Za-z0-9_.:-]*$/, 200)) throw Error('Invalid SONAR_PROJECT_KEY');
  if (!token(secret, /^[A-Za-z0-9._~-]+$/, 512)) throw Error('Invalid SONAR_TOKEN');
  if (env.SONAR_HOST_URL !== undefined && ![endpoint, endpoint+'/'].includes(env.SONAR_HOST_URL)) throw Error('Unsupported SONAR_HOST_URL');
  const results: Decision[] = [], seen = new Set<string>(); let expected: number | undefined;
  for (let page = 1;; page++) {
    const url = new URL('/api/issues/search', endpoint);
    url.search = new URLSearchParams({componentKeys:project, resolved:'false', p:String(page), ps:String(size)}).toString();
    const data = await payload(url, secret);
    if (!record(data) || !record(data.paging) || !Array.isArray(data.issues)) throw Error('Invalid SonarCloud page');
    const {total, pageIndex, pageSize} = data.paging;
    if (pageIndex !== page || pageSize !== size || typeof total !== 'number' || !Number.isSafeInteger(total) || total < 0 || total > maxIssues || (expected !== undefined && expected !== total) || data.issues.length !== Math.min(size,total-results.length)) throw Error('Incomplete or oversized SonarCloud scan');
    expected = total;
    for (const issue of data.issues) {
      const d = classify(issue, project);
      if (seen.has(d.issueId)) throw Error('Duplicate Sonar issue identity');
      seen.add(d.issueId); results.push(d);
    }
    if (results.length === total) return results;
  }
}

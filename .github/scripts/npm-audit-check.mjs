// 운영 의존성(dependencies)에서 high 이상 npm 취약점을 찾는다. package-lock.json 이 있는 디렉터리에서 실행한다.
// 종료 코드: 0 = 없음, 3 = 허용 목록 밖의 취약점 발견, 2 = 실행 오류 (govulncheck 와 같은 규칙으로 맞춰 알림 문구를 나눈다).
//
// devDependencies(vite, eslint 등)는 배포 번들에 들어가지 않으므로 제외한다(--omit=dev).
// npm audit 에는 개별 권고를 무시하는 옵션이 없어 JSON 결과를 걸러 허용 목록을 적용한다.
import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';

// 허용 목록: 앱에서 도달할 수 없는 취약점만 넣고, 그 근거를 함께 적는다.
const ALLOWED = {
  // 예: 'GHSA-xxxx-xxxx-xxxx': '패키지 — 도달할 수 없는 이유',
};
const SEVERE = new Set(['high', 'critical']);

function setOutput(key, value) {
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${key}=${value}\n`);
}

// 실행 화면 첫 페이지의 요약(Job summary)에 남긴다. 로그를 뒤지지 않고 결과를 보려고.
function writeSummary(lines) {
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, lines.join('\n') + '\n');
}

const cell = (s) => String(s ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ');

let raw;
try {
  raw = execFileSync('npm', ['audit', '--omit=dev', '--json'], { encoding: 'utf8', maxBuffer: 64 << 20 });
} catch (e) {
  raw = e.stdout; // 취약점이 있으면 npm audit 이 1 로 끝나지만 JSON 은 정상으로 나온다.
}

let report;
try {
  report = JSON.parse(raw);
} catch {
  console.error('npm audit 결과를 읽지 못했습니다:\n' + (raw || '(출력 없음)'));
  writeSummary(['## npm audit', '', '**검사 실행 오류** — 로그를 확인하세요.']);
  setOutput('code', 2);
  process.exit(2);
}
if (report.error) {
  console.error('npm audit 실행 오류: ' + JSON.stringify(report.error));
  writeSummary(['## npm audit', '', '**검사 실행 오류** — 로그를 확인하세요.']);
  setOutput('code', 2);
  process.exit(2);
}

// via 가 객체인 항목이 실제 권고다. 문자열 via 는 다른 패키지를 거쳐 온 것이라 원래 패키지 쪽에서 센다.
const found = new Map();
for (const [name, vuln] of Object.entries(report.vulnerabilities ?? {})) {
  for (const via of vuln.via ?? []) {
    if (typeof via !== 'object' || !SEVERE.has(via.severity)) continue;
    const id = String(via.url ?? '').split('/').pop() || `${name}:${via.source}`;
    found.set(id, { pkg: via.name ?? name, severity: via.severity, title: via.title, url: via.url, range: via.range,
      fix: vuln.fixAvailable ? (vuln.fixAvailable === true ? '있음' : `${vuln.fixAvailable.name}@${vuln.fixAvailable.version}`) : '없음' });
  }
}

const blocking = [];
for (const [id, v] of found) {
  if (ALLOWED[id]) {
    console.log(`허용: ${id} (${v.pkg}) — ${ALLOWED[id]}`);
  } else {
    blocking.push(id);
    console.log(`::error::${v.severity} ${v.pkg}: ${v.title} ${v.url ?? ''}`);
  }
}

const row = (id, v, extra) => `| ${[v.url ? `[${id}](${v.url})` : id, v.pkg, v.severity, v.range, v.fix, v.title, ...extra].map(cell).join(' | ')} |`;
const summary = ['## npm audit', '', '배포 번들에 들어가는 의존성(dependencies)의 high 이상 취약점', ''];
if (blocking.length) {
  summary.push(`### 조치 필요 (${blocking.length}건)`, '', '| ID | 패키지 | 심각도 | 영향 범위 | 수정 | 요약 |', '|---|---|---|---|---|---|');
  for (const id of blocking) summary.push(row(id, found.get(id), []));
  summary.push('');
} else {
  summary.push('**조치가 필요한 취약점 없음**', '');
}
const allowedIds = [...found.keys()].filter((id) => ALLOWED[id]);
if (allowedIds.length) {
  summary.push(`<details><summary>허용 목록으로 제외 (${allowedIds.length}건)</summary>`, '',
    '| ID | 패키지 | 심각도 | 영향 범위 | 수정 | 요약 | 제외 사유 |', '|---|---|---|---|---|---|---|');
  for (const id of allowedIds) summary.push(row(id, found.get(id), [ALLOWED[id]]));
  summary.push('', '</details>', '');
}
writeSummary(summary);

setOutput('ids', blocking.map((id) => `${id}(${found.get(id).pkg})`).join(' '));
setOutput('code', blocking.length ? 3 : 0);
if (blocking.length) {
  console.log(`허용 목록 밖의 high 이상 취약점 ${blocking.length}건`);
  process.exit(3);
}
console.log('허용 목록 밖의 high 이상 취약점 없음');

import { getApiBase } from './env'
import { getLoginId, getStoredToken, getStoredUser, isTokenExpired, notifyAuthExpired, saveAuth, startLoginId } from './auth'
import type { AuthUser } from './auth'

// 2-token 인증
// - 액세스 토큰(10분): localStorage 'admin_token' → Authorization: Bearer
// - 리프레시 토큰: 서버가 내려주는 HttpOnly 쿠키 (JS 로 읽을 수 없음). 아래 세 경로에만 쿠키가 오간다.
//   이 경로들의 CORS 는 Authorization 헤더를 받지 않으므로 토큰 없이 보낸다.
const COOKIE_PATHS = ['/api/admin/auth/google', '/api/admin/auth/refresh', '/api/admin/auth/logout']

// 인증 요청 타임아웃 — 응답 본문을 다 읽을 때까지 적용한다.
// 이 요청들은 쿠키 잠금 안에서 돌므로, 응답 없는 서버 때문에 잠금이 무한히 잡히지 않게 한다.
const AUTH_TIMEOUT_MS = 10_000 // refresh·logout
const LOGIN_TIMEOUT_MS = 15_000 // 로그인 (서버가 Google userinfo 를 한 번 더 부른다)

// 세션이 끝났다고 보는 refresh 응답. 그 밖의 4xx(408 시간 초과, 429 요청 과다 등)와 5xx 는 일시 오류다.
// 401 만료·폐기 / 403 허용되지 않은 출처 / 400 잘못된 요청 / 404 서버에 refresh 가 없음(구버전)
const SESSION_ENDED_STATUSES = new Set([400, 401, 403, 404])

function rawFetch(base: string, path: string, options?: RequestInit, token?: string | null) {
  return fetch(`${base}${path}`, {
    ...options,
    credentials: COOKIE_PATHS.includes(path) ? 'include' : 'same-origin',
    headers: {
      // 본문이 있을 때만 붙인다 → 본문 없는 refresh·logout 은 preflight 없는 단순 요청이 된다
      ...(options?.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...options?.headers,
    },
  })
}

// fn(본문 읽기 포함)이 끝날 때까지 타임아웃을 건다
async function withTimeout<T>(fn: (signal: AbortSignal) => Promise<T>, ms = AUTH_TIMEOUT_MS): Promise<T> {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), ms)
  try {
    return await fn(ctrl.signal)
  } finally {
    clearTimeout(timer)
  }
}

// 요청이 어느 백엔드·어느 로그인(사용자 + 로그인 ID)으로 시작됐는지.
// 환경 선택(admin_env)과 토큰은 localStorage 라 탭끼리 공유된다. 그새 다른 탭이 환경을 바꾸거나 로그아웃·재로그인하면
// (같은 계정으로 다시 로그인해도 로그인 ID 가 바뀐다) 갱신 결과를 저장하지도, 요청을 다시 보내지도 않는다.
interface AuthScope {
  base: string
  userId: number | null
  loginId: string | null
}

function currentScope(): AuthScope {
  return { base: getApiBase(), userId: getStoredUser()?.id ?? null, loginId: getLoginId() }
}

function sameScope(a: AuthScope, b: AuthScope) {
  return a.base === b.base && a.userId === b.userId && a.loginId === b.loginId
}

// 확인창처럼 나중에 실행되는 위험한 작업(삭제 등)용: 열 때의 범위를 기억해 두고, 실행 직전에 그대로인지 본다.
// 그사이 다른 탭에서 로그아웃 → 다른 환경으로 로그인했으면 이전 화면에서 고른 대상을 새 환경에 보내지 않는다.
export type { AuthScope }
export function captureAuthScope(): AuthScope {
  return currentScope()
}
export function isCurrentAuthScope(scope: AuthScope): boolean {
  return sameScope(scope, currentScope())
}
export const SCOPE_CHANGED_MESSAGE = '창을 연 뒤 환경이나 로그인 사용자가 바뀌어 실행하지 않았습니다. 다시 조회한 뒤 시도하세요.'

// 같은 백엔드의 리프레시 쿠키를 쓰거나 바꾸는 요청(로그인·갱신·로그아웃)은 탭 사이에서도 한 번에 하나씩 보낸다.
// 늦게 도착한 갱신·로그아웃 응답(Set-Cookie)이 새 로그인 쿠키를 지우거나 덮어쓰지 않게 한다.
// 백엔드마다 쿠키가 따로라 잠금도 백엔드별로 나눈다 — 한 환경이 멈춰도 다른 환경은 막지 않는다.
// 잠금 안의 요청은 모두 타임아웃이 있어 잠금을 오래 잡지 않는다.
const localLockChains = new Map<string, Promise<unknown>>()

function withCookieLock<T>(base: string, fn: () => Promise<T>): Promise<T> {
  const name = `sb-admin-cookie|${base}`
  if (typeof navigator !== 'undefined' && navigator.locks) return navigator.locks.request(name, fn)
  // Web Locks 가 없는 브라우저: 같은 탭 안에서라도 순서를 지킨다
  const prev = localLockChains.get(name) ?? Promise.resolve()
  const next = prev.catch(() => undefined).then(fn)
  localLockChains.set(name, next.catch(() => undefined))
  return next
}

// 갱신 결과
// ok: 새 토큰 / expired: 세션 끝(서버 401) / error: 일시 오류(네트워크·타임아웃·5xx — 세션은 살아 있을 수 있음)
// stale: 갱신 도중 환경이나 로그인이 바뀌었다 — 결과를 버렸다
export type RefreshResult =
  | { kind: 'ok'; token: string }
  | { kind: 'expired' }
  | { kind: 'error' }
  | { kind: 'stale' }

async function doRefresh(scope: AuthScope, retried = false): Promise<RefreshResult> {
  const before = getStoredToken()
  try {
    const { status, data } = await withTimeout(async (signal) => {
      const res = await rawFetch(scope.base, '/api/admin/auth/refresh', { method: 'POST', signal })
      const body = res.ok ? ((await res.json()) as { token: string; user: AuthUser }) : null
      return { status: res.status, data: body }
    })
    // 응답이 오는 사이 로그아웃·환경 전환·다른 계정 로그인이 있었으면 결과를 버린다 (로그아웃한 계정이 되살아나지 않게)
    if (!sameScope(scope, currentScope())) return { kind: 'stale' }
    if (SESSION_ENDED_STATUSES.has(status)) return { kind: 'expired' }
    // 409: 같은 쿠키로 다른 곳(잠금을 못 쓰는 브라우저의 다른 탭 등)이 먼저 갱신했다.
    // 그 응답이 쿠키를 새 토큰으로 바꿨으므로 잠시 뒤 한 번만 다시 시도한다.
    if (status === 409 && !retried) {
      await new Promise((r) => setTimeout(r, 500))
      if (!sameScope(scope, currentScope())) return { kind: 'stale' }
      const current = getStoredToken()
      // 이긴 쪽이 같은 브라우저의 다른 탭이면 새 액세스 토큰이 이미 저장돼 있다
      if (current && current !== before && !isTokenExpired(current)) return { kind: 'ok', token: current }
      return doRefresh(scope, true)
    }
    if (!data) return { kind: 'error' } // 408·429·5xx·409 재시도 실패: 일시 오류
    // 이 탭의 로그인 상태는 그대로인데 서버가 다른 사용자를 돌려줬다 (DB 초기화로 쿠키가 다른 사용자에 연결되는 경우 등).
    // stale 로 두면 새로고침해도 같은 상태가 반복되므로 세션 끝으로 보고 다시 로그인하게 한다.
    if (data.user.id !== scope.userId) return { kind: 'expired' }
    saveAuth(data.token, data.user)
    return { kind: 'ok', token: data.token }
  } catch {
    return { kind: 'error' }
  }
}

// 진행 중인 갱신 (같은 탭·같은 범위에서 동시에 여러 요청이 401 을 받아도 갱신은 한 번)
let refreshing: { key: string; promise: Promise<RefreshResult> } | null = null

// 새 액세스 토큰을 받는다.
// failedToken: 401 을 받은 요청이 쓴 토큰. 그새 다른 탭이 갱신해 두었으면 그 토큰을 그대로 쓴다.
// 리프레시 토큰은 쓸 때마다 교체되므로, 여러 탭이 같은 토큰으로 동시에 갱신하면 서버가 재사용으로 보고 세션을 끊는다
// → 쿠키 잠금으로 탭 사이에서도 한 번에 하나만 갱신한다 (로그인·로그아웃과도 같은 잠금).
export function refreshAccessToken(failedToken?: string | null, scope: AuthScope = currentScope()): Promise<RefreshResult> {
  if (scope.userId === null) return Promise.resolve({ kind: 'expired' })
  const key = `${scope.base}|${scope.userId}|${scope.loginId}`
  if (refreshing && refreshing.key === key) return refreshing.promise
  const run = async (): Promise<RefreshResult> => {
    if (!sameScope(scope, currentScope())) return { kind: 'stale' }
    const current = getStoredToken()
    if (current && current !== failedToken && !isTokenExpired(current)) return { kind: 'ok', token: current }
    return doRefresh(scope)
  }
  const promise = withCookieLock(scope.base, run).finally(() => {
    if (refreshing?.promise === promise) refreshing = null
  })
  refreshing = { key, promise }
  return promise
}

// 로그아웃 요청 자체 (쿠키 잠금 안에서만 부른다). 서버가 세션을 지웠으면(2xx) true.
async function sendLogout(base: string): Promise<boolean> {
  try {
    const res = await withTimeout((signal) => rawFetch(base, '/api/admin/auth/logout', { method: 'POST', keepalive: true, signal }))
    return res.ok
  } catch {
    return false
  }
}

// ok: 서버가 세션을 지웠다 / failed: 네트워크 오류·타임아웃·5xx / skipped: 보내지 않았다 (아래)
export type LogoutResult = 'ok' | 'failed' | 'skipped'

// 서버 세션 폐기 + 리프레시 쿠키 삭제. 쿠키만 보므로 토큰 없이 보낸다. 화면 로그아웃은 결과와 상관없이 진행해도 된다.
// ownLoginId: 로그아웃하려는 로그인의 ID. 잠금을 기다리는 사이 다른 탭이 같은 백엔드에 새로 로그인했으면
// 지금 쿠키는 그 새 로그인의 것이므로 보내지 않는다 (skipped) — 보내면 서버가 새 세션을 끊는다.
// 쿠키 잠금 안에서 보내므로 요청이 언제 시작될지 보장되지 않는다 — 바로 새로고침할 때는 이 Promise 를 기다려야 한다.
// keepalive: 요청이 시작된 뒤 페이지가 닫혀도 끝까지 전송된다.
export function logoutServer(base: string = getApiBase(), ownLoginId?: string | null): Promise<LogoutResult> {
  return withCookieLock(base, async () => {
    if (ownLoginId !== undefined) {
      const current = getLoginId()
      if (current !== null && current !== ownLoginId && getApiBase() === base) return 'skipped'
    }
    return (await sendLogout(base)) ? 'ok' : 'failed'
  })
}

const ENV_CHANGED_LOGIN_ERROR = '로그인 중 환경이 바뀌었습니다. 다시 로그인하세요.'

const STALE_ERROR = {
  status: 0,
  error: '다른 창에서 환경이나 로그인 사용자가 바뀌어 요청을 다시 보내지 않았습니다. 화면을 새로고침하세요.',
}

async function request<T>(path: string, options?: RequestInit): Promise<T> {
  const scope = currentScope()
  const token = getStoredToken()
  let res = await rawFetch(scope.base, path, options, token)

  // 액세스 토큰 만료(또는 다른 탭에서 지워짐) → 한 번만 갱신 후 재시도. 인증 경로 자체의 401 은 그대로 돌려준다.
  if (res.status === 401 && !COOKIE_PATHS.includes(path)) {
    const result = await refreshAccessToken(token, scope)
    if (result.kind === 'stale') throw STALE_ERROR
    if (result.kind === 'expired') {
      // 요청을 시작한 뒤 다른 로그인으로 바뀌었으면 (로그아웃 상태에서 보낸 요청 + 응답 전 재로그인 등)
      // 이 401 은 지금 세션과 무관하다 — 새로 받은 토큰을 지우지 않는다
      if (!sameScope(scope, currentScope())) throw STALE_ERROR
      notifyAuthExpired()
      throw { status: 401, error: '세션이 만료되었습니다. 다시 로그인하세요.' }
    }
    if (result.kind === 'error') {
      // 일시 오류: 로그아웃하지 않고 이 요청만 실패로 돌려준다
      throw { status: 0, error: '서버에 연결할 수 없습니다. 잠시 후 다시 시도하세요.' }
    }
    // 재시도는 처음 요청과 같은 백엔드·같은 사용자일 때만, 처음 요청의 백엔드로 보낸다
    if (!sameScope(scope, currentScope())) throw STALE_ERROR
    // options 를 그대로 다시 쓴다 — 본문은 모두 JSON 문자열이라 재사용해도 된다 (스트림·Blob 본문을 쓰게 되면 새로 만들어야 함)
    res = await rawFetch(scope.base, path, options, result.token)
    // 방금 갱신한 토큰으로도 401 이면 토큰 서명 불일치·무효화 등으로 현재 세션을 이어갈 수 없다.
    // 재시도 도중 다른 탭이 더 새 토큰으로 갱신했으면 그 토큰을 지우지 않고 일시 오류로 돌려준다.
    if (res.status === 401) {
      if (!sameScope(scope, currentScope())) throw STALE_ERROR
      if (getStoredToken() !== result.token) {
        throw { status: 401, error: '인증 정보가 갱신되었습니다. 잠시 후 다시 시도하세요.' }
      }
      notifyAuthExpired()
      throw { status: 401, error: '세션이 만료되었습니다. 다시 로그인하세요.' }
    }
  }

  if (res.status === 204) return undefined as T
  let data: unknown = null
  try {
    data = await res.json()
  } catch {
    if (!res.ok) {
      throw { status: res.status, error: `서버 오류가 발생했습니다 (HTTP ${res.status}). 잠시 후 다시 시도하세요.` }
    }
    throw { status: res.status, error: `서버 응답을 해석할 수 없습니다 (HTTP ${res.status}).` }
  }
  if (!res.ok) {
    const errObj = typeof data === 'object' && data !== null ? (data as Record<string, unknown>) : {}
    throw { ...errObj, status: res.status }
  }
  return data as T
}

export interface AuthResponse {
  status: 'approved' | 'pending' | 'rejected'
  token?: string
  user?: { id: number; email: string; name: string }
  error?: string
}

export interface Partner {
  partner_id: number
  partner_name: string
  is_active: string
}

export interface Account {
  account_id: number
  account_name: string
  partner_id: number
  wbs_id: number
  domain_name: string
  is_active: string
}

export type WaybillType = 'DOMESTIC' | 'OVERSEAS'

export interface ApiAccountOverseas {
  country_code: string
  partner_code: string
  partner_name: string
}

export interface ApiAccount {
  account_id: number
  partner_id: number
  wbs_id: number
  account_name: string
  api_url: string
  // 키 원문은 서버가 내려주지 않는다. 설정 여부와 끝 4자리 힌트만 온다 (쓰기 전용).
  partner_key_set?: boolean
  partner_key_hint?: string
  domain_key_set?: boolean
  domain_key_hint?: string
  domain_name: string
  auth_type: string
  account_type: string
  is_active: string
  delv_type: string
  delv_interval: number
  print_type: string
  // 출력 요청 Body(CJ 고객ID·사업자번호, 우체국 regkey)도 키처럼 쓰기 전용이다. 새 서버는 원문 대신 설정 여부·힌트만 내린다.
  // print_type_req_body 는 원문을 내리던 예전 서버와 같이 쓰기 위해 남겨 둔다.
  print_type_req_body?: string
  print_type_req_body_set?: boolean
  print_type_req_body_hint?: string
  print_content_type?: number  // 출력내용 (0: 일반, 1: 상품출력제외)
  waybill_template?: string
  waybill_type?: WaybillType
  overseas?: ApiAccountOverseas | null
  warehouse_id?: number
  shipper_codes?: string[] | null
  shop_codes?: string[] | null
}

export type ApiAccountOverseasPayload =
  | { waybill_type?: 'DOMESTIC'; overseas?: null }
  | { waybill_type: 'OVERSEAS'; overseas: ApiAccountOverseas }

// 계정 등록·수정 요청. 키는 응답에는 없고 요청에만 있다.
export type ApiAccountInput = Partial<Omit<ApiAccount, 'waybill_type' | 'overseas'>> &
  ApiAccountOverseasPayload & {
    partner_key?: string
    domain_key?: string
  }

export interface Machine {
  machine_id: number
  account_id: number
  partner_id: number
  machine_name: string
  machine_uuid: string
  machine_desc?: string
  role: string
  is_active: string
  printer_main?: string
  printer_aux?: string
  printer_dpi?: number
  printer_width?: number
  printer_height?: number
  printer_orientation?: string
  use_inspection?: string
  shipper_codes?: string[] | null
}

export interface WBS {
  wbs_id: number
  wbs_name: string
  wbs_type: string
  wbs_desc?: string
  is_active: string
}

export interface Shipper {
  shipper_id: number
  partner_id: number
  account_id: number
  shipper_code: string
  shipper_name: string
}

export interface Shop {
  shop_id: number
  partner_id: number
  account_id: number
  shop_code: string
  shop_name: string
}

export interface Warehouse {
  id: number
  name: string
  category_id: string
}

export interface AccountSender {
  account_id?: number
  sender_name: string
  sender_mobile: string
  sender_postno: string
  sender_addr1: string
  sender_addr2?: string
}

export interface APICallLog {
  id: number
  partner_id: number
  account_id: number
  machine_id: number
  full_url: string
  request?: string
  response?: string
  error_msg?: string
  created_at: string
  machine_name?: string
  account_name?: string
  partner_name?: string
}

export interface SystemLog {
  id: number
  machine_id: number
  module: string
  connect_type: string
  level: string
  service: string
  msg: string
  status: number
  uri: string
  method: string
  latency: number
  created_at: string
  machine_name?: string
  partner_id?: number
  partner_name?: string
}

export interface LogPage<T> { total: number; items: T[] }

export interface UnifiedLog {
  log_type: 'api' | 'system'
  log_id: number
  created_at: string        // KST "yyyy-MM-dd HH:mm:ss"
  partner_name: string
  account_name?: string
  machine_name: string
  // api
  full_url?: string
  error_msg?: string
  request?: string
  response?: string
  // system
  level?: string
  module?: string
  service?: string
  msg?: string
  status?: number
  uri?: string
  method?: string
  latency?: number
}

export interface WorkStatCell {
  single: number
  multi: number
  total: number
}

export interface WorkStatResult {
  periods: string[]
  cols: { key: string; name: string }[]
  cells: Record<string, WorkStatCell>
}

export interface OrderHistoryRow {
  id: number
  kind: string
  waybill_no: string
  work_flag: string
  scan_date: string
  machine_name: string
  reprint_count: number
  aux_printed: boolean
  product_cd: string
  product_name: string
  product_option: string
  order_cs: string
  cs_id: string | number
  cs_name: string
  barcode: string
  order_qty: number
  order_no: string
  order_date: string
  collect_date: string
  trans_date: string
  shipper_name: string
  shop_name: string
  recv_name: string
}

export interface OrderHistoryResponse {
  data: OrderHistoryRow[]
  total: number
  waybill_count: number
  product_qty: number
}

export const api = {
  // Auth
  // 로그인. 쿠키 잠금 안에서 보내므로 진행 중인 로그아웃·갱신이 끝난 뒤 나간다 (늦은 응답이 새 쿠키를 지우지 않게).
  // 승인되면 로그인 결과(로그인 ID·토큰) 저장까지 같은 잠금 안에서 마친다 — 잠금을 기다리던 다른 탭의 로그아웃이
  // 잠금을 얻었을 때 이미 새 로그인 ID 를 보고 새 쿠키로 로그아웃하지 않게 (logoutServer 의 ownLoginId).
  // 시작할 때의 백엔드로 보내고, 응답 사이 환경이 바뀌었으면 결과를 버리고 그 백엔드에 생긴 세션을 정리한다.
  // expectedBase: 로그인 버튼을 누를 때의 백엔드. Google 계정 선택 중에 환경이 바뀌었으면 보내지 않는다.
  googleLogin: async (accessToken: string, expectedBase?: string): Promise<AuthResponse> => {
    const base = getApiBase()
    if (expectedBase !== undefined && expectedBase !== base) {
      throw { status: 0, error: ENV_CHANGED_LOGIN_ERROR }
    }
    let status: number
    let data: AuthResponse | null
    let envChanged: boolean
    try {
      ;({ status, data, envChanged } = await withCookieLock(base, async () => {
        // 잠금을 기다리는 사이 환경이 바뀌었으면 보내지 않는다 — 보내면 서버가 그 계정의 기존 리프레시 세션을
        // 새 세션으로 교체해, 다른 브라우저에서 쓰던 그 환경의 세션까지 다음 갱신 때 끊긴다
        if (getApiBase() !== base) return { status: 0, data: null, envChanged: true }
        const r = await withTimeout(async (signal) => {
          const res = await rawFetch(base, '/api/admin/auth/google', {
            method: 'POST',
            body: JSON.stringify({ access_token: accessToken }),
            signal,
          })
          let body: AuthResponse | null = null
          try {
            body = (await res.json()) as AuthResponse
          } catch (e) {
            if (signal.aborted) throw e // 본문 읽는 중 타임아웃
            // JSON 이 아닌 응답 (게이트웨이 오류 페이지 등)
          }
          return { status: res.status, data: body }
        }, LOGIN_TIMEOUT_MS)
        if (getApiBase() !== base) {
          // 그 백엔드에 새로 생긴 세션은 정리한다 (잠금 안이므로 쿠키는 방금 받은 것)
          if (r.status === 200) await sendLogout(base)
          return { ...r, envChanged: true }
        }
        const d = r.data
        if (r.status === 200 && d?.status === 'approved' && d.token && d.user) {
          startLoginId() // 로그인마다 새 ID (토큰 저장보다 먼저 — 다른 탭이 토큰 변경을 볼 때 이미 새 ID)
          saveAuth(d.token, { id: d.user.id, email: d.user.email, name: d.user.name })
        }
        return { ...r, envChanged: false }
      }))
    } catch (e) {
      if (e instanceof DOMException && e.name === 'AbortError') {
        throw { status: 0, error: '로그인 응답이 늦어 중단했습니다. 잠시 후 다시 시도하세요.' }
      }
      throw { status: 0, error: '서버에 연결할 수 없습니다. 잠시 후 다시 시도하세요.' }
    }
    if (envChanged) throw { status: 0, error: ENV_CHANGED_LOGIN_ERROR }
    if (!data) throw { status, error: `서버 오류로 로그인하지 못했습니다 (HTTP ${status}). 잠시 후 다시 시도하세요.` }
    // 본문의 status(pending·rejected)는 authStatus 로 옮기고, status 에는 HTTP 상태를 둔다
    if (status < 200 || status >= 300) throw { ...data, authStatus: data.status, status }
    return data
  },

  getMe: () =>
    request<{ id: number; email: string; name: string; status: string }>(
      '/api/admin/auth/me',
    ),

  // Partners
  getPartners: () => request<Partner[]>('/api/admin/partners'),
  createPartner: (data: { partner_name: string; is_active: string }) =>
    request<Partner>('/api/admin/partners', { method: 'POST', body: JSON.stringify(data) }),
  updatePartner: (id: number, data: { partner_name: string; is_active: string }) =>
    request<Partner>(`/api/admin/partners/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
  deletePartner: (id: number) =>
    request<void>(`/api/admin/partners/${id}`, { method: 'DELETE' }),

  // WBS
  getWBS: () => request<WBS[]>('/api/admin/wbs'),
  createWBS: (data: { wbs_name: string; wbs_type: string; wbs_desc?: string; is_active: string }) =>
    request<WBS>('/api/admin/wbs', { method: 'POST', body: JSON.stringify(data) }),
  updateWBS: (id: number, data: { wbs_name: string; wbs_type: string; wbs_desc?: string; is_active: string }) =>
    request<WBS>(`/api/admin/wbs/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
  deleteWBS: (id: number) =>
    request<void>(`/api/admin/wbs/${id}`, { method: 'DELETE' }),

  // Accounts
  getAccounts: () => request<ApiAccount[]>('/api/admin/accounts'),
  createAccount: (data: ApiAccountInput) =>
    request<ApiAccount>('/api/admin/accounts', { method: 'POST', body: JSON.stringify(data) }),
  // 수정 시 partner_key / domain_key 는 바꿀 때만 싣는다. 빈 값은 서버가 "바꾸지 않음" 으로 무시한다.
  updateAccount: (id: number, data: ApiAccountInput) =>
    request<ApiAccount>(`/api/admin/accounts/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
  deleteAccount: (id: number) =>
    request<void>(`/api/admin/accounts/${id}`, { method: 'DELETE' }),
  updateAccountShippers: (id: number, shipper_codes: string[] | null) =>
    request<void>(`/api/admin/accounts/${id}/partner-edit`, { method: 'PUT', body: JSON.stringify({ shipper_codes }) }),
  updateAccountShops: (id: number, shop_codes: string[] | null) =>
    request<void>(`/api/admin/accounts/${id}/partner-edit`, { method: 'PUT', body: JSON.stringify({ shop_codes }) }),

  // Shippers / Shops / Warehouses
  getShippers: (params: { account_id: number; active_only?: boolean }) =>
    request<Shipper[]>(`/api/admin/shippers?account_id=${params.account_id}&active_only=${params.active_only ?? true}`),
  syncShippers: (account_id: number) =>
    request<{ count: number }>('/api/admin/shippers/sync', { method: 'POST', body: JSON.stringify({ account_id }) }),
  getShops: (params: { account_id: number; active_only?: boolean }) =>
    request<Shop[]>(`/api/admin/shops?account_id=${params.account_id}&active_only=${params.active_only ?? true}`),
  syncShops: (account_id: number) =>
    request<{ count: number }>('/api/admin/shops/sync', { method: 'POST', body: JSON.stringify({ account_id }) }),
  getWarehouses: (account_id: number) =>
    request<Warehouse[]>(`/api/admin/warehouses?account_id=${account_id}`),

  // Account Sender
  getAccountSender: (account_id: number) =>
    request<AccountSender>(`/api/admin/account-sender/${account_id}`),
  saveAccountSender: (data: AccountSender) =>
    request<AccountSender>('/api/admin/account-sender', { method: 'POST', body: JSON.stringify(data) }),
  updateAccountSender: (account_id: number, data: AccountSender) =>
    request<AccountSender>(`/api/admin/account-sender/${account_id}`, { method: 'PUT', body: JSON.stringify(data) }),

  // Machines (read)
  getMachines: () => request<Machine[]>('/api/admin/machines'),
  getMachineLastUsed: () =>
    request<Record<number, string>>('/api/admin/machines/last-used'),

  // Machines (write)
  createMachine: (data: Partial<Machine>) =>
    request<Machine>('/api/admin/machines', { method: 'POST', body: JSON.stringify(data) }),
  updateMachine: (id: number, data: Partial<Machine>) =>
    request<Machine>(`/api/admin/machines/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
  updateMachineRole: (id: number, role: string) =>
    request<void>(`/api/admin/machines/${id}/role`, { method: 'PUT', body: JSON.stringify({ role }) }),

  // Logs
  getAPICallLogs: (params: Record<string, string | number>) =>
    request<LogPage<APICallLog>>(`/api/admin/logs/api-calls?${new URLSearchParams(params as Record<string, string>)}`),
  getSystemLogs: (params: Record<string, string | number>) =>
    request<LogPage<SystemLog>>(`/api/admin/logs/system?${new URLSearchParams(params as Record<string, string>)}`),
  getUnifiedLogs: (params: Record<string, string | number>) =>
    request<LogPage<UnifiedLog>>(`/api/admin/logs?${new URLSearchParams(params as Record<string, string>)}`),
  getAPICallLogDetail: (id: number) =>
    request<{ request: string | null; response: string | null }>(`/api/admin/logs/api-calls/${id}/detail`),
  deleteLogs: (params: { period?: '1y' | '6m' | '3m'; before?: string }) =>
    request<{ system_deleted: number; api_call_deleted: number; cutoff: string }>(
      `/api/admin/logs?${new URLSearchParams(params as Record<string, string>)}`, { method: 'DELETE' },
    ),

  getWorkStats: (params: Record<string, string | number>) =>
    request<WorkStatResult>(`/api/admin/stats/work?${new URLSearchParams(params as Record<string, string>)}`),

  // Order History (작업내역조회) — 백엔드는 admin JWT로 보호되는 아래 경로를 제공해야 함
  getOrderHistory: (params: Record<string, string | number>) =>
    request<OrderHistoryResponse>(`/api/admin/orders/history?${new URLSearchParams(params as Record<string, string>)}`),
  // 단건 삭제(영구) — 백엔드에서 아카이브로 이관 처리
  deleteOrder: (id: number) =>
    request<void>(`/api/admin/orders/${id}`, { method: 'DELETE' }),
}

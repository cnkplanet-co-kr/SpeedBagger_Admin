export interface AuthUser {
  id: number
  email: string
  name: string
}

// 다른 탭의 로그인·로그아웃을 감지하기 위한 키
export const TOKEN_STORAGE_KEY = 'admin_token'

export function saveAuth(token: string, user: AuthUser) {
  localStorage.setItem(TOKEN_STORAGE_KEY, token)
  localStorage.setItem('admin_user', JSON.stringify(user))
}

// 로그인 ID: 구글 로그인마다 새로 만들고, 토큰 갱신 때는 유지한다.
// 같은 계정으로 다시 로그인한 뒤에 도착한 이전 로그인의 401 을 "다른 탭이 갱신한 것"으로 착각해 재시도하지 않게,
// 요청 범위(api.ts AuthScope)에 넣어 비교한다.
const LOGIN_ID_KEY = 'admin_login_id'

export function startLoginId() {
  const buf = new Uint8Array(16)
  crypto.getRandomValues(buf)
  localStorage.setItem(LOGIN_ID_KEY, Array.from(buf, (b) => b.toString(16).padStart(2, '0')).join(''))
}

export function getLoginId(): string | null {
  return localStorage.getItem(LOGIN_ID_KEY)
}

export function clearAuth() {
  localStorage.removeItem(TOKEN_STORAGE_KEY)
  localStorage.removeItem('admin_user')
  localStorage.removeItem(LOGIN_ID_KEY)
}

export function getStoredUser(): AuthUser | null {
  try {
    const raw = localStorage.getItem('admin_user')
    return raw ? JSON.parse(raw) : null
  } catch {
    return null
  }
}

export function getStoredToken(): string | null {
  return localStorage.getItem(TOKEN_STORAGE_KEY)
}

// 세션 만료(리프레시 실패) 알림. App 이 듣고 로그인 화면으로 돌아간다.
export const AUTH_EXPIRED_EVENT = 'admin-auth-expired'

export function notifyAuthExpired() {
  clearAuth()
  window.dispatchEvent(new Event(AUTH_EXPIRED_EVENT))
}

// JWT 는 base64url(-, _, 패딩 없음)이라 atob 전에 표준 base64 로 바꾼다
function decodeBase64Url(seg: string): string {
  const b64 = seg.replace(/-/g, '+').replace(/_/g, '/')
  return atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4))
}

// JWT exp 클레임으로 만료 여부 확인 (디코딩만, 검증 아님)
export function isTokenExpired(token: string): boolean {
  try {
    const payload = JSON.parse(decodeBase64Url(token.split('.')[1]))
    return payload.exp * 1000 < Date.now()
  } catch {
    return true
  }
}

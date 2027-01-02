import { useEffect, useRef, useState } from 'react'
import { BrowserRouter, Routes, Route, Navigate } from 'react-router-dom'
import { ConfigProvider, Modal, Spin } from 'antd'
import { GoogleOAuthProvider } from '@react-oauth/google'
import koKR from 'antd/locale/ko_KR'
import { theme } from './theme'
import LoginPage from './pages/LoginPage'
import AppLayout from './components/AppLayout'
import PartnersPage from './pages/partners/PartnersPage'
import MachinesPage from './pages/machines/MachinesPage'
import WmsPage from './pages/wms/WmsPage'
import AccountsPage from './pages/accounts/AccountsPage'
import MachineSettingsPage from './pages/machine-settings/MachineSettingsPage'
import MonitoringPage from './pages/monitoring/MonitoringPage'
import WorkStatPage from './pages/dashboard/WorkStatPage'
import OrderHistoryPage from './pages/order-history/OrderHistoryPage'
import { getStoredUser, getStoredToken, getLoginId, isTokenExpired, clearAuth, AUTH_EXPIRED_EVENT, TOKEN_STORAGE_KEY } from './lib/auth'
import { logoutServer, refreshAccessToken } from './lib/api'
import { ENV_STORAGE_KEY, getApiBase } from './lib/env'
import type { AuthUser } from './lib/auth'

const GOOGLE_CLIENT_ID = import.meta.env.VITE_GOOGLE_CLIENT_ID ?? ''

export default function App() {
  const [user, setUser] = useState<AuthUser | null>(null)
  const [ready, setReady] = useState(false)
  // storage 이벤트 핸들러(마운트 시 한 번 등록)에서 현재 로그인 여부를 보기 위한 ref
  const loggedInRef = useRef(false)
  // 확인창을 닫을지 판단할 때 비교하는 로그인 ID. 이 탭에서 로그인·로그아웃해도(storage 이벤트가 오지 않는다) 갱신한다.
  const loginIdRef = useRef<string | null>(getLoginId())
  useEffect(() => {
    loggedInRef.current = user !== null
    loginIdRef.current = getLoginId()
  }, [user])

  useEffect(() => {
    let cancelled = false
    async function restore(attempt = 0): Promise<void> {
      const token = getStoredToken()
      const stored = getStoredUser()
      if (token && stored && !isTokenExpired(token)) {
        setUser(stored)
      } else if (stored) {
        // 액세스 토큰(10분)만 만료됐으면 리프레시 쿠키로 세션을 이어간다.
        const result = await refreshAccessToken(token)
        if (cancelled) return
        if (result.kind === 'ok') setUser(getStoredUser())
        else if (result.kind === 'expired') clearAuth()
        // stale: 그새 다른 탭이 로그인 상태를 바꿨다 → 바뀐 상태로 한 번 더 복구한다
        else if (result.kind === 'stale' && attempt === 0) return restore(1)
        // 일시 오류: 화면은 유지하고 다음 API 호출에서 다시 갱신
        else setUser(getStoredUser())
      } else {
        clearAuth()
      }
      if (!cancelled) setReady(true)
    }
    restore()

    // 세션이 바뀌면 열려 있는 확인창(Modal.confirm — 화면 트리 밖에 떠 있어 로그아웃해도 남는다)을 닫는다.
    // 닫히기 전에 눌러도 각 삭제 콜백이 실행 직전에 환경·로그인을 다시 확인한다.
    // 토큰 갱신(로그인 ID 그대로)으로는 닫지 않는다. 토큰이 지워졌으면(다른 탭 로그아웃·만료) 항상 닫는다.
    const closeStaleDialogs = () => {
      const loginId = getLoginId()
      if (!getStoredToken() || loginId !== loginIdRef.current) Modal.destroyAll()
      loginIdRef.current = loginId
    }
    // API 호출 중 세션이 끝나면(리프레시 실패) 로그인 화면으로
    const onExpired = () => {
      Modal.destroyAll()
      loginIdRef.current = getLoginId()
      setUser(null)
    }
    // 다른 탭에서 로그아웃·세션 만료(토큰 삭제) → 이 탭도 로그인 화면. 다른 탭에서 로그인 → 이 탭도 들어간다.
    const onStorage = (e: StorageEvent) => {
      // 다른 탭에서 백엔드 환경을 바꿨다 → 로그인된 화면이 엉뚱한 환경을 가리키지 않게 새로고침.
      // 로그인 화면은 새로고침하지 않는다 (LoginPage 가 표시만 따라간다. 구글 로그인 팝업 도중 끊기지 않게).
      if (e.key === ENV_STORAGE_KEY) {
        if (loggedInRef.current) window.location.reload()
        return
      }
      if (e.key !== TOKEN_STORAGE_KEY && e.key !== null) return
      closeStaleDialogs()
      const stored = getStoredUser()
      if (!getStoredToken() || !stored) setUser(null)
      // 다른 탭에서 다른 계정으로 로그인했으면 이 탭의 사용자도 바꾼다
      else setUser((cur) => (cur && cur.id === stored.id ? cur : stored))
    }
    window.addEventListener(AUTH_EXPIRED_EVENT, onExpired)
    window.addEventListener('storage', onStorage)
    return () => {
      cancelled = true
      window.removeEventListener(AUTH_EXPIRED_EVENT, onExpired)
      window.removeEventListener('storage', onStorage)
    }
  }, [])

  // 세션 복구(refresh) 중 — 최대 수 초 걸릴 수 있어 빈 화면 대신 로딩 표시
  if (!ready) {
    return (
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', minHeight: '100vh' }}>
        <Spin size="large" />
      </div>
    )
  }

  function handleApproved(info: { name: string; email: string }) {
    const stored = getStoredUser()
    if (stored) setUser(stored)
    else setUser({ id: 0, email: info.email, name: info.name })
  }

  function handleLogout() {
    // 기다리지 않는다 — 서버가 느려도 화면은 바로 로그아웃. 그사이 다른 탭이 새로 로그인했으면 그 세션은 끊지 않는다.
    void logoutServer(getApiBase(), getLoginId())
    Modal.destroyAll()
    clearAuth()
    setUser(null)
  }

  return (
    <GoogleOAuthProvider clientId={GOOGLE_CLIENT_ID}>
      <ConfigProvider theme={theme} locale={koKR}>
        {!user ? (
          <LoginPage onApproved={handleApproved} />
        ) : (
          <BrowserRouter basename={import.meta.env.BASE_URL}>
            <Routes>
              <Route element={<AppLayout onLogout={handleLogout} userName={user.name} />}>
                <Route index element={<Navigate to="/machine-status" replace />} />
                <Route path="/partners" element={<PartnersPage />} />
                <Route path="/machine-status" element={<MachinesPage />} />
                <Route path="/wms" element={<WmsPage />} />
                <Route path="/api-accounts" element={<AccountsPage />} />
                <Route path="/machines" element={<MachineSettingsPage />} />
                <Route path="/monitoring" element={<MonitoringPage />} />
                <Route path="/work-stat" element={<WorkStatPage />} />
                <Route path="/order-history" element={<OrderHistoryPage />} />
              </Route>
            </Routes>
          </BrowserRouter>
        )}
      </ConfigProvider>
    </GoogleOAuthProvider>
  )
}

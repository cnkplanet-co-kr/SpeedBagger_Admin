import { useState } from 'react'
import { Outlet, NavLink } from 'react-router-dom'
import { Dropdown, Avatar, Modal, Segmented, message } from 'antd'
import type { MenuProps } from 'antd'
import { DownOutlined, LogoutOutlined } from '@ant-design/icons'
import logo from '../assets/logo.png'
import { getEnv, setEnv, ENV_LABELS, AVAILABLE_ENVS } from '../lib/env'
import type { AppEnv } from '../lib/env'
import { clearAuth } from '../lib/auth'
import { logoutServer, captureAuthScope, isCurrentAuthScope } from '../lib/api'
import type { AuthScope } from '../lib/api'
import styles from './AppLayout.module.css'

interface Props {
  onLogout: () => void
  userName: string
}

export default function AppLayout({ onLogout, userName }: Props) {
  const env = getEnv()
  const isDev = env === 'dev'
  const [switching, setSwitching] = useState(false)

  // 환경 전환: 토큰은 환경별로 다르므로 로그아웃 후 새로고침하여
  // 선택한 백엔드에 다시 로그인하도록 한다.
  // 이전 환경 로그아웃이 끝날 때까지 기다린다. 로그아웃은 쿠키 잠금 안에서 시작되므로, 다른 탭이 잠금을 잡고 있는 동안
  // 새로고침하면 요청이 나가기도 전에 페이지가 닫혀 이전 환경 세션이 남는다.
  // 잠금 안의 요청은 모두 타임아웃(10~15초)이 있어 무한정 기다리지는 않는다. 그동안 토글은 비활성화된다.
  // 로그아웃이 실패하면(서버 오류·연결 실패) 바로 넘어가지 않고 묻는다 — 토글을 다시 누르면 재시도한다.
  // 로그아웃을 기다리는 사이 다른 탭이 로그아웃·다른 환경으로 로그인했으면, 지금 저장된 인증 정보는 이 전환과 무관하다
  // → 지우지 않고(새 로그인을 지우지 않게) 새로고침만 해서 현재 상태를 따라간다.
  async function switchEnv(next: AppEnv) {
    if (next === env || switching) return
    setSwitching(true)
    const scope = captureAuthScope() // 전환을 시작할 때의 환경·로그인
    const base = scope.base // 바꾸기 전 환경
    const hide = message.loading('이전 환경에서 로그아웃하는 중...', 0)
    const result = await logoutServer(base, scope.loginId)
    hide()
    // 기다리는 사이 다른 탭이 로그아웃·재로그인했으면 이 결과는 오래된 것이다 — 성공·실패 모두 여기서 끝내고
    // 새로고침만 해서 현재 상태를 따라간다 (새 로그인을 지우지도, 이전 세션의 실패 확인창을 띄우지도 않는다)
    if (result === 'skipped' || !isCurrentAuthScope(scope)) {
      window.location.reload()
      return
    }
    if (result === 'ok') {
      moveTo(next, scope)
      return
    }
    Modal.confirm({
      title: `${ENV_LABELS[env]} 환경 로그아웃에 실패했습니다`,
      content: `서버 세션이 남아 있을 수 있습니다 (최대 1일 뒤 만료). 취소한 뒤 환경 선택을 다시 누르면 로그아웃을 다시 시도합니다.`,
      okText: `그래도 ${ENV_LABELS[next]}(으)로 전환`,
      cancelText: '취소',
      onOk: () => moveTo(next, scope),
      // 취소뿐 아니라 세션 변경으로 닫혀도(Modal.destroyAll) 불린다 — 토글이 비활성으로 남지 않게
      afterClose: () => setSwitching(false),
    })
  }

  function moveTo(next: AppEnv, scope: AuthScope) {
    if (!isCurrentAuthScope(scope)) {
      window.location.reload()
      return
    }
    // 인증 정보를 먼저 지운다 — 다른 탭이 환경 변경 이벤트로 새로고침할 때 새 환경과 이전 환경의 토큰을 함께 보지 않게
    clearAuth()
    setEnv(next)
    window.location.reload()
  }

  const userMenu: MenuProps = {
    items: [
      {
        key: 'logout',
        icon: <LogoutOutlined />,
        label: '로그아웃',
        onClick: onLogout,
      },
    ],
  }

  return (
    <div className={styles.layout}>
      <nav className={`${styles.topnav} ${isDev ? styles.devMode : ''}`}>
        <div className={styles.brand}>
          <img src={logo} alt="SpeedBagger" className={styles.brandLogo} />
          <span className={styles.adminBadge}>Admin</span>
        </div>

        <div className={styles.navLinks}>
          <div className={styles.navGroup}>
            <NavLink
              to="/machine-status"
              className={() => {
                const path = window.location.pathname
                const isActive = ['/machine-status', '/work-stat', '/order-history'].some(p => path.startsWith(p))
                return `${styles.navTrigger} ${isActive ? styles.active : ''}`
              }}
            >
              대시보드 <DownOutlined className={styles.navArrow} />
            </NavLink>
            <div className={styles.dropdown}>
              <div className={styles.ddHeader}>대시보드 메뉴</div>
              <NavLink to="/machine-status" className={({ isActive }) => `${styles.ddItem} ${isActive ? styles.ddActive : ''}`}>
                <span className={styles.ddIcon}>🖨️</span> 포장기현황
              </NavLink>
              <NavLink to="/work-stat" className={({ isActive }) => `${styles.ddItem} ${isActive ? styles.ddActive : ''}`}>
                <span className={styles.ddIcon}>📊</span> 작업 현황
              </NavLink>
              <NavLink to="/order-history" className={({ isActive }) => `${styles.ddItem} ${isActive ? styles.ddActive : ''}`}>
                <span className={styles.ddIcon}>📋</span> 작업내역조회
              </NavLink>
              <div className={styles.ddFooter}>총 3개 메뉴</div>
            </div>
          </div>

          <div className={styles.navGroup}>
            <NavLink
              to="/partners"
              className={() => {
                const path = window.location.pathname
                const isActive = ['/partners', '/wms', '/api-accounts', '/machines'].some(p => path.startsWith(p))
                return `${styles.navTrigger} ${isActive ? styles.active : ''}`
              }}
            >
              설정 <DownOutlined className={styles.navArrow} />
            </NavLink>
            <div className={styles.dropdown}>
              <div className={styles.ddHeader}>설정 메뉴</div>
              <NavLink to="/partners" className={({ isActive }) => `${styles.ddItem} ${isActive ? styles.ddActive : ''}`}>
                <span className={styles.ddIcon}>🏢</span> 거래처 관리
              </NavLink>
              <NavLink to="/wms" className={({ isActive }) => `${styles.ddItem} ${isActive ? styles.ddActive : ''}`}>
                <span className={styles.ddIcon}>🗄️</span> OMS 마스터
              </NavLink>
              <NavLink to="/api-accounts" className={({ isActive }) => `${styles.ddItem} ${isActive ? styles.ddActive : ''}`}>
                <span className={styles.ddIcon}>🔑</span> API 계정
              </NavLink>
              <NavLink to="/machines" className={({ isActive }) => `${styles.ddItem} ${isActive ? styles.ddActive : ''}`}>
                <span className={styles.ddIcon}>🖨️</span> 포장기 설정
              </NavLink>
              <div className={styles.ddFooter}>총 4개 메뉴</div>
            </div>
          </div>

          <div className={styles.navGroup}>
            <NavLink
              to="/monitoring"
              className={() => {
                const path = window.location.pathname
                const isActive = ['/monitoring'].some(p => path.startsWith(p))
                return `${styles.navTrigger} ${isActive ? styles.active : ''}`
              }}
            >
              모니터링 <DownOutlined className={styles.navArrow} />
            </NavLink>
            <div className={styles.dropdown}>
              <div className={styles.ddHeader}>모니터링 메뉴</div>
              <NavLink to="/monitoring" className={({ isActive }) => `${styles.ddItem} ${isActive ? styles.ddActive : ''}`}>
                <span className={styles.ddIcon}>📋</span> 로그 모니터링
              </NavLink>
              <div className={styles.ddFooter}>총 1개 메뉴</div>
            </div>
          </div>

          <div className={`${styles.navGroup} ${styles.disabled}`}>
            <span className={styles.navTrigger}>리포트 <DownOutlined className={styles.navArrow} /></span>
          </div>
        </div>

        <div className={styles.navRight}>
          <Segmented<AppEnv>
            size="small"
            value={env}
            onChange={switchEnv}
            disabled={switching}
            options={AVAILABLE_ENVS.map((e) => ({ label: ENV_LABELS[e], value: e }))}
            className={isDev ? 'env-switch-dev' : undefined}
          />
          <div className={styles.divider} />
          <Dropdown menu={userMenu} placement="bottomRight">
            <div className={styles.userBtn}>
              <Avatar
                size={30}
                style={{ background: 'linear-gradient(135deg, #1D3A8A, #1530A0)', fontSize: 12, fontWeight: 700 }}
              >
                {userName.charAt(0).toUpperCase()}
              </Avatar>
              <span className={styles.userName}>{userName}</span>
            </div>
          </Dropdown>
        </div>
      </nav>

      <main className={styles.content}>
        <Outlet />
      </main>
    </div>
  )
}

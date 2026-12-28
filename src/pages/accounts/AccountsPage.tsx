import { useState, useEffect, useRef } from 'react'
import {
  Table, Button, Modal, Form, Input, Select, Switch, Space, Tag,
  Alert, Row, Col, Checkbox, Radio, message, Popconfirm, Tooltip,
} from 'antd'
import type { TableColumnsType } from 'antd'
import { PlusOutlined, ReloadOutlined, SyncOutlined, TeamOutlined, ShopOutlined, EnvironmentOutlined } from '@ant-design/icons'
import { useLocation } from 'react-router-dom'
import { api } from '../../lib/api'
import { isWmsAccount, usesWarehouse, buildWbsApiUrl, isSupportedWbsType } from '../../lib/accountType'
import type { ApiAccount, ApiAccountOverseas, ApiAccountOverseasPayload, Partner, WBS, Shipper, Shop } from '../../lib/api'
import styles from './AccountsPage.module.css'

const { TextArea } = Input

const OVERSEAS_COUNTRY_OPTIONS = [
  { value: '', label: '미사용' },
  { value: 'JP', label: 'JP (일본)' },
]

const OVERSEAS_PARTNER_CODE_MIN = 3
const OVERSEAS_PARTNER_CODE_MAX = 20
const OVERSEAS_PARTNER_NAME_MIN = 3
const OVERSEAS_PARTNER_NAME_MAX = 100

function hasControlChar(s: string): boolean {
  for (let i = 0; i < s.length; i += 1) {
    const code = s.charCodeAt(i)
    if (code < 0x20 || code === 0x7f) return true
  }
  return false
}

type NormalizedOverseasState =
  | { waybill_type: 'DOMESTIC'; overseas: null }
  | { waybill_type: 'OVERSEAS'; overseas: ApiAccountOverseas }

function getInitialOverseasState(account: ApiAccount | null): NormalizedOverseasState {
  const countryCode = (account?.overseas?.country_code ?? '').trim().toUpperCase()
  if (account?.waybill_type === 'OVERSEAS' && countryCode) {
    return {
      waybill_type: 'OVERSEAS',
      overseas: {
        country_code: countryCode,
        partner_code: (account.overseas?.partner_code ?? '').trim(),
        partner_name: (account.overseas?.partner_name ?? '').trim(),
      },
    }
  }
  return { waybill_type: 'DOMESTIC', overseas: null }
}

function isOverseasStateEqual(a: NormalizedOverseasState, b: NormalizedOverseasState): boolean {
  if (a.waybill_type !== b.waybill_type) return false
  if (a.waybill_type === 'DOMESTIC' && b.waybill_type === 'DOMESTIC') return true
  if (a.waybill_type === 'OVERSEAS' && b.waybill_type === 'OVERSEAS') {
    return (
      a.overseas.country_code === b.overseas.country_code &&
      a.overseas.partner_code === b.overseas.partner_code &&
      a.overseas.partner_name === b.overseas.partner_name
    )
  }
  return false
}

function buildOverseasPayload(
  initial: NormalizedOverseasState,
  isEdit: boolean,
  isSellmateOms: boolean,
  rawCountryCode: string,
  rawPartnerCode: string,
  rawPartnerName: string,
): ApiAccountOverseasPayload | null {
  const countryCode = rawCountryCode.trim().toUpperCase()
  const next: NormalizedOverseasState =
    isSellmateOms && countryCode
      ? {
          waybill_type: 'OVERSEAS',
          overseas: {
            country_code: countryCode,
            partner_code: rawPartnerCode.trim(),
            partner_name: rawPartnerName.trim(),
          },
        }
      : { waybill_type: 'DOMESTIC', overseas: null }

  if (!isEdit) {
    return next.waybill_type === 'OVERSEAS'
      ? { waybill_type: 'OVERSEAS', overseas: next.overseas }
      : null
  }
  if (isOverseasStateEqual(initial, next)) {
    return null
  }
  return next.waybill_type === 'OVERSEAS'
    ? { waybill_type: 'OVERSEAS', overseas: next.overseas }
    : { waybill_type: 'DOMESTIC', overseas: null }
}

// 저장된 키는 다시 볼 수 없다(쓰기 전용). 끝 4자리로 어떤 키인지만 알려준다.
function keyKeepHint(hint?: string) {
  return `비워 두면 기존 키를 유지합니다${hint ? ` (현재 ${hint})` : ''}`
}

function getApiErrorMessage(e: unknown, fallback: string): string {
  if (typeof e === 'object' && e !== null && 'error' in e) {
    const msg = (e as { error?: unknown }).error
    if (typeof msg === 'string' && msg) return msg
  }
  return fallback
}

function nextAccountSeq(map: Map<number, number>, accountId: number): number {
  const next = (map.get(accountId) ?? 0) + 1
  map.set(accountId, next)
  return next
}

export default function AccountsPage() {
  const location = useLocation()
  const appliedState = useRef(false)
  const [accounts, setAccounts] = useState<ApiAccount[]>([])
  const [partners, setPartners] = useState<Partner[]>([])
  const [wbsList, setWbsList] = useState<WBS[]>([])
  const [selectedPartnerId, setSelectedPartnerId] = useState<number | null>(null)
  const [loading, setLoading] = useState(false)

  // 수정 모달
  const [modalOpen, setModalOpen] = useState(false)
  const [editing, setEditing] = useState<ApiAccount | null>(null)
  const [saving, setSaving] = useState(false)
  const initialOverseasRef = useRef<NormalizedOverseasState>({ waybill_type: 'DOMESTIC', overseas: null })
  const [fetchedWarehouses, setFetchedWarehouses] = useState<{ id: number; name: string }[]>([])
  const [editShippers, setEditShippers] = useState<Shipper[]>([])
  const [editShops, setEditShops] = useState<Shop[]>([])
  const [syncingShipperIds, setSyncingShipperIds] = useState<Set<number>>(() => new Set())
  const [syncingShopIds, setSyncingShopIds] = useState<Set<number>>(() => new Set())
  const syncingShipperIdsRef = useRef<Set<number>>(new Set())
  const syncingShopIdsRef = useRef<Set<number>>(new Set())
  const loadAccountsSeqRef = useRef(0)
  const shipperFetchSeqRef = useRef<Map<number, number>>(new Map())
  const shopFetchSeqRef = useRef<Map<number, number>>(new Map())
  const activeEditAccountIdRef = useRef<number | null>(null)
  const activeShipperAccountIdRef = useRef<number | null>(null)
  const activeShopAccountIdRef = useRef<number | null>(null)
  const [form] = Form.useForm()

  // 화주 모달 (테이블 버튼)
  const [shipperModalOpen, setShipperModalOpen] = useState(false)
  const [shipperAccount, setShipperAccount] = useState<ApiAccount | null>(null)
  const [shippers, setShippers] = useState<Shipper[]>([])
  const [shipperSaving, setShipperSaving] = useState(false)
  const [shipperForm] = Form.useForm()

  // 판매처 모달 (테이블 버튼)
  const [shopModalOpen, setShopModalOpen] = useState(false)
  const [shopAccount, setShopAccount] = useState<ApiAccount | null>(null)
  const [shops, setShops] = useState<Shop[]>([])
  const [shopSaving, setShopSaving] = useState(false)
  const [shopForm] = Form.useForm()

  // 주소 모달 (테이블 버튼 + 수정모달 내부 버튼)
  const [addressModalOpen, setAddressModalOpen] = useState(false)
  const [addressAccount, setAddressAccount] = useState<ApiAccount | null>(null)
  const [hasSenderAddress, setHasSenderAddress] = useState(false)
  const [addressForm] = Form.useForm()

  const wbsId = Form.useWatch('wbs_id', form)
  const printType = Form.useWatch('print_type', form)
  const accountType = Form.useWatch('account_type', form)
  const authType = Form.useWatch('auth_type', form)
  const domainName = Form.useWatch('domain_name', form)
  const overseasCountryCode = ((Form.useWatch('overseas_country_code', form) as string | undefined) ?? '').trim().toUpperCase()
  const overseasCountryOptions =
    overseasCountryCode && !OVERSEAS_COUNTRY_OPTIONS.some(opt => opt.value === overseasCountryCode)
      ? [...OVERSEAS_COUNTRY_OPTIONS, { value: overseasCountryCode, label: `${overseasCountryCode} (미등록)` }]
      : OVERSEAS_COUNTRY_OPTIONS
  // 키 입력이 필요한 경우: 신규 등록, 저장된 키가 없음, 키 유형(query↔bearer)을 바꿔 기존 키의 의미가 달라짐
  const keyRequired = (saved?: boolean) => !editing || !saved || authType !== editing.auth_type
  // 출력 요청 Body 입력이 필요한 경우: 신규 등록, 저장된 Body 없음, 출력 유형을 바꿔 기존 Body 를 쓸 수 없음
  const reqBodyRequired = !editing || !editing.print_type_req_body_set || printType !== editing.print_type
  const selectedWbs = wbsList.find(w => w.wbs_id === wbsId)
  const generatedApiUrl = selectedWbs ? buildWbsApiUrl(selectedWbs.wbs_type, domainName) : ''
  const normalizedWbsType = (selectedWbs?.wbs_type ?? '').trim().toLowerCase()
  const hasWarehouse = usesWarehouse(selectedWbs?.wbs_type)
  const isEzadmin = normalizedWbsType === 'ezadmin'
  const isSellmateWms = normalizedWbsType === 'sellmate-wms'
  const isSellmate = ['sellmate', 'sellmate-wms'].includes(normalizedWbsType)
  // 해외 운송장 정보는 셀메이트(wbs_type=sellmate)에서만 표시한다.
  const isSellmateOms = normalizedWbsType === 'sellmate'
  const isOverseas = isSellmateOms && Boolean(overseasCountryCode)
  // 출력내용(상품출력제외)은 국내 셀메이트(sellmate / sellmate-wms) 계정에서만 쓴다. 타 OMS 또는 해외로 저장하면 handleSubmit 에서 0 으로 내린다.
  const showPrintContentType = isSellmate && !isOverseas
  const showReqBody = printType === 'CJ' || printType === 'PO'

  const editingAccountId = editing?.account_id ?? null
  const editingWbsId = editing?.wbs_id ?? null

  useEffect(() => {
    activeEditAccountIdRef.current = modalOpen ? (editing?.account_id ?? null) : null
  }, [modalOpen, editing?.account_id])

  useEffect(() => {
    activeShipperAccountIdRef.current = shipperModalOpen ? (shipperAccount?.account_id ?? null) : null
  }, [shipperModalOpen, shipperAccount?.account_id])

  useEffect(() => {
    activeShopAccountIdRef.current = shopModalOpen ? (shopAccount?.account_id ?? null) : null
  }, [shopModalOpen, shopAccount?.account_id])

  useEffect(() => {
    if (!modalOpen || !selectedWbs) return
    // 기존 계정의 미지원 OMS는 저장된 api_url을 비우지 않아 비활성화 등 무관한 수정이 가능하도록 유지한다.
    if (editingAccountId !== null && !isSupportedWbsType(selectedWbs.wbs_type) && editingWbsId === wbsId) return
    const generated = buildWbsApiUrl(selectedWbs.wbs_type, domainName)
    form.setFieldValue('api_url', generated)
  }, [modalOpen, selectedWbs?.wbs_type, domainName, editingAccountId, editingWbsId, wbsId, form])

  // sellmate-wms 는 화주가 여럿인 3PL 창고를 전제로 하므로 계정 유형 기본값을 WMS(3PL) 로 둔다.
  // 신규 등록이거나 수정 중에 OMS 를 바꾼 경우에만 — 저장된 계정을 열자마자 유형을 덮지 않는다.
  // 기본값일 뿐이라 관리자가 ONE 으로 바꾸는 것은 막지 않는다.
  useEffect(() => {
    if (isSellmateWms && (editingAccountId === null || editingWbsId !== wbsId)) form.setFieldValue('account_type', 'WMS')
  }, [isSellmateWms, wbsId, editingAccountId, editingWbsId, form])

  // 해외 운송장으로 전환되면 숨겨지는 출력내용(상품출력제외) 체크 상태를 즉시 0으로 내려
  // 국가코드를 지워 국내로 되돌렸을 때 이전 체크가 남아 보이는 혼란을 방지한다.
  useEffect(() => {
    if (modalOpen && isOverseas) form.setFieldValue('print_content_type', 0)
  }, [modalOpen, isOverseas, form])

  async function loadBasic() {
    const [p, w] = await Promise.all([api.getPartners(), api.getWBS()])
    setPartners(p)
    setWbsList(w)
  }

  async function loadAccounts() {
    const seq = ++loadAccountsSeqRef.current
    setLoading(true)
    try {
      const list = await api.getAccounts()
      if (seq !== loadAccountsSeqRef.current) return
      setAccounts(list)
      setEditing(prev => (prev ? list.find(a => a.account_id === prev.account_id) ?? prev : prev))
      setShipperAccount(prev => (prev ? list.find(a => a.account_id === prev.account_id) ?? prev : prev))
      setShopAccount(prev => (prev ? list.find(a => a.account_id === prev.account_id) ?? prev : prev))
    }
    catch {
      if (seq === loadAccountsSeqRef.current) {
        message.error('계정 목록을 불러오는 데 실패했습니다.')
      }
    }
    finally {
      if (seq === loadAccountsSeqRef.current) setLoading(false)
    }
  }

  async function handleFetchEditShippers(accountId: number) {
    const seq = nextAccountSeq(shipperFetchSeqRef.current, accountId)
    try {
      const data = await api.getShippers({ account_id: accountId })
      if (seq !== shipperFetchSeqRef.current.get(accountId) || activeEditAccountIdRef.current !== accountId) return
      setEditShippers(data)
      message.success(`${data.length}개 화주를 불러왔습니다.`)
    } catch (e: unknown) {
      if (seq !== shipperFetchSeqRef.current.get(accountId) || activeEditAccountIdRef.current !== accountId) return
      message.error(getApiErrorMessage(e, '화주 목록을 불러오는 데 실패했습니다.'))
    }
  }

  async function handleFetchEditShops(accountId: number) {
    const seq = nextAccountSeq(shopFetchSeqRef.current, accountId)
    try {
      const data = await api.getShops({ account_id: accountId })
      if (seq !== shopFetchSeqRef.current.get(accountId) || activeEditAccountIdRef.current !== accountId) return
      setEditShops(data)
      message.success(`${data.length}개 판매처를 불러왔습니다.`)
    } catch (e: unknown) {
      if (seq !== shopFetchSeqRef.current.get(accountId) || activeEditAccountIdRef.current !== accountId) return
      message.error(getApiErrorMessage(e, '판매처 목록을 불러오는 데 실패했습니다.'))
    }
  }

  async function handleSyncShippers(accountId: number) {
    if (syncingShipperIdsRef.current.has(accountId)) return
    syncingShipperIdsRef.current.add(accountId)
    setSyncingShipperIds(new Set(syncingShipperIdsRef.current))
    const toastKey = `syncS-${accountId}`
    message.loading({ content: '수집 중...', key: toastKey, duration: 0 })
    try {
      let r: { count: number }
      try {
        r = await api.syncShippers(accountId)
      } catch (e: unknown) {
        message.error({ content: getApiErrorMessage(e, '화주 수집에 실패했습니다.'), key: toastKey })
        return
      }
      message.success({ content: `화주 수집 완료 (${r.count}건)`, key: toastKey })
      const seq = nextAccountSeq(shipperFetchSeqRef.current, accountId)
      try {
        const data = await api.getShippers({ account_id: accountId })
        if (seq === shipperFetchSeqRef.current.get(accountId)) {
          if (activeEditAccountIdRef.current === accountId) setEditShippers(data)
          if (activeShipperAccountIdRef.current === accountId) setShippers(data)
        }
      } catch {
        if (activeEditAccountIdRef.current === accountId || activeShipperAccountIdRef.current === accountId) {
          message.warning('화주 수집은 완료됐지만 목록 갱신에 실패했습니다. 조회를 눌러주세요.')
        }
      } finally {
        void loadAccounts()
      }
    } finally {
      syncingShipperIdsRef.current.delete(accountId)
      setSyncingShipperIds(new Set(syncingShipperIdsRef.current))
    }
  }

  async function handleSyncShops(accountId: number) {
    if (syncingShopIdsRef.current.has(accountId)) return
    syncingShopIdsRef.current.add(accountId)
    setSyncingShopIds(new Set(syncingShopIdsRef.current))
    const toastKey = `syncSh-${accountId}`
    message.loading({ content: '수집 중...', key: toastKey, duration: 0 })
    try {
      let r: { count: number }
      try {
        r = await api.syncShops(accountId)
      } catch (e: unknown) {
        message.error({ content: getApiErrorMessage(e, '판매처 수집에 실패했습니다.'), key: toastKey })
        return
      }
      message.success({ content: `판매처 수집 완료 (${r.count}건)`, key: toastKey })
      const seq = nextAccountSeq(shopFetchSeqRef.current, accountId)
      try {
        const data = await api.getShops({ account_id: accountId })
        if (seq === shopFetchSeqRef.current.get(accountId)) {
          if (activeEditAccountIdRef.current === accountId) setEditShops(data)
          if (activeShopAccountIdRef.current === accountId) setShops(data)
        }
      } catch {
        if (activeEditAccountIdRef.current === accountId || activeShopAccountIdRef.current === accountId) {
          message.warning('판매처 수집은 완료됐지만 목록 갱신에 실패했습니다. 조회를 눌러주세요.')
        }
      } finally {
        void loadAccounts()
      }
    } finally {
      syncingShopIdsRef.current.delete(accountId)
      setSyncingShopIds(new Set(syncingShopIdsRef.current))
    }
  }

  useEffect(() => {
    loadBasic()
    loadAccounts()
  }, [])

  useEffect(() => {
    if (!appliedState.current && location.state?.partnerId) {
      setSelectedPartnerId(location.state.partnerId)
      appliedState.current = true
    }
  }, [location.state])

  const filteredAccounts = accounts.filter(a => a.partner_id === selectedPartnerId)

  // ── 계정 추가/수정 ──────────────────────────────────────────
  function openAdd() {
    if (!selectedPartnerId) { message.warning('거래처를 먼저 선택해주세요.'); return }
    setEditing(null)
    initialOverseasRef.current = { waybill_type: 'DOMESTIC', overseas: null }
    setFetchedWarehouses([])
    setEditShippers([])
    setEditShops([])
    form.resetFields()
    form.setFieldsValue({
      partner_id: selectedPartnerId,
      is_active: 'Y',
      account_type: 'ONE',
      delv_type: '0',
      print_type: '',
      print_content_type: 0,
      auth_type: 'query',
      overseas_country_code: '',
      overseas_partner_code: '',
      overseas_partner_name: '',
    })
    setModalOpen(true)
  }

  async function openEdit(r: ApiAccount) {
    const wbs = wbsList.find(w => w.wbs_id === r.wbs_id)
    // wbsList 로딩 순서와 무관하게 서버 응답 기준으로 해외 설정 초기값을 고정한다.
    const initialOverseas = getInitialOverseasState(r)
    initialOverseasRef.current = initialOverseas
    setEditing(r)
    setFetchedWarehouses([])
    setEditShippers([])
    setEditShops([])
    form.resetFields()
    form.setFieldsValue({
      ...r,
      overseas_country_code: initialOverseas.waybill_type === 'OVERSEAS' ? initialOverseas.overseas.country_code : '',
      overseas_partner_code: initialOverseas.waybill_type === 'OVERSEAS' ? initialOverseas.overseas.partner_code : '',
      overseas_partner_name: initialOverseas.waybill_type === 'OVERSEAS' ? initialOverseas.overseas.partner_name : '',
      print_type_req_body: r.print_type_req_body
        ? (typeof r.print_type_req_body === 'object' ? JSON.stringify(r.print_type_req_body, null, 2) : r.print_type_req_body)
        : '',
    })
    setModalOpen(true)
    if (usesWarehouse(wbs?.wbs_type)) {
      try { setFetchedWarehouses(await api.getWarehouses(r.account_id)) } catch { /* ignore */ }
    }
  }

  async function handleDelete(id: number) {
    try { await api.deleteAccount(id); message.success('삭제되었습니다.'); loadAccounts() }
    catch { message.error('삭제에 실패했습니다.') }
  }

  async function handleSubmit() {
    const values = await form.validateFields()
    values.partner_id = Number(values.partner_id)
    if (typeof values.domain_name === 'string') {
      values.domain_name = values.domain_name.trim()
    }
    // 기존 미지원 OMS 계정의 무관한 수정(예: 사용 비활성화) 시 변경되지 않은 엔드포인트 필드는 제외한다.
    if (editing && selectedWbs && !isSupportedWbsType(selectedWbs.wbs_type) && values.wbs_id === editing.wbs_id) {
      if (values.api_url === editing.api_url) delete values.api_url
      if (values.domain_name === editing.domain_name) delete values.domain_name
      delete values.wbs_id
    }
    // 해외 운송장 폼 보조 필드는 API 요청 본문에서 제거한다.
    const rawCountryCode = String(values.overseas_country_code ?? '')
    const rawPartnerCode = String(values.overseas_partner_code ?? '')
    const rawPartnerName = String(values.overseas_partner_name ?? '')
    delete values.overseas_country_code
    delete values.overseas_partner_code
    delete values.overseas_partner_name
    delete values.waybill_type
    delete values.overseas

    // 출력내용 칸은 국내 sellmate 계열에서만 보여 숨겨지면 요청에서 빠지고 서버는 기존 값을 유지한다.
    // sellmate 에서 상품출력제외를 켠 뒤 다른 OMS 또는 해외 운송장으로 바꾸면 1 이 남으므로 0 으로 내린다.
    // WBS 목록을 아직 못 받아 종류를 모를 때는 건드리지 않는다.
    if (selectedWbs && !showPrintContentType) values.print_content_type = 0
    // 해외 운송장 정보는 초기값과 비교해 실제 변경이 있을 때만 후속 처리한다.
    // 최종 저장 OMS 가 sellmate 이면 선택된 국가값에 따라, 타 OMS 이면 국내(삭제) 기준으로 비교한다.
    // WBS 목록을 아직 못 받아 종류를 모를 때는 기존 값을 건드리지 않는다.
    if (selectedWbs) {
      const overseasPayload = buildOverseasPayload(
        initialOverseasRef.current,
        Boolean(editing),
        isSellmateOms,
        rawCountryCode,
        rawPartnerCode,
        rawPartnerName,
      )
      if (overseasPayload) {
        values.waybill_type = overseasPayload.waybill_type
        values.overseas = overseasPayload.overseas
      }
    }
    // 키는 쓰기 전용이라 수정 폼에서 비어 있다. 비워 두면 요청에서 빼서 기존 키를 유지한다.
    for (const k of ['partner_key', 'domain_key'] as const) {
      if (!values[k]?.trim()) delete values[k]
    }
    // 출력 요청 Body 도 쓰기 전용이다. 비워 두면 요청에서 빼서 기존 값을 유지한다.
    if (!values.print_type_req_body?.trim()) delete values.print_type_req_body
    if (values.print_type_req_body) {
      try { values.print_type_req_body = JSON.parse(values.print_type_req_body) }
      catch { message.error('출력 유형 요청 Body가 올바른 JSON 형식이 아닙니다.'); return }
    }
    setSaving(true)
    try {
      editing ? await api.updateAccount(editing.account_id, values) : await api.createAccount(values)
      message.success('저장되었습니다.')
      setModalOpen(false)
      loadAccounts()
    } catch (e: any) { message.error({ content: e?.error ?? '저장에 실패했습니다.', duration: 8 }) }
    finally { setSaving(false) }
  }

  // ── 화주 모달 ────────────────────────────────────────────────
  async function openShipperModal(r: ApiAccount) {
    activeShipperAccountIdRef.current = r.account_id
    setShipperAccount(r)
    setShippers([])
    shipperForm.resetFields()
    shipperForm.setFieldsValue({ shipper_codes: r.shipper_codes ?? [] })
    setShipperModalOpen(true)
    const seq = nextAccountSeq(shipperFetchSeqRef.current, r.account_id)
    try {
      const data = await api.getShippers({ account_id: r.account_id })
      if (seq !== shipperFetchSeqRef.current.get(r.account_id) || activeShipperAccountIdRef.current !== r.account_id) return
      setShippers(data)
    } catch {
      if (seq !== shipperFetchSeqRef.current.get(r.account_id) || activeShipperAccountIdRef.current !== r.account_id) return
      message.error('화주 목록을 불러오는 데 실패했습니다.')
    }
  }

  async function handleShipperSave() {
    if (!shipperAccount) return
    const values = shipperForm.getFieldsValue()
    const codes = values.shipper_codes?.length ? values.shipper_codes : null
    setShipperSaving(true)
    try {
      await api.updateAccountShippers(shipperAccount.account_id, codes)
      message.success('화주 설정이 저장되었습니다.')
      setShipperModalOpen(false)
      loadAccounts()
    } catch (e: any) {
      // 서버가 막은 이유(화주를 쓰는 포장기 목록)를 그대로 보여준다. 문구가 길어 기본 3초로는 짧다.
      message.error({ content: e?.error ?? '저장에 실패했습니다.', duration: 8 })
    }
    finally { setShipperSaving(false) }
  }

  // ── 판매처 모달 ──────────────────────────────────────────────
  async function openShopModal(r: ApiAccount) {
    activeShopAccountIdRef.current = r.account_id
    setShopAccount(r)
    setShops([])
    shopForm.resetFields()
    shopForm.setFieldsValue({ shop_codes: r.shop_codes ?? [] })
    setShopModalOpen(true)
    const seq = nextAccountSeq(shopFetchSeqRef.current, r.account_id)
    try {
      const data = await api.getShops({ account_id: r.account_id })
      if (seq !== shopFetchSeqRef.current.get(r.account_id) || activeShopAccountIdRef.current !== r.account_id) return
      setShops(data)
    } catch {
      if (seq !== shopFetchSeqRef.current.get(r.account_id) || activeShopAccountIdRef.current !== r.account_id) return
      message.error('판매처 목록을 불러오는 데 실패했습니다.')
    }
  }

  async function handleShopSave() {
    if (!shopAccount) return
    const values = shopForm.getFieldsValue()
    const codes = values.shop_codes?.length ? values.shop_codes : null
    setShopSaving(true)
    try {
      await api.updateAccountShops(shopAccount.account_id, codes)
      message.success('판매처 설정이 저장되었습니다.')
      setShopModalOpen(false)
      loadAccounts()
    } catch { message.error('저장에 실패했습니다.') }
    finally { setShopSaving(false) }
  }

  // ── 주소 모달 ────────────────────────────────────────────────
  async function openAddressModal(r: ApiAccount) {
    setAddressAccount(r)
    setHasSenderAddress(false)
    addressForm.resetFields()
    setAddressModalOpen(true)
    try {
      const sender = await api.getAccountSender(r.account_id)
      addressForm.setFieldsValue(sender)
      setHasSenderAddress(true)
    } catch { /* 아직 없음 */ }
  }

  async function handleAddressSave() {
    if (!addressAccount) return
    const values = addressForm.getFieldsValue()
    try {
      if (hasSenderAddress) {
        await api.updateAccountSender(addressAccount.account_id, values)
      } else {
        await api.saveAccountSender({ account_id: addressAccount.account_id, ...values })
      }
      setHasSenderAddress(true)
      setAddressModalOpen(false)
      message.success('송하인 주소가 저장되었습니다.')
    } catch { message.error('송하인 주소 저장에 실패했습니다.') }
  }

  // ── 테이블 컬럼 ──────────────────────────────────────────────
  const columns: TableColumnsType<ApiAccount> = [
    { title: 'ID', dataIndex: 'account_id', width: 60 },
    { title: '계정명', dataIndex: 'account_name', width: 180, render: v => <span style={{ fontWeight: 600 }}>{v}</span> },
    { title: 'WBS', dataIndex: 'wbs_id', render: id => wbsList.find(w => w.wbs_id === id)?.wbs_name ?? '-' },
    { title: '계정 유형', dataIndex: 'account_type', width: 100, render: v => v === 'ONE' ? '화주' : 'WMS(3PL)' },
    {
      title: '출력 유형', dataIndex: 'print_type', width: 110,
      render: v => v === 'CJ' ? <Tag color="orange">CJ대한통운</Tag>
        : v === 'PO' ? <Tag color="green">우체국</Tag>
        : <span style={{ color: '#9CA3AF', fontSize: 12 }}>자동</span>,
    },
    {
      title: '상태', dataIndex: 'is_active', width: 80,
      render: v => v === 'Y'
        ? <Tag color="success" style={{ borderRadius: 99 }}>사용</Tag>
        : <Tag color="error" style={{ borderRadius: 99 }}>중지</Tag>,
    },
    {
      title: '관리', key: 'action', width: 220,
      render: (_, r) => (
        <Space size={4} wrap>
          <Button size="small" onClick={() => openEdit(r)}>수정</Button>
          {isWmsAccount(r.account_type) && (
            <Tooltip title="화주 관리">
              <Button size="small" icon={<TeamOutlined />} onClick={() => openShipperModal(r)}>
                화주{(r.shipper_codes?.length ?? 0) > 0 && <Tag color="blue" style={{ marginLeft: 4, lineHeight: '14px' }}>{r.shipper_codes!.length}</Tag>}
              </Button>
            </Tooltip>
          )}
          <Tooltip title="판매처 관리">
            <Button size="small" icon={<ShopOutlined />} onClick={() => openShopModal(r)}>
              판매처{(r.shop_codes?.length ?? 0) > 0 && <Tag color="blue" style={{ marginLeft: 4, lineHeight: '14px' }}>{r.shop_codes!.length}</Tag>}
            </Button>
          </Tooltip>
          {(r.print_type === 'CJ' || r.print_type === 'PO') && (
            <Tooltip title="송하인 주소">
              <Button size="small" icon={<EnvironmentOutlined />} onClick={() => openAddressModal(r)}>주소</Button>
            </Tooltip>
          )}
          <Popconfirm title="계정을 삭제하시겠습니까?" onConfirm={() => handleDelete(r.account_id)} okText="삭제" cancelText="취소" okButtonProps={{ danger: true }}>
            <Button size="small" danger>삭제</Button>
          </Popconfirm>
        </Space>
      ),
    },
  ]

  return (
    <div>
      <div className={styles.pageHeader}>
        <div>
          <h1 className={styles.title}>API 계정</h1>
          <p className={styles.desc}>WMS 연동 API 계정을 거래처별로 관리합니다.</p>
        </div>
      </div>

      <div className={styles.filterBar}>
        <Space>
          <span style={{ fontWeight: 600 }}>거래처 선택 (필수):</span>
          <Select style={{ width: 220 }} placeholder="거래처를 선택하세요" value={selectedPartnerId} onChange={setSelectedPartnerId}
            options={partners.map(p => ({ value: p.partner_id, label: p.partner_name }))} />
        </Space>
        <Space>
          <Button icon={<ReloadOutlined />} onClick={loadAccounts} loading={loading}>새로고침</Button>
          <Button type="primary" icon={<PlusOutlined />} onClick={openAdd} disabled={!selectedPartnerId}>계정 추가</Button>
        </Space>
      </div>

      <div className={styles.tableWrap}>
        {selectedPartnerId
          ? <Table columns={columns} dataSource={filteredAccounts} rowKey="account_id" loading={loading} pagination={{ size: 'small', pageSize: 20 }} />
          : <Alert message="거래처를 선택하면 API 계정 목록이 표시됩니다." type="info" showIcon style={{ margin: 24 }} />}
      </div>

      {/* ── 계정 추가/수정 모달 ── */}
      <Modal title={editing ? 'API 계정 수정' : 'API 계정 추가'} open={modalOpen} onCancel={() => setModalOpen(false)}
        onOk={handleSubmit} confirmLoading={saving} width={700} destroyOnClose>
        <Form form={form} layout="vertical" style={{ marginTop: 12 }}
          onValuesChange={(changed, all) => {
            if ('domain_name' in changed || 'wbs_id' in changed) {
              const wbs = wbsList.find(w => w.wbs_id === all.wbs_id)
              if (all.domain_name && wbs) form.setFieldsValue({ account_name: `${all.domain_name} ${wbs.wbs_name}` })
            }
          }}>
          <Form.Item name="partner_id" hidden><Input /></Form.Item>
          <Form.Item name="account_name" hidden><Input /></Form.Item>
          <Row gutter={16}>
            <Col span={10}>
              <Form.Item label="소속 거래처">
                <Input value={partners.find(p => p.partner_id === selectedPartnerId)?.partner_name} disabled />
              </Form.Item>
            </Col>
            <Col span={10}>
              <Form.Item name="domain_name" label="도메인명" rules={[
                { required: true, message: '도메인명을 입력해주세요' },
                ...(isSellmate ? [{
                  validator: (_: unknown, value: string) => {
                    const v = (value ?? '').trim()
                    if (!v) return Promise.resolve()
                    if (v.includes('..')) return Promise.reject(new Error('도메인명에 연속된 점(..)을 사용할 수 없습니다'))
                    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(v)) return Promise.reject(new Error('도메인명은 영문·숫자로 시작하고 영문, 숫자, ., _, - 만 사용할 수 있습니다'))
                    return Promise.resolve()
                  },
                }] : []),
              ]}>
                <Input placeholder="예: sabang.net" />
              </Form.Item>
            </Col>
            <Col span={4}>
              <Form.Item name="is_active" label="사용" valuePropName="checked"
                getValueProps={v => ({ checked: v === 'Y' })} getValueFromEvent={checked => checked ? 'Y' : 'N'}>
                <Switch />
              </Form.Item>
            </Col>
          </Row>
          <Row gutter={16}>
            <Col span={12}>
              <Form.Item name="account_type" label="계정 유형" rules={[{ required: true }]}>
                <Select options={[{ value: 'ONE', label: '화주' }, { value: 'WMS', label: 'WMS(3PL)' }]} />
              </Form.Item>
            </Col>
            <Col span={12}>
              <Form.Item name="wbs_id" label="OMS" rules={[{ required: true, message: 'OMS를 선택해주세요' }]}>
                <Select placeholder="OMS 선택" options={wbsList.map(w => ({ value: w.wbs_id, label: isSupportedWbsType(w.wbs_type) ? w.wbs_name : `${w.wbs_name} (미지원)`, disabled: !isSupportedWbsType(w.wbs_type) }))} />
              </Form.Item>
            </Col>
          </Row>
          {editing && isWmsAccount(accountType) && (
            <div className={styles.sectionBox}>
              <div style={{ marginBottom: 8, display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <Space size={6}>
                  <span style={{ fontWeight: 600 }}>화주 선택</span>
                  {(editing.shipper_codes?.length ?? 0) > 0 && <Tag color="blue">{editing.shipper_codes!.length}개 선택됨</Tag>}
                </Space>
                <Space>
                  <Button size="small" disabled={syncingShipperIds.has(editing.account_id)}
                    onClick={() => handleFetchEditShippers(editing.account_id)}>조회</Button>
                  <Button size="small" icon={<SyncOutlined />} loading={syncingShipperIds.has(editing.account_id)}
                    onClick={() => handleSyncShippers(editing.account_id)}>수집</Button>
                </Space>
              </div>
              {editShippers.length > 0 && (
                <Form.Item name="shipper_codes">
                  <Checkbox.Group style={{ width: '100%' }}>
                    <Row>{editShippers.map(s => (
                      <Col span={12} key={s.shipper_code}>
                        <Checkbox value={s.shipper_code}>{s.shipper_name} ({s.shipper_code})</Checkbox>
                      </Col>
                    ))}</Row>
                  </Checkbox.Group>
                </Form.Item>
              )}
            </div>
          )}

          {editing && (
            <div className={styles.sectionBox}>
              <div style={{ marginBottom: 8, display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <Space size={6}>
                  <span style={{ fontWeight: 600 }}>판매처 선택</span>
                  {(editing.shop_codes?.length ?? 0) > 0 && <Tag color="blue">{editing.shop_codes!.length}개 선택됨</Tag>}
                </Space>
                <Space>
                  <Button size="small" disabled={syncingShopIds.has(editing.account_id)}
                    onClick={() => handleFetchEditShops(editing.account_id)}>조회</Button>
                  <Button size="small" icon={<SyncOutlined />} loading={syncingShopIds.has(editing.account_id)}
                    onClick={() => handleSyncShops(editing.account_id)}>수집</Button>
                </Space>
              </div>
              {editShops.length > 0 && (
                <Form.Item name="shop_codes">
                  <Checkbox.Group style={{ width: '100%' }}>
                    <Row>{editShops.map(s => (
                      <Col span={12} key={s.shop_code}>
                        <Checkbox value={s.shop_code}>{s.shop_name} ({s.shop_code})</Checkbox>
                      </Col>
                    ))}</Row>
                  </Checkbox.Group>
                </Form.Item>
              )}
            </div>
          )}

          {hasWarehouse ? (
            <Form.Item name="warehouse_id" label="창고">
              <Select placeholder="창고 선택" options={fetchedWarehouses.map(w => ({ value: w.id, label: w.name }))}
                onDropdownVisibleChange={async open => {
                  if (open && fetchedWarehouses.length === 0 && editing)
                    setFetchedWarehouses(await api.getWarehouses(editing.account_id))
                }} />
            </Form.Item>
          ) : (
            <Form.Item name="waybill_template" label="운송장 템플릿">
              <Input placeholder="템플릿 ID (선택)" />
            </Form.Item>
          )}
          {isSellmateOms && (
            <Form.Item label="해외 운송장 정보" style={{ marginBottom: 16 }}>
              <div className={styles.waybillOverseasRow} role="group" aria-label="해외 운송장 정보">
                <Form.Item name="overseas_country_code" className={styles.overseasCountry}>
                  <Select
                    aria-label="해외 국가"
                    options={overseasCountryOptions}
                    onChange={v => {
                      if (!v) {
                        form.setFields([
                          { name: 'overseas_partner_code', value: '', errors: [] },
                          { name: 'overseas_partner_name', value: '', errors: [] },
                        ])
                      }
                    }}
                  />
                </Form.Item>
                <Form.Item
                  name="overseas_partner_code"
                  dependencies={['overseas_country_code']}
                  className={styles.overseasCode}
                  rules={[
                    {
                      validator: (_: unknown, value: string) => {
                        const country = String(form.getFieldValue('overseas_country_code') ?? '').trim()
                        if (!country) return Promise.resolve()
                        const v = (value ?? '').trim()
                        if (!v) return Promise.reject(new Error('거래처코드를 입력해주세요'))
                        if (!/^[0-9A-Za-z]+$/.test(v)) return Promise.reject(new Error('영문과 숫자만 입력할 수 있습니다'))
                        if (v.length < OVERSEAS_PARTNER_CODE_MIN) return Promise.reject(new Error(`${OVERSEAS_PARTNER_CODE_MIN}자 이상 입력해주세요`))
                        if (v.length > OVERSEAS_PARTNER_CODE_MAX) return Promise.reject(new Error(`${OVERSEAS_PARTNER_CODE_MAX}자 이내로 입력해주세요`))
                        return Promise.resolve()
                      },
                    },
                  ]}
                >
                  <Input
                    aria-label="해외 거래처코드"
                    placeholder="거래처코드 (3자 이상)"
                    maxLength={OVERSEAS_PARTNER_CODE_MAX}
                    disabled={!overseasCountryCode}
                    onBlur={e => form.setFieldValue('overseas_partner_code', e.target.value.trim())}
                  />
                </Form.Item>
                <Form.Item
                  name="overseas_partner_name"
                  dependencies={['overseas_country_code']}
                  className={styles.overseasName}
                  rules={[
                    {
                      validator: (_: unknown, value: string) => {
                        const country = String(form.getFieldValue('overseas_country_code') ?? '').trim()
                        if (!country) return Promise.resolve()
                        const v = (value ?? '').trim()
                        const len = Array.from(v).length
                        if (!v) return Promise.reject(new Error('거래처명을 입력해주세요'))
                        if (len < OVERSEAS_PARTNER_NAME_MIN) return Promise.reject(new Error(`${OVERSEAS_PARTNER_NAME_MIN}자 이상 입력해주세요`))
                        if (len > OVERSEAS_PARTNER_NAME_MAX) return Promise.reject(new Error(`${OVERSEAS_PARTNER_NAME_MAX}자 이내로 입력해주세요`))
                        if (hasControlChar(v)) return Promise.reject(new Error('제어문자는 입력할 수 없습니다'))
                        return Promise.resolve()
                      },
                    },
                  ]}
                >
                  <Input
                    aria-label="해외 거래처명"
                    placeholder="거래처명 (3자 이상)"
                    maxLength={OVERSEAS_PARTNER_NAME_MAX}
                    disabled={!overseasCountryCode}
                    onBlur={e => form.setFieldValue('overseas_partner_name', e.target.value.trim())}
                  />
                </Form.Item>
              </div>
            </Form.Item>
          )}
          <Form.Item name="api_url" label="API URL" rules={[{ required: true, message: 'OMS와 도메인명을 입력하면 API URL이 자동 생성됩니다' }]}>
            <Input disabled placeholder="OMS와 도메인명을 입력하면 자동 생성됩니다" />
          </Form.Item>
          {editing && editing.api_url && generatedApiUrl && editing.api_url !== generatedApiUrl && (
            <Alert type="warning" showIcon style={{ marginBottom: 16 }} message={`저장 시 API URL이 변경됩니다 (기존: ${editing.api_url})`} />
          )}
          <Form.Item name="auth_type" label="키 유형" rules={[{ required: true }]}>
            <Radio.Group>
              <Radio value="query">Query (Partner/Domain Key)</Radio>
              <Radio value="bearer">Bearer Token (Client ID / Secret)</Radio>
            </Radio.Group>
          </Form.Item>
          <Row gutter={16}>
            <Col span={12}>
              <Form.Item name="partner_key" label={authType === 'bearer' ? 'Client ID' : 'Partner Key'}
                rules={[{ required: keyRequired(editing?.partner_key_set) }]}
                extra={keyRequired(editing?.partner_key_set) ? undefined : keyKeepHint(editing?.partner_key_hint)}>
                <Input.Password autoComplete="new-password" placeholder={keyRequired(editing?.partner_key_set) ? undefined : '변경할 때만 입력'} />
              </Form.Item>
            </Col>
            <Col span={12}>
              <Form.Item name="domain_key" label={authType === 'bearer' ? 'Client Secret' : 'Domain Key'}
                rules={[{ required: keyRequired(editing?.domain_key_set) }]}
                extra={keyRequired(editing?.domain_key_set) ? undefined : keyKeepHint(editing?.domain_key_hint)}>
                <Input.Password autoComplete="new-password" placeholder={keyRequired(editing?.domain_key_set) ? undefined : '변경할 때만 입력'} />
              </Form.Item>
            </Col>
          </Row>
          <Row gutter={16}>
            <Col span={showPrintContentType ? 8 : 12}>
              <Form.Item name="delv_type" label="배송처리 유형" rules={[{ required: true }]}>
                <Select options={[{ value: 'P', label: '출력만' }, { value: '0', label: '즉시배송처리' }]} />
              </Form.Item>
            </Col>
            <Col span={showPrintContentType ? 8 : 12}>
              <Form.Item name="print_type" label="출력 유형">
                <Select disabled={!isEzadmin} options={[
                  { value: '', label: '자동 (텍스트)' },
                  { value: 'CJ', label: 'CJ 대한통운' },
                  { value: 'PO', label: '우체국' },
                ]} />
              </Form.Item>
            </Col>
            {showPrintContentType && (
              <Col span={8}>
                {/* print_content_type: 0 일반, 1 상품출력제외(국내 운송장 출력 시 옵션) — 체크박스 ↔ 0/1 변환 */}
                <Form.Item name="print_content_type" label="출력내용"
                  getValueProps={v => ({ checked: v === 1 })}
                  getValueFromEvent={e => (e.target.checked ? 1 : 0)}>
                  <Checkbox>상품출력제외</Checkbox>
                </Form.Item>
              </Col>
            )}
          </Row>
          {showReqBody && (
            <Form.Item name="print_type_req_body" label="출력 유형 요청 Body (JSON)"
              rules={[{ required: reqBodyRequired, message: '출력 유형 요청 Body를 입력해주세요' }]}
              extra={reqBodyRequired
                // 저장된 Body 가 형식에 맞지 않으면 서버가 미설정으로 내리고 "형식 오류" 힌트를 준다 (같은 유형일 때만 의미 있음)
                ? (editing && printType === editing.print_type && editing.print_type_req_body_hint
                  ? <span style={{ color: '#d4380d' }}>저장된 값: {editing.print_type_req_body_hint}</span>
                  : undefined)
                : `비워 두면 기존 값을 유지합니다 (현재 ${editing?.print_type_req_body_hint || '설정됨'})`}>
              <TextArea rows={4} placeholder={printType === 'PO'
                ? '{"regkey": "…"}'
                : '{"DATA": {"CUST_ID": "…", "BIZ_REG_NUM": "…"}}'} />
            </Form.Item>
          )}
        </Form>
      </Modal>

      {/* ── 화주 모달 ── */}
      <Modal title={`화주 관리 — ${shipperAccount?.account_name}`} open={shipperModalOpen}
        onCancel={() => setShipperModalOpen(false)} onOk={handleShipperSave} confirmLoading={shipperSaving}
        width={560} destroyOnClose>
        <div style={{ marginBottom: 12, display: 'flex', justifyContent: 'flex-end' }}>
          <Button size="small" icon={<SyncOutlined />} loading={shipperAccount ? syncingShipperIds.has(shipperAccount.account_id) : false}
            onClick={() => shipperAccount && handleSyncShippers(shipperAccount.account_id)}>수집 (DB저장)</Button>
        </div>
        <Form form={shipperForm} layout="vertical">
          {shippers.length === 0
            ? <Alert message="조회된 화주가 없습니다. 수집 버튼을 눌러주세요." type="info" showIcon />
            : <Form.Item name="shipper_codes">
                <Checkbox.Group style={{ width: '100%' }}>
                  <Row>{shippers.map(s => (
                    <Col span={12} key={s.shipper_code}>
                      <Checkbox value={s.shipper_code}>{s.shipper_name} ({s.shipper_code})</Checkbox>
                    </Col>
                  ))}</Row>
                </Checkbox.Group>
              </Form.Item>
          }
        </Form>
      </Modal>

      {/* ── 판매처 모달 ── */}
      <Modal title={`판매처 관리 — ${shopAccount?.account_name}`} open={shopModalOpen}
        onCancel={() => setShopModalOpen(false)} onOk={handleShopSave} confirmLoading={shopSaving}
        width={560} destroyOnClose>
        <div style={{ marginBottom: 12, display: 'flex', justifyContent: 'flex-end' }}>
          <Button size="small" icon={<SyncOutlined />} loading={shopAccount ? syncingShopIds.has(shopAccount.account_id) : false}
            onClick={() => shopAccount && handleSyncShops(shopAccount.account_id)}>수집 (DB저장)</Button>
        </div>
        <Form form={shopForm} layout="vertical">
          {shops.length === 0
            ? <Alert message="조회된 판매처가 없습니다. 수집 버튼을 눌러주세요." type="info" showIcon />
            : <Form.Item name="shop_codes">
                <Checkbox.Group style={{ width: '100%' }}>
                  <Row>{shops.map(s => (
                    <Col span={12} key={s.shop_code}>
                      <Checkbox value={s.shop_code}>{s.shop_name} ({s.shop_code})</Checkbox>
                    </Col>
                  ))}</Row>
                </Checkbox.Group>
              </Form.Item>
          }
        </Form>
      </Modal>

      {/* ── 주소 모달 ── */}
      <Modal title={`송하인 주소 — ${addressAccount?.account_name}`} open={addressModalOpen}
        onCancel={() => setAddressModalOpen(false)} onOk={handleAddressSave}
        okText="저장" cancelText="취소" destroyOnClose>
        <Form form={addressForm} layout="vertical" style={{ marginTop: 12 }}>
          <Form.Item name="sender_name" label="송하인 이름" rules={[{ required: true }]}>
            <Input placeholder="이름을 입력하세요" />
          </Form.Item>
          <Form.Item name="sender_mobile" label="송하인 전화" rules={[{ required: true }]}>
            <Input placeholder="예: 010-1234-5678" />
          </Form.Item>
          <Form.Item name="sender_postno" label="우편번호" rules={[{ required: true }]}>
            <Input placeholder="예: 06123" />
          </Form.Item>
          <Form.Item name="sender_addr1" label="주소1" rules={[{ required: true }]}>
            <Input placeholder="예: 서울특별시 강남구 테헤란로 123" />
          </Form.Item>
          <Form.Item name="sender_addr2" label="주소2">
            <Input placeholder="예: 4층 401호" />
          </Form.Item>
        </Form>
      </Modal>
    </div>
  )
}

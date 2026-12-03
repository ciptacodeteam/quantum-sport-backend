import { createHash, timingSafeEqual } from 'node:crypto'
import { env } from '@/env'

/** Midtrans merchant profile: A = Value Pack + Sparman; B = Cemara court/addons. */
export type MidtransProfileId = 'a' | 'b'

export type MidtransCredentials = {
  profile: MidtransProfileId
  merchantId: string
  serverKey: string
  clientKey: string
  /** Notification signature secret; empty means the server key signs. */
  signatureKey: string
}

export function getMidtransProfile(profile: MidtransProfileId): MidtransCredentials {
  if (profile === 'b') {
    return {
      profile: 'b',
      merchantId: env.midtrans.b.merchantId,
      serverKey: env.midtrans.b.serverKey,
      clientKey: env.midtrans.b.clientKey,
      signatureKey: env.midtrans.b.signatureKey,
    }
  }
  return {
    profile: 'a',
    merchantId: env.midtrans.merchantId,
    serverKey: env.midtrans.serverKey,
    clientKey: env.midtrans.clientKey,
    signatureKey: '',
  }
}

/** Value Pack → A; court/addons at cemara → B; else A. */
export function resolveMidtransProfile(input: {
  kind: 'value_pack' | 'court'
  branchId?: string | null
}): MidtransProfileId {
  if (input.kind === 'value_pack') return 'a'
  if (input.branchId === 'cemara') return 'b'
  return 'a'
}

export function midtransProfileFromMeta(meta: unknown): MidtransProfileId {
  if (meta && typeof meta === 'object' && !Array.isArray(meta)) {
    const raw = (meta as Record<string, unknown>).midtrans_profile
    if (raw === 'b') return 'b'
  }
  return 'a'
}

/** Prefer stored profile; if missing, try A then B signature (legacy rows). */
export function matchMidtransNotificationProfile(notification: {
  order_id?: string
  status_code?: string
  gross_amount?: string
  signature_key?: string
  merchant_id?: string
}, preferred?: MidtransProfileId | null): MidtransCredentials | null {
  const order: MidtransProfileId[] = preferred
    ? [preferred, preferred === 'a' ? 'b' : 'a']
    : ['a', 'b']
  const seen = new Set<MidtransProfileId>()
  for (const id of order) {
    if (seen.has(id)) continue
    seen.add(id)
    const creds = getMidtransProfile(id)
    if (!creds.serverKey) continue
    if (
      !validSignature(notification, creds.serverKey) &&
      !(creds.signatureKey && validSignature(notification, creds.signatureKey))
    )
      continue
    if (
      creds.merchantId &&
      notification.merchant_id &&
      notification.merchant_id !== creds.merchantId
    ) {
      continue
    }
    return creds
  }
  return null
}

const VA_BANKS: Record<string, string> = {
  BCA_VIRTUAL_ACCOUNT: 'bca',
  BNI_VIRTUAL_ACCOUNT: 'bni',
  BRI_VIRTUAL_ACCOUNT: 'bri',
  PERMATA_VIRTUAL_ACCOUNT: 'permata',
  CIMB_VIRTUAL_ACCOUNT: 'cimb',
}

export type MidtransCustomer = {
  name?: string | null
  email?: string | null
  phone?: string | null
}

export type ChargeInput = {
  orderId: string
  amount: number
  channelCode: string
  customer?: MidtransCustomer
  description?: string
  expiryMinutes?: number
  tokenId?: string
  /** Defaults to profile A when omitted. */
  profile?: MidtransProfileId
  /** Sent as custom_field1/2 so dashboard can filter per branch. */
  branch?: { id: string; name: string } | null
}

function branchFields(branch?: ChargeInput['branch']) {
  if (!branch) return {}
  return {
    custom_field1: branch.id.slice(0, 255),
    custom_field2: branch.name.slice(0, 255),
  }
}

export type NormalizedCharge = {
  id: string
  transaction_id: string
  order_id: string
  reference_id: string
  status: string
  transaction_status: string
  fraud_status?: string
  channel_code: string
  channel_properties: Record<string, string | undefined>
  actions: Array<{
    type?: string
    descriptor?: string
    value?: string
    url?: string
  }>
  request_amount: number
  currency: string
  created?: string
  redirect_url?: string
  gateway: 'midtrans'
}

type MidtransBody = Record<string, unknown>

export function isSandboxKey(serverKey = env.midtrans.serverKey) {
  return env.midtrans.sandbox || serverKey.startsWith('SB-')
}

export function midtransBaseUrl(serverKey = env.midtrans.serverKey) {
  return isSandboxKey(serverKey)
    ? 'https://api.sandbox.midtrans.com'
    : 'https://api.midtrans.com'
}

export function midtransSnapBaseUrl(serverKey = env.midtrans.serverKey) {
  return isSandboxKey(serverKey)
    ? 'https://app.sandbox.midtrans.com'
    : 'https://app.midtrans.com'
}

/** Master-data channel → Snap enabled_payments value. */
const SNAP_ENABLED_PAYMENTS: Record<string, string> = {
  BCA_VIRTUAL_ACCOUNT: 'bca_va',
  BNI_VIRTUAL_ACCOUNT: 'bni_va',
  BRI_VIRTUAL_ACCOUNT: 'bri_va',
  CIMB_VIRTUAL_ACCOUNT: 'cimb_va',
  PERMATA_VIRTUAL_ACCOUNT: 'permata_va',
  MANDIRI_VIRTUAL_ACCOUNT: 'echannel',
  QRIS: 'other_qris',
  QR: 'other_qris',
  CARDS: 'credit_card',
}

export function snapEnabledPayments(channelCode: string): string[] {
  const mapped = SNAP_ENABLED_PAYMENTS[channelCode.toUpperCase()]
  if (!mapped) {
    throw new Error('Metode pembayaran ini belum tersedia di Snap.')
  }
  return [mapped]
}

export function isSupportedChannel(channelCode: string) {
  const channel = channelCode.toUpperCase()
  return (
    channel in VA_BANKS ||
    channel === 'MANDIRI_VIRTUAL_ACCOUNT' ||
    channel === 'QRIS' ||
    channel === 'QR' ||
    channel === 'CARDS'
  )
}

export type SnapTransaction = {
  token: string
  redirect_url: string
  order_id: string
  channel_code: string
  request_amount: number
  gateway: 'midtrans'
  checkout_mode: 'snap'
}

export type CheckoutPaymentInit =
  | {
      mode: 'snap'
      snapToken: string
      snapRedirectUrl: string
      orderId: string
      channelCode: string
      amount: number
      meta: Record<string, unknown>
    }
  | {
      mode: 'core'
      charge: NormalizedCharge
      meta: Record<string, unknown>
    }

export function isPaidStatus(status?: string, fraud?: string) {
  const normalized = String(status || '').toLowerCase()
  if (normalized === 'settlement') return true
  return normalized === 'capture' && String(fraud || '').toLowerCase() === 'accept'
}

export function amountsMatch(grossAmount: string | number, total: number) {
  const gross = Math.round(Number(grossAmount))
  return Number.isFinite(gross) && gross === total
}

export function validSignature(
  notification: {
    order_id?: string
    status_code?: string
    gross_amount?: string
    signature_key?: string
  },
  serverKey: string,
) {
  const raw = `${notification.order_id ?? ''}${notification.status_code ?? ''}${notification.gross_amount ?? ''}${serverKey}`
  const expected = createHash('sha512').update(raw).digest('hex')
  const actual = String(notification.signature_key || '')
  const a = Buffer.from(expected)
  const b = Buffer.from(actual)
  return a.length === b.length && timingSafeEqual(a, b)
}

function splitName(name?: string | null) {
  const parts = String(name || 'Customer')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
  let first = parts[0] || 'Customer'
  let last = parts.slice(1).join(' ')
  if (`${first} ${last}`.trim().length > 30) {
    first = `${first} ${last}`.trim().slice(0, 30)
    last = ''
  }
  return { first_name: first, ...(last ? { last_name: last } : {}) }
}

function phoneForCharge(phone?: string | null) {
  if (!phone) return undefined
  const compact = phone.replace(/\s/g, '')
  const normalized = compact.startsWith('62') ? `+${compact}` : compact
  if (!normalized.startsWith('+62') && !normalized.startsWith('0')) return undefined
  return normalized.slice(0, 30)
}

export function buildChargeBody(input: ChargeInput): MidtransBody {
  const channel = input.channelCode.toUpperCase()
  if (!isSupportedChannel(channel)) {
    throw new Error('Metode pembayaran ini belum tersedia.')
  }
  if (!Number.isInteger(input.amount) || input.amount <= 0) {
    throw new Error('Payment amount must be a positive whole number.')
  }
  if (!/^[A-Za-z0-9_~.-]{1,50}$/.test(input.orderId)) {
    throw new Error('Invalid payment reference.')
  }

  const customer = splitName(input.customer?.name)
  const phone = phoneForCharge(input.customer?.phone)
  const body: MidtransBody = {
    transaction_details: { order_id: input.orderId, gross_amount: input.amount },
    item_details: [
      {
        id: '1',
        price: input.amount,
        quantity: 1,
        name: (input.description || 'Payment').slice(0, 50),
      },
    ],
    customer_details: {
      ...customer,
      ...(input.customer?.email ? { email: input.customer.email } : {}),
      ...(phone ? { phone } : {}),
    },
    ...branchFields(input.branch),
  }

  if (input.expiryMinutes && channel !== 'CARDS') {
    body.custom_expiry = {
      expiry_duration: input.expiryMinutes,
      unit: 'minute',
    }
  }

  if (channel === 'CARDS') {
    if (!input.tokenId) throw new Error('Card token is required')
    body.payment_type = 'credit_card'
    body.credit_card = { token_id: input.tokenId, authentication: true }
    return body
  }

  if (channel === 'MANDIRI_VIRTUAL_ACCOUNT') {
    body.payment_type = 'echannel'
    body.echannel = {
      bill_info1: 'Payment:',
      bill_info2: input.orderId.slice(0, 30),
    }
    return body
  }

  if (channel === 'QRIS' || channel === 'QR') {
    body.payment_type = 'qris'
    body.qris = { acquirer: 'gopay' }
    return body
  }

  body.payment_type = 'bank_transfer'
  body.bank_transfer = { bank: VA_BANKS[channel] }
  return body
}

export function normalizeCharge(
  channelCode: string,
  response: MidtransBody,
  amount: number,
): NormalizedCharge {
  const vaNumbers = response.va_numbers as
    | Array<{ bank?: string; va_number?: string }>
    | undefined
  const va =
    vaNumbers?.[0]?.va_number ||
    (response.permata_va_number as string | undefined) ||
    (response.bill_key as string | undefined)
  const qrAction = (
    (response.actions as Array<{ name?: string; url?: string }> | undefined) ||
    []
  ).find((action) => action.name === 'generate-qr-code-v2' || action.name === 'generate-qr-code')
  const redirectUrl = response.redirect_url as string | undefined
  const actions: NormalizedCharge['actions'] = []
  if (va) {
    actions.push({
      type: 'PRESENT_TO_CUSTOMER',
      descriptor: 'VIRTUAL_ACCOUNT_NUMBER',
      value: va,
    })
  }
  if (qrAction?.url) {
    actions.push({
      type: 'PRESENT_TO_CUSTOMER',
      descriptor: 'QR_STRING',
      value: qrAction.url,
    })
  }
  if (redirectUrl) {
    actions.push({
      type: 'REDIRECT_CUSTOMER',
      descriptor: 'WEB_URL',
      value: redirectUrl,
      url: redirectUrl,
    })
  }

  return {
    id: String(response.transaction_id || ''),
    transaction_id: String(response.transaction_id || ''),
    order_id: String(response.order_id || ''),
    reference_id: String(response.order_id || ''),
    status: String(response.transaction_status || 'pending').toUpperCase(),
    transaction_status: String(response.transaction_status || ''),
    fraud_status: response.fraud_status as string | undefined,
    channel_code: channelCode.toUpperCase(),
    channel_properties: {
      virtual_account_number: vaNumbers?.[0]?.va_number || (response.permata_va_number as string | undefined),
      account_number: va,
      bank: vaNumbers?.[0]?.bank,
      qr_string: qrAction?.url,
      biller_code: response.biller_code as string | undefined,
      bill_key: response.bill_key as string | undefined,
      expires_at: response.expiry_time as string | undefined,
    },
    actions,
    request_amount: amount,
    currency: 'IDR',
    created: response.transaction_time as string | undefined,
    redirect_url: redirectUrl,
    gateway: 'midtrans',
  }
}

async function midtransRequest(
  method: string,
  path: string,
  body?: MidtransBody,
  serverKey = env.midtrans.serverKey,
) {
  if (!serverKey) {
    throw new Error(
      'Payment gateway unavailable. Please try again later (missing API key).',
    )
  }
  const response = await fetch(`${midtransBaseUrl(serverKey)}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      Authorization: `Basic ${Buffer.from(`${serverKey}:`).toString('base64')}`,
    },
    body: body ? JSON.stringify(body) : undefined,
  })
  const json = (await response.json().catch(() => ({}))) as MidtransBody
  return json
}

function assertChargeOk(json: MidtransBody) {
  const code = String(json.status_code || '')
  if (code === '200' || code === '201') return
  if (code === '402') {
    throw new Error('Payment method is not enabled on the gateway account.')
  }
  if (code === '406') {
    throw new Error('A payment for this invoice already exists. Please try again.')
  }
  throw new Error(String(json.status_message || 'Payment gateway error'))
}

/** Snap create-transaction body. Card channel must set credit_card.secure=true (3DS). */
export function buildSnapBody(input: ChargeInput): MidtransBody {
  const channel = input.channelCode.toUpperCase()
  if (!isSupportedChannel(channel)) {
    throw new Error('Metode pembayaran ini belum tersedia.')
  }
  if (!Number.isInteger(input.amount) || input.amount <= 0) {
    throw new Error('Payment amount must be a positive whole number.')
  }
  if (!/^[A-Za-z0-9_~.-]{1,50}$/.test(input.orderId)) {
    throw new Error('Invalid payment reference.')
  }
  const customer = splitName(input.customer?.name)
  const phone = phoneForCharge(input.customer?.phone)
  const body: MidtransBody = {
    transaction_details: {
      order_id: input.orderId,
      gross_amount: input.amount,
    },
    item_details: [
      {
        id: '1',
        price: input.amount,
        quantity: 1,
        name: (input.description || 'Payment').slice(0, 50),
      },
    ],
    customer_details: {
      ...customer,
      ...(input.customer?.email ? { email: input.customer.email } : {}),
      ...(phone ? { phone } : {}),
    },
    enabled_payments: snapEnabledPayments(channel),
    ...branchFields(input.branch),
  }
  // Midtrans Support: omit → Snap defaults secure=false (non-3DS); card pay fails.
  if (channel === 'CARDS') {
    body.credit_card = { secure: true }
  }
  if (input.expiryMinutes) {
    body.expiry = {
      unit: 'minutes',
      duration: input.expiryMinutes,
    }
  }
  return body
}

async function snapRequest(body: MidtransBody, serverKey = env.midtrans.serverKey) {
  if (!serverKey) {
    throw new Error(
      'Payment gateway unavailable. Please try again later (missing API key).',
    )
  }
  const response = await fetch(
    `${midtransSnapBaseUrl(serverKey)}/snap/v1/transactions`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Authorization: `Basic ${Buffer.from(`${serverKey}:`).toString('base64')}`,
      },
      body: JSON.stringify(body),
    },
  )
  const json = (await response.json().catch(() => ({}))) as MidtransBody & {
    token?: string
    redirect_url?: string
    error_messages?: string[]
  }
  if (!response.ok || !json.token) {
    const detail =
      (Array.isArray(json.error_messages) && json.error_messages[0]) ||
      String(json.status_message || 'Unable to create Snap transaction')
    throw new Error(detail)
  }
  return json as { token: string; redirect_url: string }
}

function requireProfile(profile: MidtransProfileId = 'a'): MidtransCredentials {
  const creds = getMidtransProfile(profile)
  if (!creds.serverKey) {
    throw new Error(
      profile === 'b'
        ? 'Payment gateway unavailable for this branch (missing Midtrans B API key).'
        : 'Payment gateway unavailable. Please try again later (missing API key).',
    )
  }
  return creds
}

function profileMetaPatch(creds: MidtransCredentials) {
  return {
    midtrans_profile: creds.profile,
    ...(creds.merchantId ? { merchant_id: creds.merchantId } : {}),
  }
}

export const midtransService = {
  isSupported: isSupportedChannel,
  checkoutMode() {
    return env.midtrans.checkoutMode
  },
  clientConfig(profile: MidtransProfileId = 'a') {
    const creds = getMidtransProfile(profile)
    const sandbox = isSandboxKey(creds.serverKey || env.midtrans.serverKey)
    return {
      clientKey: creds.clientKey,
      sandbox,
      checkoutMode: env.midtrans.checkoutMode,
      midtransProfile: creds.profile,
      snapJsUrl: sandbox
        ? 'https://app.sandbox.midtrans.com/snap/snap.js'
        : 'https://app.midtrans.com/snap/snap.js',
    }
  },
  async charge(input: ChargeInput) {
    const creds = requireProfile(input.profile ?? 'a')
    const channel = input.channelCode.toUpperCase()
    const body = buildChargeBody({ ...input, channelCode: channel })
    const json = await midtransRequest('POST', '/v2/charge', body, creds.serverKey)
    assertChargeOk(json)
    return normalizeCharge(channel, json, input.amount)
  },
  async createSnapTransaction(input: ChargeInput): Promise<SnapTransaction> {
    const creds = requireProfile(input.profile ?? 'a')
    const channel = input.channelCode.toUpperCase()
    const body = buildSnapBody(input)
    const json = await snapRequest(body, creds.serverKey)
    return {
      token: json.token,
      redirect_url: json.redirect_url,
      order_id: input.orderId,
      channel_code: channel,
      request_amount: input.amount,
      gateway: 'midtrans',
      checkout_mode: 'snap',
    }
  },
  /** Creates Snap or Core payment based on MIDTRANS_CHECKOUT_MODE. */
  async initiateCheckoutPayment(
    input: ChargeInput,
  ): Promise<CheckoutPaymentInit> {
    const creds = requireProfile(input.profile ?? 'a')
    const patch = profileMetaPatch(creds)
    if (env.midtrans.checkoutMode === 'snap') {
      const snap = await this.createSnapTransaction(input)
      return {
        mode: 'snap',
        snapToken: snap.token,
        snapRedirectUrl: snap.redirect_url,
        orderId: snap.order_id,
        channelCode: snap.channel_code,
        amount: snap.request_amount,
        meta: {
          gateway: 'midtrans',
          checkout_mode: 'snap',
          order_id: snap.order_id,
          reference_id: snap.order_id,
          status: 'PENDING',
          channel_code: snap.channel_code,
          snap_token: snap.token,
          redirect_url: snap.redirect_url,
          request_amount: snap.request_amount,
          currency: 'IDR',
          ...patch,
        },
      }
    }
    const charge = await this.charge(input)
    return {
      mode: 'core',
      charge,
      meta: {
        gateway: 'midtrans',
        checkout_mode: 'core',
        payment_request_id: charge.transaction_id,
        transaction_id: charge.transaction_id,
        order_id: charge.order_id,
        reference_id: charge.reference_id,
        status: charge.status,
        channel_code: charge.channel_code,
        channel_properties: charge.channel_properties,
        actions: charge.actions,
        request_amount: charge.request_amount,
        currency: charge.currency,
        created: charge.created,
        redirect_url: charge.redirect_url,
        ...patch,
      },
    }
  },
  async getStatus(orderId: string, profile: MidtransProfileId = 'a') {
    const creds = requireProfile(profile)
    const json = await midtransRequest(
      'GET',
      `/v2/${encodeURIComponent(orderId)}/status`,
      undefined,
      creds.serverKey,
    )
    if (String(json.status_code || '') === '404') return null
    return json
  },
  async cancel(orderId: string, profile: MidtransProfileId = 'a') {
    const creds = requireProfile(profile)
    const json = await midtransRequest(
      'POST',
      `/v2/${encodeURIComponent(orderId)}/cancel`,
      undefined,
      creds.serverKey,
    )
    const code = String(json.status_code || '')
    if (code !== '200' && code !== '202') {
      throw new Error(String(json.status_message || 'Unable to cancel payment'))
    }
    return json
  },
}

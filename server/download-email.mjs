import messages from '../content/download-email.json' with { type: 'json' }

const hosts = new Set(['bladestatistics.com', 'blade.skalatec.com'])
const maxBodyBytes = 1024

function response(status, headers = {}) {
  return new Response(null, { status, headers: { 'Cache-Control': 'no-store', ...headers } })
}

async function readRequest(request) {
  if (!request.body || Number(request.headers.get('Content-Length')) > maxBodyBytes) return null
  const reader = request.body.getReader()
  const decoder = new TextDecoder()
  let bytes = 0
  let text = ''
  while (true) {
    const { done, value } = await reader.read()
    if (done) return JSON.parse(text + decoder.decode())
    bytes += value.byteLength
    if (bytes > maxBodyBytes) {
      await reader.cancel()
      return null
    }
    text += decoder.decode(value, { stream: true })
  }
}

export async function sendDownloadEmail(request, env, send = fetch) {
  const url = new URL(request.url)
  if (request.method !== 'POST') return response(405, { Allow: 'POST' })
  if (url.protocol !== 'https:' || !hosts.has(url.hostname) || request.headers.get('Origin') !== url.origin) return response(403)
  if (request.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase() !== 'application/json') return response(415)
  const address = request.headers.get('CF-Connecting-IP')
  if (!address || !env.BLADE_DOWNLOAD_RESEND_KEY || !env.DOWNLOAD_EMAIL_ACTOR || !env.DOWNLOAD_EMAIL_BUDGET) return response(503)
  try {
    if (!(await env.DOWNLOAD_EMAIL_ACTOR.limit({ key: 'ip:' + address })).success) return response(429, { 'Retry-After': '60' })
    const data = await readRequest(request).catch(() => null)
    const email = typeof data?.email === 'string' ? data.email.trim() : ''
    if (email.length > 254 || !/^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/i.test(email)) {
      return response(400)
    }
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(email.toLowerCase()))
    const recipientKey = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')
    if (!(await env.DOWNLOAD_EMAIL_ACTOR.limit({ key: 'recipient:' + recipientKey })).success ||
        !(await env.DOWNLOAD_EMAIL_BUDGET.limit({ key: 'download-email' })).success) {
      return response(429, { 'Retry-After': '60' })
    }

    const locale = typeof data.locale === 'string' && Object.hasOwn(messages, data.locale) ? data.locale : 'en'
    const copy = messages[locale]
    const link = `${url.origin}/${locale === 'en' ? '' : locale + '/'}#get`
    const result = await send('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + env.BLADE_DOWNLOAD_RESEND_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from: env.BLADE_DOWNLOAD_FROM || 'Blade <noreply@mail.polaric.co>',
        to: [email],
        subject: copy.subject,
        text: copy.emailBody + '\n\n' + link,
      }),
      signal: AbortSignal.timeout(8000),
    })
    return response(result.ok ? 204 : 503)
  } catch {
    return response(503)
  }
}

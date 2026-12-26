import test from 'node:test'
import assert from 'node:assert/strict'
import worker from './worker.js'
const release = 'test-release'
const pages = new Map([
  ['index.html', 'home'], ['id/index.html', 'locale'], ['pricing/index.html', 'pricing'],
  ['login/index.html', 'login'], ['account/index.html', 'account'],
  ['billing/success.html', 'paid'], ['assets/auth.js', 'javascript'], ['robots.txt', 'robots'],
])
function env() {
  return { SITE_RELEASE: release, SITE: { async get(key) {
    assert.ok(key.startsWith(`releases/${release}/`))
    const text = pages.get(key.slice(`releases/${release}/`.length))
    return text ? { body: text, size: Buffer.byteLength(text), httpEtag: '"example"',
      uploaded: new Date('2026-10-23T00:00:00Z'), writeHttpMetadata() {} } : null
  } } }
}
const fetch = (path, options) => worker.fetch(new Request('https://bladestatistics.com'+path, options), env())
test('serves root, translated pages, assets, and clean billing return URLs', async () => {
  for (const [path, expected] of [['/','home'],['/id/','locale'],['/billing/success?session=1','paid'],['/robots.txt','robots']]) {
    const r=await fetch(path); assert.equal(r.status,200); assert.equal(await r.text(),expected)
    assert.equal(r.headers.get('x-blade-site-release'),release)
  }
  assert.equal((await fetch('/assets/auth.js')).headers.get('content-type'),'text/javascript; charset=utf-8')
})
test('canonical directory redirects preserve query parameters', async () => {
  const r=await fetch('/pricing?plan=pro');assert.equal(r.status,301)
  assert.equal(r.headers.get('location'),'https://bladestatistics.com/pricing/?plan=pro')
})
test('HTTP and www redirect to HTTPS apex', async () => {
  for (const origin of ['http://bladestatistics.com','https://www.bladestatistics.com']) {
    const r=await worker.fetch(new Request(origin+'/id/?x=1'),env())
    assert.equal(r.status,301);assert.equal(r.headers.get('location'),'https://bladestatistics.com/id/?x=1')
  }
})
test('account and billing pages are never cached', async () => {
  for(const p of ['/login/','/account/','/billing/success'])assert.equal((await fetch(p)).headers.get('cache-control'),'no-store')
})
test('HEAD has metadata and no body; ETags support weak and list conditions', async () => {
  const h=await fetch('/',{method:'HEAD'});assert.equal(await h.text(),'');assert.equal(h.headers.get('content-length'),'4')
  for(const value of ['"example"','W/"example"','"old", "example"','*']) {
    const r=await fetch('/',{headers:{'If-None-Match':value}});assert.equal(r.status,304);assert.equal(await r.text(),'')
  }
})
test('unknown paths and source files return 404; POST cannot write to R2', async () => {
  for(const p of ['/missing','/src/shell.html','/.git/config','/%2Eenv','/%00'])assert.equal((await fetch(p)).status,404)
  const r=await fetch('/',{method:'POST'});assert.equal(r.status,405);assert.equal(r.headers.get('allow'),'GET, HEAD')
})
test('malformed percent escapes return 400', async () => assert.equal((await fetch('/%zz')).status,400))

const { sendDownloadEmail } = await import('../server/download-email.mjs')
function emailRequest(body, options = {}) {
  const host = options.host || 'bladestatistics.com'
  return new Request('https://' + host + '/api/download-email', {
    method: 'POST',
    headers: { Origin: options.origin || 'https://' + host, 'Content-Type': 'application/json', 'CF-Connecting-IP': '192.0.2.4' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })
}
function mailEnv(actor = true, budget = true) {
  return {
    BLADE_DOWNLOAD_RESEND_KEY: 'test-key',
    DOWNLOAD_EMAIL_ACTOR: { limit: async () => ({ success: actor }) },
    DOWNLOAD_EMAIL_BUDGET: { limit: async () => ({ success: budget }) },
  }
}

test('sends one fixed desktop link in the chosen language without accepting a redirect', async () => {
  let count = 0
  const result = await sendDownloadEmail(emailRequest({
    email: 'reader@example.invalid', locale: 'id', url: 'https://wrong.example',
  }, { host: 'blade.skalatec.com' }), mailEnv(), async (url, request) => {
    count++
    assert.equal(url, 'https://api.resend.com/emails')
    assert.equal(request.headers.Authorization, 'Bearer test-key')
    const email = JSON.parse(request.body)
    assert.deepEqual(email.to, ['reader@example.invalid'])
    assert.ok(email.subject.startsWith('Tautan'))
    assert.ok(email.text.endsWith('https://blade.skalatec.com/id/#get'))
    assert.ok(!email.text.includes('wrong.example'))
    return new Response(null, { status: 201 })
  })
  assert.equal(result.status, 204)
  assert.equal(result.headers.get('cache-control'), 'no-store')
  assert.equal(count, 1)
})

test('rejects cross-origin requests, invalid addresses, oversized JSON, and rate-limited requests', async () => {
  const send = async () => assert.fail('Unexpected email send')
  for (const [request, config, status] of [
    [emailRequest({ email: 'reader@example.invalid' }, { origin: 'https://other.example' }), mailEnv(), 403],
    [emailRequest({ email: 'one@example.invalid,two@example.invalid' }), mailEnv(), 400],
    [emailRequest(' '.repeat(1100) + '{}'), mailEnv(), 400],
    [emailRequest({ email: 'reader@example.invalid' }), mailEnv(false), 429],
    [emailRequest({ email: 'reader@example.invalid' }), mailEnv(true, false), 429],
  ]) {
    assert.equal((await sendDownloadEmail(request, config, send)).status, status)
  }
})

test('keeps provider errors and submitted email addresses out of the response', async () => {
  const result = await sendDownloadEmail(emailRequest({ email: 'reader@example.invalid', locale: '__proto__' }), mailEnv(), async (url, request) => {
    assert.ok(JSON.parse(request.body).text.endsWith('https://bladestatistics.com/#get'))
    return new Response('private provider details', { status: 401 })
  })
  assert.equal(result.status, 503)
  assert.equal(await result.text(), '')
})

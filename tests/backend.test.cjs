const test = require('node:test')
const assert = require('node:assert/strict')
const { PrivateKey, ProtoWallet, Certificate, MasterCertificate, createNonce, verifyNonce, Utils, SessionManager } = require('@bsv/sdk')
const { CertifierServer } = require('../src/CertifierServer')
const { createSignCertificate } = require('../src/routes/signCertificate')
const { createEmailVerification } = require('../src/routes/handleEmailVerification')
const { createXVerification } = require('../src/routes/handleXVerification')
const { createDiscordVerification } = require('../src/routes/handleDiscordVerification')
const { checkVerification } = require('../src/routes/checkVerification')
const { issuerMetadata } = require('../src/routes/metadata')
const { issuerNetwork, requireTerraWallet, terraCheckpoint, terraEmailRecipients } = require('../src/issuerNetwork')
const { certificateType: emailType } = require('../src/certificates/emailcert')
const { certificateType: xType } = require('../src/certificates/xcert')
const { certificateType: discordType } = require('../src/certificates/discordcert')

const email = 'alice@example.invalid'
const profile = { userName: 'synthetic-account', profilePhoto: 'https://example.invalid/avatar.png' }

test('Terra browser preflight permits credential-free native issuance to exact BRC-103 endpoints', async () => {
  const wallet = new ProtoWallet(PrivateKey.fromRandom())
  const server = new CertifierServer({}, { wallet, network: 'ttn', port: 0,
    testEmailRecipients: new Set([email]), sessionManager: new SessionManager(), monetize: false })
  const listener = await new Promise(resolve => {
    const bound = server.app.listen(0, '127.0.0.1', () => resolve(bound))
  })
  const base = 'http://127.0.0.1:' + listener.address().port
  const sign = '/terraAttempts/1653af41-9358-427e-80ea-1d7bab7e7f12/signCertificate'
  const auth = '/.well-known/auth'
  const stage = 'https://staging.socialcert.net'
  const origin = 'tauri://localhost'
  try {
    const preflight = async (path, method = 'POST', requestOrigin = origin) => {
      const response = await fetch(base + path, {
        method: 'OPTIONS',
        headers: { Origin: requestOrigin, 'Access-Control-Request-Method': method,
          'Access-Control-Request-Headers': 'content-type,x-bsv-auth-identity-key' }
      })
      assert.equal(response.status, 200)
      assert.equal(response.headers.get('access-control-allow-credentials'), null)
      return response
    }
    for (const path of [auth, sign]) {
      const response = await preflight(path)
      assert.equal(response.headers.get('access-control-allow-origin'), origin)
      assert.equal(response.headers.get('access-control-allow-methods'), 'POST')
      assert.match(response.headers.get('vary'), /Access-Control-Request-Method/i)
      assert.match(response.headers.get('vary'), /\bOrigin\b/i)
      for (const unapproved of ['null', 'http://tauri.localhost', 'https://example.invalid']) {
        assert.equal((await preflight(path, 'POST', unapproved)).headers.get('access-control-allow-origin'), stage)
      }
      assert.equal((await preflight(path, 'GET')).headers.get('access-control-allow-origin'), stage)
    }
    for (const path of ['/handleEmailVerification', '/terraCertificateReceipt', '/signCertificate',
      '/checkVerification', '/metadata', '/unknown', sign + '/extra', '/terraAttempts/not-a-uuid/signCertificate']) {
      assert.equal((await preflight(path)).headers.get('access-control-allow-origin'), stage)
    }
    const unauthenticated = await fetch(base + sign, {
      method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: '{}'
    })
    assert.equal(unauthenticated.headers.get('access-control-allow-origin'), origin)
    assert.equal(unauthenticated.headers.get('access-control-allow-credentials'), null)
    assert.equal(unauthenticated.status, 401)
  } finally {
    listener.closeAllConnections()
    await new Promise(resolve => { listener.close(resolve) })
  }
})
function response() {
  return { statusCode: 200, sends: 0, status(code) { this.statusCode = code; return this },
    json(body) { this.body = body; this.sends++; return this } }
}
async function invoke(route, body, subject = 'fixture-subject', server = {}) {
  const res = response()
  await route.func({ body, auth: subject ? { identityKey: subject } : undefined }, res, server)
  assert.equal(res.sends, 1)
  return res
}
async function signingFixture(type = emailType, attributes = { email }) {
  const client = new ProtoWallet(PrivateKey.fromHex('1'.padStart(64, '0')))
  const issuer = new ProtoWallet(PrivateKey.fromHex('2'.padStart(64, '0')))
  const subject = (await client.getPublicKey({ identityKey: true })).publicKey
  const issuerKey = (await issuer.getPublicKey({ identityKey: true })).publicKey
  const { certificateFields: fields, masterKeyring } = await MasterCertificate.createCertificateFields(client, issuerKey, attributes)
  const clientNonce = await createNonce(client, issuerKey)
  const body = { type, fields, masterKeyring, clientNonce }
  const operations = new Map()
  const fixture = { client, issuer, issuerKey, subject, attributes, body, writes: 0,
    evidence: { identityKey: subject, type, verifiedAttributes: attributes, createdAt: new Date() } }
  fixture.dependencies = {
    findVerifiedAttributes: async () => fixture.evidence,
    getIssuance: async id => operations.get(id),
    beginIssuance: async id => {
      if (operations.has(id)) return operations.get(id)
      operations.set(id, { state: 'pending' })
      return { state: 'new' }
    },
    completeIssuance: async (id, value) => operations.set(id, { state: 'completed', response: JSON.parse(JSON.stringify(value)) }),
    writeSignedCertificate: async () => { fixture.writes++ }
  }
  fixture.route = createSignCertificate(fixture.dependencies)
  fixture.run = async (request = body, requestSubject = subject) => invoke(fixture.route, request, requestSubject, { wallet: issuer })
  return fixture
}

for (const [name, type, fields] of [['Email', emailType, { email }], ['X', xType, profile], ['Discord', discordType, profile]]) {
  test(name + ': real encrypted issuance has independently valid signature, serial, binding and plaintext', async () => {
    const f = await signingFixture(type, fields)
    const result = await f.run()
    assert.equal(result.statusCode, 200)
    const c = result.body.certificate
    assert.equal(c.subject, f.subject)
    assert.equal(c.certifier, f.issuerKey)
    assert.equal(c.type, type)
    assert.deepEqual(c.fields, f.body.fields)
    assert.equal(c.revocationOutpoint, '0'.repeat(64) + '.0')
    const independent = new Certificate(c.type, c.serialNumber, c.subject, c.certifier, c.revocationOutpoint, c.fields, c.signature)
    assert.equal(await independent.verify(), true)
    assert.equal(await verifyNonce(result.body.serverNonce, f.client, f.issuerKey), true)
    const serial = await f.client.createHmac({
      data: Utils.toArray(f.body.clientNonce + result.body.serverNonce, 'base64'),
      protocolID: [2, 'certificate issuance'], keyID: result.body.serverNonce + f.body.clientNonce, counterparty: f.issuerKey
    })
    assert.equal(c.serialNumber, Utils.toBase64(serial.hmac))
    assert.deepEqual({ ...await MasterCertificate.decryptFields(f.client, f.body.masterKeyring, c.fields, f.issuerKey) }, fields)
    assert.equal(f.writes, 1)
    const replay = await f.run()
    assert.deepEqual(JSON.parse(JSON.stringify(replay.body)), JSON.parse(JSON.stringify(result.body)))
    assert.equal(f.writes, 1)
  })
}

test('completed exact request re-delivery survives later evidence expiry/change without new signing', async () => {
  const f = await signingFixture()
  const first = await f.run()
  f.evidence = undefined
  const replay = await f.run()
  assert.equal(replay.statusCode, 200)
  assert.deepEqual(JSON.parse(JSON.stringify(replay.body)), JSON.parse(JSON.stringify(first.body)))
  assert.equal(f.writes, 1)
})

test('family/subject/value/missing/historical/expired evidence is rejected before signing', async () => {
  const f = await signingFixture(xType, profile)
  const valid = f.evidence
  for (const evidence of [
    undefined,
    { ...valid, type: discordType },
    { ...valid, identityKey: 'another-fixture-subject' },
    { ...valid, verifiedAttributes: { ...profile, userName: 'different-account' } },
    { ...valid, verifiedAttributes: { email } },
    { ...valid, type: undefined },
    { ...valid, createdAt: new Date(Date.now() - 901000) },
    { ...valid, createdAt: new Date(Date.now() + 60000) }
  ]) {
    f.evidence = evidence
    const r = await f.run()
    assert.equal(r.statusCode, 409)
    assert.equal(r.body.code, 'ERR_VERIFICATION_REQUIRED')
    assert.equal(f.writes, 0)
  }
})

test('exact encrypted field/key schema, malformed nonce, and disabled type fail closed', async () => {
  const f = await signingFixture()
  for (const body of [
    { ...f.body, fields: { ...f.body.fields, extra: 'unchecked' } },
    { ...f.body, masterKeyring: {} },
    { ...f.body, masterKeyring: { ...f.body.masterKeyring, extra: 'unchecked' } },
    { ...f.body, clientNonce: Utils.toBase64(new Array(48).fill(0)) },
    { ...f.body, clientNonce: 'invalid!' },
    { ...f.body, fields: { email: 'not-ciphertext' } },
    { ...f.body, type: 'mffUklUzxbHr65xLohn0hRL0Tq2GjW1GYF/OPfzqJ6A=' }
  ]) {
    const r = await f.run(body)
    assert.equal(r.statusCode, 400)
    assert.equal(f.writes, 0)
  }
  assert.equal((await f.run(f.body, null)).statusCode, 401)
})

test('DB read/write or issuer failure cannot return acquisition success; pending remains honest', async () => {
  for (const dependency of ['getIssuance', 'findVerifiedAttributes', 'writeSignedCertificate', 'completeIssuance']) {
    const f = await signingFixture()
    f.dependencies[dependency] = async () => { throw new Error('fixture storage unavailable') }
    const r = await f.run()
    assert.equal(r.statusCode, 503)
    assert.equal(r.body.certificate, undefined)
  }
  const f = await signingFixture()
  f.dependencies.writeSignedCertificate = async () => { throw new Error('fixture failure after signing') }
  assert.equal((await f.run()).statusCode, 503)
  assert.equal((await f.run()).body.code, 'ERR_ISSUANCE_PENDING')
})

test('concurrent duplicate CSR yields one signature/storage write and a pending or completed peer', async () => {
  const f = await signingFixture()
  const [a, b] = await Promise.all([f.run(), f.run()])
  assert.equal([a, b].filter(r => r.statusCode === 200).length, 1)
  assert.equal([a, b].filter(r => r.statusCode === 409).length, 1)
  assert.equal(f.writes, 1)
})

test('Terra selects only the staging wallet, recipients and block checkpoint', async () => {
  const stage = { NODE_ENV: 'staging', WALLET_STORAGE_URL: 'https://staging-storage.babbage.systems', TWILIO_ACCOUNT_SID: 'fixture', TWILIO_AUTH_TOKEN: 'fixture', TWILIO_SERVICE_SID: 'fixture', SOCIALCERT_TEST_EMAILS: ' First@example.invalid, second@example.invalid ' }
  assert.deepEqual([...terraEmailRecipients(stage)], ['first@example.invalid', 'second@example.invalid'])
  assert.throws(() => terraEmailRecipients({ ...stage, WALLET_STORAGE_URL: 'https://storage.babbage.systems' }))
  assert.throws(() => terraEmailRecipients({ ...stage, NODE_ENV: 'production' }))
  assert.throws(() => terraEmailRecipients({ ...stage, SOCIALCERT_TEST_EMAILS: '' }))
  assert.equal(issuerNetwork('test'), 'test')
  assert.equal(issuerNetwork('ttn'), 'ttn')
  assert.throws(() => issuerNetwork('terra'))
  const header = '00000020a453e000e21dd52569609a4cc10d2a4f2a8a2e00b8678b471d17186a00000000586dc28762b76c261e0f8304019f53e4fc4c5ed95d77e13185a86af656b2da055d93c46affff001d00a87231'
  const wallet = {
    getNetwork: async () => ({ network: 'testnet' }),
    getHeaderForHeight: async ({ height }) => {
      assert.equal(height, terraCheckpoint.height)
      return { header }
    }
  }
  await requireTerraWallet(wallet)
  await assert.rejects(requireTerraWallet({ ...wallet, getNetwork: async () => ({ network: 'mainnet' }) }), /not on Terra/)
  await assert.rejects(requireTerraWallet({ ...wallet, getHeaderForHeight: async () => ({ header: '00'.repeat(80) }) }), /checkpoint/)
})

function emailRoute(send, check, persist = async () => {}) {
  return createEmailVerification({
    provider: () => ({ verify: { v2: { services: () => ({
      verifications: { create: send }, verificationChecks: { create: check }
    }) } } }),
    writeVerifiedAttributes: persist
  })
}
test('Terra rejects out-of-scope email destinations before contacting the provider', async () => {
  let calls = 0
  const route = emailRoute(async () => { calls++; return { status: 'pending', to: email } }, async () => { calls++; return { status: 'approved', to: email } })
  let res = response()
  const auth = { identityKey: 'test-subject' }
  const server = { network: 'ttn', testEmailRecipients: new Set([email]) }
  await route.func({ body: { funcAction: 'sendEmail', email: 'outside@example.invalid' }, auth }, res, server)
  assert.equal(res.statusCode, 403)
  assert.equal(calls, 0)
  res = response()
  await route.func({ body: { funcAction: 'sendEmail', email }, auth }, res, server)
  assert.equal(res.statusCode, 200)
  assert.equal(calls, 1)
})
test('Email delivery waits for provider acceptance and never claims inbox delivery or false success', async () => {
  let resolve
  const pending = new Promise(done => { resolve = done })
  const route = emailRoute(() => pending, async () => ({}))
  const res = response()
  const request = route.func({ body: { funcAction: 'sendEmail', email }, auth: { identityKey: 'synthetic' } }, res)
  await new Promise(done => { setImmediate(done) })
  assert.equal(res.sends, 0)
  resolve({ status: 'pending', to: email })
  await request
  assert.equal(res.body.emailSentStatus, true)
  for (const send of [
    async () => { throw { response: { status: 429, data: 'private fixture token' } } },
    async () => { throw new Error('private fixture token') },
    async () => ({ status: 'failed', to: email }),
    async () => ({ status: 'pending', to: 'wrong@example.invalid' })
  ]) {
    const r = await invoke(emailRoute(send, async () => ({})), { funcAction: 'sendEmail', email })
    assert.notEqual(r.statusCode, 200)
    assert.equal(r.body.emailSentStatus, undefined)
    assert.ok(!JSON.stringify(r.body).includes('private fixture token'))
  }
})

test('Email persists only approved same-mailbox evidence under authenticated subject, without code', async () => {
  let recorded
  const route = emailRoute(async () => ({}), async () => ({ status: 'approved', to: email }), async (...args) => { recorded = args })
  const r = await invoke(route, { funcAction: 'verifyCode', verifyEmail: email, verificationCode: '123456' })
  assert.equal(r.body.verificationStatus, true)
  assert.deepEqual(recorded, ['fixture-subject', emailType, { email }])
  for (const result of [{ status: 'pending', to: email }, { status: 'approved', to: 'other@example.invalid' }]) {
    recorded = undefined
    const denied = await invoke(emailRoute(async () => ({}), async () => result, async (...args) => { recorded = args }),
      { funcAction: 'verifyCode', verifyEmail: email, verificationCode: '123456' })
    assert.equal(denied.body.verificationStatus, false)
    assert.equal(recorded, undefined)
  }
  const failed = await invoke(emailRoute(async () => ({}), async () => ({ status: 'approved', to: email }), async () => { throw new Error('DB offline') }),
    { funcAction: 'verifyCode', verifyEmail: email, verificationCode: '123456' })
  assert.equal(failed.statusCode, 503)
  assert.equal(failed.body.verificationStatus, undefined)
  assert.equal((await invoke(route, { funcAction: 'unknown' })).statusCode, 400)
})

function xFixture() {
  const f = { recorded: undefined, deleted: false, filters: [], record: { _id: 'fixture', requestTokenSecret: 'fixture-secret' } }
  const requests = {
    insertOne: async value => { f.inserted = value },
    findOneAndUpdate: async filter => { f.filters.push(filter); return { value: f.record } },
    deleteOne: async () => { f.deleted = true }
  }
  f.http = {
    post: async (url, _body, options) => { assert.equal(options.timeout, 10000); return ({ data: url.includes('request_token')
      ? 'oauth_token=fixture-request&oauth_token_secret=fixture-secret&oauth_callback_confirmed=true'
      : 'oauth_token=fixture-access&oauth_token_secret=fixture-access-secret' }) },
    get: async (_url, options) => { assert.equal(options.timeout, 10000); return ({ data: { screen_name: profile.userName, profile_image_url_https: profile.profilePhoto } }) }
  }
  f.dependencies = { http: f.http, getMongoClient: async () => ({ db: () => ({ collection: () => requests }) }),
    writeVerifiedAttributes: async (...args) => { f.recorded = args }, oauth: () => ({ authorize: () => ({}), toHeader: () => ({ Authorization: 'synthetic' }) }) }
  f.route = createXVerification(f.dependencies)
  return f
}
test('X persists exactly returned provider attributes, subject/freshness-binds OAuth request, then removes temporary secret', async () => {
  const f = xFixture()
  const begin = await invoke(f.route, { funcAction: 'makeRequest' })
  assert.equal(begin.statusCode, 200)
  assert.equal(f.inserted.identityKey, 'fixture-subject')
  assert.ok(f.inserted.createdAt instanceof Date)
  const r = await invoke(f.route, { funcAction: 'getUserInfo', oauthToken: 'fixture-request', oauthVerifier: 'fixture-verifier' })
  assert.equal(r.statusCode, 200)
  assert.deepEqual(r.body, profile)
  assert.deepEqual(f.recorded, ['fixture-subject', xType, profile])
  assert.equal(f.deleted, true)
  assert.equal(f.filters[0].identityKey, 'fixture-subject')
  assert.ok(f.filters[0].createdAt.$gte instanceof Date)
  assert.deepEqual(f.filters[0].processing, { $ne: true })
})
test('X missing/expired OAuth state and failed provider/storage never return attributes as verified', async () => {
  for (const fault of ['state', 'provider', 'storage', 'attributes']) {
    const f = xFixture()
    if (fault === 'state') f.record = undefined
    if (fault === 'provider') f.http.get = async () => { throw { response: { status: 401, data: 'secret' } } }
    if (fault === 'storage') f.dependencies.writeVerifiedAttributes = async () => { throw new Error('storage') }
    if (fault === 'attributes') f.http.get = async () => ({ data: { screen_name: profile.userName } })
    const r = await invoke(f.route, { funcAction: 'getUserInfo', oauthToken: 'fixture-request', oauthVerifier: 'fixture-verifier' })
    assert.notEqual(r.statusCode, 200)
    assert.equal(r.body.userName, undefined)
    assert.equal(f.deleted, false)
  }
})
function discordFixture(user = { id: '123456789012345678', username: profile.userName, avatar: 'abcdef' }) {
  const f = { recorded: undefined }
  f.http = { post: async () => ({ data: { access_token: 'fixture-private-token' } }),
    get: async () => ({ status: 200, data: { user } }) }
  f.dependencies = { http: f.http, writeVerifiedAttributes: async (...args) => { f.recorded = args } }
  f.route = createDiscordVerification(f.dependencies)
  return f
}
test('Discord returns and stores same provider profile with no token/code in decision', async () => {
  const f = discordFixture()
  const r = await invoke(f.route, { funcAction: 'getDiscordData', accessCode: 'fixture-private-code' })
  assert.equal(r.statusCode, 200)
  assert.deepEqual(f.recorded, ['fixture-subject', discordType, r.body])
  assert.ok(!JSON.stringify(r.body).includes('fixture-private'))
})
test('Discord provider/storage/missing profile failures and legacy generic route cannot report verification', async () => {
  for (const fault of ['provider', 'storage', 'attributes']) {
    const f = discordFixture(fault === 'attributes' ? { id: 'synthetic', avatar: null } : undefined)
    if (fault === 'provider') f.http.post = async () => { throw new Error('fixture-private-token') }
    if (fault === 'storage') f.dependencies.writeVerifiedAttributes = async () => { throw new Error('storage') }
    const r = await invoke(f.route, { funcAction: 'getDiscordData', accessCode: 'fixture-private-code' })
    assert.notEqual(r.statusCode, 200)
    assert.equal(r.body.userName, undefined)
  }
  assert.equal((await invoke(checkVerification, { preVerifiedData: { verificationType: 'email', email } })).statusCode, 410)
})

test('metadata uses actual injected issuer identity and preserves enabled exact types/sentinel limits', async () => {
  const issuer = new ProtoWallet(PrivateKey.fromHex('2'.padStart(64, '0')))
  const metadata = await issuerMetadata(issuer, 'test')
  assert.equal(metadata.version, require('../package.json').version)
  assert.equal(metadata.issuer.publicKey, (await issuer.getPublicKey({ identityKey: true })).publicKey)
  assert.deepEqual(metadata.families.filter(f => f.enabled).map(f => f.type), [emailType, xType, discordType])
  assert.equal(metadata.families.find(f => f.name === 'Telephone').enabled, false)
  assert.equal(metadata.verification.maxAgeSeconds, 900)
  assert.equal(metadata.revocation.supported, false)
  assert.equal(metadata.publication.required, false)
  assert.equal(metadata.issuer.checkpoint, undefined)
  const terra = await issuerMetadata(issuer, 'ttn')
  assert.deepEqual(terra.issuer.checkpoint, terraCheckpoint)
  assert.deepEqual(terra.families.filter(f => f.enabled).map(f => f.type), [emailType])
  assert.equal(terra.publication.supported, false)
  await assert.rejects(() => issuerMetadata({ getPublicKey: async () => { throw new Error('unavailable') } }, 'test'))
})


test('Discord maps authenticated default avatars for migrated and legacy accounts', async () => {
  for (const [discriminator, expected] of [['0', '5'], ['1234', '4']]) {
    const f = discordFixture({ id: '20971520', username: 'synthetic', avatar: null, discriminator })
    const r = await invoke(f.route, { funcAction: 'getDiscordData', accessCode: 'synthetic-code' })
    assert.equal(r.statusCode, 200)
    assert.equal(r.body.profilePhoto, 'https://cdn.discordapp.com/embed/avatars/' + expected + '.png')
    assert.deepEqual(f.recorded, ['fixture-subject', discordType, r.body])
  }
})

test('provider exceptions do not disclose sensitive config or log payloads', async () => {
  const captured = []
  const originalLog = console.log
  const originalError = console.error
  console.log = (...args) => { captured.push(args) }
  console.error = (...args) => { captured.push(args) }
  try {
    const f = discordFixture()
    f.http.post = async () => { throw { config: { headers: { Authorization: 'fixture-private-token' } }, response: { status: 401, data: 'fixture-private-code' } } }
    const r = await invoke(f.route, { funcAction: 'getDiscordData', accessCode: 'fixture-private-code' })
    assert.equal(r.statusCode, 503)
    assert.ok(!JSON.stringify(r.body).includes('fixture-private'))
    assert.deepEqual(captured, [])
  } finally {
    console.log = originalLog
    console.error = originalError
  }
})


test('Discord refuses malformed default-avatar evidence instead of fabricating an image', async () => {
  for (const user of [
    { id: '20971520', username: 'synthetic', avatar: null },
    { id: '20971520', username: 'synthetic', avatar: null, discriminator: 'abc' },
    { id: 'not-a-snowflake', username: 'synthetic', avatar: null, discriminator: '0' }
  ]) {
    const f = discordFixture(user)
    const r = await invoke(f.route, { funcAction: 'getDiscordData', accessCode: 'synthetic-code' })
    assert.equal(r.statusCode, 422)
    assert.equal(f.recorded, undefined)
  }
})


test('local HTTP BRC authentication transports real encrypted issuance and leaves metadata public', { timeout: 15000 }, async () => {
  const { CertifierServer } = require('../src/CertifierServer')
  const { AuthFetch } = require('@bsv/sdk')
  const f = await signingFixture()
    const service = new CertifierServer({}, { port: 0, wallet: f.issuer, monetize: false, sessionManager: new SessionManager() })
  // Test-only downstream route uses the production global authentication
  // middleware and the same signing handler with an isolated fixture store.
  service.app.post('/fixture-issuance', (req, res) => f.route.func(req, res, service))
  const listener = await new Promise(resolve => {
    const listener = service.app.listen(0, '127.0.0.1', () => { resolve(listener) })
  })
  const base = 'http://127.0.0.1:' + listener.address().port
  try {
    const metadata = await fetch(base + '/metadata')
    assert.equal(metadata.status, 200)
    assert.equal((await metadata.json()).issuer.publicKey, f.issuerKey)
    const anonymous = await fetch(base + '/fixture-issuance', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(f.body)
    })
    assert.notEqual(anonymous.status, 200)
    assert.equal(f.writes, 0)
    const client = new AuthFetch(f.client)
    const result = await client.fetch(base + '/fixture-issuance', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(f.body)
    })
    assert.equal(result.status, 200)
    const { certificate: c } = await result.json()
    assert.equal(c.subject, f.subject)
    assert.equal(c.certifier, f.issuerKey)
    assert.equal(await new Certificate(c.type, c.serialNumber, c.subject, c.certifier, c.revocationOutpoint, c.fields, c.signature).verify(), true)
    assert.deepEqual({ ...await MasterCertificate.decryptFields(f.client, f.body.masterKeyring, c.fields, f.issuerKey) }, { email })
    assert.equal(f.writes, 1)
  } finally {
    listener.closeAllConnections()
    await new Promise(resolve => { listener.close(resolve) })
  }
})

test('Terra binds one exact issuance receipt to the verified attempt and authenticated wallet', async () => {
  const { createTerraCertificateReceipt } = require('../src/routes/terraCertificateReceipt')
  const f = await signingFixture()
  const attemptId = '1653af41-9358-427e-80ea-1d7bab7e7f12'
  f.evidence.attemptId = attemptId
  let saved
  f.dependencies.getTerraReceiptByRequest = async (subject, type, requestId) =>
    saved?.identityKey === subject && saved.type === type && saved.requestId === requestId ? saved : null
  f.dependencies.saveTerraReceipt = async (binding, requestId, signedCertificate, serverNonce, encryptedKeyring) =>
    saved ??= { ...binding, _id: binding.attemptId, requestId, signedCertificate, serverNonce, encryptedKeyring }
  const server = { wallet: f.issuer, network: 'ttn' }
  const sign = async (body, id = attemptId) => {
    const res = response()
    await f.route.func({ body, auth: { identityKey: f.subject }, params: { attemptId: id } }, res, server)
    return res
  }
  const route = createTerraCertificateReceipt({
    findVerifiedAttributes: f.dependencies.findVerifiedAttributes,
    getTerraReceipt: async binding => saved?.attemptId === binding.attemptId &&
      saved.identityKey === binding.identityKey && saved.type === binding.type ? saved : null
  })
  const read = async (subject = f.subject) => {
    const res = response()
    res.setHeader = (key, value) => { assert.equal(key, 'Cache-Control'); assert.equal(value, 'no-store') }
    await route.func({ body: { attemptId }, auth: {identityKey: subject} }, res, server)
    return res
  }
  assert.deepEqual((await read()).body, { state: 'verified' })
  const otherAttemptId = '563cd249-5894-424b-8048-2ad7f325b901'
  assert.equal((await sign(f.body, otherAttemptId)).body.code, 'ERR_VERIFICATION_REQUIRED')
  const differentNonce = await createNonce(f.client, f.issuerKey)
  const competing = { ...f.body, clientNonce: differentNonce }
  const results = await Promise.all([sign(f.body), sign(competing)])
  assert.deepEqual(results.map(r => r.statusCode).sort(), [200, 409])
  const winner = results[0].statusCode === 200 ? f.body : competing
  const issued = results.find(r => r.statusCode === 200).body
  f.evidence = undefined
  assert.deepEqual((await sign(winner)).body, issued)
  const recovered = (await read()).body
  assert.equal(recovered.state, 'issued')
  assert.equal(recovered.certificate.serialNumber, issued.certificate.serialNumber)
  assert.equal(await Certificate.fromObject(recovered.certificate).verify(), true)
  assert.deepEqual({ ...await MasterCertificate.decryptFields(f.client, recovered.encryptedKeyring, recovered.certificate.fields, f.issuerKey) }, { email })
  assert.deepEqual((await read('another-wallet')).body, { state: 'unavailable' })
  assert.equal(f.writes, 0)
})

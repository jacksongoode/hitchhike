// Sends 10 KB through send.js, decrypts each push as the receiving browser would, and joins the
// parts out of order with receive.js.

import { test, beforeEach } from 'node:test'
import assert from 'node:assert'
import crypto from 'node:crypto'
import ece from 'http_ece'
import { send, split, createKeys, subscribe } from './send.js'
import { forward } from './relay.js'
import { receive, received, remove } from './receive.js'
import { b64, unb64, unpack7 } from './bytes.js'

// The Cache API, in memory.
const store = new Map()
const key = (request) => new URL(request.url ?? request, 'https://cache').href
globalThis.caches = {
  open: async () => ({
    put: async (request, response) => store.set(key(request), await response.arrayBuffer()),
    match: async (request) => store.has(key(request)) && new Response(store.get(key(request))),
    delete: async (request) => store.delete(key(request)),
    keys: async () => [...store.keys()].map((url) => ({ url })),
  }),
}

beforeEach(() => store.clear())

test('bytes survive the trip', async () => {
  const browser = crypto.createECDH('prime256v1')
  browser.generateKeys()
  const auth = crypto.randomBytes(16)
  const endpoint = 'https://fcm.googleapis.com/fcm/send/x'
  const address = { endpoint, p256dh: b64(browser.getPublicKey()), auth: b64(auth), ...(await createKeys()) }

  const pushes = []
  globalThis.fetch = async (url, { headers, body }) => (pushes.push({ url, headers, body }), { status: 201 })
  const bytes = new Uint8Array(crypto.randomBytes(10000))
  const id = new Uint8Array([7])
  assert.equal(await send(address, bytes, { id, relay: '/push', subject: 'https://example.com' }), 201)

  assert.equal(pushes.length, 3)
  assert.equal(new Set(pushes.map((p) => p.headers.authorization)).size, 1)
  for (const { url, headers, body } of pushes.reverse()) {
    assert.equal(url, '/push')
    assert.equal(headers['x-endpoint'], endpoint)
    assert.ok(body.length <= 4096)
    const text = ece.decrypt(Buffer.from(body), { version: 'aes128gcm', privateKey: browser, authSecret: auth })
    await receive(unpack7(text.toString('latin1')))
  }

  const [message] = await received()
  assert.deepEqual(message.id, id)
  assert.deepEqual(message.data, bytes)
  await remove(id)
  assert.equal((await received()).length, 0)
})

test('repeats are dropped', async () => {
  for (const size of [10, 9000]) {
    const id = new Uint8Array([size % 256])
    const parts = split(new Uint8Array(size), id)
    for (const part of [parts[0], ...parts]) await receive(part)
    assert.equal((await received()).length, 1)
    await remove(id)
    assert.equal((await receive(parts[0])).done, true)
    assert.equal((await received()).length, 0)
  }
  assert.ok([...store.keys()].every((url) => url.includes('/seen/')))
})

test('unfinished messages are dropped after 30 days', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const day = 86400 * 1000
  await receive(split(new Uint8Array(9000), new Uint8Array([1]))[0])
  await receive(split(new Uint8Array(1), new Uint8Array([2]))[0])
  t.mock.timers.tick(29 * day)
  await receive(split(new Uint8Array(1), new Uint8Array([3]))[0])
  assert.equal(store.size, 5) // a part, and two messages with their ids
  t.mock.timers.tick(2 * day)
  await receive(split(new Uint8Array(1), new Uint8Array([4]))[0])
  assert.equal(store.size, 5) // the part and the first id are gone, the messages stay
  assert.equal((await received()).length, 3)
})

test('parts shrink when the push service finds them too large', async () => {
  const { publicKey } = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits'])
  const p256dh = b64(await crypto.subtle.exportKey('raw', publicKey))
  const address = {
    endpoint: 'https://push.example.org/x',
    p256dh,
    auth: b64(new Uint8Array(16)),
    ...(await createKeys()),
  }
  const sizes = []
  globalThis.fetch = async (url, { body }) => (sizes.push(body.length), { status: body.length > 2744 ? 413 : 201 })
  assert.equal(await send(address, new Uint8Array(5000), { relay: '/push', subject: 'https://example.com' }), 201)
  assert.equal(sizes.length, 4) // one refused, then three
})

test('a subscription from other keys is replaced', async () => {
  const [mine, other] = [await createKeys(), await createKeys()]
  const subscription = (keys, endpoint) => ({
    options: { applicationServerKey: unb64(keys.vpub).buffer },
    unsubscribe: async () => {},
    toJSON: () => ({ endpoint, keys: {} }),
  })
  const endpoint = async (existing, options) => {
    const pushManager = { getSubscription: async () => existing, subscribe: async () => subscription(mine, 'new') }
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: { serviceWorker: { ready: { pushManager } } },
    })
    return (await subscribe(mine, options)).endpoint
  }
  assert.equal(await endpoint(subscription(mine, 'old')), 'old')
  assert.equal(await endpoint(subscription(other, 'old')), 'new')
  assert.equal(await endpoint(subscription(mine, 'old'), { fresh: true }), 'new')
  assert.equal(await endpoint(null), 'new')
})

test('invalid parts are rejected', async () => {
  // part 3 of 3, 0 of 0, and one cut short
  for (const end of [[3, 3], [0, 0], [0]]) {
    await assert.rejects(receive(new Uint8Array([1, 1, 7, ...end])), /invalid part/)
  }
  assert.equal(store.size, 0)
})

test('only Uint8Arrays are sent', () => {
  assert.throws(() => split(new ArrayBuffer(10), new Uint8Array(8)), TypeError)
  assert.throws(() => split(new Uint8Array(10), Date.now()), TypeError)
})

test('the relay only posts to push services and allowed hosts', async () => {
  globalThis.fetch = async () => new Response('', { status: 201 })
  const status = async (endpoint, options) =>
    (await forward(new Request('https://relay', { method: 'POST', headers: { 'x-endpoint': endpoint } }), options))
      .status
  assert.equal(await status('https://fcm.googleapis.com/fcm/send/x'), 201)
  assert.equal(await status('https://storage.googleapis.com/x'), 400)
  assert.equal(await status('https://push.example.org/x'), 400)
  assert.equal(await status('https://push.example.org/x', { hosts: ['push.example.org'] }), 201)
})

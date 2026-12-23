// Sends 10 KB through send.js, decrypts each push as the receiving browser would, and joins the
// parts out of order with receive.js.

import { test } from 'node:test'
import assert from 'node:assert'
import crypto from 'node:crypto'
import ece from 'http_ece'
import { send, createKeys } from './send.js'
import { receive, received, remove } from './receive.js'
import { b64, unpack7 } from './bytes.js'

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

test('invalid parts are rejected', async () => {
  // part 3 of 3, 0 of 0, and one cut short
  for (const end of [[3, 3], [0, 0], [0]]) {
    await assert.rejects(receive(new Uint8Array([1, 1, 7, ...end])), /invalid part/)
  }
  assert.equal(store.size, 0)
})

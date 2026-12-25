// Send a message to a browser through Web Push, in as many parts as it needs (up to 255).
//
// The receiver makes a VAPID key pair (createKeys), subscribes with it (subscribe), and hands out an
// address: { endpoint, p256dh, auth, vpub, vd }. Anyone holding the address can send to it, signing
// with the receiver's own key, so the relay that forwards pushes (relay.js) holds no secrets.
//
// Each push carries one part, [version][id length][id][part][count][bytes]. part counts from 0, and
// receive.js joins them in that order, whatever order they arrive in.
// The push service holds pushes while the receiver is offline, so nothing is stored on our side.

import { b64, unb64, encode, concat, pack7 } from './bytes.js'

export const VERSION = 1
const HEADER_BYTES = 4 // version, id length, part, count
const MAX_COUNT = 255

// Chrome hands push data to the service worker as UTF-8 text, so raw binary arrives as null
// (https://issues.chromium.org/issues/333182458). Parts travel as 7-bit ASCII (pack7).
const partSize = (push) => Math.floor(((push - 103) * 7) / 8) // encryption adds 103 bytes
const MAX_PART = partSize(4096)
const SMALL_PART = partSize(2744) // all that fits when Mozilla relays a push through Google, as base64

// How many bytes fit in this many pushes, under an id this long.
export const capacity = (pushes, idLength) => pushes * (MAX_PART - HEADER_BYTES - idLength)

const P256_SIGNING = { name: 'ECDSA', namedCurve: 'P-256' }
const P256_KEY_AGREEMENT = { name: 'ECDH', namedCurve: 'P-256' }

export async function createKeys() {
  const keys = await crypto.subtle.generateKey(P256_SIGNING, true, ['sign'])
  const publicKey = await crypto.subtle.exportKey('raw', keys.publicKey)
  const privateKey = await crypto.subtle.exportKey('jwk', keys.privateKey)
  return { vpub: b64(publicKey), vd: privateKey.d }
}

// Subscribe this browser with keys from createKeys. Returns { endpoint, p256dh, auth }, which with
// the keys makes its address. A subscription left over from other keys is replaced; fresh replaces any.
export async function subscribe({ vpub }, { fresh = false } = {}) {
  const { pushManager } = await navigator.serviceWorker.ready
  let subscription = await pushManager.getSubscription()
  if (subscription && (fresh || b64(subscription.options.applicationServerKey) !== vpub)) {
    await subscription.unsubscribe()
    subscription = null
  }
  subscription ??= await pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: unb64(vpub) })

  const { endpoint, keys } = subscription.toJSON()
  return { endpoint, p256dh: keys.p256dh, auth: keys.auth }
}

// Split a message into parts under an id, which receive.js groups them by.
export function split(bytes, id, size = MAX_PART) {
  if (![bytes, id].every((b) => b instanceof Uint8Array)) throw new TypeError('bytes and id must be Uint8Arrays')
  const room = size - HEADER_BYTES - id.length
  const count = Math.max(1, Math.ceil(bytes.length / room))
  if (count > MAX_COUNT || id.length > 255) throw new Error('too big to send')
  return Array.from({ length: count }, (_, part) =>
    concat([VERSION, id.length], id, [part, count], bytes.subarray(part * room, (part + 1) * room)),
  )
}

// Send a message to an address, in smaller parts if the push service finds them too large (413).
// Returns its HTTP status: the first failure, or the last. To retry, send again with the same id.
export async function send(to, bytes, { id = crypto.getRandomValues(new Uint8Array(8)), ...options } = {}) {
  let status
  for (const size of [MAX_PART, SMALL_PART]) {
    for (const part of split(bytes, id, size)) {
      status = await push(to, part, options)
      if (status >= 300) break
    }
    if (status !== 413) break
  }
  return status
}

// Push one part. Browsers can't post to push services directly, so it goes through relay, the URL
// of a relay.js. subject is the contact the push service sees: an https: or mailto: URL, by default
// this page's origin. Returns the HTTP status, and throws if the address has no endpoint.
export async function push(
  to,
  part,
  { relay, ttl = 86400, urgency = 'high', subject = globalThis.location?.origin } = {},
) {
  if (!relay || !subject) throw new Error('relay and subject are required')
  if (!to.endpoint) throw new Error('no push address')

  const res = await fetch(relay, {
    method: 'POST',
    headers: {
      'x-endpoint': to.endpoint,
      authorization: `vapid t=${await token(to, subject)}, k=${to.vpub}`,
      ttl: String(ttl), // the push service drops it after this many seconds
      urgency,
      'content-encoding': 'aes128gcm',
    },
    body: await encrypt(encode(pack7(part)), to),
  })
  return res.status
}

// Tokens last 12 hours and are reused until their last. Apple allows a new one at most hourly.
const tokens = new Map()

function token({ endpoint, vpub, vd }, sub) {
  const aud = new URL(endpoint).origin
  const now = Math.floor(Date.now() / 1000)
  const name = [vpub, vd, aud, sub].join(' ')
  if (!(tokens.get(name)?.exp > now + 3600)) {
    const exp = now + 12 * 3600
    tokens.set(name, { exp, jwt: signJwt({ vpub, vd }, { aud, exp, sub }) })
  }
  return tokens.get(name).jwt
}

async function signJwt({ vpub, vd }, claims) {
  const raw = unb64(vpub) // 0x04, then 32 bytes of x, then 32 bytes of y
  const jwk = { kty: 'EC', crv: 'P-256', d: vd, x: b64(raw.slice(1, 33)), y: b64(raw.slice(33)) }
  const key = await crypto.subtle.importKey('jwk', jwk, P256_SIGNING, false, ['sign'])

  const header = { typ: 'JWT', alg: 'ES256' }
  const unsigned = `${b64(encode(JSON.stringify(header)))}.${b64(encode(JSON.stringify(claims)))}`
  const signature = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, encode(unsigned))
  return `${unsigned}.${b64(signature)}`
}

// Web Push message encryption (RFC 8291), as a single aes128gcm record (RFC 8188).
// Only the friend's browser, which holds the private half of p256dh, can read it.
async function encrypt(plaintext, { p256dh, auth }) {
  const receiverKey = unb64(p256dh)

  // A one-off key pair for this push, agreed with the receiver's key.
  const senderKeys = await crypto.subtle.generateKey(P256_KEY_AGREEMENT, true, ['deriveBits'])
  const senderKey = new Uint8Array(await crypto.subtle.exportKey('raw', senderKeys.publicKey))
  const receiver = await crypto.subtle.importKey('raw', receiverKey, P256_KEY_AGREEMENT, false, [])
  const shared = await crypto.subtle.deriveBits({ name: 'ECDH', public: receiver }, senderKeys.privateKey, 256)

  // Mix in the subscription's auth secret, then derive the content key and nonce.
  const salt = crypto.getRandomValues(new Uint8Array(16))
  const ikm = await hkdf(unb64(auth), shared, concat(encode('WebPush: info\0'), receiverKey, senderKey), 32)
  const contentKey = await hkdf(salt, ikm, encode('Content-Encoding: aes128gcm\0'), 16)
  const nonce = await hkdf(salt, ikm, encode('Content-Encoding: nonce\0'), 12)

  const key = await crypto.subtle.importKey('raw', contentKey, 'AES-GCM', false, ['encrypt'])
  const padded = concat(plaintext, [2]) // 2 marks the last (and only) record
  const ciphertext = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, key, padded))

  // Header: salt, record size (4096), sender key length (65), sender key.
  const recordSize = [0, 0, 16, 0]
  return concat(salt, recordSize, [senderKey.length], senderKey, ciphertext)
}

async function hkdf(salt, ikm, info, length) {
  const key = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits'])
  const bits = await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, key, length * 8)
  return new Uint8Array(bits)
}

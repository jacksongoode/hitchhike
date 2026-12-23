// The receiving end of send.js, for a service worker or a page. Parts are kept in a cache until
// their message has every one, then joined in order into the message, kept until removed. A message
// missing a part never completes.

import { b64, unb64, concat, unpack7 } from './bytes.js'
import { VERSION } from './send.js'

const open = () => caches.open('hitchhike')
const bytesOf = async (response) => new Uint8Array(await response.arrayBuffer())
const paths = async (cache, prefix) => (await cache.keys()).filter((r) => new URL(r.url).pathname.startsWith(prefix))

// File one part: a push event's data, or bytes that came some other way. Returns { id, done }, where
// done means the message is whole.
export async function receive(data) {
  if (!data) throw new Error('it arrived empty') // some push routes drop the payload
  const bytes = data instanceof Uint8Array ? data : unpack7(data.text())
  if (bytes[0] !== VERSION) throw new Error(`unknown version ${bytes[0]}`)
  const id = bytes.subarray(2, 2 + bytes[1])
  const [part, count] = bytes.subarray(2 + id.length, 4 + id.length)
  if (!(part < count)) throw new Error(`invalid part ${part} of ${count}`) // or cut short
  const prefix = `/part/${b64(id)}/${count}/`

  const cache = await open()
  await cache.put(prefix + part, new Response(bytes.subarray(4 + id.length)))
  const parts = await paths(cache, prefix)
  if (parts.length < count) return { id, done: false }

  const responses = await Promise.all(Array.from({ length: count }, (_, i) => cache.match(prefix + i)))
  if (responses.every(Boolean)) {
    await cache.put(`/done/${b64(id)}`, new Response(concat(...(await Promise.all(responses.map(bytesOf))))))
    await Promise.all(parts.map((r) => cache.delete(r)))
  } // otherwise another receive joined them first
  return { id, done: true }
}

// Every whole message: [{ id, data }].
export async function received() {
  const cache = await open()
  return Promise.all(
    (await paths(cache, '/done/')).map(async (r) => ({
      id: unb64(new URL(r.url).pathname.slice('/done/'.length)),
      data: await bytesOf(await cache.match(r)),
    })),
  )
}

export async function remove(id) {
  await (await open()).delete(`/done/${b64(id)}`)
}

// The receiving end of send.js, for a service worker or a page. Parts are kept in a cache until
// their message has every one, then joined in order into the message, kept until removed. Its id is
// remembered, so repeats are dropped. A message missing a part never completes.

import { b64, unb64, concat, unpack7 } from './bytes.js'
import { VERSION } from './send.js'

const open = () => caches.open('hitchhike')
const bytesOf = async (response) => new Uint8Array(await response.arrayBuffer())
const paths = async (cache) => (await cache.keys()).map((r) => new URL(r.url).pathname)

// Parts and remembered ids end in the time they were filed, and are dropped after 30 days. Apple and
// Mozilla hold a push no longer than that, and Google 28 days.
const KEEP = 30 * 86400 * 1000
const expired = (path) => !path.startsWith('/done/') && Number(path.split('/').pop()) < Date.now() - KEEP

// File one part: a push event's data, or bytes that came some other way. Returns { id, done }, where
// done means the message is whole.
export async function receive(data) {
  if (!data) throw new Error('it arrived empty') // some push routes drop the payload
  const bytes = data instanceof Uint8Array ? data : unpack7(data.text())
  if (bytes[0] !== VERSION) throw new Error(`unknown version ${bytes[0]}`)
  const id = bytes.subarray(2, 2 + bytes[1])
  const [part, count] = bytes.subarray(2 + id.length, 4 + id.length)
  if (!(part < count)) throw new Error(`invalid part ${part} of ${count}`) // or cut short
  const name = b64(id)

  const cache = await open()
  await cache.put(`/part/${name}/${count}/${part}/${Date.now()}`, new Response(bytes.subarray(4 + id.length)))
  const all = await paths(cache)
  const find = (prefix) => all.find((path) => path.startsWith(prefix))

  const seen = find(`/seen/${name}/`)
  const parts = Array.from({ length: count }, (_, i) => find(`/part/${name}/${count}/${i}/`))
  const done = Boolean(seen) || parts.every(Boolean)
  if (done && !seen) {
    const responses = await Promise.all(parts.map((path) => cache.match(path)))
    if (responses.every(Boolean)) {
      await cache.put(`/done/${name}`, new Response(concat(...(await Promise.all(responses.map(bytesOf))))))
      await cache.put(`/seen/${name}/${Date.now()}`, new Response())
    } // otherwise another receive joined them first
  }

  const stale = all.filter((path) => expired(path) || (done && path.startsWith(`/part/${name}/`)))
  await Promise.all(stale.map((path) => cache.delete(path)))
  return { id, done }
}

// Every whole message: [{ id, data }].
export async function received() {
  const cache = await open()
  const done = (await paths(cache)).filter((path) => path.startsWith('/done/'))
  return Promise.all(
    done.map(async (path) => ({
      id: unb64(path.slice('/done/'.length)),
      data: await bytesOf(await cache.match(path)),
    })),
  )
}

export async function remove(id) {
  await (await open()).delete(`/done/${b64(id)}`)
}

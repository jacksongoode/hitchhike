// The relay send.js posts to, for Cloudflare Workers or any server with fetch-style requests.
// Browsers can't post to push services themselves, so they post here with the push endpoint in
// x-endpoint. It forwards the push untouched and keeps nothing.

// Only real push services, so the relay can't be used to post anywhere else. hosts allows more, such
// as a self-hosted UnifiedPush server.
const PUSH_HOST =
  /(^|\.)(push\.apple\.com|fcm\.googleapis\.com|push\.services\.mozilla\.com|notify\.windows\.com|ntfy\.sh)$/
const PUSH_HEADERS = ['authorization', 'ttl', 'urgency', 'content-encoding']

export async function forward(req, { hosts = [] } = {}) {
  const to = URL.parse(req.headers.get('x-endpoint') ?? '')
  if (to?.protocol !== 'https:' || !(PUSH_HOST.test(to.hostname) || hosts.includes(to.host))) {
    return new Response('bad endpoint', { status: 400 })
  }

  const headers = {}
  for (const name of PUSH_HEADERS) {
    if (req.headers.has(name)) headers[name] = req.headers.get(name)
  }

  const res = await fetch(to, { method: 'POST', headers, body: await req.arrayBuffer() })
  return new Response(await res.text(), { status: res.status })
}

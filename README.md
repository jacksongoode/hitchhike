# hitchhike

Send messages to a browser through Web Push, even ones too big for a single push. Each message is split into parts, one per push, encrypted for the receiving browser, and joined again in its service worker. The push service holds them while the browser is offline.

Alpha: the API and message format may change.

```sh
npm install hitchhike@alpha
```

## Use

The receiver makes keys, subscribes, and hands out its address. Whoever has the address can send to it.

```js
import { createKeys, subscribe } from 'hitchhike/send'

const keys = await createKeys()
const address = { ...keys, ...(await subscribe(keys)) }
```

Make the keys once and save them. Subscribing with new keys replaces the subscription, and the old address stops working.

A sender, with an optional `id` (8 random bytes by default):

```js
import { send } from 'hitchhike/send'

await send(address, new TextEncoder().encode('hello'), { relay: '/push' })
```

It returns the push service's HTTP status. 404 or 410 means the address no longer works. To retry after any other failure, pass your own `id` and send again with the same one. The receiver drops whatever it already has.

The receiver's service worker:

```js
import { receive } from 'hitchhike/receive'

self.addEventListener('push', (event) =>
  event.waitUntil(
    (async () => {
      const result = await receive(event.data).catch(console.error)
      await self.registration.showNotification(result?.done ? 'New message' : 'Receiving…')
    })(),
  ),
)
```

Its page:

```js
import { received, remove } from 'hitchhike/receive'

for (const { id, data } of await received()) {
  // use data, then
  await remove(id)
}
```

Browsers can't post to push services themselves, so `send` posts to a relay. On Cloudflare Workers or any server with fetch-style requests:

```js
import { forward } from 'hitchhike/relay'

export default { fetch: (req) => forward(req) }
```

## Format

Each push carries one part:

```
[version][id length][id][part][count][bytes]
```

Every field but `id` and `bytes` is one byte. The parts of a message share its `id`. `part` counts from 0 to `count - 1`, and the receiver joins them in that order, whatever order they arrive in. It rejects any other `part`.

Messages have no order between them. If yours need one, start the `id` with the time sent and end it with random bytes, since a message whose `id` was already received is dropped as a repeat.

## Platforms

**iOS and iPadOS 16.4+.** Push works only in a site added to the Home Screen, from Safari, Chrome, Edge or Firefox, not in a browser tab.

- Ask for notification permission from a tap inside the Home Screen app.
- Show a notification for every push, or iOS revokes the permission.
- Safari ignores the notification `tag`, so close earlier notifications yourself.
- Pushes go through Apple (`web.push.apple.com`).

**Android.** Chrome, Samsung Internet, Edge and Opera push through Google's FCM, which needs Google Play Services. Firefox also relies on FCM, through Mozilla's push service.

- Chrome drops push data that isn't UTF-8. hitchhike sends 7-bit text, so this is handled.
- Firefox through FCM fits less per push, so `send` falls back to parts of about 2.3 KB when full-size ones are refused. This is untested.
- Without Google Play Services, IronFox and Fennec F-Droid push through UnifiedPush and a distributor app such as ntfy. For a self-hosted server, the sender's relay must allow its host: `forward(req, { hosts: ['push.example.org'] })`.

**Desktop.** Chrome, Edge and Firefox while running, and Safari 16.1+ on macOS 13+ even when closed.

## Limits

- About 3.4 KB per part, and 255 parts per message. Designed for up to three parts (about 10 KB); larger messages work best while the receiver is online.
- Google allows 240 pushes a minute and 5,000 an hour to one device: about 14 KB/s, but only 17 MB an hour. Apple doesn't publish its limits.
- Delivery isn't guaranteed, and a message missing a part never completes. Its parts are dropped after 30 days. Push services may hold only a few pushes for an offline browser, and drop them before their TTL ends ([RFC 8030](https://www.rfc-editor.org/rfc/rfc8030#section-5.2)).
- An address holds the receiver's VAPID signing key. Share it only with trusted senders.

## License

MIT

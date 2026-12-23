# hitchhike

Send bytes of any length to a browser through Web Push. Each message is split into parts, one per push, encrypted for the receiving browser, and joined again in its service worker. The push service holds them while the browser is offline, so nothing is stored on your side.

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

A sender, with an optional `id` (8 random bytes by default):

```js
import { send } from 'hitchhike/send'

await send(address, new TextEncoder().encode('hello'), { relay: '/push' })
```

The receiver's service worker:

```js
import { receive, received, remove } from 'hitchhike/receive'

self.addEventListener('push', (event) =>
  event.waitUntil(
    (async () => {
      const { done } = await receive(event.data)
      await self.registration.showNotification(done ? 'New message' : 'Receiving…')
    })(),
  ),
)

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

Messages have no order between them. If yours need one, put it in the `id`, such as the time sent.

## Platforms

**iOS and iPadOS 16.4+.** Push works only in a site added to the Home Screen, from Safari, Chrome, Edge or Firefox, not in a browser tab.

- Ask for notification permission from a tap inside the Home Screen app.
- Show a notification for every push, or iOS revokes the permission.
- Safari ignores the notification `tag`, so close earlier notifications yourself.
- Pushes go through Apple (`web.push.apple.com`).

**Android.** Chrome, Samsung Internet, Edge and Opera push through Google's FCM, which needs Google Play Services. Firefox also relies on FCM, through Mozilla's push service.

- Chrome drops push data that isn't UTF-8. hitchhike sends 7-bit text, so this is handled.
- Firefox through FCM fits less per push (about 2.7 KB), so full-size parts may be rejected. Untested.
- Without Google Play Services, IronFox and Fennec F-Droid push through UnifiedPush and a distributor app such as ntfy. Add a self-hosted distributor's host to `relay.js`.

**Desktop.** Chrome, Edge, Firefox and Safari 16.1+ on macOS 13+, while the browser is running.

## Limits

- About 3.4 KB per part, and 255 parts per message.
- Google allows 240 pushes a minute and 5,000 an hour to one device: about 14 KB/s, but only 17 MB an hour. Apple doesn't publish its limits.
- Delivery isn't guaranteed, and a message missing a part never completes. Push services may hold only a few pushes for an offline browser, and drop them before their TTL ends ([RFC 8030](https://www.rfc-editor.org/rfc/rfc8030#section-5.2)).
- An address holds the receiver's VAPID signing key. Share it only with trusted senders.

## License

MIT

// Byte helpers shared by send.js and receive.js.

export const encode = (text) => new TextEncoder().encode(text)

// base64url without padding, the form push keys and JWTs use.
export function b64(bytes) {
  return btoa(String.fromCharCode(...new Uint8Array(bytes)))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '')
}

// Accepts base64url or plain base64.
export function unb64(text) {
  const plain = text.replace(/-/g, '+').replace(/_/g, '/')
  return Uint8Array.from(atob(plain), (c) => c.charCodeAt(0))
}

// Seven bits per character. Plain ASCII is valid UTF-8, which Chrome needs for push data, and it
// carries 7 bits per byte where base64 carries 6.
export function pack7(bytes) {
  let text = ''
  let bits = 0
  let count = 0
  for (const byte of bytes) {
    bits = (bits << 8) | byte
    count += 8
    while (count >= 7) text += String.fromCharCode((bits >> (count -= 7)) & 127)
    bits &= (1 << count) - 1
  }
  return count ? text + String.fromCharCode((bits << (7 - count)) & 127) : text
}

export function unpack7(text) {
  const bytes = []
  let bits = 0
  let count = 0
  for (let i = 0; i < text.length; i++) {
    bits = (bits << 7) | text.charCodeAt(i)
    count += 7
    if (count >= 8) bytes.push((bits >> (count -= 8)) & 255)
    bits &= (1 << count) - 1
  }
  return new Uint8Array(bytes)
}

export function concat(...parts) {
  const out = new Uint8Array(parts.reduce((total, part) => total + part.length, 0))
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.length
  }
  return out
}

// Minimal RFC 1928 + RFC 1929 SOCKS5 CONNECT client helper (zero dependencies).
import { connect as netConnect, isIP, type Socket } from 'node:net'

export interface Socks5ConnectOptions {
  readonly proxyHost: string
  readonly proxyPort: number
  readonly targetHost: string
  readonly targetPort: number
  readonly username?: string
  readonly password?: string
}

function encodeIPv6(addr: string): Buffer {
  const clean = addr.split('%')[0] ?? addr
  const [head, tail] = clean.split('::')
  const headParts = head ? head.split(':').filter(Boolean) : []
  const tailParts = tail !== undefined ? (tail ? tail.split(':').filter(Boolean) : []) : []
  const missing = tail !== undefined ? 8 - (headParts.length + tailParts.length) : 0
  const groups = [
    ...headParts,
    ...Array.from({ length: Math.max(0, missing) }, () => '0'),
    ...tailParts,
  ]
  const out = Buffer.alloc(16)
  for (let i = 0; i < 8; i++) {
    out.writeUInt16BE(Number.parseInt(groups[i] ?? '0', 16) & 0xffff, i * 2)
  }
  return out
}

function encodeAddress(host: string): Buffer {
  const family = isIP(host)
  if (family === 4) {
    return Buffer.from([0x01, ...host.split('.').map((n) => Number(n) & 0xff)])
  }
  if (family === 6) {
    return Buffer.concat([Buffer.from([0x04]), encodeIPv6(host)])
  }
  const nameBuf = Buffer.from(host, 'utf8')
  if (nameBuf.length === 0 || nameBuf.length > 255) {
    throw new Error(`invalid SOCKS5 target host length: ${host}`)
  }
  return Buffer.concat([Buffer.from([0x03, nameBuf.length]), nameBuf])
}

function replyHeaderLength(buf: Buffer): number | null {
  if (buf.length < 5) return null
  const atyp = buf[3]
  if (atyp === 0x01) return buf.length >= 10 ? 10 : null
  if (atyp === 0x04) return buf.length >= 22 ? 22 : null
  if (atyp === 0x03) {
    const len = buf[4] ?? 0
    return buf.length >= 5 + len + 2 ? 5 + len + 2 : null
  }
  return -1
}

/** Connect to `targetHost:targetPort` through a SOCKS5 (`socks5:`/`socks5h:`) proxy. */
export function openSocks5Tunnel(opts: Socks5ConnectOptions): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const sock = netConnect(opts.proxyPort, opts.proxyHost)
    let stage: 'greeting' | 'auth' | 'connect' = 'greeting'
    let buf = Buffer.alloc(0)
    let done = false

    const fail = (err: Error): void => {
      if (done) return
      done = true
      sock.removeListener('data', onData)
      sock.removeListener('error', onError)
      sock.removeListener('close', onClose)
      sock.destroy()
      reject(err)
    }

    const sendConnect = (): void => {
      stage = 'connect'
      const addrBuf = encodeAddress(opts.targetHost)
      const portBuf = Buffer.alloc(2)
      portBuf.writeUInt16BE(opts.targetPort, 0)
      sock.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00]), addrBuf, portBuf]))
    }

    const onData = (chunk: Buffer): void => {
      buf = Buffer.concat([buf, chunk])
      while (!done) {
        if (stage === 'greeting') {
          if (buf.length < 2) return
          if (buf[0] !== 0x05) {
            fail(new Error(`invalid SOCKS5 greeting version: ${buf[0]}`))
            return
          }
          const method = buf[1]
          buf = buf.subarray(2)
          if (method === 0x00) {
            sendConnect()
            continue
          }
          if (method === 0x02) {
            const uBuf = Buffer.from(opts.username ?? '', 'utf8')
            const pBuf = Buffer.from(opts.password ?? '', 'utf8')
            if (uBuf.length > 255 || pBuf.length > 255) {
              fail(new Error('SOCKS5 credentials exceed 255 bytes'))
              return
            }
            stage = 'auth'
            sock.write(Buffer.concat([Buffer.from([0x01, uBuf.length]), uBuf, Buffer.from([pBuf.length]), pBuf]))
            continue
          }
          fail(new Error(`SOCKS5 upstream rejected auth methods (method=${method})`))
          return
        }

        if (stage === 'auth') {
          if (buf.length < 2) return
          const status = buf[1]
          buf = buf.subarray(2)
          if (status !== 0x00) {
            fail(new Error(`SOCKS5 username/password auth failed (status=${status})`))
            return
          }
          sendConnect()
          continue
        }

        const replyLen = replyHeaderLength(buf)
        if (replyLen === null) return
        if (replyLen < 0) {
          fail(new Error(`SOCKS5 unsupported address type in reply: ${buf[3]}`))
          return
        }
        const ver = buf[0]
        const rep = buf[1]
        if (ver !== 0x05 || rep !== 0x00) {
          fail(new Error(`SOCKS5 CONNECT failed (ver=${ver}, rep=${rep})`))
          return
        }
        const remainder = buf.subarray(replyLen)
        done = true
        sock.removeListener('data', onData)
        sock.removeListener('error', onError)
        sock.removeListener('close', onClose)
        if (remainder.length > 0) sock.unshift(remainder)
        resolve(sock)
        return
      }
    }

    const onError = (err: Error): void => fail(err)
    const onClose = (): void => fail(new Error('SOCKS5 upstream closed before handshake completed'))

    sock.on('data', onData)
    sock.once('error', onError)
    sock.once('close', onClose)
    sock.once('connect', () => {
      const hasAuth = Boolean((opts.username && opts.username.length > 0) || (opts.password && opts.password.length > 0))
      sock.write(hasAuth ? Buffer.from([0x05, 0x02, 0x00, 0x02]) : Buffer.from([0x05, 0x01, 0x00]))
    })
  })
}

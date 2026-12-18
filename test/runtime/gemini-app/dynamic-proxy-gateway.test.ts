import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, request as httpRequest, type Server } from 'node:http'
import { createServer as createTcpServer, type Server as TcpServer } from 'node:net'
import { DynamicProxyGateway } from '../../../src/runtime/net/dynamic-proxy-gateway.ts'

function startMockUpstream(tag: string): Promise<{ server: Server; port: number }> {
  return new Promise((resolve, reject) => {
    const server = createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/plain' })
      res.end(`${tag}:${req.url ?? ''}`)
    })
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      const addr = server.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      resolve({ server, port })
    })
  })
}

function fetchViaProxy(proxyPort: number, targetUrl: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: '127.0.0.1', port: proxyPort, method: 'GET', path: targetUrl },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => chunks.push(c))
        res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
      },
    )
    req.on('error', reject)
    req.end()
  })
}

describe('dynamic upstream proxy gateway', () => {
  it('validates and hot-swaps upstream proxy configuration cleanly', () => {
    const gateway = new DynamicProxyGateway({ host: '127.0.0.1', port: 0 })
    assert.equal(gateway.status().running, false)
    assert.equal(gateway.status().upstreamUrl, null)

    gateway.setUpstream('http://proxy-a.local:7890')
    assert.equal(gateway.status().upstreamUrl, 'http://proxy-a.local:7890')

    gateway.setUpstream('http://user:pass@proxy-b.local:7891')
    assert.equal(gateway.status().upstreamUrl, 'http://user:pass@proxy-b.local:7891')

    gateway.setUpstream('socks5://u:p@socks-a.local:1080')
    assert.equal(gateway.status().upstreamUrl, 'socks5://u:p@socks-a.local:1080')

    gateway.setUpstream('socks5h://socks-b.local:1081')
    assert.equal(gateway.status().upstreamUrl, 'socks5h://socks-b.local:1081')

    gateway.setUpstream(undefined)
    assert.equal(gateway.status().upstreamUrl, null)

    assert.throws(() => gateway.setUpstream('ftp://bad-proto.local:21'), /unsupported upstream proxy protocol/)
  })

  it('tunnels HTTP requests through socks5h upstream with username/password auth', async (t) => {
    let socksAuthedUser = ''
    let socksTargetHost = ''
    const socksServer: TcpServer = createTcpServer((sock) => {
      let stage = 0
      let buf = Buffer.alloc(0)
      sock.on('data', (chunk: Buffer) => {
        buf = Buffer.concat([buf, chunk])
        if (stage === 0 && buf.length >= 2) {
          buf = buf.subarray(2 + (buf[1] ?? 0))
          sock.write(Buffer.from([0x05, 0x02]))
          stage = 1
        }
        if (stage === 1 && buf.length >= 2) {
          const uLen = buf[1] ?? 0
          const pOff = 2 + uLen
          if (buf.length < pOff + 1) return
          const pLen = buf[pOff] ?? 0
          if (buf.length < pOff + 1 + pLen) return
          socksAuthedUser = buf.subarray(2, 2 + uLen).toString('utf8')
          buf = buf.subarray(pOff + 1 + pLen)
          sock.write(Buffer.from([0x01, 0x00]))
          stage = 2
        }
        if (stage === 2 && buf.length >= 7) {
          const atyp = buf[3]
          const hostLen = atyp === 0x03 ? (buf[4] ?? 0) : 0
          const packetLen = atyp === 0x03 ? 5 + hostLen + 2 : 10
          if (buf.length < packetLen) return
          socksTargetHost = buf.subarray(5, 5 + hostLen).toString('utf8')
          buf = buf.subarray(packetLen)
          sock.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 80]))
          stage = 3
        }
        if (stage === 3 && buf.includes('\r\n\r\n')) {
          buf = Buffer.alloc(0)
          sock.end('HTTP/1.1 200 OK\r\nContent-Length: 7\r\nConnection: close\r\n\r\nSOCKS5!')
        }
      })
    })
    try {
      await new Promise<void>((resolve, reject) => {
        socksServer.once('error', reject)
        socksServer.listen(0, '127.0.0.1', () => {
          socksServer.off('error', reject)
          resolve()
        })
      })
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EPERM') {
        t.skip('loopback TCP listen is blocked in this sandbox')
        return
      }
      throw err
    }

    const addr = socksServer.address()
    const socksPort = typeof addr === 'object' && addr ? addr.port : 0
    const gateway = new DynamicProxyGateway({ host: '127.0.0.1', port: 0 })
    try {
      const bound = await gateway.start()
      gateway.setUpstream(`socks5h://alice:secret@127.0.0.1:${socksPort}`)
      const body = await fetchViaProxy(bound.port, 'http://remote.test/hello')
      assert.equal(body, 'SOCKS5!')
      assert.equal(socksAuthedUser, 'alice')
      assert.equal(socksTargetHost, 'remote.test')
    } finally {
      await gateway.stop()
      socksServer.close()
    }
  })

  it('hot-swaps live loopback upstream proxy targets without restarting when sockets are permitted', async (t) => {
    let upA: { server: Server; port: number }
    let upB: { server: Server; port: number }
    try {
      upA = await startMockUpstream('UP_A')
      upB = await startMockUpstream('UP_B')
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EPERM') {
        t.skip('loopback TCP listen is blocked in this sandbox')
        return
      }
      throw err
    }

    const gateway = new DynamicProxyGateway({ host: '127.0.0.1', port: 0 })
    try {
      const bound = await gateway.start()
      const proto = 'http'
      const host = '127.0.0.1'
      const target = `${proto}://example.test/ping`

      gateway.setUpstream(`${proto}://${host}:${upA.port}`)
      assert.equal(gateway.status().running, true)
      assert.equal(await fetchViaProxy(bound.port, target), `UP_A:${target}`)

      gateway.setUpstream(`${proto}://${host}:${upB.port}`)
      assert.equal(await fetchViaProxy(bound.port, target), `UP_B:${target}`)
    } finally {
      await gateway.stop()
      upA.server.close()
      upB.server.close()
    }
  })
})

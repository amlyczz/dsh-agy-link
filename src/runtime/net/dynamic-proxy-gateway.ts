// Lightweight local dynamic-upstream HTTP/CONNECT proxy gateway.
// Lets a single desktop app process (Gemini.app / Gemini.exe) point at one
// static loopback port while hot-swapping per-account upstream proxies on
// cross-account handoff with zero client restarts.

import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { connect as netConnect, type Socket } from 'node:net'
import type { Duplex } from 'node:stream'
import { openSocks5Tunnel } from './socks5-client.ts'

export interface ProxyGatewayStatus {
  readonly running: boolean
  readonly host: string
  readonly port: number | null
  readonly upstreamUrl: string | null
  readonly activeSockets: number
}

type ProxyProtocol = 'http' | 'https' | 'socks5' | 'socks5h'

interface ParsedUpstream {
  readonly protocol: ProxyProtocol
  readonly host: string
  readonly port: number
  readonly authHeader?: string
  readonly username?: string
  readonly password?: string
}

function defaultPortForProtocol(protocol: ProxyProtocol): number {
  if (protocol === 'https') return 443
  if (protocol === 'socks5' || protocol === 'socks5h') return 1080
  return 80
}

function parseUpstreamUrl(raw: string): ParsedUpstream {
  const url = new URL(raw)
  const proto = url.protocol.slice(0, -1)
  if (proto !== 'http' && proto !== 'https' && proto !== 'socks5' && proto !== 'socks5h') {
    throw new Error(`unsupported upstream proxy protocol: ${url.protocol} (use http://, https://, socks5://, or socks5h://)`)
  }
  const port = url.port ? Number(url.port) : defaultPortForProtocol(proto)
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error(`invalid upstream proxy port in ${raw}`)
  }
  const hasCreds = url.username !== '' || url.password !== ''
  const username = hasCreds ? decodeURIComponent(url.username) : undefined
  const password = hasCreds ? decodeURIComponent(url.password) : undefined
  const authHeader = hasCreds
    ? `Basic ${Buffer.from(`${username ?? ''}:${password ?? ''}`).toString('base64')}`
    : undefined
  return {
    protocol: proto,
    host: url.hostname,
    port,
    ...(authHeader ? { authHeader } : {}),
    ...(username !== undefined ? { username } : {}),
    ...(password !== undefined ? { password } : {}),
  }
}

function parseHostPort(authority: string): { host: string; port: number } | null {
  const trimmed = authority.trim()
  if (!trimmed) return null
  if (trimmed.startsWith('[')) {
    const end = trimmed.indexOf(']')
    if (end < 0) return null
    const host = trimmed.slice(1, end)
    const port = Number(trimmed.slice(end + 2))
    return Number.isInteger(port) && port > 0 && port <= 65535 ? { host, port } : null
  }
  const idx = trimmed.lastIndexOf(':')
  if (idx <= 0) return null
  const host = trimmed.slice(0, idx)
  const port = Number(trimmed.slice(idx + 1))
  return Number.isInteger(port) && port > 0 && port <= 65535 ? { host, port } : null
}

export class DynamicProxyGateway {
  private server: Server | null = null
  private boundPort: number | null = null
  private upstreamRaw: string | null = null
  private upstream: ParsedUpstream | null = null
  private readonly host: string
  private requestedPort: number
  private readonly sockets = new Set<Duplex>()

  constructor(opts: { host?: string; port?: number } = {}) {
    this.host = opts.host ?? '127.0.0.1'
    this.requestedPort = opts.port ?? 0
  }

  status(): ProxyGatewayStatus {
    return {
      running: this.server !== null && this.boundPort !== null,
      host: this.host,
      port: this.boundPort,
      upstreamUrl: this.upstreamRaw,
      activeSockets: this.sockets.size,
    }
  }

  url(): string | null {
    if (this.server === null || this.boundPort === null) return null
    return `http://${this.host}:${this.boundPort}`
  }

  setRequestedPort(port: number): void {
    if (Number.isInteger(port) && port >= 0 && port <= 65535) {
      this.requestedPort = port
    }
  }

  /** Atomically swap the upstream proxy URL (or undefined for direct egress). */
  setUpstream(proxyUrl?: string): void {
    const trimmed = proxyUrl?.trim()
    if (!trimmed) {
      this.upstreamRaw = null
      this.upstream = null
      return
    }
    this.upstream = parseUpstreamUrl(trimmed)
    this.upstreamRaw = trimmed
  }

  async start(): Promise<{ host: string; port: number }> {
    if (this.server && this.boundPort !== null) {
      return { host: this.host, port: this.boundPort }
    }
    const server = createServer((req, res) => this.handleHttpRequest(req, res))
    server.on('connect', (req, clientSocket, head) => this.handleConnect(req, clientSocket, head))
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(this.requestedPort, this.host, () => {
        server.off('error', reject)
        resolve()
      })
    })
    const addr = server.address()
    if (!addr || typeof addr === 'string') {
      server.close()
      throw new Error('dynamic proxy gateway failed to bind TCP port')
    }
    this.server = server
    this.boundPort = addr.port
    return { host: this.host, port: addr.port }
  }

  async stop(): Promise<void> {
    const server = this.server
    this.server = null
    this.boundPort = null
    for (const sock of this.sockets) sock.destroy()
    this.sockets.clear()
    if (!server) return
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }

  private trackSocket(sock: Duplex): void {
    this.sockets.add(sock)
    sock.once('close', () => this.sockets.delete(sock))
  }

  private handleHttpRequest(req: IncomingMessage, res: ServerResponse): void {
    const targetUrl = req.url ?? ''
    let parsed: URL
    try {
      parsed = new URL(targetUrl)
    } catch {
      res.writeHead(400, { 'Content-Type': 'text/plain' })
      res.end('invalid proxy request URL')
      return
    }
    const up = this.upstream
    const headers: Record<string, string | string[] | undefined> = { ...req.headers }
    delete headers['proxy-connection']
    const isSocks = up !== null && (up.protocol === 'socks5' || up.protocol === 'socks5h')
    if (up?.authHeader && !isSocks) headers['proxy-authorization'] = up.authHeader

    const targetHost = parsed.hostname
    const targetPort = parsed.port ? Number(parsed.port) : parsed.protocol === 'https:' ? 443 : 80
    if (isSocks && up) {
      void this.forwardHttpViaSocks(up, targetHost, targetPort, parsed, req, res, headers)
      return
    }

    const outReq = httpRequest(
      up
        ? { host: up.host, port: up.port, method: req.method, path: targetUrl, headers }
        : {
            host: targetHost,
            port: targetPort,
            method: req.method,
            path: `${parsed.pathname}${parsed.search}`,
            headers,
          },
      (upRes) => {
        res.writeHead(upRes.statusCode ?? 502, upRes.headers)
        upRes.pipe(res)
      },
    )
    outReq.on('error', (err) => {
      if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'text/plain' })
      res.end(`proxy upstream error: ${err.message}`)
    })
    req.pipe(outReq)
  }

  private async forwardHttpViaSocks(
    up: ParsedUpstream,
    targetHost: string,
    targetPort: number,
    parsed: URL,
    req: IncomingMessage,
    res: ServerResponse,
    headers: Record<string, string | string[] | undefined>,
  ): Promise<void> {
    try {
      const sock = await openSocks5Tunnel({
        proxyHost: up.host,
        proxyPort: up.port,
        targetHost,
        targetPort,
        ...(up.username !== undefined ? { username: up.username } : {}),
        ...(up.password !== undefined ? { password: up.password } : {}),
      })
      this.trackSocket(sock)
      const outReq = httpRequest(
        {
          host: targetHost,
          port: targetPort,
          method: req.method,
          path: `${parsed.pathname}${parsed.search}`,
          headers,
          createConnection: () => sock,
        },
        (upRes) => {
          res.writeHead(upRes.statusCode ?? 502, upRes.headers)
          upRes.pipe(res)
        },
      )
      outReq.on('error', (err) => {
        if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'text/plain' })
        res.end(`proxy upstream error: ${err.message}`)
      })
      req.pipe(outReq)
    } catch (err) {
      if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'text/plain' })
      res.end(`socks5 upstream error: ${(err as Error).message}`)
    }
  }

  private handleConnect(req: IncomingMessage, clientSocket: Duplex, head: Buffer): void {
    this.trackSocket(clientSocket)
    const target = parseHostPort(req.url ?? '')
    if (!target) {
      clientSocket.write('HTTP/1.1 400 Bad Request\r\n\r\n')
      clientSocket.destroy()
      return
    }
    const up = this.upstream
    if (!up) {
      this.connectDirect(target.host, target.port, clientSocket, head)
      return
    }
    if (up.protocol === 'socks5' || up.protocol === 'socks5h') {
      void this.connectViaSocks5(up, target.host, target.port, clientSocket, head)
      return
    }
    this.connectViaUpstream(up, `${target.host}:${target.port}`, clientSocket, head)
  }

  private async connectViaSocks5(
    up: ParsedUpstream,
    targetHost: string,
    targetPort: number,
    clientSocket: Duplex,
    head: Buffer,
  ): Promise<void> {
    try {
      const upstreamSocket = await openSocks5Tunnel({
        proxyHost: up.host,
        proxyPort: up.port,
        targetHost,
        targetPort,
        ...(up.username !== undefined ? { username: up.username } : {}),
        ...(up.password !== undefined ? { password: up.password } : {}),
      })
      if (clientSocket.destroyed) {
        upstreamSocket.destroy()
        return
      }
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head.length > 0) upstreamSocket.write(head)
      upstreamSocket.pipe(clientSocket)
      clientSocket.pipe(upstreamSocket)
      this.bindTunnelCleanup(clientSocket, upstreamSocket)
    } catch {
      if (!clientSocket.destroyed) {
        clientSocket.write('HTTP/1.1 502 Bad Gateway\r\n\r\n')
        clientSocket.destroy()
      }
    }
  }

  private connectDirect(host: string, port: number, clientSocket: Duplex, head: Buffer): void {
    const upstreamSocket: Socket = netConnect(port, host, () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head.length > 0) upstreamSocket.write(head)
      upstreamSocket.pipe(clientSocket)
      clientSocket.pipe(upstreamSocket)
    })
    this.bindTunnelCleanup(clientSocket, upstreamSocket)
  }

  private connectViaUpstream(
    up: ParsedUpstream,
    authority: string,
    clientSocket: Duplex,
    head: Buffer,
  ): void {
    const headers: Record<string, string> = { Host: authority }
    if (up.authHeader) headers['Proxy-Authorization'] = up.authHeader
    const proxyReq = httpRequest({
      host: up.host,
      port: up.port,
      method: 'CONNECT',
      path: authority,
      headers,
    })
    proxyReq.on('connect', (proxyRes, upstreamSocket, upstreamHead) => {
      if (proxyRes.statusCode !== 200) {
        clientSocket.write(`HTTP/1.1 ${proxyRes.statusCode ?? 502} Bad Gateway\r\n\r\n`)
        clientSocket.destroy()
        upstreamSocket.destroy()
        return
      }
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (upstreamHead.length > 0) clientSocket.write(upstreamHead)
      if (head.length > 0) upstreamSocket.write(head)
      upstreamSocket.pipe(clientSocket)
      clientSocket.pipe(upstreamSocket)
      this.bindTunnelCleanup(clientSocket, upstreamSocket)
    })
    proxyReq.on('error', () => {
      clientSocket.write('HTTP/1.1 502 Bad Gateway\r\n\r\n')
      clientSocket.destroy()
    })
    proxyReq.end()
  }

  private bindTunnelCleanup(clientSocket: Duplex, upstreamSocket: Socket): void {
    this.trackSocket(upstreamSocket)
    upstreamSocket.on('error', () => clientSocket.destroy())
    clientSocket.on('error', () => upstreamSocket.destroy())
  }
}

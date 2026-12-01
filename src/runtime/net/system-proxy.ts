// Cross-platform system proxy auto-detection (env vars, Windows registry,
// macOS scutil, Linux GNOME gsettings). Split out of src/host/wincred.ts so
// runtime/net/account-env.ts has zero host-layer imports.
import { execFileSync } from 'node:child_process'

/** Parse Windows WinINet ProxyServer string (supports single or multi-protocol format). */
export function parseWindowsProxyServer(raw: string): string {
  const s = raw.trim()
  if (!s) return ''
  if (s.includes('=') || s.includes(';')) {
    const parts = s.split(';').map((p) => p.trim()).filter(Boolean)
    const map = new Map<string, string>()
    for (const part of parts) {
      const eq = part.indexOf('=')
      if (eq !== -1) {
        map.set(part.slice(0, eq).toLowerCase(), part.slice(eq + 1).trim())
      }
    }
    const target = map.get('https') || map.get('http') || map.get('socks') || parts[0] || ''
    if (!target) return ''
    return /^https?:\/\//i.test(target) ? target : `http://${target}`
  }
  return /^https?:\/\//i.test(s) ? s : `http://${s}`
}

/**
 * Parse macOS `scutil --proxy` dictionary output.
 * Keys of interest:
 *   HTTPEnable : 1
 *   HTTPPort : 7890
 *   HTTPProxy : 127.0.0.1
 *   HTTPSEnable : 1
 *   HTTPSPort : 7890
 *   HTTPSProxy : 127.0.0.1
 *   SOCKSEnable : 1
 *   SOCKSPort : 7890
 *   SOCKSProxy : 127.0.0.1
 */
export function parseMacScutilProxy(raw: string): string | undefined {
  if (!raw.trim()) return undefined
  const lines = raw.split('\n')
  const dict: Record<string, string> = {}
  for (const line of lines) {
    const m = /^\s*([A-Za-z0-9_]+)\s*:\s*(.+)$/.exec(line)
    if (m && m[1] && m[2]) {
      dict[m[1]] = m[2].trim()
    }
  }
  if (dict.HTTPSEnable === '1' && dict.HTTPSProxy && dict.HTTPSPort) {
    return `http://${dict.HTTPSProxy}:${dict.HTTPSPort}`
  }
  if (dict.HTTPEnable === '1' && dict.HTTPProxy && dict.HTTPPort) {
    return `http://${dict.HTTPProxy}:${dict.HTTPPort}`
  }
  if (dict.SOCKSEnable === '1' && dict.SOCKSProxy && dict.SOCKSPort) {
    return `socks5://${dict.SOCKSProxy}:${dict.SOCKSPort}`
  }
  return undefined
}

let cachedProxy: { value: string | undefined; expiresAt: number } | null = null

/** Invalidate cached proxy detection (useful in tests). */
export function invalidateProxyCache(): void {
  cachedProxy = null
}

/**
 * Detect system proxy configuration across Windows, macOS, and Linux.
 * Priority:
 * 1. Standard environment variables (HTTPS_PROXY, HTTP_PROXY, ALL_PROXY, and lowercase)
 * 2. Windows Registry (HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings)
 * 3. macOS scutil (--proxy)
 * 4. Linux desktop system proxy (GNOME gsettings)
 * Results are cached for 5 minutes (300s) to minimize subprocess and registry queries.
 */
export function detectSystemProxy(platform: NodeJS.Platform = process.platform): string | undefined {
  const now = Date.now()
  if (cachedProxy && cachedProxy.expiresAt > now) {
    return cachedProxy.value
  }

  const envProxy =
    process.env.HTTPS_PROXY ||
    process.env.https_proxy ||
    process.env.HTTP_PROXY ||
    process.env.http_proxy ||
    process.env.ALL_PROXY ||
    process.env.all_proxy
  if (envProxy?.trim()) {
    const val = envProxy.trim()
    cachedProxy = { value: val, expiresAt: now + 300_000 }
    return val
  }

  if (platform === 'win32') {
    try {
      const out = execFileSync(
        'reg',
        ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'],
        { encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true },
      )
      const enableMatch = /ProxyEnable\s+REG_DWORD\s+0x([0-9a-fA-F]+)/.exec(out)
      const enableHex = enableMatch?.[1]
      if (enableHex && parseInt(enableHex, 16) === 1) {
        const serverMatch = /ProxyServer\s+REG_SZ\s+(.+)/.exec(out)
        const serverRaw = serverMatch?.[1]?.trim()
        if (serverRaw) {
          const val = parseWindowsProxyServer(serverRaw)
          if (val) {
            cachedProxy = { value: val, expiresAt: now + 300_000 }
            return val
          }
        }
      }
    } catch {
      // Best-effort
    }
  }

  if (platform === 'darwin') {
    try {
      const out = execFileSync('scutil', ['--proxy'], {
        encoding: 'utf8',
        timeout: 2000,
        stdio: ['ignore', 'pipe', 'ignore'],
      })
      const val = parseMacScutilProxy(out)
      if (val) {
        cachedProxy = { value: val, expiresAt: now + 300_000 }
        return val
      }
    } catch {
      // Best-effort
    }
  }

  if (platform === 'linux') {
    try {
      const mode = execFileSync('gsettings', ['get', 'org.gnome.system.proxy', 'mode'], {
        encoding: 'utf8',
        timeout: 1000,
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim().replace(/^'|'$/g, '')
      if (mode === 'manual') {
        const host = execFileSync('gsettings', ['get', 'org.gnome.system.proxy.https', 'host'], {
          encoding: 'utf8',
          timeout: 1000,
          stdio: ['ignore', 'pipe', 'ignore'],
        }).trim().replace(/^'|'$/g, '')
        const port = execFileSync('gsettings', ['get', 'org.gnome.system.proxy.https', 'port'], {
          encoding: 'utf8',
          timeout: 1000,
          stdio: ['ignore', 'pipe', 'ignore'],
        }).trim()
        if (host && port && port !== '0') {
          const val = `http://${host}:${port}`
          cachedProxy = { value: val, expiresAt: now + 300_000 }
          return val
        }
      }
    } catch {
      // Best-effort
    }
  }

  cachedProxy = { value: undefined, expiresAt: now + 300_000 }
  return undefined
}

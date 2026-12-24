// Probed `agy --version` shared by host modules that need version-gated
// behavior without importing the OAuth client (which imports host/net).
let runtimeAgyVersion: string | null = null

/** Sync the probed `agy --version` for version-gated runtime behavior. */
export function setRuntimeAgyVersion(version: string | null): void {
  runtimeAgyVersion = version
}

/** Last successfully probed `agy --version`, or null before the first probe. */
export function getRuntimeAgyVersion(): string | null {
  return runtimeAgyVersion
}

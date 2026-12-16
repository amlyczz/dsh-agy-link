/** Only adapter-generated pointers carry this exception. Never retry denied workspace reads. */
export function transferReader(tool: 'read_file' | 'view_file'): string {
  return `Adapter transfer: use AGY built-in ${tool} for this exact file only, never DSH MCP.`
}

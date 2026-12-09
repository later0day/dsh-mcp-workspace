/**
 * Read-only access to a project's files for MCP clients that want to look at
 * the code without spending an agent turn. Every path is resolved inside the
 * project directory after symlink resolution, so `..` or a link pointing out
 * of the project is refused.
 * @module dsh-mcp-workspace/files
 */

import { open, readdir, realpath, stat } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { ToolError } from './host.ts'

const SKIP_DIRS = new Set(['.git', 'node_modules', '.pnpm-store', '.venv', '__pycache__', 'target', 'dist', 'build', '.next', '.cache'])

/** Resolve a project-relative path to a real absolute path inside the project. */
export async function insideProject(root: string, path: string): Promise<string> {
  if (isAbsolute(path)) throw new ToolError('path must be relative to the project directory')
  const realRoot = await realpath(root)
  const target = resolve(realRoot, path)
  let real: string
  try { real = await realpath(target) } catch { throw new ToolError(`no such file or directory: ${path}`) }
  const rel = relative(realRoot, real)
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw new ToolError(`path escapes the project directory: ${path}`)
  return real
}

/** One listing entry. */
export interface FileEntry { path: string; type: 'file' | 'dir'; size?: number }

/**
 * List a directory of the project (optionally recursive), skipping VCS and
 * dependency directories.
 */
export async function listFiles(root: string, path: string, depth: number, limit: number): Promise<{ entries: FileEntry[]; truncated: boolean }> {
  const realRoot = await realpath(root)
  const start = await insideProject(root, path)
  if (!(await stat(start)).isDirectory()) throw new ToolError(`not a directory: ${path}`)
  const entries: FileEntry[] = []
  let truncated = false
  const walk = async (dir: string, level: number): Promise<void> => {
    const items = (await readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))
    for (const item of items) {
      if (entries.length >= limit) { truncated = true; return }
      const full = join(dir, item.name)
      const rel = relative(realRoot, full).split(sep).join('/')
      if (item.isDirectory()) {
        entries.push({ path: `${rel}/`, type: 'dir' })
        if (level < depth && !SKIP_DIRS.has(item.name)) await walk(full, level + 1)
      } else if (item.isFile()) {
        entries.push({ path: rel, type: 'file', size: (await stat(full)).size })
      }
    }
  }
  await walk(start, 1)
  return { entries, truncated }
}

/**
 * Read a text file of the project by line range.
 * @returns the selected lines and whether the file continues.
 */
export async function readFile(root: string, path: string, offset: number, maxLines: number, maxBytes: number) {
  const file = await insideProject(root, path)
  const info = await stat(file)
  if (!info.isFile()) throw new ToolError(`not a file: ${path}`)
  const handle = await open(file, 'r')
  try {
    const buffer = Buffer.alloc(Math.min(info.size, maxBytes))
    await handle.read(buffer, 0, buffer.length, 0)
    if (buffer.includes(0)) throw new ToolError(`${path} looks binary; only text files can be read`)
    const lines = buffer.toString('utf8').split('\n')
    const truncatedBytes = info.size > maxBytes
    const selected = lines.slice(offset, offset + maxLines)
    return {
      path,
      size: info.size,
      fromLine: offset + 1,
      toLine: offset + selected.length,
      content: selected.join('\n'),
      hasMore: offset + selected.length < lines.length || truncatedBytes,
      ...(truncatedBytes ? { note: `only the first ${maxBytes} bytes are readable` } : {}),
    }
  } finally {
    await handle.close()
  }
}

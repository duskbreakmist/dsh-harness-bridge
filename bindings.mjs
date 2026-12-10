import { readFile, writeFile, rename, lstat } from 'node:fs/promises'
import { join, basename } from 'node:path'
import { randomUUID } from 'node:crypto'
import { checkDirectory, openDirectory, openExternalWorkspace, Refusal } from './paths.mjs'
import { validFolder } from './queue.mjs'

const idPattern = /^session-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/
const identity = d => String(d.dev) + ':' + String(d.ino)

// 控制记录只保留身份、目录指纹、配额和最近请求号，不保存对话或工具正文。
export async function bindingStore(queue, experiment, blindRoot, workspaceRegistry) {
  const path = join(queue.directory, 'bindings-v1.json')
  const roots = [identity(experiment), identity(blindRoot)].join('/')
  const records = []
  const notifications = []
  await checkDirectory(queue)
  try {
    const stat = await lstat(path)
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 1048576) throw new Refusal('invalid binding file')
    const data = JSON.parse(await readFile(path, 'utf8'))
    if (data.roots === roots && Array.isArray(data.bindings)) {
      for (const item of data.bindings) {
        if (!item || !idPattern.test(item.id) || typeof item.workspaceId !== 'string') continue
        if (item.owner && (!idPattern.test(item.owner) || !validFolder(item.folder))) continue
        if (!item.owner && item.folder) continue
        let directory = experiment
        if (item.owner) {
          if (item.externalWorkspace) continue
          try { directory = await openDirectory(join(blindRoot.directory, item.folder)) } catch { continue }
        } else if (item.externalWorkspace === true) {
          if (item.parent || item.imported || item.workspaceGrant) continue
          const workspace = workspaceRegistry?.get(item.workspaceId)
          if (!workspace?.sessionIds.includes(item.id)) continue
          try { directory = await openExternalWorkspace(workspace.path, queue.directory) } catch { continue }
        }
        if (identity(directory) === item.identity) records.push({ ...item, directory })
      }
      if (Array.isArray(data.notifications)) notifications.push(...data.notifications.slice(0, 64))
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  return {
    records,
    notifications,
    async save(bindings, notifications = []) {
      await checkDirectory(queue)
      const temp = join(queue.directory, randomUUID() + '.binding-tmp')
      const rows = bindings.map(({ directory, ...row }) => ({
        ...row, identity: identity(directory), folder: row.owner ? basename(directory.directory) : undefined,
      }))
      await writeFile(temp, JSON.stringify({ roots, bindings: rows, notifications }), { flag: 'wx', mode: 0o600 })
      await checkDirectory(queue)
      await rename(temp, path)
    },
  }
}

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { readFile, realpath } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { join, relative } from 'node:path'

const run = promisify(execFile)
const repo = 'duskbreakmist/dsh-harness-bridge'
const cwd = fileURLToPath(new URL('.', import.meta.url))
const installed = JSON.parse(await readFile(join(cwd, 'package.json'), 'utf8'))
const stable = /^(0|[1-9]\d{0,6})\.(0|[1-9]\d{0,6})\.(0|[1-9]\d{0,6})$/

export function newer(target, current) {
  if (!stable.test(target) || !stable.test(current)) throw Error('invalid stable version')
  const parts = current.split('.').map(Number)
  for (const [i, value] of target.split('.').entries()) {
    if (Number(value) !== parts[i]) return Number(value) > parts[i]
  }
  return false
}

async function command(file, args, signal) {
  const { stdout } = await run(file, args, {
    cwd, signal, windowsHide: true, timeout: 30000, maxBuffer: 128 * 1024,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GH_PROMPT_DISABLED: '1' },
  })
  return stdout.trim()
}

async function latest(signal) {
  const release = JSON.parse(await command('gh', ['release', 'view', '--repo', 'github.com/' + repo,
    '--json', 'tagName,isDraft,isPrerelease'], signal))
  if (release.isDraft || release.isPrerelease || !release.tagName?.startsWith('v')) throw Error('invalid release')
  return release.tagName.slice(1)
}

// 只更新当前插件自己的干净源码检出。禁止传入路径、命令、远端和任意版本。
async function upgrade(target, signal) {
  if (!newer(target, installed.version)) throw Error('not an upgrade')
  const git = (...args) => command('git', args, signal)
  const url = 'https://github.com/' + repo + '.git'
  async function verify() {
    if (relative(await realpath(cwd), await realpath(await git('rev-parse', '--show-toplevel'))) !== '' ||
        ![url, url.slice(0, -4)].includes(await git('remote', 'get-url', 'origin')) ||
        await git('branch', '--show-current') !== 'main' || await git('status', '--porcelain')) throw Error('unsafe checkout')
  }
  await verify()
  await git('-c', 'http.version=HTTP/1.1', 'fetch', '--no-tags', url, 'refs/tags/v' + target)
  const sha = await git('rev-parse', '--verify', 'FETCH_HEAD^{commit}')
  if (!/^[0-9a-f]{40}$/.test(sha)) throw Error('invalid commit')
  const pkg = JSON.parse(await git('show', sha + ':package.json'))
  const supported = new Set((pkg.engines?.dsh ?? '').split('||').map(version => version.trim()))
  if (pkg.name !== installed.name || pkg.version !== target ||
      !installed.engines.dsh.split('||').every(version => supported.has(version.trim()))) throw Error('incompatible package')
  await verify()
  await git('merge', '--ff-only', sha)
  if (await git('rev-parse', 'HEAD') !== sha) throw Error('unexpected checkout')
}

export function registerUpdates(host, lookup = latest, install = upgrade) {
  let busy = false
  host.commands.register({
    definitionId: 'harness-dsh-native/update', name: 'bridge-update',
    description: '检查 Harness Bridge 更新，确认后快进本地链接仓库', recordInput: false,
    async handler({ agent, signal, rawInput }) {
      if (busy || rawInput.trim()) return { kind: 'error', text: '请单独运行 /bridge-update，不带参数。' }
      busy = true
      let checking = true
      try {
        const target = await lookup(signal)
        if (!newer(target, installed.version)) return { kind: 'success', text: 'Harness Bridge 已加载 v' + installed.version + '，最新稳定版 v' + target + '，无需更新。' }
        const approve = '立即更新'
        const answer = await host.userQuestions.ask({ agent, signal, questions: [{
          id: 'bridge-update', question: 'Harness Bridge v' + installed.version + ' → v' + target + '，是否更新？',
          detail: '从 github.com/' + repo + ' 快进本地 main。请先结束任务，更新后运行 scripts/reload-local.ps1 触发 DSH 热更新。',
          options: [{ label: '暂不更新' }, { label: approve }],
          intent: { kind: 'approval', approve, reject: '暂不更新' },
        }] })
        const item = answer.answers?.[0]
        if (item?.id !== 'bridge-update' || item.custom || item.selected?.length !== 1 || item.selected[0] !== approve) {
          return { kind: 'success', text: '已取消更新。' }
        }
        signal.throwIfAborted()
        checking = false
        await install(target, signal)
        return { kind: 'success', text: '源码已更新到 v' + target + '。请运行 scripts/reload-local.ps1 后验证加载版本。' }
      } catch {
        return { kind: 'error', text: checking ? '检查未完成，请确认 gh、GitHub 网络和桌面确认服务。' :
          '未确认升级成功。请检查 Git、网络、版本兼容性和链接仓库 main 工作区状态。安装包用户请使用离线更新流程。' }
      } finally { busy = false }
    },
  })
}

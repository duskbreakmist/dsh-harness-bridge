import { fileURLToPath } from 'node:url'
import { readFile } from 'node:fs/promises'

export function registerSkill(host) {
  const locator = new URL('./SKILL.md', import.meta.url)
  const candidate = {
    name: 'bridge-delegate', provider: 'harness-dsh-native', source: 'bundled', rank: 600,
    description: 'Use for DSH 新建子对话、在指定工作区另开会话执行任务、读取调用链、工具轨迹、耗时或子会话结果。不要通过文件、Shell 或 CLI 绕过会话授权。',
    resourceBase: { kind: 'directory', path: fileURLToPath(new URL('.', import.meta.url)) },
    invocation: { modelInvocable: true, userInvocable: true }, locator,
  }
  host.skills.registerProvider(() => ({
    name: candidate.provider, list: async () => [candidate],
    get: async () => ({ ...candidate, content: await readFile(locator, 'utf8') }),
  }))
}

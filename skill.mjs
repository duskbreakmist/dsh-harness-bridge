import { fileURLToPath } from 'node:url'
import { readFile } from 'node:fs/promises'

export function registerSkill(host) {
  const locator = new URL('./SKILL.md', import.meta.url)
  const candidate = {
    name: 'bridge-delegate', provider: 'harness-dsh-native', source: 'bundled', rank: 600,
    description: 'Use for DSH 新建或委派子对话、给指定会话发送消息、续聊、取消、直接读取历史及调用链，或调整会话模型。',
    resourceBase: { kind: 'directory', path: fileURLToPath(new URL('.', import.meta.url)) },
    invocation: { modelInvocable: true, userInvocable: true }, locator,
  }
  host.skills.registerProvider(() => ({
    name: candidate.provider, list: async () => [candidate],
    get: async () => ({ ...candidate, content: await readFile(locator, 'utf8') }),
  }))
}

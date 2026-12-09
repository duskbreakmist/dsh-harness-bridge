import { Refusal } from './paths.mjs'

const sessionIdPattern = /^session-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/

export function validModelId(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 256 && /^\S+$/.test(value)
}

export async function validateSelection(host, selection) {
  try {
    const info = await host.llm.resolveModelInfo(selection.provider, selection.model)
    if (selection.reasoningEffort !== undefined &&
        !info.reasoning?.efforts.some(effort => effort.id === selection.reasoningEffort)) {
      throw new Refusal('该模型可用的推理强度：' + (info.reasoning?.efforts.map(effort => effort.id).join(', ') || '无'))
    }
    await host.llm.resolveCallConfig(selection)
  } catch (error) {
    if (error instanceof Refusal) throw error
    throw new Refusal('无法解析该模型配置，请核对 provider、model 和推理强度')
  }
  return selection
}

export async function setEffort(host, agent, reasoningEffort, signal) {
  return setModel(host, agent, { reasoningEffort }, signal)
}

async function setModel(host, agent, { provider, model, reasoningEffort }, signal) {
  signal.throwIfAborted()
  const current = agent?.model?.current()
  if (!current) throw new Refusal('该会话没有可用的模型配置')
  const selected = await validateSelection(host, {
    provider: provider ?? current.provider,
    model: model ?? current.model,
    ...(reasoningEffort !== undefined && { reasoningEffort }),
  })
  signal.throwIfAborted()
  const latest = agent.model.current()
  if (host.agents.get(agent.session.id) !== agent || latest?.provider !== current.provider ||
      latest?.model !== current.model || latest?.reasoningEffort !== current.reasoningEffort) {
    throw new Refusal('会话模型配置已变化，请重新检查')
  }
  // The session-Controller selector also saves the deployment default.
  agent.model.select(selected)
  return selected
}

export async function readModelCatalog(host) {
  const { default: selected, groups } = await host.sessionController.modelCatalog()
  return { default: selected, groups }
}

export async function sessionModel(host, { op, sessionId, provider, model, reasoningEffort }, signal) {
  try {
    signal.throwIfAborted()
    if (op === 'models') return await readModelCatalog(host)
    let target = host.agents.get(sessionId)
    if (!target) {
      const resolved = await host.sessionController.resolveAgent(sessionId)
      signal.throwIfAborted()
      target = resolved?.agent
    }
    if (target?.session?.id !== sessionId || host.agents.get(sessionId) !== target) {
      return { status: 'session_unavailable' }
    }
    const selected = op === 'get' ? target.model.current() :
      await setModel(host, target, { provider, model, reasoningEffort }, signal)
    if (!selected) return { status: 'model_unavailable' }
    return { status: 'ok', sessionId, selected }
  } catch (error) {
    signal.throwIfAborted()
    return { status: 'error', error: error instanceof Refusal ? error.message : '无法确认会话模型配置' }
  }
}

export function registerSessionModel(host) {
  host.tools.register({
    name: 'bridge_model',
    description: '管理 DSH 对话的会话级模型和推理强度。只在用户明确要求或授权按任务选模型时使用。models 查询模型和档位 ID；get 查询会话当前选择；set 保存指定模型与/或推理强度。sessionId 省略时针对当前对话，填写时可指定其他已有对话。修改从下一次模型请求生效。',
    parameters: {
      type: 'object', required: ['op'], additionalProperties: false,
      properties: {
        op: { type: 'string', enum: ['models', 'get', 'set'] },
        sessionId: { type: 'string', pattern: sessionIdPattern.source },
        provider: { type: 'string', description: '模型提供方 ID，与 model 成对传入' },
        model: { type: 'string', description: '模型 ID；省略时保留目标会话的模型' },
        reasoningEffort: { type: 'string', description: '受所选模型支持的档位 ID' },
      },
    },
    output: {
      schema: { type: 'object', additionalProperties: true, properties: {} },
      render: (_, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute({ op, sessionId, provider, model, reasoningEffort }, { agent, signal }) {
      signal.throwIfAborted()
      const callerId = agent?.session?.id
      if (!callerId || host.agents.get(callerId) !== agent) return { status: 'session_unavailable' }
      const fields = [provider, model, reasoningEffort]
      if (!['models', 'get', 'set'].includes(op) ||
          (sessionId !== undefined && (typeof sessionId !== 'string' || !sessionIdPattern.test(sessionId))) ||
          (op === 'models' && sessionId !== undefined) ||
          (op !== 'set' && fields.some(value => value !== undefined)) ||
          (op === 'set' && (fields.every(value => value === undefined) ||
            fields.some(value => value !== undefined && !validModelId(value)) ||
            (provider === undefined) !== (model === undefined)))) return { status: 'invalid_request' }

      return await sessionModel(host, { op, sessionId: sessionId ?? callerId, provider, model, reasoningEffort }, signal)
    },
  })
}

export function registerEffortCommand(host) {
  host.commands.register({
    definitionId: 'harness-dsh-native/effort', name: 'bridge-effort', recordInput: false,
    description: '仅调整当前会话的推理强度。用法：/bridge-effort <档位 ID>',
    async handler({ agent, rawInput, signal }) {
      const effort = rawInput.trim()
      if (!validModelId(effort)) return { kind: 'error', text: '用法：/bridge-effort <档位 ID>' }
      try {
        const selected = await setEffort(host, agent, effort, signal)
        return { kind: 'success', text: '当前会话已设为 ' + selected.model + ' / ' + selected.reasoningEffort }
      } catch (error) {
        signal.throwIfAborted()
        return { kind: 'error', text: error instanceof Refusal ? error.message : '会话强度设置未确认，请检查当前选择' }
      }
    },
  })
}

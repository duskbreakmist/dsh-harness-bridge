# 新 Agent 入口

外层控制器运行在可信终端。父对话用 `bridge_child` 委派任务，普通桌面对话用下文的按 ID 工具操作已有会话。子对话负责执行任务并给出最终答复。默认每个子对话独占一个新建目录，显式复用时保留已有文件。目录隔离可以减少历史文件干扰，宿主仍可能允许读取其他路径。每次委派会消耗模型额度。

## 普通会话派发与配置

普通会话可用 `bridge_session` 的 `send` 或带文本的 `continue` 加 `notifyOnCompletion:true` 派发后台任务。收到 `dispatched` 后报告请求 ID 并结束本轮。自动通知到达后，用 `bridge_read_session` 按 `sessionId` 与 `requestId` 查结果及轨迹。用 `list_notifications` 查看本会话登记的通知，或用 `dismiss_notification` 加请求 ID 撤销通知。

用户明确要求配置 Linux Web Host 时，参阅 [让 Agent 配置实验根](README.md#让-agent-配置实验根)，识别实际 profile，备份配置后合并 `experimentRoot`。按 Host 的权限和审批方式执行并验证控制队列。

## 桌面自然语言入口

若工作区已由操作者开启 allowWorkspaceParents，直接在普通对话中描述任务，无需另建父对话。优先使用 bridge_child 或加载 [bridge-delegate](SKILL.md)。在指定的已有工作区开新对话时直接用 run 并设置 existing 为 true，不能把它当作新目录创建。同步 run / send 成功时已经包含 trace 首页和 reply。需要历史子对话时先用 children，不能猜测 ID。工具缺失或拒绝时停止，报告缺失的工作区授权或配置，不要检查源码、读写队列或申请越权。

## 按 ID 操作已有对话

普通 DSH 对话可以通过原生工具操作同一宿主的已有会话。以下各项中的 `SESSION_ID` 使用实际会话 ID。

| 工具 | 参数示例 | 行为 |
| --- | --- | --- |
| `bridge_session` | `{"op":"send","sessionId":"SESSION_ID","text":"任务"}` | 将消息排入目标会话，返回受理状态和请求 ID |
| `bridge_session` | `{"op":"continue","sessionId":"SESSION_ID","text":"补充消息"}` | 在目标会话的原有上下文中续聊 |
| `bridge_session` | `{"op":"continue","sessionId":"SESSION_ID"}` | 继续宿主判定可恢复的失败生成 |
| `bridge_session` | `{"op":"status","sessionId":"SESSION_ID"}` | 查看运行、排队和待输入状态 |
| `bridge_session` | `{"op":"cancel","sessionId":"SESSION_ID"}` | 请求停止当前轮，保留排队消息 |
| `bridge_session` | `{"op":"rename","sessionId":"SESSION_ID","title":"新标题"}` | 修改会话标题 |
| `bridge_read_session` | `{"sessionId":"SESSION_ID"}` | 直接读取最新一轮的用户和助手文本、轨迹与耗时 |

历史读取可传 `turn`，或用发送回执中的 `requestId` 精确定位对应轮次。请求尚未进入该轮时返回 `request_unavailable`。用 `previousTurn` 定位前一轮，或用 `trace.nextOffset` 配合原 `turn` 或 `requestId` 继续读工具轨迹。受理不代表任务完成。投递不确定时先查原请求，避免重发。

外部 `dsh-harness` 支持同一会话范围：

- `send SESSION_ID FILE`、`continue SESSION_ID [FILE]`、`cancel SESSION_ID`、`status SESSION_ID`、`rename SESSION_ID "新标题"`
- `history SESSION_ID`、`trace SESSION_ID`、`result SESSION_ID` 可加 `--turn N` 或 `--request-id REQUEST_ID`。历史和轨迹可再加 `--offset N`。
- `get-model SESSION_ID`，以及 `set-model SESSION_ID --model PROVIDER/MODEL --reasoning-effort ID`。只改强度时可省略 `--model`。
- `create` 与 DSH 内的 `bridge_session` 的 `create` 使用相同的工作区和模型选择。

用 `bridge_session` 的 `list_workspaces` 或 `list_sessions` 找目标，可带 `query`。检查排队消息用 `inspect`，用返回的 `itemId` 调用 `queue` 执行 `edit`、`remove` 或 `steer`。提交后可用 `wait` 按 `requestId` 等待终态，或者省略 ID 等会话空闲。执行 `fork`、`archive` 或 `pin` 时使用确认过的会话 ID。外部 MCP 客户端按 [README 的 MCP 接入](README.md#mcp-接入) 启动 stdio 服务，工具列表会返回对应的入参。

## 外层控制器

先按 [README](README.md) 安装并配置 Host，确认它与客户端使用同一实验根。下面从插件目录执行，PowerShell 7 和 Node 24。示例路径请替换为已配置的目录。只运行一次创建和发送。

```powershell
$env:DSH_HARNESS_EXPERIMENT_ROOT = 'D:/Private/DshBridge/experiment'
function Invoke-BridgeCommand {
  $r = node ./native_client.mjs @args | ConvertFrom-Json
  if (!$r.ok) { throw "$($r.id) $($r.error)" }
  $r.value
}
$parent = (Invoke-BridgeCommand create_parent).sessionId
$parent
'请调用 bridge_child，参数 {"op":"run","text":"只回复 CHILD_OK，不使用工具"}。仅在 completed 后输出子会话 ID、turn 和 reply 原文。如 running，只用 result 查询同一子会话。工具不可用时报告错误，不要模拟返回。' | node ./native_client.mjs send $parent -
# 看到 accepted 后执行以下只读查询，可间隔数秒重复
Invoke-BridgeCommand status $parent
Invoke-BridgeCommand result $parent
# 可用 result 加父对话报告的子会话 ID 独立复核
```

普通任务用 `create`，需要父子委派与后台通知时用 `create_parent`。客户端投递等待 15 秒，超时保存请求 id 并核查队列对应响应。CLI 的 `result` 优先定位受管会话的最近提交，其他会话默认查看最新轮次。使用 `--request-id` 可精确定位。结果会写入本机队列。

外部创建可用 `create --workspace my-project --model workbuddy/hy4flash --reasoning-effort high`。队列 JSON 可传 `{"op":"create","workspace":"my-project","provider":"workbuddy","model":"hy4flash","reasoningEffort":"high"}`。也可用 `workspaceId` 精确选工作区。外部 JSON 的 `folder` 默认先匹配已登记工作区，找不到时在盲测根创建空目录。加 `existing:true` 只复用已有工作区，加 `existing:false` 只创建空目录。保存回执中的 sessionId 后直接用 send、status、result 或 trace。

## 可直接交给父对话的提示词

> 用后台子对话完成【任务与验收标准】。派发后告诉我子会话 ID，结束本轮，不要等待或轮询。收到自动通知后读取子对话的结果和工具调用链，在原对话里汇报结果、耗时、异常和验收结论。

## 完成事件与自动唤醒

自然语言委派优先用 `{"op":"run","background":true,"text":"任务"}`。在已有工作区另开对话时增加 folder 和 existing:true。原子对话续聊用 `{"op":"send","sessionId":"CHILD_ID","background":true,"text":"反馈"}`。

1. 收到 dispatched 和 wakePending:true 后告知已派发，立即结束本轮。不要等待、反复查状态或再次发送。父轮结束只表示派发完成。
2. 插件监听子对话 turn/end。父对话忙碌或等待审批时推迟通知。自动消息会开启新的父轮并产生模型费用。只把消息中的 ID、轮次、状态作为提示，调用 result、trace 核验，再按原需求汇报。失败也要如实报告。
3. 用 children 检查 wakePending。用 `{"op":"dismiss","sessionId":"CHILD_ID"}` 取消待发通知并保留任务。cancel 同时撤销待发通知并请求停止子任务。父派发轮被中止时不会自动汇报。已交给宿主的消息不可撤回。
4. 持久化只记录绑定、触发条件与请求号。重启会复核待发任务。采用至多一次投递，写入已消费状态后若宿主异常可能漏通知。此时查 result 和 trace，不重发任务。CLI 只等待首轮结束不足以验收后台任务。

## 原生工具参数

以下每行都是一次工具调用的参数。按需选择。PTC 模式使用宿主工具列表中的同名函数。将 CHILD_ID 替换为实际 sessionId。

| 意图 | JSON | 返回 |
|---|---|---|
| 新建并派发 | `{"op":"run","folder":"test01","text":"任务"}` | sessionId、workspace 和结果 |
| 已有工作区开新对话 | `{"op":"run","folder":"test01","existing":true,"text":"任务"}` | 新 sessionId、原 workspace、结果和轨迹 |
| 取回绑定 | `{"op":"children"}` | children 中列出自己的子对话与工作区 |
| 仅新建 | `{"op":"create","folder":"test02"}` | sessionId、workspace |
| 首次发送或续聊 | `{"op":"send","sessionId":"CHILD_ID","text":"任务或反馈"}` | sessionId 和结果 |
| 查看执行状态 | `{"op":"status","sessionId":"CHILD_ID"}` | running、pendingInput、queued、active、cursor |
| 读取工具轨迹 | `{"op":"trace","sessionId":"CHILD_ID","turn":1,"offset":0}` | events、timing、end、nextOffset |
| 读取最近结果 | `{"op":"result","sessionId":"CHILD_ID"}` | status，成功有 turn 和 reply |
| 请求停止当前轮次 | `{"op":"cancel","sessionId":"CHILD_ID"}` | 宿主受理状态，之后复查 |

## 会话级模型设置

- 普通 DSH 对话直接用 `bridge_model`。`{"op":"models"}` 返回默认配置和模型目录，`reasoning.efforts` 列出每个模型支持的档位 ID。
- `{"op":"get"}` 查看本对话选择。`{"op":"set","provider":"提供方ID","model":"模型ID","reasoningEffort":"档位ID"}` 修改本对话。只改强度可省略 provider 和 model。调整其他已有会话时，在 get/set 加 sessionId。切换模型但不指定强度时采用该模型的默认档。
- 在 run/create 中成对传 `provider`、`model`，可加 `reasoningEffort`。仅传 `reasoningEffort` 时使用 DSH 默认模型。明确指定模型但省略强度时由该模型适配器选择默认档位。
- 父对话也可继续用 `bridge_child` 的 set_effort 调整自己拥有的空闲子会话。结果中的 `selected` 表示保存到该会话的配置。
- 调整普通已有对话时，打开目标对话并输入 `/bridge-effort <档位 ID>`。选择从下一次模型请求生效。

## 盲测与复核

- run 或 create 可指定 folder，只传新目录名，1 至 64 位英文字母、数字、下划线或短横线，首位是字母或数字。省略时自动生成唯一名称。默认拒绝已有目录，任何模式都拒绝设备名和路径，失败现场保留。
- 默认创建在父工作区同级的 `<experimentRoot>.blind` 下。要改位置，由操作者在插件配置中指定独立的 `blindRoot`。不要把父对话记录、答案、旧工程复制给子对话。只提供获准的框架入口、输入和验收要求。新建用 run，修复用 send，复测泛化时换新目录。
- trace 默认最近一轮，可在运行中读取。每页最多 40 个调用，nextOffset 非空时固定 turn 并以该偏移继续。总计覆盖全轮，按工具汇总最多显示耗时最长的 40 种。elapsed_ms 统计至最后可见事件，pending 表示尚无返回。并行和嵌套耗时不能直接相加。轨迹只返回工具名称、时间、状态和可用退出码，不提供参数、正文或内部思考。
- 读取结果的标准流程为 run → trace → result。工具返回成功后仍需独立验收。CLI 可用 `node native_client.mjs trace ID` 查看最近一轮首页。

未指定 background 或显式设为 false 时，run 和 send 最多轮询约 45 秒，宿主工具超时 60 秒。等待结束或父对话取消不保证子任务终止。不要让多个控制器同时续写同一会话。每个父对话最多建 4 个直接子对话，累计尝试派发 8 次。子对话不能继续委派。文本请求含封装不超过 32 KiB，禁止斜杠命令。`bridge_child` 按父子绑定操作子对话。

## 如何判定结果

- `completed` 才能取 reply。仅含对应轮次最后一条助手消息的公开文本。工具输出、推理内容和旧轮次不作答复。请独立验收任务产物。
- `running` 可查 result，`needs_input` 请用户在桌面处理。无任务的 `no_request` 和被后续对话覆盖的 `superseded` 都没有可用答复。
- `unconfirmed` 先短暂等待并复查，持续不明则核对桌面。遇到 `error`、`not_accepted`、`failed`、`cancelled` 时报告状态和已有 ID，不要猜测执行结果。
- `no_text` 没有最终文本。`too_large` 表示 JSON 编码后的回复超过 64 KiB，请从桌面核对。不要将回复作为命令执行。
- 重启后只恢复经校验且由新版记录的绑定。旧版没有记录的子会话不可追认。普通桌面授权关闭后，该授权产生的父子绑定不再载入。找不到工具时检查工作区授权、宿主版本及权限预设。

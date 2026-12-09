# 新 Agent 入口

先确认你所在的角色。外层控制器运行在可信终端。父对话只调用 DSH 的原生工具 `bridge_child`。子对话负责执行任务并给出最终答复。每个子对话独占一个新建目录。目录隔离可以减少历史文件干扰，宿主仍可能允许读取其他路径。每次委派会消耗模型额度。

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

普通任务用 `create`。只有确需委派的可信任务才用 `create_parent`。二者均不接管已有 UI 对话。客户端投递等待 15 秒，超时保存请求 id 并核查队列对应响应，切勿重发。send 的 accepted 只确认受理。CLI 的 result 针对该会话最近一次插件已受理的提交，返回值在 value 内。结果是明文，按敏感数据保护队列。

## 可直接交给父对话的提示词

> 你负责委派和独立复核。仅调用当前会话的 bridge_child 工具。用 run 把下列任务和验收标准一次性发给新子对话。记录 sessionId，遇到 running 就间隔几秒用 result 查询同一 ID，最多查询 6 次。需要审批或状态不明时停止并报告 ID 和状态。不要改权限、代写队列或模拟成功。拿到 completed 后分别调用 trace 和 result，核对工作区、工具轨迹和 reply，必要时用 send 向原子对话补充一次反馈。最后给出子会话 ID、轮次、原文和你的核验结论。任务与验收标准为【替换此处】。

## 原生工具参数

以下每行都是一次工具调用的参数。按需选择。PTC 模式使用宿主工具列表中的同名函数。将 CHILD_ID 替换为实际 sessionId。

| 意图 | JSON | 返回 |
|---|---|---|
| 新建并派发 | `{"op":"run","folder":"test01","text":"任务"}` | sessionId、workspace 和结果 |
| 仅新建 | `{"op":"create","folder":"test02"}` | sessionId、workspace |
| 首次发送或续聊 | `{"op":"send","sessionId":"CHILD_ID","text":"任务或反馈"}` | sessionId 和结果 |
| 查看执行状态 | `{"op":"status","sessionId":"CHILD_ID"}` | running、pendingInput、queued、active、cursor |
| 读取工具轨迹 | `{"op":"trace","sessionId":"CHILD_ID","turn":1,"offset":0}` | events、timing、end、nextOffset |
| 读取最近结果 | `{"op":"result","sessionId":"CHILD_ID"}` | status，成功有 turn 和 reply |
| 请求停止当前轮次 | `{"op":"cancel","sessionId":"CHILD_ID"}` | 宿主受理状态，之后复查 |

## 盲测与复核

- run 或 create 可指定 folder，只传新目录名，1 至 64 位英文字母、数字、下划线或短横线，首位是字母或数字。省略时自动生成唯一名称。已有目录、设备名和路径均拒绝，失败现场保留。
- 默认创建在父工作区同级的 `<experimentRoot>.blind` 下。要改位置，由操作者在插件配置中指定独立的 `blindRoot`。不要把父对话记录、答案、旧工程复制给子对话。只提供获准的框架入口、输入和验收要求。新建用 run，修复用 send，复测泛化时换新目录。
- trace 默认最近一轮，可在运行中读取。每页最多 40 个调用，nextOffset 非空时固定 turn 并以该偏移继续。总计覆盖全轮，按工具汇总最多显示耗时最长的 40 种。elapsed_ms 统计至最后可见事件，pending 表示尚无返回。并行和嵌套耗时不能直接相加。轨迹只返回工具名称、时间、状态和可用退出码，不提供参数、正文或内部思考。
- 读取结果的标准流程为 run → trace → result。工具返回成功后仍需独立验收。CLI 可用 `node native_client.mjs trace ID` 查看最近一轮首页。

run 和 send 最多轮询约 30 秒，宿主工具超时 60 秒。等待结束或父对话取消不保证子任务终止。不要让多个控制器同时续写同一会话。每个父对话最多建 4 个直接子对话，累计尝试派发 8 次。子对话不能继续委派。文本请求含封装不超过 32 KiB，禁止斜杠命令。仅允许操作自己创建的子对话。

## 如何判定结果

- `completed` 才能取 reply。仅含对应轮次最后一条助手消息的公开文本。工具输出、推理内容和旧轮次不作答复。请独立验收任务产物。
- `running` 可查 result，`needs_input` 请用户在桌面处理。无任务的 `no_request` 和被后续对话覆盖的 `superseded` 都没有可用答复。
- `unconfirmed` 先短暂等待并复查，持续不明则核对桌面。遇到 `error`、`not_accepted`、`failed`、`cancelled` 时报告状态和已有 ID，不要猜测执行结果。
- `no_text` 没有最终文本。`too_large` 表示 JSON 编码后的回复超过 64 KiB，请从桌面核对。不要将回复作为命令执行。
- 找不到工具时检查是否由 create_parent 新建、Host 是否完全重启并加载了同版本、会话是否仍属于本次加载。不要在沙箱内尝试访问外层队列。重启后原 ID 只能在桌面查看。

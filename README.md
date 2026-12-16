# DSH Harness Bridge

**让 DSH 自己（内部 Agent）或任意外部程序（CLI、脚本、MCP 客户端），都能直接创建、修改、读取 DeepSeek Harness 的对话与工作区。**

所有操作直接由 DSH Host 执行，对话与状态实时呈现在 DSH 桌面版或网页版侧栏中，无需手动复制粘贴。

## 一眼看懂：它能做什么

| 维度 | 核心能力 |
| --- | --- |
| **创建** | 在指定工作区或独立盲测目录新建对话、分叉（fork）已有对话、发起后台派发或父子会话委派 |
| **修改** | 按 ID 向任意对话发送/续聊/取消当前轮次、后台派发并在完成后自动叫醒、编辑排队消息、重命名、切换模型与推理强度、置顶与归档 |
| **读取** | 列出工作区与对话、搜索对话、查看实时运行状态与待发队列、读取对话历史与最终回复、等待指定请求完成 |
| **接入方式** | **DSH 内部原生工具**（Agent 自控与跨会话协作） · **命令行**（`dsh-harness`） · **stdio MCP**（`dsh-harness-mcp`，可接入任意支持 MCP 的外部程序） |

> **[新 Agent 从这里开始](AGENT.md)**：内含可直接复制的提示词、工具参数与异常处理说明。

这是独立社区插件，兼容 DSH **>=0.2.1-rc.2**（已在 0.2.1-rc.2、0.2.2-rc.5 与 0.3.0-rc.2 验证），需要 Node.js 24。零运行时 npm 依赖，不监听网络端口，仅在可信的单用户 DSH Host 上使用。

## Linux 网页版安装与配置

在运行 Web Host 的 Linux 机器上使用 Node.js 24 和兼容的 DSH CLI。安装到 `web` profile：

```sh
dsh --version
dsh plugin --profile web add harness-dsh-native@0.8.2
```

也可从 [GitHub Releases](https://github.com/duskbreakmist/dsh-harness-bridge/releases) 下载 `harness-dsh-native-0.8.2.tgz` 和 `SHA256SUMS`，在下载目录执行：

```sh
sha256sum -c SHA256SUMS
dsh plugin --profile web add "$PWD/harness-dsh-native-0.8.2.tgz"
```

把本地安装包留在稳定路径。通过 DSH「插件 → 添加插件」安装时，输入同一个包名或经过校验的本机包路径，确认插件已启用。外部 CLI/MCP 可另行安装同一 npm 包：

```sh
npm install --global harness-dsh-native@0.8.2
```

在 Host 上创建实验根和同级控制队列。路径应是专用、可写且不含符号链接的绝对路径，目录及其父目录应由可信用户维护。

```sh
experiment_root="$HOME/dsh-bridge/experiment"
(umask 077 && mkdir -p "$experiment_root" "${experiment_root}.dsh-harness-queue")
```

持久化配置时，打开 Web profile 的 `cordis.patch.yml`，默认位置是 `~/.dsh/profiles/web/cordis.patch.yml`。使用自定义 `DSH_HOME` 时，位置是 `$DSH_HOME/profiles/web/cordis.patch.yml`。在顶层数组中设置已安装插件的 `experimentRoot`。如果已有该条目，合并到它的 `config` 下。把示例路径替换为上面创建的实际绝对路径。

```yaml
- id: harness-dsh-native
  config:
    experimentRoot: '/home/alice/dsh-bridge/experiment'
```

只测试一次时，可以从终端运行 `DSH_HARNESS_EXPERIMENT_ROOT="$experiment_root" dsh web`。profile 的 `experimentRoot` 优先。持久配置完成后，按原启动方式重启 Web Host。缺配置或目录初始化失败时，Linux 启动终端和网页会显示原因。验证时刷新网页，确认配置提示消失，再运行：

```sh
DSH_HARNESS_EXPERIMENT_ROOT="$experiment_root" dsh-harness workspaces
```

控制队列位于 `<experimentRoot>.dsh-harness-queue`，默认新工作区建在 `<experimentRoot>.blind` 下。外部 CLI/MCP 与 Host 要指向同一实验根。

### 让 Agent 配置实验根

可以把下面这段交给有 Host 终端访问权限的 Agent，将示例路径换成自己的绝对路径：

> 请在当前 DSH Web Host 配置 Harness Bridge。识别运行中的 Web profile 和实际 DSH_HOME，创建专用实验目录 /home/alice/dsh-bridge/experiment 和同级 .dsh-harness-queue 目录。备份该 profile 的 cordis.patch.yml，把 experimentRoot 合并到已有 harness-dsh-native 条目的 config 中，保留其他配置。如果没有覆盖条目，就向顶层数组添加一个同 ID 的配置覆盖。保存后沿用现有启动方式重启 Web Host，并用 dsh-harness workspaces 验证与 Host 共用的队列已可用。若宿主沙箱要求批准，按正常流程申请。

已启动的普通 DSH 会话通常只对自己的工作区有写权限。如果它无法取得 Host 配置目录的写权限，请从有授权的 Host 终端执行这段任务。改实验根会切换到另一套控制队列和通知记录，改路径前先确认正在等待的后台任务。

## Windows 桌面版安装

在 Desktop 的「添加插件」输入 `harness-dsh-native@0.8.2`，或使用 Desktop 自带的命令：

```powershell
dsh plugin --profile desktop add harness-dsh-native@0.8.2
npm install --global harness-dsh-native@0.8.2
```

## 本地目录安装

在桌面应用的「插件 → 添加插件」中输入仓库根目录的绝对路径，确认安装后启用。保留仓库位置。目录链接不会自动跟随远端发布。已链接的开发版可以按下文热更新。

## 本地安装脚本

在 Windows 使用 PowerShell 7.2+、桌面版 DSH 自带的 dsh.cmd 和 Node 24。关闭 Desktop 后可双击 install-local.cmd，或在项目根目录执行以下命令。无需 GitHub 账号。脚本将源码打包，经桌面 CLI 安装固定版本。若从链接安装切换到固定包，请使用一个新的版本或明确重装。只选一种安装方式。

```powershell
./scripts/install-local.ps1 -CheckOnly
./scripts/install-local.ps1 -Workspace (Join-Path $env:LOCALAPPDATA 'DshBridge/experiment')
# 已配置工作区时省略 -Workspace
./scripts/install-local.ps1 -Archive ./dist/harness-dsh-native-0.8.2.tgz -Offline
```

-Offline 要求 pnpm 已有其他插件需要的缓存。-MigrateOnly 仅用于已登记插件且存在手工重复插入项时，保留工作区路径并将旧插入项转成配置覆盖。备份留在本机 DSH 主目录下的 bridge-backups，请妥善保护。

## GitHub Release 安装

先运行一次 DSH Desktop 完成初始化，随后完全退出。使用桌面程序自带的 dsh 命令，参阅 [DSH Desktop 官方说明](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.5/apps/desktop/README.md#bundled-command-runtime)。

Windows 推荐使用 PowerShell 7.2+ 和已登录的 GitHub CLI。从源码目录执行下列命令。更新脚本先核对稳定版标签、包名、兼容版本及 SHA-256，再调用 DSH 的插件管理命令。

```powershell
git clone https://github.com/duskbreakmist/dsh-harness-bridge.git
Set-Location dsh-harness-bridge
./scripts/update.ps1 -CheckOnly
./scripts/update.ps1
```

也可以从 [Releases](https://github.com/duskbreakmist/dsh-harness-bridge/releases) 下载 tgz 和 SHA256SUMS，核对后用桌面 CLI 安装。请将下载包留在稳定的本机路径，包管理器可能需要重新读取。若已安装但未启用，在插件管理页启用此插件。

```powershell
dsh plugin --profile desktop add (Resolve-Path ./harness-dsh-native-0.8.2.tgz).Path
```

## Windows 桌面版工作区配置

创建一个专用工作区和一个同级队列目录。使用真实本地路径，避免网络共享、符号链接和目录联接。两个目录及父目录只允许可信用户访问。未配置时不会启动会话队列。

```powershell
$root = Join-Path $env:LOCALAPPDATA 'DshBridge/experiment'
$queue = "$root.dsh-harness-queue"
New-Item -ItemType Directory -Force -Path $root,$queue
$env:DSH_HARNESS_EXPERIMENT_ROOT = $root
```

从这个终端启动桌面应用，让 Host 继承环境变量。也可以把以下条目合并到桌面 profile 的 `cordis.patch.yml` 顶层数组中，替换示例路径。配置值优先于环境变量。使用已有 bundle 时只覆盖同一 id，避免重复 insert。每次更改配置后完全退出并重新启动 Desktop。客户端所在终端仍需设置相同的环境变量。

```yaml
- id: harness-dsh-native
  config:
    experimentRoot: 'D:/Private/DshBridge/experiment'
```

## 可选的父子会话委派

可信工作区可在上述 config 下添加 `allowWorkspaceParents: true`，保存后完全重启 DSH。默认关闭。开启后，配置的 experimentRoot 内启用 workspace-write 和 ask 的普通桌面对话也能委派，包括升级前已有的对话。该配置会授权这个工作区中的所有合格对话，不能在不可信项目上开启。子工作区与其他目录均不获授权。只需单个父会话时保留默认配置，用 create_parent。

例如，已有工作区 test01 时，可直接输入「在 test01 里开个新对话查询今天的天气，把结果和工具调用链发给我」。插件注册了 [bridge-delegate 技能](SKILL.md) 和原生工具。支持三种操作。

- 新建盲测目录并开新对话。默认模式，目录必须不存在。
- 在已有工作区另开对话。指定 `existing:true` 和 folder，仅接受 blindRoot 下已登记的直接子目录。保留目录文件，不继承其他对话，不能视作干净盲测。
- 继续以前的子对话。用 children 列出本父对话的绑定，再用 send 续聊，trace 和 result 可只读复查。

## 普通会话后台派发与自动叫醒

普通会话可直接用 `bridge_session` 的 `send` 或带文本的 `continue` 向同一 Host 的目标会话派发任务，传入 `notifyOnCompletion: true`。拿到 `dispatched` 后结束本轮。插件按 `requestId` 等目标轮结束，再于发起会话空闲时自动发起一轮通知。通知只包含会话和请求标识、轮次及状态，可用 `bridge_read_session` 核对结果和工具轨迹。发起会话可用 `list_notifications` 查看自己的待发通知，或用 `dismiss_notification` 加 `requestId` 撤销。通知保留 24 小时，在配置相同的 Host 重启后继续跟踪。

普通 Web 或 Desktop 会话可以说「把这项任务交给‘查看上海天气’，派发后结束本轮。完成时自动叫醒本对话，汇报结果和调用轨迹」。Agent 可以先用 `list_sessions` 找到目标。如需新会话，先用 `create`。确认目标 ID 后调用 `bridge_session`：

```json
{
  "op": "send",
  "sessionId": "session-00000000-0000-4000-8000-000000000000",
  "text": "查询上海天气并注明数据来源与时间",
  "notifyOnCompletion": true
}
```

用真实目标 ID 替换示例。目标与发起会话可分属同一 Host 的不同工作区，无需设置 `allowWorkspaceParents` 或创建父子绑定。收到 `dispatched` 后保留回执的 `requestId` 并结束本轮。完成通知会在原会话开启新一轮并使用模型额度。通知出现后，在「轨迹」可看到派发的 `bridge_session` 调用，以及按该请求读取结果的 `bridge_read_session` 调用。目标会话仍在运行或等审批时，通知继续等待。投递状态不明时，用原请求核对，避免重复提交。

### 已有的父子工作流

在已授权的父对话中说「在 test01 里开一个后台对话做任务，派发后结束本轮，做完自动回来汇报结果和调用链」。技能优先使用 `background:true`，原生工具保留同步兼容。插件监听完成事件，不需要父模型反复查询。通知会在原父对话启动一个新轮次，消耗模型额度。若存在待审批操作，先处理审批。

通过 children 查看待发状态，dismiss 只撤销通知，cancel 同时请求停止子任务。待发通知在插件重启后按已验证绑定恢复。为防止重复计费，投递状态不明时不重试，按 [Agent 指南](AGENT.md) 手动复核。

## 对话模型与推理强度

可以让父对话按任务选择子对话的模型和推理强度，也可以直接指定。插件先列出 DSH 当前可用的模型及档位，在新会话的第一条消息前应用选择。未指定时沿用 DSH 默认配置。

安装后，普通 DSH 对话默认可通过 `bridge_model` 调整本对话的模型和推理强度。指定会话 ID 可调整其他已有对话。也可在目标对话直接输入 `/bridge-effort <档位 ID>`。新设置用于后续模型请求，仅保存到目标会话。参数和示例见 [Agent 指南](AGENT.md#会话级模型设置)。

## 按 ID 操作已有对话

普通 DSH 对话和外部 CLI 都能按会话 ID 给本机 DSH 的已有普通会话发消息、续聊、查看状态、取消当前轮、改名或调整模型。会话可以由桌面手工创建，也可以由插件创建。目标使用原有上下文，发送后返回请求 ID。取消当前轮时，DSH 保留排队消息。

两边都能直接读取文本、轨迹和耗时，支持按轮次或请求 ID 查询。DSH 内使用 `bridge_session`、`bridge_read_session` 和 `bridge_model`。外部 CLI 通过本机配置的控制队列连接。参阅 [两种入口的参数](AGENT.md#按-id-操作已有对话)。

## 独立盲测工作区

默认模式会创建空目录并将它注册成自己的 DSH 工作区。默认根为 `<experimentRoot>.blind`，与父工作区、控制队列并列。可在上方 config 下增加 `blindRoot: 'D:/Private/DshBridge/trials'`，指定一个已存在、与前两者互不包含的可信本地目录。新目录名由父对话传 folder 或自动生成。复用已有目录必须显式指定 existing。没有跨目录读权限隔离保证，强保密测试请用隔离账号或虚拟机。详见 [Agent 指南](AGENT.md)。

## 从脚本操作桌面会话

在克隆的仓库根目录执行。对话通常在第一条消息后出现在工作区中。首条测试会使用 Desktop 配置的模型并产生相应费用。

```powershell
$r = node ./native_client.mjs create | ConvertFrom-Json
if (!$r.ok -or !$r.value.sessionId) { throw '会话创建未确认' }
$id = $r.value.sessionId
'仅回复 OK' | node ./native_client.mjs send $id -
node ./native_client.mjs status $id
node ./native_client.mjs result $id
node ./native_client.mjs trace $id
# 当前轮次结束后，用 UTF-8 文件续聊
node ./native_client.mjs send $id ./task.txt
# 如需取消当前轮次
node ./native_client.mjs cancel $id
```

外部脚本可直接在指定工作区创建普通对话，并为第一轮选定模型与推理强度。运行前仍要设置相同的 `DSH_HARNESS_EXPERIMENT_ROOT`，这个变量用于定位控制队列。

```powershell
node ./native_client.mjs models
$r = node ./native_client.mjs create --workspace 'my-project' --model 'workbuddy/hy4flash' --reasoning-effort high | ConvertFrom-Json
if (!$r.ok) { throw $r.error }
'仅回复 OK' | node ./native_client.mjs send $r.value.sessionId -
```

`--workspace` 匹配 DSH 已登记的工作区标题或目录名。遇到重名时使用 `--workspace-id`。要创建新的空目录，用 `--new-folder`，位置在已配置的盲测根下。三个选项择一，全部省略时使用实验工作区。模型可写为 `--model PROVIDER/MODEL`，也可分别使用 `--provider` 和 `--model`。强度可省略，会话使用该模型的默认档位。创建回执的 `selected` 为会话级设置。

客户端也提供 `dsh-harness` 可执行入口。每个命令返回一行 JSON。成功包含 `ok`、`value` 和请求 `id`，失败返回非零退出码。send 接受普通文本，包含封装字段的 JSON 上限 32 KiB。accepted 表示已受理。可把回执的 `id` 传给 `result ID --request-id ID` 查询准确轮次。status 的 active 指会话驻留，running 指任务运行。

## MCP 接入

MCP 客户端通过子进程的标准输入和标准输出连接。`mcp_stdio.mjs` 与 CLI 使用 Desktop 或 Web Host 的同一个本地文件队列，无需给 MCP 另开 HTTP 端口。用 Node 24 启动，保持已配置的 Host 运行。将示例中的路径改为实际的插件入口和实验根目录。

```json
{
  "mcpServers": {
    "dsh": {
      "command": "node",
      "args": ["D:/path/to/dsh-harness-bridge/mcp_stdio.mjs"],
      "env": {
        "DSH_HARNESS_EXPERIMENT_ROOT": "D:/path/to/configured-experiment"
      }
    }
  }
}
```

包安装后也可通过 `dsh-harness-mcp` 启动。连接后用 `tools/list` 查看参数。请只从可信本机客户端启用此服务，它拥有与 CLI 相同的会话访问范围。

| 操作 | MCP | CLI |
| --- | --- | --- |
| 搜索工作区和对话 | `dsh_list_workspaces`、`dsh_list_sessions` | `workspaces --query TEXT`、`sessions --query TEXT --workspace-id ID` |
| 查看会话和待发消息 | `dsh_get_session` | `inspect SESSION_ID` |
| 发送或插话 | `dsh_send_message`，可传 `mode: "steer"` | `send SESSION_ID FILE`，可加 `--steer` |
| 等待指定请求 | `dsh_wait_session`，传 `sessionId` 和 `requestId` | `wait SESSION_ID --request-id REQUEST_ID --timeout-ms 30000` |
| 编辑、移除或插入待发消息 | `dsh_manage_queue`，传检查结果中的 `itemId` | `queue SESSION_ID ITEM_ID edit FILE`，或 `remove`、`steer` |
| 分叉、归档、恢复、置顶 | `dsh_fork_session`、`dsh_archive_session`、`dsh_pin_session` | `fork SESSION_ID`、`archive`、`unarchive`、`pin`、`unpin` |

搜索和待发消息检查支持 `limit`、`offset` 和 `nextOffset`。会话搜索始终匹配标题和 ID。DSH 启用正文索引时也返回正文命中，索引关闭时会报告 `contentSearch: "disabled"`。分叉可用 `atSeq` 或 CLI `--at-seq` 指定事件序号。归档活跃会话需显式传 `stopActivity: true` 或 `--stop`。其余 MCP 工具支持新建会话、续聊、取消、改名、读取历史和轨迹以及查看、切换会话模型。

把发送回执的 `id` 传作等待的 `requestId` 可以定位这次提交。`settled` 表示该请求已有终态，检查 `result.status` 和结果正文即可判断是否成功。`input_required` 表示桌面正在等待输入，`timeout` 表示本次等待期限已到。省略 `requestId` 则等会话空闲。取消 MCP 的等待调用不会终止 DSH 任务。

## 更新与回退

**链接开发版热更新**　保存源码并结束插件正在执行的任务，然后从仓库运行 `./scripts/reload-local.ps1`。它只更改本机 Desktop profile patch 中的一行注释，触发 DSH 原生 HMR 对链接包的重新加载。保持 DSH 开启，以实际工具调用确认新行为已生效。依赖或包登记变更请用 DSH 插件管理器重新登记。

**DSH 内检查更新**　从本地 Git 仓库目录链接安装时，在桌面聊天输入框运行 `/bridge-update`。发现新版后点击「立即更新」或「暂不更新」。快进成功后运行上述热更新脚本，再用同一命令核对。按钮出现在聊天确认卡中。查询使用 GitHub CLI，更新需要 Git、官方仓库 HTTPS origin、干净 main 分支、同一 DSH 兼容版本和可快进历史。

压缩包或非 Git 安装请使用以下外部更新脚本。使用语义化版本和同名 Git 标签。稳定包采用固定的 `vX.Y.Z` 标签和 SHA256SUMS。检查更新可保持桌面运行，安装或回退前须完全退出。脚本不会定时更新，也不依赖桌面市场的版本检查。

```powershell
./scripts/update.ps1 -CheckOnly
./scripts/update.ps1
./scripts/update.ps1 -Tag v0.8.2 -Reinstall
./scripts/update.ps1 -Tag v0.1.0 -AllowDowngrade
```

卸载时先撤销自己的配置覆盖，再退出 Desktop 并执行 `dsh plugin --profile desktop remove harness-dsh-native`。请自行检查保留的工作区、队列和缓存。

## 安全与隐私

- 同时驻留的受管会话创建上限为 64。重启后从可信队列的 bindings-v1.json 恢复本版记录的绑定，核对根目录指纹、宿主成员与工作目录。旧版本未记录的子关系不自动认领。Host 要求工作区写入权限和按需审批。插件不读取登录凭据。
- 有队列写权限的进程可以提交提示词、消耗模型额度，模型也可能调用工具。队列路径不是密码。文件权限依赖操作系统，Windows 应检查 NTFS ACL。不要将工作区或队列置于公共目录、云同步目录或被测仓库内。
- 请求以明文短暂落盘，正常处理后清除已认领的原始输入。异常退出、未认领或文件被替换时可能有残留。认领标记、响应及 DSH 自己的对话历史会保留。不要提交密钥。桌面会按当前模型设置将提示发给服务提供方。
- 超时可能意味着请求仍会执行。先检查同一请求 ID 的响应文件和 UI，避免重复提交。详情见 [安全说明](SECURITY.md)。

## 开发及验证

```sh
npm test
npm pack --ignore-scripts
node scripts/check-package.mjs harness-dsh-native-0.8.2.tgz
```

测试只用临时目录和模拟宿主，不请求模型。发布规则见 [RELEASING.md](RELEASING.md)。项目公开可读，尚未授予开源许可。

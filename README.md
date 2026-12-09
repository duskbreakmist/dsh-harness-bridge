# DSH Harness Bridge

**[新 Agent 从这里开始](AGENT.md)**，内含可复制的父对话提示词、命令、工具参数和异常处理。用 `create_parent` 显式开启委派，父对话可直接调用 `bridge_child` 创建子对话、续聊并读取最终答复，无需中转脚本。

从本机脚本创建 DeepSeek Harness 桌面对话，发送任务，查看执行状态，或取消当前轮次。对话由 Desktop Host 创建，可以在桌面侧栏打开并查看实时回复。插件不会抢占焦点。

这是独立社区插件。首版适配 DSH Desktop **0.2.2-rc.5** 和 Node.js 24。无运行时 npm 依赖，不监听网络端口。仅在可信的单用户电脑使用。

## 本地目录安装

在桌面应用的「插件 → 添加插件」中输入仓库根目录的绝对路径，确认安装后启用。保留仓库位置。目录链接不会自动跟随远端发布。已链接的开发版可以按下文热更新。

## 本地安装脚本

在 Windows 使用 PowerShell 7.2+、桌面版 DSH 自带的 dsh.cmd 和 Node 24。关闭 Desktop 后可双击 install-local.cmd，或在项目根目录执行以下命令。无需 GitHub 账号。脚本将源码打包，经桌面 CLI 安装固定版本。若从链接安装切换到固定包，请使用一个新的版本或明确重装。只选一种安装方式。

```powershell
./scripts/install-local.ps1 -CheckOnly
./scripts/install-local.ps1 -Workspace (Join-Path $env:LOCALAPPDATA 'DshBridge/experiment')
# 已配置工作区时省略 -Workspace
./scripts/install-local.ps1 -Archive ./dist/harness-dsh-native-0.6.1.tgz -Offline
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
dsh plugin --profile desktop add (Resolve-Path ./harness-dsh-native-0.6.1.tgz).Path
```

## 选择工作区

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

## 直接用自然语言委派

可信工作区可在上述 config 下添加 `allowWorkspaceParents: true`，保存后完全重启 DSH。默认关闭。开启后，配置的 experimentRoot 内启用 workspace-write 和 ask 的普通桌面对话也能委派，包括升级前已有的对话。该配置会授权这个工作区中的所有合格对话，不能在不可信项目上开启。子工作区与其他目录均不获授权。只需单个父会话时保留默认配置，用 create_parent。

例如，已有工作区 test01 时，可直接输入「在 test01 里开个新对话查询今天的天气，把结果和工具调用链发给我」。插件注册了 [bridge-delegate 技能](SKILL.md) 和原生工具。支持三种操作。

- 新建盲测目录并开新对话。默认模式，目录必须不存在。
- 在已有工作区另开对话。指定 `existing:true` 和 folder，仅接受 blindRoot 下已登记的直接子目录。保留目录文件，不继承其他对话，不能视作干净盲测。
- 继续以前的子对话。用 children 列出本父对话的绑定，再用 send 续聊，trace 和 result 可只读复查。

## 子任务完成后自动唤醒

在已授权的父对话中说「在 test01 里开一个后台对话做任务，派发后结束本轮，做完自动回来汇报结果和调用链」。技能优先使用 `background:true`，原生工具保留同步兼容。插件监听完成事件，不需要父模型反复查询。通知会在原父对话启动一个新轮次，消耗模型额度。若存在待审批操作，先处理审批。

通过 children 查看待发状态，dismiss 只撤销通知，cancel 同时请求停止子任务。待发通知在插件重启后按已验证绑定恢复。为防止重复计费，投递状态不明时不重试，按 [Agent 指南](AGENT.md) 手动复核。

## 对话模型与推理强度

可以让父对话按任务选择子对话的模型和推理强度，也可以直接指定。插件先列出 DSH 当前可用的模型及档位，在新会话的第一条消息前应用选择。未指定时沿用 DSH 默认配置。

安装后，普通 DSH 对话默认可通过 `bridge_model` 调整本对话的模型和推理强度。指定会话 ID 可调整其他已有对话。也可在目标对话直接输入 `/bridge-effort <档位 ID>`。新设置用于后续模型请求，仅保存到目标会话。参数和示例见 [Agent 指南](AGENT.md#会话级模型设置)。

## 按 ID 操作已有对话

在普通 DSH 对话里，可以按会话 ID 发送消息、续聊、查看状态或取消当前轮。目标使用原有上下文，发送后返回请求 ID，便于定位该消息对应的轮次。取消当前轮时，DSH 保留排队消息。

历史读取默认直接执行，无需弹窗确认。可读取同一 DSH 宿主保存的对话文本、轨迹和耗时，支持按轮次或请求 ID 查询。发送、续聊和取消使用 DSH 普通会话接口。上述功能可以跨工作区使用，无需配置实验工作区。参阅 [工具参数](AGENT.md#按-id-操作已有对话)。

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

客户端也提供 `dsh-harness` 可执行入口。每个命令返回一行 JSON。成功包含 `ok`、`value` 和请求 `id`，失败返回非零退出码。send 接受普通文本，包含封装字段的 JSON 上限 32 KiB。accepted 表示已受理，用 result 查询对应轮次，或在 UI 查看。status 的 active 指会话驻留，running 指任务运行。取消当前轮次不会回滚文件或保证外部作业终止。没有无损暂停，也不会接管旧聊天。

## 更新与回退

**链接开发版热更新**　保存源码并结束插件正在执行的任务，然后从仓库运行 `./scripts/reload-local.ps1`。它只更改本机 Desktop profile patch 中的一行注释，触发 DSH 原生 HMR 对链接包的重新加载。保持 DSH 开启，以实际工具调用确认新行为已生效。依赖或包登记变更请用 DSH 插件管理器重新登记。

**DSH 内检查更新**　从本地 Git 仓库目录链接安装时，在桌面聊天输入框运行 `/bridge-update`。发现新版后点击「立即更新」或「暂不更新」。快进成功后运行上述热更新脚本，再用同一命令核对。按钮出现在聊天确认卡中。查询使用 GitHub CLI，更新需要 Git、官方仓库 HTTPS origin、干净 main 分支、同一 DSH 兼容版本和可快进历史。

压缩包或非 Git 安装请使用以下外部更新脚本。使用语义化版本和同名 Git 标签。稳定包采用固定的 `vX.Y.Z` 标签和 SHA256SUMS。检查更新可保持桌面运行，安装或回退前须完全退出。脚本不会定时更新，也不依赖桌面市场的版本检查。

```powershell
./scripts/update.ps1 -CheckOnly
./scripts/update.ps1
./scripts/update.ps1 -Tag v0.6.1 -Reinstall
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
node scripts/check-package.mjs harness-dsh-native-0.6.1.tgz
```

测试只用临时目录和模拟宿主，不请求模型。发布规则见 [RELEASING.md](RELEASING.md)。项目公开可读，尚未授予开源许可。

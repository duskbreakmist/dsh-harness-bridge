# 版本发布

版本采用 SemVer。0.x 期间不兼容改动提升次版本，修复提升补丁版本。插件和命令行共用 package.json 中的版本。engines.dsh 使用经实际宿主验证的最低兼容 SemVer 范围（如 `>=0.2.1-rc.2`），避免 DSH 常规升级被拦截。不要复用已有标签或替换旧版发布物。

1. 更新版本、变更记录、兼容声明与安装示例。用 Node 24 执行 npm test，复核维护者身份与公开文件。
2. 在干净检出中运行 npm pack --ignore-scripts。使用 node scripts/check-package.mjs 加包路径检查清单及字节内容，审查归档不含私人数据。
3. 为同一提交建立 vX.Y.Z 标签。为 tgz 计算 SHA-256，生成仅一行的 SHA256SUMS，格式为小写十六进制摘要、两个空格及不含路径的文件名。
4. 将标签、tgz 和 SHA256SUMS 发布到 GitHub Releases。重新下载并校验摘要。检查安装、已是最新版、再次安装以及桌面新会话的创建和收发。
5. 发布 npm 时，使用同一个已验证的 tgz 执行 `npm publish <tgz> --access public --ignore-scripts`。从 npm 拉取该版本并比较摘要，在隔离的 DSH profile 中验证按包名安装。仅当版本和测试均一致时公布发布链接。

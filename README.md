# 提姆丝Message Guard

**Windows 桌面端本地消息历史只读归档与 CSV 导出工具（兼容新版 Microsoft Teams 本机缓存）。** 在消息进入本机缓存并被成功捕获后，保留后续编辑前的历史版本，以及删除 / 撤回之前已保存的正文，并支持按筛选条件导出为 CSV。

> Local, read-only message history archiver and CSV exporter compatible with the new Microsoft Teams desktop cache on Windows — preserves locally captured revisions prior to edits or deletions. *(Independent open-source project; not affiliated with or endorsed by Microsoft.)*

![提姆丝Message Guard 界面预览（合成演示数据）](./UI-preview.png)

## ⚠️ 免责声明与合规使用须知

> [!WARNING]
> **请在使用或分发本项目前仔细阅读以下条款：**
>
> 1. **仅限合法个人用途与技术研究**：本项目为本地只读缓存解析与个人数据备份工具，仅供学习交流及个人合法归档使用。
> 2. **遵守组织政策与法律法规**：本工具会留存消息编辑前及删除 / 撤回前已在本机捕获的内容。在工作环境或受管设备上使用前，请务必确认符合所在组织的信息安全、数据保留与防泄露（DLP）政策，并严格遵守适用的法律法规（包括但不限于个人信息保护法、GDPR 等关于第三方隐私与撤回意愿的规定）。**仅可将本工具用于你本人合法有权访问的数据。**
> 3. **第三方 AI 上传风险自负**：精简 CSV 导出便于本地整理或个人分析。在将任何导出的聊天记录上传至第三方 AI 服务或外部平台之前，请自行确认脱敏要求与组织数据合规政策，切勿泄露机密或他人隐私。
> 4. **无担保与免责**：本项目依据 Apache-2.0 许可证按“现状（AS IS）”提供，不作任何明示或暗示的保证。作者不对因使用、误用、滥用本项目或违反第三方条款与法律法规而产生的任何直接或间接后果承担责任。
> 5. **非隶属与商标声明**：本项目为独立开源项目，与 Microsoft 或任何商业即时通讯软件厂商均无隶属、授权、合作或背书关系。Microsoft 与 Teams 为其各自所有者的注册商标，本仓库中提及仅用于客观说明所兼容的本地缓存格式（Nominative Fair Use）。

---

## 直接使用

1. 解压 Windows 发布包，双击 **Install.cmd**。安装到当前用户目录，无需管理员权限；默认设置 Windows 登录时启动。
2. 托盘出现盾牌图标后，双击图标打开历史页面。保持目标客户端登录并打开需要归档的会话。
3. 搜索正文、旧版本或发送者，点开消息查看完整版本时间线。
4. 选择会话和发送日期，点击 **导出 CSV → 下载 CSV**，保存该筛选条件下的全部匹配消息。

不安装也能运行：在完整发布目录中双击 **TimusiMessageGuard.exe**。`Demo.cmd` 只展示合成演示数据，不读取本机客户端缓存，也不设置自动启动。

源码目录本身不含运行时；预编译发布包已自带 Node.js 运行时。请使用 `release/TimusiMessageGuard/` 中的启动文件。

## 已实现功能

- 本机缓存自动发现与多账户隔离，同一账户多语言缓存按原生消息 ID 和修订号去重合并，支持分片存储（`replychains-N`）。
- 只读文件句柄 → 独立内存快照 → Chromium/LevelDB 解码 → SQLite 历史库；绝不以可写方式打开目标客户端数据库。
- 正文规范化、内容哈希、编辑版本、附件元数据，以及明确删除标记；清缓存或整段丢失不会被误判为确定撤回。
- 文件监听 + 默认 5 秒安全刷新；独立 Worker 线程解析，前台检索不阻塞；托盘支持暂停、继续、设置与退出。
- 搜索覆盖历史旧版本正文，提供消息时间线、账户 / 会话筛选和脱敏运行诊断。
- CSV 导出支持账户、会话、关键词、状态与发送日期范围，支持完整结果与可选历史版本。

## 导出聊天记录

导出窗口默认勾选 **精简 CSV（适合 AI 分析）**，只包含 **发送人、消息、发送时间** 三列。消息正文保持完整，省去账户 ID、附件引用、状态等元数据；取消勾选即可恢复完整 CSV。精简模式同样支持全部日期、当前筛选和可选历史版本；由于不含状态和版本列，排查修改或撤回记录时建议使用完整模式。没有保存到正文时消息留空，不编造原文。

1. 选择目标账户和会话；可再输入关键词，或筛选“多个版本”“已删除 / 撤回”等状态。
2. 按需设置发送起始日期和结束日期（按本机时区计算，包含结束当天）。
3. 点击 **导出 CSV** 核对范围；需要编辑前旧正文时勾选“包含已保存的历史版本”，然后点击 **下载 CSV**。

默认每条消息一行；勾选历史版本后每个已保存的版本一行。导出覆盖全部匹配记录，不受页面 50 条分页限制。关键词同样搜索旧版本；默认导出最新保存的正文，需要旧正文时请勾选历史版本。首次归档时已删除且未捕获原文的消息保留一行说明，正文和版本号留空。

CSV 采用 UTF-8（带 BOM），可直接用 Excel 或文本工具打开，中文、逗号、双引号和换行均完整保留。为防止电子表格公式注入或长 ID 精度丢失，敏感单元格会加英文单引号前缀；程序解析时应按文本处理。大批量导出采用服务端流式生成，生成期间关闭导出窗口即可取消。

## 行为边界

- 只有“已进入本机缓存并在编辑 / 删除前被成功扫描保存”的内容，才有历史版本可看。首次运行时已经删除的消息会标注“未保存到原文”；编辑或撤回快于缓存同步与扫描间隔时，可能无法捕获中间版本。
- `properties.deletetime` / `hardDeleteTime` 表示明确删除标记。界面统一写作“已删除 / 撤回”，不推测操作者身份。`deletionInfo` 对象、空正文、LevelDB tombstone 或记录消失均不单独作为确定撤回依据。
- “缺失确认次数”只在仍存在且内容发生变化的同一 replychain 内累计，无论累计多少次都只标记为“待确认”。
- 暂停后不启动下一轮扫描；已开始的扫描会安全完成后停止。

## 数据、隐私与安全边界

默认数据目录：`%LOCALAPPDATA%\TimusiMessageGuard\`。

| 文件 | 用途 |
| --- | --- |
| `message_history.db`、`-wal`、`-shm` | SQLite 消息、版本与事件库；备份前请先从托盘退出程序 |
| `config.json` | 扫描间隔、缺失阈值、暂停偏好 |
| `session.json` | 本地接口会话令牌（退出时自动清理）；切勿分享 |
| `logs/` | 脱敏扫描计数、状态与错误码，不含任何聊天正文 |

- 仅监听 `127.0.0.1` 动态随机回环端口，不联网、不读取浏览器登录凭证、不下载附件、不向外部服务器上传数据。
- 页面不加载任何远程脚本、字体或图片（严格 CSP `default-src 'none'`）；托盘通过 PID 校验 + HMAC-SHA256 双向证明连接本地服务，并通过一次性短期兑换码打开浏览器页面。
- 历史数据库以当前 Windows 用户的本地明文文件保存，**没有额外的数据库加密**，访问控制依赖当前用户目录的 Windows ACL。若通过 `--data-dir` 指定自定义目录，**请勿将其设为多用户共享目录**。
- 安全边界与漏洞反馈流程详见 [SECURITY.md](./SECURITY.md)。

## 开发与验证

要求 Windows 10/11、Node.js 24+。原生托盘程序使用 Windows 自带 .NET Framework / WinForms 编译，无 Electron、无需额外安装 .NET SDK。

```powershell
npm ci --ignore-scripts
npm test
npm run probe
npm start
```

`npm run demo` 使用独立合成演示数据库。打包 Windows 发布包：

```powershell
npm run build
npm run package:windows
```

打包输出为 `release/TimusiMessageGuard/`。生产依赖仅精确锁定 `libzaungast@0.5.0` 和 `entities@6.0.1`。

- [docs/PHASE-0.md](./docs/PHASE-0.md)：本地缓存只读解析结构说明
- [docs/TEST-REPORT.md](./docs/TEST-REPORT.md)：自动化与验证摘要
- [docs/CSV-EXPORT-REPORT.md](./docs/CSV-EXPORT-REPORT.md)：CSV 导出专项验证记录
- [docs/LIVE-VALIDATION.md](./docs/LIVE-VALIDATION.md)：手工单条消息编辑/删除验收步骤
- `tests/fixtures/`：按结构构造的合成测试数据，不含任何真实聊天内容

## 卸载

通过 **Windows 设置 → 应用 → 提姆丝Message Guard → 卸载**，或运行安装目录中的 `scripts/Uninstall.ps1`。卸载前会列出精确路径，输入 `UNINSTALL` 后删除程序文件与开机启动项；**本地消息历史默认保留**。

本版本不含商业代码签名证书，也不提供自动更新。当目标桌面客户端调整内部缓存格式时，可能需要相应更新解析适配器。

---

- 作者主页：[https://github.com/jidh1209](https://github.com/jidh1209)
- 许可证与第三方声明见 [LICENSE](./LICENSE) 和 [THIRD-PARTY-NOTICES.md](./THIRD-PARTY-NOTICES.md)。

# 安全策略（Security Policy）

## 安全设计边界

**提姆丝Message Guard** 是一款运行于用户本机 Windows 环境的只读缓存归档工具，核心安全边界如下：

1. **纯本地离线运行**：
   - 本地服务仅绑定 `127.0.0.1` 动态分配端口，不暴露局域网或公网接口；
   - 不发起任何对外网络请求，不读取浏览器 Cookie 或账号登录凭证，不自动下载附件；
   - Web 界面采用严格 CSP（`default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; frame-ancestors 'none'`），全量使用 `textContent` / `new Option` 渲染。
2. **本地鉴权与防劫持**：
   - 全部 `/api/*` 请求校验 `Host`、`Origin`、`Sec-Fetch-Site` 及 256-bit `Bearer` 会话令牌（常量时间比对）；
   - 托盘程序与本地服务通信前校验 `session.json` 中 PID 确为同目录 `runtime\node.exe`，并通过随机 `X-TMG-Nonce` 与 `X-TMG-Proof`（HMAC-SHA256）完成双向服务证明；
   - 托盘打开浏览器时通过一次性短期兑换码（`#code=`，30 秒有效、单次消费即删）换取正式令牌，避免长效令牌残留在浏览器历史或命令行中。
3. **只读缓存与可选本机保活边界**：
   - 读取器仅对白名单缓存文件使用只读句柄（`r`）读入私有内存缓冲，拒绝符号链接，不写入目标客户端目录，也不允许将数据目录配置在客户端缓存目录内；
   - “保持在线（防空闲）”与“保持屏幕常亮（防息屏）”均为默认关闭的独立可选开关，仅在目标客户端运行时通过标准 Win32 API（`GetLastInputInfo`、`SendInput(VK_F15)`、`SetThreadExecutionState`）在本地生效，不注入任何外部进程、不联网，并在客户端关闭或托盘退出时立即释放电源状态。
4. **已知存储边界**：
   - 本地归档数据库（`message_history.db`）以明文 SQLite 存储，依赖 Windows 当前用户 `%LOCALAPPDATA%` 目录的默认 NTFS ACL 进行用户隔离；
   - 请勿将 `--data-dir` 指向多用户共享目录，也不要分享 `session.json` 或数据库文件。

## 负责任使用

本项目仅供合法个人备份与本地只读缓存解析研究。使用者应自行确保其使用行为符合所在组织的数据保留 / DLP 政策及适用的隐私保护法律法规。

## 报告安全漏洞

如果你发现了安全漏洞（例如跨站访问绕过、权限提升、本地路径穿越、数据越权泄露等），请通过以下方式负责任地报告，**切勿在公开 Issue 中粘贴真实聊天记录、未脱敏的本地路径或敏感日志**：

- 优先通过本仓库的 GitHub Security Advisories（私有漏洞报告）提交；
- 或联系维护者主页：[https://github.com/jidh1209](https://github.com/jidh1209)

报告时请尽量提供：复现步骤、影响范围、版本号（以及脱敏后的运行诊断信息）。

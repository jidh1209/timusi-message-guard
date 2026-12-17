# 本地缓存结构说明

本文档记录 Windows 桌面端 Chromium/WebView2 IndexedDB（LevelDB）缓存的只读解析设计边界，所有示例均为脱敏后的通用结构，不包含真实账户、租户或聊天统计数据。

## 缓存来源与只读策略

目标客户端在 Windows 本地用户目录下维护 Chromium IndexedDB LevelDB 缓存目录，典型位置位于：

```text
%LOCALAPPDATA%\Packages\<ClientPackageFamily>\LocalCache\...\IndexedDB\<origin>.indexeddb.leveldb
```

只读读取器（`src/reader/snapshot.ts`）遵循以下边界：

- 仅枚举并读取白名单文件：`CURRENT`、`MANIFEST-*`、数字命名的 `.ldb` / `.log`；
- 使用 `lstat` 拒绝符号链接，以只读文件句柄（`'r'`）读入进程私有内存缓冲，不写入、不锁定、不修改原目录；
- 对复制前后的文件清单做一致性校验，并对 `.log`（WAL）执行完整帧与 CRC32C 校验，拒绝半写入或损坏快照；
- 复用不可变 `.ldb` 投影结果，避免在磁盘上反复落地整份缓存副本。

## 逻辑数据结构

```text
<ClientPrefix>:replychain-manager:react-web-client:<tenant>:<user>:<locale>
  replychains / replychains-<N>
    conversationId / replyChainId / messageMap
      <composite-key> → message
```

关键解析规则：

- **身份与隔离**：`messageMap` 的键并非单纯的消息 ID；适配器统一采用对象内部的 `message.id`，并按 `(sourceId, accountId, conversationId, messageId)` 四元组隔离，跨语言（多 locale）缓存按修订号合并，自动忽略较低修订号。
- **分片存储**：支持编号分片对象存储（`replychains`、`replychains-2` 等）；若出现未识别的类消息存储表名，扫描显式失败并告警，绝不静默归档不完整子集。

| 场景 | 字段与判定策略 |
| --- | --- |
| 普通消息 | `type=Message`、`messageType=RichText/Html` 或 `Text`、`content`、`creator`、`imDisplayName` |
| 已编辑记录 | `properties.edittime` 为毫秒时间戳；以规范化正文或附件哈希变化生成新版本 |
| 删除记录 | `properties.deletetime` 为数字或数字字符串，正文常为空；已保存的历史正文保持不变 |
| 硬删除元数据 | `hardDeleteTime`；仅作为明确删除证据，不推测操作者身份 |
| 删除 UI 元数据 | `deletionInfo` 亦见于正常消息，不能仅凭该对象存在判定撤回 |
| 附件 | `properties.files` 为 JSON 数组字符串，仅提取名称、类型及脱敏引用（剥离查询参数与鉴权片段） |
| 外部 Blob | 超大会话元数据可能存储为外部 Blob，此时记录告警并回退至成员派生名称，不影响消息链完整性 |

## 验证边界说明

- 核心状态机已通过合成的“首次捕获 → 编辑 → 删除 → 恢复”完整测试，并在数万条消息级别的实机缓存上完成投影读取器与上游全量解码结果逐项比对一致，以及自然正文编辑捕获与重启持久化验证。
- 交付文档与测试 fixture 均使用合成数据，不包含任何真实聊天正文或租户元数据。
- 手工单条消息实机验收步骤见 [LIVE-VALIDATION.md](./LIVE-VALIDATION.md)；自动化回归范围见 [TEST-REPORT.md](./TEST-REPORT.md)。

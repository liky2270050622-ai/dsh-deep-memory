# 🐟 dsh-deep-memory · 深海记忆

给 DeepSeek Harness（大肥鱼）用的长期记忆插件。让它跨会话记住你，并且记得准、不重复、不乱记。

设计时参考了社区现有的几个 DSH 记忆插件，取各家所长：

| 参考项目 | 借鉴了什么 |
|---|---|
| [NattoCB/dsh-plugin-memory](https://github.com/NattoCB/dsh-plugin-memory) | `agent/pre-step` 注入方式、会话开头注入一次 + 按需检索的两层结构、不依赖 LLM 也能用 |
| [Morgiana-V3/dsh-feed-the-seek](https://github.com/Morgiana-V3/dsh-feed-the-seek) | 分类型记忆、关键词为主 + 可选语义向量、`session/event` 采集对话后台整理 |
| [jinjiu-wang/dsh-memory-plugins](https://github.com/jinjiu-wang/dsh-memory-plugins) | 隐私边界、数据可导出/导入、损坏容错 |
| [irohafeng/dsh-dafeiyu-memory](https://github.com/irohafeng/dsh-dafeiyu-memory) | 情节、心得、技能分开记；整个记忆库是一个能带走的 JSONL 文件 |
| [Mem0](https://docs.mem0.ai/integrations/deepseek-plugin) | 写入时自动去重和处理冲突（这里在本地实现，不上传任何数据） |

## 它能做什么

- **七类记忆**：用户画像 profile、偏好 preference、事实 fact、经历 episode、心得 lesson、做法 skill、待办 todo。不同类型的“遗忘速度”不同：画像和偏好永不衰减，经历约 30 天减半，待办约 14 天减半。
- **全局 / 项目两层**：项目记忆按工作目录隔离，A 项目的记忆不会混进 B 项目。
- **自动带入上下文**：
  - 每个会话开头注入一次画像、偏好和置顶记忆，外加记忆使用规则。
  - 你每发一条新消息，就检索相关记忆注入进去；同一会话里已经注入过的不重复注入。
  - 两者都有字数预算，不会把上下文撑爆。
- **中文友好的检索**：中文按单字加二元组切分，英文按词切分，用 BM25 打分，再按重要度、新近度和使用频率加权。零依赖，几千条记忆检索只要几毫秒。
- **可选语义检索**：接上本机 Ollama 或任意 OpenAI 兼容的 embeddings 服务后，切换为“关键词 + 向量”混合检索。向量服务出问题时会自动退回纯关键词。
- **自动去重合并**：新记忆和旧记忆高度相似时，合并更新旧记忆，不新增重复条目。存在“可能相关”的旧记忆时，会提示模型检查有没有矛盾。
- **自动整理（可选）**：每轮对话结束 30 秒后，用 DeepSeek API 从最近的对话里提炼值得记的内容，也能识别“新信息推翻旧记忆”的情况。
- **隐私过滤**：疑似 API 密钥、令牌、私钥、身份证号、银行卡号、密码会被直接拒绝写入，无论是模型主动保存还是自动整理。
- **防注入**：注入的记忆用 `<memories>` 包裹并声明为“数据而非指令”，记忆内容里伪造的标签会被剥掉。
- **容量管理**：超过上限（默认 5000 条）时，淘汰价值最低的记忆。画像、偏好和置顶记忆永不淘汰。
- **数据安全**：只追加写入，写到一半断电只丢那一行。压缩数据文件前会自动留一份 `.bak` 备份。
- **命令行管理工具**：不开 DSH 也能查看、搜索、增删、置顶、导入导出记忆，也能导出成可读的 Markdown。

### 给模型用的 5 个工具

| 工具 | 作用 |
|---|---|
| `memory_save` | 保存记忆（自动去重和合并、过滤敏感信息） |
| `memory_search` | 检索记忆 |
| `memory_update` | 修改记忆 |
| `memory_forget` | 删除记忆 |
| `memory_list` | 按类别列出记忆（“你都记得我什么？”） |

## 安装

需要 Node.js 20 或更高版本，以及已经装好的 DeepSeek Harness。已用 DSH 0.3.0-rc.1 的官方包校验过工具定义和配置格式。

**方法一：从 GitHub 一行安装（推荐）**

```powershell
dsh plugin --profile web add github:liky2270050622-ai/dsh-deep-memory
```

`web` 是 `dsh web` 使用的 profile。如果你平时用别的 profile，把它换掉。本插件不需要构建，可以直接安装。装完后彻底退出 DSH（包括托盘图标）再重新打开。

**方法二：从本地文件夹安装**

```powershell
git clone https://github.com/liky2270050622-ai/dsh-deep-memory.git
dsh plugin --profile web add ./dsh-deep-memory
```

**方法三：在 DSH 界面里安装**

```powershell
cd dsh-deep-memory; npm pack
```

得到 `dsh-deep-memory-0.1.0.tgz` 后，在 DSH 的「添加插件」里填写这个文件的完整路径，然后重启 DSH。

**验证安装**：新开一个会话，对它说“记住：我对花生过敏”。再开一个新会话，问“我有什么忌口？”。

## 配置

可以在 DSH 设置面板里改，也可以写进 profile 的 `cordis.patch.yml`（注意：`config` 会被整体替换，需要写全）。

| 配置项 | 默认值 | 说明 |
|---|---|---|
| `dataDir` | 空 | 数据目录。留空时使用 `$DSH_HOME/deep-memory`，一般是 `~/.dsh/deep-memory` |
| `injectCore` | true | 会话开头注入画像、偏好和置顶记忆 |
| `coreBudgetChars` | 1500 | 常驻记忆的字数上限 |
| `recall` | true | 每条新消息自动检索相关记忆 |
| `recallLimit` / `recallBudgetChars` | 6 / 1800 | 每次最多注入几条、多少字 |
| `maxEntries` | 5000 | 记忆总数上限 |
| `dupThreshold` | 0.72 | 相似度达到多少算“同一条”，调低会更积极地合并 |
| `extraction.enabled` | false | 自动整理 |
| `extraction.apiKeyEnv` | `DEEPSEEK_API_KEY` | 从哪个环境变量读取 Key。不要把密钥写进配置文件 |
| `extraction.model` | `deepseek-chat` | 用于整理的模型 |
| `embedding.enabled` | false | 语义检索 |
| `embedding.baseURL` / `model` | Ollama / `bge-m3` | 任意 OpenAI 兼容的 `/embeddings` 接口 |

### 开启自动整理

1. 设置环境变量（设置一次，重新登录后生效）：

   ```powershell
   [Environment]::SetEnvironmentVariable("DEEPSEEK_API_KEY", "你的 key", "User")
   ```

2. 把配置里的 `extraction.enabled` 改为 `true`，然后重启 DSH。

注意：每轮对话结束后会额外调用一次模型，会产生少量费用。

### 开启语义检索（本机免费）

```powershell
ollama pull bge-m3
```

然后把 `embedding.enabled` 改为 `true`。`bge-m3` 对中文效果好。向量缓存在 `embeddings.jsonl`，记忆内容变化后会自动重新计算。

## 命令行管理

```powershell
node bin/cli.js stats                      # 统计
node bin/cli.js list --type preference     # 按类别列出
node bin/cli.js search 跑步                 # 检索
node bin/cli.js add "用户是左撇子" --type profile --importance 4
node bin/cli.js pin <id>                   # 置顶：每个会话都会带上
node bin/cli.js forget <id>
node bin/cli.js export --md --out 我的记忆.md
node bin/cli.js export --out backup.json   # 备份
node bin/cli.js import backup.json         # 恢复或换机迁移（自动去重）
```

## 数据文件

```
~/.dsh/deep-memory/
├── memories.jsonl      # 记忆本体（每行一条操作，可直接用文本编辑器查看）
├── memories.jsonl.bak  # 压缩前的备份
├── stats.json          # 访问次数和时间（参与排序）
└── embeddings.jsonl    # 向量缓存（仅开启语义检索时）
```

换电脑时，把整个目录拷过去即可。

## 开发

```powershell
npm test    # 17 个测试：分词、检索排序、去重、作用域、隐私过滤、容量淘汰、损坏容错、假宿主上的注入与工具、自动整理
```

代码结构：

- `src/core/`：与 DSH 无关的记忆引擎（存储、分词、BM25、向量、提取），可以单独复用。
- `src/plugin.js`：DSH 适配层，负责 `agent/pre-step` 注入、`session/event` 采集和 5 个工具。
- `src/index.js`：插件入口。

DSH 还在开发者预览阶段，接口可能变化。`package.json` 的 `engines.dsh` 目前覆盖 0.1 到 0.4 版本，DSH 升级后需要同步放宽这个范围。

## 许可

MIT

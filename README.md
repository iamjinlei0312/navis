# navis

> *A sovereign vessel for autonomous agents.*
> *One vessel, a crew of specialists.*

## 项目定位

- **项目名**：`navis`（拉丁语“舰船 / 母舰”）
- **CLI 命令**：`navis`（短别名 `nav`）
- **命名风格**：古典拉丁单字作为顶层载体，内部子 Agent 编队采用《黑客帝国》船员体系。

## 内部子 Agent 船员编队（Matrix Crew）

| 子 Agent | 角色定位 | 职责简述 |
| :--- | :--- | :--- |
| **`morpheus`** | 总控 / 架构规划 | 拆解目标、制定方案、统领任务编排 |
| **`tank`** | 操作员 / Skill 与工具调度 | 留守系统外，负责动态加载 Skill、工具挂载、上下文准备与安全回滚 |
| **`trinity`** | 主力编码执行 | 核心代码实现与精准落地 |
| **`seraph`** | 金色代码质量与安全审查 | Code Review、安全与边界质量守门 |
| **`keymaker`** | 集成与破障 | 打通 MCP、API、环境配置与疑难依赖 |
| **`mouse`** | 原型实验 / 测试沙箱 | 快速 Spike 验证、测试环境与复现脚本 |
| **`smith`** | 大规模并发分身 Worker | 并发克隆处理批量扫描、搜索与分片任务 |

## 架构概览

`navis` 采用 **本地单 Daemon + 多客户端** 架构：原生 macOS SwiftUI 客户端（`Navis.app`）与终端 CLI（`navis` / `nav`）共享同一个本地 `navisd` 守护进程（默认监听 `127.0.0.1:4721`，通过 Bearer Token 鉴权，以 HTTP REST + SSE 通信）。所有会话日志、配置与密钥均以纯文本 JSON / 追加式 JSONL 保存在 `~/.navis/`（可通过 `NAVIS_HOME` 覆盖）。

| 模块路径 | 职责 |
| :--- | :--- |
| `packages/shared` (`@navis/shared`) | 跨端共享常量、配置模型、17 种持久化 `SessionEvent`、SSE 帧与 REST DTO 的 TypeScript 类型和 Zod Schema |
| `packages/core` (`@navis/core`) | 纯 Agent Core（7 大核心支柱）：事件溯源 JSONL 会话存储、OpenAI-compat / Anthropic 流式适配器、`morpheus` Agent Loop、`trinity` 6 个工作区受限工具、`seraph` 权限审批门控、上下文估算与压缩、`tank` `SKILL.md` 渐进加载、`keymaker` MCP 客户端（stdio / Streamable HTTP）及 Matrix Crew 子 Agent 编排 |
| `packages/daemon` (`@navis/daemon`) | 本地 `navisd` HTTP + SSE 服务端、Bearer 鉴权、`daemon.json` (`0600`) 原子生命周期管理 |
| `packages/cli` (`@navis/cli`) | 终端客户端 `navis` / `nav`（流式交互 REPL、单次运行 `run`、守护进程管理 `daemon`、会话查看 `sessions`） |
| `apps/NavisApp` | 原生 macOS 15+ SwiftUI 客户端（SwiftPM 包 `NavisKit` + `NavisApp` + `NavisAppTests`，含 `scripts/bundle-app.sh` 打包脚本） |

## 快速开始

### 环境要求

- **Node.js** `>= 26.0.0`、`pnpm` `11+`
- **macOS 15.0+** 与 **Swift 6**（用于构建和运行 `apps/NavisApp`）

### 1. 安装、构建与测试

```bash
# 安装依赖并构建全部 TypeScript 包
pnpm install
pnpm build

# 类型检查与单元测试
pnpm typecheck
pnpm test

# 构建并测试原生 SwiftUI 客户端核心库（NavisKit）
cd apps/NavisApp && swift test
```

### 2. 运行 Daemon（`navisd`）

```bash
# 开发模式直接启动（基于 tsx）
pnpm dev:daemon

# 或运行构建产物（支持 --port / --host / --navis-home）
node packages/daemon/dist/index.js --port 4721 --host 127.0.0.1

# 也可通过 CLI 启停与查看健康状态
node packages/cli/dist/index.js daemon start
node packages/cli/dist/index.js daemon status
node packages/cli/dist/index.js daemon stop
```

### 3. 运行 CLI（`navis` / `nav`）

CLI 会自动读取 `~/.navis/daemon.json`；若本地 `navisd` 未运行，将自动拉起后台进程。

```bash
# 交互式流式对话（支持 /new /compact /skills /skill /mcp /model /status /cancel /quit）
node packages/cli/dist/index.js chat --dir /path/to/workspace

# 开发模式运行 CLI
pnpm dev:cli -- chat --dir /path/to/workspace

# 单次执行并输出结果（可附加 --json 输出结构化 JSON；--auto-approve 仅作用于该临时会话，不绕过路径越界保护）
node packages/cli/dist/index.js run "扫描项目结构并列出关键依赖" --dir /path/to/workspace --auto-approve --json

# 查看会话列表与详情
node packages/cli/dist/index.js sessions list --dir /path/to/workspace
node packages/cli/dist/index.js sessions show <sessionId>
```

### 4. 构建并运行 `Navis.app`

```bash
# 打包 Release 版 .app（可传 debug 构建调试版，产物位于 apps/NavisApp/.build/Navis.app）
./apps/NavisApp/scripts/bundle-app.sh release

# 启动原生 macOS 应用
open apps/NavisApp/.build/Navis.app

# 或以 SwiftPM 直接运行（开发调试）
cd apps/NavisApp && swift run NavisApp
```

`Navis.app` 启动时会自动发现或拉起本地 `navisd`（优先顺序：`NAVIS_DAEMON_BIN` 环境变量 → App Bundle 内置资源 → 仓库内 `packages/daemon/dist/index.js`）。

## 配置模型 API Key

`navis` 采用 **非敏感配置与密钥分离** 机制：
- `~/.navis/config.json`：保存 Provider 列表（支持 **1 个 Provider 对应多个模型**）、默认模型、MCP 服务器与 Skill 配置，不存明文密钥，只通过 `apiKeySecret`（及 MCP 中的 `${SECRET_NAME}` 占位符）引用密钥名。
- `~/.navis/secrets.json`（权限 `0600`）：保存命名密钥；`GET /config` 仅返回掩码状态（`configured` 与后 4 位 `last4`），绝不返回明文。
- 解析优先级：`~/.navis/secrets.json` → 同名环境变量 `process.env[key]`。

### 1. 配置 Provider 与默认模型（`~/.navis/config.json`）

```json
{
  "providers": [
    {
      "id": "deepseek",
      "name": "DeepSeek",
      "type": "openai-compat",
      "baseUrl": "https://api.deepseek.com/v1",
      "apiKeySecret": "DEEPSEEK_API_KEY",
      "models": [
        { "id": "deepseek-chat", "label": "DeepSeek V3", "contextWindow": 128000 },
        { "id": "deepseek-reasoner", "label": "DeepSeek R1", "contextWindow": 128000 }
      ]
    },
    {
      "id": "anthropic",
      "name": "Anthropic",
      "type": "anthropic",
      "baseUrl": "https://api.anthropic.com",
      "apiKeySecret": "ANTHROPIC_API_KEY",
      "models": [
        { "id": "claude-sonnet-4-5", "label": "Claude Sonnet 4.5", "contextWindow": 200000 }
      ]
    }
  ],
  "defaultProviderId": "deepseek",
  "defaultModelId": "deepseek-chat",
  "mcpServers": [],
  "skillPaths": [],
  "disabledSkills": [],
  "defaultAutoApprove": false
}
```

### 2. 设置 API Key（任选其一）

1. **在 `Navis.app` 中配置**：按 `⌘,` 打开 Settings → **Providers**（或 **MCP**），填写对应 API Key 并保存（底层调用 `PUT /secrets/:key` 写入 `0600` 权限的 `~/.navis/secrets.json`）。
2. **通过 Daemon API 写入（`PUT /secrets/:key`）**：使用 `~/.navis/daemon.json` 中的 `port` 与 `token`：
   ```bash
   PORT=$(node -p 'JSON.parse(require("fs").readFileSync(process.env.HOME + "/.navis/daemon.json", "utf8")).port')
   TOKEN=$(node -p 'JSON.parse(require("fs").readFileSync(process.env.HOME + "/.navis/daemon.json", "utf8")).token')

   curl -X PUT "http://127.0.0.1:${PORT}/secrets/DEEPSEEK_API_KEY" \
     -H "Authorization: Bearer ${TOKEN}" \
     -H "Content-Type: application/json" \
     -d '{"value":"sk-your-api-key"}'
   ```
   如需删除某个密钥，调用 `DELETE http://127.0.0.1:${PORT}/secrets/<KEY>`。
3. **通过环境变量回退**：在启动 `navisd` 前导出与 `apiKeySecret` 同名的环境变量（未写入 `secrets.json` 时自动生效）：
   ```bash
   export DEEPSEEK_API_KEY="sk-your-api-key"
   export ANTHROPIC_API_KEY="sk-ant-your-api-key"
   export OPENAI_API_KEY="sk-your-openai-key"
   ```

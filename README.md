# OpenCode WeChat Plugin

> 本项目基于原项目 [opencode-wechat-plugin](https://github.com/Ikaros12643/opencode-wechat-plugin) 二次开发。
> 微信连接部分的代码实现参考了 [claude-code-wechat-channel](https://github.com/Johnixr/claude-code-wechat-channel) 的思路。

将微信消息桥接到 OpenCode 会话的插件，基于微信官方 ClawBot ilink API。

> **版本要求**：本仓库 `2.x` 面向 **OpenCode V2**（插件 API `@opencode/plugin`）。
> 仍在使用 OpenCode 1 的用户请使用 `1.x` 版本（`@opencode-ai/plugin` 插件 API）。

## 功能

- 接收微信消息并自动注入到 OpenCode 会话
- **事件驱动自动回复**：AI 在会话中正常输出，回复完成后自动桥接回微信（无需手动调用工具）
- 兼容 **OpenCode CLI** 与 **OpenCode Desktop**：会话和回复在桌面端 UI 中实时可见
- 支持文本和图片回复
- 自动把 Markdown 清洗为微信友好的纯文本
- 支持私聊和群聊

## 本分支改动

相对原项目主要改动如下：

1. **扫码登录改为浏览器网页**：原项目在终端渲染 ASCII 二维码，在 Windows cmd / 中文乱码环境下很难扫上。现改为启动时自动拉起一个本地 HTTP 服务，用默认浏览器打开扫码网页：
   - 网页显示高清二维码（服务端用 `qrcode` 库生成）
   - 实时显示登录状态：等待扫码 → 已扫码请确认 → 登录成功（自动关页）/ 已过期
   - 登录成功 / 过期 / 超时后自动关闭本地服务
   - 若浏览器无法打开，终端仍会打印链接作为兜底
2. **兼容 npm 构建**：原项目依赖 bun，本分支支持直接用 `npm install` + `npm run build`（node_modules 中无 bun 时也无需安装）。
3. **修复 ESM 加载问题**：本地模块相对导入补上 `.js` 扩展名。原项目 `moduleResolution: bundler` 依赖打包器解析，直接以 Node ESM 方式加载会报 `ERR_MODULE_NOT_FOUND`。
4. **状态轮询增加请求头**：`get_qrcode_status` 请求增加 `iLink-App-ClientVersion: 1` 头，参考上游 claude-code-wechat-channel 实现，提升登录稳定性。
5. **修复重复回复问题**：OpenCode（尤其桌面版）会对同一个插件多次初始化，导致多个轮询循环同时监听微信，同一条消息被多次注入、重复回复。本分支改为**全局单例**（基于 `globalThis` 共享状态），无论插件被初始化多少次，全局只有一个微信客户端在轮询，只回复一次。
6. **支持 OpenCode Desktop（事件驱动自动回复）**：原实现依赖 AI 主动调用 `wechat_reply` 工具来回复，在桌面版上不可靠（模型可能不调用工具，且桌面端没有终端反馈）。现改为订阅 V2 事件流（`session.text.ended` 收集文本、`session.execution.*` 结束一轮），在每轮执行完成后**自动**把助手输出的文本桥接回微信。AI 只需在会话中正常说话，回复内容在桌面端 UI 中实时可见。轮询、事件处理、微信客户端均为全局单例，杜绝多次初始化导致的重复回复。轮次归属通过 `prompt()` 返回的 inbox ID 与 `session.inbox.delivered` 事件配对确定，桌面端手动发起的执行不会被误认成微信轮次而重复回复。
7. **消息串行队列**：V2 的 `prompt()` 在会话忙碌时不保证立即执行。现引入按会话维度的消息队列——同一会话同时只注入一条消息，等本轮执行终态事件（`session.execution.succeeded|failed|interrupted`）触发后再注入下一条，避免消息丢失；每轮还有超时兜底（默认 10 分钟，从投递或最近一次文本产出起算），防止异常情况下队列永久阻塞。注入失败会立即在微信中提示，并继续处理队列。
8. **Markdown 自动转纯文本**：助手输出通常含 Markdown，微信不渲染。自动回复前会清洗代码块围栏、链接、粗体、标题、表格等符号，转为微信友好的纯文本。
9. **升级到 OpenCode V2 插件 API（2.0.0）**：V1 插件实现在 V2 中不再运行，本次整体迁移：
   - 入口改为 `Plugin.define({ id, setup })`，事件改为 `ctx.event.subscribe()` 显式订阅；订阅断开后按指数退避自动重连，卸载时中止订阅、中止微信长轮询并关闭扫码页，支持热重载
   - 事件模型从 `message.updated` / `message.part.updated` / `session.idle` 迁移到 V2 的 `session.text.ended` / `session.execution.succeeded|failed|interrupted`，并用 `session.inbox.delivered` 与 inbox ID 识别轮次归属
   - 会话操作改用插件上下文：`ctx.session.create/prompt/switchModel`；模型指定从 per-prompt 改为 `session.switchModel`
   - 工具注册改为 `ctx.tool.transform`（JSON Schema 入参），模型列表改用 `ctx.model.list()`
   - 依赖从 `@opencode-ai/plugin` / `@opencode-ai/sdk` 迁移到 `@opencode/plugin`（`@opencode/client` 仅用于类型）
   - 配置键由 V1 的 `"plugin"` 改为 `"plugins"`，本地插件路径必须指向包含 `index.js` 的**目录**
   - 微信初始化改为后台进行，扫码登录不再阻塞插件加载；旧会话 ID 失效时自动重建会话重试

## 前置要求

- [OpenCode](https://opencode.ai) >= 2.0.0（V2 插件 API）
- 微信 iOS 最新版（需支持 ClawBot 插件）
- Node.js >= 20 或 Bun >= 1.0（构建用）

## 安装

### 方式一：本地插件（开发模式）

1. 在项目中构建插件：

```bash
cd opencode-wechat-plugin
# 二选一
npm install && npm run build   # 使用 npm
bun install && bun run build   # 使用 bun
```

2. 在项目根目录的 `opencode.json` 中添加插件配置（V2 本地插件路径必须指向**目录**，会加载目录下的 `index` 入口）：

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["./opencode-wechat-plugin"]
}
```

### 方式二：发布到 npm 后安装

1. 发布插件：

```bash
cd opencode-wechat
npm run build
npm publish
```

2. 在任意项目的 `opencode.json` 中添加：

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["opencode-wechat-plugin"]
}
```

或直接用 CLI 安装：

```bash
opencode plugin add opencode-wechat-plugin
```

## 使用方法

### 1. 启动 OpenCode

```bash
opencode
```

首次使用时，插件会自动打开浏览器弹出微信扫码页面（本地地址如 `http://127.0.0.1:xxxxx/`），终端同时输出：

```
[wechat] 正在获取微信登录二维码...
[wechat] 扫码页面已打开: http://127.0.0.1:63077/
[wechat] 等待扫码...
```

用微信「扫一扫」扫描网页中的二维码并确认登录，页面会提示「登录成功」，随后自动关闭。

### 2. 开始使用

登录成功后，插件会：

1. 开始监听微信消息
2. 收到首条消息时自动创建名为 "WeChat Bot" 的专用会话（之后复用）
3. 把消息注入会话，执行完成后自动回复

在微信中发送消息后，OpenCode 会自动处理并回复。

### 3. 回复机制与可用工具

默认情况下，AI 在会话中**正常输出文本即可**，插件会订阅 V2 事件流（`session.text.ended` 收集文本，`session.execution.succeeded` 结束一轮），在每轮执行完成后自动把文本桥接回微信，并清洗 Markdown 为纯文本。插件只收集本轮 inbox 被投递后产生的文本，你在桌面端手动发起的对话不会触发微信回复。你不需要调用任何工具来回复普通消息。

插件仍提供以下工具供特殊场景使用：

#### `wechat_reply`

主动发送一条文本回复（可选）。通常无需调用——系统会自动回复。仅在需要主动发送多条消息或绕过自动回复时使用。若本轮已调用此工具，自动回复会跳过以避免重复。

参数：

- `sender_id`: 发送者ID（从消息中获取）
- `text`: 回复内容（纯文本，无markdown）

#### `wechat_send_image`

发送图片。需要发送图片时使用。仅支持本机已存在的图片文件，类型限 `png/jpg/jpeg/gif/webp/bmp`，单张不超过 10MB；插件在读取前会校验扩展名、大小和文件头，其他类型的文件一律拒绝发送。

参数：

- `sender_id`: 发送者ID
- `file_path`: 图片文件的绝对路径

#### `wechat_new_session`

创建新的微信专用会话，清除对话历史。

## 微信侧命令

在微信里直接发送以下命令，插件本地处理，不进入模型：

```
/help            显示帮助
/new             开启新会话（清空对话历史）
/model           查看当前模型
/model <p>/<m>   切换模型，例如 /model opencode/mimo-v2.5-free
/model default   恢复跟随 OpenCode 默认模型
/models          列出可用模型
/status          查看当前会话与模型
```

`/model` 选定的模型持久化在 `~/.opencode/wechat/model.json`，每轮注入前会通过 `session.switchModel` 显式切换，
因此不会再沿用会话里已下架的旧模型。切换前会校验模型是否存在，不存在会列出可用模型。

## 消息格式


微信消息会以以下格式注入到会话：

```
<wechat_message>
来源: 微信
发送者: 张三
发送者ID: zhangsan@im.wechat
消息类型: text
可回复: 是
---
你好，请问有什么可以帮助我的？

请直接以自然语言回复。你的回复会自动桥接回微信，无需调用任何工具。如需发送图片可使用 wechat_send_image。回复应使用纯文本风格，因为微信不渲染 Markdown。
</wechat_message>
```

## 数据存储

插件数据存储在 `~/.opencode/wechat/` 目录：

```
~/.opencode/wechat/
├── account.json     # 微信登录凭据
├── session.json     # OpenCode 会话ID
├── model.json       # /model 选定的模型（未设置则跟随 OpenCode 默认）
├── context.json     # 上下文token缓存
└── sync_buf.txt     # 同步状态
```

### 重新绑定微信 / 清理状态

```bash
npm run reset                 # 删除登录凭据，下次启动重新扫码绑定新的 ClawBot
npm run reset -- --session    # 只清空 OpenCode 会话（清除对话历史，保留登录）
npm run reset -- --all        # 全部清理
npm run reset -- --dry-run    # 只看会删哪些文件
npm run reset -- --dir=<路径>  # 指定状态目录（默认 ~/.opencode/wechat）
```

清理后需**完全退出** OpenCode 再重启（或执行 `/reload`）：插件实例重新加载时才会重新初始化。

## 注意事项

1. **单用户模式**: 当前版本为单用户模式，所有微信消息路由到一个 OpenCode 会话
2. **微信版本**: 需要微信 iOS 最新版，支持 ClawBot 插件
3. **上下文token**: 如果消息缺少上下文token，无法直接回复。需要用户发送新消息建立会话
4. **回复格式**: 自动回复会把 Markdown 清洗为纯文本；如需精细控制，可让 AI 直接输出纯文本风格
5. **桌面端登录**: 在 OpenCode Desktop 中，插件启动后会自动打开系统浏览器显示扫码页面，与 CLI 行为一致
6. **事件驱动回复**: 回复依赖 V2 的 `session.text.ended` / `session.execution.*` 事件，并通过 inbox 投递事件确认轮次归属；事件流断开会自动重连，重连时若有回复丢失会提示重新发送。插件被卸载或重载时会自动停止订阅、中止长轮询并关闭扫码页，不会重复回复
7. **日志可见性**: OpenCode 的插件宿主只转发 stderr，插件内的 `console.log` 不会出现在终端。插件日志统一走 stderr，用 `opencode --print-logs` 或桌面端日志查看
8. **不要同时开多个实例**: 轮询游标 `sync_buf.txt` 是共享文件，同一账号被两个 OpenCode 进程（如 CLI + Desktop）同时轮询会各自收到同一批消息并重复回复
9. **超长回复**: 目前一轮回复作为单条微信消息发送，不自动分段；极长输出可能因微信消息长度限制发送失败

## 开发

```bash
# 安装依赖
npm install   # 或 bun install

# 构建
npm run build # 或 bun run build

# 监听模式
npm run dev   # 或 bun run dev
```

## 推广

[**维云模型开放平台**](https://vsllm.com/) — 一站式大模型 API 聚合服务，聚合主流大模型，开箱即用，按量计费，适合个人开发者和团队接入。

## License

MIT
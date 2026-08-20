# OpenCode WeChat Plugin

> 本项目基于原项目 [opencode-wechat-plugin](https://github.com/Ikaros12643/opencode-wechat-plugin) 二次开发。
> 微信连接部分的代码实现参考了 [claude-code-wechat-channel](https://github.com/Johnixr/claude-code-wechat-channel) 的思路。

将微信消息桥接到 OpenCode 会话的插件，基于微信官方 ClawBot ilink API。

## 功能

- 接收微信消息并自动注入到 OpenCode 会话
- AI 自动回复微信消息
- 支持文本和图片回复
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

## 前置要求

- [OpenCode](https://opencode.ai) >= 1.0.0
- 微信 iOS 最新版（需支持 ClawBot 插件）
- Node.js >= 18 或 Bun >= 1.0

## 安装

### 方式一：本地插件（开发模式）

1. 在项目中构建插件：

```bash
cd opencode-wechat-plugin
# 二选一
npm install && npm run build   # 使用 npm
bun install && bun run build   # 使用 bun
```

2. 在项目根目录的 `opencode.json` 中添加插件配置（plugin 需要指定到构建出的 dist 目录下的 index.js）：

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugin": ["file://./opencode-wechat/dist/index.js"]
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
  "plugin": ["opencode-wechat"]
}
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

1. 自动创建一个名为 "WeChat Bot" 的专用会话
2. 开始监听微信消息
3. 收到消息时自动注入到会话中

在微信中发送消息后，OpenCode 会自动处理并回复。

### 3. 可用工具

插件提供以下工具供 AI 使用：

#### `wechat_reply`

发送文本回复。

参数：

- `sender_id`: 发送者ID（从消息中获取）
- `text`: 回复内容（纯文本，无markdown）

#### `wechat_send_image`

发送图片。

参数：

- `sender_id`: 发送者ID
- `file_path`: 图片文件的绝对路径

#### `wechat_new_session`

创建新的微信专用会话，清除对话历史。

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

请使用 wechat_reply 或 wechat_send_image 工具回复此消息。
</wechat_message>
```

## 数据存储

插件数据存储在 `~/.opencode/wechat/` 目录：

```
~/.opencode/wechat/
├── account.json     # 微信登录凭据
├── session.json     # OpenCode 会话ID
├── context.json     # 上下文token缓存
└── sync_buf.txt     # 同步状态
```

## 注意事项

1. **单用户模式**: 当前版本为单用户模式，所有微信消息路由到一个 OpenCode 会话
2. **微信版本**: 需要微信 iOS 最新版，支持 ClawBot 插件
3. **上下文token**: 如果消息缺少上下文token，无法直接回复。需要用户发送新消息建立会话
4. **回复格式**: 微信只支持纯文本，不要使用 markdown 格式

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
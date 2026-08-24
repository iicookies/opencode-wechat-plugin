import type { Plugin, PluginInput } from "@opencode-ai/plugin"
import { tool } from "@opencode-ai/plugin"
import type { Event, Part } from "@opencode-ai/sdk"
import { WeChatClient } from "./client.js"
import { WeChatStore } from "./store.js"
import { handleCommand } from "./commands.js"
import { markdownToText } from "./format.js"

const GLOBAL_KEY = "__opencode_wechat_shared__"
const TURN_TIMEOUT_MS = 10 * 60_000

type Turn = {
  userMessageID: string
  sessionID: string
  recipient: string
  assistantMessageIDs: Set<string>
  textParts: Map<string, string>
  manualReplyUsed: boolean
  createdAt: number
}

type QueuedMsg = { prompt: string; recipient: string }

/**
 * 桥接器：把微信消息串行注入 OpenCode 会话，并在每轮 AI 回复完成后
 * 自动把助手输出的文本桥接回微信。事件驱动，兼容 CLI 与 Desktop。
 */
class WeChatBridge {
  private turns = new Map<string, Turn>()
  private queue = new Map<string, QueuedMsg[]>()
  private inFlight = new Set<string>()
  private processing = new Set<string>()

  constructor(
    private client: PluginInput["client"],
    private store: WeChatStore,
    private wechat: WeChatClient,
  ) {}

  /** 微信消息到达：入队或立即注入（同一会话同时只处理一条，避免被 busy 丢弃） */
  async injectMessage(prompt: string, recipient: string): Promise<void> {
    const sessionID = await this.ensureSession()

    if (this.inFlight.has(sessionID)) {
      const q = this.queue.get(sessionID) ?? []
      q.push({ prompt, recipient })
      this.queue.set(sessionID, q)
      console.log(`[wechat] 会话繁忙，消息已排队 (等待中: ${q.length})`)
      return
    }

    await this.startTurn(sessionID, recipient, prompt)
  }

  /** 取当前会话，不存在则创建 */
  async ensureSession(): Promise<string> {
    const existing = this.store.getSessionID()
    if (existing) return existing
    return await this.createSession()
  }

  /** 新建会话并持久化，同时丢弃旧会话的排队与在途状态 */
  async createSession(): Promise<string> {
    const old = this.store.getSessionID()
    console.log("[wechat] 创建微信专用会话...")
    const res = await this.client.session.create({ body: { title: "WeChat Bot" } })
    if (!res.data) throw new Error("创建会话失败")
    const sessionID = res.data.id
    this.store.setSessionID(sessionID)
    if (old) this.forgetSession(old)
    console.log(`[wechat] 会话已创建: ${sessionID}`)
    return sessionID
  }

  private forgetSession(sessionID: string): void {
    this.queue.delete(sessionID)
    this.inFlight.delete(sessionID)
    for (const [id, turn] of this.turns) {
      if (turn.sessionID === sessionID) this.turns.delete(id)
    }
  }

  private async startTurn(sessionID: string, recipient: string, prompt: string): Promise<void> {
    this.inFlight.add(sessionID)
    const userMessageID = generateMessageID()
    this.startTrackerTurn(userMessageID, sessionID, recipient)
    const model = this.store.getModel()

    try {
      await this.client.session.promptAsync({
        path: { id: sessionID },
        body: {
          messageID: userMessageID,
          parts: [{ type: "text", text: prompt }],
          ...(model ? { model } : {}),
        },
      })
      console.log(`[wechat] 消息已注入到会话 ${sessionID}，等待 AI 回复...`)
    } catch (err) {
      this.inFlight.delete(sessionID)
      this.turns.delete(userMessageID)
      console.error(`[wechat] 注入消息失败:`, err)
    }
  }


  /** wechat_reply 工具发送成功后调用，抑制本轮自动文本回复，避免重复 */
  markManualReply(recipient: string): void {
    for (const turn of this.turns.values()) {
      if (turn.recipient === recipient) turn.manualReplyUsed = true
    }
  }

  async handleEvent(event: Event): Promise<void> {
    if (event.type === "session.idle") {
      await this.handleIdle(event.properties.sessionID)
      return
    }

    switch (event.type) {
      case "message.updated": {
        const info = event.properties.info
        if (info.role !== "assistant") return
        // 摘要消息的 parentID 不指向我们的用户消息，自然不会被关联
        const turn = this.turns.get(info.parentID)
        if (!turn || turn.sessionID !== info.sessionID) return
        turn.assistantMessageIDs.add(info.id)
        break
      }

      case "message.part.updated": {
        const part = event.properties.part
        const turn = this.findTurnByAssistantMessage(part.sessionID, part.messageID)
        if (!turn) return
        this.collectPart(turn, part)
        break
      }
    }
  }

  private async handleIdle(sessionID: string): Promise<void> {
    // 顺带清理长时间未完成的孤儿轮次（如注入失败或 idle 未触发的会话）
    this.pruneExpired()
    // 防止多个 event hook 实例并发处理同一个 idle（桌面端多次初始化场景）
    if (this.processing.has(sessionID)) return
    this.processing.add(sessionID)
    try {
      await this.replyTurns(sessionID)
      this.inFlight.delete(sessionID)
      await this.drainQueue(sessionID)
    } finally {
      this.processing.delete(sessionID)
    }
  }

  private async replyTurns(sessionID: string): Promise<void> {
    const targets = [...this.turns.values()].filter((t) => t.sessionID === sessionID)
    for (const turn of targets) {
      // 先同步删除，再 await：确保并发的 hook 拿不到该 turn，避免重复回复
      this.turns.delete(turn.userMessageID)
      await this.reply(turn)
    }
  }

  private async drainQueue(sessionID: string): Promise<void> {
    // 若已有新一轮在途（例如并发 drain），不抢占
    if (this.inFlight.has(sessionID)) return
    const q = this.queue.get(sessionID)
    if (!q || q.length === 0) return
    const next = q.shift()!
    if (q.length === 0) this.queue.delete(sessionID)
    await this.startTurn(sessionID, next.recipient, next.prompt)
  }

  private findTurnByAssistantMessage(sessionID: string, messageID: string): Turn | undefined {
    for (const turn of this.turns.values()) {
      if (turn.sessionID === sessionID && turn.assistantMessageIDs.has(messageID)) {
        return turn
      }
    }
    return undefined
  }

  private collectPart(turn: Turn, part: Part): void {
    if (part.type === "text") {
      if (part.ignored || part.synthetic) return
      // text-end 时 updatePart 携带完整文本；按 part.id 覆盖，幂等
      if (part.text) turn.textParts.set(part.id, part.text)
    }
  }

  private startTrackerTurn(userMessageID: string, sessionID: string, recipient: string): void {
    this.turns.set(userMessageID, {
      userMessageID,
      sessionID,
      recipient,
      assistantMessageIDs: new Set(),
      textParts: new Map(),
      manualReplyUsed: false,
      createdAt: Date.now(),
    })
  }

  private async reply(turn: Turn): Promise<void> {
    if (turn.manualReplyUsed) {
      console.log("[wechat] 本轮已通过 wechat_reply 手动回复，跳过自动文本回复")
      return
    }

    const texts = [...turn.textParts.values()].map((t) => t.trim()).filter(Boolean)
    if (texts.length === 0) {
      console.log("[wechat] 本轮无文本内容可回复")
      return
    }

    const fullText = texts.join("\n\n")
    const plain = markdownToText(fullText)
    try {
      await this.wechat.sendText(turn.recipient, plain)
      console.log(`[wechat] 自动回复已发送至 ${turn.recipient} (${plain.length} 字)`)
    } catch (err) {
      console.error(`[wechat] 自动回复失败:`, err)
    }
  }

  private pruneExpired(): void {
    const now = Date.now()
    for (const [id, turn] of this.turns) {
      // 只清理“从未开始生成”的孤儿轮次（注入被接受但始终没有助手消息）。
      // 已关联助手消息的轮次一定由 session.idle 回复，绝不在这里删除，避免误删刚完成的长响应。
      if (turn.assistantMessageIDs.size === 0 && now - turn.createdAt > TURN_TIMEOUT_MS) {
        console.warn(`[wechat] 轮次超时且未生成，丢弃: ${turn.recipient}`)
        this.turns.delete(id)
        this.inFlight.delete(turn.sessionID)
      }
    }
  }
}

type SharedState = {
  store: WeChatStore
  wechat: WeChatClient
  bridge: WeChatBridge
}

function generateMessageID(): string {
  return `wechat_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`
}

export const WeChatPlugin: Plugin = async (input) => {
  const { client } = input
  const g = globalThis as unknown as Record<string, unknown>

  if (!g[GLOBAL_KEY]) {
    // 同步标记“初始化中”，防止桌面端并发多次初始化时重复扫码登录
    g[GLOBAL_KEY] = { initializing: true }

    const store = new WeChatStore()
    const wechat = new WeChatClient(store)
    const bridge = new WeChatBridge(client, store, wechat)

    const initialized = await wechat.init()
    if (!initialized) {
      console.error("[wechat] 初始化失败，插件将不可用")
      g[GLOBAL_KEY] = { failed: true }
      return {}
    }

    wechat.onMessage(async (prompt, senderId, _contextToken, rawText) => {
      try {
        const reply = await handleCommand(rawText, {
          client,
          store,
          newSession: () => bridge.createSession(),
        })
        if (reply !== null) {
          console.log(`[wechat] 命令已处理: ${rawText.trim()}`)
          await wechat.sendText(senderId, reply)
          return
        }
        await bridge.injectMessage(prompt, senderId)
      } catch (err) {
        console.error(`[wechat] 处理消息失败:`, err)
      }
    })

    wechat.startPolling()
    g[GLOBAL_KEY] = { store, wechat, bridge }
    console.log("[wechat] 插件已初始化（全局单例，事件驱动自动回复）")
  } else {
    const state = g[GLOBAL_KEY] as SharedState & { initializing?: boolean; failed?: boolean }
    if (state.failed) {
      console.log("[wechat] 插件初始化曾失败，跳过")
      return {}
    }
    if (state.initializing) {
      console.log("[wechat] 插件正在初始化（扫码登录中），本次跳过")
      return {}
    }
    console.log("[wechat] 插件已存在单例，跳过重复初始化")
  }

  const state = g[GLOBAL_KEY] as SharedState & { initializing?: boolean; failed?: boolean }
  if (state.initializing || state.failed) return {}

  const { store, wechat, bridge } = state

  return {
    event: async ({ event }) => {
      try {
        await bridge.handleEvent(event)
      } catch (err) {
        console.error("[wechat] 事件处理异常:", err)
      }
    },

    tool: {
      wechat_reply: tool({
        description:
          "发送微信消息回复（可选）。通常你只需正常输出文本，系统会在回复完成后自动把它桥接回微信；仅在需要主动发送多条消息或绕过自动回复时使用此工具。内容用纯文本，无 markdown。",
        args: {
          sender_id: tool.schema
            .string()
            .describe("发送者ID (xxx@im.wechat格式)。群聊使用 group_id，私聊使用 sender_id"),
          text: tool.schema.string().describe("回复内容（纯文本，无markdown）"),
        },
        async execute(args) {
          try {
            const result = await wechat.sendText(args.sender_id, args.text)
            // 成功后才抑制自动回复；失败则回退到自动文本回复
            bridge.markManualReply(args.sender_id)
            return result
          } catch (err) {
            return `发送失败: ${err instanceof Error ? err.message : String(err)}`
          }
        },
      }),

      wechat_send_image: tool({
        description: "发送微信图片。当需要向微信发送图片时使用。",
        args: {
          sender_id: tool.schema.string().describe("发送者ID，同 wechat_reply"),
          file_path: tool.schema.string().describe("图片文件的绝对路径 (PNG, JPG等)"),
        },
        async execute(args) {
          try {
            const result = await wechat.sendImage(args.sender_id, args.file_path)
            return result
          } catch (err) {
            return `发送失败: ${err instanceof Error ? err.message : String(err)}`
          }
        },
      }),

      wechat_new_session: tool({
        description: "创建新的微信专用会话（用于清除对话历史）",
        args: {},
        async execute() {
          const id = await bridge.createSession()
          return `已创建新会话: ${id}`
        },
      }),
    },
  }
}

export default WeChatPlugin

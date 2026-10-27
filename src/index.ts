import { Plugin } from "@opencode/plugin"
import type { OpenCodeEvent } from "@opencode/client"
import { WeChatClient } from "./client.js"
import { WeChatStore } from "./store.js"
import { handleCommand } from "./commands.js"
import { markdownToText } from "./format.js"
import { info } from "./log.js"

const GLOBAL_KEY = "__opencode_wechat_shared__"
/** 轮次超时：从注入/最近一次文本产出起算，避免队列永久阻塞 */
const TURN_TIMEOUT_MS = 10 * 60_000
const RECONNECT_MIN_MS = 1_000
const RECONNECT_MAX_MS = 30_000
/** 用于兜住“delivered 事件先于 prompt() 返回”的竞态 */
const DELIVERY_TTL_MS = 2 * 60_000

type ActiveTurn = {
  sessionID: string
  recipient: string
  /** prompt() 返回的 inbox ID；prompt 尚未返回时为 null */
  inboxID: string | null
  /** 收到本轮的 session.inbox.delivered 后才开始收集文本/接受终态 */
  delivered: boolean
  /** key = `${assistantMessageID}:${ordinal}`，value = 完整文本 */
  parts: Map<string, string>
  manualReplyUsed: boolean
  startedAt: number
  lastActivityAt: number
  timer: ReturnType<typeof setTimeout> | null
}

type DeliveredInbox = { inboxID: string; at: number }

type QueuedMsg = { prompt: string; recipient: string }

type SharedState = {
  /** 始终指向最近一次 setup 的存活上下文（热重载后随之更新） */
  ctx: Plugin.Context
  store: WeChatStore
  wechat: WeChatClient
  bridge: WeChatBridge
  /** 引用计数：多个位置/多次初始化共享同一个微信客户端 */
  refs: number
  /** 卸载后阻止后台初始化继续启动轮询 */
  disposed: boolean
}

function getShared(): SharedState | undefined {
  const g = globalThis as unknown as Record<string, unknown>
  return g[GLOBAL_KEY] as SharedState | undefined
}

/**
 * 桥接器：把微信消息串行注入 OpenCode 会话，并在每轮执行完成后
 * 自动把助手输出的文本桥接回微信。事件驱动，兼容 CLI 与 Desktop。
 *
 * 轮次归属：只处理携带“本轮 inbox ID”的投递及其后的执行事件，
 * 同一会话里由桌面端触发的执行不会被误判成微信这一轮。
 */
class WeChatBridge {
  private active = new Map<string, ActiveTurn>()
  private queue = new Map<string, QueuedMsg[]>()
  private inFlight = new Set<string>()
  private processing = new Set<string>()
  private deliveries = new Map<string, DeliveredInbox[]>()
  private creating: Promise<string> | null = null
  private streams = 0
  private disposed = false

  constructor(
    private getClient: () => Plugin.Context,
    private store: WeChatStore,
    private wechat: WeChatClient,
  ) {}

  private get ctx(): Plugin.Context {
    return this.getClient()
  }

  /** 微信消息到达：入队或立即注入（同一会话同时只处理一条） */
  async injectMessage(prompt: string, recipient: string): Promise<void> {
    if (this.disposed) return
    const sessionID = await this.ensureSession()

    if (this.inFlight.has(sessionID)) {
      const q = this.queue.get(sessionID) ?? []
      q.push({ prompt, recipient })
      this.queue.set(sessionID, q)
      info(`[wechat] 会话繁忙，消息已排队 (等待中: ${q.length})`)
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

  /** 新建会话并持久化，同时丢弃旧会话的排队与在途状态；并发调用共享同一次创建 */
  async createSession(): Promise<string> {
    if (this.creating) return this.creating
    this.creating = this.doCreateSession()
    try {
      return await this.creating
    } finally {
      this.creating = null
    }
  }

  private async doCreateSession(): Promise<string> {
    const old = this.store.getSessionID()
    info("[wechat] 创建微信专用会话...")
    const model = this.store.getModel()
    const created = await this.ctx.session.create({
      title: "WeChat Bot",
      ...(model ? { model: { providerID: model.providerID, id: model.id } } : {}),
    })
    const sessionID = created.id
    this.store.setSessionID(sessionID)
    if (old) this.forgetSession(old)
    info(`[wechat] 会话已创建: ${sessionID}`)
    return sessionID
  }

  private forgetSession(sessionID: string): void {
    const turn = this.active.get(sessionID)
    if (turn) this.clearTimer(turn)
    this.queue.delete(sessionID)
    this.inFlight.delete(sessionID)
    this.active.delete(sessionID)
    this.deliveries.delete(sessionID)
  }

  private async startTurn(
    sessionID: string,
    recipient: string,
    prompt: string,
    retried = false,
  ): Promise<void> {
    if (this.disposed) return
    this.inFlight.add(sessionID)
    const now = Date.now()
    const turn: ActiveTurn = {
      sessionID,
      recipient,
      inboxID: null,
      delivered: false,
      parts: new Map(),
      manualReplyUsed: false,
      startedAt: now,
      lastActivityAt: now,
      timer: null,
    }
    this.active.set(sessionID, turn)
    this.armTimeout(turn)

    try {
      // V2 的 prompt 不再接受 model 参数，需要显式切换会话模型；
      // 模型失效时不阻断消息，沿用会话当前模型继续执行。
      const model = this.store.getModel()
      if (model) {
        try {
          await this.ctx.session.switchModel({
            sessionID,
            model: { providerID: model.providerID, id: model.id },
          })
        } catch (err) {
          console.warn(`[wechat] 切换模型失败，沿用会话当前模型: ${errorMessage(err)}`)
        }
      }

      const inbox = await this.ctx.session.prompt({
        sessionID,
        text: prompt,
        // queue：会话忙碌时保持队列顺序，而不是抢占或被丢弃
        delivery: "queue",
      })
      turn.inboxID = inbox.id
      // 竞态兜底：delivered 事件可能先于 prompt() 返回
      if (this.consumeDelivery(sessionID, inbox.id)) this.markDelivered(turn)
      if (this.disposed) return
      info(`[wechat] 消息已注入到会话 ${sessionID} (inbox=${inbox.id})，等待 AI 回复...`)
    } catch (err) {
      this.cancelTurn(turn)
      // 旧会话 ID 在服务端可能已不存在（如数据被清理），重建后重试一次
      if (!retried && isSessionMissing(err)) {
        console.warn("[wechat] 会话不存在，尝试重建会话后重试...")
        const fresh = await this.createSession()
        await this.startTurn(fresh, recipient, prompt, true)
        return
      }
      console.error(`[wechat] 注入消息失败:`, err)
      await this.sendNotice(recipient, `[OpenCode 注入失败] ${errorMessage(err)}`)
      await this.drainQueue(sessionID)
    }
  }

  /** wechat_reply 工具发送成功后调用，抑制本轮自动文本回复，避免重复 */
  markManualReply(sessionID: string): void {
    const turn = this.active.get(sessionID)
    if (turn) turn.manualReplyUsed = true
  }

  async handleEvent(event: OpenCodeEvent): Promise<void> {
    switch (event.type) {
      // prompt() 返回的 inbox 被服务端真正交付时，本轮才开始
      case "session.inbox.delivered": {
        const { sessionID, inboxID } = event.data
        this.rememberDelivery(sessionID, inboxID)
        const turn = this.active.get(sessionID)
        if (turn && turn.inboxID === inboxID) this.markDelivered(turn)
        return
      }

      // V2 没有 message.part.updated；每个文本块结束时携带完整文本
      case "session.text.ended": {
        const turn = this.active.get(event.data.sessionID)
        if (!turn || !turn.delivered) return
        turn.parts.set(`${event.data.assistantMessageID}:${event.data.ordinal}`, event.data.text)
        turn.lastActivityAt = Date.now()
        this.armTimeout(turn)
        return
      }

      // 一轮 agent loop 的终态事件；只认领已交付给本轮的 inbox
      case "session.execution.succeeded":
        await this.finishTurn(event.data.sessionID, "succeeded")
        return

      case "session.execution.failed":
        await this.finishTurn(event.data.sessionID, "failed", event.data.error)
        return

      case "session.execution.interrupted":
        await this.finishTurn(event.data.sessionID, "interrupted")
        return
    }
  }

  /** 事件流断开重连后调用：在途轮次的文本已不可恢复，清理并继续排队消息 */
  resetEventStream(): void {
    if (this.disposed) return
    const sessions = new Set<string>([...this.active.keys(), ...this.queue.keys()])
    const lost: ActiveTurn[] = []
    for (const turn of [...this.active.values()]) {
      if (turn.delivered) lost.push(turn)
      this.cancelTurn(turn)
    }
    this.processing.clear()
    this.deliveries.clear()
    console.warn(`[wechat] 事件流已重连，丢弃 ${lost.length} 个在途轮次`)
    for (const turn of lost) {
      void this.sendNotice(turn.recipient, "[OpenCode 连接中断] 本轮回复可能丢失，请重新发送消息。")
    }
    for (const sessionID of sessions) void this.drainQueue(sessionID)
  }

  beginStream(): void {
    this.streams++
  }

  /** 返回是否为最后一条存活的订阅；多订阅时单条断线不应影响在途轮次 */
  endStream(): boolean {
    this.streams = Math.max(0, this.streams - 1)
    return this.streams === 0
  }

  /** 卸载时清理定时器与状态，避免热重载后残留轮次继续回复 */
  dispose(): void {
    this.disposed = true
    for (const turn of this.active.values()) this.clearTimer(turn)
    this.active.clear()
    this.queue.clear()
    this.inFlight.clear()
    this.processing.clear()
    this.deliveries.clear()
  }

  private markDelivered(turn: ActiveTurn): void {
    if (turn.delivered) return
    turn.delivered = true
    turn.lastActivityAt = Date.now()
    this.armTimeout(turn)
  }

  private rememberDelivery(sessionID: string, inboxID: string): void {
    const now = Date.now()
    const list = (this.deliveries.get(sessionID) ?? []).filter((d) => now - d.at < DELIVERY_TTL_MS)
    list.push({ inboxID, at: now })
    if (list.length > 20) list.splice(0, list.length - 20)
    this.deliveries.set(sessionID, list)
  }

  /** 取出并移除一条已记录的同 ID 投递（用于 prompt() 返回前的竞态） */
  private consumeDelivery(sessionID: string, inboxID: string): boolean {
    const list = this.deliveries.get(sessionID)
    if (!list) return false
    const index = list.findIndex((d) => d.inboxID === inboxID)
    if (index < 0) return false
    list.splice(index, 1)
    return true
  }

  private armTimeout(turn: ActiveTurn): void {
    this.clearTimer(turn)
    if (this.disposed) return
    const timer = setTimeout(() => {
      turn.timer = null
      if (this.disposed || this.active.get(turn.sessionID) !== turn) return
      console.warn(
        `[wechat] 轮次超时（${turn.delivered ? "本轮未完成" : "消息未被调度"}），放弃并继续队列: ${turn.recipient}`,
      )
      this.cancelTurn(turn)
      void (async () => {
        await this.sendNotice(turn.recipient, "[OpenCode 超时] 本轮处理超时，已放弃。请重新发送消息。")
        await this.drainQueue(turn.sessionID)
      })()
    }, TURN_TIMEOUT_MS)
    timer.unref?.()
    turn.timer = timer
  }

  private clearTimer(turn: ActiveTurn): void {
    if (!turn.timer) return
    clearTimeout(turn.timer)
    turn.timer = null
  }

  private cancelTurn(turn: ActiveTurn): void {
    this.clearTimer(turn)
    if (this.active.get(turn.sessionID) === turn) this.active.delete(turn.sessionID)
    this.inFlight.delete(turn.sessionID)
  }

  private async finishTurn(
    sessionID: string,
    outcome: "succeeded" | "failed" | "interrupted",
    error?: unknown,
  ): Promise<void> {
    if (this.processing.has(sessionID)) return
    const turn = this.active.get(sessionID)
    if (!turn) return
    // 本轮尚未交付时，任何终态都属于同一会话里的其他执行（例如桌面端），不能认领
    if (!turn.delivered) return
    this.processing.add(sessionID)
    try {
      // 先同步删除再 await：确保并发的订阅实例拿不到该轮次，避免重复回复
      if (this.active.get(sessionID) === turn) this.active.delete(sessionID)
      this.clearTimer(turn)
      await this.replyTurn(turn, outcome, error)
    } finally {
      this.processing.delete(sessionID)
      this.inFlight.delete(sessionID)
      await this.drainQueue(sessionID)
    }
  }

  private async drainQueue(sessionID: string): Promise<void> {
    if (this.disposed) return
    // 若已有新一轮在途（例如并发 drain），不抢占
    if (this.inFlight.has(sessionID)) return
    const q = this.queue.get(sessionID)
    if (!q || q.length === 0) return
    const next = q.shift()!
    if (q.length === 0) this.queue.delete(sessionID)
    await this.startTurn(sessionID, next.recipient, next.prompt)
  }

  private async replyTurn(
    turn: ActiveTurn,
    outcome: "succeeded" | "failed" | "interrupted",
    error?: unknown,
  ): Promise<void> {
    if (outcome === "failed") {
      const message = errorMessage(error)
      console.error(`[wechat] 本轮执行失败: ${message}`)
      await this.sendNotice(turn.recipient, `[OpenCode 执行失败] ${message}`)
      return
    }

    if (outcome === "interrupted") {
      info("[wechat] 本轮执行被中断，跳过自动回复")
      return
    }

    if (turn.manualReplyUsed) {
      info("[wechat] 本轮已通过 wechat_reply 手动回复，跳过自动文本回复")
      return
    }

    const texts = [...turn.parts.values()].map((t) => t.trim()).filter(Boolean)
    if (texts.length === 0) {
      info("[wechat] 本轮无文本内容可回复")
      return
    }

    const fullText = texts.join("\n\n")
    const plain = markdownToText(fullText)
    try {
      await this.wechat.sendText(turn.recipient, plain)
      info(`[wechat] 自动回复已发送至 ${turn.recipient} (${plain.length} 字)`)
    } catch (err) {
      console.error(`[wechat] 自动回复失败:`, err)
    }
  }

  private async sendNotice(recipient: string, text: string): Promise<void> {
    try {
      await this.wechat.sendText(recipient, text)
    } catch (err) {
      console.error(`[wechat] 通知发送失败:`, err)
    }
  }
}

function isSessionMissing(err: unknown): boolean {
  const message = err instanceof Error ? `${err.name} ${err.message}` : String(err)
  return /sessionnotfound|\b404\b/i.test(message)
}

function errorMessage(error: unknown): string {
  if (error && typeof error === "object" && "message" in error) {
    const message = (error as { message?: unknown }).message
    if (typeof message === "string" && message) return message
  }
  return error instanceof Error ? error.message : String(error ?? "未知错误")
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * 确保全局单例存在并返回。首次调用时启动后台初始化（扫码登录可能耗时数分钟，
 * 不能阻塞插件加载）；后续调用只增加引用计数并刷新上下文。
 */
function ensureShared(ctx: Plugin.Context): SharedState {
  const g = globalThis as unknown as Record<string, unknown>
  const existing = g[GLOBAL_KEY] as SharedState | undefined
  if (existing && !existing.disposed) {
    existing.refs++
    existing.ctx = ctx
    info("[wechat] 插件已存在单例，跳过重复初始化")
    return existing
  }

  const store = new WeChatStore()
  const wechat = new WeChatClient(store)
  const state: SharedState = {
    ctx,
    store,
    wechat,
    bridge: undefined as unknown as WeChatBridge,
    refs: 1,
    disposed: false,
  }
  const bridge = new WeChatBridge(() => state.ctx, store, wechat)
  state.bridge = bridge

  void wechat
    .init()
    .then((ok) => {
      if (!ok) {
        console.error("[wechat] 微信初始化失败，插件保持未登录状态")
        return
      }
      // 初始化期间插件可能已被卸载（热重载），此时不能再启动轮询
      if (state.disposed) {
        console.warn("[wechat] 插件已卸载，取消微信初始化后的启动")
        return
      }
      wechat.onMessage(async (prompt, senderId, _contextToken, rawText) => {
        try {
          const reply = await handleCommand(rawText, {
            ctx: state.ctx,
            store,
            newSession: () => bridge.createSession(),
          })
          if (reply !== null) {
            info(`[wechat] 命令已处理: ${rawText.trim()}`)
            await wechat.sendText(senderId, reply)
            return
          }
        } catch (err) {
          console.error(`[wechat] 处理命令失败:`, err)
          await wechat.sendText(senderId, `[命令执行失败] ${errorMessage(err)}`).catch(() => {})
          return
        }

        try {
          await bridge.injectMessage(prompt, senderId)
        } catch (err) {
          console.error(`[wechat] 处理消息失败:`, err)
          await wechat.sendText(senderId, `[OpenCode 注入失败] ${errorMessage(err)}`).catch(() => {})
        }
      })
      wechat.startPolling()
      info("[wechat] 插件已初始化（全局单例，事件驱动自动回复）")
    })
    .catch((err) => {
      console.error("[wechat] 初始化异常:", err)
    })

  g[GLOBAL_KEY] = state
  return state
}

const WeChatPlugin = Plugin.define({
  id: "wechat",
  async setup(ctx) {
    const state = ensureShared(ctx)

    // 注册工具（V2 通过 tool.transform 注册，每次 setup 都会重新声明）
    await ctx.tool.transform((editor) => {
      editor.add({
        name: "wechat_reply",
        description:
          "发送微信消息回复（可选）。通常你只需正常输出文本，系统会在回复完成后自动把它桥接回微信；仅在需要主动发送多条消息或绕过自动回复时使用此工具。内容用纯文本，无 markdown。",
        input: {
          type: "object",
          properties: {
            sender_id: {
              type: "string",
              description: "发送者ID (xxx@im.wechat格式)。群聊使用 group_id，私聊使用 sender_id",
            },
            text: { type: "string", description: "回复内容（纯文本，无markdown）" },
          },
          required: ["sender_id", "text"],
          additionalProperties: false,
        },
        async execute(input, context) {
          const { sender_id, text } = input as { sender_id: string; text: string }
          try {
            const result = await state.wechat.sendText(sender_id, text)
            // 成功后才抑制自动回复；失败则回退到自动文本回复
            state.bridge.markManualReply(context.sessionID)
            return { content: result }
          } catch (err) {
            return { content: `发送失败: ${err instanceof Error ? err.message : String(err)}` }
          }
        },
      })

      editor.add({
        name: "wechat_send_image",
        description:
          "发送微信图片。仅支持本机已存在的图片文件（png/jpg/jpeg/gif/webp/bmp，单张不超过 10MB），不支持发送其他类型文件。",
        input: {
          type: "object",
          properties: {
            sender_id: { type: "string", description: "发送者ID，同 wechat_reply" },
            file_path: {
              type: "string",
              description: "图片文件的绝对路径（png/jpg/jpeg/gif/webp/bmp，单张不超过 10MB）",
            },
          },
          required: ["sender_id", "file_path"],
          additionalProperties: false,
        },
        async execute(input) {
          const { sender_id, file_path } = input as { sender_id: string; file_path: string }
          try {
            const result = await state.wechat.sendImage(sender_id, file_path)
            return { content: result }
          } catch (err) {
            return { content: `发送失败: ${err instanceof Error ? err.message : String(err)}` }
          }
        },
      })

      editor.add({
        name: "wechat_new_session",
        description: "创建新的微信专用会话（用于清除对话历史）",
        input: { type: "object", properties: {}, additionalProperties: false },
        async execute() {
          const id = await state.bridge.createSession()
          return { content: `已创建新会话: ${id}` }
        },
      })
    })

    // 订阅服务端事件流（V2 要求显式订阅）；断线后自动重连
    const controller = new AbortController()
    void (async () => {
      let delay = RECONNECT_MIN_MS
      while (!controller.signal.aborted) {
        const shared = getShared()
        if (!shared) {
          await sleep(delay)
          continue
        }
        shared.bridge.beginStream()
        let lastStream = false
        try {
          for await (const event of ctx.event.subscribe({ signal: controller.signal })) {
            delay = RECONNECT_MIN_MS
            const current = getShared()
            if (!current) continue
            try {
              await current.bridge.handleEvent(event)
            } catch (err) {
              console.error("[wechat] 事件处理异常:", err)
            }
          }
          if (controller.signal.aborted) break
          console.warn("[wechat] 事件流已结束，准备重连...")
        } catch (err) {
          if (controller.signal.aborted) break
          console.error("[wechat] 事件订阅中断:", err)
        } finally {
          lastStream = shared.bridge.endStream()
        }
        if (controller.signal.aborted) break
        // 还有别的订阅存活时，在途轮次仍可能收到事件，不能当作连接中断
        if (lastStream) shared.bridge.resetEventStream()
        await sleep(delay)
        delay = Math.min(delay * 2, RECONNECT_MAX_MS)
      }
    })()

    return () => {
      controller.abort()
      state.refs--
      if (state.refs <= 0) {
        state.disposed = true
        state.bridge.dispose()
        state.wechat.dispose()
        const g = globalThis as unknown as Record<string, unknown>
        if (g[GLOBAL_KEY] === state) delete g[GLOBAL_KEY]
        info("[wechat] 插件已卸载，事件订阅与微信轮询已停止")
      }
    }
  },
})

export { WeChatPlugin }
export default WeChatPlugin

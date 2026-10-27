import type { Plugin } from "@opencode/plugin"
import type { WeChatStore } from "./store.js"

export type CommandContext = {
  ctx: Plugin.Context
  store: WeChatStore
  /** 创建新会话并持久化，返回新会话 ID */
  newSession: () => Promise<string>
}

const HELP = [
  "可用命令：",
  "/help            显示本帮助",
  "/new             开启新会话（清空对话历史）",
  "/model           查看当前模型",
  "/model <p>/<m>   切换模型，例如 /model opencode/mimo-v2.5-free",
  "/model default   恢复跟随 OpenCode 默认模型",
  "/models          列出可用模型",
  "/status          查看当前会话与模型",
].join("\n")

/**
 * 处理微信侧的 slash 命令。返回要发回微信的文本；返回 null 表示不是命令，
 * 应按普通消息注入模型。
 */
export async function handleCommand(text: string, cc: CommandContext): Promise<string | null> {
  const trimmed = text.trim()
  if (!trimmed.startsWith("/")) return null

  const parts = trimmed.slice(1).split(/\s+/)
  const cmd = (parts.shift() ?? "").toLowerCase()
  const arg = parts.join(" ").trim()

  switch (cmd) {
    case "help":
      return HELP

    case "new": {
      const id = await cc.newSession()
      return `已开启新会话：${id}`
    }

    case "model":
      return arg ? await setModel(cc, arg) : describeModel(cc)

    case "models":
      return await listModels(cc)

    case "status": {
      const sessionID = cc.store.getSessionID()
      return [`会话: ${sessionID ?? "未创建（下条消息时创建）"}`, describeModel(cc)].join("\n")
    }

    default:
      return `未知命令：/${cmd}\n\n${HELP}`
  }
}

function describeModel(cc: CommandContext): string {
  const model = cc.store.getModel()
  return model
    ? `当前模型: ${model.providerID}/${model.id}`
    : "当前模型: 未指定，跟随 OpenCode 默认设置"
}

/** 把会话切换到指定模型；失败只记日志。返回是否成功（尚无会话时视为成功，下轮注入会带上模型） */
async function switchSessionModel(cc: CommandContext, providerID: string, id: string): Promise<boolean> {
  const sessionID = cc.store.getSessionID()
  if (!sessionID) return true
  try {
    await cc.ctx.session.switchModel({ sessionID, model: { providerID, id } })
    return true
  } catch (err) {
    console.warn(`[wechat] 切换会话模型失败（将在下一轮注入时重试）: ${err}`)
    return false
  }
}

async function setModel(cc: CommandContext, arg: string): Promise<string> {
  if (arg === "default" || arg === "reset") {
    cc.store.clearModel()
    // V2 没有“清除会话模型”的 API，显式切回默认模型，避免沿用旧模型
    let def: { providerID: string; id: string } | null = null
    try {
      const res = await cc.ctx.model.default()
      if (res.data) def = { providerID: res.data.providerID, id: res.data.id }
    } catch (err) {
      console.warn(`[wechat] 获取默认模型失败: ${err}`)
      return "已清除自定义模型，但获取默认模型失败；下条消息会跟随 OpenCode 默认设置"
    }

    if (!def) return "已恢复跟随 OpenCode 默认模型"

    const ok = await switchSessionModel(cc, def.providerID, def.id)
    return ok
      ? "已恢复跟随 OpenCode 默认模型"
      : "已清除自定义模型，但当前会话切换默认模型失败；下条消息时会重试"
  }

  const slash = arg.indexOf("/")
  if (slash <= 0 || slash === arg.length - 1) {
    return "格式：/model <provider>/<model>，例如 /model opencode/mimo-v2.5-free\n用 /models 查看可用模型"
  }

  const providerID = arg.slice(0, slash)
  const modelID = arg.slice(slash + 1)

  const { data: models } = await cc.ctx.model.list()
  const enabled = models.filter((m) => m.enabled)
  const providers = [...new Set(enabled.map((m) => m.providerID))]
  if (!providers.includes(providerID)) {
    return `未找到 provider: ${providerID}\n可用 provider: ${providers.join(", ") || "无"}`
  }
  const match = enabled.find(
    (m) => m.providerID === providerID && (m.id === modelID || m.modelID === modelID),
  )
  if (!match) {
    const available = enabled
      .filter((m) => m.providerID === providerID)
      .map((m) => m.id)
      .slice(0, 20)
      .join(", ")
    return `${providerID} 下没有模型 ${modelID}\n可用模型: ${available || "无"}`
  }

  cc.store.setModel({ providerID, id: match.id })
  const ok = await switchSessionModel(cc, match.providerID, match.id)
  return ok
    ? `已切换模型: ${providerID}/${match.id}`
    : `已保存模型: ${providerID}/${match.id}（当前会话切换失败，下条消息时会重试）`
}

async function listModels(cc: CommandContext): Promise<string> {
  const { data: models } = await cc.ctx.model.list()
  const enabled = models.filter((m) => m.enabled)
  if (enabled.length === 0) return "没有可用的模型，请检查 opencode 配置与登录状态"

  const groups = new Map<string, string[]>()
  for (const model of enabled) {
    const list = groups.get(model.providerID) ?? []
    list.push(model.id)
    groups.set(model.providerID, list)
  }

  const lines: string[] = []
  for (const [providerID, ids] of groups) {
    lines.push(`${providerID} (${ids.length})`)
    for (const id of ids.slice(0, 15)) {
      lines.push(`  ${providerID}/${id}`)
    }
    if (ids.length > 15) lines.push(`  ...其余 ${ids.length - 15} 个已省略`)
  }
  lines.push("", "切换：/model <provider>/<model>")
  return lines.join("\n")
}

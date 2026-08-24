import type { PluginInput } from "@opencode-ai/plugin"
import type { WeChatStore } from "./store.js"

export type CommandContext = {
  client: PluginInput["client"]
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
export async function handleCommand(text: string, ctx: CommandContext): Promise<string | null> {
  const trimmed = text.trim()
  if (!trimmed.startsWith("/")) return null

  const parts = trimmed.slice(1).split(/\s+/)
  const cmd = (parts.shift() ?? "").toLowerCase()
  const arg = parts.join(" ").trim()

  switch (cmd) {
    case "help":
      return HELP

    case "new": {
      const id = await ctx.newSession()
      return `已开启新会话：${id}`
    }

    case "model":
      return arg ? await setModel(ctx, arg) : describeModel(ctx)

    case "models":
      return await listModels(ctx)

    case "status": {
      const sessionID = ctx.store.getSessionID()
      return [`会话: ${sessionID ?? "未创建（下条消息时创建）"}`, describeModel(ctx)].join("\n")
    }

    default:
      return `未知命令：/${cmd}\n\n${HELP}`
  }
}

function describeModel(ctx: CommandContext): string {
  const model = ctx.store.getModel()
  return model
    ? `当前模型: ${model.providerID}/${model.modelID}`
    : "当前模型: 未指定，跟随 OpenCode 默认设置"
}

async function setModel(ctx: CommandContext, arg: string): Promise<string> {
  if (arg === "default" || arg === "reset") {
    ctx.store.clearModel()
    return "已恢复跟随 OpenCode 默认模型"
  }

  const slash = arg.indexOf("/")
  if (slash <= 0 || slash === arg.length - 1) {
    return "格式：/model <provider>/<model>，例如 /model opencode/mimo-v2.5-free\n用 /models 查看可用模型"
  }

  const providerID = arg.slice(0, slash)
  const modelID = arg.slice(slash + 1)

  const res = await ctx.client.config.providers()
  const providers = res.data?.providers ?? []
  const provider = providers.find((p) => p.id === providerID)
  if (!provider) {
    return `未找到 provider: ${providerID}\n可用 provider: ${providers.map((p) => p.id).join(", ") || "无"}`
  }
  if (!provider.models[modelID]) {
    const available = Object.keys(provider.models).slice(0, 20).join(", ")
    return `${providerID} 下没有模型 ${modelID}\n可用模型: ${available || "无"}`
  }

  ctx.store.setModel({ providerID, modelID })
  return `已切换模型: ${providerID}/${modelID}`
}

async function listModels(ctx: CommandContext): Promise<string> {
  const res = await ctx.client.config.providers()
  const providers = res.data?.providers ?? []
  if (providers.length === 0) return "没有可用的 provider，请检查 opencode 配置与登录状态"

  const lines: string[] = []
  for (const provider of providers) {
    const models = Object.keys(provider.models)
    lines.push(`${provider.id} (${models.length})`)
    for (const modelID of models.slice(0, 15)) {
      lines.push(`  ${provider.id}/${modelID}`)
    }
    if (models.length > 15) lines.push(`  ...其余 ${models.length - 15} 个已省略`)
  }
  lines.push("", "切换：/model <provider>/<model>")
  return lines.join("\n")
}

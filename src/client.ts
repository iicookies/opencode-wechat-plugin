import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import http from "node:http"
import { exec } from "node:child_process"
import QRCode from "qrcode"
import type { AccountData, WeChatMessage, GetUpdatesResponse } from "./types.js"

interface UploadUrlResponse {
  upload_url?: string
  media_id?: string
  ret?: number
  errmsg?: string
}
import { WeChatStore } from "./store.js"
import { parseMessage, formatForAI } from "./message.js"
import { info } from "./log.js"
import { MSG_TYPE_USER, MSG_TYPE_BOT, MSG_STATE_FINISH, MSG_ITEM_TEXT, MSG_ITEM_IMAGE } from "./types.js"

const ILINK_BASE = "https://ilinkai.weixin.qq.com"
const BOT_TYPE = "3"
const LONG_POLL_TIMEOUT_MS = 35_000
const POLL_RETRY_BASE_MS = 3_000
const POLL_RETRY_MAX_MS = 30_000
/** 关闭扫码页服务前的等待时间，需大于页面轮询间隔，否则页面看不到终态 */
const QR_PAGE_LINGER_MS = 2_500
/** 扫码相关请求的超时，避免网络挂起时登录流程永久卡住 */
const QR_REQUEST_TIMEOUT_MS = 15_000
/** 允许发送的图片类型；模型可指定任意路径，必须在本机先做白名单校验 */
const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp"])
const IMAGE_MAX_BYTES = 10 * 1024 * 1024

type QrPageStatus = { status: "wait" | "scaned" | "confirmed" | "expired" }

type QrStatusResponse = {
  status: "wait" | "scaned" | "confirmed" | "expired"
  bot_token?: string
  ilink_bot_id?: string
  baseurl?: string
  ilink_user_id?: string
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => {
    switch (c) {
      case "&":
        return "&amp;"
      case "<":
        return "&lt;"
      case ">":
        return "&gt;"
      case '"':
        return "&quot;"
      default:
        return "&#39;"
    }
  })
}

function isImageContent(buffer: Buffer, ext: string): boolean {
  const head = (start: number, length: number) => buffer.subarray(start, start + length).toString("latin1")
  switch (ext) {
    case ".png":
      return head(0, 8) === "\x89PNG\r\n\x1a\n"
    case ".jpg":
    case ".jpeg":
      return buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff
    case ".gif":
      return head(0, 6) === "GIF87a" || head(0, 6) === "GIF89a"
    case ".webp":
      return head(0, 4) === "RIFF" && head(8, 4) === "WEBP"
    case ".bmp":
      return head(0, 2) === "BM"
    default:
      return false
  }
}

/** 只读取通过白名单校验的图片，避免模型把任意本地文件（密钥、配置）当作图片外发 */
function readImageFile(filePath: string): Buffer {
  const ext = path.extname(filePath).toLowerCase()
  if (!IMAGE_EXTENSIONS.has(ext)) {
    throw new Error(`只允许发送图片文件（${[...IMAGE_EXTENSIONS].join(" ")}），当前文件: ${ext || "无扩展名"}`)
  }

  let stat: fs.Stats
  try {
    stat = fs.statSync(filePath)
  } catch {
    throw new Error(`图片文件不存在或无法访问: ${filePath}`)
  }
  if (!stat.isFile()) throw new Error(`不是普通文件: ${filePath}`)
  if (stat.size > IMAGE_MAX_BYTES) {
    throw new Error(`图片过大（${(stat.size / 1024 / 1024).toFixed(1)}MB），上限 ${IMAGE_MAX_BYTES / 1024 / 1024}MB`)
  }

  const buffer = fs.readFileSync(filePath)
  if (buffer.length > IMAGE_MAX_BYTES) {
    throw new Error(`图片过大（${(buffer.length / 1024 / 1024).toFixed(1)}MB），上限 ${IMAGE_MAX_BYTES / 1024 / 1024}MB`)
  }
  if (!isImageContent(buffer, ext)) {
    throw new Error("文件内容不是有效图片，已拒绝发送")
  }

  return buffer
}

export class WeChatClient {
  private account: AccountData | null = null
  private polling = false
  private pollAbort: AbortController | null = null
  private qrPageStop: (() => void) | null = null
  private disposed = false
  private onMessageCallback:
    | ((prompt: string, senderId: string, contextToken: string | null, rawText: string) => Promise<void>)
    | null = null

  constructor(private store: WeChatStore) {}

  async init(): Promise<boolean> {
    if (this.disposed) return false
    this.account = this.store.loadCredentials()
    if (this.account) {
      info(`[wechat] 使用已保存账号: ${this.account.accountId}`)
      return true
    }

    this.account = await this.qrLogin()
    if (this.disposed || !this.account) return false
    info(`[wechat] 使用已保存账号: ${this.account.accountId}`)
    return true
  }

  onMessage(
    callback: (prompt: string, senderId: string, contextToken: string | null, rawText: string) => Promise<void>,
  ): void {
    this.onMessageCallback = callback
  }

  startPolling(): void {
    if (this.polling || this.disposed) return
    this.polling = true
    void this.pollLoop()
  }

  stopPolling(): void {
    this.polling = false
    this.pollAbort?.abort()
    this.pollAbort = null
  }

  /** 插件卸载后彻底停用：中止长轮询、关闭扫码页、丢弃回调，避免热重载后重复消费消息 */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.stopPolling()
    this.qrPageStop?.()
    this.qrPageStop = null
    this.onMessageCallback = null
  }

  async sendText(to: string, text: string): Promise<string> {
    if (!this.account) throw new Error("未登录微信")

    const contextToken = this.store.getContext(to)
    if (!contextToken) {
      throw new Error(`无上下文token，无法回复 ${to}。请让用户发送新消息。`)
    }

    await this.apiCall("ilink/bot/sendmessage", {
      msg: {
        from_user_id: "",
        to_user_id: to,
        client_id: this.generateClientId(),
        message_type: MSG_TYPE_BOT,
        message_state: MSG_STATE_FINISH,
        item_list: [{ type: MSG_ITEM_TEXT, text_item: { text } }],
        context_token: contextToken,
      },
      base_info: { channel_version: "1.0.0" },
    })

    return "消息已发送"
  }

  async sendImage(to: string, filePath: string): Promise<string> {
    if (!this.account) throw new Error("未登录微信")

    const contextToken = this.store.getContext(to)
    if (!contextToken) {
      throw new Error(`无上下文token，无法回复 ${to}`)
    }

    const imageBuffer = readImageFile(filePath)
    const aesKey = crypto.randomBytes(16)
    const encrypted = this.encryptAesEcb(imageBuffer, aesKey)

    const uploadResp = (await this.apiCall("ilink/bot/getuploadurl", {
      to_user_id: to,
      context_token: contextToken,
      media_type: MSG_ITEM_IMAGE,
      content_length: encrypted.length,
      base_info: { channel_version: "1.0.0" },
    })) as UploadUrlResponse

    if (!uploadResp.upload_url || !uploadResp.media_id) {
      throw new Error(`获取上传URL失败: ${JSON.stringify(uploadResp)}`)
    }

    await fetch(uploadResp.upload_url, {
      method: "PUT",
      body: new Uint8Array(encrypted),
      headers: { "Content-Length": String(encrypted.length) },
      signal: AbortSignal.timeout(60_000),
    })

    await this.apiCall("ilink/bot/sendmessage", {
      msg: {
        from_user_id: "",
        to_user_id: to,
        client_id: this.generateClientId(),
        message_type: MSG_TYPE_BOT,
        message_state: MSG_STATE_FINISH,
        item_list: [
          {
            type: MSG_ITEM_IMAGE,
            image_item: {
              media_id: uploadResp.media_id,
              aes_key: aesKey.toString("base64"),
            },
          },
        ],
        context_token: contextToken,
      },
      base_info: { channel_version: "1.0.0" },
    })

    return "图片已发送"
  }

  private async pollLoop(): Promise<void> {
    let buf = this.store.getUpdatesBuf
    let failures = 0
    info("[wechat] 开始监听微信消息...")

    while (this.polling) {
      try {
        const resp = await this.getUpdates(buf)
        if (!this.polling) break

        if (resp.ret !== undefined && resp.ret !== 0) {
          console.error(`[wechat] getUpdates 错误: ret=${resp.ret} errmsg=${resp.errmsg ?? ""}`)
          await this.sleep(this.retryDelay(++failures))
          continue
        }

        failures = 0

        if (resp.get_updates_buf) {
          buf = resp.get_updates_buf
          this.store.getUpdatesBuf = buf
        }

        for (const msg of resp.msgs ?? []) {
          if (!this.polling) break
          if (msg.message_type !== MSG_TYPE_USER) continue

          const parsed = parseMessage(msg)
          if (!parsed) continue

          const contextKey = parsed.isGroup ? parsed.groupId! : parsed.senderId
          if (parsed.contextToken) {
            this.store.cacheContext(contextKey, parsed.contextToken)
            if (parsed.isGroup) {
              this.store.cacheContext(parsed.senderId, parsed.contextToken)
            }
          }

          const senderShort = parsed.senderName
          info(
            `[wechat] 收到${parsed.isGroup ? "群" : "私"}消息 [${parsed.type}]: ` +
              `from=${senderShort} ` +
              `"${parsed.content.slice(0, 60)}"`,
          )

          if (this.onMessageCallback) {
            const prompt = formatForAI(parsed)
            const rawText = parsed.type === "text" ? parsed.content : ""
            await this.onMessageCallback(prompt, contextKey, parsed.contextToken, rawText)
          }
        }
      } catch (err) {
        if (!this.polling) break
        console.error(`[wechat] 轮询异常: ${err}`)
        await this.sleep(this.retryDelay(++failures))
      }
    }
    info("[wechat] 已停止监听微信消息")
  }

  /** 断网时避免 3 秒紧密重试刷日志：指数退避到上限 */
  private retryDelay(failures: number): number {
    return Math.min(POLL_RETRY_BASE_MS * 2 ** Math.min(failures - 1, 4), POLL_RETRY_MAX_MS)
  }

  private async getUpdates(buf: string): Promise<GetUpdatesResponse> {
    const controller = new AbortController()
    this.pollAbort = controller
    try {
      const raw = await this.apiCall(
        "ilink/bot/getupdates",
        {
          get_updates_buf: buf,
          base_info: { channel_version: "1.0.0" },
        },
        LONG_POLL_TIMEOUT_MS,
        controller.signal,
      )
      return raw as GetUpdatesResponse
    } catch (err) {
      if (controller.signal.aborted) {
        return { ret: 0, msgs: [], get_updates_buf: buf }
      }
      throw err
    } finally {
      if (this.pollAbort === controller) this.pollAbort = null
    }
  }

  private async qrLogin(): Promise<AccountData | null> {
    if (this.disposed) return null
    info("[wechat] 正在获取微信登录二维码...")

    let qrResp: { qrcode: string; qrcode_img_content: string }
    try {
      qrResp = (await fetch(`${ILINK_BASE}/ilink/bot/get_bot_qrcode?bot_type=${encodeURIComponent(BOT_TYPE)}`, {
        signal: AbortSignal.timeout(QR_REQUEST_TIMEOUT_MS),
      }).then((r) => r.json())) as { qrcode: string; qrcode_img_content: string }
    } catch (err) {
      console.error(`[wechat] 获取登录二维码失败: ${err}`)
      return null
    }

    // 扫码页只读这个共享状态。get_qrcode_status 的 confirmed 只能被消费一次，
    // 页面与本循环各自直连该接口会互相抢占，导致本循环拿不到 confirmed。
    const shared: QrPageStatus = { status: "wait" }
    const qrPage = await this.startQrPage(qrResp, shared)
    if (this.disposed) {
      await this.closeQrPage(qrPage)
      return null
    }
    if (qrPage) {
      info(`[wechat] 扫码页面已打开: ${qrPage.url}`)
    } else {
      info("[wechat] 扫码页面启动失败，请复制以下链接到微信中打开:")
      info(qrResp.qrcode_img_content)
    }

    info("[wechat] 等待扫码...")
    const deadline = Date.now() + 480_000
    let scannedPrinted = false
    let statusErrors = 0

    while (!this.disposed && Date.now() < deadline) {
      let status: QrStatusResponse
      try {
        status = (await fetch(
          `${ILINK_BASE}/ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(qrResp.qrcode)}`,
          {
            headers: { "iLink-App-ClientVersion": "1" },
            signal: AbortSignal.timeout(QR_REQUEST_TIMEOUT_MS),
          },
        ).then((r) => r.json())) as QrStatusResponse
        statusErrors = 0
      } catch (err) {
        if (this.disposed) break
        if (statusErrors++ === 0) console.warn(`[wechat] 查询扫码状态失败，将自动重试: ${err}`)
        await this.sleep(1500)
        continue
      }

      if (this.disposed) break
      shared.status = status.status

      switch (status.status) {
        case "wait":
          break
        case "scaned":
          if (!scannedPrinted) {
            info("[wechat] 已扫码，请在微信中确认...")
            scannedPrinted = true
          }
          break
        case "expired":
          info("[wechat] 二维码已过期，请重新启动。")
          await this.closeQrPage(qrPage)
          return null
        case "confirmed": {
          if (!status.ilink_bot_id || !status.bot_token) {
            console.error("[wechat] 登录确认但未返回 bot 信息")
            shared.status = "expired"
            await this.closeQrPage(qrPage)
            return null
          }
          const account: AccountData = {
            token: status.bot_token,
            baseUrl: status.baseurl || ILINK_BASE,
            accountId: status.ilink_bot_id,
            userId: status.ilink_user_id,
            savedAt: new Date().toISOString(),
          }
          this.store.saveCredentials(account)
          info("[wechat] 微信连接成功！")
          await this.closeQrPage(qrPage)
          return account
        }
      }
      await this.sleep(1000)
    }

    if (this.disposed) {
      info("[wechat] 登录已取消")
      await this.closeQrPage(qrPage)
      return null
    }

    info("[wechat] 登录超时")
    shared.status = "expired"
    await this.closeQrPage(qrPage)
    return null
  }

  /** 留出一轮页面轮询的时间，让扫码页显示终态后再关闭本地服务 */
  private async closeQrPage(qrPage: { stop: () => void } | null): Promise<void> {
    if (!qrPage) return
    if (!this.disposed) await this.sleep(QR_PAGE_LINGER_MS)
    qrPage.stop()
    if (this.qrPageStop === qrPage.stop) this.qrPageStop = null
  }

  private async startQrPage(qrResp: { qrcode: string; qrcode_img_content: string }, shared: QrPageStatus) {
    try {
      const qrDataUrl = await QRCode.toDataURL(qrResp.qrcode_img_content, {
        width: 320,
        margin: 2,
      })
      const html = this.buildQrPageHtml(qrDataUrl, qrResp.qrcode_img_content)

      const server = http.createServer((req, res) => {
        const url = req.url ?? "/"

        if (url.startsWith("/status")) {
          res.setHeader("Content-Type", "application/json")
          res.end(JSON.stringify(shared))
          return
        }

        res.setHeader("Content-Type", "text/html; charset=utf-8")
        res.end(html)
      })

      await new Promise<void>((resolve, reject) => {
        server.once("error", reject)
        server.listen(0, "127.0.0.1", resolve)
      })

      const address = server.address()
      const port = typeof address === "object" && address ? address.port : 0
      const pageUrl = `http://127.0.0.1:${port}/`

      const stop = (): void => {
        try {
          server.closeAllConnections?.()
          server.close()
        } catch {}
      }
      this.qrPageStop = stop

      if (this.disposed) {
        stop()
        this.qrPageStop = null
        return null
      }

      this.openBrowser(pageUrl)

      return { url: pageUrl, stop }
    } catch (err) {
      console.error(`[wechat] 启动扫码页面失败: ${err}`)
      return null
    }
  }

  private openBrowser(url: string): void {
    try {
      const cmd =
        process.platform === "win32"
          ? `start "" "${url}"`
          : process.platform === "darwin"
            ? `open "${url}"`
            : `xdg-open "${url}"`
      exec(cmd, (err) => {
        if (err) console.warn(`[wechat] 打开浏览器失败: ${err.message}`)
      })
    } catch (err) {
      console.warn(`[wechat] 打开浏览器失败: ${err}`)
    }
  }

  private buildQrPageHtml(qrDataUrl: string, rawUrl: string): string {
    const safeUrl = escapeHtml(rawUrl)
    return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<title>微信登录 - OpenCode</title>
<style>
  body { font-family: system-ui, -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif; background: #f5f6f8; display: flex; align-items: center; justify-content: center; min-height: 100vh; margin: 0; }
  .card { background: #fff; border-radius: 16px; box-shadow: 0 8px 30px rgba(0,0,0,.12); padding: 40px 48px; text-align: center; max-width: 440px; width: 100%; box-sizing: border-box; }
  h1 { font-size: 20px; color: #1f2329; margin: 0 0 8px; }
  p.sub { color: #8f959e; font-size: 14px; margin: 0 0 20px; }
  img.qr { width: 260px; height: 260px; border: 1px solid #e8e8e8; border-radius: 12px; }
  #status { margin-top: 20px; font-size: 15px; font-weight: 600; color: #3370ff; }
  #status.scaned { color: #ff8800; }
  #status.success { color: #00b42a; }
  #status.error { color: #f53f3f; }
  .link { margin-top: 14px; font-size: 12px; color: #8f959e; word-break: break-all; }
</style>
</head>
<body>
  <div class="card">
    <h1>OpenCode 微信登录</h1>
    <p class="sub" id="sub">请使用微信「扫一扫」扫描以下二维码</p>
    <img class="qr" id="qr" src="${qrDataUrl}" alt="微信登录二维码">
    <div id="status" class="wait">等待扫码...</div>
    <div class="link" id="link">或复制链接到微信中打开：<br>${safeUrl}</div>
  </div>
<script>
  var done = false;
  var timer = null;
  function setStatus(text, cls) {
    var el = document.getElementById('status');
    el.textContent = text;
    el.className = cls || 'wait';
  }
  function finish(text, cls) {
    setStatus(text, cls);
    done = true;
    if (timer) clearInterval(timer);
    // 二维码已失效，隐藏掉避免误以为还需要再扫一次
    document.getElementById('qr').style.display = 'none';
    document.getElementById('link').style.display = 'none';
    document.getElementById('sub').style.display = 'none';
    // 非脚本打开的窗口通常无法被 close()，失败时靠上面的文案提示手动关闭
    setTimeout(function () { try { window.close(); } catch (e) {} }, 1000);
  }
  async function poll() {
    if (done) return;
    try {
      var res = await fetch('/status');
      var data = await res.json();
      if (data.status === 'wait') {
        setStatus('等待扫码...');
      } else if (data.status === 'scaned') {
        setStatus('已扫码，请在微信中确认登录', 'scaned');
      } else if (data.status === 'confirmed') {
        finish('登录成功！AI 助手已上线，可以关闭此页面了。', 'success');
      } else if (data.status === 'expired') {
        finish('二维码已过期，请重启 opencode 重新获取', 'error');
      }
    } catch (e) { }
  }
  poll();
  timer = setInterval(poll, 1500);
</script>
</body>
</html>`
  }

  private async apiCall(
    endpoint: string,
    body: object,
    timeoutMs = 15_000,
    externalSignal?: AbortSignal,
  ): Promise<object> {
    if (!this.account) throw new Error("未登录")

    const url = `${this.account.baseUrl}/${endpoint}`
    const bodyStr = JSON.stringify(body)

    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    const onExternalAbort = (): void => controller.abort()
    if (externalSignal?.aborted) {
      controller.abort()
    } else {
      externalSignal?.addEventListener("abort", onExternalAbort, { once: true })
    }

    try {
      const res = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          AuthorizationType: "ilink_bot_token",
          Authorization: `Bearer ${this.account.token}`,
          "X-WECHAT-UIN": this.randomWechatUin(),
          "Content-Length": String(Buffer.byteLength(bodyStr, "utf-8")),
        },
        body: bodyStr,
        signal: controller.signal,
      })

      const text = await res.text()
      if (!res.ok) throw new Error(`HTTP ${res.status}: ${text}`)
      return JSON.parse(text)
    } finally {
      clearTimeout(timer)
      externalSignal?.removeEventListener("abort", onExternalAbort)
    }
  }

  private generateClientId(): string {
    return `opencode-wechat:${Date.now()}-${crypto.randomBytes(4).toString("hex")}`
  }

  private randomWechatUin(): string {
    const uint32 = crypto.randomBytes(4).readUInt32BE(0)
    return Buffer.from(String(uint32), "utf-8").toString("base64")
  }

  private encryptAesEcb(data: Buffer, key: Buffer): Buffer {
    const cipher = crypto.createCipheriv("aes-128-ecb", key, null)
    cipher.setAutoPadding(true)
    return Buffer.concat([cipher.update(data), cipher.final()])
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((r) => setTimeout(r, ms))
  }
}

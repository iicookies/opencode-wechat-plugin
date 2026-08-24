#!/usr/bin/env node
/**
 * 清理插件本地状态，用于重新扫码绑定新的微信 ClawBot。
 *
 *   node scripts/reset.js              清理登录凭据（换绑微信）
 *   node scripts/reset.js --session    只清理 OpenCode 会话 ID（清空对话历史）
 *   node scripts/reset.js --all        全部清理
 *   node scripts/reset.js --dry-run    只打印将要删除的文件
 *   node scripts/reset.js --dir=<路径>  指定状态目录
 */
import fs from "node:fs"
import path from "node:path"

// 与 src/store.ts 的目录逻辑保持一致
const HOME = process.env.HOME || process.env.USERPROFILE
const DEFAULT_DIR = HOME ? path.join(HOME, ".opencode", "wechat") : null

const CREDENTIAL_FILES = ["account.json", "context.json", "sync_buf.txt"]
const SESSION_FILES = ["session.json"]

const argv = process.argv.slice(2)

if (argv.includes("-h") || argv.includes("--help")) {
  console.log(
    [
      "用法: node scripts/reset.js [选项]",
      "",
      "  (无参数)      删除 " + CREDENTIAL_FILES.join(" / ") + "，下次启动重新扫码绑定",
      "  --session     只删除 " + SESSION_FILES.join(" / ") + "，保留登录状态",
      "  --all         删除以上全部文件",
      "  --dry-run     只打印将要删除的文件，不实际删除",
      "  --dir=<路径>   指定状态目录（默认 ~/.opencode/wechat）",
    ].join("\n"),
  )
  process.exit(0)
}

const dirArg = argv.find((a) => a.startsWith("--dir="))
const dir = dirArg ? dirArg.slice("--dir=".length) : DEFAULT_DIR

if (!dir) {
  console.error("无法确定状态目录：HOME / USERPROFILE 均未设置，请用 --dir=<路径> 指定")
  process.exit(1)
}

const targets = argv.includes("--session")
  ? SESSION_FILES
  : argv.includes("--all")
    ? [...CREDENTIAL_FILES, ...SESSION_FILES]
    : CREDENTIAL_FILES

const dryRun = argv.includes("--dry-run")

console.log(`状态目录: ${dir}`)

let removed = 0
for (const name of targets) {
  const file = path.join(dir, name)
  if (!fs.existsSync(file)) {
    console.log(`  跳过   ${name}（不存在）`)
    continue
  }
  if (dryRun) {
    console.log(`  待删除 ${name}`)
    continue
  }
  fs.rmSync(file)
  removed++
  console.log(`  已删除 ${name}`)
}

if (dryRun) {
  console.log("\n--dry-run：未做任何修改")
} else if (removed > 0) {
  console.log(`\n已清理 ${removed} 个文件。请完全退出 OpenCode 后重启，插件会重新初始化。`)
} else {
  console.log("\n没有需要清理的文件。")
}

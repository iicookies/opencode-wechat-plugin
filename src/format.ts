/**
 * 将 Markdown 转换为适合微信阅读的纯文本。
 * 微信不渲染 Markdown，保留符号会让回复难以阅读，因此做轻量清洗。
 */
export function markdownToText(md: string): string {
  let text = md

  // 代码块：去掉围栏，保留内容
  text = text.replace(/```[^\n]*\n([\s\S]*?)```/g, "$1")

  // 行内代码：去掉反引号
  text = text.replace(/`([^`]+)`/g, "$1")

  // 图片：![alt](url) -> [图片: alt]
  text = text.replace(/!\[([^\]]*)\]\([^)]+\)/g, "[图片: $1]")

  // 链接：[text](url) -> text
  text = text.replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")

  // 粗体/斜体/删除线：去掉包裹符号
  text = text.replace(/(\*\*\*|___)(.+?)\1/g, "$2")
  text = text.replace(/(\*\*|__)(.+?)\1/g, "$2")
  text = text.replace(/(\*|_)(.+?)\1/g, "$2")
  text = text.replace(/~~(.+?)~~/g, "$1")

  // 标题：去掉 # 前缀
  text = text.replace(/^\s{0,3}#{1,6}\s+/gm, "")

  // 引用：去掉 > 前缀
  text = text.replace(/^\s{0,3}>\s?/gm, "")

  // 无序列表标记：- * + 改为 ·
  text = text.replace(/^(\s*)[-*+]\s+/gm, "$1· ")

  // 表格分隔行：|---|---| 整行删除
  text = text.replace(/^\s*\|?[\s:|-]+\|?\s*$/gm, "")
  // 表格单元格竖线：替换为空格
  text = text.replace(/\|/g, " ")

  // 水平线：---  ===  ***  删除
  text = text.replace(/^\s*([-*_])\1{2,}\s*$/gm, "")

  // 收敛 3 个以上连续换行为 2 个
  text = text.replace(/\n{3,}/g, "\n\n")

  return text.trim()
}

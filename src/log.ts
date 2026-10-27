/**
 * OpenCode 的插件宿主只把 stderr 转发到终端/日志，插件内的 console.log 会被丢弃，
 * 因此信息级日志也统一输出到 stderr。
 */
export function info(...args: unknown[]): void {
  console.error(...args)
}

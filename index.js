/**
 * V2 本地插件目录入口。
 * OpenCode V2 配置本地插件时路径必须指向目录，并加载目录下的 index 模块；
 * 这里转发到构建产物 dist/index.js。
 */
export { default, WeChatPlugin } from "./dist/index.js"

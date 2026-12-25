/**
 * 受管浏览器音频策略（v0.23.32 修复对齐）。
 *
 * 只有前台 Agent 会话里、当前正被用户看到的标签才允许播放声音；
 * 后台标签、已隐藏标签以及其他会话的页面一律静音，避免页面突然出声。
 */
export interface BrowserTabAudioContext {
  /** 该 session 是否占据前台呈现（用户当前正在查看的 Agent 会话）。 */
  isForegroundSession: boolean
  /** 该标签是否已挂载到原生 BrowserSlot 并处于可见状态。 */
  isPresented: boolean
}

/** 判断一个受管标签当前是否允许发出声音。 */
export function shouldBrowserTabEmitAudio(context: BrowserTabAudioContext): boolean {
  return context.isForegroundSession && context.isPresented
}

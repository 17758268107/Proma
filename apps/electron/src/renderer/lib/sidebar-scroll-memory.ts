/**
 * 侧栏会话树的滚动记忆（v0.23.62 历史条目被顶掉）
 *
 * 折叠态会整棵卸载展开态会话树：「打开文件预览时临时收起左侧会话列表」(v0.21.67)
 * 之后重新展开，用户刚点击的历史条目已经被顶出视口。这里在滚动时持续记录位置，
 * 树重新挂载后恢复。纯函数便于在没有 DOM 测试环境的情况下覆盖。
 */

/** 记录一次滚动位置；非数值、负数与 0 统一按 0 处理。 */
export function rememberSidebarScrollTop(scrollTop: number): number {
  return Number.isFinite(scrollTop) && scrollTop > 0 ? Math.round(scrollTop) : 0
}

/** 决定重新挂载后应恢复到的位置；没有有效记忆时返回 null，表示不干预。 */
export function resolveSidebarScrollRestore(memory: number | null): number | null {
  return memory !== null && memory > 0 ? memory : null
}

/**
 * 快捷键默认配置
 *
 * 定义所有快捷键的 ID、名称、描述、默认绑定和分类。
 * 这是快捷键系统的基础数据层，由 shortcut-registry 消费。
 */

// ===== 类型定义 =====

/** 快捷键分类 */
export type ShortcutCategory = 'app' | 'edit' | 'navigation' | 'global'

/** 快捷键定义（不可变，内置于代码） */
export interface ShortcutDefinition {
  /** 唯一标识（如 'open-settings'） */
  id: string
  /** 中文名称 */
  name: string
  /** 中文描述 */
  description: string
  /** macOS 默认快捷键（如 'Cmd+,'） */
  defaultMac: string
  /** Windows 默认快捷键（如 'Ctrl+,'） */
  defaultWin: string
  /** 分类 */
  category: ShortcutCategory
  /** 是否为全局快捷键（由主进程 globalShortcut 注册） */
  global?: boolean
  /** 全局注册不可用时，是否仍保留应用内 keydown 回退 */
  localFallback?: boolean
  /** 是否为只读（仅展示，不可自定义） */
  readonly?: boolean
}

/**
 * 用户自定义快捷键覆盖（持久化到 settings.json）
 *
 * 类型在 `types/settings.ts` 中定义，此处转发以便渲染层就近使用。
 */
export type { ShortcutOverrides } from '../../types/settings'

// ===== 分类标签 =====

export const SHORTCUT_CATEGORY_LABELS: Record<ShortcutCategory, string> = {
  app: '应用',
  edit: '编辑',
  navigation: '导航',
  global: '全局',
}

// ===== 默认快捷键列表 =====

export const DEFAULT_SHORTCUTS: ShortcutDefinition[] = [
  // 应用级
  {
    id: 'open-settings',
    name: '打开设置',
    description: '打开应用设置面板',
    defaultMac: 'Cmd+,',
    defaultWin: 'Ctrl+,',
    category: 'app',
  },
  {
    id: 'new-session',
    name: '新建任务',
    description: '创建 Agent 会话（Chat 模式已退役，主入口统一为 Agent）',
    defaultMac: 'Cmd+N',
    defaultWin: 'Ctrl+N',
    category: 'app',
  },
  {
    id: 'new-window-session',
    name: '在新窗口创建任务',
    description: '创建 Agent 会话并拆出为独立窗口（v0.23.0 多窗口拆分）',
    defaultMac: 'Cmd+Shift+N',
    defaultWin: 'Ctrl+Shift+N',
    category: 'app',
  },
  {
    id: 'toggle-sidebar',
    name: '切换侧边栏',
    description: '显示或隐藏左侧边栏',
    defaultMac: 'Cmd+B',
    defaultWin: 'Ctrl+Shift+E',
    category: 'app',
  },
  {
    // v0.22.0 清单全局快速捕获：任意视图唤起捕获面板，回车即写入目标清单。
    // macOS 上 Cmd+Shift+T 是浏览器「重新打开关闭的窗口」习惯键；Proma 主进程菜单未占用该组合，可安全绑定。
    id: 'open-quick-capture',
    name: '快速捕获清单条目',
    description: '在任意视图唤起捕获面板，选择清单后回车写入 Todo（支持连续捕获）',
    defaultMac: 'Cmd+Shift+T',
    defaultWin: 'Ctrl+Shift+T',
    category: 'app',
  },
  // 分轴字号：纯 Cmd/Ctrl 只调字号，按当前焦点区域落在正文 / 代码 / 终端三轴之一。
  // 由渲染层专用 keydown 监听处理（见 components/shortcuts/GlobalShortcuts.tsx），展示但不可自定义。
  {
    id: 'font-size-increase',
    name: '放大字号',
    description: '放大当前焦点区域的字号：输入与正文调正文字号，代码块调代码字号，终端调终端字号',
    defaultMac: 'Cmd+Plus',
    defaultWin: 'Ctrl+Plus',
    category: 'app',
    readonly: true,
  },
  {
    id: 'font-size-decrease',
    name: '缩小字号',
    description: '缩小当前焦点区域的字号，轴向判定与放大一致',
    defaultMac: 'Cmd+Minus',
    defaultWin: 'Ctrl+Minus',
    category: 'app',
    readonly: true,
  },
  // 整窗缩放：v0.22.97 起从纯 Cmd/Ctrl 让位给分轴字号，改为 Cmd/Ctrl+Shift 组合。
  // 由 Electron 原生菜单角色处理，展示但不允许在应用内修改。
  {
    id: 'zoom-in',
    name: '放大界面',
    description: '提高 Proma 整个窗口的缩放比例（不影响分轴字号）',
    defaultMac: 'Cmd+Shift+Plus',
    defaultWin: 'Ctrl+Shift+Plus',
    category: 'app',
    readonly: true,
  },
  {
    id: 'zoom-out',
    name: '缩小界面',
    description: '降低 Proma 整个窗口的缩放比例（不影响分轴字号）',
    defaultMac: 'Cmd+Shift+Minus',
    defaultWin: 'Ctrl+Shift+Minus',
    category: 'app',
    readonly: true,
  },
  {
    id: 'reset-zoom',
    name: '重置界面缩放',
    description: '恢复 Proma 整个窗口的默认缩放比例',
    defaultMac: 'Cmd+Shift+0',
    defaultWin: 'Ctrl+Shift+0',
    category: 'app',
    readonly: true,
  },
  {
    id: 'global-search',
    name: '全局搜索',
    description: '搜索对话和会话',
    defaultMac: 'Cmd+Shift+F',
    defaultWin: 'Ctrl+Shift+F',
    category: 'navigation',
  },
  {
    id: 'file-find',
    name: '查找',
    description: '在对话中搜索消息，或在文件预览/Diff 面板中查找文件内容',
    defaultMac: 'Cmd+F',
    defaultWin: 'Ctrl+F',
    category: 'navigation',
  },
  {
    id: 'focus-input',
    name: '聚焦输入框',
    description: '快速跳转到输入框',
    defaultMac: 'Cmd+L',
    defaultWin: 'Ctrl+L',
    category: 'navigation',
  },

  // 编辑级（输入框格式化 — macOS 上 Cmd+B 被切换侧边栏占用，改用 Ctrl+B；Windows 上 Ctrl+B 直接加粗）
  {
    id: 'editor-bold',
    name: '加粗 / 取消加粗',
    description: '输入框中切换文字加粗',
    defaultMac: 'Ctrl+B',
    defaultWin: 'Ctrl+B',
    category: 'edit',
    readonly: true,
  },
  {
    id: 'editor-strikethrough',
    name: '删除线 / 取消删除线',
    description: '输入框中切换文字删除线',
    defaultMac: 'Ctrl+S',
    defaultWin: '',
    category: 'edit',
    readonly: true,
  },

  // 编辑级
  {
    id: 'clear-context',
    name: '清除上下文',
    description: '清除当前对话的上下文',
    defaultMac: 'Cmd+K',
    defaultWin: 'Ctrl+K',
    category: 'edit',
  },
  {
    id: 'stop-generation',
    name: '停止 Agent',
    description: '中断当前 AI 响应',
    defaultMac: 'Cmd+Shift+Backspace',
    defaultWin: 'Ctrl+Shift+Backspace',
    category: 'edit',
  },
  {
    id: 'close-tab',
    name: '关闭当前标签',
    description: '关闭当前 Chat 标签页，或 Agent 右侧组件、预览、浏览器和终端标签',
    defaultMac: 'Cmd+W',
    defaultWin: 'Ctrl+W',
    category: 'app',
  },
  {
    id: 'toggle-preview-panel',
    name: '切换预览面板',
    description: '显示或隐藏内联 Diff/文件预览面板',
    defaultMac: 'Cmd+\\',
    defaultWin: 'Ctrl+\\',
    category: 'navigation',
  },
  {
    id: 'toggle-right-panel',
    name: '切换文件面板',
    description: '显示或隐藏右侧文件面板',
    defaultMac: 'Cmd+Shift+B',
    defaultWin: 'Ctrl+Shift+B',
    category: 'app',
  },

  // 全局快捷键（由主进程 globalShortcut 注册，应用外也生效）
  {
    id: 'quick-task',
    name: '快速任务',
    description: '唤起浮动快速任务输入窗口',
    defaultMac: 'Alt+Space',
    defaultWin: 'Alt+Space',
    category: 'global',
    global: true,
  },
  {
    id: 'show-main-window',
    name: '显示主窗口',
    description: '显示并聚焦 Proma 主窗口',
    defaultMac: 'Cmd+Shift+P',
    defaultWin: 'Ctrl+Shift+P',
    category: 'global',
    global: true,
  },
  {
    id: 'voice-dictation',
    name: '语音输入',
    description: '唤起豆包流式语音输入浮窗',
    defaultMac: 'Ctrl+`',
    defaultWin: 'Ctrl+`',
    category: 'global',
    global: true,
  },
]

/** 按 ID 索引的快捷键 Map（用于快速查找） */
export const SHORTCUT_MAP = new Map(
  DEFAULT_SHORTCUTS.map((s) => [s.id, s]),
)

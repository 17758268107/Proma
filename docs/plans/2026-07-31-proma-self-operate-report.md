# Proma 自操作（v0.22.80 对齐）实现报告

**目标：** 让 Agent 通过 Proma 内部调试通道观察和操作 Proma 自身界面（当前视图、面板、侧栏、窗口尺寸、展示类设置），并可切换视图/面板、修改白名单内的主题与字号；不依赖任何第三方桌面控制，也不涉及 OS 级键鼠注入或截屏。

**提交：** 本文件所在的功能提交（`feat(self-operate): Agent 通过内部通道观察与操作 Proma 自身界面（v0.22.80 对齐）`，即 `git log -1` 的 HEAD；提交内容无法自指其哈希，故不在此写死）。
**版本：** apps/electron 0.23.129 → **0.23.130**；packages/shared 0.1.89 → **0.1.90**；packages/ui 未改动。

---

## 1. 架构

```
Agent 工具 proma_self_operate（utility agent-runtime 仅代理，execute 实际跑在主进程）
        │  扁平入参 → resolvePromaSelfOperateToolInput（shared 纯函数校验）
        ▼
executeSelfOperateTool（main/lib/proma-self-operate-service.ts）
        │  1) 校验动作/白名单  2) 读开关  3) 找主窗口  4) 下发请求 + pending map + 3s 超时
        ▼
webContents.send('proma-self-operate:request')
        ▼
preload（promaSelfOperate.onRequest / respond / register）
        ▼
usePromaSelfOperate（AppShell 挂载；仅在开关打开时订阅，卸载时注销）
        ▼
handlePromaSelfOperateRequest（renderer/lib/proma-self-operate-handlers.ts）
        │  二次校验（纵深防御）→ 读 Jotai 状态 / 写既有 atom / 走 updateSettings
        ▼
ipcMain.handle('proma-self-operate:respond') → respondSelfOperate 按 id 唤醒 pending
        ▼
工具以 jsonToolResult 返回结构化结果（含操作后的 appState/settings 复核快照）
```

失败路径（未启用、无窗口、渲染未订阅、下发抛错、超时）一律转成 `{ ok: false, text }`，不抛未捕获异常、不留下悬挂请求。

## 2. 契约（packages/shared/src/types/proma-self-operate.ts）

- 通道：`proma-self-operate:request`（主→渲染）、`proma-self-operate:respond`（渲染→主）、`proma-self-operate:register`（渲染→主，订阅就绪登记）。
- 超时上限：`PROMA_SELF_OPERATE_TIMEOUT_MS = 3000`。
- 动作（discriminated union）：
  - observe：`get_app_state`、`get_settings`、`list_available_actions`
  - operate：`switch_view`（view + 可选 settingsTab + 可选 panel）、`set_setting`（key + value，按 key 再细分取值类型）
- 响应 `data` 为具体联合类型（`PromaSelfOperateAppState` / `PromaSelfOperateSettingsSnapshot` / `PromaSelfOperateActionCatalog` / `PromaSelfOperateMutationResult`），不使用 `unknown` 兜底。

## 3. 设置读写白名单

- 可读（`PROMA_SELF_OPERATE_READABLE_SETTING_KEYS`）：`themeMode`、`themeStyle`、`markdownFontSize`、`codeFontSize`、`terminalFontSize`、`selfOperateEnabled`。
- 可写（`PROMA_SELF_OPERATE_WRITABLE_SETTING_KEYS`）：前五项，全部为纯展示类设置。
- 明确不可写：任何渠道/模型（`agentChannelId`、`agentModelId`）、凭据、语音听写、工作区与 Tab 状态（`agentWorkspaceId`、`tabState`、`mainWindowState`）、生产力开关、归档策略，以及 **`promaSelfOperate` 开关本身**（Agent 不能自行提权）。
- 校验函数集中在共享层，主进程与渲染进程各自调用，形成纵深防御。

## 4. 门控方案

Pi runtime 每轮 run 都会重建内置工具集（`agent-orchestrator.ts` → `buildPiBuiltinTools`），因此采用**注册时门控**：`ctx.selfOperateEnabled === false` 时 `buildPromaSelfOperateTools` 返回空数组，工具完全不出现在 Agent 视野中。同时保留**执行入口二次拒绝**：`executeSelfOperateTool` 与渲染层 handler 都会再查一次开关，返回 `PROMA_SELF_OPERATE_NOT_ENABLED_ERROR`，防止工具集缓存或时序竞态导致的越权调用。

## 5. 复用而非新建的交互路径

- 视图/面板：`activeViewAtom`、`settingsOpenAtom` + `settingsTabAtom`、`agentSkillsTabAtom`、`planningTabAtom`、`openWorkspaceComponentAtom`、`agentDiffPanelTabAtom`。
- 设置：`themeModeAtom` + `updateThemeMode`、`themeStyleAtom` + `updateThemeStyle`、三轴字号 `setFontSizeValue(axis, size)`（内部已负责写 DOM 与经 `window.electronAPI.updateSettings` 持久化）。
- 未新增运行时依赖，未绕过组件操作 DOM，未引入任何 island 相关代码。

## 6. 设置项与 UI

- `AppSettings.promaSelfOperate?: { enabled: boolean }`，默认 **false**；`normalizePromaSelfOperateSettings` 仅接受 `enabled === true`，其余一律回落默认。
- `settings-service.ts` 在默认值、读取、`updateSettings` 三处按既有 sanitize 模式补齐。
- 「通用设置」卡片末尾新增中文开关「Proma 自操作」，副标题说明用途与风险；写入失败时回滚 UI 状态。

## 7. 测试与验证

| 项目 | 结果 |
|---|---|
| `bun x tsc --noEmit -p apps/electron` | 0 错误 |
| `bun run typecheck`（全仓 6 个包） | 全部 exit 0 |
| `bun test` | **1088 pass / 0 fail**（142 文件；基线 1052/139，新增 36 用例 3 文件） |
| `build:main` / `build:renderer` / `build:preload` / `build:agent-runtime` | 全部 exit 0 |

新增用例（中文 BDD）：
- `packages/shared/src/types/proma-self-operate.test.ts`（15）：合法 observe、合法 operate 白名单键、非法键被拒、取值越界被拒、未知动作/畸形输入被拒、扁平入参解析、能力清单、通道与超时常量。
- `apps/electron/src/main/lib/proma-self-operate-service.test.ts`（10）：超时返回明确错误、回包按 id 关联、迟到回包丢弃、下发异常转失败回包、主动放弃全部等待、订阅登记、非法动作/未启用/无窗口三条门控路径。
- `apps/electron/src/renderer/lib/proma-self-operate-handlers.test.ts`（11）：三类 observe、两类 switch_view、两类 set_setting、非法键与畸形动作二次拒绝、未启用拒绝、快照直读。

## 8. 取舍与已知限制

- **`get_app_state.activeView` 在设置面板打开时返回 `settings`**：设置以覆盖层形式呈现，报告「用户实际看到的视图」比报告被覆盖的底层视图更有用；`settingsOpen` 字段同时保留原始信息。
- **主窗口选择**：只面向 `getMainWindow()` 返回的主窗口。独立拆出的会话窗口不在本条目范围内（官方描述未区分，主窗口是最小可用口径）。
- **`window.electronAPI` 在渲染层为全局单例**：若主窗口尚未加载完成，`register` 通道不会提前置位，此时 Agent 调用会命中「渲染进程未就绪」错误而非挂死。
- **设置写入沿用 `settings-service` 既有的 `writeFileSync` 路径**：未顺手重构为 `safe-file` 原子写（属既有实现，超出本条目范围）。
- 未做真机 GUI 验证（禁止启动桌面应用），端到端以单测串通 + 构建产物校验为凭。

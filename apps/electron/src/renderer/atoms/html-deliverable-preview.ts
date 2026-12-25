import { atom } from 'jotai'

/**
 * 已授权网页包的 HTML 交付卡预览 URL（v0.25.0 对齐）。
 *
 * key = `${sessionId}::${filePath}`，value = 主进程注册的 proma-file URL。
 * 用户点击「授权网页包」后才写入；授权态仅保留在当前应用运行期。
 */
export const htmlDeliverablePreviewMapAtom = atom<Map<string, string>>(new Map())

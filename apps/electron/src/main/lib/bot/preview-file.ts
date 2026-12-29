/**
 * 预览文件字节读取（Stage D 强行移植 · D7 周边）
 *
 * 官方 slice：`src/main/lib/bot/preview-file.ts`（stageD 有切片，逐行移植）。
 * 读**文件字节**（非文本）：缩略图 / PDF / 图片走本地 proma-file:// 协议、
 * HTML 离线包交给打包解析。安全语义全量保留：
 * - `O_NOFOLLOW` 打开 + fstat 前后双签（读中换文件即抛错）；
 * - `nlink !== 1n` 拒绝硬链接条目；
 * - `expected` 键比对（先 packageSignature 拿键、再 readPreviewFile 传回）。
 * main-bot-service.ts L359 的 `readPreviewFile` TODO 注入位（D8）：
 * 装配时传 `(botId, item) => readPreviewFile(library.itemPath(botId, item), ...)`。
 */

import { constants, fstatSync, lstatSync, openSync, readSync, closeSync } from 'node:fs'
import { MIB, previewLimits } from './bot-preview-format'

/** 缩略图字节预算（官方 slice L34 `THUMBNAIL_BYTES = 512 * 1024`）。 */
export const THUMBNAIL_BYTES = 512 * 1024

/** fstat/lstat 的 bigint 形状（node:fs Stats 的 bigint 变体子集）。 */
interface BigIntStatLike {
  isFile(): boolean
  nlink: bigint
  dev: bigint
  ino: bigint
  ctimeNs: bigint
  mtimeNs: bigint
  size: bigint
}

/** 文件指纹 + 可用性校验（官方 signature，错误文案逐字保留）。 */
function signature(stat: BigIntStatLike, limit: number): string {
  if (!stat.isFile() || stat.nlink !== 1n) throw new Error('文件不可用。')
  if (stat.size > BigInt(limit)) throw new Error(`文件超过 ${limit / MIB} MiB 预览上限，请下载原件。`)
  return [stat.dev, stat.ino, stat.ctimeNs, stat.mtimeNs, stat.size].join(':')
}

/** 离线包内容键（lstat + package 上限；先取键再读取时传回 expected）。 */
export function packageSignature(path: string): string {
  return signature(lstatSync(path, { bigint: true }), previewLimits.package)
}

/**
 * 无跟随链接地读取条目字节（官方 readPreviewFile 全量移植）。
 * @param limit     字节上限
 * @param thumbnail true 时最多读 THUMBNAIL_BYTES 前缀
 * @param expected  调用方此前拿到的指纹；不一致抛"文件已变化"
 */
export function readPreviewFile(path: string, limit: number, thumbnail = false, expected?: string): Buffer {
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    const stat = fstatSync(fd, { bigint: true }) as unknown as BigIntStatLike
    const key = signature(stat, limit)
    if (expected && expected !== key) throw new Error('文件已变化，请重新打开。')
    const data = Buffer.allocUnsafe(Math.min(Number(stat.size), thumbnail ? THUMBNAIL_BYTES : limit))
    for (let offset = 0; offset < data.length; ) {
      const count = readSync(fd, data, offset, data.length - offset, offset)
      if (!count) throw new Error('文件已变化，请重新打开。')
      offset += count
    }
    if (signature(fstatSync(fd, { bigint: true }) as unknown as BigIntStatLike, limit) !== key) throw new Error('文件已变化，请重新打开。')
    return data
  } finally {
    closeSync(fd)
  }
}

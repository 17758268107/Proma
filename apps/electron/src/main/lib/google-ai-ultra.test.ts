import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import * as os from 'node:os'
import { join } from 'node:path'
import type { GoogleAiUltraOAuthCredentials } from '@proma/shared'
import { applyPromaSharedPatch } from '../../../scripts/apply-proma-shared-patch'

// 确保单测直接运行时 node_modules 中的 @proma/shared 已同步补丁。
applyPromaSharedPatch()
const {
  isGoogleAiUltraCredentialExpired,
  parseGoogleAiUltraCredentials,
  serializeGoogleAiUltraCredentials,
} = await import('@proma/shared')

type ChannelManagerModule = typeof import('./channel-manager')

let channelManager: ChannelManagerModule
let tempHome: string
const originalHome = process.env.HOME
const originalUserProfile = process.env.USERPROFILE
const originalPromaDev = process.env.PROMA_DEV
const refreshMock = mock(async (credentials: GoogleAiUltraOAuthCredentials): Promise<GoogleAiUltraOAuthCredentials> => ({
  ...credentials,
  access: `refreshed-access-${Date.now()}`,
  expires: Date.now() + 3_600_000,
  dpopNonce: 'nonce-after-refresh',
}))

mock.module('electron', () => ({
  app: {
    isPackaged: true,
    getPath: () => join(process.env.HOME ?? tempHome, 'Library', 'Application Support'),
  },
  safeStorage: {
    isEncryptionAvailable: () => false,
    encryptString: (value: string) => Buffer.from(value),
    decryptString: (value: Buffer) => value.toString('utf-8'),
  },
  shell: {
    openExternal: async () => undefined,
  },
  ipcMain: {
    on: () => undefined,
    removeListener: () => undefined,
  },
}))

mock.module('node:os', () => ({
  ...os,
  homedir: () => tempHome,
}))

mock.module('./google-ai-ultra-oauth-service', () => ({
  refreshGoogleAiUltraOAuth: refreshMock,
  resolveGoogleAiUltraClientConfig: () => ({ clientId: 'test-client-id', clientSecret: 'test-client-secret' }),
  loginGoogleAiUltraOAuth: async () => null,
  cancelGoogleAiUltraOAuthLogin: () => undefined,
}))

function writeChannels(channels: unknown[]): void {
  const configDir = join(tempHome, '.proma')
  mkdirSync(configDir, { recursive: true })
  writeFileSync(
    join(configDir, 'channels.json'),
    JSON.stringify({ version: 2, channels }),
    'utf-8',
  )
}

async function readStoredChannelApiKey(channelId: string): Promise<string> {
  return channelManager.decryptApiKey(channelId)
}

const sampleDpopKey = { kty: 'EC', crv: 'P-256', x: 'x-value', y: 'y-value', d: 'd-value' }

const baseCredentials: GoogleAiUltraOAuthCredentials = {
  access: 'initial-access-token',
  refresh: 'initial-refresh-token',
  expires: Date.now() + 3_600_000,
  dpopKey: sampleDpopKey,
  dpopNonce: 'initial-nonce',
}

beforeAll(async () => {
  tempHome = mkdtempSync(join(os.tmpdir(), 'proma-google-ai-ultra-test-'))
  process.env.HOME = tempHome
  process.env.USERPROFILE = tempHome
  process.env.PROMA_DEV = '0'
  channelManager = await import('./channel-manager')
})

beforeEach(() => {
  refreshMock.mockClear()
  rmSync(join(tempHome, '.proma'), { recursive: true, force: true })
})

afterAll(() => {
  if (originalHome === undefined) delete process.env.HOME
  else process.env.HOME = originalHome
  if (originalUserProfile === undefined) delete process.env.USERPROFILE
  else process.env.USERPROFILE = originalUserProfile
  if (originalPromaDev === undefined) delete process.env.PROMA_DEV
  else process.env.PROMA_DEV = originalPromaDev
  rmSync(tempHome, { recursive: true, force: true })
})

describe('Google AI Ultra 凭据编解码与过期判断', () => {
  test('序列化与解析保留 access/refresh/expires 以及 DPoP JWK 和 nonce', () => {
    const serialized = serializeGoogleAiUltraCredentials(baseCredentials)
    expect(parseGoogleAiUltraCredentials(serialized)).toEqual(baseCredentials)
  })

  test('非法 JSON、空值与缺失关键字段时返回 null', () => {
    expect(parseGoogleAiUltraCredentials('')).toBeNull()
    expect(parseGoogleAiUltraCredentials('not-json')).toBeNull()
    expect(parseGoogleAiUltraCredentials('{}')).toBeNull()
    expect(parseGoogleAiUltraCredentials(JSON.stringify({ access: 'a' }))).toBeNull()
    expect(parseGoogleAiUltraCredentials(null as unknown as string)).toBeNull()
  })

  test('过期判断包含默认 60 秒安全边界', () => {
    const now = Date.now()
    expect(isGoogleAiUltraCredentialExpired({ ...baseCredentials, expires: now + 120_000 })).toBe(false)
    expect(isGoogleAiUltraCredentialExpired({ ...baseCredentials, expires: now + 30_000 })).toBe(true)
    expect(isGoogleAiUltraCredentialExpired({ ...baseCredentials, expires: now - 1_000 })).toBe(true)
  })
})

describe('Google AI Ultra Pi CredentialStore 适配', () => {
  test('read/list/modify/delete 正确映射 providerId 并在 token 变化时回写 dpopKey/dpopNonce', async () => {
    const { createGoogleAiUltraRuntimeCredentialStore } = await import('./adapters/pi-model-registry')
    const refreshed: GoogleAiUltraOAuthCredentials[] = []
    const store = createGoogleAiUltraRuntimeCredentialStore(baseCredentials, (next) => {
      refreshed.push(next)
    })

    expect(await store.read('other-provider')).toBeUndefined()
    expect((await store.read('google-ai-ultra'))?.access).toBe('initial-access-token')
    expect(await store.list()).toEqual([{ providerId: 'google-ai-ultra', type: 'oauth' }])

    // access/refresh/expires 未变（例如仅更新 nonce）时不重复触发落盘。
    await store.modify('google-ai-ultra', async (prev) => prev ? { ...prev, dpopNonce: 'nonce-only' } : undefined)
    expect(refreshed).toHaveLength(0)

    await store.modify('google-ai-ultra', async (prev) => prev ? { ...prev, access: 'next-access', refresh: 'next-refresh', expires: 9999999999999 } : undefined)
    expect(refreshed).toHaveLength(1)
    expect(refreshed[0]).toEqual({
      access: 'next-access',
      refresh: 'next-refresh',
      expires: 9999999999999,
      dpopKey: sampleDpopKey,
      dpopNonce: 'nonce-only',
    })

    expect(await store.modify('other-provider', async (prev) => prev)).toBeUndefined()
    await store.delete('google-ai-ultra')
    expect(await store.list()).toEqual([])
    expect(await store.read('google-ai-ultra')).toBeUndefined()
  })
})

describe('Google AI Ultra 渠道运行时与模型目录', () => {
  test('拉取模型返回 Pi SDK 内置 Google AI Ultra 目录且不访问网络', async () => {
    const result = await channelManager.fetchModels({ provider: 'google-ai-ultra', baseUrl: '', apiKey: serializeGoogleAiUltraCredentials(baseCredentials) })
    expect(result.success).toBe(true)
    expect(result.models.length).toBeGreaterThan(0)
    expect(result.models.every((m) => m.enabled && m.id.length > 0)).toBe(true)
  })

  test('未过期凭据直接返回 access token，不触发刷新', async () => {
    writeChannels([{
      id: 'ultra-1',
      name: 'Google AI Ultra',
      provider: 'google-ai-ultra',
      baseUrl: '',
      apiKey: serializeGoogleAiUltraCredentials(baseCredentials),
      models: [],
      enabled: true,
      createdAt: 1,
      updatedAt: 1,
    }])

    await expect(channelManager.resolveChannelRuntimeApiKey('ultra-1')).resolves.toBe('initial-access-token')
    expect(refreshMock).toHaveBeenCalledTimes(0)
  })

  test('过期凭据自动刷新并把新凭据（含 dpopNonce）写回渠道存储', async () => {
    const expired: GoogleAiUltraOAuthCredentials = { ...baseCredentials, expires: Date.now() - 10_000 }
    writeChannels([
      {
        id: 'ultra-expired',
        name: 'Google AI Ultra',
        provider: 'google-ai-ultra',
        baseUrl: '',
        apiKey: serializeGoogleAiUltraCredentials(expired),
        models: [],
        enabled: true,
        createdAt: 1,
        updatedAt: 1,
      },
      {
        id: 'normal-channel',
        name: 'Anthropic',
        provider: 'anthropic',
        baseUrl: 'https://api.anthropic.com',
        apiKey: 'plain-key-keep-intact',
        models: [],
        enabled: true,
        createdAt: 1,
        updatedAt: 1,
      },
    ])

    const resolved = await channelManager.resolveChannelRuntimeApiKey('ultra-expired')
    expect(resolved.startsWith('refreshed-access-')).toBe(true)
    expect(refreshMock).toHaveBeenCalledTimes(1)

    const persisted = parseGoogleAiUltraCredentials(await readStoredChannelApiKey('ultra-expired'))
    expect(persisted?.access).toBe(resolved)
    expect(persisted?.refresh).toBe('initial-refresh-token')
    expect(persisted?.dpopKey).toEqual(sampleDpopKey)
    expect(persisted?.dpopNonce).toBe('nonce-after-refresh')

    // 第二次读取已刷新的凭据不应再次触发刷新，且其它普通渠道明文 key 不受影响。
    await expect(channelManager.resolveChannelRuntimeApiKey('ultra-expired')).resolves.toBe(resolved)
    expect(refreshMock).toHaveBeenCalledTimes(1)
    await expect(channelManager.resolveChannelRuntimeApiKey('normal-channel')).resolves.toBe('plain-key-keep-intact')
  })

  test('凭据格式损坏时给出明确的重新登录提示而非静默失败', async () => {
    writeChannels([{
      id: 'ultra-bad',
      name: 'Google AI Ultra',
      provider: 'google-ai-ultra',
      baseUrl: '',
      apiKey: 'not-a-json-credential',
      models: [],
      enabled: true,
      createdAt: 1,
      updatedAt: 1,
    }])

    await expect(channelManager.resolveChannelRuntimeApiKey('ultra-bad')).rejects.toThrow(/Google AI Ultra/)
  })
})

describe('Google AI Ultra buildModel 运行时集成（真实 Pi ModelRuntime）', () => {
  test('在隔离子进程中注册 googleAiUltraProvider、解析模型、读取 Bearer 凭据并校验缺失配置报错', async () => {
    // 其它测试文件（如 agent-session-manager.test.ts）会全局 mock 掉 @earendil-works/pi-coding-agent，
    // 因此放到独立 Bun 子进程里跑真实 ModelRuntime，避免同进程 mock 污染。
    const scriptDir = mkdtempSync(join(os.tmpdir(), 'proma-ultra-runtime-'))
    const scriptPath = join(scriptDir, 'verify-ultra-runtime.ts')
    const registryPath = join(__dirname, 'adapters', 'pi-model-registry.ts')
    const oauthServicePath = join(__dirname, 'google-ai-ultra-oauth-service.ts')
    const piAgentEntry = Bun.resolveSync('@earendil-works/pi-coding-agent', process.cwd()).replace(/\\/g, '/')
    writeFileSync(scriptPath, `
      import assert from 'node:assert/strict'
      import { ModelRuntime } from ${JSON.stringify(`file:///${piAgentEntry}`)}
      import { buildModel } from ${JSON.stringify(`file:///${registryPath.replace(/\\/g, '/')}`)}

      const base = {
        access: 'initial-access-token',
        refresh: 'initial-refresh-token',
        expires: Date.now() + 3_600_000,
        dpopKey: { kty: 'EC', crv: 'P-256', x: 'x-value', y: 'y-value', d: 'd-value' },
        dpopNonce: 'initial-nonce',
      }

      const { modelRuntime, model } = await buildModel({ ModelRuntime }, {
        provider: 'google-ai-ultra',
        model: 'gemini-4-carbon',
        apiKey: 'initial-access-token',
        googleAiUltraOAuthCredentials: base,
        googleAiUltraClient: { clientId: 'test-client-id', clientSecret: 'test-client-secret' },
      })
      assert.equal(model.id, 'gemini-4-carbon')
      assert.equal(modelRuntime.getModels('google-ai-ultra').length, 5)
      const auth = await modelRuntime.getAuth(model)
      assert.equal(auth?.auth.headers?.Authorization, 'Bearer initial-access-token')

      await assert.rejects(
        buildModel({ ModelRuntime }, {
          provider: 'google-ai-ultra',
          model: 'gemini-4-carbon',
          apiKey: '',
          googleAiUltraClient: { clientId: 'test-client-id', clientSecret: 'test-client-secret' },
        }),
        /OAuth 凭据缺失/,
      )
      await assert.rejects(
        buildModel({ ModelRuntime }, {
          provider: 'google-ai-ultra',
          model: 'gemini-4-carbon',
          apiKey: '',
          googleAiUltraOAuthCredentials: base,
          googleAiUltraClient: { clientId: '', clientSecret: '' },
        }),
        /未配置 Google OAuth 客户端凭据/,
      )
    `, 'utf-8')

    try {
      const result = Bun.spawnSync([process.execPath, scriptPath], {
        cwd: process.cwd(),
        env: { ...process.env },
        stdout: 'pipe',
        stderr: 'pipe',
      })
      const stdout = Buffer.from(result.stdout).toString('utf-8')
      const stderr = Buffer.from(result.stderr).toString('utf-8')
      expect(result.exitCode, `${stdout}\n${stderr}`).toBe(0)
    } finally {
      rmSync(scriptDir, { recursive: true, force: true })
    }
  }, 20_000)
})

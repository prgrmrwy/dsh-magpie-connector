import { afterEach, expect, test, vi } from 'vitest'
import { attributionHeaders } from '@deepseek-ai/dsh-llm'
import { MagpieRuntime } from '../src/host/runtime.js'
import { createGateway, json, deferred } from './support/gateway.js'
import { LINE_ID, line, lineCredentials, memoryStore } from './support/line.js'

const cleanup: (() => Promise<unknown>)[] = []
afterEach(async () => { vi.useRealTimers(); for (const entry of cleanup.splice(0).reverse()) await entry() })
const publishedCounter = { value: 0 }
async function setup(lines: { baseUrl: string }[] = [], key = 'mk-placeholder') {
  const gateway = await createGateway(); cleanup.push(gateway.close)
  const credentials = lineCredentials(key)
  const store = memoryStore(lines.map(entry => line(entry.baseUrl)))
  const runtime = new MagpieRuntime(credentials.service, store, () => { publishedCounter.value++ }, { newId: () => LINE_ID })
  cleanup.push(() => runtime.dispose())
  gateway.handlers.set('GET /v1/models', json({ data: Array.from({ length: 13 }, (_, index) => ({ id: `model-${index}`, native_endpoints: [] })) }))
  return { gateway, runtime, store, credentials }
}

test('test_catalog_sync_01 spec Scenario "保存地址后自动同步并发布"', async () => {
  publishedCounter.value = 0
  const { gateway, runtime } = await setup([], 'mk-placeholder')
  const saved = await runtime.settings({ lines: [{ baseUrl: gateway.baseUrl, accessMode: 'direct', key: 'mk-placeholder' }] })
  expect(saved.status).toBe(200)
  expect(gateway.requests.filter(request => request.path === '/v1/models')).toHaveLength(1)
  expect(runtime.current.catalog).toHaveLength(13)
  expect(publishedCounter.value).toBeGreaterThan(0)
})

test('test_catalog_sync_02 spec Scenario "同步失败保留当前代目录"', async () => {
  const gateway = await createGateway(); cleanup.push(gateway.close)
  const credentials = lineCredentials('mk-placeholder')
  const store = memoryStore([line(gateway.baseUrl)])
  const runtime = new MagpieRuntime(credentials.service, store)
  cleanup.push(() => runtime.dispose())
  gateway.handlers.set('GET /v1/models', json({ data: Array.from({ length: 13 }, (_, index) => ({ id: `model-${index}`, native_endpoints: [] })) }))
  await runtime.start()
  const at = runtime.current.lastSyncAt
  gateway.handlers.set('GET /v1/models', json({}, 503))
  await runtime.syncCatalog()
  expect(runtime.current.catalog).toHaveLength(13)
  expect(runtime.current.lastSyncErrorKind).toBe('http')
  expect(runtime.current.lastSyncAt).toBe(at)
})

test('test_catalog_sync_03 spec Scenario "同代重复触发只发一次请求"', async () => {
  const gateway = await createGateway(); cleanup.push(gateway.close)
  const credentials = lineCredentials('mk-placeholder')
  const store = memoryStore([line(gateway.baseUrl)])
  const runtime = new MagpieRuntime(credentials.service, store)
  cleanup.push(() => runtime.dispose())
  const entered = deferred(), gate = deferred()
  gateway.handlers.set('GET /v1/models', async res => { entered.resolve(); await gate.promise; json({ data: [] })(res, {} as never) })
  const first = runtime.start(); await entered.promise
  const others = [runtime.syncCatalog(), runtime.syncCatalog()]
  gate.resolve(); await Promise.all([first, ...others])
  expect(gateway.requests).toHaveLength(1)
})

test('test_catalog_sync_04 spec Scenario "同步超时"', async () => {
  const gateway = await createGateway(); cleanup.push(gateway.close)
  const credentials = lineCredentials('mk-placeholder')
  const store = memoryStore([line(gateway.baseUrl)])
  const runtime = new MagpieRuntime(credentials.service, store)
  cleanup.push(() => runtime.dispose())
  gateway.handlers.set('GET /v1/models', json({ data: Array.from({ length: 13 }, (_, index) => ({ id: `model-${index}`, native_endpoints: [] })) }))
  await runtime.start()
  const entered = deferred()
  gateway.handlers.set('GET /v1/models', () => entered.resolve())
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const sync = runtime.syncCatalog(); await entered.promise
  await vi.advanceTimersByTimeAsync(15_000); await sync
  expect(runtime.current.lastSyncErrorKind).toBe('unreachable')
  expect(runtime.current.catalog).toHaveLength(13)
})

test('test_catalog_sync_05 spec Scenario "key 无效的分类"', async () => {
  const gateway = await createGateway(); cleanup.push(gateway.close)
  const credentials = lineCredentials('mk-placeholder')
  const store = memoryStore([line(gateway.baseUrl)])
  const runtime = new MagpieRuntime(credentials.service, store)
  cleanup.push(() => runtime.dispose())
  gateway.handlers.set('GET /v1/models', json({}, 401))
  await runtime.start()
  expect(runtime.current.lastSyncErrorKind).toBe('unauthorized')
})

test.each([
  ['legacy complete catalog', { data: [{ id: 'codex/a', owned_by: 'codex', native_endpoints: ['/v1/responses'], service_tiers: [{ id: 'priority' }] }] }],
  ['empty catalog', { data: [] }],
  ['null-only entries', { data: [null] }],
  ['single entry with empty native_endpoints array', { data: [{ id: 'a', native_endpoints: [] }, { id: 'b' }] }],
  ['single entry with empty service_tiers array', { data: [{ id: 'a' }, { id: 'b', service_tiers: [] }] }],
])('catalog sync skips magpie enrichment for %s', async (_label, body) => {
  const gateway = await createGateway(); cleanup.push(gateway.close)
  const runtime = new MagpieRuntime(lineCredentials('mk-placeholder').service, memoryStore([line(gateway.baseUrl)]))
  cleanup.push(() => runtime.dispose())
  gateway.handlers.set('GET /v1/models', json(body))
  await runtime.start()
  expect(gateway.requests.filter(request => request.path === '/v1/models')).toHaveLength(1)
  expect(gateway.requests[0]!.headers['user-agent']).toBe(attributionHeaders()['user-agent'])
  expect(runtime.current.lastSyncError).toBeUndefined()
})

test('catalog sync enriches stripped catalog via exact magpie User-Agent and merges metadata by id', async () => {
  const gateway = await createGateway(); cleanup.push(gateway.close)
  const runtime = new MagpieRuntime(lineCredentials('mk-placeholder').service, memoryStore([line(gateway.baseUrl)]))
  cleanup.push(() => runtime.dispose())
  gateway.handlers.set('GET /v1/models', (res, request) => {
    if (request.headers['user-agent'] === 'magpie') {
      return json({
        data: [
          { id: 'codex/b', owned_by: 'codex', context_window: 999_000, max_output_tokens: 99_999, magpie_label: 'ignored-b', native_endpoints: ['/v1/responses'], service_tiers: [{ id: 'priority' }] },
          { id: 'claude/c', owned_by: 'claude', context_window: 500_000, native_endpoints: ['/v1/messages'], service_tiers: [{ id: 'flex' }] },
          { id: 'codex/a', owned_by: 'codex', context_window: 888_000, max_output_tokens: 88_888, magpie_label: 'ignored-a', native_endpoints: ['/v1/responses'], service_tiers: [] },
        ],
      })(res, request)
    }
    return json({
      data: [
        { id: 'codex/a', owned_by: 'codex', context_window: 200_000, max_output_tokens: 16_384 },
        { id: 'codex/b', owned_by: 'codex', context_window: 128_000, max_output_tokens: 8_192 },
      ],
    })(res, request)
  })
  await runtime.start()
  expect(gateway.requests).toHaveLength(2)
  expect(gateway.requests[0]!.headers['user-agent']).toBe(attributionHeaders()['user-agent'])
  expect(gateway.requests[1]!.headers['user-agent']).toBe('magpie')
  expect(gateway.requests[1]!.headers['x-magpie-drawers']).toBeUndefined()
  expect(runtime.current.catalog.map(model => model.info.id)).toEqual(['codex/a', 'codex/b'])
  const [a, b] = runtime.current.catalog
  expect(a!.info.context?.contextWindow).toBe(200_000)
  expect(a!.outputLimit).toBe(16_384)
  expect(a!.nativeEndpoints).toEqual(['/v1/responses'])
  expect(a!.serviceTiers).toEqual([])
  expect(b!.info.context?.contextWindow).toBe(128_000)
  expect(b!.outputLimit).toBe(8_192)
  expect(b!.nativeEndpoints).toEqual(['/v1/responses'])
  expect(b!.serviceTiers).toEqual(['priority'])
  expect(JSON.stringify(runtime.current.catalog)).not.toContain('magpie_label')
  expect(runtime.current.lastSyncError).toBeUndefined()
  expect(runtime.current.lastSyncAt).toBeTruthy()
})

test('catalog sync degrades silently when magpie enrichment returns 500', async () => {
  const gateway = await createGateway(); cleanup.push(gateway.close)
  const runtime = new MagpieRuntime(lineCredentials('mk-placeholder').service, memoryStore([line(gateway.baseUrl)]))
  cleanup.push(() => runtime.dispose())
  gateway.handlers.set('GET /v1/models', (res, request) => {
    if (request.headers['user-agent'] === 'magpie') return json({ error: 'upstream failure' }, 500)(res, request)
    return json({ data: [{ id: 'codex/a', owned_by: 'codex', context_window: 200_000 }] })(res, request)
  })
  await runtime.start()
  expect(gateway.requests).toHaveLength(2)
  expect(runtime.current.catalog.map(model => model.info.id)).toEqual(['codex/a'])
  expect(runtime.current.catalog[0]!.info.context?.contextWindow).toBe(200_000)
  expect(runtime.current.catalog[0]!.nativeEndpoints).toEqual([])
  expect(runtime.current.catalog[0]!.serviceTiers).toEqual([])
  expect(runtime.current.lastSyncError).toBeUndefined()
  expect(runtime.current.lastSyncErrorKind).toBeUndefined()
  expect(runtime.current.lastSyncAt).toBeTruthy()
})

test('catalog sync skips magpie enrichment when remaining sync budget is exhausted', async () => {
  const gateway = await createGateway(); cleanup.push(gateway.close)
  let clock = 1_000_000
  const runtime = new MagpieRuntime(lineCredentials('mk-placeholder').service, memoryStore([line(gateway.baseUrl)]), () => {}, { now: () => clock })
  cleanup.push(() => runtime.dispose())
  gateway.handlers.set('GET /v1/models', (res, request) => {
    clock += 15_000
    return json({ data: [{ id: 'codex/a', owned_by: 'codex', context_window: 200_000 }] })(res, request)
  })
  await runtime.start()
  expect(gateway.requests).toHaveLength(1)
  expect(runtime.current.catalog.map(model => model.info.id)).toEqual(['codex/a'])
  expect(runtime.current.lastSyncError).toBeUndefined()
  expect(runtime.current.lastSyncAt).toBeTruthy()
})

test('catalog sync degrades silently when magpie enrichment hits the shared 15s deadline', async () => {
  const gateway = await createGateway(); cleanup.push(gateway.close)
  const runtime = new MagpieRuntime(lineCredentials('mk-placeholder').service, memoryStore([line(gateway.baseUrl)]))
  cleanup.push(() => runtime.dispose())
  const enrichEntered = deferred()
  gateway.handlers.set('GET /v1/models', (res, request) => {
    if (request.headers['user-agent'] === 'magpie') { enrichEntered.resolve(); return }
    return json({ data: [{ id: 'codex/a', owned_by: 'codex', context_window: 200_000 }] })(res, request)
  })
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  const sync = runtime.start()
  await enrichEntered.promise
  await vi.advanceTimersByTimeAsync(15_000)
  await sync
  expect(gateway.requests).toHaveLength(2)
  expect(runtime.current.catalog.map(model => model.info.id)).toEqual(['codex/a'])
  expect(runtime.current.lastSyncError).toBeUndefined()
  expect(runtime.current.lastSyncAt).toBeTruthy()
})

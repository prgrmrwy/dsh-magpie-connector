import { expect, test } from 'vitest'
import { mapCatalog } from '../src/host/catalog.js'

const map = (entry: Record<string, unknown>) => mapCatalog({ data: [{ id: 'm', ...entry }] })[0]!

test('defaultMaxTokens passes through max_output_tokens directly on DSH 0.4 (128K/64K and 500K/393K)', () => {
  const m128 = map({ context_window: 131072, max_output_tokens: 65536 })
  expect(m128.info.defaultMaxTokens).toBe(65536)
  expect(m128.info.context).toEqual({ contextWindow: 131072 })
  expect(m128.outputLimit).toBe(65536)

  const m500 = map({ context_window: 500000, max_output_tokens: 393216 })
  expect(m500.info.defaultMaxTokens).toBe(393216)
  expect(m500.info.context).toEqual({ contextWindow: 500000 })
  expect(m500.outputLimit).toBe(393216)
})

test('control group models not previously capped keep both defaultMaxTokens and contextWindow unchanged', () => {
  for (const [contextWindow, outputLimit] of [[1000000, 393216], [262144, 32768]] as const) {
    const m = map({ context_window: contextWindow, max_output_tokens: outputLimit })
    expect(m.info.defaultMaxTokens).toBe(outputLimit)
    expect(m.info.context).toEqual({ contextWindow })
    expect(m.outputLimit).toBe(outputLimit)
  }
})

test('outputLimit larger than contextWindow is still preserved without clamping', () => {
  const m = map({ context_window: 104026, max_output_tokens: 416104 })
  expect(m.info.defaultMaxTokens).toBe(416104)
  expect(m.info.context).toEqual({ contextWindow: 104026 })
  expect(m.outputLimit).toBe(416104)
})

test('one invalid capacity field does not drop the valid one', () => {
  const a = map({ context_window: '1000', max_output_tokens: 4096 })
  expect(a.info).not.toHaveProperty('context')
  expect(a.info.defaultMaxTokens).toBe(4096)
  expect(a.outputLimit).toBe(4096)

  for (const invalid of [0, -1, 1.5, '4096', Number.MAX_SAFE_INTEGER + 1]) {
    const b = map({ context_window: 500000, max_output_tokens: invalid })
    expect(b.info.context).toEqual({ contextWindow: 500000 })
    expect(b.info).not.toHaveProperty('defaultMaxTokens')
    expect(b).not.toHaveProperty('outputLimit')
  }
})

test('missing context_window still exposes defaultMaxTokens from max_output_tokens', () => {
  const m = map({ max_output_tokens: 4096 })
  expect(m.info.defaultMaxTokens).toBe(4096)
  expect(m.outputLimit).toBe(4096)
  expect(m.info).not.toHaveProperty('context')
})

test('missing max_output_tokens omits defaultMaxTokens and outputLimit', () => {
  const m = map({ context_window: 500000 })
  expect(m.info.context).toEqual({ contextWindow: 500000 })
  expect(m.info).not.toHaveProperty('defaultMaxTokens')
  expect(m).not.toHaveProperty('outputLimit')
})

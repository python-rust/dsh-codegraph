/**
 * 上游 MCP server instructions 的读取 / 复制 helper 单测（纯假对象）。
 */
import { describe, expect, it, vi } from 'vitest'
import {
  instructionsSectionName,
  promptOfContext,
  readServerInstructions,
  registerCopiedInstructions,
} from '../src/mcp-instructions.js'
import type { SystemPromptLike } from '../src/mcp-instructions.js'

function rootPrompt(over: Partial<SystemPromptLike> = {}) {
  const sections = new Map<string, Record<string, unknown>>()
  const prompt: SystemPromptLike = {
    section: (section) => {
      const name = String(section.name)
      if (sections.has(name)) throw new Error('duplicate section: ' + name)
      sections.set(name, section)
      return () => {
        if (sections.get(name) === section) sections.delete(name)
      }
    },
    getSectionOrder: (name) => (name === 'MCP_SERVERS' ? 400 : 0),
    ...over,
  }
  return { prompt, sections }
}

describe('promptOfContext', () => {
  it('兼容直接属性与 ctx.get("systemPrompt")，形状不符或取服务抛错按没有处理', () => {
    const direct = rootPrompt().prompt
    expect(promptOfContext({ systemPrompt: direct })).toBe(direct)
    expect(promptOfContext({ get: (name: string) => (name === 'systemPrompt' ? direct : undefined) })).toBe(direct)
    expect(promptOfContext({ systemPrompt: {} })).toBeUndefined()
    expect(promptOfContext({ get: () => { throw new Error('service unavailable') } })).toBeUndefined()
    expect(promptOfContext(null)).toBeUndefined()
    expect(promptOfContext(undefined)).toBeUndefined()
  })
})

describe('readServerInstructions', () => {
  it('按 scope key assemble，取对应 section 并 trim；缺失或空串返回 undefined', async () => {
    const calls: unknown[] = []
    const prompt: SystemPromptLike = {
      assemble: async (context) => {
        calls.push(context?.scope)
        return {
          sections: [
            { name: 'other:section', text: 'decoy' },
            { name: instructionsSectionName('codegraph'), text: '\n  Use codegraph_explore.  \n' },
          ],
        }
      },
    }
    const key = { root: 'k' }
    await expect(readServerInstructions(prompt, key, 'codegraph')).resolves.toBe('Use codegraph_explore.')
    expect(calls).toEqual([key])

    const empty: SystemPromptLike = { assemble: async () => ({ sections: [{ name: 'mcp:codegraph', text: '   ' }] }) }
    await expect(readServerInstructions(empty, key, 'codegraph')).resolves.toBeUndefined()
    await expect(readServerInstructions(undefined, key, 'codegraph')).resolves.toBeUndefined()
    await expect(readServerInstructions({}, key, 'codegraph')).resolves.toBeUndefined()
  })

  it('assemble 失败向上抛出，由调用方决定是否降级', async () => {
    const prompt: SystemPromptLike = {
      assemble: async () => { throw new Error('assemble exploded') },
    }
    await expect(readServerInstructions(prompt, { root: 'k' }, 'codegraph')).rejects.toThrow(/assemble exploded/)
  })
})

describe('registerCopiedInstructions', () => {
  it('缺少 prompt/section 返回 unavailable；缺少 MCP_SERVERS 顺序返回 missing-order', () => {
    expect(registerCopiedInstructions(undefined, { serverName: 'codegraph', text: () => 'x' }))
      .toEqual({ kind: 'unavailable' })
    expect(registerCopiedInstructions({ assemble: async () => ({}) }, { serverName: 'codegraph', text: () => 'x' }))
      .toEqual({ kind: 'unavailable' })
    const noOrder = rootPrompt({ getSectionOrder: undefined })
    expect(registerCopiedInstructions(noOrder.prompt, { serverName: 'codegraph', text: () => 'x' }))
      .toEqual({ kind: 'missing-order' })
    const throwingOrder = rootPrompt({ getSectionOrder: () => { throw new Error('no orders') } })
    expect(registerCopiedInstructions(throwingOrder.prompt, { serverName: 'codegraph', text: () => 'x' }))
      .toEqual({ kind: 'missing-order' })
    expect(noOrder.sections.size).toBe(0)
  })

  it('复制同名 mcp:<server> section：order 取 MCP_SERVERS、interpolate:false、文本随函数实时更新', () => {
    const { prompt, sections } = rootPrompt()
    let current = 'Use codegraph_explore. {{language}}'
    const result = registerCopiedInstructions(prompt, {
      serverName: 'codegraph',
      text: () => current,
    })
    expect(result.kind).toBe('registered')
    const section = sections.get('mcp:codegraph')
    expect(section?.order).toBe(400)
    expect(section?.interpolate).toBe(false)
    expect(Object.prototype.hasOwnProperty.call(section, 'maxChars')).toBe(false)
    const text = section?.text as () => string
    expect(text()).toBe('Use codegraph_explore. {{language}}')
    current = 'updated'
    expect(text()).toBe('updated')
    if (result.kind === 'registered') result.dispose()
    expect(sections.has('mcp:codegraph')).toBe(false)
  })

  it('section 注册抛错返回 failed 并携带原始错误', () => {
    const { prompt } = rootPrompt({ section: () => { throw new Error('root section unavailable') } })
    const result = registerCopiedInstructions(prompt, { serverName: 'codegraph', text: () => 'x' })
    expect(result.kind).toBe('failed')
    if (result.kind === 'failed') {
      expect(result.error).toBeInstanceOf(Error)
      expect((result.error as Error).message).toContain('root section unavailable')
    }
  })

  it('默认字符预算为 32768（数值对齐 mcp-client），不是 kit 的 4000 兜底', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const { prompt, sections } = rootPrompt()
      registerCopiedInstructions(prompt, { serverName: 'codegraph', text: () => 'x'.repeat(32769) })
      const text = sections.get('mcp:codegraph')?.text as () => string
      const rendered = text()
      expect(rendered).toContain('32768 字符上限')
      expect(rendered).not.toContain('4000 字符上限')
      expect(rendered.length).toBe(32768 + '\n…（本段超过 32768 字符上限，已截断）'.length)
    } finally {
      warn.mockRestore()
    }
  })
})

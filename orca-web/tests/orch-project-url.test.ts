import { describe, expect, it } from 'vitest'
import {
  canonicalOrchProjectSlug,
  getOrchBasePath,
  orchApiUrl,
  readExplicitOrchProjectFromUrl,
  readOrchProjectSlugFromPath,
  resolveOrchProjectByHint,
  syncOrchProjectUrl
} from '@/web/orch-bridge/orch-url'

const SAMPLE_PROJECTS = [
  { id: 'documents', name: '量子纠错', workspace: '/vault/projects/量子纠错模型量化训练' },
  { id: 'next-paper', name: 'rl-quant', workspace: '/vault/projects/Next-Paper/rl-quant' },
  { id: '2026', name: '2026-医疗世界模型', workspace: '/vault/projects/2026-医疗世界模型' },
  { id: 'competitions', name: 'Competitions', workspace: '/vault/projects/Competitions' }
]

describe('Orch path-based project links', () => {
  it('parses project slug from root and proxied paths while ignoring reserved paths', () => {
    expect(readOrchProjectSlugFromPath('/')).toBeNull()
    expect(readOrchProjectSlugFromPath('/index.html')).toBeNull()
    expect(readOrchProjectSlugFromPath('/assets')).toBeNull()
    expect(readOrchProjectSlugFromPath('/proxy/8771/')).toBeNull()
    expect(readOrchProjectSlugFromPath('/rl-quant')).toBe('rl-quant')
    expect(readOrchProjectSlugFromPath('/proxy/8771/rl-quant')).toBe('rl-quant')
    expect(readOrchProjectSlugFromPath('/2026-%E5%8C%BB%E7%96%97%E4%B8%96%E7%95%8C%E6%A8%A1%E5%9E%8B')).toBe(
      '2026-医疗世界模型'
    )
    expect(readExplicitOrchProjectFromUrl('http://127.0.0.1:8771/rl-quant')).toBe('rl-quant')
    expect(readExplicitOrchProjectFromUrl('http://127.0.0.1:8771/?project=next-paper')).toBe(
      'next-paper'
    )
  })

  it('resolves projects by id, display name, slugified name, and workspace basename', () => {
    expect(resolveOrchProjectByHint(SAMPLE_PROJECTS, 'rl-quant')?.id).toBe('next-paper')
    expect(resolveOrchProjectByHint(SAMPLE_PROJECTS, 'RL-QUANT')?.id).toBe('next-paper')
    expect(resolveOrchProjectByHint(SAMPLE_PROJECTS, 'next-paper')?.id).toBe('next-paper')
    expect(resolveOrchProjectByHint(SAMPLE_PROJECTS, '量子纠错')?.id).toBe('documents')
    expect(resolveOrchProjectByHint(SAMPLE_PROJECTS, '量子纠错模型量化训练')?.id).toBe('documents')
    expect(resolveOrchProjectByHint(SAMPLE_PROJECTS, 'competitions')?.id).toBe('competitions')
    expect(resolveOrchProjectByHint(SAMPLE_PROJECTS, 'missing')).toBeNull()
  })

  it('derives canonical slugs and falls back to id on name collision', () => {
    expect(canonicalOrchProjectSlug(SAMPLE_PROJECTS[1]!, SAMPLE_PROJECTS)).toBe('rl-quant')
    expect(canonicalOrchProjectSlug(SAMPLE_PROJECTS[0]!, SAMPLE_PROJECTS)).toBe('量子纠错')
    const collided = [
      { id: 'proj-a', name: 'Demo' },
      { id: 'proj-b', name: 'demo' }
    ]
    expect(canonicalOrchProjectSlug(collided[0]!, collided)).toBe('proj-a')
    expect(canonicalOrchProjectSlug(collided[1]!, collided)).toBe('proj-b')
  })

  it('keeps API base path anchored to root or proxy prefix on project links', () => {
    expect(getOrchBasePath('/rl-quant')).toBe('/')
    expect(getOrchBasePath('/proxy/8771/rl-quant')).toBe('/proxy/8771/')
    expect(
      orchApiUrl('state', undefined, { project: 'next-paper', pathnameOverride: '/rl-quant' })
    ).toBe('/api/state?project=next-paper')
    expect(
      orchApiUrl('state', undefined, {
        project: 'next-paper',
        pathnameOverride: '/proxy/8771/rl-quant'
      })
    ).toBe('/proxy/8771/api/state?project=next-paper')
  })

  it('syncs browser URL bar to canonical project link and strips legacy ?project param', () => {
    window.history.replaceState(null, '', '/?project=next-paper&tab=board#sec')
    syncOrchProjectUrl(SAMPLE_PROJECTS[1]!, SAMPLE_PROJECTS, 'replace')
    expect(window.location.pathname).toBe('/rl-quant')
    expect(window.location.search).toBe('?tab=board')
    expect(window.location.hash).toBe('#sec')

    syncOrchProjectUrl(SAMPLE_PROJECTS[3]!, SAMPLE_PROJECTS, 'push')
    expect(window.location.pathname).toBe('/Competitions')
  })
})

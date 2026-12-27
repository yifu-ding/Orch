import { describe, expect, it } from 'vitest'
import { unified } from 'unified'
import remarkParse from 'remark-parse'
import remarkGfm from 'remark-gfm'
import remarkRehype from 'remark-rehype'
import rehypeRaw from 'rehype-raw'
import rehypeSlug from 'rehype-slug'
import rehypeSanitize from 'rehype-sanitize'
import { MARKDOWN_REMARK_PLUGINS, MARKDOWN_REHYPE_NORMALIZATION_PLUGINS } from '@/components/editor/markdown-preview/render-tree/markdown-preview-plugins'

function process(md: string) {
  let processor = unified().use(remarkParse)
  for (const plugin of MARKDOWN_REMARK_PLUGINS) {
    if (Array.isArray(plugin)) {
      processor = processor.use(plugin[0] as any, ...(plugin.slice(1) as any[]))
    } else {
      processor = processor.use(plugin as any)
    }
  }
  processor = processor.use(remarkRehype, { allowDangerousHtml: true }).use(rehypeRaw)
  for (const plugin of MARKDOWN_REHYPE_NORMALIZATION_PLUGINS) {
    if (Array.isArray(plugin)) {
      processor = processor.use(plugin[0] as any, ...(plugin.slice(1) as any[]))
    } else {
      processor = processor.use(plugin as any)
    }
  }
  return processor.runSync(processor.parse(md))
}

function findAll(node: any, pred: (n: any) => boolean, out: any[] = []): any[] {
  if (!node) return out
  if (pred(node)) out.push(node)
  if (Array.isArray(node.children)) {
    for (const c of node.children) findAll(c, pred, out)
  }
  return out
}

function text(node: any): string {
  if (node?.type === 'text') return node.value ?? ''
  return (node?.children ?? []).map(text).join('')
}

describe('VML preview support', () => {
  it('numbers tables and figures, resolves @tbl/@fig cross-references, and resolves [[#heading]] links', () => {
    const md = [
      '1. [[#实验 1：非均匀软量化|实验 1]]',
      '',
      '> [!summary] 结论',
      '> 见 @tbl:forward-update-distortion-bf16-step1 与 @fig:dir10-soft-quant-forward。',
      '',
      '### 实验 1：非均匀软量化',
      '',
      '<!-- vml {"v":2,"rows":[{"width":0.85,"captions":["前向曲线 {#fig:dir10-soft-quant-forward}"]}]} -->',
      '![曲线](../../assets/curve.png)',
      '<!-- /vml -->',
      '',
      '<!-- vml {"v":2,"rows":[{"captions":["Reward 曲线 {#fig:d10-exp2-reward-same-step}"]}]} -->',
      '![[d10-exp2-reward-same-step.png]]',
      '<!-- /vml -->',
      '',
      '<!-- vml {"v":2,"type":"text"} -->',
      '| A | B |',
      '| --- | --- |',
      '| 1 | 2 |',
      '',
      '前向更新误差，BF16 cast 之后实际的更新情况（Step 1） {#tbl:forward-update-distortion-bf16-step1}',
      '<!-- /vml -->',
      '',
      '> [!example] @tbl:forward-update-distortion-bf16-step1  - 另外发现',
      '> 内容测试 ==作废== 与 `torch==2.14.0`。'
    ].join('\n')

    const tree = process(md)
    const links = findAll(tree, (n) => n.type === 'element' && n.tagName === 'a')
    expect(links.map((a) => ({ href: a.properties.href, text: text(a) }))).toEqual([
      { href: '#实验-1非均匀软量化', text: '实验 1' },
      { href: '#vml-tbl-forward-update-distortion-bf16-step1', text: 'Table 1' },
      { href: '#vml-fig-dir10-soft-quant-forward', text: 'Figure 1' }
    ])

    const figs = findAll(tree, (n) => n.type === 'element' && n.tagName === 'figure')
    expect(figs[0].properties.id).toBe('vml-fig-dir10-soft-quant-forward')
    expect(text(figs[0])).toContain('Figure 1. 前向曲线')
    expect(figs[1].properties.id).toBe('vml-fig-d10-exp2-reward-same-step')
    expect(text(figs[1])).toContain('Figure 2. Reward 曲线')
    const rewardImg = findAll(figs[1], (n) => n.type === 'element' && n.tagName === 'img')[0]
    expect(rewardImg.properties.src).toBe('d10-exp2-reward-same-step.png')

    const caption = findAll(tree, (n) => n.type === 'element' && n.properties?.id === 'vml-tbl-forward-update-distortion-bf16-step1')[0]
    expect(text(caption)).toBe('Table 1. 前向更新误差，BF16 cast 之后实际的更新情况（Step 1）')

    const callout = findAll(tree, (n) => n.type === 'element' && n.properties?.dataCallout === 'summary')[0]
    expect(callout.properties.dataCalloutTitle).toBe('结论')

    const example = findAll(tree, (n) => n.type === 'element' && n.properties?.dataCallout === 'example')[0]
    expect(example.properties.dataCalloutTitle).toBe('Table 1  - 另外发现')
    expect(JSON.parse(example.properties.dataCalloutTitleRefs)).toEqual([
      { refId: 'vml-tbl-forward-update-distortion-bf16-step1', label: 'Table 1' },
      { text: '  - 另外发现' }
    ])

    const marks = findAll(tree, (n) => n.type === 'element' && n.tagName === 'mark')
    expect(marks.map(text)).toEqual(['作废'])
    expect(findAll(tree, (n) => n.type === 'element' && n.tagName === 'code').map(text)).toEqual([
      'torch==2.14.0'
    ])
  })
})

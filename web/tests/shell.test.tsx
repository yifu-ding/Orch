import { readFileSync } from 'node:fs'
import { expect, test } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { Provider } from '@radix-ui/react-tooltip'
import { Workspace } from '../src/App'
import { Button } from '../src/Button'

const css = readFileSync(new URL('../src/style.css', import.meta.url), 'utf8')

test('neutral desktop shell, paired agents and five mobile controls', () => {
  const html = renderToStaticMarkup(<Provider><Workspace snapshot={{
    run: {id:'test'}, agents: {
      manager:{id:'manager',role:'manager'}, worker:{id:'worker',role:'worker'},
      critic:{id:'critic',role:'critic'}
    }
  }}/></Provider>)
  expect(html).toContain('data-theme="neutral"')
  expect(html.match(/class="pair"/g)).toHaveLength(2)
  expect(html.match(/<aside/g)).toHaveLength(2)
  expect(html.match(/<main/g)).toHaveLength(1)
  expect(html.match(/<nav>(.*?)<\/nav>/)?.[1].match(/<button/g)).toHaveLength(5)
  expect(html).toContain('aria-label="Assignment Board"')
  expect(html).toContain('aria-label="Message Log"')
  expect(css).toMatch(/max-width:\s*768px/)
  expect(css).toContain('data-theme=sage')
})
test('reject multiword button text', () => {
  expect(() => renderToStaticMarkup(<Button word="Message Log" label="Message Log" onClick={()=>{}}/>)).toThrow(/one word/)
})

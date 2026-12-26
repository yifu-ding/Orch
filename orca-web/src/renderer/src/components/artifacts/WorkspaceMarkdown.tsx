import { memo } from 'react'
import Markdown from 'react-markdown'
import remarkGfm from 'remark-gfm'

// No raw HTML or automatic requests for images in agent-authored content.
export const WorkspaceMarkdown = memo(function WorkspaceMarkdown({ text }: { text: string }) {
  return (
    <div className="space-y-2 text-sm leading-relaxed wrap-anywhere [&_a]:text-primary [&_a]:underline
      [&_h1]:text-xl [&_h2]:text-lg [&_h3]:text-base [&_:is(h1,h2,h3,h4,h5,h6)]:font-semibold
      [&_ul]:list-disc [&_ol]:list-decimal [&_:is(ul,ol)]:pl-5 [&_blockquote]:border-l-2 [&_blockquote]:pl-3
      [&_pre]:overflow-auto [&_pre]:rounded-md [&_pre]:bg-muted [&_pre]:p-3 [&_code]:font-mono
      [&_code]:text-xs [&_table]:border-collapse [&_:is(th,td)]:border [&_:is(th,td)]:p-2">
      <Markdown remarkPlugins={[remarkGfm]} components={{
        a: ({ href, children }) => <a href={href} target="_blank" rel="noopener noreferrer">{children}</a>,
        img: ({ alt }) => <span>{alt || 'Image'}</span>
      }}>{text}</Markdown>
    </div>
  )
})

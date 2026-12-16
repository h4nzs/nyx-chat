// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import React from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import rehypeSanitize from 'rehype-sanitize'

interface MarkdownNode {
  type: string
  value?: string
  children?: MarkdownNode[]
}

const remarkHtmlToText = () => (tree: MarkdownNode) => {
  const walk = (node: MarkdownNode) => {
    if (node.type === 'html') {
      node.type = 'text'
    }
    if (node.children && Array.isArray(node.children)) {
      node.children.forEach(walk)
    }
  }
  walk(tree)
}

interface MarkdownMessageProps {
  content: string
  isOwn?: boolean
}

const MarkdownMessage: React.FC<MarkdownMessageProps> = ({ content, isOwn = false }) => {
  return (
    <div className="markdown-content whitespace-pre-wrap">
      <ReactMarkdown
        remarkPlugins={[remarkGfm, remarkHtmlToText]}
        rehypePlugins={[rehypeSanitize]}
        components={{
          code({
            className: _className,
            children,
            ...props
          }: React.HTMLProps<HTMLElement> & { inline?: boolean }) {
            const { inline: _inline, ...rest } = props
            return (
              <code className="bg-secondary/50 px-1 py-0.5 rounded text-sm font-mono" {...rest}>
                {children}
              </code>
            )
          },
          pre({ children, ...props }: React.HTMLProps<HTMLPreElement>) {
            return (
              <pre
                {...props}
                className="block bg-secondary p-2 rounded-md my-1 text-sm font-mono overflow-x-auto [&>code]:bg-transparent [&>code]:p-0"
              >
                {children}
              </pre>
            )
          },
          a({
            node: _node,
            href,
            ...props
          }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { node?: unknown }) {
            const safeHref =
              href?.startsWith('http://') ||
              href?.startsWith('https://') ||
              href?.startsWith('mailto:')
                ? href
                : '#'

            return (
              <a
                {...props}
                href={safeHref}
                target="_blank"
                rel="noopener noreferrer"
                className={
                  isOwn
                    ? 'text-white underline font-medium hover:text-white/80 break-all'
                    : 'text-accent hover:underline cursor-pointer break-all'
                }
                onClick={(e) => e.stopPropagation()}
              />
            )
          }
        }}
      >
        {content}
      </ReactMarkdown>
    </div>
  )
}

export default React.memo(MarkdownMessage)

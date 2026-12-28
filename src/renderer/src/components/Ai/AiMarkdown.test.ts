import { renderToStaticMarkup } from 'react-dom/server'
import { createElement } from 'react'
import { describe, expect, it } from 'vitest'
import { AiMarkdown } from './AiMarkdown'
import { parseMarkdownBlocks, safeHttpUrl } from './ai-markdown'

describe('AiMarkdown 解析与安全链接校验', () => {
  it('正确解析标题、列表、表格、引用与围栏代码块', () => {
    const md = [
      '## 服务器概览',
      '',
      '- **主机名**：`mdias-PC`',
      '- 内存：1.9 GiB / 3.8 GiB',
      '',
      '| 容器 | 状态 |',
      '| --- | --- |',
      '| nginx | Up 3 days |',
      '',
      '> 注意：磁盘占用超过 80%',
      '',
      '```bash',
      'docker ps -a',
      '```'
    ].join('\n')

    const blocks = parseMarkdownBlocks(md)
    expect(blocks).toEqual([
      { type: 'heading', level: 2, text: '服务器概览' },
      {
        type: 'list',
        ordered: false,
        items: ['**主机名**：`mdias-PC`', '内存：1.9 GiB / 3.8 GiB']
      },
      {
        type: 'table',
        headers: ['容器', '状态'],
        rows: [['nginx', 'Up 3 days']]
      },
      { type: 'blockquote', lines: ['注意：磁盘占用超过 80%'] },
      { type: 'code', lang: 'bash', content: 'docker ps -a' }
    ])
  })

  it('流式输出尚未闭合的代码块也能正常解析而不报错', () => {
    const blocks = parseMarkdownBlocks('正在查看日志：\n```sh\ntail -n 20 /var/log/syslog')
    expect(blocks).toEqual([
      { type: 'paragraph', text: '正在查看日志：' },
      { type: 'code', lang: 'sh', content: 'tail -n 20 /var/log/syslog' }
    ])
  })

  it('仅放行 http/https 链接，拦截 javascript 与 file 协议', () => {
    expect(safeHttpUrl('https://github.com/cd-feng/MeSSH')).toBe('https://github.com/cd-feng/MeSSH')
    expect(safeHttpUrl('http://127.0.0.1:8080')).toBe('http://127.0.0.1:8080/')
    expect(safeHttpUrl('javascript:alert(1)')).toBeUndefined()
    expect(safeHttpUrl('file:///etc/passwd')).toBeUndefined()
  })

  it('递归渲染加粗、斜体、删除线、行内代码与表格不会触发正则死循环', () => {
    const html = renderToStaticMarkup(
      createElement(AiMarkdown, {
        text: '## 概览\n\n- **主机名**：`mdias-PC`，*健康*，~~旧版本~~\n- [官网](https://example.com) 与 [危险](javascript:alert(1))'
      })
    )
    expect(html).toContain('<h2>概览</h2>')
    expect(html).toContain('<strong>主机名</strong>')
    expect(html).toContain('<code class="ai-md-inline-code">mdias-PC</code>')
    expect(html).toContain('<em>健康</em>')
    expect(html).toContain('<del>旧版本</del>')
    expect(html).toContain('href="https://example.com/"')
    expect(html).not.toContain('javascript:')
  })
})

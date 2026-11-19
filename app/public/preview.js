// preview.js —— v2.9.8：Markdown / HTML 预览的渲染层（零依赖，浏览器与 node 测试共用）
// mdToHtml：轻量 Markdown → HTML（标题/列表/表格/引用/代码块/图片/链接/粗斜体）
//   ```mermaid 代码块 → <pre class="mermaid">，由内置 mermaid 库渲染成图
// mdDoc：包一层带样式的完整 HTML（含 mermaid 初始化脚本）
(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.ArgusPreview = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  function previewKind(p) {
    const m = /\.([a-z0-9]+)$/i.exec(String(p || ''));
    const ext = m ? m[1].toLowerCase() : '';
    if (['html', 'htm'].includes(ext)) return 'html';
    if (['md', 'markdown', 'mdx', 'mkd'].includes(ext)) return 'md';
    return '';
  }

  function escHtml(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  function inline(s) {
    return s
      .replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, '<img alt="$1" src="$2">')
      .replace(/`([^`]+)`/g, (m, c) => '<code>' + escHtml(c) + '</code>')
      .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
      .replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>')
      .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>');
  }

  function mdToHtml(src) {
    const lines = String(src || '').replace(/\r\n?/g, '\n').split('\n');
    const out = [];
    let i = 0;
    while (i < lines.length) {
      const line = lines[i];
      // 代码块（含 mermaid）
      if (/^\s*```/.test(line)) {
        const lang = (line.match(/^\s*```\s*([A-Za-z0-9_+-]*)/) || [])[1] || '';
        const buf = []; i++;
        while (i < lines.length && !/^\s*```/.test(lines[i])) { buf.push(lines[i]); i++; }
        i++;
        if (lang.toLowerCase() === 'mermaid') out.push('<pre class="mermaid">' + escHtml(buf.join('\n')) + '</pre>');
        else out.push('<pre><code>' + escHtml(buf.join('\n')) + '</code></pre>');
        continue;
      }
      // 表格
      if (/^\s*\|.*\|\s*$/.test(line) && i + 1 < lines.length && /^\s*\|[\s:|-]+\|\s*$/.test(lines[i + 1])) {
        const rows = [line]; i += 2;
        while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) { rows.push(lines[i]); i++; }
        const cells = r => r.trim().replace(/^\||\|$/g, '').split('|').map(c => inline(escHtml(c.trim())));
        let h = '<table><thead><tr>' + cells(rows[0]).map(c => '<th>' + c + '</th>').join('') + '</tr></thead><tbody>';
        for (let r = 1; r < rows.length; r++) h += '<tr>' + cells(rows[r]).map(c => '<td>' + c + '</td>').join('') + '</tr>';
        out.push(h + '</tbody></table>');
        continue;
      }
      const h = /^(#{1,6})\s+(.*)$/.exec(line);
      if (h) { const lv = h[1].length; out.push('<h' + lv + '>' + inline(escHtml(h[2])) + '</h' + lv + '>'); i++; continue; }
      if (/^>\s?/.test(line)) {
        const buf = [];
        while (i < lines.length && /^>\s?/.test(lines[i])) { buf.push(lines[i].replace(/^>\s?/, '')); i++; }
        out.push('<blockquote>' + inline(escHtml(buf.join('\n'))).replace(/\n/g, '<br>') + '</blockquote>');
        continue;
      }
      if (/^\s*(-{3,}|\*{3,})\s*$/.test(line)) { out.push('<hr>'); i++; continue; }
      if (/^\s*[-*+]\s+/.test(line)) {
        const buf = [];
        while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
          buf.push('<li>' + inline(escHtml(lines[i].replace(/^\s*[-*+]\s+/, ''))) + '</li>'); i++;
        }
        out.push('<ul>' + buf.join('') + '</ul>');
        continue;
      }
      if (/^\s*\d+\.\s+/.test(line)) {
        const buf = [];
        while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
          buf.push('<li>' + inline(escHtml(lines[i].replace(/^\s*\d+\.\s+/, ''))) + '</li>'); i++;
        }
        out.push('<ol>' + buf.join('') + '</ol>');
        continue;
      }
      if (!line.trim()) { i++; continue; }
      const buf = [line]; i++;
      while (i < lines.length && lines[i].trim() && !/^(#{1,6}\s|```|>\s?|\s*[-*+]\s|\s*\d+\.\s|\s*\|)/.test(lines[i])) {
        buf.push(lines[i]); i++;
      }
      out.push('<p>' + inline(escHtml(buf.join(' '))) + '</p>');
    }
    return out.join('\n');
  }

  const CSS = `
  :root{color-scheme:light}
  body{margin:0;padding:24px 28px;color:#1a2332;background:#fff;font:15px/1.75 -apple-system,"PingFang SC","Microsoft YaHei",sans-serif}
  h1,h2,h3,h4,h5,h6{line-height:1.35;margin:22px 0 10px}
  h1{font-size:26px;border-bottom:1px solid #e2e8f0;padding-bottom:10px}
  h2{font-size:20px;border-left:4px solid #3B5BDB;padding-left:10px}
  h3{font-size:17px}
  p{margin:10px 0}
  a{color:#3B5BDB}
  code{background:#f1f3f8;border-radius:4px;padding:1px 5px;font-family:Menlo,monospace;font-size:13px}
  pre{background:#f6f8fb;border:1px solid #e2e8f0;border-radius:8px;padding:12px;overflow:auto}
  pre code{background:none;padding:0}
  pre.mermaid{background:none;border:none;padding:0;text-align:center}
  blockquote{margin:12px 0;padding:6px 14px;border-left:3px solid #cbd5e1;color:#5b6b82;background:#f8fafc}
  table{border-collapse:collapse;margin:14px 0;width:100%}
  th,td{border:1px solid #e2e8f0;padding:7px 10px;text-align:left;font-size:14px}
  th{background:#f6f8fb}
  img{max-width:100%}
  hr{border:none;border-top:1px solid #e2e8f0;margin:20px 0}`;

  function mdDoc(html) {
    return '<!DOCTYPE html><html><head><meta charset="utf-8"><style>' + CSS + '</style></head><body>' +
      html +
      '<script src="/vendor/mermaid.min.js"><\/script>' +
      // 脚本在 body 末尾：DOMContentLoaded 可能已触发，所以显式 run 而不是依赖 startOnLoad
      '<script>try{if(window.mermaid){mermaid.initialize({startOnLoad:false,theme:"default",securityLevel:"strict"});' +
      'mermaid.run({querySelector:"pre.mermaid"}).catch(function(e){document.body.insertAdjacentHTML("beforeend",' +
      '"<p style=\\"color:#b45309\\">Mermaid 渲染失败："+String((e&&e.message)||e).replace(/</g,"&lt;")+"</p>");});}}' +
      'catch(e){document.body.insertAdjacentHTML("beforeend","<p style=\\"color:#b45309\\">Mermaid 初始化失败："+String(e.message||e).replace(/</g,"&lt;")+"</p>");}<\/script>' +
      '</body></html>';
  }

  return { previewKind, mdToHtml, mdDoc, escHtml };
});

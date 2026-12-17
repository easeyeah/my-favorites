const t = (zh, en) => (root.lang === 'en' ? en : zh)
const language = document.querySelector('#language')
const theme = document.querySelector('#theme')
const translations = Array.from(document.querySelectorAll('[data-en]'), node => {
    const field = node.tagName === 'META' ? 'content' : 'textContent'
    const zh = node[field].trim()
    return () => {
        node[field] = t(zh, node.dataset.en)
    }
})
function applyTheme(value) {
    root.dataset.theme = value
    const dark = value === 'dark'
    theme.title = dark ? t('切换浅色模式', 'Switch to light mode') : t('切换深色模式', 'Switch to dark mode')
    theme.setAttribute('aria-label', theme.title)
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content', dark ? '#0c142b' : '#e4efff')
}
function translate() {
    translations.forEach(fn => fn())
    language.textContent = t('EN', '中文')
    language.lang = t('en', 'zh-CN')
    language.setAttribute('aria-label', t('Switch to English', '切换到中文'))
    document
        .querySelectorAll('.brand')
        .forEach(link => link.setAttribute('aria-label', t('藏舟 Favark 首页', 'Favark home')))
    document.querySelector('nav')?.setAttribute('aria-label', t('主导航', 'Main navigation'))
    document.querySelector('#demo')?.setAttribute('aria-label', t('收藏夹互动演示', 'Interactive bookmark demo'))
    document.querySelector('meta[property="og:title"]')?.setAttribute('content', document.title)
    applyTheme(root.dataset.theme)
}
language.onclick = () => {
    root.lang = t('en', 'zh-CN')
    preference('language', root.lang)
    translate()
}
theme.onclick = () => {
    applyTheme(root.dataset.theme === 'dark' ? 'light' : 'dark')
    preference('theme', root.dataset.theme)
}
systemTheme.addEventListener('change', e => {
    if (!preference('theme')) applyTheme(e.matches ? 'dark' : 'light')
})
// Static examples only. Never request access to the visitor's browser data.
const demo = document.querySelector('#demo')
if (demo) {
    const groups = ['设计灵感', '开发工具', '旅行计划']
    const labels = {
        设计灵感: 'Design',
        开发工具: 'Dev tools',
        旅行计划: 'Travel',
        'Figma · 界面设计指南': 'Figma · UI guide',
        'React 中文文档': 'React docs',
        '京都 · 三日散步路线': 'Kyoto in three days',
        'Dribbble · 海报灵感': 'Dribbble · Posters',
        'TypeScript 入门手册': 'TypeScript handbook',
        大阪到京都的列车时刻: 'Osaka to Kyoto by train',
        'MDN · CSS 网格布局': 'MDN · CSS Grid',
        未整理: 'Unsorted',
        全部书签: 'All',
        '仅使用示例数据，不读取你的书签': 'Sample data only. Your bookmarks stay private.',
        '已归入 3 个目录，可试着收藏一篇新文章': 'Sorted into 3 folders. Try saving a page.',
        '已撤销，所有示例书签都还在': 'Undone. All bookmarks kept.',
        '演示已重置，试试一键整理': 'Demo reset. Try organizing again.',
        '新收藏已归入「开发工具」': 'Saved to Dev tools.',
    }
    const label = value => t(value, labels[value])
    let status = '仅使用示例数据，不读取你的书签'
    const samples = [
        [
            'Figma · 界面设计指南',
            'figma.com',
            0,
            '<rect width="24" height="24" rx="6" fill="#181818"/><circle cx="9" cy="6" r="3" fill="#f45"/><circle cx="15" cy="6" r="3" fill="coral"/><circle cx="9" cy="12" r="3" fill="#a75bfa"/><circle cx="15" cy="12" r="3" fill="#32bfff"/><circle cx="9" cy="18" r="3" fill="#20db91"/>',
        ],
        [
            'React 中文文档',
            'react.dev',
            1,
            '<g fill="none" stroke="#009dcb" stroke-width="1.4"><ellipse cx="12" cy="12" rx="11" ry="4"/><ellipse cx="12" cy="12" rx="11" ry="4" transform="rotate(60 12 12)"/><ellipse cx="12" cy="12" rx="11" ry="4" transform="rotate(-60 12 12)"/></g><circle cx="12" cy="12" r="2" fill="#009dcb"/>',
        ],
        [
            '京都 · 三日散步路线',
            'maps.google.com',
            2,
            '<path fill="#4285ef" d="M12 24C9 18 3 15 3 9a9 9 0 0 1 18 0c0 6-6 9-9 15"/><path fill="#25b36a" d="m5 15 14-12q6 6-7 21"/><circle cx="12" cy="9" r="4" fill="white"/>',
        ],
        [
            'Dribbble · 海报灵感',
            'dribbble.com',
            0,
            '<circle cx="12" cy="12" r="11" fill="#ed5699"/><path d="M6 3q9 7 10 19M2 10q13 1 18-6M4 19q5-10 19-6" stroke="#8a2455" fill="none"/>',
        ],
        [
            'TypeScript 入门手册',
            'typescriptlang.org',
            1,
            '<rect width="24" height="24" rx="4" fill="#3178c6"/><text x="5" y="20" fill="white" font-size="14" font-weight="700">TS</text>',
        ],
        [
            '大阪到京都的列车时刻',
            'westjr.co.jp',
            2,
            '<rect width="24" height="24" rx="6" fill="#1678c3"/><path d="M5 6h14v10H5zm3 10-3 5m11-5 3 5M6 12h12" stroke="white" stroke-width="2" fill="none"/>',
        ],
    ]
    const incoming = [
        'MDN · CSS 网格布局',
        'developer.mozilla.org',
        1,
        '<rect width="24" height="24" rx="5"/><text x="3" y="18" fill="white" font-size="16">M</text>',
    ]
    const el = id => document.getElementById(id)
    let sorted = false,
        added = false,
        active = -1
    function render(message) {
        const list = added ? [incoming, ...samples] : [...samples]
        const folders = sorted ? groups : ['未整理']
        el('filters').innerHTML = ['全部书签', ...folders]
            .map(
                (name, i) =>
                    `<button aria-pressed="${active === i - 1}"><svg viewBox="0 0 24 24" aria-hidden="true"><path fill="${i ? '#fbc15d' : '#6381ee'}" d="M2 4h8l3 3h9v13H2z"/><path fill="${i ? '#ffda91' : '#96aeff'}" d="M2 9h20v11H2z"/></svg>${label(name)}<span>${i && sorted ? list.filter(item => item[2] === i - 1).length : list.length}</span></button>`,
            )
            .join('')
        const visible = list.filter(item => active === -1 || !sorted || item[2] === active)
        if (sorted && !added) visible.sort((a, b) => a[2] - b[2])
        el('folder').textContent = label(folders[active] || '全部书签')
        el('total').textContent = visible.length + t(' 条', '')
        el('rows').innerHTML = visible
            .map(
                ([title, domain, group, icon]) =>
                    `<div class="row"><svg aria-hidden="true" viewBox="0 0 24 24">${icon}</svg><b>${label(title)}</b><small>${domain}</small><span class="c${sorted ? group : ''}">${label(sorted ? groups[group] : '未整理')}</span></div>`,
            )
            .join('')
        el('sort').hidden = false
        el('sort').textContent = sorted ? t('↶ 撤销整理', '↶ Undo') : t('✦ 一键整理', '✦ Organize')
        el('add').hidden = !sorted
        el('add').textContent = added ? t('重新体验', 'Reset') : t('＋ 收藏新网页', '＋ Save a page')
        if (message) status = message
        el('message').textContent = label(status)
    }
    function toggle() {
        sorted = !sorted
        active = -1
        render(sorted ? '已归入 3 个目录，可试着收藏一篇新文章' : '已撤销，所有示例书签都还在')
    }
    el('sort').onclick = toggle
    el('start').onclick = () => {
        if (!sorted) toggle()
        el('sort').focus({ preventScroll: true })
    }
    el('filters').onclick = e => {
        const button = e.target.closest('button')
        if (!button) return
        active = [...el('filters').children].indexOf(button) - 1
        render()
        el('filters').children[active + 1].focus()
    }
    el('add').onclick = () => {
        active = -1
        if (added) {
            added = sorted = false
            render('演示已重置，试试一键整理')
            el('sort').focus()
        } else {
            added = true
            render('新收藏已归入「开发工具」')
        }
    }
    translations.push(() => render())
}
// Tokenize only the static shell examples. Copy the original, unstyled source.
for (const block of document.querySelectorAll('pre')) {
    const code = block.querySelector('code')
    const source = code.textContent
    const bar = document.createElement('div')
    bar.className = 'terminal'
    bar.textContent = 'Shell'
    const button = document.createElement('button')
    button.className = 'copy'
    bar.append(button)
    block.before(bar)
    code.replaceChildren()
    for (const token of source.split(/(\s+|&&)/)) {
        const part = document.createElement('span')
        part.className = /^(git|cd|sh|docker)$/.test(token)
            ? 'command'
            : token === '&&' || token.startsWith('--')
              ? 'operator'
              : token.includes('/')
                ? 'path'
                : ''
        part.textContent = token
        code.append(part)
    }
    const reset = () => {
        button.textContent = t('复制', 'Copy')
    }
    translations.push(reset)
    let timer
    button.onclick = async () => {
        try {
            await navigator.clipboard.writeText(source)
            button.textContent = t('已复制', 'Copied')
        } catch {
            const range = document.createRange()
            range.selectNodeContents(code)
            getSelection().removeAllRanges()
            getSelection().addRange(range)
            button.textContent = t('请手动复制', 'Copy manually')
        }
        clearTimeout(timer)
        timer = setTimeout(reset, 2200)
    }
}
translate()
if ('IntersectionObserver' in window) {
    const observer = new IntersectionObserver(entries => {
        for (const entry of entries) {
            if (!entry.isIntersecting) continue
            entry.target.classList.add('arrived')
            observer.unobserve(entry.target)
        }
    })
    document.querySelectorAll('.benefits article,.end,.guide,.offers article').forEach(node => observer.observe(node))
}

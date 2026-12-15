import type { NavTemplate } from '@mf/shared'

/** 首页每组的直达链接预算。宫格两行、清单五行、速查两行、杂志一主三次、
 * 海岸允许横滑，看板默认折叠另由 boardLimit 控制。主页与星轨按单屏容量切换。 */
export const NAV_FRONT_SIZE: Record<NavTemplate, number> = {
    grid: 8, list: 5, cards: 12, home: 12, coast: 12, journal: 4, board: 18, orbit: 16,
}
/** 清单首屏打开两章。分类标题旁最多列出三个下级入口，余下进入完整目录。 */
export const NAV_LIST_OPEN = 2
export const NAV_SUBLINKS = 3

/** 只为当前模板输出相应的浏览控件。所有站点仍是原区块的链接，搜索前恢复原位。 */
const panels: Partial<Record<NavTemplate, string>> = {
    grid: `
      head.prepend(s.link.querySelector('svg').cloneNode(true));
      const children = el('div','subtopics');
      for (const child of s.children.slice(0,${NAV_SUBLINKS})) children.append(anchor(child.link.hash, child.label));
      head.insertBefore(children, more);
      side.append(jump(s, panel));
    `,
    list: `
      const toggle = button(s.label, 'chapter');
      heading.replaceChildren(toggle);
      const open = expanded.get(s) ?? i < ${NAV_LIST_OPEN};
      function unfold(value) {
        expanded.set(s, value);
        body.hidden = !value;
        toggle.setAttribute('aria-expanded', String(value));
      }
      unfold(open);
      toggle.onclick = () => unfold(body.hidden);
      side.append(jump(s, panel, () => unfold(true)));
    `,
    cards: `
      head.prepend(s.link.querySelector('svg').cloneNode(true));
      more.textContent = '›';
    `,
    journal: `
      const number = el('span','issue');
      number.textContent = String(i + 1).padStart(2,'0');
      head.prepend(number);
    `,
    coast: `
      const controls = el('div', 'strip-controls');
      for (const dir of [-1,1]) {
        const step = button(dir < 0 ? '‹' : '›', 'step');
        step.setAttribute('aria-label', s.label + (dir < 0 ? ' 向左滚动' : ' 向右滚动'));
        step.onclick = () => body.scrollBy({left:dir * body.clientWidth, behavior:'smooth'});
        controls.append(step);
      }
      head.insertBefore(controls, more);
      const update = () => {
        controls.hidden = body.scrollWidth <= body.clientWidth;
        controls.firstChild.disabled = body.scrollLeft <= 1;
        controls.lastChild.disabled = body.scrollLeft + body.clientWidth >= body.scrollWidth - 1;
      };
      body.onscroll = update;
      const resize = new ResizeObserver(update);
      resize.observe(body);
      observers.push(resize);
    `,
    board: `
      if (rows.length > boardLimit) {
        const toggle = button('', 'more');
        function fold(open) {
          expanded.set(s,open);
          for (const item of rows.slice(boardLimit)) item.row.hidden = !open;
          toggle.setAttribute('aria-expanded', String(open));
          toggle.textContent = open ? '收起' : '展开剩余 ' + (rows.length - boardLimit) + ' 项';
        }
        toggle.onclick = () => fold(!expanded.get(s));
        fold(expanded.get(s) ?? false);
        panel.append(toggle);
      }
    `,
}

function sectionFront(template: NavTemplate) {
    return `
    function jump(s, panel, before) {
      const btn = button(s.label, 'jump');
      btn.onclick = () => {
        before?.();
        panel.scrollIntoView({block:'start'});
        panel.querySelector('h2 > *').focus({preventScroll:true});
      };
      return btn;
    }
    highlights.forEach((s, i) => {
      const panel = el('section','topic');
      const head = el('div','topic-head');
      const heading = el('h2');
      heading.title = s.path;
      heading.append(anchor(s.link.hash, s.label));
      const more = anchor(s.link.hash, '全部 ' + s.pool.length + ' ›');
      more.className = 'see';
      more.setAttribute('aria-label', '浏览分类 ' + s.label + '，共 ' + s.pool.length + ' 个站点');
      head.append(heading, more);
      const body = el(layout === 'list' ? 'ul' : 'div', layout);
      const rows = s.pool.slice(0, capacity);
      panel.append(head, body);
      front.append(panel);
      place(body, rows);
      ${panels[template] ?? ''}
    });`
}

/** 主页使用页签，星轨使用可翻页的图标桌面。按分组轮取，首屏不被大目录占满。 */
function homeTabs() {
    return `
    const tabs = el('div','desk-tabs');
    const desk = el('div','tiles wide');
    const caption = el('div','desk-caption');
    const open = anchor('', '');
    caption.append(open);
    front.append(tabs,desk,caption);
    function activate(group) {
      restoreRows();
      picked = group;
      Array.from(tabs.children).forEach((btn,i) => btn.setAttribute('aria-pressed',String(highlights[i] === group)));
      place(desk,group.pool.slice(0,capacity));
      open.href = group.link.hash;
      open.textContent = '浏览全部 ' + group.pool.length + ' 个站点 ›';
    }
    for (const group of highlights) {
      const btn = button(group.label,'choose');
      btn.onclick = () => activate(group);
      tabs.append(btn);
    }
    activate(picked ?? highlights[0]);`
}

function launcher() {
    return `
    const controls = side;
    const desk = el('div','orbit');
    const caption = el('div','desk-caption');
    const pageLabel = el('span','page-label');
    const choices = [null, ...highlights];
    for (const s of choices) {
      const choose = button(s ? s.label : '全部站点', 'choose');
      choose.setAttribute('aria-pressed',String(s === picked));
      choose.onclick = () => {
        picked = s;
        deskPage = 0;
        refreshDesk();
      };
      controls.append(choose);
    }
    front.append(desk, caption);
    const previous = button('‹','step'), next = button('›','step');
    previous.setAttribute('aria-label','上一屏');
    next.setAttribute('aria-label','下一屏');
    previous.onclick = () => { deskPage--; refreshDesk(); };
    next.onclick = () => { deskPage++; refreshDesk(); };
    function refreshDesk() {
      restoreRows();
      const pool = picked ? picked.pool : mixed;
      const max = Math.ceil(pool.length / capacity);
      Array.from(controls.children).forEach((btn, i) => btn.setAttribute('aria-pressed',String(choices[i] === picked)));
      place(desk, pool.slice(deskPage * capacity, (deskPage + 1) * capacity));
      caption.replaceChildren();
      if (picked) caption.append(anchor(picked.link.hash, '进入' + picked.label + ' ›'));
      if (max > 1) {
        pageLabel.textContent = (deskPage + 1) + ' / ' + max;
        previous.disabled = !deskPage;
        next.disabled = deskPage + 1 === max;
        caption.append(previous, pageLabel, next);
      }
    }
    refreshDesk();`
}

export function frontScript(template: NavTemplate, limit: number) {
    const sidebar = ['grid', 'list', 'orbit'].includes(template)
    return `
  const layout = document.body.dataset.template;
  const capacity = ${NAV_FRONT_SIZE[template]};
  // 只有一个纯容器时，首页展示下一层的多个分区，仍可沿完整路径进入容器。
  let topics = roots;
  while (topics.length === 1 && !topics[0].links.length && topics[0].children.length) {
    topics = topics[0].children;
  }
  const highlights = topics.slice(0, ${limit});
  const topicSet = new Set(topics);
  const expanded = new Map();
  const moved = new Map();
  const front = el('div','front');
  const side = el('nav','front-nav');
  side.setAttribute('aria-label','首页分类');
  directory.append(front);
  ${sidebar ? template === 'orbit' ? "document.querySelector('.console').append(side);" : "document.querySelector('.layout').prepend(side);" : ''}
  function el(tag, className) {
    const node = document.createElement(tag);
    node.className = className;
    return node;
  }
  function button(label, className) {
    const node = el('button',className);
    node.textContent = label;
    return node;
  }
  // 每个站点只挂载一次，图标队列、键盘行为和点击上报沿用原链接。
  function place(container, items) {
    for (const {row} of items) {
      const marker = document.createComment('');
      moved.set(row, marker);
      row.replaceWith(marker);
      row.hidden = false;
      container.append(row);
    }
  }
  function restoreRows() {
    for (const [row, marker] of moved) marker.replaceWith(row);
    moved.clear();
  }
  // 预序输入保证祖先先出现，根节点没有直属书签也可以直达后代。
  for (const s of folders.values()) {
    s.root = topicSet.has(s) ? s : s.parent?.root;
    if (!s.root) continue;
    if (s.root === s) s.pool = [];
    for (const item of s.links) s.root.pool.push(item);
  }
  let picked = null;
  ${template === 'orbit' ? `
  let deskPage = 0;
  const mixed = [];
  let remaining = topics;
  for (let i = 0; remaining.length; i++) {
    remaining = remaining.filter(s => s.pool.length > i);
    for (const s of remaining) mixed.push(s.pool[i]);
  }
  // 首屏优先放常用栏以外的站点，翻页仍能浏览全部。
  if (shortcuts) {
    const pinned = new Set(Array.from(shortcuts.querySelectorAll('a'), a => a.href));
    const tail = [];
    let end = 0;
    for (const item of mixed) {
      if (pinned.has(item.row.href)) tail.push(item);
      else mixed[end++] = item;
    }
    for (const item of tail) mixed[end++] = item;
  }` : ''}
  const observers = [];
  let onFront = false;
  function displayFront(home) {
    side.hidden = front.hidden = !home;
    if (home && onFront) return;
    for (const observer of observers.splice(0)) observer.disconnect();
    onFront = home;
    restoreRows();
    front.replaceChildren();
    side.replaceChildren();
    if (!home) return;
    ${template === 'orbit' ? launcher() : template === 'home' ? homeTabs() : sectionFront(template)}
  }
  `
}

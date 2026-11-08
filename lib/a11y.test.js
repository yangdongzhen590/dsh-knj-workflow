/**
 * dsh-knj-workflow 可访问性回归测试（node:test，零依赖）
 * 覆盖审计 P1 的前三项：
 *  1. ⓘ 长说明点击/聚焦可展开（不再只有 hover 的原生 title）
 *  2. toast 带 role=status + aria-live，读屏能念出
 *  3. 表格行 / 看板卡能 Tab 聚焦、Enter/Space 打开详情
 * 运行：node --test lib/a11y.test.js
 *
 * 说明：client.js 是浏览器 bundle（window.__ModuleLoader__.load 包装），无构建链。
 * 结构类断言直接对产物源码做匹配；toast 这类纯函数用伪造 document 真跑一遍。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const src = readFileSync(join(import.meta.dirname, 'client.js'), 'utf8');

test('hint()：渲染的是可聚焦包装 + 可展开的说明弹层，而不是只有一个 title', () => {
  const start = src.indexOf('function hint(text)');
  assert.ok(start > 0, '找不到 hint()');
  const body = src.slice(start, start + 900);
  assert.match(body, /className: 'knj-hint'/, '包装仍用 .knj-hint（样式与既有测试依赖）');
  assert.match(body, /tabIndex: 0/, 'ⓘ 必须能 Tab 聚焦');
  assert.match(body, /title: text/, 'hover 的原生 title 保留（鼠标用户零延迟）');
  assert.match(body, /className: 'knj-hint-pop'/, '必须渲染可展开的说明弹层');
  assert.match(body, /classList\.toggle\('on'\)/, '点击/回车切换展开态');
  assert.match(body, /onBlur/, '焦点离开时收起');
});

test('hint 弹层有对应 CSS：默认隐藏，.on / :focus-visible 时显示', () => {
  assert.match(src, /\.knj-hint-pop\{display:none/, '弹层默认隐藏');
  assert.match(src, /\.knj-hint\.on \.knj-hint-pop,\.knj-hint:focus-visible \.knj-hint-pop\{display:block\}/, '展开态与键盘聚焦态都要显示');
});

test('toast 带 role=status 与 aria-live（读屏可见）', () => {
  const start = src.indexOf('function toast(msg)');
  assert.ok(start > 0, '找不到 toast()');
  const body = src.slice(start, start + 500);
  assert.match(body, /'role', 'status'/, 'toast 需要 role=status');
  assert.match(body, /'aria-live', 'polite'/, 'toast 需要 aria-live');
  assert.match(body, /'aria-atomic', 'true'/, '整条替换播报，避免只念增量');
});

test('toast 运行时真的把三个无障碍属性写到元素上', () => {
  const created = [];
  const prevDocument = globalThis.document;
  globalThis.document = {
    createElement: () => {
      const attrs = {};
      const el = { attrs, textContent: '', removed: false,
        setAttribute(k, v) { attrs[k] = String(v); },
        remove() { this.removed = true; } };
      created.push(el);
      return el;
    },
    body: { appendChild() {} },
  };
  try {
    const start = src.indexOf('function toast(msg)');
    const end = src.indexOf('\n\t\t}', start) + 4;
    const fnSrc = src.slice(start, end);
    const toast = new Function(`${fnSrc}; return toast;`)();
    toast('已归档');
  } finally {
    globalThis.document = prevDocument;
  }
  const el = created[0];
  assert.equal(el.attrs.role, 'status');
  assert.equal(el.attrs['aria-live'], 'polite');
  assert.equal(el.attrs['aria-atomic'], 'true');
  assert.equal(el.textContent, '已归档');
});

test('表格行可键盘打开：tabIndex=0 + Enter/Space → onOpenDetail', () => {
  const start = src.indexOf("return react.createElement('tr', { key: t.id, tabIndex: 0");
  assert.ok(start > 0, '表格行需要 tabIndex=0，否则键盘用户无法选中');
  const body = src.slice(start, start + 420);
  assert.match(body, /'aria-label': `打开任务：\$\{t\.title\}`/, '行需要可读名称');
  assert.match(body, /e\.key === 'Enter' \|\| e\.key === ' '/, 'Enter/空格都要能打开');
  assert.match(body, /open\(\)/, '键盘分支要复用同一个 open()');
});

test('看板卡可键盘打开：role=button + tabIndex=0 + Enter/Space', () => {
  const start = src.indexOf("tabIndex: 0, role: 'button', 'aria-label': `打开任务：${t.title}`");
  assert.ok(start > 0, '看板卡需要 role=button + tabIndex=0');
  const body = src.slice(start, start + 600);
  assert.match(body, /e\.key === 'Enter' \|\| e\.key === ' '/, 'Enter/空格都要能打开');
  assert.match(body, /closest\('button'\)/, '点卡内小按钮时不应触发打开详情');
});

test('焦点可见：行与卡片都用 box-shadow 画焦点环（宿主会把 outline 颜色置透明）', () => {
  // 实测：DSH 宿主对 :focus-visible 的 outline 颜色是 transparent，
  // 只写 outline 等于没有焦点提示，所以必须同时落 box-shadow。
  assert.match(src, /\.knj-tbl tbody tr:focus-visible\{[^}]*box-shadow:inset 0 0 0 2px var\(--knj-accent\)/, '表格行焦点环');
  assert.match(src, /\.knj-kcard:focus-visible\{[^}]*box-shadow:0 0 0 2px var\(--knj-accent\)/, '看板卡焦点环');
  assert.match(src, /\.knj-tbl tbody tr:focus-visible \.row-actions\{opacity:1\}/, '聚焦行时操作列要显形');
});

test('弹层：补 role=dialog / aria-modal / aria-label，并处理 Esc 与焦点圈定', () => {
  const start = src.indexOf('function installDialogA11y()');
  assert.ok(start > 0, '缺少 installDialogA11y()');
  const body = src.slice(start, start + 3600);
  assert.match(body, /setAttribute\('role', 'dialog'\)/, '可见弹层要声明 role=dialog');
  assert.match(body, /setAttribute\('aria-modal', 'true'\)/, '模态弹层要声明 aria-modal');
  assert.match(body, /setAttribute\('aria-label', text\)/, '没有 label 时用 .knj-head 的 h2 兜底');
  assert.match(body, /e\.key === 'Escape'/, 'Esc 必须能关闭');
  assert.match(body, /\.knj-close'\)/, 'Esc 优先走 .knj-close');
  assert.match(body, /\^\(取消\|返回\|关闭\)\$/, '没有 .knj-close 时退回「取消/返回/关闭」按钮');
  assert.match(body, /e\.key !== 'Tab'/, 'Tab 必须圈定在面板内');
  assert.match(body, /back\.focus\(\{ preventScroll: true \}\)/, '关闭后要把焦点还给打开前的元素');
  assert.match(body, /MutationObserver/, '显隐靠 observer 跟随，不依赖各弹层各自实现');
});

test('installDialogA11y 幂等：重复调用只装一次', () => {
  const start = src.indexOf('function installDialogA11y()');
  const body = src.slice(start, start + 400);
  assert.match(body, /installDialogA11y\.done/, '需要一个 done 标记防止重复绑定监听');
});

test('窄屏断点与减少动效偏好都有实现', () => {
  assert.match(src, /@media \(max-width: 900px\)\{/, '缺 900px 断点');
  assert.match(src, /@media \(max-width: 640px\)\{/, '缺 640px 断点');
  assert.match(src, /@media \(prefers-reduced-motion: reduce\)/, '缺 prefers-reduced-motion 兜底');
  assert.match(src, /\.knj-panel\{width:100%!important;max-height:100vh!important;border-radius:0\}/, '窄屏弹层要铺满，否则 400px 面板在手机上必然溢出');
  assert.match(src, /\.knj-ge-palette\{display:none\}/, '窄屏隐藏左侧节点栏，给画布让位');
});

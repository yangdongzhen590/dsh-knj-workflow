/**
 * dsh-knj-workflow UI 文案/交互回归测试（node:test，零依赖）
 * 覆盖（对应最近一轮 UI 优化验收）：
 *  - 页签名：「任务」→「流程运行」、「工作流」→「流程设计」（WorkbenchView 主看板 + 旧 Overlay + 侧边栏入口）
 *  - 流程运行（任务 tab）按钮布局参考流程设计：列表头部出现「共 N 个任务」计数行，动作按钮成组右对齐
 *  - 流程设计列表：点击标题（.knj-item-title）进入编辑页面
 * 运行：node --test lib/ui-regression.test.js
 *
 * 说明：client.js 是浏览器 bundle（window.__ModuleLoader__.load 包装），无构建链、
 * 直接维护 lib/ 产物；UI 行为（React 组件）不在纯函数测试范围内，这里对产物源码做
 * 结构断言，保证「改名/加行/加交互」后不回归。改 UI 时若命中断言，需同步更新本文件。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const src = readFileSync(join(import.meta.dirname, 'client.js'), 'utf8');

// ---- 调度器工作流任务直达 ----

test('UI：接收调度器工作流任务事件并打开指定流程任务详情', () => {
  assert.match(src, /dsh-knj-workflow:open-task/);
  assert.match(src, /api\('\/tasks\/' \+ taskId\)/);
  assert.match(src, /openDevBoard\(\)/);
  assert.match(src, /pendingScheduledWorkflowTask/);
  assert.match(src, /this\.openTaskDetail\(pendingScheduledWorkflowTask\)/);
});

// ---- 页签名 ----

test('UI：主看板（WorkbenchView）两个页签命名为「流程运行」/「流程设计」', () => {
  // knj-wb-tab 的任务/工作流两个页签
  assert.match(src, /knj-wb-tab' \+ \(tab === 'tasks' \? ' on' : ''\), onClick: \(\) => this\.setState\(\{ tab: 'tasks' \}\) \}, '流程运行'/);
  assert.match(src, /knj-wb-tab' \+ \(tab === 'workflows' \? ' on' : ''\), onClick: \(\) => this\.setState\(\{ tab: 'workflows' \}\) \}, '流程设计'/);
});

test('UI：旧 Overlay 两个页签同步命名为「流程运行」/「流程设计」', () => {
  assert.match(src, /knj-tab' \+ \(tab === 'tasks' \? ' on' : ''\), onClick: \(\) => this\.setState\(\{ tab: 'tasks' \}\) \}, '流程运行'/);
  assert.match(src, /knj-tab' \+ \(tab === 'workflows' \? ' on' : ''\), onClick: \(\) => this\.setState\(\{ tab: 'workflows' \}\) \}, '流程设计'/);
});

test('UI：左侧栏入口文案/无障碍属性为「流程设计」', () => {
  assert.match(src, /const WORKFLOW_ENTRY_LABEL = '流程设计'/);
  assert.match(src, /const WORKFLOW_ENTRY_TITLE = '打开流程设计看板/);
  assert.match(src, /target\.setAttribute\('aria-label', WORKFLOW_ENTRY_LABEL\)/);
  assert.match(src, /target\.setAttribute\('title', WORKFLOW_ENTRY_TITLE\)/);
});

// ---- 左侧栏入口位置：宿主「全局面板」列表（nav）内，与自动化任务/上下文洞察/记忆系统同组 ----
// 缺陷（用户报）：入口贴在新会话按钮正下方，和「自动化任务」「上下文洞察」「记忆系统」不在一组。
// 宿主 SidebarRoot 把所有插件入口编排在 nav[class*="panelList"] 里（插件/自动化任务/上下文洞察/
// 记忆系统/技能管理/更多）；root 的直接子级只有 newSessionRow / scrollRegion / footArea，
// 插成 root 子级永远进不了这一组。宿主 0.2.2 的 slot `sidebar.panellist` 只接受图标渲染器，
// 且点行时走 layout.selectPanel(id)（未注册 main 面板会 throw），故仍走 DOM，但整行克隆原生面板行。
test('UI：左侧栏入口插进宿主「全局面板」列表 nav（与其它插件入口同组），不再是 root 直接子级', () => {
  // ① 定位「全局面板」nav：CSS Module 哈希只能子串匹配，nav 在侧栏内唯一
  assert.match(src, /const panelListNav = \(r\) => \{/, '应有「全局面板」列表 nav 的解析函数');
  assert.match(src, /class\*="panelList"/, '应识别宿主 nav 的 panelList 类名（与哈希前缀无关）');
  // ② 克隆原生面板行：类名/结构/宽窄态/折叠态跟随宿主，宿主换哈希也免疫
  assert.match(src, /const buildNavEntry = \(nav\) => \{/, '应克隆原生面板行，而不是新造一个按钮');
  assert.match(src, /proto\.cloneNode\(true\)/, '必须克隆原生 panelEntry 行');
  assert.match(src, /!\/panelEntryActive\/\.test\(name\)/, '克隆行必须去掉原行的选中态，否则本入口会像被选中');
  assert.match(src, /workflowEntryIcon\(iconSize\)/, '图标尺寸要跟随原生面板图标，不写死 16');
  // ③ 插入落点：nav 内、『更多』之前；锚点只认结构（aria-haspopup="menu"），不认文案
  assert.match(src, /nav\.insertBefore\(row, anchor\)/, '入口必须插进 nav，而不是 root');
  assert.match(src, /button\[aria-haspopup="menu"\]/, '『更多』按钮是唯一稳定锚点（切语言/取消固定都不受影响）');
});

test('UI：nav 不可用时退回顶部固定区（入口始终可达）', () => {
  assert.match(src, /const buildLegacyEntry = \(\) => \{/, 'nav 缺失时应有兜底入口');
  assert.match(src, /const fallback = ensureEntry\('legacy'\);/, '兜底路径必须显式取 legacy 形态');
  assert.match(src, /const isInTopRegion = \(r, scroll\) => \{/, '兜底仍要判定「是否在滚动区之前的顶部固定区」');
  assert.match(src, /entry\.compareDocumentPosition\(scroll\)/, '兜底自愈判定依赖与滚动区的文档顺序');
  assert.match(src, /root\.insertBefore\(fallback, anchor !== null \? anchor : null\)/, '兜底插到顶部锚点之前');
});

test('UI：root 级 observer 真正 observe 到侧栏根（含 subtree，nav 内部变化也看得见）', () => {
  // 缺陷：旧实现 new 了 rootObserver 却从未 observe(root)，注释宣称的「root 级自愈」是死代码。
  // 入口插进 nav 之后，React 重渲染 nav 会移除外部节点；只 observe(root,{childList}) 看不到
  // nav 内部增删，必须带 subtree。
  assert.match(src, /rootObserver\.observe\(root, \{ childList: true, subtree: true \}\)/, 'root 级 observer 必须真正 observe 侧栏根且带 subtree');
  assert.match(
    src,
    /function observeRoot\(\) \{[\s\S]{0,200}rootObserver\.disconnect\(\);[\s\S]{0,160}rootObserver\.observe\(root, \{ childList: true, subtree: true \}\);/,
    'root 被 shell 重建时应先 disconnect 再 observe 新根',
  );
  assert.match(src, /placed = placeEntry\(root\);[\s\S]{0,120}if \(placed\) observeRoot\(\);/, '每次落位成功后重新挂 root 级观察');
});

// ---- 流程运行（任务 tab）按钮布局参考流程设计 ----

test('UI：流程运行（任务 tab）列表头部出现「共 N 个任务」计数行（对齐流程设计列表头）', () => {
  assert.match(src, /`共 \$\{tasks\.length\} 个任务`/);
});

test('UI：流程运行头部按钮成组右对齐（归档 + 新建任务，gap 6，与流程设计列表头同款）', () => {
  // 任务 tab 内容区的动作按钮组：归档 + 新建任务，与 SidebarWorkflowsTab 列表头（gap:6/marginBottom:0）一致
  const taskActions = src.match(/'归档', react\.createElement\('span', \{ style: \{ fontSize: 11, opacity: \.7 \} \}, `\(\$\{archived\.length\}\)`\)\),\s*react\.createElement\('button', \{ className: 'knj-btn primary', onClick: \(\) => openNewTaskModal\(\) \}, icon\('plus'\), '新建任务'\)/);
  assert.ok(taskActions, '任务 tab 头部应含「归档 (N) + 新建任务」成组按钮');
  // 组容器与流程设计列表头同款：gap 6 / marginBottom 0
  // 用 indexOf 取 WorkbenchView 任务 tab 的第一处（SidebarTasksTab 是遗留死代码，gap 8 不算数）
  const firstCount = src.indexOf('共 ${tasks.length} 个任务');
  const groupCtx = src.slice(Math.max(0, firstCount - 400), firstCount + 900);
  assert.match(groupCtx, /gap: 6, marginBottom: 0/);
});

test('UI：流程运行头部不再把「新建任务」堆在主看板顶栏（已移入列表头部组）', () => {
  // WorkbenchView 顶栏（knj-board-head 内）不应再有无条件的新建任务按钮；
  // 新建任务按钮只出现在任务 tab 内容区的列表头（openNewTaskModal 调用点唯一化由上面两条保证）。
  const boardHead = src.slice(src.indexOf("const head = react.createElement('div', { className: 'knj-board-head' }"), src.indexOf('let body;'));
  assert.ok(!boardHead.includes("openNewTaskModal()"), '主看板顶栏不应再直接渲染新建任务按钮');
});

// ---- 流程设计列表标题点击进编辑 ----

test('UI：流程设计列表点击标题（.knj-item-title）进入编辑页面', () => {
  assert.match(src, /className: 'knj-item-title', title: '点击进入编辑', onClick: \(\) => this\.setState\(\{ editing: w \}\) \}, w\.name/);
});

// ---- 画布编辑器：切换选中节点时属性面板必须重建（bug：编码框残留上一节点编码）----

test('UI：节点属性面板根元素以 node.id 为 key（切换节点时整树重建，defaultValue 控件不残留）', () => {
  assert.match(src, /return react\.createElement\('div', \{ key: node\.id, className: 'knj-ge-props-inner' \},/);
});

test('UI：修改节点编码成功后同步 selectedId（避免选中节点"失联"导致面板闪空）', () => {
  assert.match(src, /selectedId: this\.state\.selectedId === oldId \? newId : this\.state\.selectedId/);
});

// ---- 人工审批文件/目录预览（file/dir 输出类型 + displayFrom 双模式 + openPreview）----

test('UI：输出字段类型下拉提供 file / dir（审批按类型渲染为文件入口）', () => {
  assert.match(src, /\{ value: 'file' \}, 'file'/);
  assert.match(src, /\{ value: 'dir' \}, 'dir'/);
});

test('UI：审批卡支持 openPreview（文件路径 displayFrom 直开 + file/dir 字段预览）', () => {
  assert.match(src, /async openPreview\(path, label, scope = 'human'\)/);
  assert.match(src, /looksLikePathStr\(displayFrom\)/); // displayFrom 双模式：节点 id / 文件路径
  assert.match(src, /renderMarkdown\(/); // md 简易渲染
  assert.match(src, /isDir: !!r\.isDir, entries: r\.entries/); // Host 目录返回接入
});

test('UI：审批展示产物中 file/dir 类型字段整行可点击（点名称即预览，无独立按钮）', () => {
  assert.match(src, /\(t === 'file' \|\| t === 'dir'\) && typeof v === 'string'/);
  assert.match(src, /role: 'button', tabIndex: 0/); // 名称行作为可点击元素
  assert.match(src, /f\.isDir \|\| !this\.tryOpenSidebar\(f\.value, f\.key\)/); // 文件→侧栏预览，目录→内嵌浏览
});

test('UI：审批预览优先接入 dsh-better-sidebar（tryOpenSidebar 同步 openTab editor，失败回退内嵌）', () => {
  assert.match(src, /tryOpenSidebar\(path, label\)/);
  assert.match(src, /_ctx && _ctx\.get \? _ctx\.get\('betterSidebar'\) : null/); // 动态取 betterSidebar 服务，未装时回退
  assert.match(src, /type: 'editor', path: abs/); // 打开内置 editor tab（md/图片/PDF/代码现成渲染）
  assert.match(src, /if \(!this\.tryOpenSidebar\(displayFrom, displayFrom\)\)/); // 路径直开按钮接入
  assert.match(src, /f\.isDir \|\| !this\.tryOpenSidebar\(f\.value, f\.key\)/); // file/dir 字段按钮接入
  assert.match(src, /e\.isDir \|\| !this\.tryOpenSidebar\(e\.path, e\.name\)/); // 目录条目「查看」接入
});

test('UI：任务详情支持「运行效果图」视图（流程图/列表切换 + SVG 画布 + 点击节点详情）', () => {
  assert.match(src, /viewMode: 'graph'/); // 默认流程图模式
  assert.match(src, /'流程进度'/); // 进度区标题
  assert.match(src, /\$\{steps\.length\} 阶段/); // 计数改为 label 行右侧的 X 阶段（不再挤进标题括号）
  assert.match(src, /className: 'knj-seg'/); // 流程图/列表改为分段控件
  assert.match(src, /renderRunCanvas\(\)/); // 画布渲染方法存在
  assert.match(src, /runSvgNode\(n, status, typeColor, zoom\)/); // 节点 SVG（类型定底 + 状态）
  assert.match(src, /arrowShape\(route\.ax, route\.ay, route\.dx, route\.dy/); // 连线末端手工画箭头（可靠尺寸）
  assert.match(src, /graphZoom/); // 缩放/适应控件
  assert.match(src, /viewBox: `0 0 \$\{W\} \$\{H\}`/); // 缩放时 viewBox 保留完整坐标系，禁止裁掉右/下流程节点
  assert.match(src, /preserveAspectRatio: 'xMinYMin meet'/); // 从左上完整适配画布
  assert.match(src, /startRunCanvasPan\(e\)/); // 空白区域按住拖动画布
  assert.match(src, /scrollLeft = this\._runPan\.left - dx/); // 拖动实际平移原生滚动视口
  assert.match(src, /cursor: 'grab'/); // 视觉提示可拖
  assert.match(src, /onMouseDown: \(e\) => e\.stopPropagation\(\)/); // 节点点击不触发画布拖动
  assert.match(src, /width:min\(920px,94vw\);maxHeight:'88vh'|width: 'min\(920px, 94vw\)', maxHeight: '88vh'/, '工作台弹窗扩容');
  assert.match(src, /this\.renderRunCanvas\(\)/); // 流程进度区在 graph 模式渲染画布
  assert.match(src, /steps\.map\(\(s, i\) => this\.renderNodeCard/); // 列表模式保留原卡片
});

test('UI：子会话查看在点击时动态获取 sessions / uiWorkspace 服务，并经版本适配助手跳转（DSH 0.2.x 已无 refreshSubagents）', () => {
  assert.match(src, /function getSessionsService\(\)/);
  assert.match(src, /function getUiWorkspaceService\(\)/);
  assert.match(src, /_ctx\?\.get\?\.\(name\) \|\| cached/); // 动态取服务，避免 apply 初始 null 永久缓存
  assert.match(src, /const sessions = getSessionsService\(\)/);
  assert.match(src, /openSessionById\(sessions, uiWorkspace, childId\)/); // AI 助手「查看」
  assert.match(src, /jumpToSubagentSession\(sessions, uiWorkspace, childId, task\.parentSessionId\)/); // 节点「查看」
  assert.match(src, /sessions\.refreshProjections\(parentSessionId\)/); // 0.2.x 目录刷新
});

test('UI：运行态状态推导与状态色表存在（镜像 graph.js deriveRunGraphStates）', () => {
  assert.match(src, /function knjDeriveRunStates\(task\)/); // 客户端推导（human/gateway/start/end 补全）
  assert.match(src, /waiting: \{ label: '人工待审'/); // 展示态：人工待审
  assert.match(src, /passed: \{ label: '已执行'/); // 展示态：已过（start/gateway）
  assert.match(src, /renderGraphDetail\(\)/); // 点节点详情（含产物/错误/重跑/子会话）
  assert.match(src, /loadStageResult\(stageId\)/); // 详情懒加载 stage 产物
});

test('UI：连线正交避让路由存在（routeEdge + flowObstacles，编排画布与运行图共用）', () => {
  assert.match(src, /function routeEdge\(sx, sy, tx, ty, obstacles/); // 避让路由（镜像 graph.js）
  assert.match(src, /function flowObstacles\(nodes, fromId, toId\)/); // 障碍卡（端点除外 + 留白）
  assert.match(src, /function flowPorts\(f, t(?:, slot)?/); // 进出端口按目标方向与入边槽位选择（汇聚箭头不重叠）
  assert.match(src, /routeEdge\(sx, sy, tx, ty, flowObstacles\(wf\.nodes/); // 编排画布接线（普通边 + human 边）
  assert.match(src, /routeEdge\(sx, sy, tx, ty, flowObstacles\(nodes, ln\.from, ln\.to\), 13\)/); // 运行图接线 + 箭头尾部回缩
});

// ---- 新建任务弹窗：需求描述非必填 + 去标题 + 大文本 + 文件导入（OpenSpec: update-knj-task-requirement-input）----

test('UI：需求描述标签改为「可选」，标题输入框整块移除', () => {
  assert.match(src, /className: 'knj-labelrow' \},\s*react\.createElement\('span', \{ className: 'knj-form-label' \}, '需求描述'\)/, '标签行应含「需求描述」');
  assert.match(src, /className: 'knj-aside knj-mono' \}, `\$\{fmtChars\(chars\)\} 字`\)/, 'label 行右侧显示实时字数（可选与否靠占位文案与字数表达）');
  assert.ok(!/'需求描述（可选）'/.test(src), '不得再把「（可选）」塞进 label 文字');
  assert.ok(!/需求描述（必填）/.test(src), '不得再出现「需求描述（必填）」');
  assert.ok(!/标题（创建后自动总结/.test(src), '标题输入区应移除（自动生成的假承诺文案一并消失）');
  assert.ok(!/留空则创建后自动总结/.test(src), '标题输入框应移除');
});

test('UI：提交按钮不再以「需求描述非空」为门槛（真非必填），但文件上传中不得提交', () => {
  assert.match(src, /disabled: busy \|\| !workflowId \|\| uploadingAny \|\| this\.state\.uploadingAtt > 0, onClick: \(\) => this\.submit\(\)/,
    '创建按钮 disabled 只应依赖 busy / workflowId / 上传中状态（上传中提交会静默丢文件）');
  assert.ok(!/!description\.trim\(\) \|\| !workflowId/.test(src), '旧门槛必须移除');
  assert.match(src, /if \(Object\.values\(this\.state\.uploading\)\.some\(Boolean\) \|\| this\.state\.uploadingAtt > 0\) \{ toast\('文件上传中/, 'submit 内也要有兜底守卫（附件在途同样拦）');
});

test('UI：文件入参在读取前先按体积前置校验（别先把几百 MB 读成 base64 再等 Host 报错）', () => {
  assert.match(src, /const FILE_INPUT_MAX_BYTES = 32 \* 1024 \* 1024/, '应有与 Host 对齐的单文件上限');
  assert.match(src, /file\.size > FILE_INPUT_MAX_BYTES/, '上传前按体积拒绝');
  assert.match(src, /if \(!file \|\| this\.state\.uploading\[param\]\) return;/, '同一参数并发上传要短路');
});

test('UI：标题由 Host 依需求描述自动生成（客户端不再提交 title）', () => {
  assert.match(src, /const body = \{ workflowId \};/, '提交体不再含 title');
  assert.ok(!/body\.title/.test(src), '客户端不得提交 title（Host 侧 deriveTaskTitle 统一生成）');
});

test('UI：文件入参 = 选文件上传 → 只把 uploadId 交 Host（不再把文件内容塞进描述）', () => {
  assert.match(src, /async selectFileInput\(param, file\)/, '应有按参数上传的方法');
  assert.match(src, /api\('\/uploads', \{ method: 'POST'/, '上传走 /uploads 暂存');
  assert.match(src, /body\.fileInputs = files;/, '提交时只交 fileInputs（uploadId + name），不含文件内容');
  assert.match(src, /clearFileInput\(param\)/, '应能清除已选文件');
  assert.match(src, /onChange: \(e\) => patch\(i, \{ type: e\.target\.value \}\)/, '编辑器应能声明参数类型（文本/文件）');
  assert.match(src, /renderInputsPanel\(wf\)/, '编辑器应有任务输入参数声明面板');
  // 旧机制必须彻底消失（避免两套"文件进工作流"并存）
  for (const gone of [/requirement\/extract/, /importFiles\(/, /knj-src-chip/, /removeRequirementSource/]) {
    assert.ok(!gone.test(src), `旧的文件导入机制应已移除：${gone}`);
  }
});

test('UI：需求描述区提供字数统计、放大编辑与超阈值落盘提示', () => {
  assert.match(src, /Array\.from\(description\)\.length/, '真实字符数（码点）统计');
  assert.match(src, /icon\('maximize'\), '放大编辑'/, '大文本可放大编辑（图标 + 文字，不再用 ⤢ 字符）');
  assert.match(src, /全屏编辑需求描述/, '放大编辑覆盖层');
  assert.match(src, /将随任务落盘/, '超阈值提示落盘 + 节点按需读取');
});

test('UI：任务详情展示完整需求（默认折叠 + 展开全文 + 复制 + 需求文件入口）', () => {
  assert.match(src, /renderRequirement\(\)/, '详情渲染需求区');
  assert.match(src, /'展开全文'/, '长需求默认折叠');
  assert.match(src, /copyRequirement\(/, '可复制全文');
  assert.match(src, /task\.descriptionFile/, '大文本指向落盘的需求文件');
  assert.match(src, /knj-req-pre/, '需求正文容器');
});

test('UI：看板搜索改为 Host 全量查询（?q=），客户端不再依赖列表 description', () => {
  assert.match(src, /api\('\/tasks\?q=' \+ encodeURIComponent/, '搜索走 Host 过滤');
  assert.match(src, /onSearchChange\(e\.target\.value\)/, '输入即触发（防抖）');
  assert.match(src, /searchHits/, '结果单列存放，不与轮询列表混用');
  assert.ok(!/function matchesBoardSearch/.test(src), 'Host 接管全文搜索后客户端过滤函数成为死代码，应移除');
});

test('UI：搜索首键不得显示「匹配 0 个任务」（改词即清旧结果 + 显示搜索中）', () => {
  assert.match(src, /this\.setState\(\{ search: value, searchHits: null, searchBusy: /,
    '关键词一变就清掉旧结果，history 不得当当前结果显示');
  assert.match(src, /this\.state\.searchHits === null \? '搜索中…'/, '结果未回来时显示「搜索中…」而不是 0 个匹配');
  assert.match(src, /this\.setState\(\{ searchBusy: false \}\); return;/, '过期响应回来也要复位 searchBusy');
});

test('UI：需求阈值/体积提示常量是 Host 常量的镜像（防两处漂移）', () => {
  const reqSrc = readFileSync(join(import.meta.dirname, 'requirement.js'), 'utf8');
  const uploadsSrc = readFileSync(join(import.meta.dirname, 'uploads.js'), 'utf8');
  const hostMax = reqSrc.match(/export const INLINE_MAX = (\d+)/);
  const clientMax = src.match(/const REQ_INLINE_MAX = (\d+)/);
  assert.ok(hostMax, 'lib/requirement.js 应导出 INLINE_MAX');
  assert.ok(clientMax, 'client.js 应有镜像常量 REQ_INLINE_MAX（仅用于提示文案）');
  assert.equal(clientMax[1], hostMax[1], '两处阈值必须一致：落盘判定在 Host，提示文案在客户端');

  const hostBytes = uploadsSrc.match(/export const MAX_UPLOAD_BYTES = (\d+) \* (\d+) \* (\d+)/);
  const clientBytes = src.match(/const FILE_INPUT_MAX_BYTES = (\d+) \* (\d+) \* (\d+)/);
  assert.ok(hostBytes && clientBytes, 'Host 与客户端都应声明单文件字节上限');
  assert.deepEqual(clientBytes.slice(1), hostBytes.slice(1), '单文件上限必须一致（客户端上传前拒绝的依据）');
});

test('UI：内置附件的键名与数量上限是 Host 常量的镜像（防两处漂移）', () => {
  const hostSrc = readFileSync(join(import.meta.dirname, 'attachments.js'), 'utf8');
  const hostKey = hostSrc.match(/export const ATTACHMENTS_INPUT_NAME = '([^']+)'/);
  const clientKey = src.match(/const ATTACHMENTS_INPUT_NAME = '([^']+)'/);
  assert.ok(hostKey, 'lib/attachments.js 应导出 ATTACHMENTS_INPUT_NAME');
  assert.ok(clientKey, 'client.js 应有镜像常量 ATTACHMENTS_INPUT_NAME（详情展示用）');
  assert.equal(clientKey[1], hostKey[1], '附件键名不一致 → 详情里认不出附件，节点却拿的是另一个键');

  const hostMax = hostSrc.match(/export const MAX_ATTACHMENTS = (\d+)/);
  const clientMax = src.match(/const ATTACHMENTS_MAX = (\d+)/);
  assert.ok(hostMax && clientMax, 'Host 与客户端都应声明附件数量上限');
  assert.equal(clientMax[1], hostMax[1], '数量上限必须一致（客户端提示的依据）');
});

test('UI：内置附件不需要任何工作流声明 —— 上传区与提交字段都不得依赖 wfInputs', () => {
  assert.match(src, /this\.renderAttachments\(\)/, '新建任务弹窗应渲染附件区');
  assert.match(src, /renderAttachments\(\) \{[\s\S]{0,2200}type: 'file', multiple: true/, '附件选择器应支持多选');
  assert.match(src, /if \(attachments\.length\) body\.attachments = attachments\.map\(/, '提交时把附件作为顶层数组交给 Host');
  assert.match(src, /attachments: \[\]/, 'state 应有 attachments（不能只存在于 fileInputs 里）');
  // 附件区不得出现在「有声明才渲染」的分支里：`renderTaskInputs` 里没有 renderAttachments 调用
  const taskInputsBody = src.slice(src.indexOf('renderTaskInputs(wfInputs, inputs) {'), src.indexOf('render() {', src.indexOf('renderTaskInputs(wfInputs, inputs) {')));
  assert.ok(!/renderAttachments/.test(taskInputsBody), '附件区不能依赖工作流声明（实测零声明的工作流会让入口消失）');
});

// ---- 弹窗可读性：面板必须是不透明表面 ----
// 缺陷（用户报「新建任务的弹窗是透明的，影响查看弹窗内容」）：
// .knj-panel 原本用 var(--dsw-specific-menu)，它等于 --dsw-menu-surface-fill ——
// 这是**菜单材质**，light #f8f9fa94（≈58% 不透明）、dark #43454a73（≈45% 不透明）。
// 原生菜单材质是配 backdrop-filter: var(--dsw-menu-backdrop-filter)（blur 40px）一起用的
// （见 DSH 原生 ._material_*），弹窗没配模糊，于是整页内容直接透出来盖在文字上。
// 面板因此改用原生 panel 的实心底色 --dsw-alias-bg-layer-1
// （#fff / #232324，与 DSH 原生 ._preview_* 面板同款：bg-layer-1 + elevation 阴影）。
test('UI：弹窗面板 .knj-panel 使用不透明表面（不得再用半透明菜单材质）', () => {
  const rule = src.match(/\.knj-panel\{([^}]*)\}/)?.[1] || '';
  assert.ok(rule, '应存在 .knj-panel 规则');
  assert.doesNotMatch(rule, /--dsw-specific-menu|--dsw-menu-surface-fill/,
    '菜单材质是半透明的（light 58% / dark 45%），当弹窗底会透出页面内容');
  assert.match(rule, /background:\s*var\(--dsw-alias-bg-layer-1\)/,
    '弹窗面板应使用实心表面 --dsw-alias-bg-layer-1（#fff / #232324）');
});

// ---- 说明弹窗可读性：.knj-doc 不得把 .knj-body 的左右内边距清零 ----
// 缺陷（用户报「字段说明左右边距没有预留」，经确认指的是点「字段说明」打开的说明弹窗正文贴边）：
// 两个说明弹窗的 body 都是 class="knj-body knj-doc"（renderGuideModal / renderNodeGuideModal），
// .knj-body 给的是 padding:16px，但 .knj-doc 在样式表里更靠后、同优先级，原本写成
// padding:4px 0 8px —— 整体覆盖后左右直接变 0，正文、分隔线、行内代码块全贴到面板边框。
// 正确写法：只覆盖上下（padding-top / padding-bottom），左右沿用 .knj-body。
function horizontalPadding(value) {
  const parts = value.trim().split(/\s+/);
  // padding 简写：1 个值=四边，>=2 个值时第 2 个（没有则由第 1/3 个决定）是左右
  if (parts.length === 1) return parts[0];
  return parts[1] ?? parts[0];
}

test('UI：说明弹窗正文 .knj-doc 必须保留左右内边距（不得贴面板边框）', () => {
  const bodyRule = src.match(/\.knj-body\{([^}]*)\}/)?.[1] || '';
  const bodyPadding = bodyRule.match(/(?:^|;)\s*padding\s*:\s*([^;]+)/)?.[1];
  assert.ok(bodyPadding, '.knj-body 应提供内边距，.knj-doc 才有可沿用的左右留白');
  assert.ok(!/^0(?:px|rem|em)?$/.test(horizontalPadding(bodyPadding)),
    `.knj-body 的左右内边距不应为 0（实际：${bodyPadding}）`);

  const rule = src.match(/\.knj-doc\{([^}]*)\}/)?.[1];
  assert.ok(rule !== undefined, '应存在 .knj-doc 规则');
  const shorthand = rule.match(/(?:^|;)\s*padding\s*:\s*([^;]+)/)?.[1];
  if (shorthand !== undefined) {
    assert.ok(!/^0(?:px|rem|em)?$/.test(horizontalPadding(shorthand)),
      `.knj-doc 的 padding 简写不得把左右写成 0（实际：${shorthand}），否则弹窗正文贴边`);
  }
  assert.doesNotMatch(rule,
    /padding-(?:left|right|inline(?:-start|-end)?)\s*:\s*0(?:px|rem|em|%)?(?:\s*!important)?\s*(?:;|$)/,
    '.knj-doc 不得把左右内边距（padding-left/right/inline-*）设为 0');
});

// 用户可见后果的另一半：.knj-doc 自己没有任何左右留白，全靠 .knj-body 的 16px，
// 所以任何调用点都必须同时带 knj-body。这条以前只写在注释里（改代码时没人会去看注释），
// 现在落成可执行断言：新增一个裸 .knj-doc 调用点会直接红。
function bareDocClassSites(text) {
  const sites = [];
  for (const m of text.matchAll(/className:\s*(['"`])([^'"`]*)\1/g)) {
    // 按类名 token 判等：knj-doc-sec / knj-doc-line / knj-doc-code 是另外的类，不算容器
    const tokens = m[2].split(/\s+/).filter(Boolean);
    if (tokens.includes('knj-doc') && !tokens.includes('knj-body')) sites.push(m[2]);
  }
  return sites;
}

test('UI：.knj-doc 只能和 .knj-body 同用（左右留白由后者提供）', () => {
  const sites = bareDocClassSites(src);
  assert.deepEqual(sites, [],
    `.knj-doc 脱离 .knj-body 会失去 16px 左右留白（正文/分隔线/代码块贴边），违规调用点：${sites.join(' / ')}`);
  // 自证断言不是恒真：漏掉 knj-body 的调用点必须被抓到，同用则不误报
  assert.deepEqual(bareDocClassSites("react.createElement('div', { className: 'knj-doc' })"), ['knj-doc']);
  assert.deepEqual(bareDocClassSites("react.createElement('div', { className: 'knj-body knj-doc' })"), []);
});

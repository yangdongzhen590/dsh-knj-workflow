window.__ModuleLoader__.load({
	id: "dsh-knj-workflow",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });

		let react = require("react");
		let react_dom_client = require("react-dom/client");

		// ---------------------------------------------------------------------------
		// dsh-knj-workflow Client 端
		// 任务列表 / 任务详情（横向步骤条 + 阶段重跑/继续）/ 工作流配置
		// 数据通过同源 fetch('/devtask/...') 与 Host HTTP API 通信
		// ---------------------------------------------------------------------------
		// Host 的 httpPrefix 可配（profile 的 cordis.patch.yml 可覆盖），而客户端 bundle 是静态资源、
		// 拿不到宿主配置 —— 历史上这里写死 '/devtask'，用户一改前缀整个 UI 就静默 404。
		// 现在：Host 在固定路径 /knj-workflow/meta 暴露真实前缀，这里启动时问一次并缓存。
		const DEFAULT_PREFIX = '/devtask';
		const PREFIX_META_PATH = '/knj-workflow/meta';
		let PREFIX = DEFAULT_PREFIX;
		/**
		 * 探测真实前缀。任何异常 / 非 2xx / 非法值都回退默认值：
		 * 旧宿主没有这个端点（404）、或发现请求失败时，行为必须与修复前完全一致。
		 * @param {Function} [fetchImpl] 便于测试注入；默认用全局 fetch。
		 * @returns {Promise<string>} 形如 '/devtask' 的前缀（无尾斜杠，必以 / 开头）
		 */
		async function resolvePrefix(fetchImpl = globalThis.fetch) {
			try {
				const res = await fetchImpl(PREFIX_META_PATH, { credentials: 'same-origin' });
				if (!res || !res.ok) return DEFAULT_PREFIX;
				const data = await res.json();
				const raw = data && typeof data.prefix === 'string' ? data.prefix.trim() : '';
				const trimmed = raw.replace(/\/+$/, '');
				return trimmed.startsWith('/') ? trimmed : DEFAULT_PREFIX;
			} catch { return DEFAULT_PREFIX; }
		}
		// 只探测一次：缓存 Promise，api() 复用，不给每个请求都加一次握手。
		let prefixReady = null;
		function ensurePrefix() {
			if (!prefixReady) {
				prefixReady = resolvePrefix().then((p) => { PREFIX = p; return p; });
			}
			return prefixReady;
		}

		// sessions 服务（apply 时注入）：用于「执行记录」刷新父会话投影（子会话目录）
		let _sessions = null;
		// uiWorkspace 服务（apply 时注入）：DSH 0.2.x 起会话跳转的 owner（sessions.open 已移除）
		let _uiWorkspace = null;
		// workspaces 服务（apply 时注入）：用于「新建任务」工作目录下拉
		let _workspaces = null;
		let _ctx = null; // client root ctx（动态取服务，避免 apply 时机问题）
		/** 取客户端服务（Cordis Service）：可能在 apply 之后才提供，所以每次动态重取，不缓存 null。 */
		function getClientService(name, cached) {
			try {
				const s = _ctx?.get?.(name) || cached;
				return s || null;
			} catch { return cached || null; }
		}
		/** sessions 可能在本插件 apply 之后才被 Cordis 提供；使用时动态重取，避免把初始 null 永久缓存。 */
		function getSessionsService() {
			const s = getClientService('sessions', _sessions);
			if (s) _sessions = s;
			return s;
		}
		/** 会话跳转 owner（DSH 0.2.x）：同样动态取，避免 apply 早于 ui-workspace 注册。 */
		function getUiWorkspaceService() {
			const w = getClientService('uiWorkspace', _uiWorkspace);
			if (w) _uiWorkspace = w;
			return w;
		}
		/**
		 * 子会话 id → 原生跳转 target。
		 * 1) 优先用 sessions.subagentAddress（父会话目录里的 durable address）；
		 * 2) 目录里查不到但知道父会话 id 时，合成 { mode:'unknown' } address —— 裸子会话 id 会被
		 *    sessions.retain 拒绝（"unknown session"），host 也要求 subagent 会话必须带 parent address，
		 *    而 host 接受 unknown 模式（再按子会话自身的 subagent 投影校验）；
		 * 3) 连父会话都不知道（如 AI 助手路径）才回退裸 id。
		 */
		function resolveSubagentTarget(sessions, sessionId, parentSessionId) {
			try {
				if (sessions && typeof sessions.subagentAddress === 'function') {
					const address = sessions.subagentAddress(sessionId);
					if (address) return address;
				}
			} catch { /* 目录未就绪：走下面的兜底 */ }
			if (parentSessionId && typeof sessionId === 'string') {
				return { parentSessionId, childSessionId: sessionId, mode: 'unknown' };
			}
			return sessionId;
		}
		/**
		 * 跳转到原生会话查看。
		 * DSH 0.2.x：导航 owner 是 uiWorkspace.openSession(target)（sessions.open 已移除）；
		 * DSH 0.1.x：回退 sessions.open(id)（保留旧版兼容）。
		 * @returns 实际走的通道（'uiWorkspace' | 'legacy'），便于诊断与测试。
		 */
		function openSessionById(sessions, uiWorkspace, sessionId, parentSessionId) {
			if (!sessionId) throw new Error('缺少会话 id');
			if (uiWorkspace && typeof uiWorkspace.openSession === 'function') {
				uiWorkspace.openSession(resolveSubagentTarget(sessions, sessionId, parentSessionId));
				return 'uiWorkspace';
			}
			if (sessions && typeof sessions.open === 'function') {
				sessions.open(sessionId);
				return 'legacy';
			}
			throw new Error('当前 DSH 版本不支持会话跳转（缺少 uiWorkspace.openSession）');
		}
		/**
		 * 重新拉取某个父会话的投影（含 subagentCatalog，原生侧据此解析 subagentAddress）。
		 * DSH 0.2.x：sessions.refreshProjections(parentSessionId)；0.1.x：sessions.refreshSubagents。
		 * 两个都没有时返回 false（调用方仍可尝试直接跳转，而不是抛 TypeError）。
		 */
		async function refreshSubagentCatalog(sessions, parentSessionId) {
			if (!sessions || !parentSessionId) return false;
			if (typeof sessions.refreshProjections === 'function') {
				await sessions.refreshProjections(parentSessionId);
				return true;
			}
			if (typeof sessions.refreshSubagents === 'function') {
				await sessions.refreshSubagents(parentSessionId);
				return true;
			}
			return false;
		}
		/**
		 * 点「查看」跳子会话：
		 * 1) 先用目录解析出的 address（或裸 id）直接跳；
		 * 2) 失败则刷新父会话投影后重试（刷新失败不阻断，0.2.x 在 state=ready 时是空转）；
		 * 3) 重试会用「合成 unknown address」兜底，避免裸子会话 id 被 retain 拒绝。
		 * @returns {{refreshed:boolean, addressed:boolean}} refreshed=是否刷新过目录，addressed=是否用了/构造了 address。
		 */
		async function jumpToSubagentSession(sessions, uiWorkspace, childId, parentSessionId) {
			try {
				openSessionById(sessions, uiWorkspace, childId);
				return { refreshed: false, addressed: false };
			} catch {
				let refreshed = false;
				try { refreshed = await refreshSubagentCatalog(sessions, parentSessionId); }
				catch { /* 目录刷新失败不阻断兜底尝试：最终以重试结果为准 */ }
				openSessionById(sessions, uiWorkspace, childId, parentSessionId); // 重试失败时的错误更具体（address 被拒等）
				return { refreshed, addressed: true };
			}
		}

		async function api(path, opts = {}) {
			await ensurePrefix();
			const res = await fetch(`${PREFIX}${path}`, {
				credentials: 'same-origin',
				...opts,
				headers: { 'content-type': 'application/json', ...(opts.headers || {}) },
				...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
			});
			const data = await res.json().catch(() => ({}));
			if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
			return data;
		}

		/* 状态色只用于 6px 方灯（语义色不上大面积）：灰=未开始/已取消，蓝=运行中，
		   绿=成功，红=失败，琥珀=等你处理。低饱和＝仪表盘指示灯，不是交通灯。 */
		const STATUS_META = {
			pending: { label: '待执行', color: 'var(--knj-lamp-idle)' },
			running: { label: '运行中', color: 'var(--knj-lamp-run)' },
			success: { label: '成功', color: 'var(--knj-lamp-ok)' },
			failed: { label: '失败', color: 'var(--knj-lamp-err)' },
			cancelled: { label: '已取消', color: 'var(--knj-lamp-idle)' },
			'waiting-human': { label: '待人工处理', color: 'var(--knj-lamp-warn)' },
		};
		/* SVG 的 stroke/fill 属性不接受 var()，节点/连线取同一组色的字面值 */
		const LAMP_HEX = { idle: '#7c838b', run: '#3b6ea5', ok: '#3f7d55', err: '#a8423a', warn: '#9a7429' };
		/** 人工节点去向：routes 优先（多去向），兼容旧 approveTo/rejectTo（推导为 通过/驳回 两条） */
		function humanRoutes(node) {
			// node 可能查不到（如任务缺少 workflowSnapshot：调度器创建的历史任务）——
			// 这里必须容错：否则 humanRoutes(undefined) 抛 TypeError，会让整个详情页白屏。
			if (!node || typeof node !== 'object') return [];
			if (Array.isArray(node.routes) && node.routes.length > 0) return node.routes;
			const r = [];
			if (node.approveTo) r.push({ label: '通过', to: node.approveTo, tone: 'success' });
			if (node.rejectTo) r.push({ label: '驳回', to: node.rejectTo, tone: 'danger' });
			return r;
		}
		const ROUTE_TONES = {
			success: '#3f7d55',
			danger: '#a8423a',
			warning: '#9a7429',
			info: '#3b6ea5',
			neutral: '#7c838b',
		};
		function routeColor(route) { return ROUTE_TONES[route.tone] || ROUTE_TONES.info; }
		/** 人工去向是否有缺失（无去向或某去向目标为空）→ 画布警示 */
		function humanRoutesIncomplete(node) {
			const routes = humanRoutes(node);
			if (routes.length === 0) return true;
			return routes.some((r) => !r.to);
		}
		/** 触发浏览器下载 JSON 文件（导出工作流模板用） */		function downloadJson(data, filename) {
			const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json;charset=utf-8' });
			const url = URL.createObjectURL(blob);
			const a = document.createElement('a');
			a.href = url;
			a.download = filename;
			document.body.appendChild(a);
			a.click();
			document.body.removeChild(a);
			setTimeout(() => URL.revokeObjectURL(url), 1000);
		}
		/** 把工作流序列化为自包含模板 JSON 并下载（保留布局坐标，可原样导回） */
		function exportWorkflowFile(wf) {
			const out = {
				id: wf.id || '',
				name: wf.name || '',
				description: wf.description || '',
				schemaVersion: 2,
				inputs: Array.isArray(wf.inputs) ? wf.inputs : [],
				nodes: Array.isArray(wf.nodes) ? wf.nodes : [],
				edges: Array.isArray(wf.edges) ? wf.edges : [],
			};
			downloadJson(out, (out.id || 'workflow') + '.workflow.json');
			toast('已导出模板：' + (out.id || 'workflow') + '.workflow.json');
			return out;
		}
		/**
		 * 解析导入的工作流模板 JSON：
		 * 兼容裸工作流对象与 { workflow: {...} } 包装；旧版 stage 数组格式给出明确提示；
		 * 补齐缺失的 start/end 与节点坐标（缺坐标会导致 SVG 渲染 NaN）。
		 * 返回 { ok, wf?, conflict?, error? }，conflict = 本地已存在同 ID 工作流。
		 */
		function parseWorkflowFile(text, existingIds) {
			let data = null;
			try { data = JSON.parse(text); } catch (e) { return { ok: false, error: '文件不是合法 JSON：' + e.message }; }
			if (!data || typeof data !== 'object' || Array.isArray(data)) return { ok: false, error: '文件内容不是工作流对象' };
			const wf = (data.workflow && typeof data.workflow === 'object' && !Array.isArray(data.workflow)) ? data.workflow : data;
			if (typeof wf.id !== 'string' || !wf.id) return { ok: false, error: '缺少工作流 ID（id）字段' };
			if (typeof wf.name !== 'string') return { ok: false, error: '缺少工作流名称（name）字段' };
			if (!Array.isArray(wf.nodes) || !Array.isArray(wf.edges)) {
				if (Array.isArray(wf.stages)) return { ok: false, error: '该文件是旧版 stage 数组格式（schema v1），请用「新建工作流」手动重建' };
				return { ok: false, error: '缺少 nodes / edges 数组，不是可导入的工作流模板' };
			}
			const nodes = JSON.parse(JSON.stringify(wf.nodes));
			if (!nodes.some((n) => n && n.type === 'start')) nodes.unshift({ id: 'start', type: 'start' });
			if (!nodes.some((n) => n && n.type === 'end')) nodes.push({ id: 'end', type: 'end' });
			const pos = autoLayout(nodes, wf.edges);
			for (const n of nodes) {
				if (typeof n.x !== 'number') n.x = (pos[n.id] && pos[n.id].x) ?? 200;
				if (typeof n.y !== 'number') n.y = (pos[n.id] && pos[n.id].y) ?? 200;
			}
			const out = {
				id: wf.id, name: wf.name, description: wf.description || '',
				schemaVersion: 2, inputs: Array.isArray(wf.inputs) ? wf.inputs : [],
				nodes, edges: wf.edges,
			};
			return { ok: true, wf: out, conflict: Array.isArray(existingIds) && existingIds.includes(out.id) };
		}
		/** 16×16 outline SVG 图标（lucide 风格，与 DSH 原生图标同规格） */
		function icon(kind) {
			if (kind === 'check') return react.createElement('svg', { viewBox: '0 0 16 16', fill: 'none' }, react.createElement('path', { d: 'M3.5 8.5l3 3 6-6', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round' }));
			if (kind === 'clock') return react.createElement('svg', { viewBox: '0 0 16 16', fill: 'none' }, react.createElement('circle', { cx: '8', cy: '8', r: '5.5', stroke: 'currentColor', strokeWidth: 1.5 }), react.createElement('path', { d: 'M8 5v3l2 1.2', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round' }));
			if (kind === 'plus') return react.createElement('svg', { viewBox: '0 0 16 16', fill: 'none' }, react.createElement('path', { d: 'M8 3.5v9M3.5 8h9', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round' }));
			if (kind === 'x') return react.createElement('svg', { viewBox: '0 0 16 16', fill: 'none' }, react.createElement('path', { d: 'M4 4l8 8M12 4l-8 8', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round' }));
			if (kind === 'gear') return react.createElement('svg', { viewBox: '0 0 16 16', fill: 'none' }, react.createElement('circle', { cx: '8', cy: '8', r: '2.2', stroke: 'currentColor', strokeWidth: 1.5 }), react.createElement('path', { d: 'M8 1.5v2.3M8 12.2v2.3M1.5 8h2.3M12.2 8h2.3M3.4 3.4l1.6 1.6M11 11l1.6 1.6M12.6 3.4L11 5M5 11l-1.6 1.6', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round' }));
			if (kind === 'list') return react.createElement('svg', { viewBox: '0 0 16 16', fill: 'none' }, react.createElement('rect', { x: '2.5', y: '2.5', width: '11', height: '11', rx: '2', stroke: 'currentColor', strokeWidth: 1.5 }), react.createElement('path', { d: 'M6 6h.01M6 8.5h.01M6 11h.01M10 6h.01M10 8.5h.01M10 11h.01', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round' }));
			if (kind === 'repeat') return react.createElement('svg', { viewBox: '0 0 16 16', fill: 'none' }, react.createElement('path', { d: 'M13 8a5 5 0 1 1-1.5-3.5', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round' }), react.createElement('path', { d: 'M13 1.5V5h-3.5', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round' }));
			if (kind === 'play') return react.createElement('svg', { viewBox: '0 0 16 16', fill: 'currentColor' }, react.createElement('path', { d: 'M5 3.5l7 4.5-7 4.5z' }));
			if (kind === 'refresh') return react.createElement('svg', { viewBox: '0 0 16 16', fill: 'none' }, react.createElement('path', { d: 'M13 8a5 5 0 1 1-1.5-3.5', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round' }), react.createElement('path', { d: 'M13 1.5V5h-3.5', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round' }));
			if (kind === 'chevron-down') return react.createElement('svg', { viewBox: '0 0 16 16', fill: 'none' }, react.createElement('path', { d: 'M4 6l4 4 4-4', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round' }));
			if (kind === 'chevron-right') return react.createElement('svg', { viewBox: '0 0 16 16', fill: 'none' }, react.createElement('path', { d: 'M6 4l4 4-4 4', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round' }));
			if (kind === 'chevron-left') return react.createElement('svg', { viewBox: '0 0 16 16', fill: 'none' }, react.createElement('path', { d: 'M10 4l-4 4 4 4', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round' }));
			if (kind === 'info') return react.createElement('svg', { viewBox: '0 0 16 16', fill: 'none' }, react.createElement('circle', { cx: '8', cy: '8', r: '5.75', stroke: 'currentColor', strokeWidth: 1.25 }), react.createElement('path', { d: 'M8 7.25v3.5', stroke: 'currentColor', strokeWidth: 1.25, strokeLinecap: 'round' }), react.createElement('path', { d: 'M8 5h.01', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round' }));
			if (kind === 'minus') return react.createElement('svg', { viewBox: '0 0 16 16', fill: 'none' }, react.createElement('path', { d: 'M3.5 8h9', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round' }));
			if (kind === 'maximize') return react.createElement('svg', { viewBox: '0 0 16 16', fill: 'none' }, react.createElement('path', { d: 'M6 2.5H2.5V6M10 13.5h3.5V10', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round' }), react.createElement('path', { d: 'M2.5 2.5l4 4M13.5 13.5l-4-4', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round' }));
			if (kind === 'undo') return react.createElement('svg', { viewBox: '0 0 16 16', fill: 'none' }, react.createElement('path', { d: 'M3 8a5 5 0 1 0 1.5-3.5', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round' }), react.createElement('path', { d: 'M3 1.5V5h3.5', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round' }));
			if (kind === 'redo') return react.createElement('svg', { viewBox: '0 0 16 16', fill: 'none' }, react.createElement('path', { d: 'M13 8a5 5 0 1 1-1.5-3.5', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round' }), react.createElement('path', { d: 'M13 1.5V5h-3.5', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round' }));
			/* 节点类型图标（图编辑器左侧面板） */
			if (kind === 'node-task') return react.createElement('svg', { viewBox: '0 0 16 16', fill: 'none' }, react.createElement('rect', { x: '2.5', y: '3.5', width: '11', height: '9', rx: '1.5', stroke: 'currentColor', strokeWidth: 1.25 }), react.createElement('path', { d: 'M5.5 7h5M5.5 9.5h3', stroke: 'currentColor', strokeWidth: 1.25, strokeLinecap: 'round' }));
			if (kind === 'node-human') return react.createElement('svg', { viewBox: '0 0 16 16', fill: 'none' }, react.createElement('circle', { cx: '8', cy: '6', r: '2.25', stroke: 'currentColor', strokeWidth: 1.25 }), react.createElement('path', { d: 'M3.5 13c.6-2.2 2.4-3.3 4.5-3.3S11.9 10.8 12.5 13', stroke: 'currentColor', strokeWidth: 1.25, strokeLinecap: 'round' }));
			if (kind === 'node-xor') return react.createElement('svg', { viewBox: '0 0 16 16', fill: 'none' }, react.createElement('path', { d: 'M8 2.5l5.5 5.5L8 13.5 2.5 8z', stroke: 'currentColor', strokeWidth: 1.25, strokeLinejoin: 'round' }));
			if (kind === 'node-and') return react.createElement('svg', { viewBox: '0 0 16 16', fill: 'none' }, react.createElement('rect', { x: '2.5', y: '2.5', width: '11', height: '11', rx: '1.5', stroke: 'currentColor', strokeWidth: 1.25 }), react.createElement('path', { d: 'M8 5.5v5M5.5 8h5', stroke: 'currentColor', strokeWidth: 1.25, strokeLinecap: 'round' }));
			if (kind === 'download') return react.createElement('svg', { viewBox: '0 0 16 16', fill: 'none' }, react.createElement('path', { d: 'M8 2.5v7M5 6.8l3 3 3-3', stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round', strokeLinejoin: 'round' }), react.createElement('path', { d: 'M2.8 11.2v1.3c0 .6.4 1 1 1h8.4c.6 0 1-.4 1-1v-1.3', stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round' }));
			if (kind === 'upload') return react.createElement('svg', { viewBox: '0 0 16 16', fill: 'none' }, react.createElement('path', { d: 'M8 10.5v-7M5 6.2l3-3 3 3', stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round', strokeLinejoin: 'round' }), react.createElement('path', { d: 'M2.8 11.2v1.3c0 .6.4 1 1 1h8.4c.6 0 1-.4 1-1v-1.3', stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round' }));
			if (kind === 'spark') return react.createElement('svg', { viewBox: '0 0 16 16', fill: 'none' }, react.createElement('path', { d: 'M8 2.5l1.4 3.6L13 7.5l-3.6 1.4L8 12.5 6.6 8.9 3 7.5l3.6-1.4z', stroke: 'currentColor', strokeWidth: 1.3, strokeLinejoin: 'round' }));
			return null;
		}
		/** 状态标记：6px 方灯 + 文字。全站唯一的状态形态（不用彩色胶囊）。 */
		function statusTag(status) {
			const meta = STATUS_META[status] || STATUS_META.pending;
			return react.createElement('span', { className: 'knj-status' },
				react.createElement('i', { className: 'lamp', style: { background: meta.color } }),
				meta.label);
		}
		/** 运行脊线：一格一阶段（等宽刻度格），状态只由格子底色表达。 */
		function stageSpine(states, opts) {
			const list = Array.isArray(states) ? states : [];
			const toCls = (s) => s === 'done' ? 'done' : s === 'running' ? 'running' : s === 'failed' ? 'failed'
				: (s === 'waiting-human' || s === 'waiting') ? 'human' : s === 'skipped' ? 'skipped' : '';
			return react.createElement('span', { className: 'knj-spine' + (opts && opts.wide ? ' wide' : ''), 'aria-hidden': 'true' },
				list.length
					? list.map((s, i) => react.createElement('i', { key: i, className: ('seg ' + toCls(s)).trim() }))
					: react.createElement('i', { className: 'seg' }));
		}
		/** 任务 → 阶段状态数组（脊线与进度文案共用） */
		function taskStageStates(t) {
			const steps = (t && Array.isArray(t.stageStates)) ? t.stageStates : [];
			return steps.map((s) => s && s.status);
		}
		/** 文档行：把 ${...} 渲染成等宽代码片段，其余按正文排。 */
		function docLine(text, key) {
			const parts = String(text).split(/(\$\{[^}]+\})/g);
			return react.createElement('p', { key, className: 'knj-doc-line' },
				parts.map((p, i) => p.startsWith('${') ? react.createElement('code', { key: i, className: 'knj-doc-code' }, p) : p));
		}
		function docSec(title, rows, key) {
			return react.createElement('section', { key, className: 'knj-doc-sec' },
				react.createElement('h3', { className: 'knj-doc-h' }, title),
				(rows || []).map((r, i) => docLine(r, i)));
		}
		/** ⓘ：长说明收进悬浮提示，界面只留一行。hover 用原生 title 快速查看；点击/回车把说明钉住（触屏与键盘可达）。 */
		function hint(text) {
			return react.createElement('span', {
				className: 'knj-hint', title: text, tabIndex: 0, role: 'note', 'aria-label': text,
				onClick: (e) => { e.preventDefault(); e.stopPropagation(); e.currentTarget.classList.toggle('on'); },
				onKeyDown: (e) => {
					if (e.key === 'Escape') { e.currentTarget.classList.remove('on'); return; }
					if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.stopPropagation(); e.currentTarget.classList.toggle('on'); }
				},
				onBlur: (e) => e.currentTarget.classList.remove('on'),
			}, icon('info'), react.createElement('span', { className: 'knj-hint-pop', role: 'tooltip' }, text));
		}
		const STAGE_META = {
			pending: { label: '待执行', color: 'var(--knj-lamp-idle)' },
			running: { label: '运行中', color: 'var(--knj-lamp-run)' },
			done: { label: '完成', color: 'var(--knj-lamp-ok)' },
			failed: { label: '失败', color: 'var(--knj-lamp-err)' },
			skipped: { label: '跳过', color: 'var(--knj-lamp-idle)' },
		};
		/** 运行效果图专用状态色（含展示态 passed/waiting）；与 STATUS_META 同一套灯色 */
		const RUN_STATUS = {
			pending: { label: '待执行', color: LAMP_HEX.idle, deep: '#8f949b' },
			running: { label: '运行中', color: LAMP_HEX.run, deep: '#325d8a' },
			done: { label: '完成', color: LAMP_HEX.ok, deep: '#356b49' },
			failed: { label: '失败', color: LAMP_HEX.err, deep: '#8f382f' },
			skipped: { label: '跳过', color: LAMP_HEX.idle, deep: '#8f949b' },
			waiting: { label: '人工待审', color: LAMP_HEX.warn, deep: '#836325' },
			passed: { label: '已执行', color: LAMP_HEX.ok, deep: '#356b49' },
		};
		/** 运行效果图：从一次任务实例推导每个画布节点的运行态（镜像 graph.js deriveRunGraphStates，两处需同步修改）。
		 *  stageStates 只覆盖 task 执行节点；start/human/gateway/end 缺失时按任务级状态补全。返回 { nodeId: status }。 */
		function knjDeriveRunStates(task) {
			const wf = task?.workflowSnapshot;
			const nodes = Array.isArray(wf?.nodes) ? wf.nodes : [];
			const edges = Array.isArray(wf?.edges) ? wf.edges : [];
			const byId = new Map(nodes.map((n) => [n.id, n]));
			const stages = Array.isArray(task?.stageStates) ? task.stageStates : [];
			const stageOf = new Map(stages.map((s) => [s.id, s]));
			const taskStatus = task?.status;
			const humanWaiting = taskStatus === 'waiting-human' ? task?.humanState?.humanId : null;
			const executed = new Set();
			for (const s of stages) if (['done', 'failed', 'running', 'skipped'].includes(s.status)) executed.add(s.id);
			if (humanWaiting) executed.add(humanWaiting);
			const succ = new Map(nodes.map((n) => [n.id, []]));
			for (const e of edges) if (e?.from && byId.has(e.from) && e.to && byId.has(e.to)) succ.get(e.from).push(e.to);
			for (const n of nodes) {
				if (n.type !== 'human') continue;
				for (const r of humanRoutes(n)) if (r?.to && byId.has(r.to)) succ.get(n.id).push(r.to);
			}
			const out = {};
			for (const n of nodes) {
				const id = n.id;
				if (stageOf.has(id)) { out[id] = stageOf.get(id).status; continue; }
				if (n.type === 'start') { out[id] = taskStatus && taskStatus !== 'pending' ? 'passed' : 'pending'; continue; }
				if (n.type === 'end') { out[id] = taskStatus === 'success' ? 'done' : 'pending'; continue; }
				if (n.type === 'human') { out[id] = id === humanWaiting ? 'waiting' : taskStatus === 'success' ? 'done' : 'pending'; continue; }
				if (n.type === 'gateway-xor' || n.type === 'gateway-and') {
					out[id] = (succ.get(id) || []).some((to) => executed.has(to)) ? 'passed' : 'pending';
					continue;
				}
				out[id] = 'pending';
			}
			return out;
		}

		/** 运行效果图节点详情：错误框样式 */
		function detailErr() {
			return { background: 'var(--knj-err-bg)', border: '1px solid var(--dsw-alias-state-error-primary)', color: 'var(--dsw-alias-label-primary)', borderRadius: 6, padding: '6px 8px', fontSize: 12, wordBreak: 'break-all' };
		}

		/** 入边槽位：同一目标有多条入边时，沿目标边界分配不同落点，保证箭头不重叠。 */
		function incomingPortSlot(wf, targetId, sourceId) {
			const ids = [];
			for (const e of (wf?.edges || [])) if (e?.to === targetId && e?.from) ids.push(e.from);
			for (const n of (wf?.nodes || [])) if (n.type === 'human') for (const r of humanRoutes(n)) if (r?.to === targetId) ids.push(n.id);
			const unique = [...new Set(ids)];
			const index = Math.max(0, unique.indexOf(sourceId));
			return { slot: index, count: Math.max(1, unique.length) };
		}
		/** 连线进出端口：按相对角度选择左右/上下边，并按入边槽位分配落点。 */
		function flowPorts(f, t, slot = 0, count = 1) {
			const hw = (n) => (n.type === 'gateway-xor' || n.type === 'gateway-and' || n.type === 'start' || n.type === 'end' ? 30 : 60) + 1;
			const hh = (n) => (n.type === 'gateway-xor' || n.type === 'gateway-and' ? 30 : (n.type === 'start' || n.type === 'end' ? 18 : 22)) + 1;
			const dx = (t.x || 0) - (f.x || 0), dy = (t.y || 0) - (f.y || 0);
			const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
			const spread = (slot - (count - 1) / 2) * 12;
			if (Math.abs(dx) >= Math.abs(dy)) {
				const right = dx >= 0;
				const sy = f.y + clamp(dy * 0.18 + spread * 0.2, -hh(f) + 5, hh(f) - 5);
				const ty = t.y + clamp(dy * 0.12 + spread, -hh(t) + 5, hh(t) - 5);
				return { sx: f.x + (right ? hw(f) : -hw(f)), sy, tx: t.x - (right ? hw(t) : -hw(t)) - (right ? 6 : -6), ty };
			}
			const down = dy >= 0;
			const sx = f.x + clamp(dx * 0.18 + spread * 0.2, -hw(f) + 5, hw(f) - 5);
			const tx = t.x + clamp(dx * 0.12 + spread, -hw(t) + 5, hw(t) - 5);
			return { sx, sy: f.y + (down ? hh(f) : -hh(f)), tx, ty: t.y - (down ? hh(t) : -hh(t)) };
		}

		/** 连线避让的障碍卡片：给定画布全部节点（含端点），产出 routeEdge 的 obstacles（除端点外的卡，含留白）。 */
		function flowObstacles(nodes, fromId, toId) {
			const out = [];
			for (const n of nodes) {
				if (n.id === fromId || n.id === toId) continue;
				const t = n.type || 'task';
				const hx = (t === 'gateway-xor' || t === 'gateway-and' || t === 'start' || t === 'end' ? 30 : 60) + 12;
				const hy = (t === 'gateway-xor' || t === 'gateway-and') ? 36 : (t === 'start' || t === 'end' ? 26 : 30);
				out.push({ x: n.x, y: n.y, hx, hy });
			}
			return out;
		}

		/** 连线避让骨架（决策层）：镜像 graph.js routeEdgeKnee（两处需同步）。直通→2 点；3 段竖列避卡；
		 *  走廊被同层卡堵死 → V-H-V 上下包抄。返回 { pts, midX, midY }。 */
		function routeEdgeKnee(sx, sy, tx, ty, obstacles = []) {
			const clearH = (y, x0, x1) => {
				const a = Math.min(x0, x1) + 3, b = Math.max(x0, x1) - 3;
				if (b - a < 8) return true;
				return !obstacles.some((o) => y >= o.y - o.hy && y <= o.y + o.hy && o.x - o.hx < b && o.x + o.hx > a);
			};
			const clearV = (x, y0, y1) => {
				const a = Math.min(y0, y1), b = Math.max(y0, y1);
				return !obstacles.some((o) => o.x - o.hx < x && o.x + o.hx > x && o.y - o.hy < b && o.y + o.hy > a);
			};
			const x0 = Math.min(sx, tx), x1 = Math.max(sx, tx);
			if (Math.abs(sy - ty) < 4 && clearH(sy, sx, tx)) return { pts: [[sx, sy], [tx, ty]], midX: (sx + tx) / 2, midY: sy };
			for (let x = x1 - 46; x >= x0 + 46; x -= 10) {
				if (!clearV(x, sy, ty)) continue;
				if (!clearH(sy, sx, x)) continue;
				if (!clearH(ty, x, tx)) continue;
				return { pts: [[sx, sy], [x, sy], [x, ty], [tx, ty]], midX: (x + tx) / 2, midY: ty };
			}
			const gaps = [];
			for (let dy = 60; dy <= 150; dy += 30) gaps.push(sy - dy, sy + dy);
			for (const y2 of gaps) {
				if (!clearH(y2, sx, tx)) continue;
				if (!clearV(sx, sy, y2)) continue;
				if (!clearV(tx, y2, ty)) continue;
				return { pts: [[sx, sy], [sx, y2], [tx, y2], [tx, ty]], midX: (sx + tx) / 2, midY: y2 };
			}
			const X = Math.round((x0 + x1) / 2);
			return { pts: [[sx, sy], [X, sy], [X, ty], [tx, ty]], midX: (X + tx) / 2, midY: ty };
		}

		/** 智能平滑曲线（镜像 graph.js smoothCurvePath）：骨架点 Catmull-Rom 三次贝塞尔穿过，端口水平进出 */
		function smoothCurvePath(pts, extend = 26) {
			if (!pts || pts.length < 2) return '';
			if (pts.length === 2) return `M ${pts[0][0]} ${pts[0][1]} L ${pts[1][0]} ${pts[1][1]}`;
			const p0 = pts[0], pn = pts[pts.length - 1];
			const all = [[p0[0] - extend, p0[1]], ...pts, [pn[0] + extend, pn[1]]];
			let d = `M ${p0[0]} ${p0[1]}`;
			for (let i = 0; i < all.length - 3; i++) {
				const A = all[i], B = all[i + 1], C2 = all[i + 2], D = all[i + 3];
				const c1x = B[0] + (C2[0] - A[0]) / 6, c1y = B[1] + (C2[1] - A[1]) / 6;
				const c2x = C2[0] - (D[0] - B[0]) / 6, c2y = C2[1] - (D[1] - B[1]) / 6;
				d += ` C ${c1x} ${c1y} ${c2x} ${c2y} ${C2[0]} ${C2[1]}`;
			}
			return d;
		}

		/** 手工箭头形状：绕开 SVG marker 渲染可靠性问题。在终点 (ax,ay) 沿方向 (dx,dy) 画三角（L 长 H 高）。 */
		function arrowShape(ax, ay, dx, dy, L, H) {
			const px = -dy, py = dx;
			const x1 = ax - dx * L + px * H / 2, y1 = ay - dy * L + py * H / 2;
			const x2 = ax - dx * L - px * H / 2, y2 = ay - dy * L - py * H / 2;
			return `M ${ax} ${ay} L ${x1} ${y1} L ${x2} ${y2} Z`;
		}

		/** 直连优先路由（镜像 graph.js routeEdge）：能直连（采样确认不碰卡）→ 同层横线或第一版优雅 S 贝塞尔；
		 *  真被卡片阻挡 → 避让骨架 routeEdgeKnee + 平滑样条 smoothCurvePath。返回 { d, midX, midY, ax, ay, dx, dy }。 */
		function routeEdge(sx, sy, tx, ty, obstacles = [], arrowL = 0) {
			let hit = false;
			if (obstacles.length) {
				const horizontal = Math.abs(tx - sx) >= Math.abs(ty - sy);
				const mx = (sx + tx) / 2, my = (sy + ty) / 2;
				for (let k = 0; k <= 20; k++) {
					const t = k / 20, u = 1 - t;
					const x = horizontal ? u * u * u * sx + 3 * u * u * t * mx + 3 * u * t * t * mx + t * t * t * tx : u * u * u * sx + 3 * u * u * t * sx + 3 * u * t * t * tx + t * t * t * tx;
					const y = horizontal ? u * u * u * sy + 3 * u * u * t * sy + 3 * u * t * t * ty + t * t * t * ty : u * u * u * sy + 3 * u * u * t * my + 3 * u * t * t * my + t * t * t * ty;
					for (const o of obstacles) if (x >= o.x - o.hx && x <= o.x + o.hx && y >= o.y - o.hy && y <= o.y + o.hy) { hit = true; break; }
					if (hit) break;
				}
			}
			if (!hit) {
				if (Math.abs(sy - ty) < 4) {
					const s = Math.sign(tx - sx) || 1, ex = tx - s * arrowL;
					return { d: `M ${sx} ${sy} H ${ex}`, midX: (sx + ex) / 2, midY: sy, ax: tx, ay: ty, dx: s, dy: 0 };
				}
				const ddx = tx - sx, ddy = ty - sy, len = Math.hypot(ddx, ddy) || 1;
				const ex = tx - ddx / len * arrowL, ey = ty - ddy / len * arrowL;
				if (Math.abs(ddx) >= Math.abs(ddy)) {
					const mx = (sx + ex) / 2;
					return { d: `M ${sx} ${sy} C ${mx} ${sy}, ${mx} ${ey}, ${ex} ${ey}`, midX: mx, midY: (sy + ey) / 2, ax: tx, ay: ty, dx: ddx / len, dy: ddy / len };
				}
				const my = (sy + ey) / 2;
				return { d: `M ${sx} ${sy} C ${sx} ${my}, ${ex} ${my}, ${ex} ${ey}`, midX: (sx + ex) / 2, midY: my, ax: tx, ay: ty, dx: ddx / len, dy: ddy / len };
			}
			const knee = routeEdgeKnee(sx, sy, tx, ty, obstacles);
			const last = knee.pts[knee.pts.length - 1], prev = knee.pts[knee.pts.length - 2];
			const ddx = last[0] - prev[0], ddy = last[1] - prev[1], len = Math.hypot(ddx, ddy) || 1;
			const ex = last[0] - ddx / len * arrowL, ey = last[1] - ddy / len * arrowL;
			if (knee.pts.length === 2) {
				const s = Math.sign(ddx) || 1;
				return { d: `M ${prev[0]} ${prev[1]} H ${ex}`, midX: knee.midX, midY: knee.midY, ax: tx, ay: ty, dx: s, dy: 0 };
			}
			const tailPts = knee.pts.map((p, i) => i === knee.pts.length - 1 ? [ex, ey] : p);
			return { d: smoothCurvePath(tailPts), midX: knee.midX, midY: knee.midY, ax: tx, ay: ty, dx: ddx / len, dy: ddy / len };
		}

		const css = `
/* dsh-knj-workflow 样式：跟随 DSH 原生设计令牌（--dsw-*）
   视觉语言 = 仪表台：状态只由 6px 方灯表达，语义色不上大面积；
   间距一律 4px 栅格；圆角只有 2/4/6/8；字重只用 400/500；无循环动画。 */
.knj-overlay,.knj-workbench,.knj-graph-editor{
  --knj-hair:var(--dsw-alias-border-l2);
  --knj-hair-soft:var(--dsw-alias-border-l1);
  --knj-ink:var(--dsw-alias-label-primary);
  --knj-ink-2:var(--dsw-alias-label-secondary);
  --knj-ink-3:var(--dsw-alias-label-tertiary);
  --knj-accent:var(--dsw-alias-state-business-primary);
  --knj-ok:var(--knj-lamp-ok);
  --knj-err:var(--knj-lamp-err);
  --knj-warn:var(--knj-lamp-warn);
  --knj-lamp-idle:#7c838b;
  --knj-lamp-run:#3b6ea5;
  --knj-lamp-ok:#3f7d55;
  --knj-lamp-err:#a8423a;
  --knj-lamp-warn:#9a7429;
  --knj-mono:ui-monospace,SFMono-Regular,Menlo,Consolas,"Liberation Mono",monospace;
  --knj-err-bg:color-mix(in srgb, var(--knj-lamp-err) 10%, transparent);
  --knj-warn-bg:color-mix(in srgb, var(--knj-lamp-warn) 10%, transparent);
}
.knj-mono{font-family:var(--knj-mono);font-variant-numeric:tabular-nums;letter-spacing:0}
.knj-overlay{position:fixed;inset:0;background:var(--dsw-alias-bg-mask-2);z-index:9999;display:flex;align-items:center;justify-content:center}
/* 弹窗面板：必须是**不透明**表面（--dsw-specific-menu 是菜单材质，透且需要 backdrop blur）。 */
.knj-panel{background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l2);border-radius:8px;width:min(1120px,94vw);max-height:90vh;display:flex;flex-direction:column;box-shadow:var(--dsw-shadow-lv3);color:var(--knj-ink)}
.knj-head{display:flex;align-items:center;gap:8px;padding:12px 16px;border-bottom:1px solid var(--knj-hair);flex:none}
.knj-head h2{margin:0;font-size:13px;font-weight:500;color:var(--knj-ink-2)}
.knj-close{margin-left:auto;background:transparent;border:none;border-radius:4px;width:28px;height:28px;padding:0;cursor:pointer;color:var(--knj-ink-3);display:inline-flex;align-items:center;justify-content:center}
.knj-close:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--knj-ink)}
.knj-close svg{width:14px;height:14px}
.knj-body{padding:16px;overflow:auto;flex:1}
.knj-tabs{display:flex;gap:2px;margin-bottom:16px}
.knj-tab{border:none;border-bottom:1px solid transparent;background:transparent;border-radius:0;height:32px;padding:0 10px;font-size:13px;cursor:pointer;color:var(--knj-ink-2);display:inline-flex;align-items:center;font-family:inherit;transition:color .12s}
.knj-tab:hover{color:var(--knj-ink)}
.knj-tab.on{color:var(--knj-ink);border-bottom-color:var(--knj-ink)}
.knj-card{border:1px solid var(--knj-hair);background:var(--dsw-alias-bg-layer-1);border-radius:6px;padding:12px;margin-bottom:8px;display:flex;align-items:center;gap:12px}
.knj-card .title{font-weight:500;font-size:13px;color:var(--knj-ink)}
.knj-card .sub{font-size:12px;line-height:18px;color:var(--knj-ink-3);margin-top:2px}
/* 状态标记：方灯 + 文字。全站唯一的「状态」形态（不用彩色胶囊）。 */
.knj-status{display:inline-flex;align-items:center;gap:6px;font-size:12px;line-height:16px;color:var(--knj-ink-2);white-space:nowrap}
.knj-status .lamp{width:6px;height:6px;border-radius:1px;flex:none;background:var(--dsw-alias-border-l3)}
/* 运行脊线：等宽刻度格 = 阶段，一格一态。表格/看板/详情共用。 */
.knj-spine{display:inline-flex;align-items:center;gap:2px;flex:none}
.knj-spine .seg{width:12px;height:4px;border-radius:1px;background:var(--dsw-alias-border-l1);flex:none}
.knj-spine .seg.done{background:var(--knj-ok)}
.knj-spine .seg.running{background:var(--knj-lamp-run)}
.knj-spine .seg.failed{background:var(--knj-err)}
.knj-spine .seg.human{background:var(--knj-warn)}
.knj-spine .seg.skipped{background:transparent;box-shadow:inset 0 0 0 1px var(--dsw-alias-border-l3)}
.knj-spine.wide{display:flex;flex:1;width:100%}
.knj-spine.wide .seg{flex:1;width:auto;height:6px}
.knj-btn{border:1px solid var(--knj-hair);background:transparent;border-radius:4px;height:28px;padding:0 10px;font-size:12px;cursor:pointer;color:var(--knj-ink);display:inline-flex;align-items:center;justify-content:center;gap:6px;font-family:inherit;transition:background .12s,color .12s,border-color .12s}
.knj-btn:hover{background:var(--dsw-alias-interactive-bg-hover)}
.knj-btn.primary{background:var(--dsw-alias-button-primary-fill);border-color:transparent;color:var(--dsw-alias-label-primary-inverted);font-weight:500}
.knj-btn.primary:hover{background:var(--dsw-alias-button-primary-hover)}
.knj-btn.ghost{border-color:transparent}
.knj-btn.danger{color:var(--knj-err);border-color:transparent}
.knj-btn.danger:hover{background:var(--dsw-alias-interactive-bg-hover-danger);color:var(--knj-err)}
.knj-btn:disabled{opacity:.4;cursor:not-allowed}
.knj-btn svg{flex:none;width:14px;height:14px}
.knj-iconbtn{border:none;background:transparent;border-radius:4px;width:28px;height:28px;padding:0;cursor:pointer;color:var(--knj-ink-3);display:inline-flex;align-items:center;justify-content:center;font-family:inherit}
.knj-iconbtn:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--knj-ink)}
.knj-iconbtn svg{width:14px;height:14px}
.knj-iconbtn:disabled{opacity:.4;cursor:default}
.knj-iconbtn.on{background:var(--dsw-alias-interactive-bg-hover);color:var(--knj-ink)}
.knj-iconbtn.danger:hover{background:var(--knj-err-bg);color:var(--knj-err)}
.knj-vsep{width:1px;height:16px;background:var(--knj-hair-soft);flex:none;margin:0 2px}
.knj-btn-sm{height:24px;padding:0 8px;font-size:12px}
.knj-btn.on{background:var(--dsw-alias-interactive-bg-hover);color:var(--knj-ink);border-color:var(--knj-hair)}
.knj-steps{display:flex;align-items:flex-start;gap:0;padding:8px 0;overflow-x:auto}
.knj-step{display:flex;flex-direction:column;align-items:center;flex:0 0 auto;width:112px;position:relative}
.knj-step .dot{width:20px;height:20px;border-radius:4px;display:flex;align-items:center;justify-content:center;color:var(--knj-ink);z-index:1;box-shadow:inset 0 0 0 1px var(--knj-hair)}
.knj-step .dot svg{width:12px;height:12px}
.knj-step .lbl{font-size:12px;line-height:16px;margin-top:8px;text-align:center;color:var(--knj-ink-2);max-width:112px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.knj-step .act{margin-top:4px;min-height:24px}
.knj-step .link{position:absolute;top:10px;left:56px;width:112px;height:1px;background:var(--knj-hair)}
.knj-step .link.done{background:var(--knj-ok)}
.knj-step:last-child .link{display:none}
.knj-input{border:1px solid var(--knj-hair);background:var(--dsw-alias-bg-layer-1);border-radius:6px;height:32px;padding:0 10px;font-size:13px;width:100%;box-sizing:border-box;color:var(--knj-ink);font-family:inherit}
.knj-input::placeholder{color:var(--knj-ink-3)}
.knj-input:focus{outline:none;border-color:var(--knj-accent);box-shadow:0 0 0 1px var(--knj-accent)}
.knj-input:disabled{opacity:.5}
.knj-row{display:flex;gap:8px;margin-bottom:12px;align-items:center}
.knj-empty{color:var(--knj-ink-3);text-align:center;padding:32px 16px;font-size:12px}
.knj-err{background:var(--knj-err-bg);border:1px solid var(--dsw-alias-state-error-primary);color:var(--dsw-alias-label-primary);border-radius:4px;padding:8px 12px;margin-bottom:12px;font-size:12px;line-height:18px}
.knj-textarea{border:1px solid var(--knj-hair);background:var(--dsw-alias-bg-layer-1);border-radius:6px;padding:8px 10px;font-size:13px;width:100%;box-sizing:border-box;font-family:inherit;min-height:120px;resize:vertical;overflow:auto;color:var(--knj-ink);line-height:20px}
.knj-textarea:focus{outline:none;border-color:var(--knj-accent);box-shadow:0 0 0 1px var(--knj-accent)}
.knj-textarea.knj-invalid{border-color:var(--knj-err)}
/* 表单说明：默认收起，只有 inline 短句；长文一律走 ⓘ（.knj-hint 的 title） */
.knj-form-hint{font-size:12px;line-height:18px;color:var(--knj-ink-3);margin:4px 0 0}
.knj-hint{display:inline-flex;align-items:center;justify-content:center;width:16px;height:16px;border:none;background:transparent;padding:0;cursor:help;color:var(--knj-ink-3);border-radius:2px;flex:none;position:relative}
/* 点击/聚焦把长说明钉住：hover 有原生 title，触屏与键盘只能靠这层弹层 */
.knj-hint-pop{display:none;position:absolute;left:2px;top:20px;z-index:30;width:max-content;max-width:min(260px,60vw);padding:6px 8px;background:var(--dsw-alias-bg-layer-1);border:1px solid var(--knj-hair);border-radius:4px;box-shadow:var(--dsw-shadow-lv3);font-size:11px;line-height:1.6;color:var(--knj-ink-2);text-align:left;white-space:normal;pointer-events:none}
.knj-hint.on .knj-hint-pop,.knj-hint:focus-visible .knj-hint-pop{display:block}
.knj-tip-ico{display:inline-flex;align-items:center;justify-content:center;width:14px;height:14px;margin-left:6px;vertical-align:-2px;color:var(--knj-ink-3);cursor:help}
.knj-tip-ico:hover{color:var(--knj-ink)}
.knj-tip-ico svg{width:12px;height:12px}
.knj-hint:hover{color:var(--knj-ink)}
.knj-hint svg{width:13px;height:13px}
.knj-labelrow{display:flex;align-items:center;gap:4px;margin-bottom:6px;min-height:16px}
.knj-labelrow .knj-form-label{margin-bottom:0}
.knj-labelrow .knj-aside{margin-left:auto;font-size:12px;color:var(--knj-ink-3);display:inline-flex;align-items:center;gap:8px}
.knj-req-tools{display:flex;align-items:center;gap:8px;margin-bottom:6px;flex-wrap:wrap}
.knj-req-tip{font-size:12px;color:var(--knj-ink-3)}
.knj-req-meta{display:flex;align-items:center;gap:8px;justify-content:space-between;font-size:12px;color:var(--knj-ink-3);margin-top:4px;flex-wrap:wrap}
.knj-req-warn{color:var(--knj-warn)}
.knj-file-input{margin-bottom:8px}
.knj-file-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap;border:1px solid var(--knj-hair);background:var(--dsw-alias-bg-layer-1);border-radius:6px;padding:4px 8px}
.knj-file-label{font-size:12px;color:var(--knj-ink)}
.knj-file-name{flex:1;min-width:0;font-size:12px;color:var(--knj-ink-2);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.knj-chip{display:inline-flex;align-items:center;gap:6px;max-width:100%;font-size:12px;color:var(--knj-ink-2);background:transparent;border:1px solid var(--knj-hair);border-radius:4px;padding:2px 4px 2px 8px}
.knj-chip-x{border:0;background:transparent;color:var(--knj-ink-3);cursor:pointer;font-size:12px;line-height:1;padding:2px 4px;border-radius:2px}
.knj-chip-x:hover{color:var(--knj-err)}
.knj-input-row{display:flex;align-items:center;gap:8px;margin-bottom:8px}
.knj-input-row .knj-input{margin-bottom:0}
.knj-inputs-panel{border-bottom:1px solid var(--knj-hair-soft);background:transparent;padding:12px 0}
.knj-inputs-panel .knj-form-label{margin-bottom:6px}
.knj-req-pre{margin:8px 0 0;padding:8px 10px;background:var(--dsw-alias-bg-layer-2);border:1px solid var(--knj-hair-soft);border-radius:4px;font-size:12px;line-height:1.6;white-space:pre-wrap;word-break:break-word;font-family:var(--knj-mono);color:var(--knj-ink)}
.knj-stage-row{display:flex;gap:8px;align-items:center;flex-wrap:wrap;border:1px solid var(--knj-hair);background:var(--dsw-alias-bg-layer-1);border-radius:4px;padding:8px;margin-bottom:8px}
.knj-stage-row input{flex:1}
.knj-toast{position:fixed;bottom:24px;left:50%;transform:translateX(-50%);background:var(--dsw-alias-toast-bg);color:var(--dsw-alias-label-primary-inverted);padding:8px 16px;border-radius:4px;font-size:13px;z-index:10001;box-shadow:var(--dsw-shadow-lv2)}
.knj-prompt-block{margin-bottom:12px}
.knj-prompt-block .lbl2{font-size:12px;line-height:18px;color:var(--knj-ink-3);margin-bottom:4px}
/* 左侧栏入口按钮：与原生「设置」触发按钮逐属性对齐（.VOzbGW_trigger） */
.knj-newtask{box-sizing:border-box;cursor:pointer;width:calc(100% + 4px);height:42px;color:var(--dsw-alias-label-primary);background:transparent;border:none;border-radius:12px;flex:none;justify-content:flex-start;align-items:center;gap:8px;margin:4px -2px;padding:0 10px 0 8px;font-family:inherit;font-size:14px;line-height:22px;display:flex;overflow:hidden;transition:background .15s}
.knj-newtask:hover{background:var(--dsw-alias-interactive-bg-hover)}
.knj-newtask:active{background:var(--dsw-alias-interactive-bg-active)}
.knj-newtask svg,.knj-newtask .knj-ico{flex:none;width:16px;height:16px;color:var(--dsw-alias-label-primary)}
.knj-form-section{margin-bottom:16px}
.knj-form-label{font-size:12px;font-weight:500;color:var(--knj-ink-2);margin-bottom:6px}
.knj-form-section .knj-form-label{font-weight:400}
/* 中央「开发任务」页签：铺满主区 */
.knj-workbench{height:100%;display:flex;flex-direction:column;padding:0;overflow:hidden;box-sizing:border-box;color:var(--knj-ink);background:var(--dsw-alias-bg-base)}
/* 工作台顶部：文字 tab（选中 = 深字 + 1px 下划线，无彩色） */
.knj-wb-head{display:flex;align-items:center;gap:8px;border-bottom:1px solid var(--knj-hair);padding:0 16px;flex:none;flex-wrap:wrap;min-height:44px}
.knj-wb-tabs{display:flex;gap:4px}
.knj-wb-tab{background:transparent;border:none;padding:0 8px;height:44px;font-size:13px;cursor:pointer;color:var(--knj-ink-2);border-bottom:1px solid transparent;margin-bottom:-1px;font-family:inherit;transition:color .12s}
.knj-wb-tab:hover{color:var(--knj-ink)}
.knj-wb-tab.on{color:var(--knj-ink);border-bottom-color:var(--knj-ink)}
/* 任务/工作流卡片 */
.knj-item-card{border:1px solid var(--knj-hair);background:var(--dsw-alias-bg-layer-1);border-radius:6px;padding:10px 12px;margin-bottom:8px;transition:border-color .12s}
.knj-item-card:hover{border-color:var(--dsw-alias-border-l3)}
/* 右侧栏 tab 列表容器：左右留白，卡片不抵边 */
.knj-sidebar-list{padding:0 12px}
.knj-item-head{display:flex;align-items:center;justify-content:space-between;gap:8px}
.knj-item-title{flex:1;min-width:0;font-size:13px;font-weight:500;color:var(--knj-ink);cursor:pointer;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.knj-item-title:hover{color:var(--knj-accent)}
.knj-item-stage{font-size:12px;line-height:18px;color:var(--knj-ink-3);margin-top:4px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.knj-item-foot{display:flex;align-items:center;gap:8px;margin-top:8px}
.knj-item-foot .knj-spine{flex:1}
.knj-item-pct{font-size:12px;color:var(--knj-ink-3);min-width:32px;text-align:right;font-variant-numeric:tabular-nums}
/* 工作流行：标题与 meta 同行，操作 hover 才出现（一屏能扫完） */
.knj-wf-card{padding:8px 10px;margin-bottom:4px}
.knj-wf-row{display:flex;align-items:baseline;gap:10px;min-width:0}
.knj-wf-row .knj-item-title{flex:none;max-width:38%;cursor:pointer}
.knj-wf-meta{flex:1;min-width:0;font-size:12px;color:var(--knj-ink-3);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.knj-wf-row .row-actions{flex:none;opacity:0;transition:opacity .12s;display:inline-flex;gap:4px}
.knj-wf-card:hover .row-actions,.knj-wf-card:focus-within .row-actions{opacity:1}
.knj-kcard-mini.danger{color:var(--knj-err)}
/* 分页器（sticky 钉在列表底部） */
.knj-pager{display:flex;align-items:center;justify-content:center;gap:12px;margin-top:8px;position:sticky;bottom:0;background:var(--dsw-alias-bg-base);padding:8px 0 4px;border-top:1px solid var(--knj-hair);z-index:2}
.knj-pager button{background:transparent;border:1px solid var(--knj-hair);border-radius:4px;height:26px;padding:0 8px;cursor:pointer;color:var(--knj-ink-2);font-size:12px;font-family:inherit}
.knj-pager button:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--knj-ink)}
.knj-pager button:disabled{opacity:.4;cursor:not-allowed}
.knj-pager .pg{font-size:12px;color:var(--knj-ink-3);font-variant-numeric:tabular-nums}
.knj-workbench .knj-tabs{margin-bottom:12px}
/* 说明手册：左侧细刻度 + 72ch 行宽，代码片段用等宽字 */
/* 说明弹窗正文沿用 .knj-body 的 16px 左右留白：只覆盖上下，别写 padding 简写（会把左右清零→内容贴边） */
.knj-doc{padding-top:4px;padding-bottom:8px}
.knj-doc-sec{padding:18px 0 6px;border-top:1px solid var(--knj-hair-soft);max-width:68ch}
.knj-doc-sec:first-child{border-top:none;padding-top:6px}
.knj-doc-h{margin:0 0 10px;font-size:13px;font-weight:600;letter-spacing:0;color:var(--knj-ink)}
.knj-doc-line{margin:0 0 7px;font-size:12px;line-height:1.7;color:var(--knj-ink-2)}
.knj-doc-code{font-family:var(--knj-mono);font-size:11px;color:var(--knj-ink);background:var(--dsw-alias-markdown-inline-code);border:1px solid transparent;border-radius:3px;padding:1px 4px;white-space:nowrap}
/* 图编辑器（GraphEditor）：三段式画布 */
.knj-graph-editor{height:100%;display:flex;flex-direction:column;background:var(--dsw-alias-bg-base);color:var(--knj-ink)}
.knj-graph-editor.knj-fullscreen{position:fixed;inset:0;z-index:1000;background:var(--dsw-alias-bg-base)}
.knj-ge-head{display:flex;align-items:center;gap:4px;padding:8px 12px;border-bottom:1px solid var(--knj-hair);flex:none;flex-wrap:wrap;row-gap:8px}
.knj-ge-head .knj-head-sep{width:1px;height:16px;background:var(--knj-hair);flex:none;margin:0 4px}
.knj-ge-body{flex:1;display:grid;grid-template-columns:148px 1fr min(420px,36vw);min-height:0}
.knj-ge-palette{padding:12px 8px;border-right:1px solid var(--knj-hair-soft);overflow:auto;display:flex;flex-direction:column}
.knj-ge-canvas{position:relative;overflow:auto;background-image:radial-gradient(var(--dsw-alias-border-l2) 1px,transparent 1px);background-size:16px 16px;background-position:-1px -1px;background-color:var(--dsw-alias-bg-base)}
.knj-canvas-hint{position:absolute;left:14px;bottom:12px;font-size:11px;line-height:1;color:var(--knj-ink-3);pointer-events:none;background:var(--dsw-alias-bg-base);border:1px solid var(--knj-hair-soft);border-radius:3px;padding:5px 7px}
.knj-ge-props{border-left:1px solid var(--knj-hair-soft);overflow:auto;padding:12px}
.knj-ge-resizer{width:4px;cursor:col-resize;background:transparent;flex:none;transition:background .12s}
.knj-ge-resizer:hover{background:var(--knj-hair)}
.knj-ge-props-inner{display:flex;flex-direction:column;gap:12px}
.knj-ge-svg{display:block}
/* 左侧节点面板：文字列表，不是一排胶囊 */
.knj-ge-palette-title{font-size:12px;color:var(--knj-ink-3);padding:0 4px 8px}
.knj-ge-node-btn{display:flex;align-items:center;gap:8px;width:100%;height:30px;padding:0 8px;border:none;border-radius:4px;background:transparent;color:var(--knj-ink);font-size:13px;font-family:inherit;cursor:pointer;text-align:left;transition:background .12s}
.knj-ge-node-btn:hover{background:var(--dsw-alias-interactive-bg-hover)}
.knj-ge-node-btn svg{width:14px;height:14px;flex:none;color:var(--knj-ink-3)}
.knj-ge-node-btn .ic{width:14px;height:14px;flex:none;color:var(--knj-ink-3)}
/* ===== AI 助手对话坞（下半区：左对话过程 / 右对话输入）===== */
.knj-editor-main{flex:1;display:flex;flex-direction:column;min-height:0}
.knj-assist-dock{flex:none;height:36%;min-height:150px;max-height:60%;display:flex;border-top:1px solid var(--knj-hair);background:var(--dsw-alias-bg-base)}
.knj-assist-dock.collapsed{height:auto;min-height:0;max-height:none;border-top:1px solid var(--knj-hair)}
.knj-assist-collapsed{display:flex;align-items:center;gap:8px;padding:6px 12px}
.knj-assist-log{flex:1;min-width:0;display:flex;flex-direction:column;border-right:1px solid var(--knj-hair-soft)}
.knj-assist-log-head{display:flex;align-items:center;gap:8px;padding:6px 12px;border-bottom:1px solid var(--knj-hair-soft);font-size:12px;font-weight:500;color:var(--knj-ink-2);flex:none}
.knj-assist-log-head .meta{margin-left:auto;font-size:12px;font-weight:400;color:var(--knj-ink-3);display:inline-flex;align-items:center;gap:6px}
.knj-assist-msgs{flex:1;overflow:auto;padding:12px;display:flex;flex-direction:column;gap:12px}
.knj-assist-empty{font-size:12px;line-height:1.7;color:var(--knj-ink-3);max-width:56ch}
.knj-assist-msg{display:flex;gap:8px;max-width:100%}
.knj-assist-msg .av{width:20px;height:20px;border-radius:4px;flex:none;display:flex;align-items:center;justify-content:center;font-size:11px;background:var(--dsw-alias-bg-layer-2);color:var(--knj-ink-2);font-variant-numeric:tabular-nums}
.knj-assist-msg.user{flex-direction:row-reverse}
.knj-assist-msg.user .av{background:var(--dsw-alias-button-primary-fill);color:var(--dsw-alias-label-primary-inverted)}
.knj-assist-msg .body{min-width:0;max-width:86%}
.knj-assist-bubble{font-size:12px;line-height:1.7;color:var(--knj-ink);border:none;background:var(--dsw-alias-bg-layer-2);border-radius:4px;padding:8px 10px;white-space:pre-wrap;word-break:break-word}
.knj-assist-msg.user .knj-assist-bubble{background:var(--dsw-alias-interactive-bg-hover)}
.knj-assist-bubble code{font-family:var(--knj-mono);font-size:11px;background:var(--dsw-alias-markdown-inline-code);border-radius:2px;padding:0 4px}
.knj-assist-acts{margin-top:8px;border:1px solid var(--knj-hair);border-radius:4px;overflow:hidden;background:var(--dsw-alias-bg-base)}
.knj-assist-acts .cap{display:flex;align-items:center;gap:8px;padding:4px 8px;background:var(--dsw-alias-bg-layer-2);border-bottom:1px solid var(--knj-hair-soft);font-size:11px;font-weight:500;color:var(--knj-ink-2)}
.knj-assist-acts .cap .undo{margin-left:auto;font-weight:400;color:var(--knj-accent);cursor:pointer;background:none;border:none;font-size:11px;padding:0;font-family:inherit}
.knj-assist-acts .cap .undo:hover{text-decoration:underline}
.knj-assist-act{display:flex;align-items:flex-start;gap:8px;padding:4px 8px;font-size:12px;line-height:1.5;color:var(--knj-ink-2);border-bottom:1px solid var(--knj-hair-soft)}
.knj-assist-act:last-child{border-bottom:none}
.knj-assist-act .ic{flex:none;width:12px;height:12px;border-radius:2px;font-size:10px;font-weight:700;display:flex;align-items:center;justify-content:center;margin-top:2px;background:transparent;color:var(--knj-ink-3)}
.knj-assist-act-ok .ic{color:var(--knj-ok)}
.knj-assist-act-warn .ic{color:var(--knj-warn)}
.knj-assist-act .why{display:block;color:var(--knj-warn)}
.knj-assist-thinking{font-size:12px;color:var(--knj-ink-3);display:flex;align-items:center;gap:8px}
/* 过程行：助手工作步骤（灰字、逐条出现） */
.knj-assist-steps{display:flex;flex-direction:column;gap:2px;margin-bottom:8px}
.knj-assist-step{font-size:12px;line-height:1.5;color:var(--knj-ink-3);display:flex;align-items:flex-start;gap:8px}
.knj-assist-step .dot{flex:none;width:4px;height:4px;border-radius:1px;background:var(--dsw-alias-border-l3);margin-top:7px}
.knj-assist-step.pending{color:var(--knj-ink-2)}
.knj-assist-step .dot.busy{background:var(--knj-warn)}
.knj-assist-view{display:flex;align-items:center;gap:8px;margin-top:8px}
.knj-assist-view .meta{font-size:12px;color:var(--knj-ink-3)}
/* 实时流：正文流 + 推理 + 工具卡片 */
.knj-assist-stream{display:flex;flex-direction:column;gap:8px;margin-bottom:8px}
.knj-assist-reasoning{border:1px solid var(--knj-hair-soft);border-radius:4px;padding:6px 8px;background:transparent}
.knj-assist-reasoning .cap{font-size:11px;color:var(--knj-ink-3);margin-bottom:4px}
.knj-assist-reasoning .txt{font-size:12px;line-height:1.65;color:var(--knj-ink-2);max-height:130px;overflow:auto;white-space:pre-wrap;word-break:break-word}
.knj-assist-tools{display:flex;flex-direction:column;gap:4px}
.knj-assist-tool{display:flex;align-items:flex-start;gap:8px;font-size:11px;line-height:1.5;border:1px solid var(--knj-hair-soft);border-radius:4px;padding:4px 8px;background:transparent;color:var(--knj-ink-2)}
.knj-assist-tool .tool-ic{flex:none}
.knj-assist-tool .tool-name{font-weight:500;color:var(--knj-ink);flex:none}
.knj-assist-tool .tool-args{font-family:var(--knj-mono);color:var(--knj-ink-3);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:220px}
.knj-assist-tool .tool-res{color:var(--knj-ink-3);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:240px}
.knj-assist-tool-error{border-color:var(--knj-err)}
.knj-assist-live{font-size:12px;line-height:1.7;color:var(--knj-ink);white-space:pre-wrap;word-break:break-word}
.knj-assist-live .caret{display:inline-block;width:1px;height:13px;background:var(--knj-ink-3);margin-left:2px;vertical-align:-2px}
.knj-assist-input{width:288px;flex:none;display:flex;flex-direction:column;gap:8px;padding:12px;background:transparent;overflow:auto}
.knj-assist-input .lbl{font-size:12px;color:var(--knj-ink-3)}
.knj-assist-input textarea{width:100%;flex:1;min-height:52px;border:1px solid var(--knj-hair);border-radius:4px;background:var(--dsw-alias-bg-layer-1);padding:8px 10px;font-size:12px;line-height:1.6;resize:none;font-family:inherit;color:var(--knj-ink);box-sizing:border-box}
.knj-assist-input textarea:focus{outline:none;border-color:var(--knj-accent);box-shadow:0 0 0 1px var(--knj-accent)}
.knj-assist-chips{display:flex;flex-wrap:wrap;gap:4px}
.knj-assist-chip{font-size:12px;color:var(--knj-ink-2);border:1px solid var(--knj-hair);background:transparent;border-radius:4px;padding:2px 8px;cursor:pointer;font-family:inherit;text-align:left}
.knj-assist-chip:hover{border-color:var(--knj-accent);color:var(--knj-accent)}
.knj-assist-send{display:flex;align-items:center;gap:8px}
.knj-assist-send .hint{flex:1;font-size:11px;color:var(--knj-ink-3);line-height:1.45}
.knj-assist-send .knj-btn.primary{flex:none}
.knj-assist-err{border:1px solid var(--dsw-alias-state-error-primary);background:var(--knj-err-bg);color:var(--dsw-alias-label-primary);border-radius:4px;padding:4px 8px;font-size:12px;line-height:1.5}
.knj-assist-hl-dot{display:inline-block;width:6px;height:6px;border-radius:1px;background:var(--knj-ok)}
.knj-assist-hl-dot.busy{background:var(--knj-warn)}
/* 任务详情：流程节点卡片（纵向，整合状态/产物/执行记录） */
.knj-node-card{border:1px solid var(--knj-hair);background:var(--dsw-alias-bg-layer-1);border-radius:4px;margin-bottom:4px;overflow:hidden;transition:border-color .12s}
.knj-node-card:hover{border-color:var(--dsw-alias-border-l3)}
.knj-node-head{display:flex;align-items:center;gap:8px;padding:8px 10px;cursor:pointer}
.knj-node-head:hover{background:var(--dsw-alias-interactive-bg-hover)}
.knj-node-dot{display:none}
.knj-node-idx{font-family:var(--knj-mono);font-size:11px;line-height:16px;color:var(--knj-ink-3);flex:none;width:16px;text-align:right}
.knj-node-head .lamp{width:6px;height:6px;border-radius:1px;flex:none;margin:0 2px}
.knj-node-mark{flex:none;display:inline-flex;color:var(--knj-ink-3)}
.knj-node-mark svg{width:12px;height:12px}
.knj-node-title{font-size:13px;font-weight:500;color:var(--knj-ink);line-height:18px}
.knj-node-sub{font-size:12px;color:var(--knj-ink-3);line-height:16px;font-variant-numeric:tabular-nums}
.knj-node-body{border-top:1px solid var(--knj-hair-soft);padding:8px 10px;background:var(--dsw-alias-bg-base)}
.knj-node-sec{font-size:11px;font-weight:400;color:var(--knj-ink-3);margin:8px 0 4px}
.knj-node-sec:first-child{margin-top:0}
.knj-node-body pre{font-size:12px;line-height:1.5;overflow:auto;max-height:200px;margin:0;white-space:pre-wrap;word-break:break-all;color:var(--knj-ink-2);background:var(--dsw-alias-bg-layer-1);border:1px solid var(--knj-hair-soft);border-radius:4px;padding:8px;font-family:var(--knj-mono)}
/* ===== 开发任务看板化：主区接管 + 5 列 + 表格 ===== */
html[data-dsh-knj-board] [data-pane="conversation"]{display:none !important}
html[data-dsh-knj-board] [class*="centerCol"]>*:not([data-dsh-knj-board-view]){display:none !important}
[data-dsh-knj-board-view]{height:100%;min-width:0;flex:1;display:flex;flex-direction:column}
.knj-board-head{display:flex;align-items:center;gap:8px;padding:0 16px;min-height:44px;border-bottom:1px solid var(--knj-hair);background:transparent;flex-wrap:wrap;flex:none}
.knj-board-title{font-size:13px;font-weight:500;color:var(--knj-ink);margin:0;margin-right:4px}
/* 视图切换：文字 + 下划线（与顶部 tab 同一语言） */
.knj-view-toggle{display:flex;gap:2px}
.knj-view-toggle button{border:none;border-bottom:1px solid transparent;background:transparent;border-radius:0;height:44px;margin-bottom:-1px;padding:0 8px;font-size:13px;cursor:pointer;color:var(--knj-ink-2);font-family:inherit;transition:color .12s}
.knj-view-toggle button:hover{color:var(--knj-ink)}
.knj-view-toggle button.on{color:var(--knj-ink);border-bottom-color:var(--knj-ink)}
.knj-search{flex:1;min-width:140px;max-width:240px;border:1px solid var(--knj-hair);background:transparent;border-radius:4px;height:28px;padding:0 8px;font-size:12px;color:var(--knj-ink);box-sizing:border-box;font-family:inherit}
.knj-search::placeholder{color:var(--knj-ink-3)}
.knj-search:focus{outline:none;border-color:var(--knj-accent);box-shadow:0 0 0 1px var(--knj-accent)}
/* 看板：列不是卡片，只有一条 hairline 分隔 */
.knj-kanban{flex:1;display:flex;gap:0;padding:0;overflow-x:auto;min-height:0}
.knj-col{flex:1;min-width:200px;max-width:340px;background:transparent;border:none;border-left:1px solid var(--knj-hair-soft);border-radius:0;display:flex;flex-direction:column;max-height:100%;overflow:hidden;padding:0 12px}
.knj-col:first-child{border-left:none;padding-left:16px}
.knj-col:last-child{padding-right:16px}
.knj-col.knj-drop{outline:1px dashed var(--knj-accent);outline-offset:-4px}
.knj-col-head{display:flex;align-items:center;gap:8px;padding:12px 0 8px;flex:none}
.knj-col-dot{width:6px;height:6px;border-radius:1px;flex:none}
.knj-col-name{font-size:12px;font-weight:400;color:var(--knj-ink-2)}
.knj-col-count{font-size:12px;color:var(--knj-ink-3);margin-left:auto;font-variant-numeric:tabular-nums}
.knj-col-body{padding:0 0 8px;overflow-y:auto;display:flex;flex-direction:column;gap:8px;flex:1}
.knj-col-empty{text-align:center;color:var(--knj-ink-3);font-size:12px;padding:16px 0;border:1px dashed var(--knj-hair);border-radius:4px}
.knj-col-hint{text-align:center;color:var(--knj-ink-3);font-size:11px;padding:4px 0;flex:none}
.knj-kcard{border:1px solid var(--knj-hair);background:var(--dsw-alias-bg-layer-1);border-radius:4px;padding:8px 10px;display:flex;flex-direction:column;gap:8px;box-shadow:none;transition:border-color .12s}
.knj-kcard:hover{border-color:var(--dsw-alias-border-l3)}
.knj-kcard.dragging{opacity:.45}
.knj-kcard.draggable{cursor:grab}
.knj-kcard-top{display:flex;align-items:flex-start;gap:8px}
.knj-kcard-title{font-size:13px;line-height:18px;font-weight:400;flex:1;color:var(--knj-ink);cursor:pointer;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.knj-kcard-title:hover{color:var(--knj-accent)}
.knj-kcard-stage{font-size:12px;color:var(--knj-ink-3);line-height:16px}
.knj-kcard-meta{display:flex;align-items:center;gap:8px;flex:none}
.knj-kcard-time{font-size:12px;color:var(--knj-ink-3);font-variant-numeric:tabular-nums}
.knj-kcard-actions{margin-left:auto;display:flex;gap:10px;flex:none;opacity:0;transition:opacity .12s}
.knj-kcard:hover .knj-kcard-actions,.knj-kcard:focus-within .knj-kcard-actions{opacity:1}
.knj-kcard-mini{border:none;background:none;border-radius:0;height:auto;padding:0;font-size:12px;cursor:pointer;color:var(--knj-ink-3);font-family:inherit}
.knj-kcard-mini:hover{color:var(--knj-ink)}
.knj-kcard-mini.danger:hover{color:var(--knj-err)}
.knj-table-view{flex:1;min-height:0;padding:0;display:flex;flex-direction:column}
.knj-tbl-wrap{background:transparent;border:none;border-radius:0;overflow:auto;display:flex;flex-direction:column;flex:1}
table.knj-tbl{width:100%;border-collapse:collapse;table-layout:fixed}
.knj-tbl th{position:sticky;top:0;z-index:1;text-align:left;font-size:12px;color:var(--knj-ink-3);font-weight:400;padding:0 12px;height:32px;border-bottom:1px solid var(--knj-ink);background:var(--dsw-alias-bg-base);white-space:nowrap}
.knj-tbl th:first-child{padding-left:16px}
.knj-tbl th:last-child{padding-right:16px}
.knj-tbl th.knj-sortable{cursor:pointer;user-select:none}
.knj-tbl th.knj-sortable:hover{color:var(--knj-ink)}
.knj-tbl th .arr{display:inline-block;width:0;height:0;margin-left:5px;vertical-align:middle;border-left:3px solid transparent;border-right:3px solid transparent}
.knj-tbl th .arr.asc{border-bottom:4px solid var(--knj-ink-2)}
.knj-tbl th .arr.desc{border-top:4px solid var(--knj-ink-2)}
.knj-tbl td{padding:0 12px;height:40px;border-bottom:1px solid var(--knj-hair-soft);font-size:12px;vertical-align:middle;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--knj-ink-2);font-variant-numeric:tabular-nums}
.knj-tbl td:first-child{padding-left:16px}
.knj-tbl td:last-child{padding-right:16px}
.knj-tbl tbody tr{cursor:pointer}
.knj-tbl tbody tr:hover{background:var(--dsw-alias-interactive-bg-hover)}
.knj-tbl tbody tr:focus-visible{outline:2px solid var(--knj-accent);outline-offset:-2px;box-shadow:inset 0 0 0 2px var(--knj-accent)}
.knj-kcard:focus-visible{outline:2px solid var(--knj-accent);outline-offset:2px;box-shadow:0 0 0 2px var(--knj-accent)}
.knj-tbl tbody tr:focus-visible .row-actions{opacity:1}
.knj-tbl .t-title{font-size:13px;color:var(--knj-ink);font-weight:400}
.knj-tbl .t-id{font-family:var(--knj-mono);font-size:11px;color:var(--knj-ink-3)}
.knj-tbl .t-progress{display:flex;align-items:center;gap:8px}
.knj-tbl .t-count{font-size:11px;color:var(--knj-ink-3);font-variant-numeric:tabular-nums;white-space:nowrap}
.knj-tbl .row-actions{display:flex;gap:12px;justify-content:flex-end;opacity:0;transition:opacity .12s}
.knj-tbl tbody tr:hover .row-actions,.knj-tbl tbody tr:focus-within .row-actions{opacity:1}
.knj-tbl-empty{padding:32px;text-align:center;color:var(--knj-ink-3);font-size:12px}
.knj-pager2{display:flex;align-items:center;justify-content:flex-end;gap:8px;padding:8px 16px;border-top:1px solid var(--knj-hair);font-size:12px;color:var(--knj-ink-3);font-variant-numeric:tabular-nums;flex:none}
.knj-pager2 button{background:transparent;border:1px solid var(--knj-hair);border-radius:4px;height:26px;padding:0 8px;font-size:12px;cursor:pointer;color:var(--knj-ink-2);font-family:inherit}
.knj-pager2 button:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--knj-ink)}
.knj-pager2 button:disabled{opacity:.4;cursor:not-allowed}
.knj-archive-list{flex:1;padding:16px;overflow-y:auto}
.knj-arch-row{border:1px solid var(--knj-hair);background:var(--dsw-alias-bg-layer-1);border-radius:4px;padding:8px 12px;display:flex;align-items:center;gap:12px;margin-bottom:4px;height:40px;box-sizing:border-box}
.knj-arch-meta{margin-left:auto;font-size:12px;color:var(--knj-ink-3);font-variant-numeric:tabular-nums}
/* 流程运行：节点卡只靠边线表达状态，不发光、不呼吸 */
.knj-node-card.running{border-color:var(--knj-accent)}
.knj-node-card.done{border-left:2px solid var(--knj-ok)}
.knj-node-card.pending{opacity:.9}
.knj-node-card.failed{border-left:2px solid var(--knj-err)}
.knj-node-card.skipped{opacity:.5}
/* 详情页：工具条与图例（文字，不铺色块） */
.knj-toolbar{display:flex;align-items:center;gap:6px;flex-wrap:nowrap;min-width:0}
.knj-toolbar .knj-input{min-width:0;flex:0 1 auto}
.knj-iconbtn.on{color:var(--knj-accent);background:var(--knj-hair-soft)}
.knj-legend{display:flex;align-items:center;gap:12px;flex-wrap:wrap;font-size:12px;color:var(--knj-ink-3)}
.knj-legend .it{display:inline-flex;align-items:center;gap:6px}
.knj-legend .lamp{width:6px;height:6px;border-radius:1px;flex:none}
.knj-toolbar-pct{background:transparent;border:1px solid transparent;border-radius:4px;height:22px;padding:0 6px;font-size:11px;color:var(--knj-ink);cursor:pointer}
.knj-toolbar-pct:hover{border-color:var(--knj-hair);background:var(--dsw-alias-bg-layer-2)}
.knj-toolbar-meta{margin-left:auto;font-size:11px;color:var(--knj-ink-3)}
.knj-seg{display:inline-flex;border:1px solid var(--knj-hair);border-radius:4px;overflow:hidden}
.knj-seg button{border:none;background:transparent;padding:0 10px;height:26px;font-size:12px;color:var(--knj-ink-2);cursor:pointer;font-family:inherit}
.knj-seg button+button{border-left:1px solid var(--knj-hair)}
.knj-seg button.on{background:var(--dsw-alias-button-ghost-active-fill);color:var(--knj-ink)}
.knj-hairline{height:1px;background:var(--knj-hair-soft);margin:16px 0}
/* 详情：单行信息头 */
.knj-detail-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:12px}
.knj-detail-id{font-family:var(--knj-mono);font-size:11px;color:var(--knj-ink-3)}
.knj-keycap{display:inline-flex;align-items:center;height:20px;padding:0 6px;border:1px solid var(--knj-hair);border-radius:4px;font-size:11px;color:var(--knj-ink-2);font-family:var(--knj-mono)}
/* 需求描述块：中性面，无彩色边框 */
.knj-req-box{border:1px solid var(--knj-hair-soft);border-radius:4px;padding:8px 10px;background:var(--dsw-alias-bg-layer-1);font-size:13px;line-height:1.7;color:var(--knj-ink);white-space:pre-wrap;word-break:break-word;max-height:160px;overflow:auto}
/* 窄屏：先保证「能用」，再谈密度。900px 收一级，640px 再收一级。 */
@media (max-width: 900px){
.knj-board-head{padding:0 10px;row-gap:8px}
.knj-search{max-width:none;flex:1 1 160px}
.knj-wb-head{padding:0 10px}
.knj-ge-body{grid-template-columns:120px 1fr min(320px,42vw)!important}
.knj-assist-dock{height:44%;min-height:180px}
.knj-toolbar{flex-wrap:wrap;row-gap:6px}
.knj-detail-head{gap:6px}
.knj-tbl th:nth-child(3),.knj-tbl td:nth-child(3){display:none} /* 工作流 id：窄屏信息价值最低 */
.knj-tbl th:nth-child(5),.knj-tbl td:nth-child(5){display:none} /* 更新时间 */
}
@media (max-width: 640px){
.knj-ge-body{grid-template-columns:1fr!important;grid-template-rows:1fr auto!important}
.knj-ge-palette{display:none}
.knj-assist-dock{flex-direction:column;height:auto;max-height:46%}
.knj-assist-log{max-height:160px;min-height:0}
.knj-panel{width:100%!important;max-height:100vh!important;border-radius:0}
.knj-overlay{align-items:stretch}
.knj-row{flex-wrap:wrap;row-gap:6px}
.knj-kcard-actions{flex-wrap:wrap;row-gap:6px}
.knj-tbl{min-width:520px}
}
@media (prefers-reduced-motion: reduce){
.knj-workbench *,.knj-overlay *,.knj-graph-editor *{transition:none!important;animation:none!important}
}
`;

		/** 轻提示：读屏可见。错误信息用 assertive，其余用 polite，且保留 2s 时给读屏足够时间念完。 */
		function toast(msg) {
			const el = document.createElement('div');
			el.className = 'knj-toast';
			el.setAttribute('role', 'status');
			el.setAttribute('aria-live', 'polite');
			el.setAttribute('aria-atomic', 'true');
			el.textContent = msg;
			document.body.appendChild(el);
			setTimeout(() => el.remove(), 2600);
		}

		let overlayRoot = null;
		let overlayStyle = null;
		// 面板实例引用：关闭（display:none，组件不卸载）时停掉 3s 轮询，重开时恢复，
		// 否则隐藏面板持续每 3s 请求 /tasks + /workflows，白白烧请求与后台
		let overlayRef = null;
		/**
		 * 弹层无障碍兜底（一次性安装，覆盖全部 .knj-overlay）：
		 *  - 可见弹层补 role=dialog / aria-modal / aria-label（取 .knj-head 的 h2）
		 *  - Esc 走关闭（.knj-close 或「取消/返回/关闭」按钮）
		 *  - Tab 圈定在面板内（首尾回环），关闭后把焦点还给打开前的元素
		 * 用 MutationObserver 跟随显隐，避免逐个改 7 处弹层的 JSX。
		 */
		function installDialogA11y() {
			if (typeof document === 'undefined' || installDialogA11y.done || !document.body) return;
			installDialogA11y.done = true;
			let savedFocus = null;
			let openPanel = null;
			let queued = false;
			// 注意：.knj-overlay 是 position:fixed，offsetParent 恒为 null，不能拿它判可见性
			const isShown = (el) => {
				if (!el || !el.isConnected) return false;
				const cs = getComputedStyle(el);
				if (cs.display === 'none' || cs.visibility === 'hidden' || cs.opacity === '0') return false;
				const r = el.getBoundingClientRect();
				return r.width > 0 && r.height > 0;
			};
			const visibleOverlay = () => {
				const all = [...document.querySelectorAll('.knj-overlay')].reverse();
				return all.find(isShown) || null;
			};
			const focusables = (root) => [...root.querySelectorAll('button,[href],input,select,textarea,[tabindex]:not([tabindex="-1"])')]
				.filter((el) => !el.disabled && el.getClientRects().length > 0 && el.getAttribute('aria-hidden') !== 'true');
			const sync = () => {
				const ov = visibleOverlay();
				if (!ov) {
					if (openPanel) {
						openPanel = null;
						const back = savedFocus;
						savedFocus = null;
						if (back && document.contains(back)) { try { back.focus({ preventScroll: true }); } catch { back.focus(); } }
					}
					return;
				}
				const panel = ov.querySelector('.knj-panel');
				if (!panel) return;
				if (!panel.getAttribute('role')) panel.setAttribute('role', 'dialog');
				panel.setAttribute('aria-modal', 'true');
				if (!panel.getAttribute('aria-label') && !panel.getAttribute('aria-labelledby')) {
					const h = panel.querySelector('.knj-head h2, .knj-head h1, h2');
					const text = h && h.textContent.trim();
					if (text) panel.setAttribute('aria-label', text);
				}
				if (panel === openPanel) return;
				openPanel = panel;
				// 应用自己若已把焦点放进面板（例如需求描述自动聚焦），就不要抢
				if (panel.contains(document.activeElement)) return;
				savedFocus = document.activeElement;
				if (!panel.hasAttribute('tabindex')) panel.setAttribute('tabindex', '-1');
				const first = focusables(panel)[0] || panel;
				try { first.focus({ preventScroll: true }); } catch { first.focus(); }
			};
			const schedule = () => {
				if (queued) return;
				queued = true;
				const run = () => { queued = false; sync(); };
				if (typeof requestAnimationFrame === 'function') requestAnimationFrame(run); else setTimeout(run, 16);
			};
			document.addEventListener('keydown', (e) => {
				const ov = visibleOverlay();
				if (!ov) return;
				const panel = ov.querySelector('.knj-panel');
				if (!panel) return;
				if (e.key === 'Escape') {
					const closer = panel.querySelector('.knj-close')
						|| [...panel.querySelectorAll('button')].find((b) => /^(取消|返回|关闭)$/.test(b.textContent.trim()));
					if (closer) { e.preventDefault(); e.stopPropagation(); closer.click(); }
					return;
				}
				if (e.key !== 'Tab') return;
				const list = focusables(panel);
				if (!list.length) { e.preventDefault(); panel.focus(); return; }
				const first = list[0];
				const last = list[list.length - 1];
				const act = document.activeElement;
				if (!panel.contains(act)) { e.preventDefault(); first.focus(); return; }
				if (e.shiftKey && act === first) { e.preventDefault(); last.focus(); }
				else if (!e.shiftKey && act === last) { e.preventDefault(); first.focus(); }
			}, true);
			new MutationObserver(schedule).observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['style', 'class', 'hidden'] });
			sync();
		}
		function ensureStyle() {
			if (!overlayStyle) {
				overlayStyle = document.createElement('style');
				overlayStyle.textContent = css;
				document.head.appendChild(overlayStyle);
			}
			installDialogA11y();
		}
		function openOverlay(tab) {
			if (overlayRoot) {
				overlayRoot.style.display = 'flex';
				// 重开时恢复轮询（关闭期间已停）
				if (overlayRef) overlayRef.startPolling();
				return;
			}
			ensureStyle();
			overlayRoot = document.createElement('div');
			document.body.appendChild(overlayRoot);
			react_dom_client.createRoot(overlayRoot).render(react.createElement(Overlay, { initialTab: tab || 'tasks' }));
		}

		async function openScheduledWorkflowTask(taskId) {
			openDevBoard();
			try {
				const { task } = await api('/tasks/' + taskId);
				if (devBoardRef) devBoardRef.openTaskDetail(task);
				else pendingScheduledWorkflowTask = task;
			} catch (e) {
				toast(e.message);
			}
		}

		class Overlay extends react.Component {
			constructor(props) {
				super(props);
				this.state = { tab: props.initialTab || 'tasks', tasks: [], workflows: [], error: null, loading: true };
				overlayRef = this;
			}
			startPolling() { clearInterval(this._timer); this.refresh(); this._timer = setInterval(() => this.refresh(), 3000); }
			stopPolling() { clearInterval(this._timer); }
			componentDidMount() { this.startPolling(); }
			componentWillUnmount() { clearInterval(this._timer); if (overlayRef === this) overlayRef = null; }
			async refresh() {
				try {
					const [t, w] = await Promise.all([api('/tasks'), api('/workflows')]);
					this.setState({ tasks: t.tasks || [], workflows: w.workflows || [], error: null, loading: false });
				} catch (e) {
					this.setState({ error: e.message, loading: false });
				}
			}
			render() {
				const { tab, tasks, workflows, error } = this.state;
				return react.createElement('div', { className: 'knj-overlay' },
					react.createElement('div', { className: 'knj-panel' },
						react.createElement('div', { className: 'knj-head' },
							react.createElement('h2', null, '开发任务编排'),
							react.createElement('div', { className: 'knj-tabs', style: { margin: 0, marginLeft: 16 } },
								react.createElement('button', { className: 'knj-tab' + (tab === 'tasks' ? ' on' : ''), onClick: () => this.setState({ tab: 'tasks' }) }, '流程运行'),
								react.createElement('button', { className: 'knj-tab' + (tab === 'workflows' ? ' on' : ''), onClick: () => this.setState({ tab: 'workflows' }) }, '流程设计'),
							),
							react.createElement('button', { className: 'knj-close', title: '关闭', 'aria-label': '关闭', onClick: () => { if (overlayRoot) overlayRoot.style.display = 'none'; if (overlayRef) overlayRef.stopPolling(); } }, icon('x')),
						),
						react.createElement('div', { className: 'knj-body' },
							error ? react.createElement('div', { className: 'knj-err' }, '加载失败：' + error) : null,
							tab === 'tasks'
								? react.createElement(TasksView, { tasks, workflows, onChanged: () => this.refresh() })
								: react.createElement(WorkflowsView, { workflows, onChanged: () => this.refresh() }),
						),
					),
				);
			}
		}

		class TasksView extends react.Component {
			constructor(props) {
				super(props);
				this.state = { newTitle: '', newWf: '', showNew: false, detail: null, busy: false };
			}
			render() {
				const { tasks, workflows } = this.props;
				const { detail } = this.state;
				if (detail) {
					return react.createElement(TaskDetail, {
						task: detail,
						onBack: () => this.setState({ detail: null }),
						onChanged: async () => { await this.props.onChanged(); this.loadDetail(detail.id); },
					});
				}
				return react.createElement('div', null,
					react.createElement('div', { className: 'knj-row' },
						react.createElement('button', { className: 'knj-btn primary', onClick: () => this.setState({ showNew: !this.state.showNew }) }, icon('plus'), '新建任务'),
					),
					this.state.showNew ? react.createElement('div', { className: 'knj-card', style: { flexDirection: 'column', alignItems: 'stretch' } },
						react.createElement('div', { className: 'knj-row' },
							react.createElement('input', { className: 'knj-input', placeholder: '任务标题（如：新增文件下载功能）', value: this.state.newTitle, onChange: (e) => this.setState({ newTitle: e.target.value }) }),
						),
						react.createElement('div', { className: 'knj-row' },
							react.createElement('select', { className: 'knj-input', value: this.state.newWf, onChange: (e) => this.setState({ newWf: e.target.value }) },
								react.createElement('option', { value: '' }, '选择工作流…'),
								(workflows || []).map((w) => react.createElement('option', { key: w.id, value: w.id }, `${w.name}（${(w.nodes || []).filter((n) => n.type === 'task').length} 阶段）`)),
							),
							react.createElement('button', {
								className: 'knj-btn primary',
								disabled: this.state.busy || !this.state.newTitle,
								onClick: async () => {
									this.setState({ busy: true });
									try {
										await api('/tasks', { method: 'POST', body: { title: this.state.newTitle, workflowId: this.state.newWf || undefined } });
										toast('任务已创建并启动');
										this.setState({ newTitle: '', newWf: '', showNew: false });
										this.props.onChanged();
									} catch (e) { toast('创建失败：' + e.message); }
									this.setState({ busy: false });
								},
							}, '创建并启动'),
						),
					) : null,
					tasks.length === 0
						? react.createElement('div', { className: 'knj-empty' }, '暂无任务，点击「新建任务」开始')
						: tasks.map((t) => react.createElement('div', { key: t.id, className: 'knj-card' },
							react.createElement('div', { style: { flex: 1, cursor: 'pointer' }, onClick: () => this.loadDetail(t.id) },
								react.createElement('div', { className: 'title' }, t.title),
								react.createElement('div', { className: 'sub' }, `${t.id} · 工作流 ${t.workflowId}${t.currentStage ? ' · 阶段: ' + t.currentStage : ''}`),
							),
							stageSpine(taskStageStates(t), { wide: true }),
							statusTag(t.status),
							(t.status === 'failed' || t.status === 'cancelled')
								? react.createElement('button', { className: 'knj-btn', onClick: async () => { try { await api('/tasks/' + t.id + '/resume', { method: 'POST', body: {} }); toast('已继续'); this.props.onChanged(); } catch (e) { toast(e.message); } } }, '继续')
								: null,
						)),
				);
			}
			async loadDetail(id) {
				try { const { task } = await api('/tasks/' + id); this.setState({ detail: task }); }
				catch (e) { toast(e.message); }
			}
		}

		class TaskDetail extends react.Component {
			render() {
				const { task, onBack } = this.props;
				const steps = task.stageStates || [];
				const pct = progressPct(task);
				return react.createElement('div', null,
					react.createElement('div', { className: 'knj-row' },
						react.createElement('button', { className: 'knj-btn', onClick: onBack }, '← 返回'),
						react.createElement('div', { style: { flex: 1 } },
							react.createElement('div', { className: 'title', style: { fontSize: 13, fontWeight: 500 } }, task.title),
							react.createElement('div', { className: 'sub' }, `${task.id} · 工作流 ${task.workflowId} · 进度 ${pct}%`),
						),
						statusTag(task.status),
					),
					react.createElement('div', { className: 'knj-steps' },
						steps.map((s, i) => {
							const meta = STAGE_META[s.status] || STAGE_META.pending;
							const isRunning = s.status === 'running';
							return react.createElement('div', { key: s.id, className: 'knj-step' },
								react.createElement('div', { className: 'link' + (s.status === 'done' ? ' done' : '') }),
								react.createElement('div', { className: 'dot', style: { background: meta.color, ...(isRunning ? { boxShadow: '0 0 0 3px color-mix(in srgb, var(--knj-lamp-run) 18%, transparent)' } : {}) } },
									s.status === 'done' ? icon('check') : isRunning ? icon('clock') : s.status === 'skipped' ? '–' : (i + 1),
								),
								react.createElement('div', { className: 'lbl' }, s.title),
								react.createElement('div', { className: 'act' },
									s.status === 'failed'
										? react.createElement('button', { className: 'knj-btn danger', onClick: () => this.rerunStage(s.id) }, '重跑')
										: null,
								),
							);
						}),
					),
					(task.status === 'failed' || task.status === 'cancelled')
						? react.createElement('div', { className: 'knj-row' },
							react.createElement('button', { className: 'knj-btn primary', onClick: () => this.resume() }, icon('play'), '继续'),
						)
						: null,
					task.error ? react.createElement('div', { className: 'knj-err' }, '错误：' + task.error) : null,
				);
			}
			async rerunStage(stageId) {
				try {
					await api('/tasks/' + this.props.task.id + '/rerun-stage', { method: 'POST', body: { stageId } });
					toast('已重跑阶段：' + stageId);
					setTimeout(() => this.props.onChanged(), 500);
				} catch (e) { toast(e.message); }
			}
			async resume() {
				try {
					await api('/tasks/' + this.props.task.id + '/resume', { method: 'POST', body: {} });
					toast('任务继续运行');
					setTimeout(() => this.props.onChanged(), 500);
				} catch (e) { toast(e.message); }
			}
		}

		class WorkflowsView extends react.Component {
			constructor(props) {
				super(props);
				this.state = { editing: null };
				this.importRef = react.createRef();
			}
			/** 导入模板文件：解析成功后直接进入编辑器（检查后保存） */
			async onImportFile(e) {
				const input = e.target;
				const file = input.files && input.files[0];
				input.value = ''; // 清空，允许再次选择同一文件
				if (!file) return;
				try {
					const r = parseWorkflowFile(await file.text(), (this.props.workflows || []).map((w) => w.id));
					if (!r.ok) { toast('导入失败：' + r.error); return; }
					this.setState({ editing: r.wf });
					toast(r.conflict
						? '已导入「' + r.wf.name + '」：本地已存在同 ID 工作流，保存将覆盖（可在 ID 输入框改名）'
						: '已导入「' + r.wf.name + '」，检查后点保存');
				} catch (err) { toast('读取文件失败：' + (err && err.message ? err.message : err)); }
			}
			render() {
				const { workflows } = this.props;
				const { editing } = this.state;
				if (editing) return react.createElement(GraphEditor, { workflow: editing, existingIds: (workflows || []).map((w) => w.id), onBack: () => this.setState({ editing: null }), onSaved: async () => { this.props.onChanged(); this.setState({ editing: null }); } });
				return react.createElement('div', null,
					react.createElement('div', { className: 'knj-row' },
						react.createElement('button', { className: 'knj-btn', title: '从 JSON 模板文件（.workflow.json）导入工作流', onClick: () => this.importRef.current && this.importRef.current.click() }, '导入'),
						react.createElement('button', { className: 'knj-btn primary', onClick: () => {
							this.setState({ editing: { id: 'wf-' + Date.now().toString(36), name: '', description: '', schemaVersion: 2, inputs: [], nodes: [{ id: 'start', type: 'start' }, { id: 'end', type: 'end' }], edges: [] } });
						} }, icon('plus'), '新建工作流'),
						react.createElement('input', { ref: this.importRef, type: 'file', accept: '.json,application/json', style: { display: 'none' }, onChange: (e) => this.onImportFile(e) }),
					),
					(workflows || []).length === 0
						? react.createElement('div', { className: 'knj-empty' }, '暂无工作流，可「导入」模板文件或新建')
						: (workflows || []).map((w) => react.createElement('div', { key: w.id, className: 'knj-card' },
							react.createElement('div', { style: { flex: 1 } },
								react.createElement('div', { className: 'title' }, w.name),
								react.createElement('div', { className: 'sub' }, `${w.id} · ${(w.nodes || []).filter((n) => n.type === 'task').length} 个阶段 · ${w.description || ''}`),
							),
							react.createElement('button', { className: 'knj-btn', title: '导出该工作流为 JSON 模板文件', onClick: () => exportWorkflowFile(w) }, '导出'),
							react.createElement('button', { className: 'knj-btn', onClick: () => this.setState({ editing: w }) }, '编辑'),
							react.createElement('button', { className: 'knj-btn danger', onClick: async () => { try { await api('/workflows/' + w.id, { method: 'DELETE' }); this.props.onChanged(); } catch (e) { toast(e.message); } } }, '删除'),
						)),
				);
			}
		}

		/** 沿边 from 是否可达 to（有向路径存在） */
		function hasPath(edges, from, to) {
			const seen = new Set();
			const dfs = (id) => {
				if (id === to) return true;
				if (seen.has(id)) return false;
				seen.add(id);
				return edges.some((e) => e.from === id && dfs(e.to));
			};
			return dfs(from);
		}

		/** 分层自动布局：拓扑排序（忽略环边）→ 按深度分层 → 每层垂直排列。返回 { nodeId: {x,y} } */
		function autoLayout(nodes, edges) {
			const byId = new Map(nodes.map((n) => [n.id, n]));
			const adj = new Map();
			const inDeg = new Map();
			nodes.forEach((n) => { adj.set(n.id, []); inDeg.set(n.id, 0); });
			edges.forEach((e) => {
				if (hasPath(edges, e.to, e.from)) return; // 环边：to 可达 from，跳过（不参与分层）
				if (!adj.has(e.from) || !adj.has(e.to)) return;
				adj.get(e.from).push(e.to);
				inDeg.set(e.to, inDeg.get(e.to) + 1);
			});
			const queue = nodes.filter((n) => inDeg.get(n.id) === 0).map((n) => n.id);
			const depth = new Map();
			queue.forEach((id) => depth.set(id, 0));
			while (queue.length) {
				const id = queue.shift();
				for (const to of adj.get(id) || []) {
					const d = (depth.get(id) || 0) + 1;
					if (!depth.has(to) || d > depth.get(to)) depth.set(to, d);
					inDeg.set(to, inDeg.get(to) - 1);
					if (inDeg.get(to) === 0) queue.push(to);
				}
			}
			const maxD = Math.max(0, ...depth.values());
			nodes.forEach((n) => { if (!depth.has(n.id)) depth.set(n.id, maxD); });
			const layers = new Map();
			depth.forEach((d, id) => { if (!layers.has(d)) layers.set(d, []); layers.get(d).push(id); });
			const LAYER_W = 200, NODE_H = 96;
			const pos = {};
			[...layers.keys()].sort((a, b) => a - b).forEach((d) => {
				const ids = layers.get(d);
				const totalH = ids.length * NODE_H;
				ids.forEach((id, i) => {
					pos[id] = { x: 120 + d * LAYER_W, y: 80 + i * NODE_H + Math.max(0, (3 - ids.length) * NODE_H / 2) };
				});
			});
			return pos;
		}

		/** 图编辑器：画布 + 节点面板 + 属性面板，自研 SVG */
		class GraphEditor extends react.Component {
			constructor(props) {
				super(props);
				const wf = props.workflow && Array.isArray(props.workflow.nodes)
					? JSON.parse(JSON.stringify(props.workflow))
					: { id: 'wf-' + Date.now().toString(36), name: '', description: '', schemaVersion: 2, inputs: [], nodes: [{ id: 'start', type: 'start' }, { id: 'end', type: 'end' }], edges: [] };
				// 初始布局：已有坐标（保存过的布局）就保留，缺失的用 autoLayout 补，避免首次渲染 SVG 坐标 NaN
				const pos = autoLayout(wf.nodes, wf.edges);
				wf.nodes = wf.nodes.map((n) => ({
					...n,
					x: typeof n.x === 'number' ? n.x : (pos[n.id]?.x ?? 200),
					y: typeof n.y === 'number' ? n.y : (pos[n.id]?.y ?? 200),
				}));
				this.state = { wf, selectedId: null, selectedEdge: null, drag: null, linking: null, hoverId: null, panning: null, zoom: 1, fullscreen: false, propsWidth: 380, resizing: null, schemaError: null, busy: false, error: null, showGuide: false, showNodeGuide: false, tooltip: null, canUndo: false, canRedo: false, assistOpen: true, assistMessages: [], assistInput: '', assistBusy: false, assistError: null, assistChanged: [], inputsOpen: false };
				this.schemaRef = react.createRef();
				this.fileRef = react.createRef();
				// undo/redo：history 存"已提交状态序列"（栈顶 = 最近提交态，undo 恢复它的前一个）；redoStack 存被撤销的状态
				this.history = [JSON.parse(JSON.stringify(wf))];
				this.redoStack = [];
				this._commitTimer = null; // 输入防抖提交计时器
			}
			componentDidMount() {
				document.addEventListener('keydown', this.onKeyDown);
			}
			componentWillUnmount() {
				document.removeEventListener('keydown', this.onKeyDown);
				this._assistCancelled = true; // 停止过程轮询，避免卸载后 setState/计时器泄漏
			}
			onKeyDown = (e) => {
				// 焦点在输入控件里时让浏览器走原生编辑撤销，不拦截
				const t = e.target;
				if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)) return;
				if (e.key === 'Escape') {
					this.setState({ linking: null, hoverId: null, selectedId: null, selectedEdge: null });
					return;
				}
				if (e.key === 'Delete' || e.key === 'Backspace') {
					const key = this.state.selectedEdge;
					if (!key) return;
					if (key.startsWith('human:')) { toast('人工节点的去向请在该节点的配置里改'); return; }
					e.preventDefault();
					this.removeEdge(key);
					return;
				}
				if ((e.ctrlKey || e.metaKey) && !e.altKey) {
					const k = (e.key || '').toLowerCase();
					if (k === 'z' && !e.shiftKey) { e.preventDefault(); this.undo(); }
					else if (k === 'y' || (k === 'z' && e.shiftKey)) { e.preventDefault(); this.redo(); }
				}
			}
			/** 记录一个已提交状态进 history（与栈顶相同则跳过去重）；清空 redo 栈 */
			pushHistory(snap) {
				const prev = this.history[this.history.length - 1];
				if (prev && JSON.stringify(prev) === JSON.stringify(snap)) return;
				this.history.push(snap);
				if (this.history.length > 101) this.history.shift();
				this.redoStack = [];
				this.setState({ canUndo: this.history.length > 1, canRedo: false });
			}
			/** 一次性动作：变更完成后调用，提交变更后的状态（nextWf 为已变更的工作流） */
			pushNow(nextWf) {
				this.flushPending(); // 先提交 pending 输入，保证撤销顺序
				this.pushHistory(JSON.parse(JSON.stringify(nextWf)));
			}
			/** 输入类变更：变更后调用，600ms 无输入后提交（合并连续输入为一个动作） */
			scheduleCommit() {
				clearTimeout(this._commitTimer);
				this._commitTimer = setTimeout(() => {
					this._commitTimer = null;
					this.pushHistory(JSON.parse(JSON.stringify(this.state.wf)));
				}, 600);
			}
			/** 提交待防抖的输入变更（立即入栈，保证顺序） */
			flushPending() {
				if (this._commitTimer) {
					clearTimeout(this._commitTimer);
					this._commitTimer = null;
					this.pushHistory(JSON.parse(JSON.stringify(this.state.wf)));
				}
			}
			undo() {
				this.flushPending();
				if (this.history.length < 2) return; // 栈里至少要有「当前提交态 + 一个历史」
				this.redoStack.push(JSON.parse(JSON.stringify(this.state.wf)));
				this.history.pop();
				this.setState({ wf: this.history[this.history.length - 1], selectedId: null, selectedEdge: null, canUndo: this.history.length > 1, canRedo: true });
			}
			redo() {
				if (!this.redoStack.length) return;
				const cur = JSON.parse(JSON.stringify(this.state.wf));
				const next = this.redoStack.pop();
				this.history.push(cur);
				if (this.history.length > 101) this.history.shift();
				this.setState({ wf: next, selectedId: null, selectedEdge: null, canUndo: true, canRedo: this.redoStack.length > 0 });
			}
			relayout() {
				const wf = this.state.wf;
				const pos = autoLayout(wf.nodes, wf.edges);
				wf.nodes = wf.nodes.map((n) => ({ ...n, x: pos[n.id].x, y: pos[n.id].y }));
				this.pushNow(wf); // 自动布局作为一次可撤销动作
				this.setState({ wf });
			}
			setWf(patch) { this.setState({ wf: { ...this.state.wf, ...patch } }); } // 名称/ID 元数据不进 undo
			patchNode(id, patch, record = true) {
				if (record) this.scheduleCommit();
				const wf = this.state.wf;
				wf.nodes = wf.nodes.map((n) => n.id === id ? { ...n, ...patch } : n);
				this.setState({ wf });
			}
			/** 修改阶段编码（id）：同步更新边与 human 跳转，prompt 引用需手动更新 */
			patchNodeId(oldId, newId) {
				if (!newId || newId === oldId) return;
				if (!/^[a-zA-Z0-9._-]+$/.test(newId) || newId.includes('..')) { toast('阶段编码只能含字母/数字/._-'); return; }
				this.scheduleCommit(); // 逐键输入防抖合并
				const wf = this.state.wf;
				if (wf.nodes.some((n) => n.id === newId && n.id !== oldId)) { toast('阶段编码已存在'); return; }
				// 改 id 后同步所有引用：edges from/to、其他节点的 routes[].to / approveTo / rejectTo / displayFrom / inputs[].from
				const nodes = wf.nodes.map((n) => {
					if (n.id === oldId) return { ...n, id: newId };
					const u = { ...n };
					if (n.approveTo === oldId) u.approveTo = newId;
					if (n.rejectTo === oldId) u.rejectTo = newId;
					if (n.displayFrom === oldId) u.displayFrom = newId;
					if (Array.isArray(n.routes)) u.routes = n.routes.map((r) => (r.to === oldId ? { ...r, to: newId } : r));
					if (Array.isArray(n.inputs)) u.inputs = n.inputs.map((r) => (r.from === oldId ? { ...r, from: newId } : r));
					return u;
				});
				const edges = wf.edges.map((e) => ({ ...e, from: e.from === oldId ? newId : e.from, to: e.to === oldId ? newId : e.to }));
				// 改名成功后若当前选中就是被改名节点，同步 selectedId，避免选中节点"失联"导致属性面板闪空
				this.setState({ wf: { ...wf, nodes, edges }, selectedId: this.state.selectedId === oldId ? newId : this.state.selectedId });
				toast('阶段编码已更新为 ' + newId + '；prompt 里的 ${' + oldId + '.字段} 引用请手动改为 ${' + newId + '.字段}');
			}
			addNode(type) {
				const wf = this.state.wf;
				const id = type + '-' + Date.now().toString(36);
				const base = { id, type, title: type, x: 200, y: 200 };
				if (type === 'task') {
					Object.assign(base, { inputs: [], body: { prompt: '', mode: 'single', output: {} }, prehook: [], posthook: [] });
				} else if (type === 'human') {
					// 人工节点不预设去向：通常在流程中间（如设计评审），去向由用户按需配置
					Object.assign(base, { displayFrom: '', routes: [] });
				}
				wf.nodes.push(base);
				this.pushNow(wf); // 新增节点后提交，撤销可移除
				this.setState({ wf, selectedId: id });
			}
			removeNode(id) {
				const wf = this.state.wf;
				if (id === 'start' || id === 'end') return;
				wf.nodes = wf.nodes.filter((n) => n.id !== id);
				wf.edges = wf.edges.filter((e) => e.from !== id && e.to !== id);
				this.pushNow(wf); // 删除后提交，撤销可恢复
				this.setState({ wf, selectedId: null });
			}
			buildGraph() {
				const wf = this.state.wf;
				return {
					id: wf.id, name: wf.name, description: wf.description || '',
					schemaVersion: 2, inputs: wf.inputs || [],
					nodes: wf.nodes.map((n) => {
						const out = { ...n, inputs: (n.inputs || []).filter((r) => r.from && r.field) };
						// 人工节点统一输出 routes（旧 approveTo/rejectTo 自动迁移为 通过/驳回 两条去向），并清掉旧字段
						if (n.type === 'human') {
							if (!Array.isArray(n.routes)) {
								const routes = [];
								if (n.approveTo) routes.push({ label: '通过', to: n.approveTo, tone: 'success' });
								if (n.rejectTo) routes.push({ label: '驳回', to: n.rejectTo, tone: 'danger' });
								out.routes = routes;
							}
							delete out.approveTo;
							delete out.rejectTo;
						}
						return out;
					}),
					// 边规范化：value 智能转换（'true'→true、'5'→5；${} 引用保留字符串）、
					// op=in 时 value 转数组、空 when 置 null、同 from→to 去重合并（自愈历史脏数据）
					edges: (() => {
						// UI 值输入框存的是字符串，而 subagent 输出的布尔/数字是真值——
						// 不转换则 'true' === true 永远失配、条件静默走 default。
						const coerce = (v) => {
							if (typeof v !== 'string') return v;
							if (v.startsWith('${')) return v; // 引用字符串（运行时解析），保留
							if (v === 'true') return true;
							if (v === 'false') return false;
							if (v !== '' && !isNaN(Number(v))) return Number(v);
							return v;
						};
						const norm = wf.edges.map((e) => {
							if (e.when && e.when.op === 'in' && typeof e.when.value === 'string') {
								return { ...e, when: { ...e.when, value: e.when.value.split(',').map((s) => s.trim()).filter(Boolean).map(coerce) } };
							}
							if (e.when && typeof e.when.value === 'string') {
								return { ...e, when: { ...e.when, value: coerce(e.when.value) } };
							}
							if (e.when && !e.when.field) return { ...e, when: null };
							return e;
						});
						const out = [];
						const idxByPair = new Map();
						for (const e of norm) {
							const k = e.from + '->' + e.to;
							const i = idxByPair.get(k);
							if (i === undefined) { idxByPair.set(k, out.length); out.push(e); continue; }
							const prev = out[i];
							// 两条都有条件时不自动合并（静默丢条件会悄悄改变路由语义）：
							// 两条都保留，让服务端 validateWorkflow 报「重复边」给用户明确提示。
							if (prev.when && e.when) { out.push(e); continue; }
							// 一条有条件一条没有（如历史脏数据 when 边 + 纯 default 边）→ 合并：when 取有值者，default 任一真则保留
							out[i] = {
								...prev,
								when: prev.when || e.when || null,
								default: !!(prev.default || e.default),
							};
						}
						return out;
					})(),
				};
			}
			async save() {
				const wf = this.state.wf;
				if (!wf.name || !wf.id) { toast('请填写工作流名称和 ID'); return; }
				const graph = this.buildGraph();
				this.setState({ busy: true });
				try {
					await api('/workflows', { method: 'POST', body: graph });
					toast('已保存');
					// 保存成功 = 新基线：规范化结果（去重边/迁移 routes）回写 state，UI 立即干净
					this.flushPending();
					this.setState({ wf: graph });
					this.history = [JSON.parse(JSON.stringify(graph))];
					this.redoStack = [];
					this.setState({ canUndo: false, canRedo: false });
					this.props.onSaved();
				} catch (e) {
					toast('保存失败：' + e.message);
					this.setState({ busy: false });
				}
			}
			/** 导出当前画布为工作流模板 JSON 文件（buildGraph 规范化后导出，可原样导回） */
			exportWf() {
				exportWorkflowFile(this.buildGraph());
			}
			pickImportFile() {
				if (this.fileRef.current) this.fileRef.current.click();
			}
			/** 读取用户选择的模板文件并载入编辑器（替换当前画布，撤销栈重置） */
			async onImportFile(e) {
				const input = e.target;
				const file = input.files && input.files[0];
				input.value = ''; // 清空，允许再次选择同一文件
				if (!file) return;
				try {
					const r = parseWorkflowFile(await file.text(), this.props.existingIds || []);
					if (!r.ok) { toast('导入失败：' + r.error); return; }
					this.setState({ wf: r.wf, selectedId: null, selectedEdge: null });
					this.history = [JSON.parse(JSON.stringify(r.wf))];
					this.redoStack = [];
					this.setState({ canUndo: false, canRedo: false });
					toast(r.conflict
						? '已导入「' + r.wf.name + '」：本地已存在同 ID 的工作流，保存时将覆盖（可在 ID 输入框改名）'
						: '已导入「' + r.wf.name + '」，检查后点保存');
				} catch (err) {
					toast('读取文件失败：' + (err && err.message ? err.message : err));
				}
			}
			// 画布交互：节点拖拽
			startDrag(id, e) {
				const node = this.state.wf.nodes.find((n) => n.id === id);
				const p = this.canvasPoint(e.clientX, e.clientY);
				this.setState({ drag: { id, ox: p.x - node.x, oy: p.y - node.y } });
			}
			// 拖拽连线（从端口拖出；dir=in 表示从左侧输入端口反向连）
			startLink(id, e, dir = 'out') {
				e.stopPropagation();
				const node = this.state.wf.nodes.find((n) => n.id === id);
				const hw = this.halfW(node);
				this.setState({ linking: { fromId: id, dir, x: dir === 'in' ? node.x - hw : node.x + hw, y: node.y, replace: null } });
			}
			// 拖拽已有连线的端点改接（side='to' 改目标，side='from' 改起点）
			startReconnect(key, side, e) {
				e.stopPropagation();
				const [fromId, toId] = key.split('->');
				const fixedId = side === 'to' ? fromId : toId;
				const node = this.state.wf.nodes.find((n) => n.id === fixedId);
				if (!node) return;
				const dir = side === 'to' ? 'out' : 'in';
				const hw = this.halfW(node);
				this.setState({ linking: { fromId: fixedId, dir, x: dir === 'in' ? node.x - hw : node.x + hw, y: node.y, replace: { key, side } } });
			}
			// ---------- AI 助手对话坞 ----------
			/**
			 * 发一轮对话：异步启动（拿 requestId）→ 轮询过程事件（实时显示"助手在做什么"）
			 * → 完成后用返回的 workflow 替换画布（整轮一次撤销步）+ 高亮改动。
			 */
			async sendAssist(text) {
				const message = String(text != null ? text : this.state.assistInput || '').trim();
				if (!message || this.state.assistBusy) return;
				const history = assistHistory(this.state.assistMessages);
				const before = this.buildGraph();
				this._assistCancelled = false;
				this.setState((s) => ({
					assistBusy: true, assistError: null, assistInput: '',
					assistMessages: [...s.assistMessages, { role: 'user', content: message }],
				}));
				try {
					const started = await api('/assist', { method: 'POST', body: { workflow: before, message, history } });
					const requestId = started && started.requestId;
					if (!requestId) throw new Error('服务端未返回 requestId（请重启 dsh web 以启用过程显示）');
					await this.pollAssist(requestId, before);
				} catch (e) {
					const msg = e && e.message ? e.message : String(e);
					this.setState((s) => ({
						assistBusy: false, assistError: msg,
						assistMessages: [...s.assistMessages, { role: 'assistant', content: '', error: msg }],
					}));
				}
			}
			/**
			 * 轮询一轮对话的过程：先插入一条"进行中"的助手消息，把过程行逐步填进去；
			 * done 时应用结果（画布 + 动作卡）。轮询可被卸载取消（_assistCancelled）。
			 */
			async pollAssist(requestId, before) {
				const pollMs = 700;
				let since = 0;
				let steps = [];
				this.setState((s) => ({
					assistMessages: [...s.assistMessages, { role: 'assistant', content: '', steps: [], pending: true }],
				}));
				const patchLast = (patch) => this.setState((s) => {
					const msgs = s.assistMessages.slice();
					const i = msgs.length - 1;
					if (i < 0 || msgs[i].role !== 'assistant') return null;
					msgs[i] = { ...msgs[i], ...patch };
					return { assistMessages: msgs };
				});
				for (;;) {
					if (this._assistCancelled) return;
					let p = null;
					try {
						p = await api(`/assist/progress?id=${encodeURIComponent(requestId)}&since=${since}`);
					} catch (e) {
						// 网络抖动/服务重启：重试若干次后放弃，不把 UI 卡在 busy
						this._assistPollFails = (this._assistPollFails || 0) + 1;
						if (this._assistPollFails > 10) {
							const msg = e && e.message ? e.message : String(e);
							patchLast({ pending: false, error: '过程查询失败：' + msg });
							this.setState({ assistBusy: false, assistError: msg });
							return;
						}
						await new Promise((r) => setTimeout(r, pollMs));
						continue;
					}
					this._assistPollFails = 0;
					if (Array.isArray(p.events) && p.events.length) {
						since = p.events[p.events.length - 1].seq;
						steps = steps.concat(p.events.map((e) => ({ kind: e.kind, text: e.text })));
						patchLast({ steps });
					}
					// 实时流快照：助手正文/推理/工具调用（把过程信息量拉到接近原生对话）
					if (p.stream) patchLast({ stream: p.stream });
					if (p.done) {
						if (p.error) {
							patchLast({ pending: false, error: p.error });
							this.setState({ assistBusy: false, assistError: p.error });
							return;
						}
						const r = p.result || {};
						const next = r.workflow ? JSON.parse(JSON.stringify(r.workflow)) : null;
						if (!next || !Array.isArray(next.nodes) || !Array.isArray(next.edges)) {
							patchLast({ pending: false, error: '助手未返回有效工作流' });
							this.setState({ assistBusy: false, assistError: '助手未返回有效工作流' });
							return;
						}
						// 新节点没有坐标 → 用既有自动布局补齐（缺坐标会让 SVG 渲染出 NaN）
						const pos = autoLayout(next.nodes, next.edges);
						next.nodes = next.nodes.map((n) => ({
							...n,
							x: typeof n.x === 'number' ? n.x : (pos[n.id]?.x ?? 200),
							y: typeof n.y === 'number' ? n.y : (pos[n.id]?.y ?? 200),
						}));
						const changed = assistDiff(before, next);
						// 整轮改动 = 一次撤销步（Ctrl+Z 整轮回退，不与手绘步骤混淆）
						this.flushPending();
						this.pushHistory(JSON.parse(JSON.stringify(next)));
						this.setState({
							wf: next, selectedId: null, selectedEdge: null,
							assistChanged: [...changed.nodes, ...changed.edges],
							assistBusy: false,
						});
						patchLast({
							pending: false,
							content: r.reply || '（助手没有返回文字说明）',
							applied: Array.isArray(r.applied) ? r.applied : [],
							rejected: Array.isArray(r.rejected) ? r.rejected : [],
							childId: r.childId || null,
							elapsedMs: r.elapsedMs || null,
						});
						return;
					}
					await new Promise((r) => setTimeout(r, pollMs));
				}
			}
			/** 跳转到助手 subagent 会话，查看完整思考/工具调用过程 */
			viewAssistSession(childId) {
				const sessions = getSessionsService();
				const uiWorkspace = getUiWorkspaceService();
				if (!sessions && !uiWorkspace) { toast('会话服务暂不可用，请稍后重试'); return; }
				try {
					openSessionById(sessions, uiWorkspace, childId);
				} catch (e) {
					toast('跳转失败：' + (e && e.message ? e.message : e));
				}
			}
			/** 撤销本轮 AI 改动（整轮 = 一次撤销步，等价 Ctrl+Z） */
			undoAssistTurn() {
				this.undo();
				this.setState({ assistChanged: [] });
			}
			/** 新开一段对话：清空对话记录（画布草稿与已应用的改动保留，仍可 Ctrl+Z 回退） */
			startNewAssistChat() {
				if (this.state.assistBusy) { toast('助手正在处理中，完成后再新开对话'); return; }
				this.setState({ assistMessages: [], assistInput: '', assistError: null, assistChanged: [] });
				toast('已新开对话（画布改动保留，可 Ctrl+Z 回退）');
			}
			/** 左侧：对话过程（消息流 + 动作卡）；右侧：对话输入（指令 + 快捷 chip + 发送） */
			renderAssistDock() {
				const { assistOpen, assistMessages, assistInput, assistBusy, assistError, assistChanged } = this.state;
				if (!assistOpen) {
					return react.createElement('div', { className: 'knj-assist-dock collapsed' },
						react.createElement('div', { className: 'knj-assist-collapsed' },
							react.createElement('button', { className: 'knj-btn', onClick: () => this.setState({ assistOpen: true }), title: '展开 AI 助手对话坞' }, '🤖 AI 助手'),
							assistChanged.length
								? react.createElement('span', { style: { fontSize: 11, color: 'var(--dsw-alias-label-tertiary)' } }, `本轮 AI 改动 ${assistChanged.length} 处（未保存）`)
								: null,
						),
					);
				}
				const chips = [
					['环线', '把 verify 的驳回接回 coding，形成驳回重做环'],
					['插入', '在 coding 前插入一个「代码验证」节点，输出 passed（布尔）'],
					['分支', '给 verify 加一个按 passed 分流的排他网关：true 走人工评审，false 回 coding'],
					['改写', '把 verify 的行为 prompt 写得更清晰，要求输出失败原因'],
				];
				const msgs = [];
				if (assistMessages.length === 0) {
					msgs.push(react.createElement('div', { key: 'empty', className: 'knj-assist-empty' },
						'用自然语言描述要如何改这张流程图（如「在 coding 后面加一个代码验证节点，输出 passed，再接到人工评审」）。AI 的改动会应用到画布草稿：可 Ctrl+Z 撤销，满意后再点「保存」。'));
				}
				assistMessages.forEach((m, i) => msgs.push(this.renderAssistMessage(m, i)));
				if (assistBusy) {
					msgs.push(react.createElement('div', { key: 'busy', className: 'knj-assist-thinking' },
						react.createElement('span', { className: 'knj-assist-hl-dot busy' }), '助手正在设计改动…'));
				}
				return react.createElement('div', { className: 'knj-assist-dock' },
					react.createElement('div', { className: 'knj-assist-log' },
						react.createElement('div', { className: 'knj-assist-log-head' },
							react.createElement('span', null, '🤖 AI 助手 · 对话'),
							react.createElement('span', { className: 'meta' },
								react.createElement('span', { className: 'knj-assist-hl-dot' + (assistBusy ? ' busy' : '') }),
								assistBusy ? '思考中…' : '空闲',
							),
							react.createElement('button', { className: 'knj-btn', style: { height: 22, padding: '0 8px', fontSize: 11 }, disabled: assistBusy, onClick: () => this.startNewAssistChat(), title: '清空当前对话重新开始（画布草稿保留，可 Ctrl+Z 回退）' }, '＋ 新对话'),
							react.createElement('button', { className: 'knj-btn', style: { height: 22, padding: '0 8px', fontSize: 11 }, onClick: () => this.setState({ assistOpen: false }), title: '收起对话坞（画布更大）' }, '收起'),
						),
						react.createElement('div', { className: 'knj-assist-msgs' }, msgs),
					),
					react.createElement('div', { className: 'knj-assist-input' },
						react.createElement('div', { className: 'lbl' }, '给 AI 的指令'),
						react.createElement('textarea', {
							value: assistInput,
							placeholder: '例如：在 coding 后加一个代码验证节点，输出 passed（布尔），通过走人工评审、失败回到 coding…',
							onChange: (e) => this.setState({ assistInput: e.target.value }),
							onKeyDown: (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); this.sendAssist(); } },
						}),
						react.createElement('div', { className: 'knj-assist-chips' },
							chips.map(([label, text]) => react.createElement('button', {
								key: label, className: 'knj-assist-chip',
								onClick: () => this.setState({ assistInput: text }),
							}, `${label} · ${text.slice(0, 12)}…`)),
						),
						react.createElement('div', { className: 'knj-assist-send' },
							react.createElement('span', { className: 'hint' }, 'Enter 发送 · Shift+Enter 换行\nAI 的改动逐条校验，非法动作会说明原因'),
							react.createElement('button', {
								className: 'knj-btn primary',
								disabled: assistBusy || !String(assistInput || '').trim(),
								onClick: () => this.sendAssist(),
								title: assistBusy ? '正在处理上一轮' : '发送给 AI 助手',
							}, assistBusy ? '处理中…' : '发送'),
						),
						assistError ? react.createElement('div', { className: 'knj-assist-err' }, '调用失败：' + assistError) : null,
					),
				);
			}
			/** 单条消息：用户气泡 / 助手回复 + 本轮动作卡（成功✓ / 被拒! 带原因）+ 撤销本轮 */
			renderAssistMessage(m, i) {
				if (m.role === 'user') {
					return react.createElement('div', { key: 'm' + i, className: 'knj-assist-msg user' },
						react.createElement('div', { className: 'av' }, '我'),
						react.createElement('div', { className: 'body' }, react.createElement('div', { className: 'knj-assist-bubble' }, m.content)),
					);
				}
				const applied = Array.isArray(m.applied) ? m.applied : [];
				const rejected = Array.isArray(m.rejected) ? m.rejected : [];
				const body = [];
				// 实时流（接近原生对话）：助手正文增量 + 推理灰字 + 工具卡片
				const stream = m.stream || null;
				if (stream && (stream.text || stream.reasoning || (stream.tools && stream.tools.length))) {
					body.push(react.createElement('div', { key: 'stream', className: 'knj-assist-stream' },
						stream.reasoning
							? react.createElement('div', { className: 'knj-assist-reasoning' },
								react.createElement('div', { className: 'cap' }, '💭 思考'),
								react.createElement('div', { className: 'txt' }, stream.reasoning))
							: null,
						(stream.tools || []).filter((t) => !isStructuredOutputTool(t)).length
							? react.createElement('div', { className: 'knj-assist-tools' },
								// 结构化输出通道（structured_output）不是真正的工具调用：
								// 其内容 reply 已作为正文流展示，这里过滤掉，避免重复铺一大段 JSON
								stream.tools.filter((t) => !isStructuredOutputTool(t))
									.map((t, j) => react.createElement('div', { key: 't' + j, className: 'knj-assist-tool knj-assist-tool-' + (t.status || 'pending') },
										react.createElement('span', { className: 'tool-ic' }, t.status === 'error' ? '×' : t.status === 'done' ? '✓' : '·'),
										react.createElement('span', { className: 'tool-name' }, t.name || '工具'),
										t.args ? react.createElement('span', { className: 'tool-args' }, String(t.args).slice(0, 160)) : null,
										t.result ? react.createElement('span', { className: 'tool-res' }, String(t.result).slice(0, 200)) : null,
									)),
							)
							: null,
						stream.text
							? react.createElement('div', { className: 'knj-assist-live' },
								stream.text,
								m.pending ? react.createElement('span', { className: 'caret' }) : null)
							: null,
					));
				}
				// 过程行：助手实际做了什么（启动/读图/返回/校验/完成），灰字逐步显示
				const steps = Array.isArray(m.steps) ? m.steps : [];
				if (steps.length) {
					body.push(react.createElement('div', { key: 'steps', className: 'knj-assist-steps' },
						steps.map((s, j) => react.createElement('div', { key: 's' + j, className: 'knj-assist-step' },
							react.createElement('span', { className: 'dot' }), s.text,
						)),
						m.pending ? react.createElement('div', { className: 'knj-assist-step pending' },
							react.createElement('span', { className: 'dot busy' }), '进行中…') : null,
					));
				}
				if (m.content) body.push(react.createElement('div', { key: 'b', className: 'knj-assist-bubble' }, m.content));
				if (m.error) body.push(react.createElement('div', { key: 'e', className: 'knj-assist-err' }, m.error));
				if (m.childId) {
					body.push(react.createElement('div', { key: 'v', className: 'knj-assist-view' },
						react.createElement('button', {
							className: 'knj-btn', style: { height: 24, padding: '0 10px', fontSize: 11 },
							title: '跳转到该助手子会话，查看完整推理与工具调用过程',
							onClick: () => this.viewAssistSession(m.childId),
						}, '查看助手完整会话'),
						m.elapsedMs ? react.createElement('span', { className: 'meta' }, `用时 ${(m.elapsedMs / 1000).toFixed(1)}s`) : null,
						stream && stream.usage && (stream.usage.inputTokens || stream.usage.outputTokens)
							? react.createElement('span', { className: 'meta' }, `tokens ${stream.usage.inputTokens || 0}/${stream.usage.outputTokens || 0}`)
							: null,
					));
				}
				if (applied.length || rejected.length) {
					const rows = [];
					applied.forEach((a, j) => rows.push(react.createElement('div', { key: 'a' + j, className: 'knj-assist-act knj-assist-act-ok' },
						react.createElement('span', { className: 'ic' }, '✓'),
						react.createElement('span', null, this.describeAssistAction(a)),
					)));
					rejected.forEach((x, j) => rows.push(react.createElement('div', { key: 'r' + j, className: 'knj-assist-act knj-assist-act-warn' },
						react.createElement('span', { className: 'ic' }, '!'),
						react.createElement('span', null,
							'未生效：' + this.describeAssistAction(x.action),
							react.createElement('span', { className: 'why' }, x.reason || '不合流程规则'),
						),
					)));
					body.push(react.createElement('div', { key: 'acts', className: 'knj-assist-acts' },
						react.createElement('div', { className: 'cap' },
							react.createElement('span', null, `本轮画布改动（${applied.length} 项生效${rejected.length ? `，${rejected.length} 项被拒` : ''}）`),
							applied.length ? react.createElement('button', { className: 'undo', onClick: () => this.undoAssistTurn(), title: '回退本轮全部改动（等同 Ctrl+Z）' }, '↶ 撤销本轮') : null,
						),
						rows,
					));
				}
				return react.createElement('div', { key: 'm' + i, className: 'knj-assist-msg ai' },
					react.createElement('div', { className: 'av' }, '✦'),
					react.createElement('div', { className: 'body' }, body),
				);
			}
			/** 动作 → 人话（动作卡文案） */
			describeAssistAction(a) {
				if (!a || typeof a !== 'object') return '（空动作）';
				const id = a.nodeId || a.id;
				switch (a.action) {
					case 'add_node': return `添加节点 ${id || ''}`;
					case 'set_node': return `修改节点 ${id || ''}`;
					case 'remove_node': return `删除节点 ${id || ''}`;
					case 'add_edge': return `连线 ${a.from} → ${a.to}`;
					case 'remove_edge': return `删除连线 ${a.from} → ${a.to}`;
					case 'set_edge': return `修改连线 ${a.from} → ${a.to}`;
					case 'set_routes': return `配置人工去向 ${id || ''}`;
					case 'set_meta': return '修改工作流信息';
					default: return a.action || '未知动作';
				}
			}
			/** 任务输入参数声明面板：name / 显示名 / 类型（文本|文件）/ 必填；保存时由 graph.js 校验 */
			renderInputsPanel(wf) {
				const list = Array.isArray(wf.inputs) ? wf.inputs : [];
				const patch = (i, next) => this.setWf({ inputs: list.map((x, j) => (j === i ? { ...x, ...next } : x)) });
				return react.createElement('div', { className: 'knj-inputs-panel' },
					react.createElement('div', { className: 'knj-form-label' }, '任务输入参数（节点 prompt 里用 ${inputs.名称} 引用）'),
					list.length === 0
						? react.createElement('div', { className: 'knj-empty', style: { padding: '6px 0' } }, '暂无参数。需要把文档交给工作流时，添加一个「文件」类型参数：新建任务时选文件，节点自己写提示词解析该路径下的文档。')
						: null,
					list.map((inp, i) => react.createElement('div', { key: i, className: 'knj-input-row' },
						react.createElement('input', { className: 'knj-input', style: { maxWidth: 150 }, placeholder: '名称（如 doc）', value: inp.name || '', onChange: (e) => patch(i, { name: e.target.value }) }),
						react.createElement('input', { className: 'knj-input', style: { maxWidth: 170 }, placeholder: '显示名（可选）', value: inp.label || '', onChange: (e) => patch(i, { label: e.target.value }) }),
						react.createElement('select', { className: 'knj-input', style: { maxWidth: 110 }, value: inp.type || 'text', onChange: (e) => patch(i, { type: e.target.value }) },
							react.createElement('option', { value: 'text' }, '文本'),
							react.createElement('option', { value: 'file' }, '文件'),
						),
						react.createElement('label', { style: { fontSize: 12, display: 'inline-flex', alignItems: 'center', gap: 4, color: 'var(--dsw-alias-label-secondary)' } },
							react.createElement('input', { type: 'checkbox', checked: !!inp.required, onChange: (e) => patch(i, { required: e.target.checked }) }), '必填'),
						react.createElement('button', { className: 'knj-btn', onClick: () => this.setWf({ inputs: list.filter((_, j) => j !== i) }) }, '删除'),
					)),
					react.createElement('div', { className: 'knj-req-tip' }, '「文件」类型：新建任务时选择文件，工作流只拿到落盘路径 <工作目录>/.knj-inputs/<任务 id>/（不注入文件内容），文档解析由节点提示词负责。名称需唯一且不含空格、点号与路径字符。'),
					react.createElement('button', { className: 'knj-btn', style: { marginTop: 6 }, onClick: () => this.setWf({ inputs: [...list, { name: '', label: '', required: false, type: 'text' }] }) }, '＋ 添加参数'),
				);
			}
			render() {
				const { onBack } = this.props;
				const { wf, selectedId, drag, linking } = this.state;
				const selected = wf.nodes.find((n) => n.id === selectedId);
				return react.createElement('div', { className: 'knj-graph-editor' + (this.state.fullscreen ? ' knj-fullscreen' : ''), onMouseMove: (e) => this.onCanvasMove(e), onMouseUp: (e) => this.onCanvasUp(e) },
					react.createElement('div', { className: 'knj-ge-head' },
						react.createElement('div', { className: 'knj-toolbar' },
							react.createElement('button', { className: 'knj-iconbtn', title: '返回工作流列表', onClick: onBack }, icon('chevron-left')),
							react.createElement('input', { className: 'knj-input', style: { width: 200 }, placeholder: '工作流名称', value: wf.name || '', onChange: (e) => this.setWf({ name: e.target.value }) }),
							react.createElement('input', { className: 'knj-input knj-mono', style: { width: 150, fontSize: 12 }, placeholder: 'ID（唯一）', value: wf.id || '', onChange: (e) => this.setWf({ id: e.target.value }) }),
							react.createElement('span', { className: 'knj-vsep' }),
							react.createElement('button', { className: 'knj-iconbtn', onClick: () => this.home(), title: '回到初始视图' }, icon('maximize')),
							react.createElement('button', { className: 'knj-iconbtn', onClick: () => this.zoomBy(-0.2), title: '缩小' }, icon('minus')),
							react.createElement('span', { className: 'knj-aside knj-mono', style: { minWidth: 38, textAlign: 'center' } }, `${Math.round(this.state.zoom * 100)}%`),
							react.createElement('button', { className: 'knj-iconbtn', onClick: () => this.zoomBy(0.2), title: '放大' }, icon('plus')),
							react.createElement('span', { className: 'knj-vsep' }),
							react.createElement('button', { className: 'knj-iconbtn', onClick: () => this.relayout(), title: '自动布局' }, icon('list')),
							react.createElement('button', { className: 'knj-iconbtn', title: '导出为 JSON 模板（.workflow.json）', onClick: () => this.exportWf() }, icon('download')),
							react.createElement('button', { className: 'knj-iconbtn', title: '从 JSON 模板导入到画布', onClick: () => this.pickImportFile() }, icon('upload')),
							react.createElement('input', { ref: this.fileRef, type: 'file', accept: '.json,application/json', style: { display: 'none' }, onChange: (e) => this.onImportFile(e) }),
							react.createElement('button', { className: 'knj-iconbtn', disabled: !this.state.canUndo, onClick: () => this.undo(), title: '撤销 (Ctrl+Z)' }, icon('undo')),
							react.createElement('button', { className: 'knj-iconbtn', disabled: !this.state.canRedo, onClick: () => this.redo(), title: '重做 (Ctrl+Y)' }, icon('redo')),
							react.createElement('span', { style: { flex: 1 } }),
							react.createElement('button', { className: 'knj-btn', title: '声明任务级输入参数：文本参数在表单里是文本框；文件参数在表单里选文件，工作流节点用 ${inputs.名称} 拿到落盘路径', onClick: () => this.setState({ inputsOpen: !this.state.inputsOpen }) }, `输入参数 ${(wf.inputs || []).length}`),
							react.createElement('button', { className: 'knj-iconbtn', title: '工作流配置说明（节点 / 网关 / 连线 / 人工审批）', 'aria-label': '配置说明', onClick: () => this.setState({ showGuide: true }) }, icon('info')),
							react.createElement('button', { className: 'knj-iconbtn' + (this.state.assistOpen ? ' on' : ''), title: 'AI 助手：用对话配置这张流程图（' + (this.state.assistOpen ? '已展开' : '已收起') + '）', 'aria-label': 'AI 助手', onClick: () => this.setState({ assistOpen: !this.state.assistOpen }) }, icon('spark')),
							react.createElement('button', { className: 'knj-btn primary', disabled: this.state.busy, onClick: () => this.save() }, '保存'),
						),
					),
					this.state.inputsOpen ? this.renderInputsPanel(wf) : null,
					react.createElement('div', { className: 'knj-editor-main' },
						react.createElement('div', { className: 'knj-ge-body', style: { gridTemplateColumns: (selected || this.state.selectedEdge) ? `150px 1fr 5px ${this.state.propsWidth}px` : '150px 1fr' } },
						react.createElement('div', { className: 'knj-ge-palette' },
							react.createElement('div', { className: 'knj-form-label' }, '节点'),
							[['task', 'node-task'], ['gateway-xor', 'node-xor'], ['gateway-and', 'node-and'], ['human', 'node-human']].map(([t, ic]) => react.createElement('button', { key: t, className: 'knj-ge-node-btn', onClick: () => this.addNode(t) }, icon(ic), NODE_LABEL[t] || t)),
						),
						react.createElement('div', { className: 'knj-ge-canvas', style: { userSelect: 'none', WebkitUserSelect: 'none' } },
							this.renderSvg(),
							(selected || this.state.selectedEdge) ? null : react.createElement('div', { className: 'knj-canvas-hint' }, '点选节点编辑配置，点选连线编辑条件'),
						),
						(selected || this.state.selectedEdge) ? react.createElement('div', { className: 'knj-ge-resizer', onMouseDown: (e) => this.startResize(e), title: '拖拽调整配置区宽度' }) : null,
						(selected || this.state.selectedEdge) ? react.createElement('div', { className: 'knj-ge-props' },
							selected ? this.renderNodeProps(selected) : this.renderEdgeProps(),
						) : null,
						),
					),
					this.renderAssistDock(),
					this.state.showGuide ? this.renderGuideModal() : null,
					this.state.showNodeGuide ? this.renderNodeGuideModal() : null,
					this.state.tooltip ? react.createElement('div', { style: { position: 'fixed', left: this.state.tooltip.x + 14, top: this.state.tooltip.y + 14, zIndex: 1400, background: 'var(--dsw-alias-bg-layer-1)', border: '1px solid var(--dsw-alias-border-l2)', borderRadius: 8, padding: '8px 10px', fontSize: 12, color: 'var(--dsw-alias-label-primary)', maxWidth: 340, boxShadow: 'var(--dsw-shadow-lv3)', pointerEvents: 'none', whiteSpace: 'pre-wrap', wordBreak: 'break-all' } }, this.state.tooltip.text) : null,
				);
			}
			renderGuideModal() {
				const sec = (title, rows) => docSec(title, rows);
				return react.createElement('div', { className: 'knj-overlay', style: { zIndex: 1200 } },
					react.createElement('div', { className: 'knj-panel', style: { width: 'min(700px, 92vw)', maxHeight: '86vh' } },
						react.createElement('div', { className: 'knj-head' },
							react.createElement('h2', null, '工作流配置说明'),
							react.createElement('button', { className: 'knj-close', 'aria-label': '关闭', onClick: () => this.setState({ showGuide: false }) }, icon('x')),
						),
						react.createElement('div', { className: 'knj-body knj-doc' },
							sec('节点（阶段）', [
								'标题：节点在画布和阶段列表里显示的名称，如「需求分析」。',
								'编码（id）：节点的唯一标识，下游用 ${编码.字段} 引用（如 ${analyze.description}）。新建节点时自动生成，可改；改后旧引用需手动更新。',
							]),
							sec('行为 prompt（task 节点）', [
								'本节点让 AI 做什么，写清楚目标和约束。',
								'可引用：${inputDescription}（任务需求描述）、${inputTitle}（标题）、${taskId}（任务 id，流程实例唯一标识；同任务续跑/重跑 id 不变，可拼产出路径隔离产物）、${上游编码.字段}（上游输出，如 ${analyze.description}）、${inputs.参数名}（任务输入）。',
								'执行方式：single 一个 AI 完成；parallel 派多个 AI 并行（结果合并为数组）。',
								'最大执行次数：本节点在一轮任务里最多执行几次（默认 3）。驳回重做 / 循环连线会重复执行节点，超过上限本轮失败——自动防死循环，无需其他配置。',
							]),
							sec('节点输出（本阶段产物）', [
								'定义本节点完成后的输出字段：字段名、类型、说明。',
								'下游阶段用 ${编码.字段} 引用；网关用字段值做分支判断（如 level eq high）。',
								'布尔 / 数组 / 枚举建议显式指定类型，判断才可靠。',
							]),
							sec('网关（分支 / 并行）', [
								'XOR（多选一）：按条件走一条分支——给边配 when（字段 + 比较值），如 level eq high → 设计。',
								'AND（全走）：并行执行多条分支，全部完成后合并继续。',
								'条件值可引用任务变量，如 ${inputs.level}。',
							]),
							sec('人工审批（human 节点）', [
								'展示产物：审批时显示哪个上游节点的输出（如 verify）。',
								'去向（可多条）：每条 = 标签 + 目标节点 + 色调。运行到本节点时暂停等待，审批界面每个去向一个按钮（标签即按钮文字），点击后走到对应目标。',
								'可附意见（可选）：填写的意见会注入去向目标节点，供后续 agent 参考。',
							]),
							sec('连线与条件', [
								'从节点右侧圆点拖到目标节点即可连线。',
								'点连线可编辑条件（when）：字段 + 比较方式（等于/不等于/包含）+ 值。',
								'配了条件的最先命中；都不命中走 default（带「默认」标记的边）。',
							]),
							sec('prehook / posthook（执行前后动作）', [
								'节点执行前/后可执行额外动作（如 git pull、写文件）。可选，通常不用配。',
							]),
							sec('导入 / 导出（模板移植）', [
								'导出：把当前画布的工作流保存为 JSON 模板文件（.workflow.json），可带到其他机器/环境导入复用。',
								'导入：从模板文件把工作流加载到画布，检查后点「保存」落库；若本地已存在同 ID 的工作流，保存将覆盖（可先改 ID）。',
							]),
						),
					),
				);
			}
			/** 节点配置手册：只讲节点各字段（区别于顶部「工作流配置说明」） */
			renderNodeGuideModal() {
				const sec = (title, rows) => docSec(title, rows);
				return react.createElement('div', { className: 'knj-overlay', style: { zIndex: 1200 } },
					react.createElement('div', { className: 'knj-panel', style: { width: 'min(700px, 92vw)', maxHeight: '86vh' } },
						react.createElement('div', { className: 'knj-head' },
							react.createElement('h2', null, '节点配置说明'),
							react.createElement('button', { className: 'knj-close', 'aria-label': '关闭', onClick: () => this.setState({ showNodeGuide: false }) }, icon('x')),
						),
						react.createElement('div', { className: 'knj-body knj-doc' },
							sec('通用字段（所有节点）', [
								'节点标题：节点在画布和阶段列表里的显示名，如「需求分析」。仅展示用，不影响逻辑。',
								'节点编码（id）：唯一标识，下游用 ${编码.字段} 引用（如 ${analyze.description}）。修改后旧的 ${旧编码.字段} 引用需手动更新。',
							]),
							sec('行为 prompt（task 节点）', [
								'本节点让 AI 做什么，写清目标与约束。',
								'可引用：${inputDescription}（任务需求描述）、${inputTitle}（标题）、${storyCode}（用户故事编码）、${cwd}（任务工作目录）、${taskId}（任务 id，同任务续跑/重跑 id 不变，产出路径用它拼接可隔离各实例产物）、${inputs.参数名}（任务输入）。',
								'运行时每个 task 节点会自动声明任务工作目录（所有文件/命令操作都在其中）。',
								'需要 skill 时在 prompt 里直接写「先调用 skill 工具加载 skill「xxx」」。',
								'上游输出引用（${上游编码.字段}）：',
								...this.buildRefsText(this.state.wf.nodes.find((n) => n.id === this.state.selectedId)).split('\n').map((s) => '　' + s),
								'注意：XOR 分支未执行的节点引用为空；整节点输出用 ${节点id}；${ctx.前缀写法仍兼容。',
							]),
							sec('执行方式', [
								'single：一个 AI 完成本阶段，输出单个对象。',
								'parallel：派多个 AI 并行做同一件事，结果合并为数组（每个分片写不同 stage 文件）。',
							]),
							sec('最大执行次数', [
								'本节点在一轮任务里最多执行几次（默认 3：首次 + 最多 2 次重跑）。',
								'驳回重做 / 循环连线会重复执行节点，超过上限本轮失败——自动防死循环，无需其他配置。',
							]),
							sec('节点输出（本阶段产物）', [
								'定义本节点完成后的输出字段：字段名、类型、说明。',
								'下游阶段用 ${编码.字段} 引用；网关用字段值做分支判断（如 level eq high）。',
								'布尔 / 数组 / 枚举建议显式指定类型，判断才可靠；字段说明（含义/格式/来源）会注入 subagent 的 schema。',
								'并行执行（parallel）时结果合并为数组。',
							]),
							sec('prehook / posthook（执行前后动作）', [
								'节点执行前/后可执行额外动作（如 git pull、写文件）。可选，通常不用配。',
							]),
							sec('人工节点字段（human）', [
								'展示产物：审批时显示哪个上游节点的输出（如 verify），审批人先看产物再决定。',
								'去向（可多条）：每条 = 标签（审批按钮文字）+ 目标节点 + 色调。运行到本节点时暂停等待，审批界面每个去向一个按钮。',
								'意见：审批时可选填写，会注入去向目标节点，供后续 agent 参考。',
							]),
						),
					),
				);
			}
			onCanvasMove(e) {
				const { drag, linking, wf, panning, resizing } = this.state;
				const canvas = e.currentTarget.querySelector('.knj-ge-canvas');
				if (drag) {
					const node = wf.nodes.find((n) => n.id === drag.id);
					const p = this.canvasPoint(e.clientX, e.clientY);
					const nx = p.x - drag.ox, ny = p.y - drag.oy;
					this.patchNode(drag.id, { x: Math.max(40, nx), y: Math.max(30, ny) }, false); // 拖拽坐标不逐帧记录，onCanvasUp 统一入栈
				} else if (linking) {
					const p = this.canvasPoint(e.clientX, e.clientY);
					const x = p.x, y = p.y;
					let hoverId = null;
					for (const n of wf.nodes) {
						if (n.id === linking.fromId) continue;
						if (Math.abs(x - n.x) < 70 && Math.abs(y - n.y) < 42) { hoverId = n.id; break; }
					}
					this.setState({ linking: { ...linking, x, y }, hoverId });
				} else if (panning) {
					canvas.scrollLeft = panning.sx - (e.clientX - panning.cx);
					canvas.scrollTop = panning.sy - (e.clientY - panning.cy);
				} else if (resizing) {
					const w = Math.min(700, Math.max(260, resizing.sw - (e.clientX - resizing.sx)));
					this.setState({ propsWidth: w });
				}
			}
			onCanvasUp(e) {
				const { drag, linking, panning, resizing } = this.state;
				if (drag) {
					this.setState({ drag: null });
					this.pushNow(this.state.wf); // 拖拽完成提交（拖拽中坐标变更未记录，这里作为一次动作）
				}
				if (linking) {
					const target = this.nodeAt(e.clientX, e.clientY, linking.fromId);
					const wf = this.state.wf;
					const cancel = (msg) => { if (msg) toast(msg); this.setState({ linking: null, hoverId: null }); };
					if (!target) {
						cancel(this.nodeAt(e.clientX, e.clientY, null) ? '不能连到自身' : '未连接到节点，已取消');
					} else if (linking.replace) {
						const { key, side } = linking.replace;
						const [oldFrom, oldTo] = key.split('->');
						const edge = wf.edges.find((ed) => ed.from === oldFrom && ed.to === oldTo);
						const nextFrom = side === 'from' ? target : oldFrom;
						const nextTo = side === 'to' ? target : oldTo;
						if (!edge) { cancel('这条连线已不存在'); }
						else if (nextFrom === nextTo) { cancel('不能连到自身'); }
						else if (wf.edges.some((ed) => ed !== edge && ed.from === nextFrom && ed.to === nextTo)) { cancel('这两个节点之间已经有连线'); }
						else {
							edge.from = nextFrom;
							edge.to = nextTo;
							this.pushNow(wf);
							this.setState({ wf, linking: null, hoverId: null, selectedEdge: nextFrom + '->' + nextTo });
						}
					} else {
						const from = linking.dir === 'in' ? target : linking.fromId;
						const to = linking.dir === 'in' ? linking.fromId : target;
						if (from === to) { cancel('不能连到自身'); }
						else if (wf.edges.some((ed) => ed.from === from && ed.to === to)) { cancel('这两个节点之间已经有连线'); }
						else {
							wf.edges.push({ from, to });
							this.pushNow(wf); // 新增连线后提交，撤销可移除
							const outCount = wf.edges.filter((ed) => ed.from === from).length;
							this.setState({ wf, linking: null, hoverId: null, selectedEdge: from + '->' + to });
							if (outCount > 1) toast('已连线：该节点有多条出边，请为这条线补条件');
						}
					}
				}
				if (panning) this.setState({ panning: null });
				if (resizing) this.setState({ resizing: null });
			}
			nodeAt(cx, cy, fromId) {
				const p = this.canvasPoint(cx, cy);
				const x = p.x, y = p.y;
				for (const n of this.state.wf.nodes) {
					if (n.id === fromId) continue;
					if (Math.abs(x - n.x) < 70 && Math.abs(y - n.y) < 42) return n.id;
				}
				return null;
			}
			startPan(e) {
				if (e.button !== 0) return;
				const canvas = document.querySelector('.knj-ge-canvas');
				if (!canvas) return;
				this.setState({ panning: { cx: e.clientX, cy: e.clientY, sx: canvas.scrollLeft, sy: canvas.scrollTop } });
			}
			home() {
				this.relayout();
				const canvas = document.querySelector('.knj-ge-canvas');
				if (canvas) { canvas.scrollLeft = 0; canvas.scrollTop = 0; }
				this.setState({ selectedId: null, selectedEdge: null, zoom: 1 });
			}
			zoomBy(delta) {
				const z = Math.min(2, Math.max(0.5, Math.round((this.state.zoom + delta) * 10) / 10));
				this.setState({ zoom: z });
			}
			/** 屏幕坐标 → 画布内容坐标（含滚动偏移 + 缩放比例） */
			canvasPoint(cx, cy) {
				const canvas = document.querySelector('.knj-ge-canvas');
				const rect = canvas ? canvas.getBoundingClientRect() : { left: 0, top: 0 };
				const scx = canvas ? canvas.scrollLeft : 0, scy = canvas ? canvas.scrollTop : 0;
				return { x: (cx - rect.left + scx) / this.state.zoom, y: (cy - rect.top + scy) / this.state.zoom };
			}
			startResize(e) {
				e.preventDefault();
				this.setState({ resizing: { sx: e.clientX, sw: this.state.propsWidth } });
			}
			isUpstream(a, b) {
				// a 是否是 b 的上游（沿边可达）→ 用于判断环边（to 可达 from 即构成环）
				const wf = this.state.wf;
				const seen = new Set();
				const dfs = (id) => {
					if (id === a) return true;
					if (seen.has(id)) return false;
					seen.add(id);
					return wf.edges.some((e) => e.from === id && dfs(e.to));
				};
				return dfs(b);
			}
			renderSvg() {
				const { wf, linking, selectedId } = this.state;
				const xs = wf.nodes.map((n) => n.x), ys = wf.nodes.map((n) => n.y);
				const maxX = Math.max(700, ...xs) + 200, maxY = Math.max(420, ...ys) + 200;
				return react.createElement('svg', { className: 'knj-ge-svg', width: maxX * this.state.zoom, height: maxY * this.state.zoom, viewBox: `0 0 ${maxX} ${maxY}`, preserveAspectRatio: 'xMinYMin meet' },
					react.createElement('defs', null,
						react.createElement('marker', { id: 'knj-arrow', viewBox: '0 0 12 7', refX: 11, refY: 3.5, markerWidth: 12, orient: 'auto' },
							react.createElement('path', { d: 'M0 0L12 3.5L0 7z', fill: '#7c838b' })),
						react.createElement('marker', { id: 'knj-arrow-red', viewBox: '0 0 12 7', refX: 11, refY: 3.5, markerWidth: 12, orient: 'auto' },
							react.createElement('path', { d: 'M0 0L12 3.5L0 7z', fill: LAMP_HEX.err })),
						react.createElement('marker', { id: 'knj-arrow-green', viewBox: '0 0 12 7', refX: 11, refY: 3.5, markerWidth: 12, orient: 'auto' },
							react.createElement('path', { d: 'M0 0L12 3.5L0 7z', fill: LAMP_HEX.ok })),
						react.createElement('marker', { id: 'knj-arrow-blue', viewBox: '0 0 12 7', refX: 11, refY: 3.5, markerWidth: 12, orient: 'auto' },
							react.createElement('path', { d: 'M0 0L12 3.5L0 7z', fill: LAMP_HEX.run })),
						react.createElement('marker', { id: 'knj-arrow-orange', viewBox: '0 0 12 7', refX: 11, refY: 3.5, markerWidth: 12, orient: 'auto' },
							react.createElement('path', { d: 'M0 0L12 3.5L0 7z', fill: LAMP_HEX.warn })),
					),
					// 空白区域：按下拖拽平移画布
					react.createElement('rect', { x: 0, y: 0, width: maxX, height: maxY, fill: 'transparent', onMouseDown: (e) => this.startPan(e), style: { cursor: 'grab' } }),
					wf.edges.map((e) => this.renderEdge(e)),
					this.renderHumanEdges(),
					wf.nodes.map((n) => this.renderNode(n, selectedId === n.id)),
					linking ? this.renderLinking(linking) : null,
				);
			}
			renderLinking(linking) {
				const from = this.state.wf.nodes.find((n) => n.id === linking.fromId);
				if (!from) return null;
				const hw = this.halfW(from);
				const sx = linking.dir === 'in' ? from.x - hw : from.x + hw, sy = from.y, tx = linking.x, ty = linking.y;
				const mx = (sx + tx) / 2;
				const d = `M ${sx} ${sy} C ${mx} ${sy}, ${mx} ${ty}, ${tx} ${ty}`;
				const tail = linking.dir === 'in' ? {} : { markerEnd: 'url(#knj-arrow-blue)' };
				return react.createElement('path', { d, fill: 'none', stroke: LAMP_HEX.run, strokeWidth: 1.6, strokeDasharray: '5 4', ...tail });
			}
			halfW(n) {
				// 连线端点半宽：网关是菱形（半对角线 30），start/end 是胶囊（半宽 30），其余是矩形（半宽 60）
				if (n.type === 'gateway-xor' || n.type === 'gateway-and') return 30;
				if (n.type === 'start' || n.type === 'end') return 30;
				return 60;
			}
			renderEdge(e) {
				const wf = this.state.wf;
				const from = wf.nodes.find((n) => n.id === e.from), to = wf.nodes.find((n) => n.id === e.to);
				if (!from || !to) return null;
				const key = e.from + '->' + e.to;
				const isSel = this.state.selectedEdge === key;
				const cyc = this.isUpstream(e.to, e.from); // 环边：to 可达 from（如人工驳回后重跑链路）
				const incoming = incomingPortSlot(wf, e.to, e.from);
				const { sx, sy, tx, ty } = flowPorts(from, to, incoming.slot, incoming.count);
				const route = routeEdge(sx, sy, tx, ty, flowObstacles(wf.nodes, e.from, e.to), 16);
				const mx = route.midX, my = route.midY; // 折线标签位置（目标侧水平段中点）
				const d = route.d;
				const pick = (ev) => { ev.stopPropagation(); this.setState({ selectedEdge: key, selectedId: null }); };
				// AI 本轮新增/改动过的边 → 绿色虚线（与节点高亮同一语言）
				const isAi = !isSel && Array.isArray(this.state.assistChanged) && this.state.assistChanged.includes(key);
				return react.createElement('g', { key },
					// 透明点击区域（加宽，便于选边）
					react.createElement('path', { d, fill: 'none', stroke: 'transparent', strokeWidth: 16, onClick: pick, style: { cursor: 'pointer' } }),
					// 可见线（箭头手工绘制，见下）
					react.createElement('path', { d, fill: 'none', stroke: isAi ? LAMP_HEX.ok : (cyc ? LAMP_HEX.err : (isSel ? LAMP_HEX.run : '#7c838b')), strokeWidth: isSel ? 2.2 : 1.4, ...(isAi ? { strokeDasharray: '5 3' } : (cyc ? { strokeDasharray: '5 3' } : {})) }),
					react.createElement('path', { d: arrowShape(route.ax, route.ay, route.dx, route.dy, 16, 10), fill: isAi ? LAMP_HEX.ok : (cyc ? LAMP_HEX.err : (isSel ? LAMP_HEX.run : '#7c838b')) }),
					// 选中：两端拖拽点（改接起点 / 改接目标）
					isSel && !this.state.linking ? react.createElement('g', null,
						react.createElement('g', { onMouseDown: (ev) => this.startReconnect(key, 'from', ev), style: { cursor: 'grab' } },
							react.createElement('circle', { cx: sx + 22, cy: sy, r: 12 / this.state.zoom, fill: 'transparent' }),
							react.createElement('circle', { cx: sx + 22, cy: sy, r: 4, fill: 'var(--dsw-alias-bg-base)', stroke: LAMP_HEX.run, strokeWidth: 1.4, pointerEvents: 'none' }),
						),
						react.createElement('g', { onMouseDown: (ev) => this.startReconnect(key, 'to', ev), style: { cursor: 'grab' } },
							react.createElement('circle', { cx: route.ax - route.dx * 22, cy: route.ay - route.dy * 22, r: 12 / this.state.zoom, fill: 'transparent' }),
							react.createElement('circle', { cx: route.ax - route.dx * 22, cy: route.ay - route.dy * 22, r: 4, fill: 'var(--dsw-alias-bg-base)', stroke: LAMP_HEX.run, strokeWidth: 1.4, pointerEvents: 'none' }),
						),
					) : null,
					(e.when || e.default) ? react.createElement('g', { onClick: pick, style: { cursor: 'pointer' } },
						react.createElement('rect', { x: mx - 44, y: my - 11, width: 88, height: 18, rx: 4, style: { fill: 'var(--dsw-alias-bg-base)' }, stroke: e.default ? LAMP_HEX.ok : (isSel ? LAMP_HEX.run : 'var(--dsw-alias-border-l2)') }),
						react.createElement('text', { x: mx, y: my + 1, fontSize: 10, textAnchor: 'middle', fill: e.default ? LAMP_HEX.ok : '#7c838b' },
							e.default && e.when ? `default · ${e.when.field} ${e.when.op} ${JSON.stringify(e.when.value)}` : (e.default ? 'default' : (e.when ? `${e.when.field} ${e.when.op} ${JSON.stringify(e.when.value)}` : ''))),
					) : null,
				);
			}
			renderHumanEdges() {
				const wf = this.state.wf;
				const lines = [];
				for (const n of wf.nodes) {
					if (n.type !== 'human') continue;
					humanRoutes(n).forEach((route, i) => {
						if (route.to) lines.push({ from: n.id, to: route.to, route, index: i });
					});
				}
				return lines.map((he) => this.renderHumanEdge(he));
			}
			renderHumanEdge(he) {
				const wf = this.state.wf;
				const from = wf.nodes.find((n) => n.id === he.from), to = wf.nodes.find((n) => n.id === he.to);
				if (!from || !to) return null;
				const color = routeColor(he.route);
				const key = 'human:' + he.from + ':' + he.index;
				const isSel = this.state.selectedEdge === key;
				const incoming = incomingPortSlot(wf, he.to, he.from);
				const { sx, sy, tx, ty } = flowPorts(from, to, incoming.slot, incoming.count);
				const route = routeEdge(sx, sy, tx, ty, flowObstacles(wf.nodes, he.from, he.to), 16);
				const mx = route.midX, my = route.midY;
				const d = route.d;
				const pick = (ev) => { ev.stopPropagation(); this.setState({ selectedEdge: key, selectedId: null }); };
				const label = he.route.label || '去向';
				const markerEnd = ({ success: 'url(#knj-arrow-green)', danger: 'url(#knj-arrow-red)', warning: 'url(#knj-arrow-orange)', info: 'url(#knj-arrow-blue)', neutral: 'url(#knj-arrow)' })[he.route.tone] || 'url(#knj-arrow-blue)';
				return react.createElement('g', { key },
					// 透明点击区域（加宽，便于选中）
					react.createElement('path', { d, fill: 'none', stroke: 'transparent', strokeWidth: 16, onClick: pick, style: { cursor: 'pointer' } }),
					react.createElement('path', { d, fill: 'none', stroke: color, strokeWidth: isSel ? 3 : 2, strokeDasharray: '5 4' }),
					react.createElement('path', { d: arrowShape(route.ax, route.ay, route.dx, route.dy, 16, 10), fill: color }),
					react.createElement('g', { onClick: pick, style: { cursor: 'pointer' } },
						react.createElement('rect', { x: mx - 26, y: my - 11, width: 52, height: 16, rx: 3, style: { fill: 'var(--dsw-alias-bg-base)' }, stroke: isSel ? LAMP_HEX.run : color, strokeWidth: isSel ? 1.6 : 1 }),
						react.createElement('text', { x: mx, y: my + 1, fontSize: 10, textAnchor: 'middle', fill: color }, label.length > 16 ? label.slice(0, 16) + '…' : label),
					),
				);
			}
			renderNode(n, isSel) {
				const colors = { task: '#7c838b', 'gateway-xor': '#5f7385', 'gateway-and': '#5f7385', human: '#9a7429', start: '#a8adb4', end: '#a8adb4' };
				const c = colors[n.type] || '#7c838b';
				// AI 本轮改动过本节点 → 虚线外框 + 角灯（克制提示，不遮挡信息）
				const isAi = Array.isArray(this.state.assistChanged) && this.state.assistChanged.includes(n.id);
				// 人工节点去向缺失 → 红描边 + 角灯警示
				const needTarget = n.type === 'human' && humanRoutesIncomplete(n);
				const selStroke = LAMP_HEX.run;
				const body = (() => {
					if (n.type === 'gateway-xor' || n.type === 'gateway-and') {
						const half = 26;
						return react.createElement('g', null,
							react.createElement('path', { d: `M ${n.x} ${n.y - half} L ${n.x + half} ${n.y} L ${n.x} ${n.y + half} L ${n.x - half} ${n.y} Z`, style: { fill: 'var(--dsw-alias-bg-base)' }, stroke: isSel ? selStroke : (needTarget ? LAMP_HEX.err : c), strokeWidth: isSel ? 1.6 : 1.2 }),
							react.createElement('path', { d: n.type === 'gateway-xor' ? `M ${n.x - 8} ${n.y - 8} h16 M ${n.x - 8} ${n.y + 8} h16` : `M ${n.x - 8} ${n.y} h16`, stroke: needTarget ? LAMP_HEX.err : c, strokeWidth: 1.3 }),
						);
					}
					const w = 120, h = 44;
					if (n.type === 'task' || n.type === 'human') {
						const bodyRect = react.createElement('rect', { x: n.x - w / 2, y: n.y - h / 2, width: w, height: h, rx: 4, style: { fill: 'var(--dsw-alias-bg-base)' }, stroke: isSel ? selStroke : (needTarget ? LAMP_HEX.err : c), strokeWidth: isSel ? 1.6 : 1.2 });
						const typeBar = react.createElement('rect', { x: n.x - w / 2, y: n.y - h / 2, width: 3, height: h, rx: 1.5, fill: needTarget ? LAMP_HEX.err : c });
						return [bodyRect, typeBar];
					}
					return react.createElement('rect', { x: n.x - 30, y: n.y - 16, width: 60, height: 32, rx: 16, style: { fill: 'var(--dsw-alias-bg-base)' }, stroke: isSel ? selStroke : c, strokeWidth: isSel ? 1.6 : 1.2 });
				})();
				const label = (() => {
					if (n.type === 'gateway-xor' || n.type === 'gateway-and') return null;
					const txt = n.type === 'start' ? '开始' : n.type === 'end' ? '结束' : (n.title || n.id);
					return react.createElement('text', { x: n.x, y: n.y + 4, fontSize: 12, fontWeight: 500, textAnchor: 'middle', style: { fill: 'var(--dsw-alias-label-primary)' } }, txt.length > 10 ? txt.slice(0, 10) + '…' : txt);
				})();
				const isHover = this.state.linking && this.state.hoverId === n.id;
				// 节点类型图标（左上角）：task 齿轮 / human 小人（用节点描边色；14px 与运行图同语言）
				const typeIcon = (n.type === 'task' || n.type === 'human')
					? react.createElement('g', { transform: `translate(${n.x - 52}, ${n.y - 15})` },
						react.createElement('svg', { width: 14, height: 14, viewBox: '0 0 16 16', fill: 'none' },
							n.type === 'human'
								? [
									react.createElement('circle', { key: 'h1', cx: 8, cy: 5.5, r: 3, stroke: c, strokeWidth: 1.4 }),
									react.createElement('path', { key: 'h2', d: 'M2.5 13.5c0-3 2.5-4.5 5.5-4.5s5.5 1.5 5.5 4.5', stroke: c, strokeWidth: 1.4, strokeLinecap: 'round' }),
								  ]
								: [
									react.createElement('circle', { key: 'g1', cx: 8, cy: 8, r: 2.2, stroke: c, strokeWidth: 1.3 }),
									react.createElement('path', { key: 'g2', d: 'M8 1.5v2.3M8 12.2v2.3M1.5 8h2.3M12.2 8h2.3M3.4 3.4l1.6 1.6M11 11l1.6 1.6M12.6 3.4L11 5M5 11l-1.6 1.6', stroke: c, strokeWidth: 1.3, strokeLinecap: 'round' }),
								  ],
						),
					)
					: null;
				return react.createElement('g', { key: n.id, onMouseDown: (e) => this.startDrag(n.id, e), onClick: (e) => { e.stopPropagation(); this.setState({ selectedId: n.id, selectedEdge: null }); }, style: { cursor: 'move' } },
					react.createElement('rect', { x: n.x - 70, y: n.y - 30, width: 140, height: 60, fill: isHover ? 'rgba(124,131,139,0.08)' : 'transparent', stroke: 'none', rx: 4 }),
					isAi ? react.createElement('rect', { x: n.x - 70, y: n.y - 30, width: 140, height: 60, rx: 4, fill: 'none', stroke: LAMP_HEX.ok, strokeWidth: 1.2, strokeDasharray: '4 3', opacity: 0.8, pointerEvents: 'none' }) : null,
					body,
					label,
					typeIcon,
					/* AI 改动角标：6px 方灯，不用圆底 ✓ */
					isAi ? react.createElement('g', { pointerEvents: 'none' },
						react.createElement('rect', { x: n.x + 52, y: n.y - 28, width: 6, height: 6, rx: 1, fill: LAMP_HEX.ok }),
						react.createElement('title', null, 'AI 助手本轮改动过这个节点'),
					) : null,
					needTarget ? react.createElement('g', { pointerEvents: 'none' },
						react.createElement('rect', { x: n.x + 46, y: n.y - 16, width: 6, height: 6, rx: 1, fill: LAMP_HEX.err }),
						react.createElement('title', null, '人工节点缺少有效去向（标签 + 目标节点），点节点配置'),
					) : null,
					// 连线端口：右出左入；命中环按缩放反向补偿，屏幕上恒为 24px 直径
					n.type !== 'end' ? react.createElement('g', { onMouseDown: (e) => this.startLink(n.id, e, 'out'), style: { cursor: 'crosshair' } },
						react.createElement('circle', { cx: n.x + this.halfW(n), cy: n.y, r: 12 / this.state.zoom, fill: 'transparent' }),
						react.createElement('circle', { cx: n.x + this.halfW(n), cy: n.y, r: 4, fill: 'var(--dsw-alias-bg-base)', stroke: c, strokeWidth: 1.2, pointerEvents: 'none' }),
					) : null,
					n.type !== 'start' ? react.createElement('g', { onMouseDown: (e) => this.startLink(n.id, e, 'in'), style: { cursor: 'crosshair' } },
						react.createElement('circle', { cx: n.x - this.halfW(n), cy: n.y, r: 12 / this.state.zoom, fill: 'transparent' }),
						react.createElement('circle', { cx: n.x - this.halfW(n), cy: n.y, r: 3.5, fill: 'var(--dsw-alias-bg-base)', stroke: c, strokeWidth: 1.2, pointerEvents: 'none' }),
					) : null,
					// 连线中：其余节点显示可落点虚线环
					this.state.linking && this.state.linking.fromId !== n.id ? react.createElement('rect', { x: n.x - this.halfW(n) - 5, y: n.y - 26, width: this.halfW(n) * 2 + 10, height: 52, rx: 6, fill: 'none', stroke: LAMP_HEX.run, strokeWidth: 1, strokeDasharray: '3 3', opacity: 0.5, pointerEvents: 'none' }) : null,
				);
			}
			renderEdgeProps() {
				const key = this.state.selectedEdge;
				// 人工决策边（多去向）：key 形如 human:<nodeId>:<index>
				if (key.startsWith('human:')) return this.renderHumanEdgeProps(key);
				const [from, to] = key.split('->');
				const edge = this.state.wf.edges.find((e) => e.from === from && e.to === to);
				if (!edge) return null;
				// 节点有多条出边时，非默认边需要条件（XOR 网关 / task 多出边一视同仁）
				const outCount = this.state.wf.edges.filter((e) => e.from === from).length;
				const needCondition = outCount > 1;
				return react.createElement('div', { className: 'knj-ge-props-inner' },
					react.createElement('div', { className: 'knj-form-label' }, '连线'),
					react.createElement('div', { style: { fontSize: 13 } }, `${from} → ${to}`),
					needCondition ? react.createElement('div', null,
						react.createElement('div', { className: 'knj-form-label', style: { marginTop: 10 } }, '条件（when）',
						react.createElement('span', { onMouseEnter: (e) => this.showTip(e, '字段三种写法：\n· 裸字段名（如 level）——相对作用域：网关取唯一上游输出、任务多出边取自身输出\n· ${节点id.字段}（如 ${verify.passed}）——显式引用任意已执行节点，取原始值（布尔/数字直接比较）\n· 裸点号路径（如 verify.passed）——同上\n\n值：布尔/数字自动识别（true/false/5 存为真值）；支持 ${inputs.参数名} 引用；in 用逗号分隔。'), onMouseLeave: () => this.hideTip(), className: 'knj-tip-ico' }, icon('info')),
					),
						react.createElement('input', { className: 'knj-input', placeholder: '字段名（如 level；判断任意上游写 ${节点id.字段}）', value: edge.when?.field || '', onChange: (e) => this.patchEdge(key, { when: { op: 'eq', value: '', ...edge.when, field: e.target.value } }) }),
						react.createElement('div', { className: 'knj-row', style: { marginTop: 8 } },
							react.createElement('select', { className: 'knj-input', style: { maxWidth: 120 }, value: edge.when?.op || 'eq', onChange: (e) => this.patchEdge(key, { when: { field: '', ...edge.when, op: e.target.value } }) },
								react.createElement('option', { value: 'eq' }, '等于'),
								react.createElement('option', { value: 'neq' }, '不等于'),
								react.createElement('option', { value: 'in' }, '属于'),
							),
							react.createElement('input', { className: 'knj-input', placeholder: '值（布尔/数字自动识别；in 用逗号分隔；支持 ${inputs.x}）', value: this.valueToText(edge.when?.value), onChange: (e) => this.patchEdge(key, { when: { ...edge.when, value: e.target.value } }) }),
						),
						edge.when ? react.createElement('button', { className: 'knj-btn', style: { alignSelf: 'flex-start', marginTop: 6 }, onClick: () => this.patchEdge(key, { when: null }) }, '清除条件') : null,
					) : react.createElement('div', { style: { fontSize: 12, color: 'var(--dsw-alias-label-tertiary)', marginTop: 8 } }, '顺序边，无需条件判断'),
					// default 标记：节点有多条出边时可指定默认边（兜底；配了条件也参与匹配）
					outCount > 1 ? react.createElement('div', { className: 'knj-row', style: { marginTop: 10 } },
						react.createElement('label', { style: { fontSize: 12, display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer', color: 'var(--dsw-alias-label-primary)' } },
							react.createElement('input', { type: 'checkbox', checked: !!edge.default, onChange: (e) => this.patchEdge(key, { default: e.target.checked }) }),
							'默认边（兜底：条件都不满足时走它；配了条件也参与匹配）',
						),
					) : null,
					react.createElement('button', { className: 'knj-btn danger', style: { alignSelf: 'flex-start', marginTop: 10 }, onClick: () => this.removeEdge(key) }, '删除连线'),
				);
			}
			/** 人工决策边面板：改去向（标签/目标/色调），或删除该去向 */
			renderHumanEdgeProps(key) {
				const parts = key.split(':');
				const nodeId = parts[1];
				const index = parseInt(parts[2], 10);
				const node = this.state.wf.nodes.find((n) => n.id === nodeId);
				if (!node) return null;
				const routes = humanRoutes(node);
				const route = routes[index];
				if (!route) return null;
				const color = routeColor(route);
				const targets = this.state.wf.nodes.filter((n) => n.id !== nodeId && n.type !== 'start').map((n) => n.id);
				return react.createElement('div', { className: 'knj-ge-props-inner' },
					react.createElement('div', { className: 'knj-form-label' }, '人工决策去向'),
					react.createElement('div', { style: { fontSize: 13 } }, `人工节点「${node.title || nodeId}」`),
					react.createElement('div', { className: 'knj-row', style: { marginTop: 8, gap: 8 } },
						react.createElement('input', { className: 'knj-input', style: { flex: 1 }, placeholder: '去向标签（审批按钮文字）', value: route.label || '', onChange: (e) => this.patchRoute(nodeId, index, { label: e.target.value }) }),
						react.createElement('select', { className: 'knj-input', style: { maxWidth: 96 }, value: route.tone || 'info', onChange: (e) => this.patchRoute(nodeId, index, { tone: e.target.value }) },
							react.createElement('option', { value: 'success' }, '通过色'),
							react.createElement('option', { value: 'danger' }, '驳回色'),
							react.createElement('option', { value: 'warning' }, '警告色'),
							react.createElement('option', { value: 'info' }, '信息色'),
							react.createElement('option', { value: 'neutral' }, '中性'),
						),
					),
					react.createElement('select', { className: 'knj-input', style: { marginTop: 8 }, value: route.to || '', onChange: (e) => this.patchRoute(nodeId, index, { to: e.target.value }) },
						route.to && !targets.includes(route.to) ? react.createElement('option', { value: route.to }, route.to + '（不存在）') : null,
						targets.map((t) => react.createElement('option', { key: t, value: t }, t)),
					),
					react.createElement('div', { style: { fontSize: 11, color: 'var(--dsw-alias-label-tertiary)', marginTop: 8, lineHeight: 1.6 } },
						'审批时该去向显示为一个按钮（标签即按钮文字），点击后流程走到目标节点；填写的意见会注入目标节点。',
					),
					react.createElement('button', { className: 'knj-btn danger', style: { alignSelf: 'flex-start', marginTop: 10 }, onClick: () => this.removeRoute(nodeId, index) }, '删除该去向'),
				);
			}
			patchRoute(nodeId, index, patch) {
				const wf = this.state.wf;
				const node = wf.nodes.find((n) => n.id === nodeId);
				if (!node) return;
				const routes = humanRoutes(node).map((r, i) => i === index ? { ...r, ...patch } : r);
				this.patchNode(nodeId, { routes }); // patchNode 内部已做防抖提交
			}
			removeRoute(nodeId, index) {
				const wf = this.state.wf;
				const node = wf.nodes.find((n) => n.id === nodeId);
				if (!node) return;
				const routes = humanRoutes(node).filter((_, i) => i !== index);
				wf.nodes = wf.nodes.map((n) => n.id === nodeId ? { ...n, routes } : n);
				this.pushNow(wf); // 删除后提交，撤销可恢复
				this.setState({ wf, selectedEdge: null });
			}
			addRoute(nodeId) {
				const wf = this.state.wf;
				const node = wf.nodes.find((n) => n.id === nodeId);
				if (!node) return;
				const routes = [...humanRoutes(node), { label: '', to: '', tone: 'info' }];
				wf.nodes = wf.nodes.map((n) => n.id === nodeId ? { ...n, routes } : n);
				this.pushNow(wf); // 新增后提交，撤销可移除
				this.setState({ wf });
			}
			/** 去向编辑行：标签 + 色调 + 目标 + 删除 */
			renderRouteRow(node, route, i) {
				const targets = this.state.wf.nodes.filter((n) => n.id !== node.id && n.type !== 'start').map((n) => n.id);
				const color = routeColor(route);
				return react.createElement('div', { key: i, className: 'knj-stage-row', style: { alignItems: 'flex-start', gap: 6, marginBottom: 6 } },
					react.createElement('input', { className: 'knj-input', style: { flex: 'none', width: 72, borderColor: route.to ? undefined : 'var(--knj-err)' }, placeholder: '标签', value: route.label || '', onChange: (e) => this.patchRoute(node.id, i, { label: e.target.value }) }),
					react.createElement('select', { className: 'knj-input', style: { flex: 'none', width: 84 }, value: route.tone || 'info', onChange: (e) => this.patchRoute(node.id, i, { tone: e.target.value }) },
						react.createElement('option', { value: 'success' }, '通过色'),
						react.createElement('option', { value: 'danger' }, '驳回色'),
						react.createElement('option', { value: 'warning' }, '警告色'),
						react.createElement('option', { value: 'info' }, '信息色'),
						react.createElement('option', { value: 'neutral' }, '中性'),
					),
					react.createElement('select', { className: 'knj-input', style: { flex: 1, borderColor: route.to ? undefined : 'var(--knj-err)' }, value: route.to || '', onChange: (e) => this.patchRoute(node.id, i, { to: e.target.value }) },
						route.to ? null : react.createElement('option', { value: '' }, '选择目标节点…'),
						targets.map((t) => react.createElement('option', { key: t, value: t }, t)),
					),
					react.createElement('button', { className: 'knj-btn', style: { flex: 'none', padding: '0 8px', height: 26, fontSize: 11 }, title: '删除该去向', onClick: () => this.removeRoute(node.id, i) }, '✕'),
				);
			}
			patchEdge(key, patch) {
				this.scheduleCommit(); // 条件输入防抖合并
				const [from, to] = key.split('->');
				const wf = this.state.wf;
				wf.edges = wf.edges.map((e) => e.from === from && e.to === to ? { ...e, ...patch } : e);
				this.setState({ wf });
			}
			valueToText(v) {
				if (v == null) return '';
				if (Array.isArray(v)) return v.join(',');
				return String(v);
			}
			removeEdge(key) {
				const [from, to] = key.split('->');
				const wf = this.state.wf;
				wf.edges = wf.edges.filter((e) => !(e.from === from && e.to === to));
				this.pushNow(wf); // 删除后提交，撤销可恢复
				this.setState({ wf, selectedEdge: null });
			}
			addAction(nodeId, hookType) {
				const node = this.state.wf.nodes.find((n) => n.id === nodeId);
				if (!node) return;
				const list = node[hookType] || [];
				this.patchNode(nodeId, { [hookType]: [...list, { type: 'builtin', name: 'git-checkout', params: { branch: '' }, as: '' }] });
			}
			removeAction(nodeId, hookType, index) {
				const node = this.state.wf.nodes.find((n) => n.id === nodeId);
				if (!node) return;
				this.patchNode(nodeId, { [hookType]: (node[hookType] || []).filter((_, i) => i !== index) });
			}
			patchAction(nodeId, hookType, index, patch) {
				const node = this.state.wf.nodes.find((n) => n.id === nodeId);
				if (!node) return;
				this.patchNode(nodeId, { [hookType]: (node[hookType] || []).map((a, i) => i === index ? { ...a, ...patch } : a) });
			}
			commitParams(nodeId, hookType, index, text) {
				try {
					const parsed = text.trim() ? JSON.parse(text) : {};
					this.patchAction(nodeId, hookType, index, { params: parsed });
				} catch { /* 忽略，保持原值 */ }
			}
			renderAction(node, hookType, index, action) {
				const isBuiltin = action.type !== 'exec';
				return react.createElement('div', { key: index, className: 'knj-card', style: { flexDirection: 'column', alignItems: 'stretch', gap: 6 } },
					react.createElement('div', { className: 'knj-row', style: { marginBottom: 0 } },
						react.createElement('select', { className: 'knj-input', style: { maxWidth: 108 }, value: isBuiltin ? 'builtin' : 'exec', onChange: (e) => this.patchAction(node.id, hookType, index, e.target.value === 'builtin' ? { type: 'builtin', name: 'git-checkout', params: { branch: '' } } : { type: 'exec', prompt: '', output: {} }) },
							react.createElement('option', { value: 'builtin' }, '内置动作'),
							react.createElement('option', { value: 'exec' }, '执行式'),
						),
						isBuiltin ? react.createElement('select', { className: 'knj-input', style: { flex: 1 }, value: action.name || 'git-checkout', onChange: (e) => this.patchAction(node.id, hookType, index, { name: e.target.value }) },
							BUILTIN_ACTIONS_CLIENT.map((b) => react.createElement('option', { key: b.name, value: b.name }, `${b.label}（${b.name}）`)),
						) : null,
						react.createElement('button', { className: 'knj-iconbtn danger', title: '删除这条去向', onClick: () => this.removeAction(node.id, hookType, index) }, icon('x')),
					),
					isBuiltin
						? react.createElement('textarea', { key: `${node.id}-${hookType}-${index}-params`, className: 'knj-textarea', style: { minHeight: 50, fontSize: 12 }, placeholder: '参数 JSON，如 {"branch":"main"}', defaultValue: JSON.stringify(action.params || {}), onBlur: (e) => this.commitParams(node.id, hookType, index, e.target.value) })
						: react.createElement('textarea', { className: 'knj-textarea', style: { minHeight: 60 }, placeholder: '自然语言描述（如：根据工单号查 API 拿分支）', value: action.prompt || '', onChange: (e) => this.patchAction(node.id, hookType, index, { prompt: e.target.value }) }),
					react.createElement('input', { className: 'knj-input', placeholder: 'as 命名（输出进 ctx，可选）', value: action.as || '', onChange: (e) => this.patchAction(node.id, hookType, index, { as: e.target.value }) }),
				);
			}
			renderHookSection(node, hookType, title) {
				const actions = node[hookType] || [];
				return react.createElement('div', null,
					react.createElement('div', { className: 'knj-form-label', style: { marginTop: 12 } }, title),
					actions.map((a, i) => this.renderAction(node, hookType, i, a)),
					react.createElement('button', { className: 'knj-btn', style: { width: '100%', borderStyle: 'dashed' }, onClick: () => this.addAction(node.id, hookType) }, '＋ 添加动作'),
				);
			}
			/** 生成"可引用的上游输出"文本（供行为 prompt 的 ⓘ hover 与节点字段手册使用） */
			buildRefsText(node) {
				const wf = this.state.wf;
				const refs = wf.nodes
					.filter((n) => n.type === 'task' && n.id !== node?.id)
					.map((n) => ({ title: n.title, id: n.id, fields: this.fieldOptionsOf(n) }))
					.filter((r) => r.fields.length > 0);
				if (refs.length === 0) return '（暂无其他 task 节点的输出可引用）';
				return refs.map((r) => `${r.title}（${r.id}）：${r.fields.map((f) => '${' + r.id + '.' + f + '}').join('、')}`).join('\n');
			}
			fieldOptionsOf(node) {
				const output = node && node.body ? node.body.output : null;
				if (!output || output.type !== 'object' || !output.properties) return [];
				return Object.keys(output.properties);
			}
			renderNodeProps(node) {
				const isTask = node.type === 'task';
				// 字段区 = 标题 + 一行精简说明（直接可见）+ 输入控件；完整细节在 ⓘ hover 里
				const fieldLabel = (text, tip, desc) => react.createElement('div', { style: { marginBottom: 4 } },
					react.createElement('div', { className: 'knj-form-label' }, text,
						tip ? react.createElement('span', { onMouseEnter: (e) => this.showTip(e, tip), onMouseLeave: () => this.hideTip(), className: 'knj-tip-ico' }, icon('info')) : null,
					),
					desc ? react.createElement('div', { className: 'knj-form-hint' }, desc) : null,
				);
				return react.createElement('div', { key: node.id, className: 'knj-ge-props-inner' },
					react.createElement('div', { className: 'knj-labelrow' },
						react.createElement('span', { className: 'knj-form-label' }, '节点配置'),
						react.createElement('button', { className: 'knj-btn knj-btn-sm', style: { marginLeft: 'auto' }, title: '节点各字段的配置说明（区别于顶部「工作流配置说明」）', onClick: () => this.setState({ showNodeGuide: true }) }, icon('info'), '字段说明'),
					),
					fieldLabel('节点标题（显示名）', '节点在画布和阶段列表里显示的名称，如「需求分析」。仅作展示，不影响引用。', '画布与阶段列表里的显示名'),
					react.createElement('input', { className: 'knj-input', style: { marginBottom: 8 }, placeholder: '如：需求分析', value: node.title || '', onChange: (e) => this.patchNode(node.id, { title: e.target.value }) }),
					fieldLabel('节点编码（id）', '节点唯一标识：下游用 ${编码.字段} 引用（如 ${analyze.description}），网关用字段值做分支判断。修改后 prompt 里旧的 ${旧编码.字段} 引用需手动更新。', '下游用 ${编码.字段} 引用，如 ${analyze.description}'),
					react.createElement('input', { className: 'knj-input', style: { marginBottom: 8 }, placeholder: '如：analyze', defaultValue: node.id || '', onBlur: (e) => this.patchNodeId(node.id, e.target.value.trim()) }),
					isTask ? react.createElement('div', null,
						fieldLabel('行为 prompt（主体）', '本节点让 AI 做什么，写清目标与约束。\n可引用：\n${inputDescription}（任务需求描述）\n${inputTitle}（标题）\n${storyCode}（用户故事编码，可选）\n${cwd}（任务工作目录；运行时还会自动向 subagent 声明该目录）\n${taskId}（任务 id，流程实例唯一标识；同任务续跑/重跑 id 不变——产出路径可写 ${cwd}/out/${taskId}/ 按实例隔离产物）\n${inputs.参数名}（任务输入）\n\n上游输出引用（${上游编码.字段}）：\n' + this.buildRefsText(node) + '\n\n注意：XOR 分支未执行的节点引用为空；整节点输出用 ${节点id}；${ctx.前缀写法仍兼容。', '让 AI 做什么；可引用 ${inputDescription}、${storyCode}、${cwd}、${上游编码.字段}（ⓘ 看完整清单）'),
						react.createElement('textarea', { className: 'knj-textarea', style: { minHeight: 140 }, placeholder: '如：根据需求 ${inputDescription} 输出功能描述与验收标准', value: node.body?.prompt || '', onChange: (e) => this.patchNode(node.id, { body: { ...node.body, prompt: e.target.value } }) }),
						fieldLabel('执行方式', 'single：一个 AI 完成本阶段，输出单个对象。\nparallel：派多个 AI 并行做同一件事，结果合并为数组（配合「最大执行次数」外的 parallelItems 使用，见输出说明）。', 'single：单个 AI 完成；parallel：多个 AI 并行，结果合并为数组'),
						react.createElement('select', { className: 'knj-input', value: node.body?.mode || 'single', onChange: (e) => this.patchNode(node.id, { body: { ...node.body, mode: e.target.value } }) },
							react.createElement('option', { value: 'single' }, 'single'),
							react.createElement('option', { value: 'parallel' }, 'parallel'),
						),
						fieldLabel('最大执行次数', '本节点在一轮任务里最多执行几次（默认 3：首次 + 最多 2 次重跑）。\n驳回重做 / 循环连线会重复执行节点，超过上限本轮失败，防止死循环。', '默认 3（首次 + 最多 2 次重跑），超限本轮失败防死循环'),
						react.createElement('input', { className: 'knj-input', type: 'number', min: 1, style: { maxWidth: 120 }, value: node.maxRuns || 3, onChange: (e) => { const v = parseInt(e.target.value, 10); this.patchNode(node.id, { maxRuns: Number.isInteger(v) && v >= 1 ? v : 3 }); } }),
						this.renderOutputSchema(node),
						this.renderHookSection(node, 'prehook', 'prehook（执行前动作）'),
						this.renderHookSection(node, 'posthook', 'posthook（执行后动作）'),
					) : node.type === 'human' ? react.createElement('div', null,
						humanRoutesIncomplete(node) ? react.createElement('div', { style: { fontSize: 12, color: 'var(--knj-err)', marginBottom: 8, lineHeight: 1.6 } }, '至少需要一个完整去向（标签 + 目标节点），保存会被拦截，画布上该节点显示红色警示。') : null,
						fieldLabel('展示产物（上游节点 id 或文件路径）', '人工审批时展示给审批人的内容，两种填法：\n· 上游节点 id（如 verify）——展示该节点产物；若产物字段声明为 file/dir 类型，会渲染成可点击预览（md / 目录浏览）\n· 文件路径（如 ${cwd}/docs/设计.md 或 docs/设计.md）——直接预览该文件/目录（md 渲染，目录可逐级浏览）', '展示上游节点产物，或直接填文件路径预览（如 ${cwd}/docs/设计.md）'),
						react.createElement('input', { className: 'knj-input', placeholder: '如 verify 或 ${cwd}/docs/设计.md', value: node.displayFrom || '', onChange: (e) => this.patchNode(node.id, { displayFrom: e.target.value }) }),
						fieldLabel('去向（审批按钮，可多条）', '运行到本节点时暂停等待人工：每个去向是一个按钮，点击后流程走到对应目标。\n每条 = 标签（按钮文字）+ 目标节点 + 色调。填写的意见会注入目标节点。\n旧配置的「通过/驳回」自动兼容为两条去向。', '每个去向 = 一个审批按钮；可附意见注入目标节点'),
						humanRoutes(node).map((route, i) => this.renderRouteRow(node, route, i)),
						react.createElement('button', { className: 'knj-btn', style: { alignSelf: 'flex-start', marginTop: 6 }, onClick: () => this.addRoute(node.id) }, '+ 添加去向'),
					) : null,
					react.createElement('div', { className: 'knj-row', style: { marginTop: 12 } },
						react.createElement('button', { className: 'knj-btn danger', onClick: () => this.removeNode(node.id) }, '删除节点'),
					),
				);
			}
			renderOutputSchema(node) {
				const output = node.body?.output || {};
				const props = output.properties || {};
				const fields = Object.keys(props);
				return react.createElement('div', null,
					react.createElement('div', { className: 'knj-form-label', style: { marginTop: 10 } }, '节点输出（本阶段产物）',
						react.createElement('span', { onMouseEnter: (e) => this.showTip(e, '定义本节点完成后输出的字段。\n下游阶段用 ${编码.字段} 引用（如 ${complexity.level}），网关用字段值做分支判断（如 level eq high）。\n布尔 / 数组 / 枚举建议显式指定类型，判断才可靠。\n并行执行（parallel）时结果为数组。\n\nfile / dir：字段值是文件/目录路径（如 ${cwd}/docs/设计.md）——人工审批展示时该字段会渲染为可点击预览（md 渲染 / 目录浏览），不当作普通文本。'), onMouseLeave: () => this.hideTip(), className: 'knj-tip-ico' }, icon('info')),
					),
					react.createElement('div', { style: { fontSize: 11, color: 'var(--dsw-alias-label-tertiary)', lineHeight: 1.5, marginBottom: 4 } }, '本节点的输出字段：下游 ${编码.字段} 引用、网关分支判断；布尔/数组/枚举建议指定类型'),
					react.createElement('input', {
						key: 'out-' + node.id + '-' + fields.join(','),
						className: 'knj-input',
						placeholder: '字段名，多个用逗号分隔（如 level, reason）',
						defaultValue: fields.join(', '),
						onBlur: (e) => this.patchOutputFields(node.id, e.target.value),
					}),
					fields.length > 0 ? react.createElement('div', { className: 'knj-form-label', style: { marginTop: 8 } }, `字段定义（${fields.length}）`) : null,
					fields.map((f) => this.renderOutputField(node, f, props[f])),
					fields.length === 0 ? react.createElement('div', { style: { fontSize: 11, color: 'var(--dsw-alias-label-tertiary)', marginTop: 6, lineHeight: 1.5 } }, '在上方输入字段名（多个用逗号分隔），失焦后即为本节点定义输出字段。') : null,
				);
			}
			renderOutputField(node, field, schema) {
				const type = schema?.type || '';
				const desc = schema?.description || '';
				return react.createElement('div', { key: field, style: { marginBottom: 6 } },
					react.createElement('div', { className: 'knj-stage-row', style: { gap: 6 } },
						react.createElement('span', {
							style: { fontSize: 13, flex: 'none', minWidth: 80, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: 'var(--dsw-alias-label-primary)' },
						}, field),
						react.createElement('select', { className: 'knj-input', style: { flex: 'none', width: 96 }, value: type, onChange: (e) => this.patchOutputFieldType(node.id, field, e.target.value) },
							react.createElement('option', { value: '' }, '自动'),
							react.createElement('option', { value: 'string' }, 'string'),
							react.createElement('option', { value: 'number' }, 'number'),
							react.createElement('option', { value: 'boolean' }, 'boolean'),
							react.createElement('option', { value: 'array' }, 'array'),
							react.createElement('option', { value: 'file' }, 'file'),
							react.createElement('option', { value: 'dir' }, 'dir'),
						),
						type === 'string' ? react.createElement('input', { className: 'knj-input', style: { flex: 1, minWidth: 0 }, placeholder: '枚举（逗号分隔，可选）', defaultValue: (schema?.enum || []).join(','), onBlur: (e) => this.patchOutputFieldEnum(node.id, field, e.target.value) }) : null,
					),
					// 字段说明：直接输入框编辑（含义 / 格式 / 来源，注入 subagent 的输出 schema），不再用弹窗
					react.createElement('input', { className: 'knj-input', style: { marginTop: 4, fontSize: 12 }, placeholder: '字段说明（含义 / 格式 / 来源，会注入 subagent 的输出 schema）', value: desc, onChange: (e) => this.patchOutputFieldDescription(node.id, field, e.target.value) }),
				);
			}
			showTip(e, text) {
				this.setState({ tooltip: { text, x: e.clientX, y: e.clientY } });
			}
			hideTip() {
				this.setState({ tooltip: null });
			}
			patchOutputFields(nodeId, text) {
				const fields = String(text || '').split(',').map((s) => s.trim()).filter(Boolean);
				const node = this.state.wf.nodes.find((n) => n.id === nodeId);
				if (!node) return;
				const oldProps = node.body?.output?.properties || {};
				const properties = {};
				for (const f of fields) properties[f] = oldProps[f] || {};
				const output = { type: 'object', properties };
				this.patchNode(nodeId, { body: { ...node.body, output } });
			}
			patchOutputFieldType(nodeId, field, type) {
				const node = this.state.wf.nodes.find((n) => n.id === nodeId);
				if (!node) return;
				const props = { ...(node.body?.output?.properties || {}) };
				const old = props[field] || {};
				if (!type) props[field] = {};
				else props[field] = { ...old, type };
				this.patchNode(nodeId, { body: { ...node.body, output: { type: 'object', properties: props } } });
			}
			patchOutputFieldEnum(nodeId, field, text) {
				const values = String(text || '').split(',').map((s) => s.trim()).filter(Boolean);
				const node = this.state.wf.nodes.find((n) => n.id === nodeId);
				if (!node) return;
				const props = { ...(node.body?.output?.properties || {}) };
				const old = props[field] || {};
				if (values.length) props[field] = { ...old, enum: values };
				else { const { enum: _e, ...rest } = old; props[field] = rest; }
				this.patchNode(nodeId, { body: { ...node.body, output: { type: 'object', properties: props } } });
			}
			patchOutputFieldDescription(nodeId, field, text) {
				const node = this.state.wf.nodes.find((n) => n.id === nodeId);
				if (!node) return;
				const props = { ...(node.body?.output?.properties || {}) };
				const old = props[field] || {};
				if (text.trim()) props[field] = { ...old, description: text.trim() };
				else { const { description: _d, ...rest } = old; props[field] = rest; }
				this.patchNode(nodeId, { body: { ...node.body, output: { type: 'object', properties: props } } });
			}
			schemaToText(s) {
				if (!s || !Object.keys(s).length) return '';
				try { return JSON.stringify(s, null, 2); } catch { return ''; }
			}
			commitSchema(id, text) {
				const node = this.state.wf.nodes.find((n) => n.id === id);
				if (!node) return;
				if (!text.trim()) {
					this.patchNode(id, { body: { ...node.body, output: {} } });
					this.setState({ schemaError: null });
					return;
				}
				try {
					const parsed = JSON.parse(text);
					this.patchNode(id, { body: { ...node.body, output: parsed } });
					this.setState({ schemaError: null });
				} catch (err) {
					this.setState({ schemaError: err instanceof Error ? err.message : String(err) });
				}
			}
			formatSchema(id) {
				const node = this.state.wf.nodes.find((n) => n.id === id);
				if (!node) return;
				const ta = this.schemaRef.current;
				const text = ta ? ta.value : '';
				if (!text.trim()) { this.setState({ schemaError: null }); return; }
				try {
					const parsed = JSON.parse(text);
					const formatted = JSON.stringify(parsed, null, 2);
					if (ta) ta.value = formatted;
					this.patchNode(id, { body: { ...node.body, output: parsed } });
					this.setState({ schemaError: null });
				} catch (err) {
					this.setState({ schemaError: err instanceof Error ? err.message : String(err) });
				}
			}
		}

		const NODE_LABEL = { task: '任务节点', 'gateway-xor': '排他网关', 'gateway-and': '并行网关', human: '人工节点' };
		/** 内置动作库（与 orchestrator.js 的 BUILTIN_ACTIONS 对应，供 UI 下拉选择） */
		const BUILTIN_ACTIONS_CLIENT = [
			{ name: 'git-pull', label: '拉取代码', params: { branch: '', remote: '' } },
			{ name: 'git-checkout', label: '切换分支', params: { branch: '', remote: 'origin' } },
			{ name: 'git-clone', label: '克隆仓库', params: { repo: '', branch: '', dir: '' } },
			{ name: 'mkdir', label: '创建目录', params: { path: '' } },
			{ name: 'write-product', label: '落盘产物', params: { path: '' } },
		];

		function progressPct(t) {
			const steps = t.stageStates || [];
			if (!steps.length) return 0;
			if (t.status === 'success') return 100;
			const relevant = steps.filter((s) => s.status !== 'skipped');
			if (!relevant.length) return 0;
			const done = relevant.filter((s) => s.status === 'done').length;
			return Math.round((done / relevant.length) * 100);
		}

		/** 判断字符串是否像文件路径（含扩展名或路径分隔符，且不太长） */
		function looksLikeFile(s) {
			if (typeof s !== 'string' || !s.trim()) return false;
			const v = s.trim();
			if (v.length > 220) return false;
			if (v.includes(' ')) return false; // 路径不含空格：错误消息（含空格+中文）不会被误判
			// 绝对/相对路径开头（/ ./ ../ 盘符:\ ~/），或纯文件名带扩展名
			return /^(\/|\.{1,2}\/|[A-Za-z]:[\\/]|~\/)/.test(v) || /^\S+\.\w{1,12}$/.test(v);
		}
		/** 从产物（JSON）里收集看起来像文件路径的字符串（去重，限制数量） */
		/** 从产物（JSON）里收集文件路径：只认「文件类字段」的数组元素（changedFiles/affectedFiles/paths 等），
		 *  错误消息/描述等文本字段不收集（避免把错误文案里的路径误判成文件）。去重，限制数量。 */
		function collectFiles(value, out, depth) {
			out = out || new Set();
			depth = depth || 0;
			if (depth > 4 || out.size >= 20) return out;
			if (value === null || value === undefined || typeof value !== 'object') return out;
			if (Array.isArray(value)) {
				// 仅当整体是文件列表数组时（由上层文件字段进入）才收元素；普通数组不递归收字符串
				for (const v of value) {
					if (typeof v === 'string') { if (looksLikeFile(v)) out.add(v.trim()); }
					else collectFiles(v, out, depth + 1);
				}
				return out;
			}
			for (const k of Object.keys(value)) {
				// 字段名暗示文件列表（changedFiles/affectedFiles/files/paths/artifacts 等）→ 收集其数组元素
				if (Array.isArray(value[k]) && /(file|path|src|output|artifact)/i.test(k)) {
					for (const v of value[k]) {
						if (typeof v === 'string') { if (looksLikeFile(v)) out.add(v.trim()); }
						else collectFiles(v, out, depth + 1);
					}
				} else {
					collectFiles(value[k], out, depth + 1);
				}
			}
			return out;
		}

		// ---------------------------------------------------------------------------
		// 插件入口：
		//   1. 左侧栏底部 sidebar.footer.action（list 槽）→「➕ 新建任务」按钮
		//   2. 右侧栏（better-sidebar）→「📋 开发任务」「⚙️ 工作流」两个 tab
		//   3. better-sidebar 缺失时自动降级（保留左侧按钮，不注册 tab）
		// 不再使用对话尾部按钮（conversation.chat.turnTail）。
		// ---------------------------------------------------------------------------
		// ---------------------------------------------------------------------------
		// 新建任务模态（完整表单）+ 中央工作台（子 tab）+ 打开函数
		// ---------------------------------------------------------------------------
		/** 需求描述内联阈值：**镜像** lib/requirement.js 的 INLINE_MAX，仅用于「超出将落盘」提示文案。
		 *  真正的落盘判定与 ${inputDescription} 格式化只在 Host 侧做；ui-regression.test.js 会断言
		 *  此常量与 Host 一致，防止两处漂移。 */
		const REQ_INLINE_MAX = 8000;
		/** 文件入参的单文件字节上限：**镜像** lib/uploads.js 的 MAX_UPLOAD_BYTES，用于上传前前置拒绝
		 *  （别把几百 MB 读成 base64 再等 Host 报错）。ui-regression.test.js 断言两处一致。 */
		const FILE_INPUT_MAX_BYTES = 32 * 1024 * 1024;
		/** 单次任务附件数量上限：**镜像** lib/attachments.js 的 MAX_ATTACHMENTS（Host 侧也会拦）。
		 *  ui-regression.test.js 断言两处一致。 */
		const ATTACHMENTS_MAX = 20;
		/** 内置附件在 inputs 里的固定键：**镜像** lib/attachments.js 的 ATTACHMENTS_INPUT_NAME。
		 *  只在详情展示里用到（提交时不需要，Host 自己填键）；ui-regression.test.js 断言一致。 */
		const ATTACHMENTS_INPUT_NAME = '附件';
		const fmtBytes = (n) => {
			const v = Number(n || 0);
			if (v >= 1024 * 1024) return (v / 1024 / 1024).toFixed(1) + ' MB';
			if (v >= 1024) return Math.round(v / 1024) + ' KB';
			return v + ' B';
		};
		const fmtChars = (n) => Number(n || 0).toLocaleString('en-US');
		let newTaskRoot = null;
		let newTaskRootHandle = null;
		function openNewTaskModal() {
			ensureStyle();
			if (newTaskRoot) { newTaskRoot.style.display = 'flex'; return; }
			newTaskRoot = document.createElement('div');
			document.body.appendChild(newTaskRoot);
			// 关闭 = 真正卸载：下次打开表单全新（不残留上次填的标题/描述/工作目录/参数）
			const close = () => {
				if (newTaskRootHandle) { newTaskRootHandle.unmount(); newTaskRootHandle = null; }
				if (newTaskRoot) { newTaskRoot.remove(); newTaskRoot = null; }
			};
			newTaskRootHandle = react_dom_client.createRoot(newTaskRoot);
			newTaskRootHandle.render(react.createElement(NewTaskModal, { onClose: close }));
		}

		// —— 新建任务弹窗（测试抽取区：lib/requirement-import-ui.test.js 抽取本类并**真实执行 render()**，
		//    覆盖「渲染期未定义变量」这类只在运行期暴露、源码正则断言抓不到的缺陷。标记缺失会让测试失败，不会静默跳过）——
		class NewTaskModal extends react.Component {
			constructor(props) {
				super(props);
				this.state = { description: '', storyCode: '', workflowId: '', cwd: '', cwdOptions: [], inputs: {}, fileInputs: {}, attachments: [], attachDiag: [], uploading: {}, uploadingAtt: 0, workflows: [], busy: false, error: null, model: '', provider: '', inherit: null, models: [], fullEditor: false };
			}
			componentDidMount() { this.load(); }
			/** 发起会话的模型/provider：只用于首项文案「继承当前会话（…）」。
			 *  客户端拿不到时为空，由 /models 返回的宿主默认模型兜底。 */
			currentModelDefaults() {
				try {
					const ag = _ctx?.get?.('agents');
					const init = ag?.currentInitiator?.() ?? ag?.roots?.()?.[0];
					const opts = init?.options || {};
					return { model: opts.model || '', provider: opts.provider || '' };
				} catch { return { model: '', provider: '' }; }
			}
			/** 拉取可用模型列表：走 Host 插件 /models（宿主 llm 服务，毫秒级；老部署降级解析 settings.yaml）。
			 *  不再尝试 connection.api.llm.models RPC——它会遍历所有 provider 并逐个远端 resolve，
			 *  在 key 失效/网络慢时挂起很久，导致表单"加载半天才出来"。 */
			async loadModels() {
				const list = [];
				let hostDefault = null;
				try {
					const r = await api('/models');
					for (const m of (r && r.models) || []) list.push(m);
					const d = r && r.default;
					if (d && d.model) hostDefault = { provider: d.provider || '', model: d.model };
				} catch { /* 失败则留空（仅显示"继承当前会话"） */ }
				const seen = new Set();
				const uniq = list.filter((m) => {
					const k = (m.provider || '') + '::' + (m.model || '');
					if (!m.model || seen.has(k)) return false;
					seen.add(k);
					return true;
				});
				if (uniq.length === 0) console.warn('[knj-workflow] 模型列表为空：/models 未返回模型');
				// 首项文案：优先发起会话的模型，其次宿主默认模型
				const inherit = this.state.inherit || hostDefault;
				this.setState(inherit ? { models: uniq, inherit } : { models: uniq });
			}
			/** 工作目录下拉：异步加载，不阻塞表单渲染（refresh 可能慢/挂起，最多等 3 秒） */
			async loadCwdOptions() {
				try {
					const ws = _ctx?.get?.('workspaces') || _workspaces;
					if (ws && typeof ws.refresh === 'function' && !(ws.list?.getSnapshot?.()?.items || []).length) {
						await Promise.race([
							ws.refresh(),
							new Promise((resolve) => setTimeout(resolve, 3000)),
						]);
					}
					const items = ws?.list?.getSnapshot?.()?.items || [];
					const cwdOptions = [];
					for (const item of items) {
						const view = item?.getSnapshot?.()?.view || item || {};
						const path = view.path || view.cwd || '';
						const title = view.title || view.name || (path ? path.replace(/[\\/]+$/, '').split(/[\\/]/).pop() : '');
						if (path) cwdOptions.push({ path, title: title || path });
					}
					// 没有活跃会话时，「默认（当前工作区）」没有可继承的 cwd（服务端会直接报
					// 「无法确定任务工作目录」）：预选第一个工作区，让无会话直建任务也能一次成功。
					// 探测失败则保持默认，由服务端校验兜底。
					try {
						const ag = _ctx?.get?.('agents');
						const live = ag?.currentInitiator?.() ?? ag?.roots?.()?.[0];
						if (!live && cwdOptions.length > 0 && !this.state.cwd) this.setState({ cwd: cwdOptions[0].path });
					} catch { /* 探测失败保持默认 */ }
					this.setState({ cwdOptions });
				} catch { /* 加载失败保持空 */ }
			}
			async load() {
				try {
					const w = await api('/workflows');
					const workflows = w.workflows || [];
					const seed = this.currentModelDefaults();
					// 模型不预填：留空才是真的「继承当前会话」（任务启动时解析发起会话的模型，
					// 拿不到才用宿主默认），首项文案用 inherit 显示会继承到的模型。
					// 先渲染表单主体（工作流/默认模型），工作区与模型列表异步填充，不等慢请求
					this.setState({ workflows, workflowId: workflows[0]?.id || '', inherit: seed.model ? seed : null, error: null });
					this.loadCwdOptions();
					this.loadModels();
				} catch (e) { this.setState({ error: e.message }); }
			}
			selectedWorkflow() { return this.state.workflows.find((w) => w.id === this.state.workflowId); }

			// ---- 需求描述：大文本 + 文件导入（见 design/new-task-requirement-input.md §3.2/§3.3）----

			/** 自适应高度：随内容长高，超过视口比例后内部滚动（保留 CSS 的手动 resize） */
			autoGrow(el, viewportRatio = 0.45) {
				if (!el) return;
				const max = Math.max(200, Math.round(window.innerHeight * viewportRatio));
				el.style.height = 'auto';
				el.style.height = Math.min(el.scrollHeight + 2, max) + 'px';
			}
			/** File → base64（分块转换，避免大文件 String.fromCharCode 爆栈） */
			readAsBase64(file) {
				return new Promise((resolve, reject) => {
					const reader = new FileReader();
					reader.onerror = () => reject(new Error('读取文件失败'));
					reader.onload = () => {
						const bytes = new Uint8Array(reader.result);
						let binary = '';
						const CHUNK = 0x8000;
						for (let i = 0; i < bytes.length; i += CHUNK) {
							binary += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
						}
						resolve(btoa(binary));
					};
					reader.readAsArrayBuffer(file);
				});
			}
			/** 文件入参：选择文件 → 先上传到 Host 暂存（表单打开时任务还没建）→ 记下 uploadId。
			 *  真正的落盘由 Host 在 startTask 启动前物化到 `<cwd>/.knj-inputs/<taskId>/`，
			 *  工作流只拿到**路径**，文档解析交给节点自己写提示词完成。 */
			async selectFileInput(param, file) {
				if (!file || this.state.uploading[param]) return;
				if (file.size > FILE_INPUT_MAX_BYTES) {
					toast(`「${file.name}」${fmtBytes(file.size)} 超过单文件上限 ${fmtBytes(FILE_INPUT_MAX_BYTES)}`);
					return;
				}
				this.setState((s) => ({ uploading: { ...s.uploading, [param]: true } }));
				try {
					const dataBase64 = await this.readAsBase64(file);
					const r = await api('/uploads', { method: 'POST', body: { name: file.name, dataBase64 } });
					this.setState((s) => ({
						fileInputs: { ...s.fileInputs, [param]: { uploadId: r.uploadId, name: r.name || file.name, size: r.size || file.size } },
						uploading: { ...s.uploading, [param]: false },
					}));
				} catch (e) {
					toast(`上传失败（${file.name}）：${e.message}`);
					this.setState((s) => ({ uploading: { ...s.uploading, [param]: false } }));
				}
			}
			/** 清除某个文件入参的选择（暂存由 Host 过期清理，不必回删） */
			clearFileInput(param) {
				this.setState((s) => {
					const next = { ...s.fileInputs };
					delete next[param];
					return { fileInputs: next };
				});
			}
			// ---- 内置通用附件：不需要工作流声明，任何任务都能带 ----
			// 为什么独立于「任务输入参数」：文件入参要求先在工作流里声明（实测用户零声明 →
			// 表单上连选文件的地方都没有）。附件是通用能力：选几个本地文件丢给节点，
			// Host 统一灌进 inputs.附件（换行拼接的绝对路径），节点写提示词自行解析。
			/** 选择附件（可多选）→ 逐个上传到 Host 暂存，成功后按选择顺序追加
			 *
			 *  2026-09-19 实机缺陷（用户报「上传文件没有传上去」，症状是选了文件后毫无反应）：
			 *  `onChange` 把 `e.target.files`（**活引用**）带进异步，同时在同一 handler 里
			 *  `e.target.value = ''` 清空 input —— 清空早于异步消费，`Array.from` 解出空数组，
			 *  于是 `files.length === 0` 直接 return，整条链路**静默死亡**（不进 catch，
			 *  所以没有 toast、没有网络请求、没有 console 报错）。修复分两半，缺一不可：
			 *    1) 调用方在 handler 内**同步** `Array.from` 出快照数组再传进来（见 renderAttachments）；
			 *    2) 这里每一步都留**界面上可见**的诊断（attachDiag），失败不再只靠一闪而过的 toast。 */
			async selectAttachments(fileList) {
				const note = (msg, isErr) => {
					const line = `[附件] ${msg}`;
					if (isErr) console.error(line); else console.warn(line);
					try { this.setState((s) => ({ attachDiag: [...((s && s.attachDiag) || []), line].slice(-6) })); } catch { /* 卸载后忽略 */ }
				};
				try {
					const files = Array.from(fileList || []).filter(Boolean);
					if (files.length === 0) {
						// 拿到空列表说明上游没把文件交出来（活引用被清空/选择器没绑定），必须显式报出来
						note(`文件列表为空（收到 ${Object.prototype.toString.call(fileList)}）：浏览器没把选中的文件交出来`, true);
						return;
					}
					note(`收到 ${files.length} 个文件：${files.map((f) => `${f.name}(${f.size}B)`).join(', ')}`);
					const att0 = (this.state && this.state.attachments) || [];
					const room = ATTACHMENTS_MAX - att0.length;
					if (room <= 0) { toast(`附件最多 ${ATTACHMENTS_MAX} 个`); return; }
					const accepted = files.slice(0, room);
					if (files.length > room) toast(`附件最多 ${ATTACHMENTS_MAX} 个，本次只收下前 ${room} 个`);
					this.setState((s) => ({ uploadingAtt: (s.uploadingAtt || 0) + accepted.length }));
					for (const file of accepted) {
						try {
							if (file.size > FILE_INPUT_MAX_BYTES) throw new Error(`超过单文件上限 ${fmtBytes(FILE_INPUT_MAX_BYTES)}`);
							const dataBase64 = await this.readAsBase64(file);
							const r = await api('/uploads', { method: 'POST', body: { name: file.name, dataBase64 } });
							note(`上传成功：${file.name} → uploadId=${r && r.uploadId}`);
							this.setState((s) => ({ attachments: [...((s && s.attachments) || []), { uploadId: r.uploadId, name: r.name || file.name, size: r.size || file.size }] }));
						} catch (e) {
							note(`上传失败 ${file.name}：${e && e.message}`, true);
							toast(`附件上传失败（${file.name}）：${e && e.message}`);
						} finally {
							this.setState((s) => ({ uploadingAtt: Math.max(0, (s.uploadingAtt || 0) - 1) }));
						}
					}
				} catch (outer) {
					note(`外层异常：${outer && outer.message}`, true);
				}
			}
			/** 移除一个附件（暂存留给 Host 过期清理，不必回删） */
			removeAttachment(index) {
				this.setState((s) => ({ attachments: s.attachments.filter((_, i) => i !== index) }));
			}
			/** 附件区：永远显示，不依赖任何声明 */
			renderAttachments() {
				const { attachments, uploadingAtt, attachDiag } = this.state;
				const list = attachments || [];
				return react.createElement('div', { className: 'knj-form-section' },
					react.createElement('div', { className: 'knj-labelrow' },
						react.createElement('span', { className: 'knj-form-label' }, '附件'),
						hint(`不需要在工作流里声明：选中的文件会在任务启动前落到 <工作目录>/.knj-inputs/<任务 id>/，节点用 \${inputs.附件} 拿到换行拼接的绝对路径清单，自己写提示词解析（docx / md / 表格都行）`),
						react.createElement('span', { style: { flex: 1 } }),
						react.createElement('span', { className: 'knj-aside' }, '可多选'),
					),
					react.createElement('input', {
						type: 'file', multiple: true, className: 'knj-attach-input', style: { display: 'none' },
						ref: (el) => { this._attachEl = el; if (el) this._attCtl = el; },
						onChange: (e) => {
							// 必须**同步**取文件：不能把活引用 FileList 带进异步（清空 input.value 后即失效），
							// 也不能依赖 e.target 在异步边界后仍可用（React 事件对象可能已被回收）。
							const input = e.currentTarget || e.target;
							const picked = input && input.files ? Array.from(input.files) : [];
							if (input) input.value = '';
							this.selectAttachments(picked);
						},
					}),
					react.createElement('div', { className: 'knj-file-row' },
						react.createElement('button', {
							className: 'knj-btn', disabled: uploadingAtt > 0 || list.length >= ATTACHMENTS_MAX,
							onClick: () => {
								// 不用单一 ref：ref 在极端时序下可能为 null，按属性重查 DOM 兜底
								const el = this._attCtl || this._attachEl || document.querySelector('input.knj-attach-input');
								if (el) { el.click(); return; }
								this.setState({ attachDiag: [...((this.state && this.state.attachDiag) || []), '[附件] 找不到文件选择控件（ref 与 querySelector 都没拿到）'] });
							},
						}, uploadingAtt > 0 ? `上传中…（${uploadingAtt}）` : '选择文件'),
						list.length > 0
							? react.createElement('span', { className: 'knj-file-name' }, `已选 ${list.length} 个`)
							: react.createElement('span', { className: 'knj-file-name' }, '未选择文件'),
					),
					list.length > 0
						? react.createElement('div', { className: 'knj-req-tools' }, list.map((a, i) => react.createElement('span', { key: a.uploadId || i, className: 'knj-chip' },
							`${a.name}（${fmtBytes(a.size)}）`,
							react.createElement('button', { className: 'knj-chip-x', title: '移除', onClick: () => this.removeAttachment(i) }, icon('x')),
						)))
						: null,
					// 诊断可见化：选了文件却没反应时，这一块会自己说出卡在哪一步（不必开 DevTools）
					attachDiag && attachDiag.length
						? react.createElement('div', { className: 'knj-req-tip', style: { color: 'var(--dsw-alias-state-error-primary)', whiteSpace: 'pre-wrap', marginTop: 6 } },
							`附件诊断（可截图给开发）：\n${attachDiag.join('\n')}`)
						: null,
				);
			}
			/** 需求描述编辑区（手打/粘贴为主；文件改走「任务输入参数」里的文件入参） */
			renderRequirementInput(description) {
				const chars = Array.from(description).length;
				return react.createElement('div', { className: 'knj-form-section' },
					react.createElement('div', { className: 'knj-labelrow' },
						react.createElement('span', { className: 'knj-form-label' }, '需求描述'),
						hint(`可直接粘贴多长的文本都行；留空则流程节点里的 \${inputDescription} 为空。要把本地文档交给工作流，用下面的「附件」（不需要在任何地方声明）`),
						react.createElement('span', { style: { flex: 1 } }),
						react.createElement('span', { className: 'knj-aside knj-mono' }, `${fmtChars(chars)} 字`),
						react.createElement('button', { className: 'knj-btn knj-btn-sm', onClick: () => this.setState({ fullEditor: true }) }, icon('maximize'), '放大编辑'),
					),
					react.createElement('textarea', {
						className: 'knj-textarea', style: { minHeight: 140 },
						placeholder: '描述你要做什么，如：用户可从文件列表勾选多个文件并批量下载（可留空）',
						value: description,
						ref: (el) => { this._descEl = el; },
						onChange: (e) => { this.setState({ description: e.target.value }); this.autoGrow(e.target); },
					}),
					chars > REQ_INLINE_MAX
						? react.createElement('div', { className: 'knj-form-hint' }, `超过 ${fmtChars(REQ_INLINE_MAX)} 字：完整需求将随任务落盘，AI 节点按需读取（prompt 只注入头部摘录）`)
						: null,
				);
			}
			/** 放大编辑（长需求评审用）：同一份状态，关闭即生效 */
			renderFullEditor(description) {
				const chars = Array.from(description).length;
				return react.createElement('div', { className: 'knj-overlay', style: { zIndex: 10050 } },
					react.createElement('div', { className: 'knj-panel', style: { width: 'min(1100px, 96vw)' } },
						react.createElement('div', { className: 'knj-head' },
							react.createElement('h2', null, '全屏编辑需求描述'),
							react.createElement('button', { className: 'knj-close', onClick: () => this.setState({ fullEditor: false }) }, '完成'),
						),
						react.createElement('div', { className: 'knj-body' },
							react.createElement('textarea', {
								className: 'knj-textarea', style: { minHeight: '68vh' },
								placeholder: '可直接粘贴 md / docx 的长需求内容…',
								value: description,
								onChange: (e) => { this.setState({ description: e.target.value }); this.autoGrow(e.target, 0.78); },
							}),
							react.createElement('div', { className: 'knj-req-meta' },
								react.createElement('span', null, `${fmtChars(chars)} 字`),
								chars > REQ_INLINE_MAX ? react.createElement('span', { className: 'knj-req-warn' }, '超过内联阈值：完整需求将随任务落盘，AI 节点按需读取') : null,
							),
						),
					),
				);
			}
			/** 任务输入参数：按声明类型渲染（text → 文本框；file → 选文件，工作流只拿到路径）。
			 *  没有任何声明时也要给提示——否则表单上"什么都没有"，用户会以为没有这个功能（实测踩过）。 */
			renderTaskInputs(wfInputs, inputs) {
				if (wfInputs.length === 0) {
					return react.createElement('div', { className: 'knj-form-section' },
						react.createElement('div', { className: 'knj-labelrow' },
							react.createElement('span', { className: 'knj-form-label' }, '输入参数'),
							hint('此工作流未声明任务输入参数。参数是「流程固定需要的东西」（节点用 ${inputs.参数名} 引用）；只是想把几份文档丢给节点，用上面的「附件」即可，无需声明'),
							react.createElement('span', { className: 'knj-aside' }, '此工作流未声明'),
						),
					);
				}
				const { fileInputs, uploading } = this.state;
				return react.createElement('div', { className: 'knj-form-section' },
					react.createElement('div', { className: 'knj-form-label' }, '任务输入参数'),
					wfInputs.map((inp) => {
						const label = `${inp.label || inp.name}${inp.required ? '（必填）' : ''}`;
						if (inp.type !== 'file') {
							return react.createElement('input', {
								key: inp.name, className: 'knj-input', style: { marginBottom: 8 },
								placeholder: label,
								value: inputs[inp.name] || '',
								onChange: (e) => this.setState({ inputs: { ...inputs, [inp.name]: e.target.value } }),
							});
						}
						const picked = fileInputs[inp.name];
						const picking = !!uploading[inp.name];
						return react.createElement('div', { key: inp.name, className: 'knj-file-input', 'data-param': inp.name },
							react.createElement('input', {
								type: 'file', style: { display: 'none' },
								ref: (el) => { (this._fileEls = this._fileEls || {})[inp.name] = el; },
								onChange: (e) => { const f = e.target.files && e.target.files[0]; e.target.value = ''; if (f) this.selectFileInput(inp.name, f); },
							}),
							react.createElement('div', { className: 'knj-file-row' },
								react.createElement('span', { className: 'knj-file-label' }, label),
								hint('文件会在任务启动前落到 <工作目录>/.knj-inputs/<任务 id>/，工作流节点用 ${inputs.' + inp.name + '} 拿到该路径自行解析'),
								react.createElement('span', { className: 'knj-file-name' }, picking ? '上传中…' : (picked ? `${picked.name}（${fmtBytes(picked.size)}）` : '未选择文件')),
								react.createElement('button', { className: 'knj-btn', disabled: picking, onClick: () => { const el = this._fileEls && this._fileEls[inp.name]; if (el) el.click(); } }, picking ? '上传中…' : (picked ? '重新选择' : '选择文件')),
								picked ? react.createElement('button', { className: 'knj-btn', onClick: () => this.clearFileInput(inp.name) }, '清除') : null,
							),
						);
					}),
				);
			}
			render() {
				const { description, storyCode, workflowId, cwd, cwdOptions, inputs, workflows, busy, error, model, provider, inherit, uploading } = this.state;
				const wf = this.selectedWorkflow();
				const wfInputs = (wf && Array.isArray(wf.inputs)) ? wf.inputs : [];
				const uploadingAny = Object.values(uploading).some(Boolean);
				return react.createElement(react.Fragment, null,
					react.createElement('div', { className: 'knj-overlay' },
					react.createElement('div', { className: 'knj-panel', style: { width: 'min(760px, 96vw)' } },
						react.createElement('div', { className: 'knj-head' },
							react.createElement('h2', null, '新建开发任务'),
							react.createElement('button', { className: 'knj-close', title: '关闭', 'aria-label': '关闭', onClick: this.props.onClose }, icon('x')),
						),
						react.createElement('div', { className: 'knj-body' },
							error ? react.createElement('div', { className: 'knj-err' }, '加载失败：' + error) : null,
							this.renderRequirementInput(description),
							this.renderAttachments(),
							react.createElement('div', { className: 'knj-form-section' },
								react.createElement('div', { className: 'knj-labelrow' },
									react.createElement('span', { className: 'knj-form-label' }, '用户故事编码'),
									hint('用户故事编号（如 US-123 / STORY-45）。可选；填了之后节点 prompt 里可用 ${storyCode} 引用（如记录到提交信息/文档标题）。'),
									react.createElement('span', { className: 'knj-aside' }, '可选'),
								),
								react.createElement('input', { className: 'knj-input', placeholder: '如 US-123（可留空）', value: storyCode, onChange: (e) => this.setState({ storyCode: e.target.value }) }),
							),
							react.createElement('div', { className: 'knj-form-section' },
								react.createElement('div', { className: 'knj-labelrow' },
									react.createElement('span', { className: 'knj-form-label' }, '工作流'),
									react.createElement('span', { className: 'knj-aside' }, '必填'),
								),
								react.createElement('select', { className: 'knj-input', value: workflowId, onChange: (e) => this.setState({ workflowId: e.target.value }) },
									workflows.map((w) => react.createElement('option', { key: w.id, value: w.id }, `${w.name}（${(w.nodes || []).filter((n) => n.type === 'task').length} 阶段）`)),
								),
							),
							react.createElement('div', { className: 'knj-form-section' },
								react.createElement('div', { className: 'knj-labelrow' },
									react.createElement('span', { className: 'knj-form-label' }, '工作目录'),
									react.createElement('span', { className: 'knj-aside' }, '可选'),
								),
								react.createElement('select', { className: 'knj-input', value: cwd, onChange: (e) => this.setState({ cwd: e.target.value }) }, react.createElement('option', { value: '' }, '默认（当前工作区）'), cwdOptions.map((o) => react.createElement('option', { key: o.path, value: o.path, title: o.path }, o.title))),
							),
							this.renderTaskInputs(wfInputs, inputs),
							react.createElement('div', { className: 'knj-form-section' },
								react.createElement('div', { className: 'knj-labelrow' },
									react.createElement('span', { className: 'knj-form-label' }, '执行模型'),
									hint('所有阶段 subagent 都用这个模型执行。默认继承你当前会话的模型（见下拉第一项）。当前模型额度不足时，可在这里换成其他可用模型避免任务失败。'),
									react.createElement('span', { className: 'knj-aside' }, '留空继承当前会话'),
								),
								react.createElement('select', { className: 'knj-input', value: model ? provider + '::' + model : '', onChange: (e) => {
									const v = e.target.value;
									if (!v) { this.setState({ model: '', provider: '' }); return; }
									const sep = v.indexOf('::');
									this.setState({ provider: v.slice(0, sep), model: v.slice(sep + 2) });
								} },
									// 第一项 = 「不钉死模型，运行时继承发起会话」：文案固定描述会继承到什么（宿主默认兜底），
									// 不随临时选择漂移。
									react.createElement('option', { value: '' }, inherit && inherit.model
										? `继承当前会话（${inherit.provider}/${inherit.model}）`
										: '继承当前会话（默认）'),
									// 候选必须全量渲染：受控 select 的 value 指向已被过滤掉的 option 时，浏览器会
									// 回落到首项，用户表现为「选了下拉又弹回继承」，等于选不了模型。
									this.state.models
										.map((m) => {
											// 宿主 label 有两种：未命名（=model id）或自带 `provider/model（备注）`。
											// 已带前缀的原样显示，否则拼成 `provider/model（label）`，避免二次包裹。
											const base = `${m.provider}/${m.model}`;
											const label = m.label && m.label !== m.model
												? (m.label.startsWith(base) ? m.label : `${base}（${m.label}）`)
												: base;
											return react.createElement('option', { key: base, value: m.provider + '::' + m.model }, label);
										}),
								),
							),
							react.createElement('div', { className: 'knj-row', style: { justifyContent: 'flex-end' } },
								react.createElement('button', { className: 'knj-btn', onClick: this.props.onClose }, '取消'),
								react.createElement('button', { className: 'knj-btn primary', disabled: busy || !workflowId || uploadingAny || this.state.uploadingAtt > 0, onClick: () => this.submit() }, '创建并启动'),
							),
						),
					),
					),
					this.state.fullEditor ? this.renderFullEditor(description) : null,
				);
			}
			async submit() {
				// 上传中提交会静默丢掉该文件入参（弹窗随即卸载，在途上传的 setState 落在已卸载组件上）
				if (Object.values(this.state.uploading).some(Boolean) || this.state.uploadingAtt > 0) { toast('文件上传中，请稍候再创建'); return; }
				const { description, storyCode, workflowId, cwd, inputs, fileInputs, attachments, model, provider } = this.state;
				const wf = this.selectedWorkflow();
				const wfInputs = (wf && Array.isArray(wf.inputs)) ? wf.inputs : [];
				// 必填文件入参：前端先拦一道（Host 也会拦），给出明确提示而不是等 400
				const missingFiles = wfInputs.filter((inp) => inp.type === 'file' && inp.required && !fileInputs[inp.name]);
				if (missingFiles.length > 0) {
					toast(`请先选择必填文件入参：${missingFiles.map((x) => x.label || x.name).join('、')}`);
					return;
				}
				this.setState({ busy: true });
				try {
					// 标题不再由用户填写：Host 依需求描述派生（lib/requirement.js deriveTaskTitle），
					// 描述为空则用时间戳占位标题 —— 所以这里不需要（也不应该）再提交 title。
					const body = { workflowId };
					if (description.trim()) body.description = description;
					if (storyCode.trim()) body.storyCode = storyCode.trim();
					if (cwd.trim()) body.cwd = cwd.trim();
					// 模型配置：填了就固定用（所有阶段 subagent），空则继承当前会话
					if (model.trim()) body.model = model.trim();
					if (provider.trim()) body.provider = provider.trim();
					const filled = {};
					wfInputs.filter((inp) => inp.type !== 'file').forEach((inp) => { const v = inputs[inp.name]; if (v != null && v !== '') filled[inp.name] = v; });
					if (Object.keys(filled).length) body.inputs = filled;
					// 文件入参只交 uploadId：Host 在 startTask 启动前把文件物化到 <cwd>/.knj-inputs/<taskId>/，
					// 并把绝对路径填进 inputs，工作流节点用 ${inputs.<name>} 拿到路径自行解析文档。
					const files = {};
					for (const inp of wfInputs) {
						if (inp.type === 'file' && fileInputs[inp.name]) files[inp.name] = { uploadId: fileInputs[inp.name].uploadId, name: fileInputs[inp.name].name };
					}
					if (Object.keys(files).length) body.fileInputs = files;
					// 内置通用附件：只交 uploadId + name（不含文件内容），顺序 = 用户选择顺序。
					// Host 在 startTask 启动前物化成 <cwd>/.knj-inputs/<taskId>/ 并写进 inputs.附件。
					if (attachments.length) body.attachments = attachments.map((a) => ({ uploadId: a.uploadId, name: a.name }));
					await api('/tasks', { method: 'POST', body });
					toast('任务已创建并启动');
					this.props.onClose();
					openDevBoard(); // 新建成功后自动切入看板（SPEC-board-redesign）
					openDevBoard();
				} catch (e) { toast('创建失败：' + e.message); }
				this.setState({ busy: false });
			}
		}
		// —— 弹窗抽取区结束 ——

		/** 开发任务看板化（SPEC-board-redesign）：5 列看板 / 表格 两形态 */
		const BOARD_COLUMNS = [
			{ key: 'pending', label: '待执行', hint: '排队等待编排器调度', statuses: ['pending'], color: LAMP_HEX.idle },
			{ key: 'running', label: '运行中', hint: '编排器正在执行阶段', statuses: ['running'], color: LAMP_HEX.run },
			{ key: 'human', label: '待人工处理', hint: '停在人工审批节点', statuses: ['waiting-human'], color: LAMP_HEX.warn },
			{ key: 'success', label: '成功', hint: '全部阶段完成', statuses: ['success'], color: LAMP_HEX.ok },
			{ key: 'failed', label: '失败·已取消', hint: '可拖回待执行继续', statuses: ['failed', 'cancelled'], color: LAMP_HEX.err },
		];
		const FAILED_KEYS = new Set(['failed', 'cancelled']);
		function fmtAgo(ms) {
			const t = typeof ms === 'string' ? Date.parse(ms) : ms;
			if (!t || !Number.isFinite(t)) return '';
			const mins = Math.floor((Date.now() - t) / 60000);
			if (mins < 1) return '刚刚';
			if (mins < 60) return mins + 'm';
			if (mins < 60 * 24) return Math.floor(mins / 60) + 'h';
			return Math.floor(mins / 60 / 24) + 'd';
		}
		// 任务筛选：**已移交 Host**（GET /tasks?q=）。列表项不再携带需求正文（看板 3s 轮询
		// 传输十万字需求不可接受），所以客户端无法再自行匹配正文；Host 侧对
		// 标题 / 需求正文 / 工作流 id 做全文过滤，这里只负责展示结果。
		function boardStageText(t) {
			const steps = t.stageStates || [];
			const relevant = steps.filter((s) => s.status !== 'skipped');
			const done = relevant.filter((s) => s.status === 'done').length;
			const skipped = steps.length - relevant.length;
			if (t.status === 'success') return `${done}/${relevant.length} 阶段${skipped ? `（跳过 ${skipped}）` : ''}`;
			if (t.status === 'failed' || t.status === 'cancelled') return `${t.currentStage ? '「' + t.currentStage + '」失败' : '已中断'} · ${done}/${relevant.length} 阶段`;
			if (t.status === 'waiting-human') return `${done}/${relevant.length} 阶段`;
			if (t.currentStage) return `阶段 ${Math.min(done + 1, relevant.length)}/${relevant.length} · ${t.currentStage}`;
			return `共 ${relevant.length} 个阶段`;
		}

		/** 5 列看板：状态分组 + 拖拽（仅失败/取消 → 待执行） */
		class KanbanView extends react.Component {
			constructor(props) { super(props); this.state = { dragId: null, dragOver: null, confirmId: null }; }
			render() {
				// 保留基线命名 tasks（本次搜索改造只是不再本地过滤，没有理由改名——那次无必要重命名
				// 正是「onDrop 里遗留裸 tasks」回归的来源，见 tasks.md 7.2）
				const { tasks } = this.props;
				const columns = BOARD_COLUMNS.map((col) => {
					const items = tasks.filter((t) => col.statuses.includes(t.status));
					const isDrop = col.key === 'pending';
					return react.createElement('section', { key: col.key, className: 'knj-col' + (this.state.dragOver === col.key ? ' knj-drop' : ''), 'data-col': col.key,
						onDragOver: isDrop ? (e) => { e.preventDefault(); e.dataTransfer.dropEffect = 'move'; if (this.state.dragOver !== col.key) this.setState({ dragOver: col.key }); } : undefined,
						onDragLeave: isDrop ? () => this.setState({ dragOver: null }) : undefined,
						onDrop: isDrop ? (e) => { e.preventDefault(); this.setState({ dragOver: null }); const id = e.dataTransfer.getData('text/plain'); const t = this.props.tasks.find((x) => x.id === id); if (t && FAILED_KEYS.has(t.status)) this.setState({ confirmId: id }); } : undefined,
					},
						react.createElement('div', { className: 'knj-col-head' },
							react.createElement('span', { className: 'knj-col-dot', style: { background: col.color } }),
							react.createElement('span', { className: 'knj-col-name' }, col.label),
							react.createElement('span', { className: 'knj-col-count' }, String(items.length)),
						),
						react.createElement('div', { className: 'knj-col-body' },
							items.length === 0
								? react.createElement('div', { className: 'knj-col-empty' }, '暂无任务')
								: items.map((t) => this.card(t)),
						),
						react.createElement('div', { className: 'knj-col-hint' }, col.hint),
					);
				});
				return react.createElement('div', { className: 'knj-kanban' },
					columns,
					this.state.confirmId ? this.confirmOverlay() : null,
				);
			}
			card(t) {
				const draggable = FAILED_KEYS.has(t.status);
				// 整张卡可聚焦：Enter/空格打开详情（标题内的点击仍保留，键盘用户不必先找到标题）
				const open = () => this.props.onOpenDetail(t.id);
				return react.createElement('div', { key: t.id, className: 'knj-kcard' + (draggable ? ' draggable' : '') + (this.state.dragId === t.id ? ' dragging' : ''), 'data-id': t.id,
					draggable, tabIndex: 0, role: 'button', 'aria-label': `打开任务：${t.title}`,
					onClick: (e) => { if (e.target.closest('button')) return; open(); },
					onKeyDown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); } },
					onDragStart: draggable ? (e) => { e.dataTransfer.setData('text/plain', t.id); e.dataTransfer.effectAllowed = 'move'; this.setState({ dragId: t.id }); } : undefined,
					onDragEnd: () => this.setState({ dragId: null, dragOver: null }),
				},
					/* 状态由列头表达，卡内不再重复一枚胶囊 */
					react.createElement('div', { className: 'knj-kcard-top' },
						react.createElement('div', { className: 'knj-kcard-title', title: t.title }, t.title),
					),
					react.createElement('div', { className: 'knj-kcard-stage' }, boardStageText(t)),
					react.createElement('div', { className: 'knj-kcard-meta' },
						stageSpine(taskStageStates(t), { wide: true }),
						react.createElement('span', { className: 'knj-kcard-time' }, fmtAgo(t.updatedAt || t.createdAt)),
						react.createElement('div', { className: 'knj-kcard-actions' },
							FAILED_KEYS.has(t.status) ? react.createElement('button', { className: 'knj-kcard-mini', onClick: (e) => { e.stopPropagation(); this.resume(t.id); } }, '继续') : null,
							(t.status === 'success' || FAILED_KEYS.has(t.status)) ? react.createElement('button', { className: 'knj-kcard-mini', onClick: (e) => { e.stopPropagation(); this.archive(t.id); } }, '归档') : null,
							react.createElement('button', { className: 'knj-kcard-mini danger', onClick: (e) => { e.stopPropagation(); this.remove(t.id); } }, '删除'),
						),
					),
				);
			}
			confirmOverlay() {
				const t = this.props.tasks.find((x) => x.id === this.state.confirmId);
				return react.createElement('div', { className: 'knj-overlay', style: { zIndex: 10000 }, onClick: (e) => { if (e.target === e.currentTarget) this.setState({ confirmId: null }); } },
					react.createElement('div', { className: 'knj-panel', style: { width: 'min(400px, 90vw)' } },
						react.createElement('div', { className: 'knj-head' },
							react.createElement('h2', { style: { fontSize: 14 } }, '移回待执行？'),
							react.createElement('button', { className: 'knj-close', onClick: () => this.setState({ confirmId: null }) }, '取消'),
						),
						react.createElement('div', { className: 'knj-body', style: { fontSize: 13, lineHeight: 1.6, color: 'var(--dsw-alias-label-secondary)' } },
							`将「${t ? t.title : ''}」移回「待执行」并继续执行（等效 /resume，从失败处恢复）。`,
							react.createElement('div', { style: { marginTop: 14, display: 'flex', justifyContent: 'flex-end', gap: 8 } },
								react.createElement('button', { className: 'knj-btn', onClick: () => this.setState({ confirmId: null }) }, '取消'),
								react.createElement('button', { className: 'knj-btn primary', onClick: () => { const id = this.state.confirmId; this.setState({ confirmId: null }); this.resume(id); } }, '继续执行'),
							),
						),
					),
				);
			}
			async resume(id) {
				try { await api('/tasks/' + id + '/resume', { method: 'POST', body: {} }); toast('已移回待执行并继续'); this.props.onChanged(); } catch (e) { toast(e.message); }
			}
			async archive(id) {
				try { await api('/tasks/' + id + '/archive', { method: 'POST', body: {} }); toast('已归档'); this.props.onChanged(); } catch (e) { toast(e.message); }
			}
			async remove(id) {
				if (!window.confirm('确定删除该任务？其执行记录与产物将一并删除，不可恢复。')) return;
				try { await api('/tasks/' + id, { method: 'DELETE' }); toast('任务已删除'); this.props.onChanged(); } catch (e) { toast(e.message); }
			}
		}

		/** 表格形态：列头排序 + 每页 20 条分页 + 行点击开详情 */
		class TableView extends react.Component {
			constructor(props) { super(props); this.state = { sort: { field: 'updated', dir: 'desc' }, page: 1 }; }
			render() {
				const { tasks } = this.props; // 同上：保留基线命名
				const { sort, page } = this.state;
				const sorted = [...tasks].sort((a, b) => {
					const { field, dir } = sort;
					let va, vb;
					if (field === 'title') { va = a.title || ''; vb = b.title || ''; return dir === 'asc' ? va.localeCompare(vb, 'zh') : vb.localeCompare(va, 'zh'); }
					if (field === 'status') { va = a.status || ''; vb = b.status || ''; return dir === 'asc' ? va.localeCompare(vb) : vb.localeCompare(va); }
					va = a.updatedAt || a.createdAt || 0; vb = b.updatedAt || b.createdAt || 0; return dir === 'asc' ? va - vb : vb - va;
				});
				const PAGE_SIZE = 20;
				const totalPages = Math.max(1, Math.ceil(sorted.length / PAGE_SIZE));
				const curPage = Math.min(page, totalPages);
				const rows = sorted.slice((curPage - 1) * PAGE_SIZE, curPage * PAGE_SIZE);
				const header = (key, label, width) => react.createElement('th', { className: 'knj-sortable', style: width ? { width } : undefined, onClick: () => this.toggleSort(key) }, label, sort.field === key ? react.createElement('span', { className: 'arr ' + (sort.dir === 'asc' ? 'asc' : 'desc') }) : null);
				return react.createElement('div', { className: 'knj-table-view' },
					react.createElement('div', { className: 'knj-tbl-wrap' },
						react.createElement('table', { className: 'knj-tbl' },
							react.createElement('thead', null, react.createElement('tr', null,
								header('title', '标题', '31%'), header('status', '状态', '11%'), react.createElement('th', { style: { width: '13%' } }, '工作流'), react.createElement('th', { style: { width: '23%' } }, '阶段进度'), header('updated', '更新时间', '10%'), react.createElement('th', { style: { width: '12%', textAlign: 'right' } }, '操作'),
							)),
							rows.length === 0 ? null : react.createElement('tbody', null, rows.map((t) => {
								const stageText = boardStageText(t);
								const open = () => this.props.onOpenDetail(t.id);
								return react.createElement('tr', { key: t.id, tabIndex: 0, 'aria-label': `打开任务：${t.title}`,
									onClick: open,
									onKeyDown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); } },
								},
									react.createElement('td', null, react.createElement('span', { className: 't-title', title: t.title }, t.title)),
									react.createElement('td', null, statusTag(t.status)),
									react.createElement('td', null, react.createElement('span', { className: 't-id' }, t.workflowId || '—')),
									react.createElement('td', null, react.createElement('div', { className: 't-progress' },
										stageSpine(taskStageStates(t)),
										react.createElement('span', { className: 't-count', title: stageText }, stageText),
									)),
									react.createElement('td', null, fmtAgo(t.updatedAt || t.createdAt)),
									react.createElement('td', null, react.createElement('div', { className: 'row-actions' },
										FAILED_KEYS.has(t.status) ? react.createElement('button', { className: 'knj-kcard-mini', onClick: (e) => { e.stopPropagation(); this.resume(t.id); } }, '继续') : null,
										(t.status === 'success' || FAILED_KEYS.has(t.status)) ? react.createElement('button', { className: 'knj-kcard-mini', onClick: (e) => { e.stopPropagation(); this.archive(t.id); } }, '归档') : null,
										react.createElement('button', { className: 'knj-kcard-mini danger', onClick: (e) => { e.stopPropagation(); this.remove(t.id); } }, '删除'),
									)),
								);
							})),
						),
						rows.length === 0 ? react.createElement('div', { className: 'knj-tbl-empty' }, '没有匹配的任务') : null,
						react.createElement('div', { className: 'knj-pager2' },
							react.createElement('span', null, `共 ${sorted.length} 条 · 第 ${curPage}/${totalPages} 页`),
							react.createElement('button', { disabled: curPage <= 1, onClick: () => this.setState({ page: curPage - 1 }) }, '上一页'),
							react.createElement('button', { disabled: curPage >= totalPages, onClick: () => this.setState({ page: curPage + 1 }) }, '下一页'),
						),
					),
				);
			}
			toggleSort(field) {
				const { sort } = this.state;
				this.setState({ sort: { field, dir: sort.field === field ? (sort.dir === 'asc' ? 'desc' : 'asc') : (field === 'updated' ? 'desc' : 'asc') }, page: 1 });
			}
			async resume(id) { try { await api('/tasks/' + id + '/resume', { method: 'POST', body: {} }); toast('已移回待执行并继续'); this.props.onChanged(); } catch (e) { toast(e.message); } }
			async archive(id) { try { await api('/tasks/' + id + '/archive', { method: 'POST', body: {} }); toast('已归档'); this.props.onChanged(); } catch (e) { toast(e.message); } }
			async remove(id) {
				if (!window.confirm('确定删除该任务？其执行记录与产物将一并删除，不可恢复。')) return;
				try { await api('/tasks/' + id, { method: 'DELETE' }); toast('任务已删除'); this.props.onChanged(); } catch (e) { toast(e.message); }
			}
		}

		/** 中央「开发任务」看板：头部（返回/搜索/形态/归档/新建）+ 任务·工作流子 tab */
		class WorkbenchView extends react.Component {
			constructor(props) {
				super(props);
				this.state = { tab: 'tasks', view: 'table', tasks: [], workflows: [], archived: [], error: null, search: '', searchHits: null, searchBusy: false, searchError: null, showArchive: false, detail: null };
			}
			componentDidMount() { devBoardRef = this; if (pendingScheduledWorkflowTask) { this.openTaskDetail(pendingScheduledWorkflowTask); pendingScheduledWorkflowTask = null; } this.refresh(); this._timer = setInterval(() => this.refresh(), 3000); }
			componentWillUnmount() { clearInterval(this._timer); if (this._searchTimer) clearTimeout(this._searchTimer); if (devBoardRef === this) devBoardRef = null; }
			openTaskDetail(task) { this.setState({ tab: 'tasks', showArchive: false, detail: task }); }
			/** 搜索输入：防抖 300ms 后走 Host 全文查询（?q=）。
			 *  关键词一变就清掉旧命中：旧结果属于上一个关键词，当当前结果展示会显示错配列表；
			 *  清空后 UI 显示「搜索中…」而不是「匹配 0 个任务」。 */
			onSearchChange(value) {
				const kw = value.trim();
				this.setState({ search: value, searchHits: null, searchBusy: !!kw, searchError: null });
				if (this._searchTimer) clearTimeout(this._searchTimer);
				if (!kw) return;
				this._searchTimer = setTimeout(() => this.runSearch(value), 300);
			}
			async runSearch(value) {
				const kw = String(value == null ? this.state.search : value).trim();
				if (!kw) { this.setState({ searchHits: null, searchBusy: false }); return; }
				this.setState({ searchBusy: true });
				try {
					const r = await api('/tasks?q=' + encodeURIComponent(kw));
					// 竞态守卫：慢响应回来时关键词可能已改，丢弃过期结果（并复位 busy）
					if (this.state.search.trim() !== kw) { this.setState({ searchBusy: false }); return; }
					this.setState({ searchHits: r.tasks || [], searchBusy: false });
				} catch (e) {
					if (this.state.search.trim() !== kw) { this.setState({ searchBusy: false }); return; }
					this.setState({ searchHits: [], searchBusy: false, searchError: e.message || '请求失败' });
				}
			}
			async refresh() {
				try {
					const [t, w, a] = await Promise.all([api('/tasks'), api('/workflows'), api('/tasks?archived=1')]);
					this.setState({ tasks: t.tasks || [], workflows: w.workflows || [], archived: a.tasks || [], error: null });
					// 搜索态下也让命中结果跟上轮询（否则新建/归档的任务在搜索期间不会出现）
					if (this.state.search.trim()) this.runSearch(this.state.search);
				} catch (e) { this.setState({ error: e.message }); }
			}
			async loadDetail(id) {
				try { const { task } = await api('/tasks/' + id); this.setState({ detail: task }); } catch (e) { toast(e.message); }
			}
			render() {
				const { tab, view, tasks, workflows, archived, error, search, showArchive, detail } = this.state;
				const head = react.createElement('div', { className: 'knj-board-head' },
					react.createElement('button', { className: 'knj-btn', title: '返回会话', onClick: this.props.onClose }, icon('chevron-left'), '返回会话'),
					react.createElement('div', { className: 'knj-wb-tabs' },
						react.createElement('button', { className: 'knj-wb-tab' + (tab === 'tasks' ? ' on' : ''), onClick: () => this.setState({ tab: 'tasks' }) }, '流程运行'),
						react.createElement('button', { className: 'knj-wb-tab' + (tab === 'workflows' ? ' on' : ''), onClick: () => this.setState({ tab: 'workflows' }) }, '流程设计'),
					),
					tab === 'tasks' ? react.createElement('div', { className: 'knj-view-toggle' },
						react.createElement('button', { className: view === 'table' ? 'on' : '', onClick: () => this.setState({ view: 'table' }) }, '表格'),
						react.createElement('button', { className: view === 'board' ? 'on' : '', onClick: () => this.setState({ view: 'board' }) }, '看板'),
					) : null,
					tab === 'tasks' ? react.createElement('input', { className: 'knj-search', placeholder: '筛选任务', value: search, onChange: (e) => this.onSearchChange(e.target.value) }) : null,
				);
				// 搜索态：显示 Host 全文查询结果（列表项不含正文，客户端无法自行匹配）
				const searching = !!search.trim();
				const listTasks = searching ? (this.state.searchHits || []) : tasks;
				let body;
				if (tab === 'workflows') {
					body = react.createElement('div', { style: { flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden' } },
						react.createElement(SidebarWorkflowsTab, {}),
					);
				} else if (showArchive) {
					body = react.createElement('div', { style: { flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden' } },
						react.createElement('div', { className: 'knj-row', style: { justifyContent: 'space-between', padding: '12px 16px 0' } },
							react.createElement('div', { style: { fontSize: 13, color: 'var(--dsw-alias-label-secondary)' } }, `共 ${archived.length} 条归档`),
							react.createElement('div', { className: 'knj-row', style: { gap: 6, marginBottom: 0 } },
								react.createElement('button', { className: 'knj-btn', onClick: () => this.setState({ showArchive: false }) }, '返回任务列表'),
							),
						),
						react.createElement('div', { className: 'knj-archive-list' },
							archived.length === 0
								? react.createElement('div', { className: 'knj-empty' }, '没有已归档的任务')
								: archived.map((a) => react.createElement('div', { key: a.id, className: 'knj-arch-row' },
									react.createElement('div', { style: { fontWeight: 500, cursor: 'pointer', flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }, title: a.title, onClick: () => this.loadDetail(a.id) }, a.title),
									statusTag(a.status),
									react.createElement('span', { className: 'knj-arch-meta' }, '归档于 ' + fmtAgo(a.archivedAt)),
									react.createElement('button', { className: 'knj-btn', onClick: async () => { try { await api('/tasks/' + a.id + '/restore', { method: 'POST', body: {} }); toast('已恢复'); this.refresh(); } catch (e2) { toast(e2.message); } } }, '恢复'),
								)),
						),
					);
				} else {
					body = react.createElement('div', { style: { flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden' } },
						react.createElement('div', { className: 'knj-row', style: { justifyContent: 'space-between', padding: '12px 16px 0' } },
							react.createElement('div', { style: { fontSize: 13, color: this.state.searchError ? 'var(--knj-err)' : 'var(--dsw-alias-label-secondary)' } },
								searching
									? (this.state.searchError
										? `搜索失败：${this.state.searchError}`
										: this.state.searchHits === null ? '搜索中…' : `匹配 ${listTasks.length} 个任务`)
									: `共 ${tasks.length} 个任务`,
								searching && this.state.searchError
									? react.createElement('button', { className: 'knj-btn', style: { marginLeft: 8, height: 22 }, onClick: () => this.runSearch(this.state.search) }, '重试')
									: null,
							),
							react.createElement('div', { className: 'knj-row', style: { gap: 6, marginBottom: 0 } },
								react.createElement('button', { className: 'knj-btn', title: '查看归档', onClick: () => this.setState({ showArchive: true }) }, '归档', react.createElement('span', { style: { fontSize: 11, opacity: .7 } }, `(${archived.length})`)),
								react.createElement('button', { className: 'knj-btn primary', onClick: () => openNewTaskModal() }, icon('plus'), '新建任务'),
							),
						),
						view === 'board'
							? react.createElement(KanbanView, { tasks: listTasks, onOpenDetail: (id) => this.loadDetail(id), onChanged: () => this.refresh() })
							: react.createElement(TableView, { tasks: listTasks, onOpenDetail: (id) => this.loadDetail(id), onChanged: () => this.refresh() }),
					);
				}
				return react.createElement('div', { className: 'knj-workbench', style: { padding: 0, height: '100%', overflow: 'hidden' } },
					head,
					error && tab === 'tasks' && !showArchive ? react.createElement('div', { className: 'knj-err', style: { margin: '8px 16px 0' } }, '加载失败：' + error) : null,
					body,
					detail ? react.createElement('div', { className: 'knj-overlay', style: { zIndex: 10000 }, onClick: (e) => { if (e.target === e.currentTarget) this.setState({ detail: null }); } },
						react.createElement('div', { className: 'knj-panel', style: { width: 'min(920px, 94vw)', maxHeight: '88vh' } },
							react.createElement('div', { className: 'knj-head' },
								/* 标题与状态都在内层详情头部，这里只留一句上下文 + 关闭 */
								react.createElement('h2', null, '开发任务'),
								react.createElement('button', { className: 'knj-close', title: '关闭', 'aria-label': '关闭', onClick: () => this.setState({ detail: null }) }, icon('x')),
							),
							react.createElement('div', { className: 'knj-body' },
								react.createElement(SidebarTaskDetail, { task: detail, onBack: () => this.setState({ detail: null }), onChanged: async () => { await this.refresh(); this.loadDetail(detail.id); } }),
							),
						),
					) : null,
				);
			}
		}

		let devBoardRoot = null;
		let devBoardRef = null;
		let pendingScheduledWorkflowTask = null;
		let devBoardRootHandle = null; // React root 句柄（关闭时需 unmount 清定时器，不能只 remove DOM）
		let _closeDevBoard = null; // 收起开发任务看板（跳转子会话前先收起，避免盖住）
		/** 主区接管（SPEC-board-redesign）：中栏注入看板容器 + html data 属性隐藏会话，会话子树保活 */
		function openDevBoard() {
			ensureStyle();
			if (devBoardRoot) {
				devBoardRoot.style.display = 'flex';
				document.documentElement.setAttribute('data-dsh-knj-board', '');
				return;
			}
			const column = document.querySelector('[data-pane="conversation"], [class*="centerCol"]');
			if (!column) return;
			devBoardRoot = document.createElement('div');
			devBoardRoot.setAttribute('data-dsh-knj-board-view', '');
			column.appendChild(devBoardRoot);
			document.documentElement.setAttribute('data-dsh-knj-board', '');
			_closeDevBoard = () => {
				if (!devBoardRoot && !devBoardRootHandle) return;
				// 真正卸载而不是 display:none：否则再次打开会残留上次的详情视图/翻页/滚动位置
				if (devBoardRootHandle) { devBoardRootHandle.unmount(); devBoardRootHandle = null; }
				if (devBoardRoot) { devBoardRoot.remove(); devBoardRoot = null; }
				document.documentElement.removeAttribute('data-dsh-knj-board');
			};
			devBoardRootHandle = react_dom_client.createRoot(devBoardRoot);
			devBoardRootHandle.render(react.createElement(WorkbenchView, {
				onClose: _closeDevBoard,
			}));
		}

		// 不再声明服务依赖：原 slots 仅为 knj-menu 注册所需，已全部移除；apply 内其余服务走 ctx.get 可选获取
		const inject = [];
		/** 「流程设计」入口：DOM 注入宿主侧栏的「全局面板」列表（nav[class*="panelList"]），
		 *  与「插件」「自动化任务」「上下文洞察」「记忆系统」「技能管理」同一组，不再是 root 直接子级、
		 *  贴在新会话按钮正下方。宿主 0.2.2 的 slot `sidebar.panellist` 只接受图标渲染器，且点行时会
		 *  走 layout.selectPanel(id) —— 本插件没有注册 main 面板（会 throw），故仍走 DOM 注入；
		 *  但整行克隆原生面板行（类名/结构/宽窄态全部沿用宿主），宿主换 CSS Module 哈希也免疫。 */
		let workflowEntryDisposer = null;
		const WORKFLOW_ENTRY_ATTR = 'data-dsh-knj-workflow-entry';
		const WORKFLOW_ENTRY_LABEL = '流程设计';
		const WORKFLOW_ENTRY_TITLE = '打开流程设计看板（流程运行 / 流程设计）';
		/** 入口图标（流程节点网格），size 跟随原生面板图标（展开 18 / 悬停折叠 16） */
		const workflowEntryIcon = (size) => '<svg class="knj-ico" width="' + size + '" height="' + size + '" viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg"><rect x="2.5" y="2.5" width="11" height="11" rx="2" stroke="currentColor" stroke-width="1.5" fill="none"/><path d="M6 6h.01M6 8.5h.01M6 11h.01M10 6h.01M10 8.5h.01M10 11h.01" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" fill="none"/></svg>';
		function mountWorkflowEntry() {
			if (workflowEntryDisposer) return;
			if (typeof document === 'undefined') return;
			// DOM 级幂等：已有入口则不再重复挂载
			if (document.querySelector('[' + WORKFLOW_ENTRY_ATTR + ']')) { workflowEntryDisposer = () => {}; return; }

			/** sidebar 列 → logo 行 owner（真实 UI 根），避免 [class*="sidebarCol"] 误匹配折叠 rail */
			const sidebarRoot = () => {
				const column = document.querySelector('[data-pane="sidebar"], [class*="sidebarCol"]');
				if (column === null) return undefined;
				const logoOwner = column.querySelector('[class*="logoRow"]')?.parentElement;
				return logoOwner ?? column.firstElementChild;
			};
			/** 新会话按钮：嵌套在 logo 行（当前 shell）或 root 直接子级（旧 shell） */
			const newSessionButton = (r) => {
				const nested = r.querySelector('button[class*="newSession"]');
				if (nested !== null) return nested;
				for (const child of r.children) { if (child.tagName === 'BUTTON') return child; }
				return undefined;
			};
			/** 侧栏滚动区（会话列表/工作区所在容器）：root 是 flex 列且该容器 flex:1，
			 *  它之后的兄弟会被顶到最底部——DOM 顺序即视觉顺序。 */
			const sidebarScrollRegion = (r) => {
				for (const child of r.children) {
					if (child === entry) continue;
					const cls = typeof child.className === 'string' ? child.className : '';
					if (/scrollRegion|scrollArea|sessionList|sessionScroll|workspaceList/i.test(cls)) return child;
					if (child.matches('[data-sidebar-scrollport], [data-dsh-session-list], [data-dsh-session-scroll]')) return child;
				}
				return undefined;
			};
			/** 宿主「全局面板」列表：所有插件入口都由宿主编排在这一个 nav 里
			 *  （插件 / 自动化任务 / 上下文洞察 / 记忆系统 / 技能管理 / 更多）。
			 *  类名是 CSS Module 哈希（hHd-Xa_panelList），只能按子串匹配；nav 在侧栏内唯一。 */
			const panelListNav = (r) => {
				const scope = sidebarScrollRegion(r) ?? r;
				const nav = scope.querySelector('nav[class*="panelList"], [class*="panelList"]') ?? scope.querySelector('nav');
				return nav ?? undefined;
			};
			/** 原生面板行（用于克隆）：nav 的直接子级 div[class*="panelEntry"] */
			const panelRowPrototype = (nav) => (nav === undefined ? null : nav.querySelector(':scope > div[class*="panelEntry"]'));
			/** 克隆原生面板行，只换文案/图标/点击行为：宽窄态、折叠态、hover/选中态全部跟随宿主 */
			const buildNavEntry = (nav) => {
				const proto = panelRowPrototype(nav);
				if (proto === null) return null;
				const row = proto.cloneNode(true);
				// 清掉原行的选中态（.panelEntryActive / aria-current / aria-expanded），否则本入口会像被选中
				row.className = row.className.split(/\s+/).filter((name) => name !== '' && !/panelEntryActive/.test(name)).join(' ');
				for (const el of row.querySelectorAll('[class*="panelUnpin"]')) el.remove();
				for (const el of row.querySelectorAll('[aria-current], [aria-expanded], [aria-haspopup]')) {
					el.removeAttribute('aria-current');
					el.removeAttribute('aria-expanded');
					el.removeAttribute('aria-haspopup');
				}
				row.setAttribute(WORKFLOW_ENTRY_ATTR, '');
				row.setAttribute('data-dsh-plugin', 'knj-workflow');
				row.setAttribute('data-dsh-part', 'sidebar-entry');
				const button = row.querySelector('button');
				const target = button !== null ? button : row;
				if (!(target instanceof HTMLElement)) return null;
				if (button !== null) button.setAttribute('type', 'button');
				target.setAttribute('aria-label', WORKFLOW_ENTRY_LABEL);
				target.setAttribute('title', WORKFLOW_ENTRY_TITLE);
				// 图标尺寸跟随原生行（展开 18 / 折叠宽度 16），不写死
				const protoSvg = proto.querySelector('[class*="panelGlyph"] svg');
				const iconSize = protoSvg === null ? '18' : (protoSvg.getAttribute('width') ?? '18');
				const glyph = target.querySelector('[class*="panelGlyph"]');
				if (glyph !== null) glyph.innerHTML = workflowEntryIcon(iconSize);
				else target.insertAdjacentHTML('afterbegin', workflowEntryIcon(iconSize));
				// 展开态才有标题文字；折叠 rail 只有图标（原生行为一致）
				const caption = target.querySelector('[class*="panelTitle"]');
				if (caption !== null) caption.textContent = WORKFLOW_ENTRY_LABEL;
				else if (button === null) target.insertAdjacentHTML('beforeend', '<span>' + WORKFLOW_ENTRY_LABEL + '</span>');
				target.addEventListener('click', () => openDevBoard());
				return row;
			};
			/** 兜底入口：宿主 nav 未渲染（所有插件入口都被禁用 / 早期 shell）时，回到旧落点：
			 *  顶部固定区（新会话按钮之下、会话列表之前），保证入口始终可达。 */
			const buildLegacyEntry = () => {
				const button = document.createElement('button');
				button.type = 'button';
				button.setAttribute(WORKFLOW_ENTRY_ATTR, '');
				button.setAttribute('data-dsh-plugin', 'knj-workflow');
				button.setAttribute('data-dsh-part', 'sidebar-entry');
				button.className = 'knj-newtask';
				button.setAttribute('aria-label', WORKFLOW_ENTRY_LABEL);
				button.setAttribute('title', WORKFLOW_ENTRY_TITLE);
				button.innerHTML = workflowEntryIcon(16) + '<span style="white-space:nowrap;overflow:hidden">' + WORKFLOW_ENTRY_LABEL + '</span>';
				button.addEventListener('click', () => openDevBoard());
				return button;
			};

			let entry = null; // 当前入口节点（nav 行 或 兜底按钮）
			let entryKind = null; // 'nav' | 'legacy'
			const dropEntry = () => { if (entry !== null) entry.remove(); entry = null; entryKind = null; };
			/** 取入口节点：两种形态结构不同，落点形态变化时必须重建 */
			const ensureEntry = (kind, nav) => {
				if (entry !== null && !document.body.contains(entry)) dropEntry();
				if (entryKind !== kind) dropEntry();
				if (entry === null) {
					entry = kind === 'nav' ? buildNavEntry(nav) : buildLegacyEntry();
					entryKind = entry !== null ? kind : null;
				}
				return entry;
			};
			/** 插进「全局面板」列表：排在本组原生入口之后、『更多』之前。
			 *  锚点只认结构（『更多』按钮是唯一带 aria-haspopup="menu" 的），不认文案——切语言/取消固定都不受影响。 */
			const insertNavEntry = (row, nav) => {
				const more = nav.querySelector('button[aria-haspopup="menu"]');
				let anchor = null;
				if (more !== null) {
					let node = more;
					while (node !== null && node.parentElement !== nav) node = node.parentElement;
					anchor = node;
				}
				nav.insertBefore(row, anchor);
			};
			/** 是否已落在「全局面板」列表里（nav 可能被 React 重渲染，每次重新解析，不能缓存） */
			const isInNav = (r) => {
				const nav = panelListNav(r);
				return nav !== undefined && entry !== null && entry.parentElement === nav;
			};
			/** 兜底形态：是否仍在「滚动区之前」的顶部固定区 */
			const isInTopRegion = (r, scroll) => {
				if (entry === null || entry.parentElement !== r) return false;
				if (scroll === undefined) return true;
				return (entry.compareDocumentPosition(scroll) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
			};
			/** 落位：① 宿主「全局面板」nav 内（与自动化任务/上下文洞察/记忆系统同组）；
			 *  ② nav 不可用 → 旧的顶部固定区。已落位时不动（避免与 React 重渲染抖动）。 */
			const placeEntry = (root) => {
				const nav = panelListNav(root);
				if (nav !== undefined) {
					if (entryKind === 'nav' && entry !== null && entry.parentElement !== nav) dropEntry();
					const row = ensureEntry('nav', nav);
					if (row !== null) {
						if (row.parentElement !== nav) insertNavEntry(row, nav);
						return true;
					}
				}
				const button = newSessionButton(root);
				if (button === undefined) return false;
				const scroll = sidebarScrollRegion(root);
				const fallback = ensureEntry('legacy');
				if (fallback === null) return false;
				if (isInTopRegion(root, scroll)) return true; // 已在顶部固定区：不动
				const row = button.closest('[class*="logoRow"]');
				const base = (row !== null && row.parentElement === root) ? row : button;
				let anchor;
				if (scroll !== undefined) {
					const family = Array.from(root.children).filter((el) => el !== fallback && el instanceof HTMLElement
						&& el.matches('[data-dsh-taskboard-entry], [' + WORKFLOW_ENTRY_ATTR + ']')
						&& (el.compareDocumentPosition(scroll) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0);
					anchor = family.length > 0 ? family[family.length - 1].nextElementSibling : scroll;
				} else {
					anchor = base.nextElementSibling;
				}
				root.insertBefore(fallback, anchor !== null ? anchor : null);
				return true;
			};

			let root = undefined;
			let placed = false;
			const isPlaced = (r) => isInNav(r) || isInTopRegion(r, sidebarScrollRegion(r));
			const tryPlace = () => {
				if (root !== undefined && !root.isConnected) { root = undefined; placed = false; }
				if (placed && entry !== null && document.body.contains(entry)) return;
				if (placed) placed = false;
				root = root ?? sidebarRoot();
				if (root === undefined) return;
				placed = placeEntry(root);
				if (placed) observeRoot();
			};
			// body 级观察兜底：shell 整树重建时仍能重挂
			const waitObserver = new MutationObserver(() => { tryPlace(); });
			waitObserver.observe(document.body, { childList: true, subtree: true });
			// root 级观察（含 subtree）：React 重渲染挤掉入口、或把入口挤出「全局面板」列表时同帧重插
			const rootObserver = new MutationObserver(() => {
				if (root === undefined || !root.isConnected) { placed = false; tryPlace(); return; }
				if (entry === null || !document.body.contains(entry) || !isPlaced(root)) { placed = placeEntry(root); }
			});
			/** 把 root 级观察挂到当前侧栏根上（root 被 shell 重建时由 tryPlace 重新挂） */
			function observeRoot() {
				if (root === undefined) return;
				rootObserver.disconnect();
				rootObserver.observe(root, { childList: true, subtree: true });
			}
			tryPlace();
			workflowEntryDisposer = () => { waitObserver.disconnect(); rootObserver.disconnect(); dropEntry(); workflowEntryDisposer = null; };
		}

		function apply(ctx) {
			_sessions = ctx.get('sessions') || null; // 注入 sessions 服务，供「执行记录」刷新父会话投影
			_uiWorkspace = ctx.get('uiWorkspace') || null; // 注入导航服务，供子会话「查看」跳转
			_workspaces = ctx.get('workspaces') || null; // 注入 workspaces 服务，供「新建任务」工作目录下拉
			_ctx = ctx;
			ensureStyle(); // 中央页签与模态共用样式，注册前先注入

			// 「新建任务」入口不再注册到 knj.menu.item：工作流看板头部已有「新建任务」按钮，侧边栏入口冗余（用户确认移除）。

			// 「工作流」入口改为 DOM 注入到侧栏顶部固定区（新会话按钮之下、会话列表之上），不再占用 knj-menu 折叠位。
			ctx.effect(() => { mountWorkflowEntry(); return () => { if (workflowEntryDisposer) workflowEntryDisposer(); }; }, 'dsh-knj-workflow: 工作流入口');
			ctx.effect(() => {
				const onOpenTask = (event) => {
					const taskId = event && event.detail && event.detail.taskId;
					if (typeof taskId === 'string' && taskId.trim() !== '') void openScheduledWorkflowTask(taskId);
				};
				window.addEventListener('dsh-knj-workflow:open-task', onOpenTask);
				return () => window.removeEventListener('dsh-knj-workflow:open-task', onOpenTask);
			}, 'dsh-knj-workflow: scheduler task navigation');

			// 「开发任务」已迁移到左侧工具栏入口 + 主区看板（见 工作流入口 / openDevBoard），
			// 不再注册 conversation.view 页签。
		}

		/** 「开发任务」页签：任务列表（卡片 + 分页 + 进度） */
		class SidebarTasksTab extends react.Component {
			constructor(props) {
				super(props);
				this.state = { tasks: [], error: null, detail: null, page: 1 };
			}
			componentDidMount() { this.refresh(); this._timer = setInterval(() => this.refresh(), 3000); }
			componentWillUnmount() { clearInterval(this._timer); }
			async refresh() {
				try {
					const t = await api('/tasks');
					this.setState({ tasks: t.tasks || [], error: null });
				} catch (e) { this.setState({ error: e.message }); }
			}
			stageInfo(t) {
				const steps = t.stageStates || [];
				const relevant = steps.filter((s) => s.status !== 'skipped');
				const done = relevant.filter((s) => s.status === 'done').length;
				const skipped = steps.length - relevant.length;
				if (t.status === 'success') return `已完成 · ${done}/${relevant.length} 阶段${skipped ? `（跳过 ${skipped}）` : ''}`;
				if (t.status === 'failed' || t.status === 'cancelled') return `${t.currentStage ? '失败于「' + t.currentStage + '」' : '已中断'} · ${done}/${relevant.length} 阶段`;
				if (t.status === 'waiting-human') return `待人工处理 · ${done}/${relevant.length} 阶段`;
				if (t.currentStage) return `阶段 ${Math.min(done + 1, relevant.length)}/${relevant.length} · ${t.currentStage}`;
				return `共 ${relevant.length} 个阶段`;
			}
			render() {
				const { tasks, error, detail } = this.state;
				if (detail) {
					return react.createElement(SidebarTaskDetail, {
						task: detail,
						onBack: () => this.setState({ detail: null }),
						onChanged: async () => { await this.refresh(); this.loadDetail(detail.id); },
					});
				}
				const PAGE_SIZE = 8;
				const totalPages = Math.max(1, Math.ceil(tasks.length / PAGE_SIZE));
				const page = Math.min(this.state.page, totalPages);
				const pageTasks = tasks.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);
				return react.createElement('div', { className: 'knj-sidebar-list' },
					error ? react.createElement('div', { className: 'knj-err' }, '加载失败：' + error) : null,
					react.createElement('div', { className: 'knj-row', style: { justifyContent: 'space-between', marginBottom: 14 } },
						react.createElement('div', { style: { fontSize: 13, color: 'var(--dsw-alias-label-secondary)' } }, `共 ${tasks.length} 个任务`),
						react.createElement('div', { className: 'knj-row', style: { gap: 8 } },
							react.createElement('button', { className: 'knj-btn', title: '刷新', onClick: () => this.refresh() }, icon('refresh'), '刷新'),
							react.createElement('button', { className: 'knj-btn primary', onClick: () => openNewTaskModal() }, icon('plus'), '新建任务'),
						),
					),
					tasks.length === 0
						? react.createElement('div', { className: 'knj-empty' }, '暂无任务，点击右上角「新建任务」开始')
						: pageTasks.map((t) => react.createElement('div', { key: t.id, className: 'knj-item-card' },
							react.createElement('div', { className: 'knj-item-head' },
								react.createElement('div', { className: 'knj-item-title', onClick: () => this.loadDetail(t.id) }, t.title),
								react.createElement('div', { className: 'knj-row', style: { gap: 6 } },
									statusTag(t.status),
									react.createElement('button', { className: 'knj-btn', style: { padding: '0 8px', height: 26, fontSize: 12 }, title: '删除任务', onClick: (e) => { e.stopPropagation(); this.deleteTask(t.id); } }, icon('x')),
								),
							),
							react.createElement('div', { className: 'knj-item-stage' }, this.stageInfo(t)),
							react.createElement('div', { className: 'knj-item-foot' },
								stageSpine(taskStageStates(t), { wide: true }),
								react.createElement('span', { className: 'knj-item-pct' }, `${progressPct(t)}%`),
							),
						)),
					totalPages > 1 ? react.createElement('div', { className: 'knj-pager' },
						react.createElement('button', { disabled: page <= 1, onClick: () => this.setState({ page: page - 1 }), title: '上一页' }, icon('chevron-left')),
						react.createElement('span', { className: 'pg' }, `${page} / ${totalPages}`),
						react.createElement('button', { disabled: page >= totalPages, onClick: () => this.setState({ page: page + 1 }), title: '下一页' }, icon('chevron-right')),
					) : null,
				);
			}
			async deleteTask(id) {
				if (!window.confirm('确定删除该任务？其执行记录与产物将一并删除，不可恢复。')) return;
				try {
					await api('/tasks/' + id, { method: 'DELETE' });
					toast('任务已删除');
					this.refresh();
				} catch (e) { toast(e.message); }
			}
			async loadDetail(id) {
				try { const { task } = await api('/tasks/' + id); this.setState({ detail: task }); }
				catch (e) { toast(e.message); }
			}
		}

		/** 右侧栏「工作流」tab：模板列表 + 编辑（复用 GraphEditor） */
		class SidebarWorkflowsTab extends react.Component {
			constructor(props) {
				super(props);
				this.state = { workflows: [], error: null, editing: null, page: 1 };
				this.importRef = react.createRef();
			}
			componentDidMount() { this.refresh(); }
			async refresh() {
				try {
					const w = await api('/workflows');
					this.setState({ workflows: w.workflows || [], error: null });
				} catch (e) { this.setState({ error: e.message }); }
			}
			/** 导入模板文件：解析成功后直接进入编辑器（检查后保存） */
			async onImportFile(e) {
				const input = e.target;
				const file = input.files && input.files[0];
				input.value = ''; // 清空，允许再次选择同一文件
				if (!file) return;
				try {
					const r = parseWorkflowFile(await file.text(), (this.state.workflows || []).map((w) => w.id));
					if (!r.ok) { toast('导入失败：' + r.error); return; }
					this.setState({ editing: r.wf, page: 1 });
					toast(r.conflict
						? '已导入「' + r.wf.name + '」：本地已存在同 ID 工作流，保存将覆盖（可在 ID 输入框改名）'
						: '已导入「' + r.wf.name + '」，检查后点保存');
				} catch (err) { toast('读取文件失败：' + (err && err.message ? err.message : err)); }
			}
			render() {
				const { workflows, error, editing, page } = this.state;
				const PAGE_SIZE = 8;
				const totalPages = Math.max(1, Math.ceil((workflows || []).length / PAGE_SIZE));
				const curPage = Math.min(page || 1, totalPages);
				const pageWorkflows = (workflows || []).slice((curPage - 1) * PAGE_SIZE, curPage * PAGE_SIZE);
				if (editing) {
					return react.createElement(GraphEditor, {
						workflow: editing,
						existingIds: (workflows || []).map((w) => w.id),
						onBack: () => this.setState({ editing: null }),
						onSaved: async () => { await this.refresh(); this.setState({ editing: null }); },
					});
				}
				return react.createElement('div', { className: 'knj-sidebar-list' },
					error ? react.createElement('div', { className: 'knj-err' }, '加载失败：' + error) : null,
					react.createElement('div', { className: 'knj-row', style: { justifyContent: 'space-between', marginBottom: 14 } },
						react.createElement('div', { style: { fontSize: 13, color: 'var(--dsw-alias-label-secondary)' } }, `共 ${workflows.length} 个工作流`),
						react.createElement('div', { className: 'knj-row', style: { gap: 6, marginBottom: 0 } },
							react.createElement('button', { className: 'knj-btn', title: '从 JSON 模板文件（.workflow.json）导入工作流，导入后可在编辑器中检查再保存', onClick: () => this.importRef.current && this.importRef.current.click() }, '导入'),
							react.createElement('button', { className: 'knj-btn primary', onClick: () => {
								this.setState({ editing: { id: 'wf-' + Date.now().toString(36), name: '', description: '', schemaVersion: 2, inputs: [], nodes: [{ id: 'start', type: 'start' }, { id: 'end', type: 'end' }], edges: [] } });
							} }, icon('plus'), '新建工作流'),
							react.createElement('input', { ref: this.importRef, type: 'file', accept: '.json,application/json', style: { display: 'none' }, onChange: (e) => this.onImportFile(e) }),
						),
					),
					(workflows || []).length === 0
						? react.createElement('div', { className: 'knj-empty' }, '暂无工作流，点击右上角「新建工作流」或「导入」模板文件')
						: pageWorkflows.map((w) => react.createElement('div', { key: w.id, className: 'knj-item-card knj-wf-card' },
							react.createElement('div', { className: 'knj-wf-row' },
								react.createElement('div', { className: 'knj-item-title', title: '点击进入编辑', onClick: () => this.setState({ editing: w }) }, w.name),
								react.createElement('span', { className: 'knj-wf-meta', title: w.description || w.id }, `${w.id} · ${(w.nodes || []).filter((n) => n.type === 'task').length} 个阶段${w.description ? ' · ' + w.description : ''}`),
								react.createElement('div', { className: 'row-actions' },
									react.createElement('button', { className: 'knj-kcard-mini', title: '导出该工作流为 JSON 模板文件', onClick: () => exportWorkflowFile(w) }, '导出'),
									react.createElement('button', { className: 'knj-kcard-mini', onClick: () => this.setState({ editing: w }) }, '编辑'),
									react.createElement('button', { className: 'knj-kcard-mini danger', onClick: async () => {
										if (!window.confirm('确定删除工作流「' + w.name + '」？已有任务不受影响（使用快照）。')) return;
										try { await api('/workflows/' + w.id, { method: 'DELETE' }); this.refresh(); } catch (e) { toast(e.message); }
									} }, '删除'),
								),
							),
						)),
					totalPages > 1 ? react.createElement('div', { className: 'knj-pager' },
						react.createElement('button', { disabled: curPage <= 1, onClick: () => this.setState({ page: curPage - 1 }), title: '上一页' }, icon('chevron-left')),
						react.createElement('span', { className: 'pg' }, `${curPage} / ${totalPages}`),
						react.createElement('button', { disabled: curPage >= totalPages, onClick: () => this.setState({ page: curPage + 1 }), title: '下一页' }, icon('chevron-right')),
					) : null,
				);
			}
		}

		/** 右侧栏任务详情（横向步骤条 + 重跑/继续），复用 TaskDetail 渲染逻辑 */
		class SidebarTaskDetail extends react.Component {
			constructor(props) {
				super(props);
				this.state = { results: null, rejectFeedback: '', expanded: null, fileView: null, preview: null, viewMode: 'graph', graphSel: null, graphZoom: null, fitW: null, reqOpen: false, cancelAsk: false };
			}
			componentDidMount() { this.loadResults(); this.preloadCatalog(); }
			/** 预加载 parent 的子会话目录（subagentCatalog 投影）：让「查看」点击时直接 open、无需每次 await 慢 RPC */
			async preloadCatalog() {
				const { task } = this.props;
				const sessions = getSessionsService();
				if (!sessions || !task.parentSessionId) return;
				try { await refreshSubagentCatalog(sessions, task.parentSessionId); } catch {}
			}
			async loadResults() {
				try {
					const r = await api('/tasks/' + this.props.task.id + '/results');
					this.setState({ results: r.results });
				} catch { this.setState({ results: null }); }
			}
			/** 刷新详情：重新拉产物 + 让父级重取任务数据 */
			async refresh() {
				await this.loadResults();
				if (this.props.onChanged) this.props.onChanged();
			}
			/** 某节点的产物（results.json 里按节点 id 存；展开时若缺失会从 stage 文件补，见 toggle） */
			resultFor(stageId) {
				const results = this.state.results;
				if (!results || typeof results !== 'object') return null;
				return results[stageId] ?? null;
			}
			async toggle(stageId) {
				const willExpand = this.state.expanded !== stageId;
				this.setState((s) => ({ expanded: willExpand ? stageId : null }));
				// 展开时补产物：results.json 可能为空（任务中断/未 finalize），
				// 但每节点完成时 checkpoint 会实时落盘 stages/<id>.json——从那里补。
				if (!willExpand) return;
				if (this.resultFor(stageId) != null) return;
				try {
					const r = await api('/tasks/' + this.props.task.id + '/stages/' + stageId);
					if (r && r.data != null && typeof r.data === 'object') {
						this.setState((s) => ({ results: { ...(s.results || {}), [stageId]: r.data } }));
					}
				} catch { /* stage 文件也没有则保持无产物 */ }
			}
			duration(s) {
				if (!s.startedAt || !s.finishedAt) return '';
				const ms = new Date(s.finishedAt) - new Date(s.startedAt);
				if (ms < 0) return '';
				const sec = Math.round(ms / 1000);
				if (sec < 60) return `${sec}s`;
				const m = Math.floor(sec / 60), r = sec % 60;
				return `${m}m${r}s`;
			}
			/** 单独补拉某阶段产物（stage 文件兜底；结果并入 state.results 触发重渲） */
			async loadStageResult(stageId) {
				if (this.resultFor(stageId) != null) return;
				try {
					const r = await api('/tasks/' + this.props.task.id + '/stages/' + stageId);
					if (r && r.data != null && typeof r.data === 'object') {
						this.setState((s) => ({ results: { ...(s.results || {}), [stageId]: r.data } }));
					}
				} catch { /* 无产物文件则保持空 */ }
			}
			/** 选中运行图节点时的详情（与 renderNodeCard 展开内容同源；data 来自 task/stageStates/懒加载产物） */
			renderGraphDetail() {
				const { task } = this.props;
				const sel = this.state.graphSel;
				const stages = task.stageStates || [];
				const derived = knjDeriveRunStates(task);
				const st = RUN_STATUS[derived[sel] || 'pending'];
				const stage = stages.find((x) => x.id === sel) || null;
				const node = (task.workflowSnapshot?.nodes || []).find((n) => n.id === sel);
				const result = this.resultFor(sel);
				const meta = st;
				const body = [];
				if (stage && stage.status === 'failed') {
					body.push(react.createElement('div', { key: 'e', style: { ...detailErr(), marginBottom: 8 } }, stage.error || '节点执行失败'));
					body.push(react.createElement('button', { key: 'rr', className: 'knj-btn danger', style: { marginRight: 'auto' }, onClick: () => this.rerunStage(sel) }, '重跑该阶段'));
				} else if (stage && stage.status === 'running') {
					/* 无 spinner：只用一行等宽文字说明当前状态（静止界面） */
					body.push(react.createElement('div', { key: 'r1', className: 'knj-node-sub' }, '子代理执行中 · 产物完成后显示在此'));
				} else if (sel && derived[sel] === 'waiting') {
					const routes = humanRoutes(node);
					body.push(react.createElement('div', { key: 'w1', style: { fontSize: 12, color: 'var(--dsw-alias-label-secondary)', lineHeight: 1.7 } },
						'任务正等待人工审批。去向：', routes.map((r) => `${r.label} → ${r.to}`).join('　／　'), '。请在上方审批卡查看待审产物并作出选择。'));
				} else if (result && typeof result === 'object') {
					body.push(react.createElement('div', { key: 'f1', className: 'knj-node-sec' }, '产物（输出字段）'), this.renderResultFields(result), this.renderFiles(sel, result));
					if ((stage?.sessionIds || []).length) body.push(this.renderSessionsRow(stage));
				} else if (stage && stage.status === 'done') {
					body.push(react.createElement('div', { key: 'l1', style: { fontSize: 12, color: 'var(--dsw-alias-label-tertiary)' } }, '节点已完成（产物为空或暂未取到）。'));
					if ((stage?.sessionIds || []).length) body.push(this.renderSessionsRow(stage));
				} else if (derived[sel] === 'skipped') {
					body.push(react.createElement('div', { key: 's1', style: { fontSize: 12, color: 'var(--dsw-alias-label-secondary)' } }, '该分支未被实际执行（网关未走到此路径），节点已标记为跳过。'));
				} else if (node && (node.type === 'start' || node.type === 'end' || node.type === 'gateway-xor' || node.type === 'gateway-and')) {
					body.push(react.createElement('div', { key: 'n1', style: { fontSize: 12, color: 'var(--dsw-alias-label-secondary)' } }, node.type === 'end' ? '流程结束节点。' : node.type === 'start' ? '流程开始节点。' : '网关/人工类节点不产生独立产物，仅标记执行路径已通过。'));
				} else {
					body.push(react.createElement('div', { key: 'p1', style: { fontSize: 12, color: 'var(--dsw-alias-label-tertiary)' } }, '待执行：流程尚未运行到该节点。'));
				}
				return react.createElement('div', { style: { border: '1px solid var(--knj-hair)', borderRadius: 4, overflow: 'hidden', marginTop: 8, background: 'var(--dsw-alias-bg-base)' } },
					react.createElement('div', { className: 'knj-detail-head' },
						react.createElement('i', { className: 'lamp', style: { background: meta.color } }),
						react.createElement('span', { className: 'knj-mono' }, `${sel} · ${meta.label}`),
						react.createElement('button', { className: 'knj-iconbtn', style: { marginLeft: 'auto' }, title: '关闭', 'aria-label': '关闭', onClick: () => this.setState({ graphSel: null }) }, icon('x')),
					),
					react.createElement('div', { style: { padding: '10px 12px', fontSize: 12 } }, body));
			}
			renderSessionsRow(stage) {
				return react.createElement('div', { key: 'sess', className: 'knj-node-sec' },
					'执行记录（子会话）',
					(stage.sessionIds || []).map((sid) => react.createElement('div', { key: sid, className: 'knj-row', style: { marginTop: 6, gap: 8 } },
						react.createElement('code', { style: { fontSize: 11, color: 'var(--dsw-alias-label-secondary)', flex: 1, wordBreak: 'break-all' } }, sid),
						react.createElement('button', { className: 'knj-btn', style: { flexShrink: 0 }, title: '跳转到该子代理会话查看完整执行细节', onClick: () => this.viewSubagent(sid) }, '查看会话'),
					)));
			}
			/** 运行图空白区域按住拖动：平移滚动视口，不改变节点坐标或流程布局。 */
			startRunCanvasPan(e) {
				if (e.button !== 0 || !this._runCanvasEl) return;
				this._runPan = { x: e.clientX, y: e.clientY, left: this._runCanvasEl.scrollLeft, top: this._runCanvasEl.scrollTop };
				this._runPanMoved = false;
				this._runCanvasEl.style.cursor = 'grabbing';
				e.preventDefault();
			}
			moveRunCanvasPan(e) {
				if (!this._runPan || !this._runCanvasEl) return;
				const dx = e.clientX - this._runPan.x, dy = e.clientY - this._runPan.y;
				if (Math.abs(dx) > 2 || Math.abs(dy) > 2) this._runPanMoved = true;
				this._runCanvasEl.scrollLeft = this._runPan.left - dx;
				this._runCanvasEl.scrollTop = this._runPan.top - dy;
			}
			endRunCanvasPan() {
				if (!this._runPan) return;
				this._runPan = null;
				if (this._runCanvasEl) this._runCanvasEl.style.cursor = 'grab';
			}
			/** 运行效果图画布：workflowSnapshot 拓扑 + 推导状态 → SVG（全 inline style，样式语言与 V2 设计稿一致） */
			renderRunCanvas() {
				const { task } = this.props;
				const wf = task?.workflowSnapshot;
				const nodes = Array.isArray(wf?.nodes) ? wf.nodes : [];
				if (!nodes.length) return null;
				const derived = knjDeriveRunStates(task);
				const byId = new Map(nodes.map((n) => [n.id, n]));
				const edges = Array.isArray(wf?.edges) ? wf.edges : [];
				// 画布几何
				const xs = nodes.map((n) => n.x || 0), ys = nodes.map((n) => n.y || 0);
				const W = Math.max(720, ...xs) + 120, H = Math.max(300, ...ys) + 90;
				const wrapW = this.state.fitW || 780;
				const fit = Math.max(0.6, Math.min((wrapW - 20) / W, 400 / H, 1));
				const zoom = this.state.graphZoom == null ? fit : this.state.graphZoom;
				const pct = Math.round(zoom * 100);
				const tool = (label, title, onClick, active) => react.createElement('button', { className: 'knj-iconbtn' + (active ? ' on' : ''), onClick, title, 'aria-label': title || label }, label);
				const halfW = (t) => (t === 'gateway-xor' || t === 'gateway-and' || t === 'start' || t === 'end') ? 30 : 60;
				/* 类型只用形状 + 中性描边区分；颜色交给状态（左缘条），画布不做彩色分类 */
				const nodeColor = (n) => ({ task: '#7c838b', human: '#9a7429', 'gateway-xor': '#5f7385', 'gateway-and': '#5f7385', start: '#a8adb4', end: '#a8adb4' }[n.type] || '#7c838b');
				const statusOf = (n) => derived[n.id] || 'pending';
				// 连线集合：edges + human routes
				const lines = [];
				for (const e of edges) if (e?.from && e?.to && byId.has(e.from) && byId.has(e.to)) lines.push({ from: e.from, to: e.to, label: e.when ? `${e.when.field} ${e.when.op} ${JSON.stringify(e.when.value)}` : e.default ? 'default' : null, color: '#7c838b', dashed: false, faint: false });
				for (const n of nodes) {
					if (n.type !== 'human') continue;
					humanRoutes(n).forEach((r, i) => { if (r?.to && byId.has(r.to)) lines.push({ from: n.id, to: r.to, label: r.label || '去向', color: routeColor(r), dashed: true, faint: false }); });
				}
				const svgKids = [
					react.createElement('defs', { key: 'd' },
						[['a', '#7c838b'], ['g', LAMP_HEX.ok], ['r', LAMP_HEX.err], ['b', LAMP_HEX.run], ['w', LAMP_HEX.warn]].map(([k, c]) => react.createElement('marker', { key: k, id: 'knj-rg-' + k, viewBox: '0 0 12 7', refX: 11, refY: 3.5, markerWidth: 12, orient: 'auto' }, react.createElement('path', { d: 'M0 0L12 3.5L0 7z', fill: c })))),
					...lines.map((ln, i) => {
						const f = byId.get(ln.from), t = byId.get(ln.to);
						const incoming = incomingPortSlot(wf, ln.to, ln.from);
						const { sx, sy, tx, ty } = flowPorts(f, t, incoming.slot, incoming.count);
						const route = routeEdge(sx, sy, tx, ty, flowObstacles(nodes, ln.from, ln.to), 13);
						const mx = route.midX, my = route.midY;
						const d = route.d;
						const key = 'e' + i;
						const stroke = ln.faint ? '#c3cad4' : ln.color;
						const kids = [react.createElement('path', { key: key + 'p', d, fill: 'none', stroke, strokeWidth: ln.faint ? 1.4 : 1.7, strokeDasharray: ln.dashed ? '5 4' : undefined, opacity: ln.faint ? 0.5 : 1 }),
							react.createElement('path', { key: key + 'a', d: arrowShape(route.ax, route.ay, route.dx, route.dy, 13, 8), fill: stroke, opacity: ln.faint ? 0.5 : 1 })];
						if (ln.label) {
							const shown = ln.label.length > 16 ? ln.label.slice(0, 16) + '…' : ln.label;
							const bw = Math.round(shown.length * 5.6) + 8;
							kids.push(react.createElement('rect', { key: key + 'b', x: mx - bw / 2, y: my - 9, width: bw, height: 17, rx: 2, fill: 'var(--dsw-alias-bg-base)', stroke: 'var(--knj-hair)', strokeWidth: 1 }),
								react.createElement('text', { key: key + 't', x: mx, y: my + 3.5, fontSize: 10, textAnchor: 'middle', fill: 'var(--knj-ink-2)', style: { userSelect: 'none' } }, shown));
						}
						return react.createElement('g', { key }, kids);
					}),
					...nodes.map((n) => this.runSvgNode(n, statusOf(n), nodeColor(n), zoom)),
				];
				return react.createElement('div', { style: { marginTop: 8 } },
					react.createElement('div', { className: 'knj-toolbar' },
								tool(icon('maximize'), '按画布适配视图', () => this.setState({ graphZoom: null }), this.state.graphZoom == null),
								tool(icon('minus'), '缩小', () => this.setState((s) => ({ graphZoom: Math.max(0.3, (s.graphZoom == null ? fit : s.graphZoom) / 1.2) }))),
							react.createElement('button', { className: 'knj-toolbar-pct knj-mono', title: '实际大小（点击切到 100%）', onClick: () => this.setState({ graphZoom: 1 }) }, `${pct}%`),
								tool(icon('plus'), '放大', () => this.setState((s) => ({ graphZoom: Math.min(2.5, (s.graphZoom == null ? fit : s.graphZoom) * 1.2) }))),
							react.createElement('span', { className: 'knj-toolbar-meta' }, '点击节点看详情'),
					),
					react.createElement('div', { ref: (el) => { this._runCanvasEl = el; if (el && this.state.fitW == null) { const w = el.clientWidth; if (w > 200) this.setState({ fitW: w }); } }, style: { border: '1px solid var(--knj-hair)', borderRadius: 4, overflow: 'auto', background: 'var(--dsw-alias-bg-base)', minHeight: 300, maxHeight: '56vh', position: 'relative', cursor: 'grab', userSelect: 'none' }, onMouseDown: (e) => this.startRunCanvasPan(e), onMouseMove: (e) => this.moveRunCanvasPan(e), onMouseUp: () => this.endRunCanvasPan(), onMouseLeave: () => this.endRunCanvasPan(), onWheel: (e) => { e.preventDefault(); this.setState((s) => ({ graphZoom: Math.max(0.3, Math.min(2.5, (s.graphZoom == null ? fit : s.graphZoom) * (e.deltaY < 0 ? 1.1 : 0.9))) })); } },
						react.createElement('div', { onClick: () => { if (!this._runPanMoved) this.setState({ graphSel: null }); this._runPanMoved = false; } },
							react.createElement('svg', { width: Math.round(W * zoom), height: Math.round(H * zoom), viewBox: `0 0 ${W} ${H}`, preserveAspectRatio: 'xMinYMin meet', style: { display: 'block', background: 'var(--dsw-alias-bg-base)' } }, svgKids),
						),
					),
					this.state.graphSel ? this.renderGraphDetail() : null,
				);
			}
			/** 单个节点 SVG：形状分类型，颜色只表达状态（左缘 3px 状态条 + 6px 方灯） */
			runSvgNode(n, status, typeColor, zoom) {
				const sel = this.state.graphSel === n.id;
				const meta = RUN_STATUS[status];
				const c = meta.color;
				const isSkipped = status === 'skipped';
				const dim = isSkipped ? 0.55 : 1;
				const kids = [];
				const w = 120, hh = 44;
				if (n.type === 'gateway-xor' || n.type === 'gateway-and') {
					const h = 26;
					kids.push(react.createElement('polygon', { key: 'b', points: `${n.x},${n.y - h} ${n.x + h},${n.y} ${n.x},${n.y + h} ${n.x - h},${n.y}`, fill: 'var(--dsw-alias-bg-base)', stroke: isSkipped ? '#b6bdc7' : (status === 'pending' ? typeColor : c), strokeWidth: 1.2, strokeDasharray: isSkipped ? '4 3' : undefined, opacity: dim }));
					kids.push(react.createElement('path', { key: 'g', d: n.type === 'gateway-and' ? `M ${n.x - 8} ${n.y} h16` : `M ${n.x - 8} ${n.y - 8} h16 M ${n.x - 8} ${n.y + 8} h16`, stroke: isSkipped ? '#b6bdc7' : c, strokeWidth: 1.3, opacity: dim }));
					kids.push(react.createElement('text', { key: 't', x: n.x, y: n.y - h - 8, fontSize: 10, textAnchor: 'middle', fill: 'var(--dsw-alias-label-tertiary)', style: { userSelect: 'none' } }, (n.title || n.id).length > 9 ? (n.title || n.id).slice(0, 9) + '…' : (n.title || n.id)));
				} else if (n.type === 'start' || n.type === 'end') {
					/* 终结符保留胶囊形状（流程图惯例），其余圆角一律 4 */
					kids.push(react.createElement('rect', { key: 'b', x: n.x - 30, y: n.y - 16, width: 60, height: 32, rx: 16, fill: 'var(--dsw-alias-bg-base)', stroke: isSkipped ? '#b6bdc7' : (status === 'pending' ? typeColor : c), strokeWidth: 1.2, strokeDasharray: isSkipped ? '4 3' : undefined, opacity: dim }));
					kids.push(react.createElement('text', { key: 't', x: n.x, y: n.y + 4, fontSize: 11, textAnchor: 'middle', fill: 'var(--dsw-alias-label-secondary)' }, n.type === 'start' ? '开始' : '结束'));
				} else {
					kids.push(react.createElement('rect', { key: 'b', x: n.x - w / 2, y: n.y - hh / 2, width: w, height: hh, rx: 4, fill: 'var(--dsw-alias-bg-base)', stroke: isSkipped ? '#b6bdc7' : (status === 'pending' ? typeColor : c), strokeWidth: status === 'running' ? 1.6 : 1.1, strokeDasharray: isSkipped ? '4 3' : undefined, opacity: dim }));
					kids.push(react.createElement('rect', { key: 'bar', x: n.x - w / 2, y: n.y - hh / 2, width: 3, height: hh, rx: 1.5, fill: isSkipped ? '#c9ced4' : c, opacity: dim }));
					kids.push(react.createElement('rect', { key: 'lamp', x: n.x - w / 2 + 12, y: n.y - 15, width: 6, height: 6, rx: 1, fill: isSkipped ? '#c9ced4' : c, opacity: dim }));
					kids.push(react.createElement('text', { key: 'tt', x: n.x - w / 2 + 24, y: n.y - 5, fontSize: 12, fontWeight: 500, textAnchor: 'start', fill: 'var(--dsw-alias-label-primary)', style: { userSelect: 'none' } }, (n.title || n.id).length > 10 ? (n.title || n.id).slice(0, 10) + '…' : (n.title || n.id)));
					const sub = status === 'waiting' ? '等人工' : meta.label;
					kids.push(react.createElement('text', { key: 'sb', x: n.x - w / 2 + 24, y: n.y + 11, fontSize: 10, textAnchor: 'start', fill: 'var(--dsw-alias-label-tertiary)', style: { userSelect: 'none' } }, sub));
				}
				const isSel = sel;
				const hit = react.createElement('rect', { x: n.x - 70, y: n.y - 38, width: 140, height: 76, rx: 4, fill: 'transparent', onClick: (e) => { e.stopPropagation(); this.setState({ graphSel: n.id }); const stage = (this.props.task.stageStates || []).find((x) => x.id === n.id); if (stage && stage.status === 'done' && this.resultFor(n.id) == null) this.loadStageResult(n.id); }, style: { cursor: 'pointer' } });
				const title = `${n.title || n.id} · ${meta.label}`;
				return react.createElement('g', { key: n.id, opacity: isSkipped ? 0.65 : 1, onMouseDown: (e) => e.stopPropagation() },
					react.createElement('title', null, title),
					hit,
					...kids,
					isSel ? react.createElement('rect', { key: 'hal', x: n.x - w / 2 - 3, y: n.y - hh / 2 - 3, width: w + 6, height: hh + 6, rx: 6, fill: 'none', stroke: 'var(--dsw-alias-label-primary)', strokeWidth: 1.4 }) : null,
				);
			}
			/** 流程节点卡片：状态圆点 + 标题 + 耗时，点击展开产物与执行记录（整合，不再平铺三个区块） */
			renderNodeCard(s, i) {
				const meta = STAGE_META[s.status] || STAGE_META.pending;
				const isRunning = s.status === 'running';
				const dur = this.duration(s);
				const result = this.resultFor(s.id);
				const sessionIds = s.sessionIds || [];
				const expanded = this.state.expanded === s.id;
				// 展开条件放宽：done/failed 节点必有产物（可能在 results 里或 stage 文件里），点了再异步补数据
				const hasDetail = result != null || sessionIds.length > 0 || s.error || s.status === 'done' || s.status === 'failed';
				const statusIcon = s.status === 'done' ? icon('check')
					: isRunning ? icon('refresh')
					: s.status === 'failed' ? icon('x')
					: null;
				return react.createElement('div', { key: s.id, className: 'knj-node-card' + (isRunning ? ' running' : s.status === 'done' ? ' done' : s.status === 'pending' ? ' pending' : s.status === 'failed' ? ' failed' : s.status === 'skipped' ? ' skipped' : '') },
					react.createElement('div', { className: 'knj-node-head', onClick: () => hasDetail && this.toggle(s.id) },
						react.createElement('span', { className: 'knj-node-idx' }, String(i + 1).padStart(2, '0')),
						react.createElement('i', { className: 'lamp', style: { background: meta.color } }),
						react.createElement('div', { style: { flex: 1, minWidth: 0 } },
							react.createElement('div', { className: 'knj-node-title' }, s.title),
							react.createElement('div', { className: 'knj-node-sub' }, dur ? `${meta.label} · ${dur}` : meta.label),
						),
						statusIcon ? react.createElement('span', { className: 'knj-node-mark' }, statusIcon) : null,
						s.status === 'failed'
							? react.createElement('button', { className: 'knj-btn danger', style: { flexShrink: 0 }, onClick: (e) => { e.stopPropagation(); this.rerunStage(s.id); } }, '重跑')
							: null,
						hasDetail ? react.createElement('span', { style: { flexShrink: 0, color: 'var(--knj-ink-3)', display: 'inline-flex' } }, icon(expanded ? 'chevron-down' : 'chevron-right')) : null,
					),
					expanded ? react.createElement('div', { className: 'knj-node-body' },
						s.error ? react.createElement('div', { style: { fontSize: 11, color: 'var(--dsw-alias-state-error-primary)', wordBreak: 'break-all' } }, s.error) : null,
						result != null ? react.createElement('div', null,
							react.createElement('div', { className: 'knj-node-sec' }, '产物（输出字段）'),
							this.renderResultFields(result),
							this.renderFiles(s.id, result),
						) : null,
						this.state.fileView && this.state.fileView.stageId === s.id ? react.createElement('div', null,
							react.createElement('div', { className: 'knj-node-sec', style: { display: 'flex', alignItems: 'center', gap: 8 } },
								react.createElement('span', null, '文件内容'),
								react.createElement('span', { style: { fontWeight: 400, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, this.state.fileView.path),
							),
							react.createElement('pre', { style: { maxHeight: 320 } }, this.state.fileView.content),
						) : null,
						sessionIds.length > 0 ? react.createElement('div', null,
							react.createElement('div', { className: 'knj-node-sec' }, '执行记录（子会话）'),
							sessionIds.map((sid) => react.createElement('div', { key: sid, className: 'knj-row', style: { marginTop: 6, gap: 8 } },
								react.createElement('code', { style: { fontSize: 11, color: 'var(--dsw-alias-label-secondary)', flex: 1, wordBreak: 'break-all' } }, sid),
								react.createElement('button', { className: 'knj-btn', style: { flexShrink: 0 }, title: '跳转到该子代理会话查看完整执行细节', onClick: () => this.viewSubagent(sid) }, '查看会话'),
							)),
						) : null,
					) : null,
				);
			}
			/** 节点输出按字段展示：字段名（灰底标签）+ 值（缩进 + 左边框竖线），对象/数组折叠为 JSON */
			renderResultFields(result) {
				if (result && typeof result === 'object' && !Array.isArray(result)) {
					const keys = Object.keys(result);
					if (keys.length === 0) return react.createElement('pre', { style: { fontSize: 11 } }, '{}');
					const labelStyle = { display: 'inline-block', background: 'var(--dsw-alias-markdown-inline-code)', padding: '1px 8px', borderRadius: 4, fontSize: 11, fontWeight: 600, fontFamily: 'monospace', color: 'var(--dsw-alias-label-secondary)' };
					const valueStyle = { fontSize: 12, color: 'var(--dsw-alias-label-primary)', wordBreak: 'break-all', whiteSpace: 'pre-wrap', marginTop: 4, paddingLeft: 10, borderLeft: '2px solid var(--dsw-alias-border-l2, #e2e6ec)' };
					return react.createElement('div', { style: { display: 'flex', flexDirection: 'column', gap: 10 } },
						keys.map((k) => {
							const v = result[k];
							const simple = v == null || typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean';
							return react.createElement('div', { key: k },
								react.createElement('div', { style: labelStyle }, k),
								simple
									? react.createElement('div', { style: valueStyle }, v == null ? String(v) : String(v))
									: react.createElement('pre', { style: { ...valueStyle, fontSize: 11, maxHeight: 160, overflow: 'auto', background: 'var(--dsw-alias-bg-layer-2)', padding: 6, borderRadius: 4, marginLeft: 10, borderLeft: '2px solid var(--dsw-alias-border-l2, #e2e6ec)' } }, JSON.stringify(v, null, 2)),
							);
						}),
					);
				}
				// 数组/标量等非对象结果：保持 JSON 展示
				return react.createElement('pre', { style: { fontSize: 11 } }, JSON.stringify(result, null, 2));
			}
			/** 从产物里识别文件路径并渲染为可点击的「查看文件」列表 */
			renderFiles(stageId, result) {
				const files = [...collectFiles(result)];
				if (!files.length) return null;
				return react.createElement('div', null,
					react.createElement('div', { className: 'knj-node-sec' }, '文件（产物路径）'),
					files.map((f) => react.createElement('div', { key: f, className: 'knj-row', style: { marginTop: 6, gap: 8 } },
						react.createElement('span', { style: { fontSize: 12, color: 'var(--dsw-alias-label-secondary)', flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }, title: f }, f),
						react.createElement('button', { className: 'knj-btn', style: { flexShrink: 0, borderColor: 'var(--dsw-alias-link)', color: 'var(--dsw-alias-link)' }, title: '读取并查看该文件内容', onClick: () => this.viewFile(stageId, f) }, '查看文件'),
					)),
				);
			}
			/** 读取并展示任务工作目录下的文件内容（相对 cwd 解析，Host 端限制在 cwd 内） */
			async viewFile(stageId, path) {
				const { task } = this.props;
				try {
					const r = await api('/tasks/' + task.id + '/file?path=' + encodeURIComponent(path));
					this.setState({ fileView: { stageId, path: r.path, content: r.content } });
				} catch (e) { toast('读取失败：' + e.message); }
			}
			/** 优先用 dsh-better-sidebar（若已安装）在右侧栏打开文件预览；成功返回 true，未安装则返回 false（调用方回退内嵌预览）。
			 *  path 支持三种形态：相对 cwd 路径（docs/x.md）、${cwd}/... 前缀、盘符绝对路径（若在 cwd 内）。
			 *  打开的是 better-sidebar 内置 editor tab（按 path 去重）：md/图片/HTML/PDF/代码由其现成渲染，
			 *  content open 会自动展开右栏；同步调用，无 await 挂起风险。 */
			tryOpenSidebar(path, label) {
				const { task } = this.props;
				if (!path || !String(path).trim()) return false;
				const bs = _ctx && _ctx.get ? _ctx.get('betterSidebar') : null;
				if (!bs || typeof bs.openTab !== 'function') return false;
				let rel = String(path).trim();
				rel = rel.replace(/^\$\{cwd\}(\/|\\)?/, '');
				const cwd = task && task.cwd ? String(task.cwd).replace(/\\/g, '/') : null;
				if (cwd && /^[A-Za-z]:/.test(rel)) {
					const relNorm = rel.replace(/\\/g, '/');
					if (relNorm.toLowerCase().startsWith(cwd.toLowerCase())) rel = relNorm.slice(cwd.length).replace(/^\/+/, '');
				}
				const abs = cwd ? `${cwd}/${rel}` : rel;
				try {
					bs.openTab({ type: 'editor', path: abs, title: label || String(abs).split(/[\\/]/).pop() });
					return true;
				} catch (e) { return false; }
			}
			/** 审批预览：打开一个文件/目录（scope 用于渲染在审批卡内）。文件按类型渲染，目录列条目可逐级点开。
			 *  path 支持三种形态：相对 cwd 路径（docs/x.md）、${cwd}/... 前缀、盘符绝对路径（若在 cwd 内）。 */
			async openPreview(path, label, scope = 'human') {
				const { task } = this.props;
				if (!path || !String(path).trim()) { toast('路径为空'); return; }
				let rel = String(path).trim();
				// ${cwd} → 相对路径（Host 端以 task.cwd 为根解析）
				rel = rel.replace(/^\$\{cwd\}(\/|\\)?/, '');
				// 绝对盘符路径且在 cwd 内 → 手工转相对（浏览器端无 node:path）
				const cwd = task && task.cwd ? String(task.cwd).replace(/\\/g, '/') : null;
				if (cwd && /^[A-Za-z]:/.test(rel)) {
					const relNorm = rel.replace(/\\/g, '/');
					if (relNorm.toLowerCase().startsWith(cwd.toLowerCase())) {
						rel = relNorm.slice(cwd.length).replace(/^\/+/, '');
					}
				}
				try {
					const r = await api('/tasks/' + task.id + '/file?path=' + encodeURIComponent(rel));
					this.setState({ preview: { scope, path: r.path, isDir: !!r.isDir, entries: r.entries || null, content: r.content ?? null, meta: r.meta || null, tooLarge: !!r.tooLarge, label: label || path } });
				} catch (e) { toast('打开失败：' + e.message); }
			}
			/** 简易 markdown 渲染（标题/列表/代码块/引用/加粗/链接；无 XSS 风险：只转义后套结构，不注入 HTML 事件） */
			renderMarkdown(text) {
				const lines = String(text || '').split(/\r?\n/);
				const out = [];
				let inCode = false, codeBuf = [];
				const pushCode = () => {
					if (codeBuf.length) { out.push(react.createElement('pre', { key: 'c' + out.length, style: { background: 'var(--dsw-alias-bg-layer-2)', padding: 8, borderRadius: 6, fontSize: 12, overflow: 'auto', maxHeight: 300, margin: '4px 0' } }, codeBuf.join('\n'))); codeBuf = []; }
				};
				for (const raw of lines) {
					const line = raw.replace(/\s+$/, '');
					if (line.startsWith('```')) {
						if (inCode) { pushCode(); inCode = false; }
						else inCode = true;
						continue;
					}
					if (inCode) { codeBuf.push(line); continue; }
					const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
					const inline = (s) => s
						.replace(/`([^`]+)`/g, (m, c) => `<code>${esc(c)}</code>`)
						.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
						.replace(/\[([^\]]+)\]\(([^)]+)\)/g, '<a href="$2" target="_blank" rel="noreferrer">$1</a>');
					const style = { fontSize: 13, lineHeight: 1.7, color: 'var(--dsw-alias-label-primary)', margin: '2px 0', wordBreak: 'break-word' };
					if (/^#{1,4}\s/.test(line)) {
						const lv = line.match(/^#+/)[0].length;
						out.push(react.createElement('div', { key: 'h' + out.length, style: { ...style, fontWeight: 600, fontSize: lv === 1 ? 15 : 14, marginTop: lv === 1 ? 6 : 4 } }, react.createElement('span', { dangerouslySetInnerHTML: { __html: inline(line.replace(/^#+\s*/, '')) } })));
					} else if (/^\s*[-*]\s+/.test(line)) {
						out.push(react.createElement('div', { key: 'li' + out.length, style: { ...style, paddingLeft: 14 } }, '• ' + react.createElement('span', { dangerouslySetInnerHTML: { __html: inline(line.replace(/^\s*[-*]\s+/, '')) } })));
					} else if (/^\s*\d+\.\s+/.test(line)) {
						out.push(react.createElement('div', { key: 'li' + out.length, style: { ...style, paddingLeft: 14 } }, react.createElement('span', { dangerouslySetInnerHTML: { __html: inline(line.replace(/^\s*\d+\.\s+/, '')) } })));
					} else if (/^>/.test(line)) {
						out.push(react.createElement('div', { key: 'q' + out.length, style: { ...style, borderLeft: '3px solid var(--dsw-alias-border-l2)', paddingLeft: 8, color: 'var(--dsw-alias-label-secondary)' } }, react.createElement('span', { dangerouslySetInnerHTML: { __html: inline(line.replace(/^>\s?/, '')) } })));
					} else if (!line.trim()) {
						out.push(react.createElement('div', { key: 's' + out.length, style: { height: 6 } }));
					} else {
						out.push(react.createElement('div', { key: 'p' + out.length, style }, react.createElement('span', { dangerouslySetInnerHTML: { __html: inline(line) } })));
					}
				}
				pushCode();
				return react.createElement('div', { style: { maxHeight: 320, overflow: 'auto' } }, out);
			}
			/** 文件类型标签（等宽两三个字母，不用 emoji） */
			fileIcon(ext, isDir) {
				if (isDir) return 'DIR';
				if (!ext) return 'FILE';
				const m = { md: 'MD', json: 'JSON', yml: 'YML', yaml: 'YML', txt: 'TXT', html: 'HTML', png: 'IMG', jpg: 'IMG', jpeg: 'IMG', pdf: 'PDF', ts: 'TS', js: 'JS' };
				return m[ext] || ext.toUpperCase().slice(0, 4);
			}
			/** 审批预览面板：目录列表 / md 渲染 / 文本 / 大文件元信息 */
			renderPreviewPanel(pv) {
				const close = react.createElement('button', { className: 'knj-btn', style: { alignSelf: 'flex-start', marginTop: 8 }, onClick: () => this.setState({ preview: null }) }, '关闭预览');
				if (pv.isDir) {
					const sorted = [...(pv.entries || [])].sort((a, b) => (a.isDir === b.isDir ? 0 : a.isDir ? -1 : 1));
					return react.createElement('div', null,
						react.createElement('div', { className: 'knj-node-sec' }, `目录：${pv.path}`),
						sorted.map((e) => react.createElement('div', { key: e.path, className: 'knj-row', style: { marginTop: 4, gap: 8 } },
							react.createElement('span', { style: { fontSize: 12, color: 'var(--dsw-alias-label-secondary)', flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }, title: e.path },
								`${this.fileIcon(e.ext, e.isDir)} ${e.name}${e.isDir ? '/' : e.ext === 'md' || e.ext === 'json' || e.ext === 'txt' ? '' : e.size ? ` (${e.size}B)` : ''}`),
							react.createElement('button', { className: 'knj-btn', style: { flexShrink: 0, borderColor: 'var(--dsw-alias-link)', color: 'var(--dsw-alias-link)' }, onClick: () => { if (e.isDir || !this.tryOpenSidebar(e.path, e.name)) this.openPreview(e.path, e.name); } }, e.isDir ? '进入' : '查看'),
						)),
						close,
					);
				}
				if (pv.tooLarge) {
					return react.createElement('div', null,
						react.createElement('div', { className: 'knj-node-sec' }, `文件：${pv.path}`),
						react.createElement('div', { style: { fontSize: 12, color: 'var(--dsw-alias-label-secondary)', marginTop: 4 } }, `${pv.meta?.name || pv.path} · ${pv.meta?.size || ''}B · 超过 200KB 预览上限，请在工作区打开`),
						close,
					);
				}
				if (pv.content == null) return null;
				const ext = String(pv.path || '').split('.').pop().toLowerCase();
				const isMd = ext === 'md' || ext === 'markdown';
				return react.createElement('div', null,
					react.createElement('div', { className: 'knj-node-sec', style: { display: 'flex', alignItems: 'center', gap: 8 } },
						react.createElement('span', null, isMd ? 'Markdown 预览' : '文件内容'),
						react.createElement('span', { style: { fontWeight: 400, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, pv.path),
					),
					isMd
						? this.renderMarkdown(pv.content)
						: react.createElement('pre', { style: { maxHeight: 320, fontSize: 12, lineHeight: 1.5, whiteSpace: 'pre-wrap', wordBreak: 'break-all' } }, pv.content),
					close,
				);
			}
			/** 判断字符串是否看起来是文件路径（displayFrom 支持直接填 ${cwd}/xx.md） */
			looksLikePathStr(s) {
				if (typeof s !== 'string' || !s.trim()) return false;
				const v = s.trim();
				if (v.includes(' ')) return false;
				return /^\$\{cwd\}/.test(v) || /^([A-Za-z]:[\\/]|\/|\.{1,2}[\\/])/.test(v) || /^\S+\.\w{1,12}$/.test(v);
			}
			renderHumanCard(task) {
				const humanNode = (task.workflowSnapshot?.nodes || []).find((n) => n.id === task.humanState?.humanId);
				const routes = humanRoutes(humanNode);
				const displayFrom = humanNode?.displayFrom;
				const results = this.state.results || task.humanState?.results || {};
				// displayFrom 双模式：
				//  1) 上游节点 id（如 verify）→ 展示该节点产物，其中 file/dir 类型字段渲染为可点击预览
				//  2) 文件路径（如 ${cwd}/docs/设计.md）→ 直接作为文件预览源
				const isPathDisplay = this.looksLikePathStr(displayFrom);
				const display = (!isPathDisplay && displayFrom) ? results[displayFrom] : null;
				const displayNode = (!isPathDisplay && displayFrom)
					? (task.workflowSnapshot?.nodes || []).find((n) => n.id === displayFrom)
					: null;
				// 去向用「中性文字 + 6px 状态灯」表达，不拿色相当 12px 文字色（浅/深色总有一端不达标）
				const toneHex = (route) => ({ success: LAMP_HEX.ok, danger: LAMP_HEX.err, warning: LAMP_HEX.warn, info: LAMP_HEX.run, neutral: LAMP_HEX.idle }[route.tone] || LAMP_HEX.run);
				const btnStyle = () => ({ flex: 1, borderColor: 'var(--dsw-alias-border-l2)', color: 'var(--dsw-alias-label-primary)' });
				const preview = this.state.preview && this.state.preview.scope === 'human' ? this.state.preview : null;
				// 从展示节点产物里收集 file/dir 类型字段（按该节点 output schema 判定）；值非空字符串才作为文件入口
				const fileFields = [];
				if (display && typeof display === 'object' && !Array.isArray(display) && displayNode?.body?.output?.properties) {
					const props = displayNode.body.output.properties;
					for (const [k, v] of Object.entries(display)) {
						const t = props[k]?.type;
						if ((t === 'file' || t === 'dir') && typeof v === 'string' && v.trim()) {
							fileFields.push({ key: k, value: v.trim(), isDir: t === 'dir' });
						}
					}
				}
				return react.createElement('div', { className: 'knj-card', style: { flexDirection: 'column', alignItems: 'stretch', borderColor: 'var(--knj-lamp-warn)', marginBottom: 12 } },
					react.createElement('div', { className: 'knj-row' },
						react.createElement('span', { style: { fontWeight: 500, color: 'var(--knj-ink)', fontSize: 13 } }, '等待人工处理'),
						statusTag('waiting-human'),
					),
					react.createElement('div', { style: { fontSize: 12, color: 'var(--dsw-alias-label-secondary)', marginTop: 8, lineHeight: 1.6 } }, routes.length > 0 ? '任务已运行到人工审批节点。选择一个去向继续（可附意见）。' : '任务已运行到人工审批节点（未配置去向）。'),
					// ---- 展示区：文件路径直开 / file-dir 字段 / JSON 文本兜底 ----
					isPathDisplay
						? (() => {
							const btn = react.createElement('button', { className: 'knj-btn', style: { alignSelf: 'flex-start', marginTop: 8, borderColor: 'var(--dsw-alias-link)', color: 'var(--dsw-alias-link)' }, onClick: () => { if (!this.tryOpenSidebar(displayFrom, displayFrom)) this.openPreview(displayFrom, displayFrom); }, title: '已装 dsh-better-sidebar 时在右侧栏完整预览' }, '查看：' + displayFrom);
							return preview && preview.path === displayFrom
								? react.createElement('div', { style: { marginTop: 8, padding: 10, background: 'var(--dsw-alias-bg-document-preview)', border: '1px solid var(--dsw-alias-border-l2)', borderRadius: 8 } }, this.renderPreviewPanel(preview))
								: btn;
						})()
						: display
							? react.createElement('div', { style: { marginTop: 8 } },
								fileFields.length > 0
									? react.createElement('div', null,
										react.createElement('div', { className: 'knj-node-sec' }, '待审产物（点击预览）'),
										fileFields.map((f) => react.createElement('div', { key: f.key, className: 'knj-row', style: { marginTop: 6, gap: 8 } },
											react.createElement('span', { role: 'button', tabIndex: 0, title: (f.isDir ? '浏览目录：' : '预览文件：') + f.value, style: { fontSize: 12, color: 'var(--dsw-alias-link)', flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', cursor: 'pointer' }, onClick: () => { if (f.isDir || !this.tryOpenSidebar(f.value, f.key)) this.openPreview(f.value, f.key, 'human'); }, onKeyDown: (e) => { if (e.key === 'Enter') { if (f.isDir || !this.tryOpenSidebar(f.value, f.key)) this.openPreview(f.value, f.key, 'human'); } } }, `${this.fileIcon(f.value.split('.').pop(), f.isDir)} ${f.key}：${f.value}`),
										)),
									)
									: react.createElement('div', { style: { padding: 10, background: 'var(--dsw-alias-bg-layer-2)', border: '1px solid var(--dsw-alias-border-l2)', borderRadius: 8 } },
										react.createElement('div', { className: 'knj-node-sec' }, `产物（${displayFrom}）`),
										react.createElement('pre', { style: { fontSize: 12, lineHeight: 1.5, overflow: 'auto', maxHeight: 200, whiteSpace: 'pre-wrap', wordBreak: 'break-all', color: 'var(--dsw-alias-label-primary)', margin: 0 } }, JSON.stringify(display, null, 2)),
									),
								preview ? react.createElement('div', { style: { marginTop: 8, padding: 10, background: 'var(--dsw-alias-bg-document-preview)', border: '1px solid var(--dsw-alias-border-l2)', borderRadius: 8 } }, this.renderPreviewPanel(preview)) : null,
							)
							: react.createElement('div', { style: { fontSize: 12, color: 'var(--dsw-alias-label-tertiary)', marginTop: 8 } }, '（未配置展示产物或产物为空）'),
					react.createElement('textarea', { className: 'knj-textarea', style: { minHeight: 56, marginTop: 10 }, placeholder: '意见（可选，去向目标节点会看到）', value: this.state.rejectFeedback, onChange: (e) => this.setState({ rejectFeedback: e.target.value }) }),
					react.createElement('div', { className: 'knj-row', style: { marginTop: 12, gap: 10 } },
						routes.map((route) => react.createElement('button', { key: route.label + ':' + route.to, className: 'knj-btn', style: btnStyle(route), onClick: () => this.decide(route.label) },
							react.createElement('i', { style: { width: 6, height: 6, borderRadius: 1, flex: 'none', marginRight: 6, background: toneHex(route) } }),
							route.label || '（未命名去向）'
						)),
					),
				);
			}
			/** 任务输入参数（含文件入参的落盘路径）：文件入参只给路径，节点自己解析文档 */
			renderTaskInputValues() {
				const { task } = this.props;
				const entries = Object.entries(task.inputs || {});
				const declared = new Map(((task.workflowSnapshot?.inputs) || []).map((x) => [x.name, x]));
				// 内置附件在 inputs.附件 里，**没有任何声明**与之对应：只按声明判定会让附件
				// 在详情里完全不显示（用户看不到节点到底拿到了哪些文件）。
				const isFileEntry = (name, value) => declared.get(name)?.type === 'file' || (name === ATTACHMENTS_INPUT_NAME && typeof value === 'string');
				// 附件值是多行路径串：拆开逐行显示，每行一个文件（便于核对节点拿到什么）
				const rows = [];
				for (const [name, value] of entries) {
					if (name === ATTACHMENTS_INPUT_NAME && typeof value === 'string') {
						value.split('\n').filter(Boolean).forEach((p, i) => rows.push({ key: `${name}-${i}`, label: `📎 附件 ${i + 1}`, value: p }));
						continue;
					}
					rows.push({ key: name, label: name, value: String(value) });
				}
				if (rows.length === 0) return null;
				return react.createElement('div', { className: 'knj-form-section', style: { marginTop: 12 } },
					react.createElement('div', { className: 'knj-form-label' }, '任务输入参数'),
					rows.map((r) => react.createElement('div', { key: r.key, className: 'knj-input-row' },
						react.createElement('span', { className: 'knj-file-label', style: { minWidth: 90 } }, r.label),
						react.createElement('span', { className: 'knj-file-name', title: r.value }, r.value),
					)),
					entries.some(([name, value]) => isFileEntry(name, value))
						? react.createElement('div', { className: 'knj-req-tip' }, '文件入参/附件已在任务启动前落到工作区（上为绝对路径），节点通过 ${inputs.名称} 拿到它并自行解析文档')
						: null,
				);
			}
			/** 需求描述区：长需求默认折叠（列表/看板已剥离全文，详情是唯一能看到的地方）；
			 *  超阈值任务另有落盘的完整需求文件，给出文件名入口便于人工核对。 */
			renderRequirement() {
				const { task } = this.props;
				const desc = typeof task.description === 'string' ? task.description : '';
				if (!desc) return null;
				const chars = Array.from(desc).length;
				const open = this.state.reqOpen;
				const preview = desc.split('\n').slice(0, 3).join('\n');
				const fileName = task.descriptionFile ? String(task.descriptionFile).split(/[\\/]/).pop() : '';
				return react.createElement('div', { className: 'knj-form-section', style: { marginTop: 12 } },
					react.createElement('div', { className: 'knj-form-label', style: { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' } },
						react.createElement('span', null, `需求描述（${fmtChars(chars)} 字）`),
						react.createElement('button', { className: 'knj-btn knj-btn-sm', onClick: () => this.setState({ reqOpen: !open }) }, open ? '收起' : '展开全文'),
						react.createElement('button', { className: 'knj-btn knj-btn-sm', onClick: () => this.copyRequirement(desc) }, '复制'),
						fileName ? react.createElement('span', { style: { fontSize: 11, color: 'var(--dsw-alias-label-tertiary)' }, title: task.descriptionFile }, `${fileName}（完整需求；节点 prompt 只带头部摘录）`) : null,
					),
					react.createElement('pre', { className: 'knj-req-pre', style: open ? { maxHeight: 360, overflow: 'auto' } : { maxHeight: 62, overflow: 'hidden' } }, open ? desc : preview),
				);
			}
			async copyRequirement(text) {
				try {
					await navigator.clipboard.writeText(text);
					toast('需求描述已复制');
				} catch {
					toast('复制失败：浏览器未授予剪贴板权限');
				}
			}
			render() {
				const { task, onBack } = this.props;
				const steps = task.stageStates || [];
				const pct = progressPct(task);
				const statusMeta = STATUS_META[task.status] || STATUS_META.pending;
				const relevant = steps.filter((s) => s.status !== 'skipped');
				const doneCount = relevant.filter((s) => s.status === 'done').length;
				return react.createElement('div', { style: { padding: 12 } },
					// 头部：返回 + 标题 + 刷新 + 状态
					react.createElement('div', { className: 'knj-row' },
						react.createElement('button', { className: 'knj-btn', onClick: onBack }, icon('chevron-left'), '返回'),
						react.createElement('div', { style: { flex: 1, minWidth: 0 } },
							react.createElement('div', { className: 'title', style: { fontSize: 14, fontWeight: 500 } }, task.title),
							react.createElement('div', { className: 'sub knj-mono' }, task.id),
						),
						react.createElement('button', { className: 'knj-btn', title: '刷新', onClick: () => this.refresh() }, icon('refresh'), '刷新'),
						statusTag(task.status),
						task.model ? react.createElement('span', { className: 'knj-aside knj-mono', style: { fontSize: 11 }, title: '该任务固定的执行模型（创建时指定）' }, task.model) : null,
					),
					// 运行脊线 + 摘要（不用彩色进度条）
					react.createElement('div', { style: { marginTop: 12 } }, stageSpine(steps.map((s) => s.status), { wide: true })),
					react.createElement('div', { className: 'sub', style: { marginTop: 4 } }, `进度 ${pct}% · 完成 ${doneCount}/${relevant.length} 阶段${steps.length - relevant.length ? `（跳过 ${steps.length - relevant.length}）` : ''}`),
					// 需求描述：长需求默认折叠（列表/看板已不再携带全文，只能在这里看）
					this.renderRequirement(),
					// 任务输入参数（文件入参显示落盘后的绝对路径，便于核对节点拿到了什么）
					this.renderTaskInputValues(),
					// 人工审批卡片
					task.status === 'waiting-human' ? this.renderHumanCard(task) : null,
					// 流程进度：流程图 / 列表 切换（图 = 编排拓扑 + 运行态着色，V2 视觉语言）
					react.createElement('div', { className: 'knj-form-section', style: { marginTop: 12 } },
						react.createElement('div', { className: 'knj-labelrow' },
							react.createElement('span', { className: 'knj-form-label' }, '流程进度'),
							task.workflowSnapshotFallback
								? react.createElement('span', { className: 'knj-aside', title: '该任务创建时未保存流程图快照（定时调度触发），此处按工作流当前定义显示' }, '按当前定义显示')
								: null,
							react.createElement('span', { style: { flex: 1 } }),
							react.createElement('span', { className: 'knj-aside knj-mono' }, `${steps.length} 阶段`),
							react.createElement('div', { className: 'knj-seg' },
								['graph', 'list'].map((m) => react.createElement('button', { key: m, className: this.state.viewMode === m ? 'on' : '', onClick: () => this.setState({ viewMode: m }) }, m === 'graph' ? '流程图' : '列表'))),
						),
						(this.state.viewMode === 'graph' && steps.length > 0)
							? react.createElement('div', { className: 'knj-legend' },
								Object.keys(RUN_STATUS).filter((k) => k !== 'passed').map((k) => react.createElement('span', { key: k, className: 'it' },
									react.createElement('i', { className: 'lamp', style: { background: RUN_STATUS[k].color } }), RUN_STATUS[k].label)),
							) : null,
						steps.length > 0 && (this.state.viewMode === 'list' || !(task.workflowSnapshot?.nodes || []).length)
							? steps.map((s, i) => this.renderNodeCard(s, i))
							: this.renderRunCanvas(),
					),
					// 操作按钮（取消是破坏性操作：先说明后果，再二次确认）
					task.status === 'pending'
						? react.createElement('div', { className: 'knj-row' },
							react.createElement('button', { className: 'knj-btn primary', onClick: () => this.startTask() }, icon('play'), '启动'),
						)
						: task.status === 'running'
							? (this.state.cancelAsk
								? react.createElement('div', { className: 'knj-row', style: { gap: 8, alignItems: 'center' } },
									react.createElement('span', { style: { flex: 1, fontSize: 12, lineHeight: 1.5, color: 'var(--dsw-alias-label-secondary)' } },
										'取消会立即中断当前阶段，已完成阶段的产物保留；之后可在任务上「续跑」从断点继续。'),
									react.createElement('button', { className: 'knj-btn', onClick: () => this.setState({ cancelAsk: false }) }, '返回'),
									react.createElement('button', { className: 'knj-btn danger', onClick: () => { this.setState({ cancelAsk: false }); this.cancelTask(); } }, '确认取消'),
								)
								: react.createElement('div', { className: 'knj-row' },
									react.createElement('button', { className: 'knj-btn danger', onClick: () => this.setState({ cancelAsk: true }) }, icon('x'), '取消任务'),
								))
							: (task.status === 'failed' || task.status === 'cancelled')
								? react.createElement('div', { className: 'knj-row', style: { gap: 8 } },
									react.createElement('button', { className: 'knj-btn primary', style: { flex: 1 }, title: '从断点继续（跳过已完成节点）', onClick: () => this.resume('resume') }, icon('play'), '续跑'),
									react.createElement('button', { className: 'knj-btn', style: { flex: 1 }, title: '从头重新执行所有节点', onClick: () => this.resume('rerun') }, icon('repeat'), '重跑'),
								)
								: null,
					task.error ? react.createElement('div', { className: 'knj-err' }, '错误：' + task.error) : null,
				);
			}
			/** 把某个节点 subagent 会话跳回 DSH 原生会话查看（只读查看执行细节） */
			async viewSubagent(childId) {
				// 不使用 apply 阶段可能为 null 的旧缓存；点击时从当前 ctx 动态取服务。
				const sessions = getSessionsService();
				const uiWorkspace = getUiWorkspaceService();
				if (!sessions && !uiWorkspace) { toast('会话服务暂不可用，请稍后重试'); return; }
				try {
					// 先收起开发任务弹窗，再跳子会话，避免弹窗盖住子会话
					_closeDevBoard?.();
					// 直接 open（catalog 已在 preloadCatalog 后台加载）；目录未就绪时助手会刷新父会话投影再试一次
					const { task } = this.props;
					await jumpToSubagentSession(sessions, uiWorkspace, childId, task.parentSessionId);
				} catch (e) { toast('跳转失败：' + (e && e.message ? e.message : e)); }
			}
			async decide(decision) {
				try {
					const feedback = (this.state.rejectFeedback || '').trim();
					await api('/tasks/' + this.props.task.id + '/decide', { method: 'POST', body: { decision, ...(feedback ? { feedback } : {}) } });
					toast('已选择：' + decision);
					setTimeout(() => this.props.onChanged(), 500);
				} catch (e) { toast(e.message); }
			}
			async rerunStage(stageId) {
				try {
					await api('/tasks/' + this.props.task.id + '/rerun-stage', { method: 'POST', body: { stageId } });
					toast('已重跑阶段：' + stageId);
					setTimeout(() => this.props.onChanged(), 500);
				} catch (e) { toast(e.message); }
			}
			async resume(mode = 'resume') {
				try {
					await api('/tasks/' + this.props.task.id + '/resume', { method: 'POST', body: { mode } });
					toast(mode === 'rerun' ? '任务已从头重跑' : '任务已从断点继续');
					setTimeout(() => this.props.onChanged(), 500);
				} catch (e) { toast(e.message); }
			}
			async startTask() {
				try {
					await api('/tasks/' + this.props.task.id + '/start', { method: 'POST', body: {} });
					toast('任务已启动');
					setTimeout(() => this.props.onChanged(), 500);
				} catch (e) { toast(e.message); }
			}
			async cancelTask() {
				try {
					await api('/tasks/' + this.props.task.id + '/cancel', { method: 'POST', body: {} });
					toast('已请求取消');
					setTimeout(() => this.props.onChanged(), 500);
				} catch (e) { toast(e.message); }
			}
		}

		/** 节点去除布局坐标后的内容（diff 用：坐标由 Client 管理，不算 AI 改动） */
		function stripLayout(node) {
			if (!node || typeof node !== 'object') return node;
			const { x, y, ...rest } = node;
			return rest;
		}

		/**
		 * AI 一轮改动 diff：返回 { nodes: [id...], edges: ['from->to'...] }。
		 * 含新增、内容变化；删除的节点/边也计入（画布需提示"有东西被移除"）。
		 * 坐标变化不计（布局归 Client，AI 不写坐标）。
		 */
		function assistDiff(before, after) {
			const nodes = [];
			const edges = [];
			const bNodes = new Map((((before || {}).nodes) || []).map((n) => [n.id, n]));
			const aNodes = new Map((((after || {}).nodes) || []).map((n) => [n.id, n]));
			for (const [id, an] of aNodes) {
				const bn = bNodes.get(id);
				if (!bn || JSON.stringify(stripLayout(bn)) !== JSON.stringify(stripLayout(an))) nodes.push(id);
			}
			for (const id of bNodes.keys()) if (!aNodes.has(id)) nodes.push(id);
			const keyOf = (e) => e.from + '->' + e.to;
			const bEdges = new Map((((before || {}).edges) || []).map((e) => [keyOf(e), e]));
			const aEdges = new Map((((after || {}).edges) || []).map((e) => [keyOf(e), e]));
			for (const [k, ae] of aEdges) {
				const be = bEdges.get(k);
				if (!be || JSON.stringify(be) !== JSON.stringify(ae)) edges.push(k);
			}
			for (const k of bEdges.keys()) if (!aEdges.has(k)) edges.push(k);
			return { nodes, edges };
		}

		/** 结构化输出通道（schema 输出的载体）不是真正的工具调用：其 reply 已作为正文展示，UI 不重复铺 JSON。 */
		function isStructuredOutputTool(t) {
			return /structured_output|structured-output/i.test(String(t && t.name || ''));
		}

		/** 对话历史（请求带上文用）：只取最近 limit 条 user/assistant 文本消息，控制 token。 */		function assistHistory(messages, limit = 8) {
			const list = Array.isArray(messages)
				? messages.filter((m) => m && typeof m.content === 'string' && m.content !== '' && (m.role === 'user' || m.role === 'assistant'))
				: [];
			return list.slice(-limit).map((m) => ({ role: m.role, content: m.content }));
		}

		exports.__test = { parseWorkflowFile, exportWorkflowFile, assistDiff, assistHistory, openSessionById, refreshSubagentCatalog, jumpToSubagentSession, resolveSubagentTarget, resolvePrefix, DEFAULT_PREFIX, PREFIX_META_PATH };
		exports.apply = apply;
		exports.inject = inject;
		return module.exports;
	}
});

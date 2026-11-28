# 架构与统计设计

## 运行时架构

Blindspot 采用零外部依赖的纯前端架构，可直接作为 Chromium / Edge Manifest V3 扩展加载：

- **界面层（`extension/index.html`, `extension/style.css`, `extension/app.js`）**：独立扩展标签页 UI，负责豆瓣同步控制、本地工作区切换、视图渲染、散点观测图、专辑详情抽屉及导出交互；通过本地字体文件与静态资源满足严格的 CSP 策略。
- **后台与网络规则（`extension/background.js`, `extension/rules_covers.json`）**：`background.js` 仅响应扩展图标点击并打开 `index.html`，不在后台常驻轮询；`declarativeNetRequestWithHostAccess` 规则仅用于向豆瓣封面 CDN 补充 `Referer` 头以便页面内显示专辑封面。
- **计算层（`extension/worker.js` 等纯 ES 模块）**：Dedicated Web Worker 读取当前工作区数据并执行聚合、排序界定、时间窗口筛选、Dirichlet 后验估计与前缀认证，避免阻塞主线程界面渲染。
- **存储层（`extension/db.js`, `extension/douban-state.js`）**：
  - `blindspot-v1`（IndexedDB v2）：保存 `workspaces`、`users`、`albums`、`collections`、`batches`、`prefs` 与 `tasks`，单次导入在同一读写事务内原子提交，并结合 SHA-256 批次指纹、`revision` / `generation` 校验与观察时间单调性防止过期覆盖。
  - `blindspot-douban-sync`（IndexedDB v1）：保存豆瓣同步任务断点（`tasks`）、最近圈子索引（`circles`）以及已完成分页的解析结果（`pages`），不缓存原始 HTML 字符串，任务完成后清理分页缓存。

## 豆瓣同步与配额控制

`extension/douban-sync.js` 与 `extension/douban-parser.js` 通过 `EvidenceBudget`（`extension/resource-policy.js`）执行严格串行同步：

- **范围隔离**：`最近关注`、`自选用户` 与 `全圈完整` 各自映射到规范化的工作区标识（`douban:recent:{selfId}`、`douban:custom:{selfId}` 与 `douban-{selfId}`），避免不同体量与覆盖口径的同步结果相互污染，也防止部分同步在更新已关注名单时受完整名册约束阻塞。
- **按需拉取名册**：选择指定人数的最近关注模式时，分页抓取在收集到足够目标人数后立即停止，仅当进入全圈完整模式或显式请求完整名册时才扫描全量关注列表。
- **会话与风控守卫**：解析当前登录账号并校验翻页响应中的会话身份，避免切号混写；遇到 `403`/`418`/`429`、登录墙或验证页时立即中止并记录 `Retry-After` 冷却时间。

## 统计模型摘要

- **覆盖界与不可证伪原则**：设选中圈层名册人数为 $N$，已确认听过人数为 $L(a)$，已知状态人数为 $K(a)$，则确定性上界 $U(a) = L(a) + N - K(a)$；`partial` 或 `failed` 范围不作负面缺失推断，未打星听过记录不补零分。
- **TSQR 目标支持度效用 (`extension/quality.js`)**：设满支持阈值为 $T = \lceil N \cdot r \rceil$（默认 $r=0.3$，参考星级 $b=4.0$）。当显式评分人数 $n < T$ 且均值 $R > b$ 时，得分 $Q = b + (R - b)\cdot \frac{n}{T}$；当 $n \ge T$ 或 $R \le b$ 时，$Q = R$。
- **Dirichlet 全分布贝叶斯 (`extension/ratings.js`)**：以选定圈层全体 1–5 星直方图加均匀弱平滑作为参考分布，在默认收缩强度 $\kappa = 5$ 下计算后验均值 `posterior` 及标准差，并支持对筛选候选集执行条件 Top-K 蒙特卡洛抽样模拟。
- **苛刻度校准 (`relativeRating`)**：对完整收藏用户使用留一法计算单条评分在个人历史评分分布中的中位秩百分位，再经微弱收缩汇总为 `relativeShrunk`，降低极端严苛或宽松打分习惯对合集排序的影响。
- **抽样置信序列与前缀认证 (`extension/core.js`, `extension/acquisition.js`)**：支持无放回随机抽样估计、`unseenUpper` 遗漏风险上界、两阶段发现-验证超几何置信序列，以及在离线证据输入下的最小最大替换差前缀认证。

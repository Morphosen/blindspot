# 导入与档案格式规范

## 1. JSON 导入格式（`schema: 1`）

```json
{
  "schema": 1,
  "kind": "real",
  "account": "my-local-account",
  "self": "my-user-id",
  "observedAt": "2026-11-01T10:00:00Z",
  "source": "authorized-export-001",
  "rosterComplete": false,
  "users": [
    {
      "id": "my-user-id",
      "name": "我",
      "coverage": { "collect": "complete", "wish": "complete", "do": "complete" }
    },
    { "id": "friend-a", "group": "爵士", "coverage": { "collect": "complete" } },
    { "id": "friend-b", "group": "电子", "coverage": { "collect": "failed" } }
  ],
  "albums": [
    {
      "id": "12345678",
      "title": "示例专辑",
      "artist": "示例艺术家",
      "year": 2000,
      "releaseDate": "2000-05",
      "genre": "Jazz",
      "type": "Album",
      "globalCount": null
    }
  ],
  "collections": [
    {
      "user": "friend-a",
      "album": "12345678",
      "status": "collect",
      "rating": null,
      "markedOn": "2026-09-15"
    }
  ]
}
```

### 字段语义与校验规则

- **工作区与名册**：所有 ID 均使用字符串。`kind` 支持 `real` 与 `demo` 并隔离存储；`rosterComplete: true` 表示该批次 `users` 为观测时点的完整名册（缺席的旧成员会被标记为非活跃，历史数据保留以供时期快照回看）。
- **状态与覆盖声明**：`status` 为 `collect`（听过）、`wish`（想听）或 `do`（在听），同一批次内同一 `(user, album)` 只能有一个一致状态；`rating` 仅允许 `1–5` 整数或 `null`，未评分不视为零分。`coverage` 可取 `complete`、`partial` 或 `failed`。
- **时间字段**：
  - `observedAt`：数据源实际观测时间（ISO 时间戳或 `YYYY-MM-DD`），用于防过期覆盖与同时间冲突校验。
  - `markedOn`：标记日期（`YYYY-MM-DD` 或 `null`），不可晚于 `observedAt`（UTC）超过 1 天。
  - `releaseDate`：发行日期（`YYYY`、`YYYY-MM` 或 `YYYY-MM-DD`），须与 `year` 一致。
- **元数据与封面**：`albums[].cover` 支持本地 `data:` URL 或受信任的 `https://*.doubanio.com/` 封面地址（由 `schema.js` 校验过滤）。

## 2. CSV 导入格式

- 必填列：`user_id,album_id,status`
- 可选列：`rating,user_name,group,title,artist,year,genre,type,global_count,marked_on,release_date`
- 编码要求 UTF-8，支持带 BOM 与标准 CSV 引号转义。通过 UI 导入时需手工指定账户标识、本人 ID 与实际观察时间；CSV 仅视作部分覆盖（`partial`）正向证据。

## 3. 档案备份格式（`blindspot-archive-v1`）

通过数据页“导出本地档案备份”生成的 `blindspot_archive.json` 包含当前工作区、活跃与历史用户、作品元数据、收藏记录、批次摘要、本地偏好标记/版本归并映射以及本地计划。恢复时仍使用 JSON 导入入口，且仅允许恢复到尚不存在的空工作区，防止覆盖或混合已有数据。

导出排行榜的 CSV/JSON 结果为衍生统计视图，不作为档案恢复输入；CSV 导出会自动对可能触发电子表格公式解析的文本前缀转义。

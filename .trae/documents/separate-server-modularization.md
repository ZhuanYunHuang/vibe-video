# 歌曲分离后端（preview/src/separate/server）按功能模块拆分

## 一、目标

把当前两个大文件按职责拆成小模块，保持行为、接口、UI 完全不变：

- `preview/src/separate/server/audio-job.ts`：约 960 行（类型、工具定位、上传、BPM 分析、历史、任务执行、队列、清理全部混在一起）
- `preview/src/separate/server/audio-plugin.ts`：约 470 行（HTTP 工具、上传保存、剪贴板、ncm 解密、所有路由混在一起）

拆分后每个文件只负责一件事，目标单文件 ≤ 250 行，新增模块后仍由 `audioPlugin` 作为唯一对外入口。

## 二、现状分析（职责清单）

### audio-job.ts

| 区域 | 内容 |
|---|---|
| 类型 | `SeparateMode` / `OutputFormat` / `SeparateItemInput` / `AudioOutput` / `AudioJobItem` / `AudioJobSnapshot` / `UploadMeta` / `BpmResult` / `HistoryOutput` / `HistoryItem` / `StemDef` / `AudioJobInternal` |
| 上传 | `createUploadId`、`uploadRoot`、`uploadDir`、`isValidUploadId`、`readUploadMeta` |
| 进程 | `runProcess`、`killProcessTree`、`tail`、`child`、`child` 相关状态 |
| 工具定位 | `findFfmpeg`、`findDemucs`、`findPython`、`findRubberband` |
| 命名/路径 | `slugify`、`isValidSlug`、`atempoChain`、`stemsOf`、`relative`、`fileUrl`、`historyRoot`、`historyFileUrl`、`bpmVariantKey`、`pitchVariantSuffix`、`escapeRegExp`、`keyFileSuffix`、`KEY_ROOTS`、`transposeKeyLabel` |
| BPM | `analyzeBpmFile`、`detectBpm`、`bpmCache`、`clearBpmCache` |
| 历史 | `variantPattern`、`resolveVariantDir`、`HISTORY_STEMS`、`HistoryMeta`、`readHistoryMeta`、`deriveMode`、`listHistory`、`resolveHistoryFile`、`resolveHistoryDir`、`historyBpmSource`、`backfillHistoryBpm` |
| 任务 | `runItem`（解码 → BPM → Rubber Band 变速 → Demucs → 逐轨变调/转码 → 写 meta）、`runBatch`、`snapshot`、`startBatch`、`getJob`、`getFileForJob`、`cancelBatch`、`killActive`、`cleanupWork`、`active` / `finished` 状态 |

### audio-plugin.ts

| 区域 | 内容 |
|---|---|
| HTTP 工具 | `json`、`readJson`、`saveUpload`、`runNodeScript`、`serveAudio`、`detectDecodedFormat` |
| 上传路由 | `POST/DELETE /api/audio/upload`（含 ncm 解密、格式白名单、300MB 限制） |
| 分析路由 | `POST /api/audio/bpm` |
| 任务路由 | `POST /api/audio/separate`、`GET /api/audio/job`、`POST /api/audio/cancel`、`GET /api/audio/file`（`parseItems` 校验） |
| 历史路由 | `GET /api/audio/history`、`POST /history/backfill-bpm`、`POST /history/open`、`POST /history/copy`、`GET /history/file` |
| 剪贴板 | `STEM_LABELS`、`sanitizeClipboardName`、`stageClipboardFile`、`copyFileToClipboard` |
| 生命周期 | `cleanupWork` 启动清理、`killActive` 关闭钩子 |

## 三、目标文件结构

```
preview/src/separate/server/
├─ audio-plugin.ts                 # 仅路由注册 + 生命周期（约 90 行）
├─ shared/
│  ├─ types.ts                     # 所有共享类型（约 100 行）
│  ├─ constants.ts                 # 跨模块常量（约 20 行）
│  ├─ process.ts                   # 子进程执行/终止、tail、runNodeScript（约 100 行）
│  ├─ tools.ts                     # ffmpeg / demucs / python / rubberband 定位（约 60 行）
│  ├─ paths.ts                     # 工作目录、历史目录、URL 构造（约 50 行）
│  ├─ naming.ts                    # slug、文件名后缀、调性换算、stem 定义（约 120 行）
│  └─ http.ts                      # json/readJson/saveUpload/serveAudio（约 100 行）
├─ modules/
│  ├─ upload.ts                    # 上传 id 校验与 meta 读写（约 50 行）
│  ├─ analyze.ts                   # BPM/调性分析与缓存（约 80 行）
│  ├─ history.ts                   # 历史扫描、meta 解析、回填（约 230 行）
│  ├─ clipboard.ts                 # 微信复制文件命名 + Windows 剪贴板（约 100 行）
│  ├─ job-item.ts                  # 单个歌曲的完整处理流程（约 210 行）
│  └─ job-queue.ts                 # 队列、快照、取消、清理（约 150 行）
└─ routes/
   ├─ upload-route.ts              # /api/audio/upload POST/DELETE（约 90 行）
   ├─ analyze-route.ts             # /api/audio/bpm（约 25 行）
   ├─ job-route.ts                 # separate/job/cancel/file + parseItems（约 80 行）
   └─ history-route.ts             # history / backfill / open / copy / file（约 110 行）
```

## 四、各模块具体内容

### shared/types.ts

原 `audio-job.ts` 顶部的全部类型定义原样迁移：

- 导出：`SeparateMode`、`OutputFormat`、`SeparateItemInput`、`AudioOutput`、`AudioJobItem`、`AudioJobSnapshot`、`UploadMeta`、`BpmResult`、`HistoryOutput`、`HistoryItem`
- 仅模块内部使用：`StemDef`、`HistoryMeta`
- `AudioJobInternal` 放到 `modules/job-queue.ts`（含 `projectRoot`、`canceled`，不属于对外契约）

### shared/constants.ts

- `MAX_ITEMS = 5`（route 校验与队列共用）
- `MAX_UPLOAD = 300 * 1024 * 1024`
- `MAX_JSON_BODY = 64 * 1024`
- `FFMPEG_TIMEOUT = 10 * 60_000`
- `BPM_TIMEOUT = 180_000`
- `UPLOAD_TTL_MS = 24 * 60 * 60 * 1000`

### shared/process.ts

从 `audio-job.ts` 迁移：

- `tail(text, max)`
- `runProcess(cmd, args, cwd, timeoutMs, onStderr?)`
- `killProcessTree(proc)`
- 模块级 `let child` 与 `killCurrentProcess()`（替代到处引用全局 `child`）
- `runNodeScript(script, args, cwd, timeoutMs)`（原在 audio-plugin.ts，仅 ncm 使用）

保持“同一时刻只有一个活跃子进程”的现有语义（当前实现也是单个全局 child）。

### shared/tools.ts

- `findFfmpeg(projectRoot)`
- `findDemucs()`
- `findPython()`（依赖 `findDemucs`）
- `findRubberband(projectRoot)`

### shared/paths.ts

- `uploadRoot(projectRoot)`、`uploadDir(projectRoot, uploadId)`
- `historyRoot(projectRoot)`、`relative(projectRoot, abs)`
- `fileUrl(jobId, name)`、`historyFileUrl(slug, variant, name)`

### shared/naming.ts

- `slugify(name)`
- `isValidSlug(slug)`
- `atempoChain(ratio)`（仅作 Rubber Band 失败时的回退）
- `stemsOf(mode)`
- `bpmVariantKey(bpm)`、`pitchVariantSuffix(pitch)`
- `escapeRegExp(value)`、`keyFileSuffix(key)`
- `KEY_ROOTS`、`KEY_ROOT_INDEX`、`transposeKeyLabel(key, semitones)`

### shared/http.ts

从 `audio-plugin.ts` 迁移：

- `json(res, code, data)`
- `readJson(req)`（使用 `MAX_JSON_BODY`）
- `saveUpload(req, dest, maxBytes)`（把 300MB 上限改成参数或引用 `MAX_UPLOAD`）
- `serveAudio(res, file, contentType, range)`

### modules/upload.ts

- `createUploadId()`
- `isValidUploadId(uploadId)`
- `readUploadMeta(projectRoot, uploadId)`
- 复用 `shared/paths.ts` 的 `uploadDir`

### modules/analyze.ts

- 私有 `analyzeBpmFile(projectRoot, file)`（运行 `scripts/analyze-beat.mjs`，解析 BPM / 候选 / KEY / KEY_LABEL / KEY_SCORE）
- `bpmCache`、`clearBpmCache(uploadId)`
- `detectBpm(projectRoot, uploadId)`

依赖：`shared/process`、`shared/paths`、`modules/upload`、`shared/constants`、`shared/tools`（脚本执行使用 `process.execPath`，无需 ffmpeg 定位）。

### modules/history.ts

- `HistoryMeta`、`readHistoryMeta(file)`
- `HISTORY_STEMS`、`deriveMode(stems)`
- `variantPattern`、`resolveVariantDir(projectRoot, slug, variant)`
- `listHistory(projectRoot)`
- `resolveHistoryFile(projectRoot, slug, variant, name)`
- `resolveHistoryDir(projectRoot, slug, variant)`
- `historyBpmSource(dir, slug)`、`backfillHistoryBpm(projectRoot)`

依赖：`modules/analyze`（回填 BPM）、`shared/paths`、`shared/naming`、`shared/types`。

### modules/clipboard.ts

- `STEM_LABELS`
- `sanitizeClipboardName(value)`
- `stageClipboardFile(projectRoot, slug, name, source, title, outputBpm?, key?)`
- `copyFileToClipboard(file)`

依赖：`shared/paths`（`work/clipboard` 路径可直接用 `path.join(projectRoot, "work", "clipboard")`，无需新增导出）。

### modules/job-item.ts

迁移 `runItem` 全流程（约原 609–810 行），按步骤保留原有阶段名、进度、错误文案：

1. 读取上传 meta，定位源文件
2. ffmpeg 解码为 44.1k 立体声 PCM
3. 复用已有 `sourceBpm` / `sourceKey`，缺失时 `detectBpm`
4. 计算 `pitch`、`outputKey = transposeKeyLabel(...)`
5. 目标 BPM：优先 Rubber Band `-T ratio`，失败/不存在回退 `atempoChain`
6. Demucs `htdemucs` 分离（vocals / two-stems / four-stems）
7. 逐轨转码：非鼓轨且 pitch≠0 时调用 `scripts/pitch-shift.py`；清理旧命名文件；输出到 `out/separate/<slug>/<bpm-variant><pitch-suffix>/`
8. 写 `meta.json`（title/mode/bpm/targetBpm/outputBpm/key/sourceKey/pitch/createdAt/updatedAt）

导出：`runItem(job, item)`（供 job-queue 调用）。

### modules/job-queue.ts

- `AudioJobInternal`
- 状态：`active`、`finished`
- `snapshot(job)`
- `runBatch(job)`
- `startBatch({ projectRoot, items })`
- `getJob(jobId)`、`getFileForJob(jobId, name)`
- `cancelBatch()`、`killActive()`
- `cleanupWork(projectRoot)`

依赖：`modules/job-item`、`modules/upload`、`shared/process`（`killCurrentProcess`）、`shared/paths`、`shared/naming`（slugify）、`shared/constants`、`shared/types`。

### routes/*

统一约定：每个 route 导出

```ts
export const handleXxxRoute = async (ctx: {
    req: IncomingMessage;
    res: ServerResponse;
    url: URL;
    projectRoot: string;
}): Promise<boolean> => { /* 处理返回 true，不匹配返回 false */ };
```

- `upload-route.ts`
  - `ALLOWED_EXTS`、`sanitizeName`、`detectDecodedFormat` 保留在本文件
  - `POST /api/audio/upload`：格式校验、300MB 校验、`saveUpload`、ncm 解密（`runNodeScript` + `detectDecodedFormat`）、写 `meta.json`
  - `DELETE /api/audio/upload`：删除目录 + `clearBpmCache`
- `analyze-route.ts`：`POST /api/audio/bpm`，返回 `bpm/candidates/key/keyLabel/keyScore`
- `job-route.ts`
  - `MODES`、`parseItems` 保留在本文件
  - `POST /api/audio/separate`（校验上传存在 → `startBatch`）
  - `GET /api/audio/job`、`POST /api/audio/cancel`、`GET /api/audio/file`
- `history-route.ts`
  - `GET /api/audio/history`
  - `POST /api/audio/history/backfill-bpm`
  - `POST /api/audio/history/open`（explorer）
  - `POST /api/audio/history/copy`（`stageClipboardFile` + `copyFileToClipboard`）
  - `GET /api/audio/history/file`

### audio-plugin.ts（精简入口）

- 保留 `export const audioPlugin = ({ projectRoot }) => Plugin`
- `configureServer` 中：
  - `cleanupWork(projectRoot)`
  - 注册一个中间件：只处理 `/api/audio` 前缀；依次调用 4 个 route handler；全部未命中返回 404；异常统一 500
  - `server.httpServer?.once("close", killActive)` 与 `process.once("exit", killActive)` 保留
- 不再包含任何业务实现与路由细节

## 五、拆分顺序（执行步骤）

1. 创建 `shared/types.ts`、`shared/constants.ts`、`shared/process.ts`、`shared/tools.ts`、`shared/paths.ts`、`shared/naming.ts`、`shared/http.ts`，从两个旧文件拷贝实现（不改逻辑）。
2. 创建 `modules/upload.ts`、`modules/analyze.ts`、`modules/history.ts`、`modules/clipboard.ts`。
3. 拆分任务：`modules/job-item.ts`（`runItem`）与 `modules/job-queue.ts`（其余状态与队列），注意 `child` 改为 `shared/process` 的 `killCurrentProcess`。
4. 创建 `routes/upload-route.ts`、`routes/analyze-route.ts`、`routes/job-route.ts`、`routes/history-route.ts`。
5. 重写 `audio-plugin.ts` 为薄入口。
6. 删除 `audio-job.ts`（唯一外部引用在 `audio-plugin.ts`，已改写；`preview/vite.config.ts` 只依赖 `audioPlugin`，无需改动）。
7. 全局搜索确认无残留引用：`audio-job`、`child` 直接使用、重复常量。
8. 运行验证（见下）。

## 六、假设与决策

- **纯重构**：不改接口路径、请求/响应字段、错误文案、进度阶段名、文件命名规则、并发语义。
- **不保留 `audio-job.ts` 兼容层**：全仓库只有 `audio-plugin.ts` 引用它，直接删掉可避免出现两套入口。
- **不拆分前端**：本次只处理 `preview/src/separate/server`；`useSeparation.ts` / `SeparatePage.tsx` 保持不动。
- **不引入新依赖**：仅使用 Node 内置模块与现有 Vite 类型。
- **目录风格**：`shared`（跨功能通用能力）/ `modules`（业务能力）/ `routes`（HTTP 适配）；不使用 default export，保持现有 named export 风格。
- **依赖方向固定**：`routes → modules → shared`，禁止反向引用；`modules/history` 不引用 `job-*`，`job-item` 不引用 `job-queue`。
- **单文件规模**：最大文件预计为 `modules/history.ts`（约 230 行）与 `modules/job-item.ts`（约 210 行），其余 ≤ 150 行。

## 七、验证

1. `npm run typecheck:preview` 通过。
2. 重启/确认预览服务加载新模块后，接口冒烟（PowerShell / curl）：
   - `POST /api/audio/upload`（上传一个小 wav）→ 返回 uploadId
   - `POST /api/audio/bpm` → 返回 bpm/candidates/key/keyLabel/keyScore
   - `POST /api/audio/separate`（two-stems + 目标 BPM + 变调）→ 返回 jobId
   - 轮询 `GET /api/audio/job` → 最终 `done`，输出目录/文件名含调式后缀
   - `GET /api/audio/history` → 新记录含 key/pitch/输出 URL
   - `GET /api/audio/history/file?...`（带 `Range: bytes=0-1023`）→ 206
   - `DELETE /api/audio/upload` → 清理成功
   - 访问未知 `/api/audio/xxx` → 404
3. 打开 `http://127.0.0.1:5180/separate`，确认历史列表、试听、下载、复制按钮均正常。
4. 清理测试产生的 `out/separate/...`、`work/upload/...` 临时文件。

## 八、风险与回滚

- 风险点集中在“跨模块共享的全局状态”：
  - `child`（活跃子进程）必须继续单例，取消任务才能杀掉当前进程；
  - `active` / `finished` 必须仍由 `job-queue.ts` 单例持有，避免重复实例。
- 路由按顺序匹配，`/api/audio/upload` 的 POST/DELETE 需在同一个 route 内先判断 method，避免被其他 handler 吞掉。
- 若重构后出现回归，直接 `git checkout -- preview/src/separate/server` 回滚，不影响其它模块。

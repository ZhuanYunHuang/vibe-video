# 歌曲分离模块（前端交互）实施计划

## 一、目标

在现有 `preview/` 本地预览应用（Vite + React 19 + TS，127.0.0.1:5180）中新增「歌曲分离」工具页，让用户不再通过聊天窗口发歌，而是直接在网页内完成：

1. 拖拽上传歌曲，最多 5 个文件；
2. 一键测量 BPM 并展示；
3. 分离前可把 BPM 变速到指定值（`atempo`，保持音高），再交给 Demucs；
4. 分离模式可选：纯人声 / 人声+伴奏（2 轨）/ 四轨乐器分离；
5. 成品落到 `out/separate/<歌曲名>/`，页面内可试听、下载；
6. `work/` 目录不再被 git 跟踪。

## 二、现状分析（已确认）

- 前端只有 `preview/` 一个 React 应用，`preview/vite.config.ts` 已注册 `renderPlugin`，通过 Vite middleware 提供 `/api/render*` 接口（[render-plugin.ts](file:///d:/newDownload/project/vibe-video/preview/src/server/render-plugin.ts)）。新接口沿用同一模式。
- 渲染任务模型在 [render-job.ts](file:///d:/newDownload/project/vibe-video/preview/src/server/render-job.ts)：单任务、spawn 子进程、轮询状态、`taskkill /T /F` 取消、保留 `finished` 任务快照。分离任务按同样的结构实现。
- BPM 检测已有成熟脚本 [analyze-beat.mjs](file:///d:/newDownload/project/vibe-video/scripts/analyze-beat.mjs)，接收音频路径，内部用 Remotion 自带 ffmpeg 转 22050Hz 单声道，输出 `BPM / 首拍相位 / 音频时长`。直接复用，避免重写算法。
- Demucs 已安装：`C:\Users\Administrator\.local\bin\demucs.exe`；ffmpeg 在 `node_modules/@remotion/compositor-win32-x64-msvc/ffmpeg.exe`（无 ffprobe）。
- 网易云解密脚本已存在：[ncm-decrypt.mjs](file:///d:/newDownload/project/vibe-video/.trae/skills/audio-separation/scripts/ncm-decrypt.mjs)，用法 `node ncm-decrypt.mjs <input.ncm> <output.ext>`，解密后可读头部判断 MP3（`ID3` / `0xFF 0xEx`）或 FLAC（`fLaC`）。
- `.gitignore` 目前只有 `node_modules/`、`out/`、`.DS_Store`；`work/audio/gai-chaotianmen.mp3` **仍被 git 跟踪**（`git ls-files work` 可证），仅加 ignore 不够，必须从索引移除。
- 现有页面样式统一在 [ui.css](file:///d:/newDownload/project/vibe-video/preview/src/ui.css)，暗色霓虹风，橙 `#f97316` 为强调色；新页面复用变量与按钮风格。
- 项目是 React 项目，用户给出的 Vue 规则不适用；类型禁止 `any`，未知结构用 `unknown`。

## 三、总体设计

### 3.1 入口与路由

- `App.tsx` 按路径分流：`/separate` 时渲染 `<SeparatePage>`，其余逻辑不变（`?v=` 播放逻辑不受影响）。
- 首页 `home-head` 右侧新增一个入口按钮「歌曲分离工具 →」，点击 `window.history.pushState` 到 `/separate`；页面内「← 返回预览」回到 `/`。

### 3.2 服务端接口（新增 `audio-plugin`，仅 dev server）

所有接口挂在 `/api/audio` 前缀，逻辑分两个新文件：

- `preview/src/separate/server/audio-plugin.ts`：HTTP 路由、原始文件上传、Range 文件服务、错误 JSON；
- `preview/src/separate/server/audio-job.ts`：单批次任务队列、ffmpeg 预处理/变速、Demucs 分离、MP3 转码、成品落盘、取消与清理。

接口契约：

| 方法 | 路径 | 参数 | 返回 |
| --- | --- | --- | --- |
| POST | `/api/audio/upload?name=<encodeURIComponent>` | 请求体 = 文件原始字节（`application/octet-stream`） | `{ uploadId, name, storedName, format, sizeBytes }` |
| DELETE | `/api/audio/upload?uploadId=` | - | `{ ok: true }` |
| POST | `/api/audio/bpm` | JSON `{ uploadId }` | `{ bpm, phase, duration }` |
| POST | `/api/audio/separate` | JSON `{ items: [{ uploadId, mode, targetBpm? }] }` | `{ jobId, job }`（202） |
| GET | `/api/audio/job?jobId=` | - | 任务快照 |
| POST | `/api/audio/cancel` | - | `{ ok: boolean }` |
| GET | `/api/audio/file?jobId=&name=` | - | 音频流（支持 Range） |

约束：

- 上传大小上限 300MB；扩展名白名单：`.mp3 .wav .flac .m4a .aac .ogg .ncm`；
- 单批次 1–5 个 item，超过 5 个返回 400；已有批次在跑返回 409；
- `mode` 枚举：`vocals`（纯人声）/ `two-stems`（人声+伴奏）/ `four-stems`（四轨乐器）；
- `targetBpm` 可选，范围 40–300；提供时服务端自行测源 BPM（优先用缓存）再算变速比。

### 3.3 任务流水线（每个 item 串行）

1. **取源文件**：`work/upload/<uploadId>/` 下已存文件；`.ncm` 在上传阶段已解密为 `decoded.mp3|flac`，此处直接用解密结果。
2. **preparing**：ffmpeg 统一转 `44.1kHz / 立体声 / pcm_s16le` 到 `work/jobs/<jobId>/<slug>/source.wav`（规避 Demucs 对 mp4/m4a 容器报错）。
3. **变速（可选）**：目标 BPM 存在时，`ratio = targetBpm / sourceBpm`；用 `atempo` 链（`ratio > 2` 时拆多个 `atempo=2`，`ratio < 0.5` 时拆 `atempo=0.5`，最后一个用剩余比值），输出 `source-tempo.wav`。注意变速会改变时长，属预期。
4. **separating**：spawn Demucs：
   - `vocals` / `two-stems`：`--two-stems=vocals -n htdemucs --shifts 1 --overlap 0.25`；
   - `four-stems`：不带 `--two-stems`，默认输出 `drums / bass / vocals / other`。
   - 从 stderr 解析 tqdm 百分比（`/(\d{1,3})%/`），更新 item progress。
5. **encoding/delivery**：把需要的 stem 落到 `out/separate/<slug>/`：
   - 命名 `<slug>-<stem>.wav` 与 `<slug>-<stem>.mp3`（MP3 320k，`libmp3lame`）；
   - `vocals` 模式只交付 `vocals`；`two-stems` 交付 `vocals` + `instrumental`（Demucs 的 `no_vocals` 改名）；`four-stems` 交付 4 条；
   - 交付项记入 item.outputs，供前端试听/下载。
6. **done**：删除 `work/jobs/<jobId>/<slug>/` 临时目录。`work/upload/` 保留以便重跑，用户点删除或服务重启时清理（插件启动时清理超过 24h 的上传目录）。

取消：与 render-job 一致，Windows 用 `taskkill /PID <pid> /T /F` 终止 ffmpeg / demucs 进程树，标记 `canceled`，清理该 job 的 `work/jobs` 临时目录。

### 3.4 slug 与路径安全

- slug 由文件名（去扩展名）生成：仅保留 `[A-Za-z0-9._-]`，其余转 `-`，压缩连续 `-`，转小写并去首尾 `-`；为空则用 `song-<uploadId 前 6 位>`。
- 同一批次 slug 去重，重复加 `-2`、`-3`。
- 所有落盘路径必须 `path.resolve` 后校验位于目标根目录（`work/`、`out/separate/`）内；`/api/audio/file` 只允许返回该 job 登记过的文件名。

## 四、改动清单

### 1. `.gitignore`（修改）

在 `out/` 后新增一行 `work/`。

### 2. git 索引（命令，非文件）

```powershell
git rm --cached "work/audio/gai-chaotianmen.mp3"
```

说明：该文件已从磁盘删除但仍在索引中；`--cached` 只移除跟踪，不删除文件。不要提交，等用户要求时再提交。

### 3. `preview/vite.config.ts`（修改）

- 引入并注册 `audioPlugin({ projectRoot })`；
- `server.watch.ignored` 增加 `**/work/**`，避免上传/分离写文件触发 Vite 热更新抖动。

### 4. `preview/src/separate/server/audio-plugin.ts`（新增）

- 复用 `render-plugin.ts` 的 `json()`、`readJson()`（限制 JSON 体积 64KB）与 Range 服务写法，但按音频 MIME 做映射（`audio/wav`、`audio/mpeg`、`audio/flac`、`audio/mp4`）。
- 上传：流式写入 `work/upload/<uploadId>/<safeName>`，超过 300MB 中断并删半成品；`.ncm` 上传后立即 spawn 解密脚本，读输出头部判断 `mp3/flac` 并改名为 `decoded.<ext>`，失败返回 400。
- `/api/audio/bpm`：定位上传文件后 spawn `process.execPath scripts/analyze-beat.mjs <file>`（cwd=projectRoot，120s 超时），正则解析 `BPM\s+([\d.]+)`、`首拍相位\s+([\d.]+)s`、`音频时长\s+([\d.]+)s`；结果按 uploadId 缓存（Map）。
- 删除上传时同时清 bpm 缓存与目录。
- 注册 `server.httpServer?.once("close")` 与 `process.once("exit")` 调用 job 的 `killActive`。
- 导出 `audioPlugin({ projectRoot })`。

### 5. `preview/src/separate/server/audio-job.ts`（新增）

- 导出类型：`SeparateMode`、`SeparateItemInput`、`AudioJobSnapshot`、`AudioJobItem`、`AudioOutput`。
- 内部执行器：单活跃批次 + `finished` Map（保留最近任务快照）；快照结构见下。
- 工具函数：`findFfmpeg()`（扫描 `node_modules/@remotion/compositor-*`）、`findDemucs()`（优先 `C:\Users\Administrator\.local\bin\demucs.exe`，其次 `DEMUCS_PATH` 环境变量，最后 `demucs`）、`runFfmpeg(args)`、`runDemucs(args, onPct)`、`killProcessTree(pid)`、`slugify`、`makeAtempoChain`。
- 导出 `startBatch`、`getJob`、`getActiveStatus`、`getFileForJob(jobId, name)`、`cancelBatch`、`killActive`。
- 快照结构（前端直接消费）：

```ts
type AudioJobItem = {
  uploadId: string;
  name: string;
  slug: string;
  mode: SeparateMode;
  targetBpm?: number;
  bpm?: number;            // 服务端测得的源 BPM
  status: "pending" | "preparing" | "separating" | "encoding" | "done" | "error" | "canceled";
  stageLabel: string;
  progress: number;        // 0-100
  error: string | null;
  outDir: string | null;   // 相对项目根，如 out/separate/xxx
  outputs: AudioOutput[];  // { stem, label, wav, mp3, wavUrl, mp3Url }
};

type AudioJobSnapshot = {
  jobId: string;
  status: "running" | "done" | "error" | "canceled";
  stageLabel: string;
  progress: number;
  startedAt: number;
  finishedAt: number | null;
  items: AudioJobItem[];
  logTail: string[];       // 最近 20 行
};
```

- 总体进度 =（已完成 item 数 + 当前 item progress/100）/ item 总数 × 100。
- 单项失败不中断整批：标记 `error` 后继续下一首。

### 6. `preview/src/separate/useSeparation.ts`（新增，hook）

- 状态：`files`（uploadId/name/size/format/bpm/targetBpm/mode/状态）、`job`、`error`、`busy`、`uploading`。
- 方法：
  - `addFiles(FileList | File[])`：校验数量（总数 ≤5）、扩展名白名单、大小 ≤300MB；逐个 `fetch("/api/audio/upload?name=...", { method:"POST", body:file })`；失败的文件从列表剔除并提示；
  - `removeFile(uploadId)`：调 DELETE 并更新列表；
  - `measureBpm(uploadId)`：POST `/api/audio/bpm`，写回 `bpm`；
  - `start()`：POST `/api/audio/separate`，提交 `items`（只传 uploadId/mode/targetBpm）；
  - `cancel()`：POST `/api/audio/cancel`；
  - 轮询 `/api/audio/job?jobId=`，900ms 一次，`done/error/canceled` 停止（与 `useRenderJob` 一致）；
  - `resetJob()`：清空任务结果与文件列表（保留上传）。
- 卸载时清定时器。

### 7. `preview/src/separate/SeparatePage.tsx`（新增）

布局（自上而下）：

1. 顶部：返回按钮、标题「歌曲分离」、副标题（Demucs htdemucs · 成品落 out/separate/）；
2. 拖拽区：`onDragOver` 阻止默认、`onDrop` 取文件；点击触发隐藏 `<input type="file" multiple accept=".mp3,.wav,.flac,.m4a,.aac,.ogg,.ncm,audio/*">`；显示「已选 n/5」；
3. 文件卡片列表（`files.map`，符合项目「重复结构用循环」约定）：文件名、大小、删除按钮；BPM 行（「测量 BPM」按钮 → 显示 `128.0 BPM`，或「未测」）；「目标 BPM」数字输入（40–300，占位「原速」，仅当有源 BPM 时可填，留空=不调整）；模式下拉（`v-for` 式 map：纯人声 / 人声+伴奏 / 乐器四轨），默认「人声+伴奏」；
4. 操作区：主按钮「开始分离（n 首）」、任务运行时的「取消」；总进度条与阶段文案；单文件进度列表（排队中 / 变速 / 分离中 xx% / 转码 / 完成 / 失败 + 错误信息）；
5. 结果区：每个完成项列出 stem，`<audio controls src=...>` 试听，WAV / MP3 下载链接（`<a href download>`），显示成品相对目录。

交互细节：

- 上传中禁用「开始分离」；任务运行中禁止增删文件与改参数（避免语义错乱）；
- 目标 BPM 未测源 BPM 时置灰并提示「先测 BPM」，服务端仍兜底自动检测；
- 最多 5 个：超出时提示并忽略多余文件；
- 空列表时主按钮禁用。

### 8. `preview/src/App.tsx`（修改）

- `readRoute` 增加 `page` 字段（`window.location.pathname === "/separate"`）；
- 路由分支：`page === "separate"` → `<SeparatePage onBack={() => go(null)} />`；
- 首页头部新增入口按钮（`goSeparate`），样式复用 `button`；
- 保持 `?v=` 播放逻辑不变。

### 9. `preview/src/separate/separate.css`（新增）

新增 `.sep-page`、`.sep-head`、`.sep-drop`（虚线边框 + 拖拽高亮 `.over`）、`.sep-file`、`.sep-bpm`、`.sep-mode`、`.sep-actions`、`.sep-progress`、`.sep-item`、`.sep-outputs`、`.sep-audio` 等类；沿用 `--panel/--line/--accent/--ok/--err` 变量，宽度自适应，900px 以下单列。首页入口按钮的 `.home-meta .home-tool` 仍留在 `ui.css`。

## 五、关键决策与假设

| 决策 | 结论 | 理由 |
| --- | --- | --- |
| BPM 调整语义 | 分离前用 `atempo` 变速到目标 BPM（保持音高） | 用户已确认 |
| 成品目录 | `out/separate/<slug>/` | 用户已确认；仍在 `out/` 下，符合 Skill 铁律 |
| .ncm | 支持，上传时复用现有解密脚本 | 用户已确认 |
| 上传协议 | 原始字节 body + query 文件名，不用 multipart | 避免引入 busboy/multer 依赖，现有 middleware 易扩展 |
| BPM 算法 | spawn 现有 `analyze-beat.mjs` 并解析 stdout | 单一实现来源，避免复制算法 |
| 模式 | 每个文件独立选择模式与目标 BPM | 一批 5 首可混合处理 |
| 并发 | 整批串行、同一时间只允许一个批次 | Demucs 吃 CPU，串行稳定、状态清晰 |
| 交付格式 | 每条 stem 同时给 WAV + 320k MP3 | 与 audio-separation Skill 约定一致 |
| 上传缓存 | 保留在 `work/upload/`，删除按钮或重启清理 24h 前目录 | 支持重复测 BPM / 重跑；`work/` 已忽略 |
| 临时目录 | `work/jobs/<jobId>/`，完成后/取消后删除 | Skill 要求 work 只放临时件且用完即删 |

## 六、验证步骤

1. **类型检查**：`npm run typecheck:preview` 通过（无 `any`）。
2. **git 状态**：`git status --short` 中不再出现 `work/` 下的未跟踪文件；`git ls-files work` 为空。
3. **启动**：`npm run preview`，首页出现「歌曲分离工具」入口。
4. **上传**：拖拽与点选各测一次；用 `work/` 下现有 mp3 或 ffmpeg 生成 15s 测试音频；验证第 6 个文件被拒绝、非白名单扩展名被拒绝。
5. **BPM**：点「测量 BPM」，返回合理数值并展示。
6. **三种模式**：分别跑纯人声 / 人声+伴奏 / 四轨，检查：
   - `out/separate/<slug>/` 下文件齐全、命名正确；
   - 页面可试听、可下载；
   - 原速与设目标 BPM 两种情况的时长变化符合预期（目标 BPM 更大 → 时长变短）；
   - `work/jobs/` 已清空，`work/upload/` 仍有源文件。
7. **取消**：分离中点取消，进程被终止、状态为「已取消」、临时目录被清理。
8. **异常**：上传伪装扩展名文件（如 .mp3 实为视频）应报错并给出可读提示；Demucs 不存在时提示安装路径。

## 七、不做的事

- 不新增 npm 依赖（不引入 upload 中间件、UI 库）；
- 不改动 `src/` 视频工程与 `public/` 渲染素材；
- 不做用户系统、持久化数据库、历史任务列表（刷新即重置）；
- 不自动提交 git。

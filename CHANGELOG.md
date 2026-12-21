# 变更记录

本项目遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

## [0.9.5] - 2026-12-21

基线 `0.9.4`（`83107fc`）。新增《「双路检索互校」与「家长/学生多档案」实施说明书》两项能力（双路检索互校 + 多学习档案），不改判题主逻辑/七类错因/强制确认/艾宾浩斯/题库只读/公共题池去标识化共享等红线行为；旧 `db.json` 与旧定位快照零迁移。

### 新增：双路检索互校（题库指纹 + 向量召回）

- **配置与嵌入**：`env.ts` 与 `.env.example` 新增 `DUAL_RETRIEVAL / EMBEDDING_PROVIDER / EMBEDDING_BASE_URL / EMBEDDING_KEY / MODEL_EMBEDDING / EMBEDDING_TIMEOUT_SEC / EMBEDDING_BATCH_SIZE / VECTOR_TOP_K / VECTOR_HIT_THRESHOLD / VECTOR_MARGIN / DUAL_INDEX_FILE`（全部有默认值）；新增 `gateway/embed.ts`（OpenAI 兼容 `/embeddings`，批 ≤64、超时、指数退避重试 ≤2，日志只记模型/条数/耗时）；**不加入 `Role/ALL_ROLES`，不参与 `healthCheck()` 的 `live_ready`**。
- **纯函数与索引**：新增 `locate/dual.ts`（候选合并稳定排序、`F_PASS/V_PASS/agree`、判定矩阵、展示 Top3）；新增 `locate/dual-index.ts`（`DATA_DIR/index/dual-retrieval.json`、性能元数据 `version/model/dim/source_digest/user_digest/built_at`、Float32 base64 条目、摘要变化自动重建、公共题池异步补嵌入、单飞锁 + 30s 冷却、写盘失败只置 `error` 降级不崩溃、启动后台预热）。
- **定位服务**：`locate/service.ts` 替换占位 `dual`：精确命中不调用嵌入（`decision:'exact'` / `enabled:false`）；非精确走 F 路（题库+公共题池文本相似度，TopK≥5）与 V 路（题干向量余弦）；两路一致且过阈值 → `dual_confirmed`（复用题库解、写两路分数/边际/模型名、不调 reason）；不一致/仅单路过阈值 → `needs_review`（候选 Top3 进 `dual_retrieval.candidates`，走官方/模型解，notice 写「双路检索未达成一致，未自动复用题库原解」）；两路均不过阈值 → `miss`；向量不可用 → `degraded_single`（保持 F 路原阈值、`vector_score` 全 `null`、reason 写明原因）。
- **人工裁定接口**：新增 `POST /api/locate/choice`（`routes/locate.ts`）：校验 owner/定位缓存/`needs_review`/候选集合/未批改；选定后覆盖定位缓存为 `hit:true, matched_by:'manual', decision:'manual_confirmed'` 并保留 `manual_choice`；错误码 404 `NOT_FOUND`、400 `CANDIDATE_NOT_FOUND`、409 `ALREADY_GRADED`、400 `MISSING_FIELDS`；返回脱敏（`derivation: []`）。
- **接口与前端**：`/api/meta` 增加 `features.dual_retrieval` 与 `dual_status`（非敏感）；`/api/ledger/:grade_task_id` 的 `locate` 追加 `meta`；`types.ts` / `web/lib/types.ts` 的 `matched_by` 扩为 `exact|dual|fingerprint|manual|none`，`dual_retrieval` 增加可选 `decision/channels/manual_choice` 与候选分数；新增 `components/LocateChoiceCard.tsx`；`useFlow` 增加 `locating` 阶段（`needs_review` 暂停自动批改，选候选→`locateChoice`→批改；「都不是」直接按模型解批改）、`hydrateFromTask` 使用真实 `locate.meta`；`GradeView` 显示定位方式/双路徽标/原因/两路分数/决策标签与 `degraded_single` 可见降级说明。

### 新增：家长/学生多学习档案

- **存储**：`store/db.ts` 新增 `LearnerProfileRec` 与 `profiles` 表（`empty()` 添加），`UserRec.default_profile_id?`；新增 `ensureDefaultProfile / findDefaultProfile / listProfiles / countActiveProfiles / insertProfile / updateProfile / setDefaultProfileId / getProfile`；既有按 `owner_id` 的查询签名不变。
- **业务与鉴权**：新增 `profiles.ts`（默认档案 `owner_id = profile_id = account_id` 零迁移；新建 `profile_id = owner_id = newId('pf')`；名称 1–20 字、同账号未归档不重名、未归档上限 5、归档软删可恢复、默认不可归档、跨账号 404）；新增 `owner.ts`（`OwnerPrincipal`、`requireAccount`、`requireOwner`：读 `X-Profile-Id`，无 header → 默认档案并惰性补建；有 header → 必须归属当前账号且未归档，否则统一 404 `PROFILE_NOT_FOUND`，不回退默认档案继续写）；`auth.ts` 的 `requireUser` 保持账号级兼容；新账号注册即创建默认档案。
- **路由与配额**：新增 `routes/profiles.ts`（GET/POST/PATCH/DELETE，写后 `settle()`）；`flow/pdf/records/feynman/review/ledger/similar/asr` 迁移 `requireOwner`；`/api/auth/login`、`/api/auth/me` 追加 `profiles / default_profile_id`；模型配额与 PDF 配额改用 `account_id`；公共题池 `user_questions.owner_id` 写账号 id 且不按档案过滤；`/api/export` 默认当前档案并带 `profile`，`?all=1` 返回 `{ exported_at, version, user, profiles: [{ profile, data }] }`（含已归档）；PDF 封面/内容指纹使用档案名。
- **前端**：`api.ts` 注入 `X-Profile-Id`（含上传 XHR / PDF 下载）、新增 `profiles*/locateChoice/exportAll`；`App.tsx` 登录/恢复后先取档案确定 `activeProfileId` 再渲染业务页（`key={activeProfileId}` 重挂载；进行中流程禁切并提示；切换重置流程并跳安全页；失效记住档案回退默认并提示）；新增 `ProfileSwitcher`、`ProfileManager`；`SettingsPanel` 区分账号/当前学习档案并支持导出当前档案或全部档案；`CORS` 预检允许 `X-Profile-Id`；`useFlow` 轮询/确认流程带世代守卫、重置释放对象 URL。

### 测试与文档

- 新增 `tests/unit/dual-retrieval.test.ts`（12 例）、`scripts/qa-dual-retrieval.ts`（`pnpm run test:dual`，35 项）、`scripts/qa-profiles.ts`（`pnpm run test:profiles`，56 项）；`scripts/fake-upstream.ts` 增加 `/v1/embeddings`（16 维确定性向量）、`/_stats`、`/_reset`、`/_embed_plan` 与 `REASON_JSON.total_steps`。
- 新增 `docs/dual-retrieval.md`（判定矩阵、配置表、索引与对账、阈值校准记录）；`docs/identity-provider.md` 增加「账号层与档案层」；README 删除「双路检索互校 / 家长·学生多档案未实现 / 单档案」表述并更新版本。

### 验证

- `pnpm run test:unit`：133/133；`pnpm run test:dual`：35/35；`pnpm run test:profiles`：56/56；server typecheck、web `tsc --noEmit`、`pnpm run build`、`check:secrets` 全部通过。
- 既有回归：`test:fixes` 42/42、`test:full` 8/8、`test:multi` 21/21、`test:pdf` 20/20、`test:errors` 4/4、`test:locate/review/templates/symbols(8/8)/similar/similar-online/wrong-steps(32/32)/v094(26/26)/e2e` 通过；`test:ui` 桌面 + 手机通过；`test:identity`（独立 DATA_DIR）通过。

### 兼容性

- 旧 `db.json` 无需迁移：首次访问自动生成唯一默认档案（`owner_id === account_id`）；旧客户端/旧脚本不带 `X-Profile-Id` 行为不变。
- 向量通道未配置/演示模式/关闭/上游失败时自动降级为文本相似度单路（`degraded_single`），不伪造向量分；rdfz 托管环境默认关闭向量路（`vector_state='disabled'`）。

## [0.9.4] - 2026-12-21

基线 `0.9.3`（`e47650b`）。按《公开站点走查报告与修复任务清单-20261221》修复 coze 站与 rdfz 课件暴露的判定、公式、分流、文案与导出问题；不改接口字段与数据结构，旧记录兼容。

### 修复内容

- **逐步判定误判（B-2 / T0）**：`modules/steps/audit.ts`、`modules/judge.ts`、`grade/service.ts` 删除「比较符序列不同 → 直接 `wrong/符号错误` 并跳过核验」的早退规则；新增 `lib/math-direction.ts` 的 `isReversedComparison()`，仅在「同一组对象、比较方向真的写反」时判符号错误（支持推导分句、左右互换、`≥` 与 `<` 等），其余交给字符串/SymPy 等价或模型按判据核验，模型不可用时返回 `partial`。`AUDIT_PROMPT` 补充漏解/推理链断裂/概念误用/审题/计算失误的口径。
- **模型公式 `$` 定界符（B-3 / T1）**：新增 `lib/math-delims.ts` 的 `stripMathDelims()`（剥 `$…$`、`$$…$$`、`\(…\)`、`\[…\]`，保留 `\$`）；`gateway/live.ts` 解析解题/直答结果时清洗 `answer`、`nodes[].formula`、`derivation[].latex`，`steps/normalize.ts` 规范化标准解答案与节点，`gradeConfirmed` 入库前兜底清洗；前端 `lib/mixed.ts` + `components/Tex.tsx` 渲染前同样剥离，兼容旧 `$` 记录。
- **带步骤填空题直答绕过判分（B-4 / T2）**：`modules/direct-answer.ts` 新增 `shouldDirectAnswer()`（选择/填空/判断且无手写步骤）；`routes/flow.ts` 识别分流与 `/api/solutions/confirm` 校验同步调整，带手写步骤的填空题仍走双通道互校 → 回显确认 → 逻辑分步 → 逐步判分 → 错因/费曼；`/api/direct-answers` 对带步骤题目返回 400 `NOT_DIRECT_TYPE`；前端 `isDirectQuestion()` 同步（`store/useFlow.ts`、`pages/MultiResultView.tsx`）。
- **次生错误列表（B-11 / T3）**：`grade/service.ts` 抽出 `collectSecondaryErrors()`，只保留 `step > 首错步` 的条目、兜底不再用 `i+1` 猜步号（`stepIdx` 为空丢弃）、同一步去重（优先带标签）、按步号升序。
- **OCR 技术告警（B-5 / T4）**：确认页不再展示「印刷体通道未返回版面坐标 / 逐块置信度为占位值」两条技术告警，改为服务端 `logger.debug` 记录。
- **内部文案泄露（B-6 / T5）**：`locate/service.ts` 去除「接口桩 / 下一迭代 / 联调」；批改页「双路互校」仅在启用时展示；台账详情来源枚举映射为「题库命中 / 我的错题库 / 官方题库检索 / 联网检索 / 模型解答」。
- **导出 PDF 降级（B-7 / T6）**：新增 `GET /api/pdf-capability`；批改页、台账详情、台账合订按能力显示「导出 PDF」或「导出可打印页（HTML）」，提示与文件名同步，不再暴露「本机未装 Chrome/Edge / 服务端未装渲染器」。
- **测试**：新增 `tests/unit/step-audit-v094.test.ts`（9 例）与 `scripts/qa-v094.mjs`（26 条断言，`pnpm run test:v094`）；`RecognizeView` 贴士文案改为原图直传/带步骤仍判分口径。

### 验证

- `pnpm run test:unit`：121/121；`pnpm run test:symbols`：7/8 命中（通过线 ≥6）；`pnpm run check:formulas`：2627 题 / 18177 字段 0 失败；server typecheck、web `tsc --noEmit`、`pnpm run build`、`check:secrets` 通过。
- mock 实例：`test:fixes` 42/42、`test:full` 8/8、`test:multi` 21/21、`test:pdf` 20/20、`test:ui` 桌面 + 手机通过、`test:errors` 4/4、`test:v094` 26/26。
- live 抽检：样本 5 全对（三步成立、无错因、`confidence 0.9`）；样本 1（步1 符号错误 / 步2 成立 / 步3 跳步）；样本 2（首错步 2、条件遗漏）；样本 3（`fill_blank` + 2 步走确认，答案 `(1,3)`、首错步 1、概念误用）；样本 7（走确认，答案 `2m+n`）；样本 8（步1 成立、答案正常渲染、无 `$` / 无「公式格式有误」）。

### 兼容性

- 不新增/改名接口字段与数据结构；旧 `db.json` 直接兼容；旧记录中带 `$` 的公式字段由渲染层兜底清洗。
- 带手写步骤的选择/填空题进入确认页属于预期行为变化（仅当无手写步骤时才直接出答案）。

## [0.9.3] - 2026-12-20

基线 `0.9.2`（`18822b5`）。把尚未导入正式站的春季第 5–7 讲题库（64 题）经管理接口导入正式题库，并补齐新专题 `complex` 的类型、校验、界面与文档登记；同步重建知识标签词表。

### 修改内容

- 题库数据：`assets/bank/questions.json` 由 937 题增至 **1001 题**（经 `imp_20261220_001` 提交，`insert 64 / update 0 / unchanged 0`，预检 `E=0 W=0`）。新增题目为春季第 5–7 讲：复数 `M-CPX-001～031`（31 题，专题 `complex`）与解三角形 `M-TRI-079～111`（33 题，专题 `triangle`）。
- 新增专题枚举 `complex`：`apps/server/src/types.ts`（`Topic`）、`apps/server/src/bank/loader.ts`（`TOPIC_VALUES`）、`apps/server/src/bank/import.ts`（`TOPICS`）、`apps/web/src/pages/BankView.tsx`（`TOPIC_LABEL` 显示「复数」）、`scripts/build-bank-file.mjs`、`scripts/build-tag-dict.mjs`。
- 规范文档：`docs/question-bank-data-spec.md` §4.4 补录 `complex`（复数：概念、四则运算、几何意义；春季 5–6）。
- 知识标签词表：重建 `assets/bank/knowledge-tags.json`，原始标签 1182 种 → 156 个规范标签 / 1042 个别名（原 155 / 1007），映射率 100%，单词条占比 0。
- 本地台账：`data/bank/` 保留本次备份 `questions.20261220T125035.json`、导入报告与审计日志（不入库）。

### 导入后统计

- 专题：`complex` 31；`triangle` 214 → 247；其余 14 个专题不变，共 16 个专题。
- 难度：1/2/3 = 124 / 439 / 438；题型：`solution` 176 / `single_choice` 447 / `fill_blank` 272 / `multi_choice` 106；题图仍为 57 处（本次新增题无题图）。

### 验证

- 导入预检：`total=64 valid=64 E=0 W=0`，`preview={insert:64, update:0, unchanged:0, skip:0}`；提交后 `/api/admin/bank/stats` 显示 `total=1001`，`/api/bank/questions?topic=complex` 返回 31 题。
- `pnpm --filter @cuoti/server typecheck`、`pnpm --filter @cuoti/web exec tsc --noEmit`、`pnpm run build`、`pnpm run check:secrets` 全部通过。
- `pnpm run test:unit`：112/112 通过（使用独立 `DATA_DIR`）；`pnpm run check:formulas`：1001 题 / 6216 字段，0 失败；`node scripts/build-tag-dict.mjs --check` 通过。
- 页面标题随 `package.json` 自动变为 `错题本 · 费曼融合 V0.9.3`。

### 兼容性

- 仅新增题库数据与专题枚举，不修改判题口径、接口字段与数据结构；旧 `db.json`、旧记录与既有题目无需迁移。

### 追加（同日，版本不变）：物理题库导入与物理学科支持

- 题库数据：`assets/bank/questions.json` 由 1001 题增至 **2627 题**（89 个物理专题文件合并为 `data/bank/inbox/x物理题库89专题1626题.json`，经 `imp_20261220_002` 预检 1626/1626 有效、0 错误后 `upsert` 提交，`insert 1626 / update 0`）。新增物理题 `P-*` 共 1626 题，覆盖高一至高二 89 个物理专题（力学、电磁学、电路实验、热学、光学、近代物理等）。
- 新增物理学科：新增 `apps/server/src/bank/topics.ts` 统一登记数学 16 + 物理 89 个专题；`Question.subject` 扩为 `math | physics`；导入器按学科校验（`E-SUBJECT`）；`/api/bank/questions` 支持 `subject` 参数，`/api/meta` 返回 `physics_questions`；题库页新增「物理」页签（89 个专题中文筛选）；类似题候选按已定位题目的学科隔离。
- 题图：物理题图 1240 处复制至运行目录 `data/bank/figures/`（全库 57 → 1297 处，`/figures/` 挂载实测 200；运行目录不入库，新环境部署需随题库一并放置），备份 `questions.20261220T140022.json`。
- 公式渲染规范化：物理题库裸排中文上下标（`F_总`、`M_羲和`、`L_{有效}` 等）统一为 KaTeX 可渲染的 `_{\text{…}}` / `^{\text{…}}` 形态，共修正 302 题 / 1083 处（填空横线 `____` 加保护，不改题目语义）。
- 验证：`pnpm run check:formulas` 全库 **2627 题 / 18176 字段 0 失败**（修复前 227 处失败片段、56 题）；`test:unit` 112/112（独立 `DATA_DIR`）、server typecheck、web `tsc --noEmit`、`pnpm run build`、`check:secrets` 全部通过；本地服务 `/api/meta` 返回 `math_questions=1001 / physics_questions=1626`。
- 兼容性：仅新增题库数据与 `subject` 枚举扩展，判题口径、接口字段与旧记录均不变。

### 追加（2026-12-21，版本不变）：题库数据同步（第 1–8 批 63 项 + 第 9–16 批已办项）

- 按源题库 `D:\题库\题库数据` 同步第 1–8 批（63 项）与第 9–16 批已办订正到 `assets/bank/questions.json`：相对扣子库 HEAD 变更 **137 题**（题干 13、解析 115、选项 10、答案 6、标准解 55、推导 18、题图字段 14、知识点 1、提示 2、更新时间 97）；主库同时提交工作区已有的 35 题物理订正（相对主库 HEAD 合计 163 题）。题库总量仍为 **2627 题**（数学 1001 + 物理 1626，题目 ID 无增删）。
- 补全 8 题 `answer` 与 `standard_solution.answer` 不一致（P-LOR-010/011/014、P-CIR-020/021、P-EMC-012、P-ESP-006、P-ESQ-002）：同步标准解答案并改正节点内旧答案表述；全库 2627 题两处答案逐题一致。
- 新增订正文本统一中文下标（`_{\text{…}}`）与错因中文映射；`check:formulas` 全库 **2627 题 / 18177 字段 0 失败**（同步前 3 处失败）。
- 运行题图 `data/bank/figures/` 同步 21 张（本轮重裁/替换），1297 张引用题图与源文件哈希一致（运行目录不入库）；重建 `assets/bank/knowledge-tags.json`（156 规范标签 / 1043 别名，`绝对值不等式` 入表）。
- 验证：主库与扣子库 `assets/bank/questions.json` 逐字节一致（`sha256 cf389d59…`）；题目 ID 0 缺失 0 多余、答案一致性、题图完整性、`test:unit` 112/112 通过。
- 未完成：第 9–16 批 149 项仍有源端待办（见 `D:\题库\题库数据\全库验证订正任务清单（第9-16批·149项）.md`）；题图仍不随公开仓库与扣子构建包发布。
## [0.9.2] - 2026-12-20

基线 `0.9.1`（`cc1d2ae`）。移除拍照后的裁剪/压缩流程，改为原图直传；经真实 OCR 接口基准测试达标，保留 OCR 通道。

### 修改内容

- 删除 `apps/web/src/components/CropStep.tsx`、`apps/server/src/lib/normalize.ts`、`tests/unit/photo-quality.test.ts`。
- `apps/web/src/lib/image.ts`：精简为 `prepareRawImage()`（仅读取尺寸与 8×8 感知哈希，直接返回原始 `File`，不裁剪、不旋转、不增强、不压缩）；删除 `prepareImage/detectContentRect/cropToPrepared/analyzePhoto/classifyPhotoMetrics/enhanceCanvas` 等裁剪与质检函数。
- `apps/web/src/store/useFlow.ts`：移除 `pendingCrop/applyCrop/cancelCrop/replacePendingCrop`；`pickFile` 校验 12MB 上限后直接 `prepareRawImage → runPipeline` 上传并识别；`runPipeline` 移除 `cropped` 参数与裁剪状态。
- `apps/web/src/pages/UploadView.tsx` / `RecognizeView.tsx` / `FeynmanView.tsx`：移除框选页入口与相关文案，上传阶段文案改为「上传原图 / 不裁剪不压缩」；费曼复做照片同样原图直传。
- `apps/web/src/lib/api.ts` / `apps/server/src/routes/flow.ts`：删除 `cropped` 上传参数；`/api/uploads` 仅用 sharp 校验可解码并读取宽高，**直接保存上传原始字节**与原始 MIME（JPG/PNG/WebP），不再裁剪背景、缩放或重编码；响应移除 `cropped / auto_trimmed / normalize_ms`；`/api/images/:id` 按记录 MIME 返回。
- `scripts/qa-errors.ts` / `scripts/qa-fixes.ts`：错误态断言改为「选图直接上传识别、无裁剪页」；新增原图落盘字节与上传一致、MIME 保持的断言。

### OCR 接口端到端测试（未触发下线条件，保留 OCR）

真实 `GLM-5.3-Flash` OCR 通道（`call('ocr')`，含空白检测与输出解析）在 4 张正常题目样本图上实测：

| 样本 | 耗时 | 公式数 / LaTeX 可解析 | 错误 |
|---|---|---|---|
| s1-exp-compare.png | 4568 ms | 6 / 6 | 无 |
| s2-exp-equation.png | 7710 ms | 8 / 8 | 无 |
| s3-exp-anchor.png | 3241 ms | 6 / 6 | 无 |
| s5-log-eval.png | 4818 ms | 4 / 4 | 无 |

结论：4/4 次均 <10 秒（3.24–7.71s），LaTeX 可解析 24/24，题干信息与样本一致，满足验收标准，因此**不删除** OCR 模型接口及相关调用、配置、依赖和错误处理，识别继续走「OCR + 视觉」双通道。

### 验证

- `pnpm run test:unit` **112/112**（移除 6 条照片质检旧测）；server typecheck、web `tsc --noEmit`、`pnpm run build`（标题注入 `V0.9.2`）、`check:secrets` 通过。
- 隔离 mock 实例：`test:fixes` **42/42**（含原图字节一致校验）；`test:full` 8 样本闭合；`test:ui` 桌面 + 手机全流程无横向溢出与报错；`test:errors` 4/4。

### 使用影响

- 用户选图后不再进入裁剪/旋转/照片质检页，直接上传原图并识别；无需迁移旧数据。
- 原图上传上限 12MB；服务端按原始格式保存，存储占用按原图大小计；如需更高识别成功率，可在 `.env` 调整 `OCR_TIMEOUT_SEC` / `VISION_TIMEOUT_SEC`。

## [0.9.1] - 2026-12-20

基线 `0.9.0`（`a5e2539`）。修复模型超时/中止仅显示英文 `This operation was aborted` 与旧版外壳缓存问题；无判题口径或数据结构变更。

### 修复内容

- `apps/server/src/gateway/live.ts`：新增 `normalizeModelError()`，`AbortError/TimeoutError` → 504 `MODEL_TIMEOUT`（「模型响应超时（N 秒）」+ 中文重试建议），网络失败 → 502 `MODEL_NETWORK`，非 JSON 响应 → 502 `MODEL_BAD_RESPONSE`，未知异常不裸露原始英文；`postChat` 覆盖请求与响应体读取阶段的中止；`liveAsr` 超时映射为 504 `ASR_TIMEOUT`。
- `apps/server/src/tasks.ts`：未归一化中止/超时异常兜底返回中文「处理超时，请重试」。
- `apps/server/src/gateway/index.ts`：`MODEL_NETWORK` 纳入指数退避重试（视觉通道仍只尝试一次）。
- `apps/web/src/lib/api.ts`：`request()` 捕获网络连接失败与非 JSON 响应，转为中文可展示错误。
- `apps/web/src/pages/RecognizeView.tsx`：识别运行超过 45 秒时显示「仍在处理…请勿关闭页面」，说明复杂手写题可能需 1–2 分钟。
- `apps/web/vite.config.ts` / `apps/web/index.html`：构建时用根 `package.json` 版本替换 `%APP_VERSION%`，页面标题自动显示 `错题本 · 费曼融合 V0.9.1`（此前残留 V0.4）。
- `apps/server/src/index.ts` / `apps/web/public/sw.js` / `apps/web/src/main.tsx`：`index.html` 与 `sw.js` 响应 `Cache-Control: no-cache, no-store, must-revalidate`；SW 导航 network-first 超时 3s→6s；回到前台主动 `reg.update()` 检查新版本。
- 新增 `tests/unit/model-errors.test.ts`（6 例）。

### 验证

- `pnpm run test:unit` **118/118**；server typecheck、web `tsc --noEmit`、`pnpm run build`、`check:secrets` 通过。
- 假上游挂起实测：识别任务失败为 `code=MODEL_TIMEOUT`、`message=模型响应超时（N 秒）`，无 `aborted` 英文串；首页标题 `V0.9.1` 且首页 / `sw.js` 返回 no-cache；隔离 mock 实例 `test:ui` 桌面 + 手机全流程通过。

### 使用影响

- 模型超时后照片保留，可在恢复卡点「重新识别」重试，无需重拍；频繁超时可调大 `.env` 的 `VISION_TIMEOUT_SEC`（默认 90，建议可设 120）。
- 微信内置浏览器仍显示旧页面（如 V0.8.0）时，重新进入或刷新一次获取新外壳；本版无数据迁移。

## [0.9.0] - 2026-12-20

基线 `0.8.9`（`54648f5`）。本轮修复确认页步骤内容「乱码」并升级费曼讲解页（展示原题 + 拍照上传复做过程 + 文案改名）；新增字段均为可选/只增不改，旧数据可直接使用。

### 确认页步骤乱码修复

- `apps/web/src/lib/mixed.ts`：新增 `humanizeLatex()`，把 KaTeX 无法解析的公式降级为可读文本（`\ge→≥`、`\le→≤`、`\ne→≠`、`\frac{a}{b}→(a)/(b)`、`m^{2}→m²`、`x_{1}→x₁`、`\sqrt{x}→√(x)`、`\text{…}` 取内容等），未闭合/未知命令也有可读兜底。
- `apps/web/src/components/Tex.tsx`：失败降级由「显示 LaTeX 源码」改为 `humanizeLatex` 可读文本 + 保留「公式格式有误」标记；新增 `canRenderTex()` 预检；`MathText` 对预检失败且含中文/全角符号的 math 片段整段按纯文本渲染，不再误挂红标。
- `apps/server/src/modules/steps/segment.ts`：`buildLogicalSteps()` 合并行时做 text/latex 分离清洗（`cleanTextParts`）——纯公式行（无中文且已有 latex）只并入 `latex`，`text` 仅保留中文叙述与可读文字。
- `apps/web/src/components/StepCard.tsx` / `styles/app.css`：text 为空但有 latex 时不再显示「（未填写文字）」；`.step-line` 增加 `min-width:0`、`overflow-wrap:anywhere`、`.katex` 正常换行、公式预览限宽横向滚动。
- 新增 `tests/unit/formula-fallback.test.ts`（6 例：可读化、未闭合公式、空输入、混排切分、步骤清洗与不丢文本）。

### 费曼页：原题展示 + 复做过程拍照上传 + 文案统一

- 服务端 `modules/feynman/service.ts`：`loadCtx()` 新增 `image_id`（沿 `grading → confirm → recognition.image_id` 回查，复制错题回溯 `copied_from`，限深 3）；`SessionView` 新增 `context: { stem, image_id }`，`startSession` / `getSessionView`（`/api/feynman/start`、`/api/feynman/:session_id`、`/api/feynman/by-grade/:grade_task_id`）均下发；旧记录缺失时回退空值不报错，追问原文仍按 C1 抹空 `q_text`。
- `store/db.ts`：`FeynmanRoundRec` 新增可选 `image_id`；`routes/feynman.ts`：answer 接口接收可选 `image_id`，`submitRound()` 校验 `getImageOwned()` 归属（失败返回 400 `IMAGE_NOT_FOUND`）并随轮次持久化。
- `apps/web/src/pages/FeynmanView.tsx`：页首新增「原题」区块（`RichText` 渲染题干 + 签名短链原图，点击查看大图，缺数据占位）；答题区新增「📷 拍照上传复做过程」（复用 `prepareImage()` 压缩与 `api.upload()`，触屏小屏附加「页内取景」复用 `CameraCapture`），缩略图可预览/移除/随讲解提交，已提交轮次在「我」气泡内回显照片；图片仅存档对照，不参与评分。
- 文案「自查讲解」统一改为「费曼学习·讲解」（`FeynmanView.tsx` 标题与轮次标签、`LedgerDetailView.tsx` 入口按钮）。
- `lib/api.ts`：`feynmanAnswer()` 新增 `image_id` 参数。

### 测试与验收

- `pnpm --filter @cuoti/server typecheck` ✅、`pnpm --filter @cuoti/web exec tsc --noEmit` ✅、`pnpm run build` ✅
- `pnpm run test:unit` **112/112** ✅（新增 6 例）；`pnpm run check:formulas` ✅（5824 字段 0 失败）
- 隔离 mock 实例（`PROVIDER_MODE=mock`，独立 `DATA_DIR`）：`qa-full-loop` 8 样本闭合 ✅；接口冒烟验证 `context.stem/image_id` 下发、原图签名、复做照片上传、非法 `image_id` 拒绝、轮次持久化 ✅
- `pnpm run test:ui` 桌面 + 手机全流程无横向溢出、无 console/page 报错 ✅；浏览器走查费曼页标题/原题/原图/拍照按钮/上传预览均正常 ✅

### 兼容性与注意事项

- 新增字段均为可选/只增不改：旧费曼会话与轮次记录无 `image_id` 时读取为 `null`，前端不显示照片区。
- `POST /api/feynman/:session_id/answer` 新增可选 `image_id`，不传时行为与旧版一致。
- 复做过程照片仅存档对照，不参与四维评分与掌握态判定。

## [0.8.9] - 2026-12-20

基线 `0.8.0`（`24e73af`）。本轮是**纯前端体验与视觉收敛**，不改服务端路由、数据表/字段、判题语义、认证与协议，无需迁移数据。

### 拍题主链路：一次确认，自动上传并识别

- `store/useFlow.ts`：新增 `runPipeline(prepared, { sampleId, isExam, cropped })`、`runRecognize(meta, isExam, seq)`、`retryPipeline()`、`replacePendingCrop()`、`failToRecovery()`；`runSeqRef` 代次守卫让 reset / startRedo / hydrateFromTask 之后的在途上传进度、识别轮询、知识标签轮询静默失效；上传失败保留 `prepared`、识别失败保留 `uploadMeta`，供恢复卡一键重试；`pollKnowledgeTags` 支持代次校验；12MB 提示改为「手机可在相册里裁切，或直接使用页内取景」。
- `pages/UploadView.tsx`：删除「识别前预览卡」（尺寸/体积/phash/清晰度原始值/「开始双通道识别」）；新增引导头、双入口拍题卡（拍照录入 / 从相册选择）、拖拽提示行、真题/原卷开关胶囊、三条拍题要点、紧凑样本区（4 列 / 手机横滑 / 序号角标）；失败恢复卡（缩略图 + 原因 + 重新上传并识别/重新识别 + 换一张）。
- `pages/RecognizeView.tsx`：合并上传与识别为统一进度页——扫描插画 + 阶段清单（新增「上传并优化照片」，保留原六阶段）、百分比（上传 `uploadPct×0.24`，识别 `26+task.progress×0.66`，succeeded 95%）、已用时、每 4.2 秒轮播贴士、「取消，返回重选」；`aria-live` 与 `role="progressbar"`。

### 智能框选、照片检查与自动增强

- `lib/image.ts`：新增 `detectContentRect()`（160px 缩略图、外围 6% 环带背景统计、亮区包围盒、3 邻域平滑、面积 8%–98.5% 与回退整张 3% 安全边、按旋转后坐标输出）；新增 `classifyPhotoMetrics()`（纯函数）/`analyzePhoto()`（清晰度 160/70、亮度 92/70/248、对比度 6/4.2、短边 800/600 四档）、`PHOTO_ISSUE_TEXT`、`PhotoQuality`；新增 `enhanceCanvas()`（直方图 0.5%/99.5% 分位拉伸 + 暗光 gamma，干净白纸扫描件自动跳过，256 项 LUT 一次遍历）；`cropToPrepared()` 应用增强并在成片上计算 `quality`；客户端降采样长边 `LONG_EDGE` 由 1800 对齐服务端 1600，`PreparedImage` 增加可选 `quality`。
- `components/CropStep.tsx`：重写为两栏布局（左：画布 + 工具条 + 主按钮 + 重拍/换一张/取消；右：自动框选说明 + 照片检查卡 + 拍题贴士）；旋转/换图自动重算智能框选；框内占比角标；照片检查胶囊与最多 2 条可执行建议；`onReplace` 支持框选页内直接换图；手机端顺序为 原图 → 工具 → 主按钮 → 照片检查。
- `components/Icons.tsx`（新增）：相机 / 相册 / 箭头 / 旋转 / 翻转 / 裁剪 / 整张 / 勾选 / 锁 / 下载 / 刷新 / 列表 / 日历 / 知识脉络等线性图标。

### 确认页、批改页与导航视觉

- `pages/ConfirmView.tsx`：删除进页自动 `scrollIntoView`，挂载 `scrollTo(0, 0)`；仅点原图 bbox 或提醒条时滚动到对应步骤详情；未裁定冲突时顶部新增 `.conflict-alert` 提醒条与「去裁定」（自动展开首个未裁定步骤并居中）；点卡片仅高亮不滚动。
- `pages/GradeView.tsx`：`next-steps` 中置灰「PDF 归档（下一阶段）」改为真实 `exportPdf()`（带生成中状态与下载图标）；「溯源与知识点」折叠为默认收起的 `<details class="grade-fold">`，摘要行显示知识标签与题源命中。
- `App.tsx`：步骤条文案改为「拍题 / 识别 / 确认 / 批改」；品牌副题由工程代号改为「拍照诊断错题 · 复习验证掌握」；真实模式隐藏「真实模型」徽章（仅演示模式显示）；新增移动端底部四项 `.tabbar`（批改台 / 台账 / 今日复习 / 知识脉络）；页脚文案去工程化。
- `pages/LoginView.tsx`：「What you get」改为「使用说明」，四步说明改为学生语言，更新「PDF 归档与同类题推荐已开放」说明，真实模式隐藏模式徽章。
- `styles/theme.css`（新增，入口 `main.tsx` 最后加载）：统一按钮/输入/面板焦点环与过渡、`prefers-reduced-motion` 降级、扫描线动画与贴士淡入、首页/恢复卡/框选/进度/冲突提醒/折叠面板样式；≤767px 隐藏顶栏 `.tabs`、启用底部 `.tabbar`、`.mobile-actionbar` 上移到标签栏之上、品牌文字保留；`tokens.css` 新增 `--tabbar-h`、`--focus-ring`、`--ease-out`；`--r-lg` 统一为 16px。

### 测试与验收

- 新增 `tests/unit/photo-quality.test.ts`（6 例：清晰通过、偏糊、清晰度一般、偏暗/过暗、过亮、低对比/低分辨率）。
- `scripts/qa-ui.ts`：适配协议勾选与「点样本 → 自动识别」新链路；冲突裁定改为循环点「去裁定」再选候选。
- `scripts/qa-errors.ts`：适配协议勾选与新流程（选图进入框选页 → 识别这道题 → 演示模式非样本报错 → 恢复卡）。
- 验收结果：`pnpm run build` ✅；`pnpm --filter @cuoti/server typecheck` ✅；`pnpm run test:unit` **106/106**；`test:templates` 23/23；`test:symbols` 8/8；`test:full`（BASE 指向隔离 mock 服务）8 条样本全闭合；`test:multi` 21/21；`test:wrong-steps` 32/32；`test:ui` 桌面 1440×1000 与手机 375×812 主流程无横向溢出、无 console/page 报错；`test:errors` 4/4；`pnpm run check:secrets` 通过。

### 兼容性与注意事项

- **接口与数据零变更**：所有 `/api/*` 请求/响应结构、数据库字段与权限模型未改，旧数据可直接使用；无需数据库迁移。
- **交互路径变化**：识别前预览卡已移除；框选确认后自动上传并识别。上传/识别失败保留原照片（与已上传结果），在首页恢复卡重试；「取消，返回重选」在进度页提供。
- **尺寸口径**：客户端长边压缩从 1800 调整为 1600，与服务端 `normalizeForVision` 的 `maxLongEdge: 1600` 一致；服务端逻辑不变。
- **移动端**：≤767px 顶栏不再显示四个 tab，改用底部标签栏；其他断点布局不变。
- **缓存**：前端静态资源哈希随构建变化；旧 Service Worker 缓存由现有更新提示/刷新处理。本次不调整 `sw.js` 策略。

## [0.8.0] - 2026-12-20

基线 `0.7.8`（`828d24a`）。本轮包含两项：**账号系统由邮箱改为本站账户名**，以及**费曼追问泄漏修复与相关性加固**（详见 `账号系统改造与费曼追问检查报告.md`）。

### 账号系统：邮箱登录改为本站账户名登录

- `store/db.ts`：`UserRec` 新增 `username`（旧邮箱字段仅作历史兼容）；启动时自动迁移旧账号（演示账号 → `demo123`，其他取邮箱 @ 前并清洗去重），迁移结果落盘；新增 `findUserByUsername` / `usernameTaken`，`createUser` 改收 `username`。
- `auth.ts` + `lib/username.ts`：账户名规则 6–15 位中文/字母/数字/下划线（`usernameFormatError` 纯函数）；新增 `usernameAvailability()`；`register` 校验账户名合规、未被占用、两次密码一致（`INVALID_USERNAME` / `USERNAME_TAKEN` / `PASSWORD_MISMATCH`）；`login` 仅按账户名 + 密码（忽略大小写，错误统一「账户名或密码不正确」）。
- `routes/auth.ts`：新增 `GET /api/auth/username-available?username=`；`POST /api/auth/register` 改收 `username + password + confirm_password`；`POST /api/auth/login` 改收 `username + password`；`PublicUser` / JWT / 导出 / 设置面板改为 `username`；协议文案同步。
- `pages/LoginView.tsx`：进入站点保留「登录 / 注册」双入口；注册输入账户名后防抖自动查重（可用 / 已占用 / 不合规），两次密码输入与不一致提示；登录仅账户名 + 密码，无邮箱字段；注册成功后切回登录并预填账户名。

### 费曼追问：隐藏泄漏修复与相关性加固

- `modules/feynman/service.ts`：`submitRound` 返回的 `round` 抹空 `q_text`，修复 `/api/feynman/:id/answer` 响应泄漏追问原文的问题。
- 新增 `modules/feynman/relevance.ts`：`isRelevantProbe` / `isValidProbeText`（与本题上下文共享 ≥2 二元片段、2–80 字、禁考官句式）；`probe.ts` 对 AI 追问与池补足探针加相关性闸门，模板缺失槽位不再伪造「直接代公式就行 / 把题里的条件换成换一个数」等泛化内容；`pool.ts` 题目级模板探针只用本题知识点或题面片段作锚点，两者皆无时不再生成。
- `gateway/live.ts`：`feynman_probe` 提示词补充相关性硬规则（必须引用本题内容、禁止空泛套话与跑题）。
- `modules/feynman/probe.ts`：被标错步定向探针去重改为「同文本 + 同靶点」才算重复；池补足过滤与本题无关的泛化探针。

## [0.7.8] - 2026-12-20

基线 `0.7.0`（`0615572`）。T4「联网补充相似题」升级为**方案 B：限权威题库白名单检索 + 抓页抽取标准答案逐字核验 + 同题多源冲突取舍**；不改触发条件（C1/C2/C3）、阈值、置信度封顶 medium、配额与 mock 硬拦。

### 新增配置

- `SIMILAR_ONLINE_SITE_LIMIT`（默认 3）：`site:` 限定取 `AUTHORITATIVE_SITES` 优先级前 K 个站点。
- `SIMILAR_ONLINE_REQUIRE_ANSWER`（默认 1）：1 = 抽不到逐字可核验答案的联网项丢弃并计 `no_answer`；0 = 保留但 `verbatim_verified=false` 且 `confidence=low`。

### 检索与核验

- `modules/similar/online.ts`
  - 新增 `siteExpr()`：`(site:zxxk.com OR site:jyeoo.com OR site:zujuan.com)`；`buildOnlineQuery` / `buildTagOnlyQuery` 插入 site 表达式（题面片段仍 ≤28 字，总长上限 160 / 120 字）。
  - 新增 `whitelistFilter()`：`siteOfUrl` 非白名单的检索结果丢弃并计 `off_whitelist`，白名单站按优先级置顶，保留 ≤8 条；全被过滤 → `status=empty, error=no_whitelist_results`。
  - `ONLINE_PROMPT` 增加 `answer` 字段说明（仅 snippet 直接出现答案时填写；权威答案以抓页核验为准）。
  - 新增 `extractAnswers()` / `verifyVerbatim()`：并行度 3 抓页（同 URL 进程内缓存 1h），文本 <800 字或前 1500 字命中登录/验证特征判 `page_locked`；模型只抽 `answer + quote`；`quote` 必须是页面原文连续子串且 `answer` 出现在 `quote + 原文` 中；不通过按 `requireAnswer` 丢弃（`no_answer`）或降级为 `low` + `verbatim_verified=false`。
  - 新增 `resolveAnswerConflicts()`：同题（`trigramJaccard ≥ 0.9`）多源答案不同 → 逐字核验优先、站点优先级高者保留，落选记入 `answer_conflict`，`confidence_reason` 追加「答案冲突已按站点优先级取舍（保留 X，落选 Y）」；禁止投票/平均/拼接/改写。
  - 新增 `finalizeOnlineOutcome()`：汇总 `dropped.off_whitelist / no_answer`；全部候选不可核验 → `error=no_verifiable_answer`。
- `modules/similar/websearch-lite.ts`：导出 `fetchRawHtml`；新增 `extractPageText()`（去 script/style/noscript/svg 与标签、解 HTML 实体、空白归一、截 20000 字）。
- `modules/similar/service.ts`：`fallbackOf()` 的 `dropped` 默认值补齐新计数（仅类型兼容）。
- `types.ts`：新增 `SimilarAnswer`、`SimilarAnswerAlternative`、`SimilarDroppedCounts`；`SimilarItem` 增加可选 `answer` / `answer_conflict`；`SimilarFallback.dropped` 扩展。
- `apps/web/src/lib/types.ts`、`pages/GradeView.tsx`：类似题面板展示答案块（答案文本 + 原文片段折叠 + 答案来源链接 + 未核验灰标）与冲突提示（折叠落选来源）。

### 测试与验收

- `tests/unit/similar-online.test.ts` 新增 10 例（siteExpr、查询串、白名单过滤、extractPageText、逐字核验、page_locked、冲突取舍、全部不可核验、dropped 计数）；全量单测 92/92 通过。
- `scripts/qa-similar-online.ts` 补充方案 B 离线验收（白名单过滤计数、答案核验 trace、冲突取舍、错误码汇总）。

## [0.7.0] - 2026-12-20

基线 `0.6.7`（`294e9d7`）。本轮围绕「拍题识别与答案展示」完成三个模块：**不改判题语义**（判分规则、`first_error_step` 推导、复习调度不变），所有新增字段均为可选，旧 `db.json`、旧确认记录、旧题库题无需迁移即可正常启动与展示。

### 模块一：AI 答案步骤切分（总步数前置 + 阶段分组）

- `gateway/live.ts`：`liveReason` 提示词与 schema 要求模型先输出整数 `total_steps`，且 `nodes[]` 长度必须等于 `total_steps`；每个节点增加可选 `stage`（枚举：审题/转化/求解/检验）与 `summary`（白话概括，≤30 字，超长截断）。缺 `total_steps` 或长度不一致时按 502 `MODEL_BAD_OUTPUT` 拒绝并重试一次；导出纯函数 `parseReasonOutput` 供单测。
- `modules/official/extract.ts`、`modules/official/index.ts`：官方页解析输出补 `total_steps`（取 `steps[]` 长度）与节点 `stage/summary`（无则置空）。
- `types.ts`：`SolutionNode` 追加可选 `stage?: '审题' | '转化' | '求解' | '检验' | ''`、`summary?: string`；`StandardSolution` 追加 `total_steps?: number`；`GradeResult` 骨架项追加 `node_id/stage/summary/common_errors`，并保存 `total_steps` 与确认后的学生步骤快照 `orig_steps`。
- 新增 `modules/steps/normalize.ts`（`normalizeNodes()` / `normalizeStandardSolution()`）：题库、官方抓取、模型自解三种来源统一适配——`node_id` 连续为 `n1…nN`、`depends_on` 引用重写、断链修复（无效引用移除，整条断链回退依赖上一步）、按依赖稳定拓扑排序、`total_steps` 恒等于节点数；修正记录写入 `LocateResult.meta.warnings` 并随批改带入 `GradeResult.meta.warnings`。`routes/flow.ts` 的 `ensureLocate`（含旧缓存）统一经过适配器。
- `components/AiSolutionSteps.tsx` + `lib/solution.ts`：批改页骨架顶部固定显示「共 N 步 · 方法名」，N 恒等于渲染卡片数；步骤按 `stage` 分组（组头 + 连续编号 1…N），无 `stage` 的旧题回退单一「解答」组；每步展示「序号 + summary（无则 goal）+ `Tex(formula)`」，`common_errors` 折叠为步骤下方灰色小字（默认收起）；展示顺序固定 `depends_on` 拓扑序。
- 题库既有 937 题不回填 `stage/summary`，运行时按空处理。

### 模块二：拍题识别过程识别展示优化（默认人话 + 详情折叠）

- `pages/RecognizeView.tsx`：审计所有渲染位，进度文案保持中文短语，不直接输出模型 trace / warnings / diff 原始对象。
- `pages/ConfirmView.tsx`、`components/StepCard.tsx`：重排为两层结构。**默认层**按 `logical_steps`（无则 `steps`）渲染纯文本行「第 i 步：{text}」并用 `MathText/Tex` 渲染公式；被划掉内容（`removed_marks`）显示为删除线小字，不占主流程；低置信改为「待核对」徽标，不再展示原始小数。**详情层**每个步骤行右侧「▾ 详情」逐条独立展开，支持编辑 `text`（textarea）、`latex`（单行输入 + 实时 Tex 预览）、冲突候选展示与现有裁定按钮；学生未写步骤时默认层显示「未识别到手写步骤」，仍可手工添加步骤。
- `store/useFlow.ts`：`EditableStep` 新增 UI 态字段 `expanded: boolean`（仅前端内存、不落库、提交前不重置）；新增 `toggleStepExpand(idx)` 与 `updateStep(idx, patch)`（patch 仅允许 `text/latex/included`）。
- `pages/GradeView.tsx`、`components/AiSolutionSteps.tsx`：新增「对照核对」模式——左侧学生步骤（`orig_steps`，旧记录回退当前确认步骤）与右侧 AI 步骤左右并排、按序号对齐，数量不等各自独立滚动；超过 6 步折叠为「展开全部 N 步」。
- `pages/MultiResultView.tsx`：多题卡片默认只显示子题题干与（选择题/填空题）答案解析，步骤切片、来源明细、知识点等统一收进「详情」层。
- `components/Tex.tsx`：公式解析失败时统一显示原文并红字提示「公式格式有误」，不白屏；所有 LaTeX 仍只走 `Tex.tsx` 一条渲染路径。

### 模块三：错误步骤自动标记（点击步骤 →「这步我错了」→ 红底同步）

- `store/db.ts`：`GradingRec` 追加可选 `wrong_steps?: number[]`（存 AI 步骤序号 1…N，即 `node_id` 数字号）；`getGrading()` 完整回读新增字段；新增 `setWrongSteps()` 落盘。
- 新增 `modules/wrong-steps.ts`（`normalizeWrongSteps()`）与 `PATCH /api/gradings/:task_id/wrong-steps`：校验 owner 一致、序号 ∈ `[1, total_steps]`、重复去重并升序；空数组合法表示清空；非法序号返回 400（`INVALID_WRONG_STEPS` / `WRONG_STEP_OUT_OF_RANGE`）；写入后 `repo.settle()` 持久化。
- `routes/flow.ts`（`/api/gradings/:id`）、`routes/ledger.ts`（`/api/ledger/:id`）、`routes/records.ts`（`/api/records/:id`）返回 `wrong_steps`（旧记录缺省为空数组）。
- `components/AiSolutionSteps.tsx`、`pages/GradeView.tsx`：步骤卡片可点击——点卡片空白处或「标记」按钮弹出轻量操作条（「这步我错了」/「取消标记」），点击已渲染 LaTeX 公式区不触发（保留选中文本）；已标记卡片使用 `.step-wrong` 深红 `#993C1D` 底 + 白字，右上角红色「错」徽标。
- `store/useFlow.ts`：新增 `wrongSteps` 状态与 `toggleWrongStep(n)`（乐观更新 + 调接口，失败回滚并 toast）；确认新批改、刷新恢复、复做进入均同步标记。
- `pages/LedgerDetailView.tsx`：复用 `AiSolutionSteps` 只读展示，红底标记与批改页同步且不可再点。
- `pages/ReviewResultView.tsx`：复做/复习结果页继续显示上一轮被标错步（红底只读对照提示）。
- `styles/app.css`：新增 `.step-wrong`、阶段分组、对照核对、详情行、toast 等样式。
- 标记只改展示状态，不参与判分：`overall / primary_label / first_error_step` 不因标记变化；多题子题按各自 grading 的 `(task_id, sub_id)` 独立存储互不串。

### Q1（默认方案）：`wrong_steps` 参与费曼追问

- `modules/feynman/probe.ts`：`ensureProbes` 读取该题 `wrong_steps`，已有探针未覆盖被标步骤时补生成定向探针；`generate()` 将被标步骤的目标、公式、摘要、判据、错因及学生写法作为 `wrong_steps` 靶点写入生成上下文；模板兜底同样以首个被标步骤为目标并记录 `target_step`。
- `modules/feynman/service.ts`、`routes/feynman.ts`：`startSession` 改为异步，存在 `wrong_steps` 时确保有针对被标步骤的追问；`listSessionProbes` 把被标步骤靶点探针排在前面。无标记时沿用现有生成逻辑。

### 兼容性与约束

- 新增字段全部可选；旧数据无 `stage/total_steps/wrong_steps/orig_steps` 时按空或 `nodes.length` 处理；`meta.warnings`、`orig_steps`、`wrong_steps` 均为追加字段，不删不改既有字段语义。
- 答案查找顺序不变：题库指纹精确 → 题库相似 → 权威题源（`official`）→ 独立解题 agent；步骤切分只在最终输出阶段统一加工。
- 题库 937 题基线文件与 `/api/bank/status` 计数未改动。

### 验证

- server `tsc --noEmit` ✅ / web `tsc --noEmit` ✅ / `vite build` ✅。
- `tests/unit/*.test.ts`：**83/83** ✅（原 72 + 新增 11：`total_steps` 与 `nodes` 长度不符返回 `MODEL_BAD_OUTPUT`、缺 `total_steps` 拒绝、合法解析 `stage/summary`、`normalizeNodes()` 修复断链与拓扑重排、旧题兼容、官方抽取补字段、含 `stage` ≥2 分组、无 `stage` 回退单组、`normalizeWrongSteps` 越界/重复/非整数/空数组）。
- `scripts/qa-multi.mjs`：**21/21** ✅；`scripts/qa-fixes.ts`：**37/37** ✅；`scripts/qa-full-loop.ts`：**8/8** ✅。
- 新增 `scripts/qa-wrong-steps.mjs`：**32/32** ✅（去重排序、空数组清空、6 类非法输入 400、标记前后 `result` 逐字段一致、多题子题隔离、重启服务后 `/api/ledger/:id` 与 `/api/records/:id` 仍返回 `wrong_steps`、存在标记时费曼开启正常）。
- UI 冒烟：本机 Edge 159 经 CDP 桌面（1440×1000）+ 手机（375×812）**29/29** ✅，覆盖：台账/费曼两轮、批改页「共 N 步」与卡片数一致、点击公式不触发标记、标记红底白字 + 「错」徽标、台账详情同步与只读、取消标记两处同步消失、对照核对两列、确认页默认层零 JSON/无英文字段名/无 conf 小数、详情逐条展开、非法 TeX 红字提示不白屏、编辑后提交 `/api/solutions/confirm` 载荷含修改后的 `text/latex`、桌面/手机无横向溢出无报错；另注入含 `stage` 数据验证显示「审题/转化/求解」3 个分组组头且仍为「共 3 步」。

## [0.6.7] - 2026-12-20

基线 `0.6.0`（`a5aa960`）。本轮共 7 项能力：权威题源优先检索、多题自动识别与直接答案解析、模型按场景路由（功能一～三），以及识别期知识标签、费曼探针池、类似题推荐、高置信不足时联网补充（T1～T4）。

### 功能一：权威题库按优先级检索

- `OFFICIAL_SITES` 改为有序白名单：学科网 → 菁优网 → 组卷网 → 21世纪教育网 → 高考资源网 → 中考网 → 爱学网 → 简单学习网 → zgkao → gaokzx（青师帮保留为 P11 兼容项）。
- `modules/official/search.ts` 改为逐站 `site:` 限定检索；`modules/official/index.ts` 按优先级「检索 → 抓页 → AI 判同题」短路，命中即停，动态 notice 说明已查/未查站点与预算。
- 新增 `OFFICIAL_MAX_PAGES_PER_SITE`、`OFFICIAL_TOTAL_BUDGET_MS`；通用检索结果中的白名单站点按优先级置顶。

### 功能二：多题自动识别与直接答案解析

- 识别输出新增 `questions[]`（`sub_id/idx/bbox/stem_text/question_type/options/steps/removed_marks`），旧结构自动包装为单题；多题自动切分，解答题逐题确认批改（version 按 `(task_id, sub_id)` 隔离）。
- 选择题/填空题/判断题：`POST /api/direct-answers` 直接输出答案 + 解析（题库精确/相似 → 权威题源 → 模型 `direct` 角色），响应与页面不包含 nodes/steps/skeleton/derivation；新增 `MultiResultView` 多题结果页。

### 功能三：模型按场景路由

- 题目照片识别（`ocr` / `vision` / OCR 兜底）统一走智谱 GLM-5.3-Flash；其余文本/推理场景（含 `direct`）统一走硅基流动 DeepSeek-V4.1-Flash；ASR 保留专用模型。
- `gateway/index.ts` 新增 `resolveRole()` 单一事实来源；`liveReady` 改为 `ZHIPU_KEY_GLM && SILICONFLOW_KEY_DEEPSEEK`；`MODEL_OCR/MODEL_VISION/MODEL_FEYNMAN/VISION_PROVIDER` 废弃。

### T1：识别期知识标签

- 新增 `modules/knowledge/tagging.ts`（受控词表归一化：别名 → 规范名，≤5 个）与 `modules/knowledge/prefetch.ts`（识别期后台打标，不阻塞识别返回）。
- 新增受控词表 `assets/bank/knowledge-tags.json`（**155 个规范标签 / 1007 个别名**），由 `scripts/build-tag-dict.mjs` 从题库标签自动归一化生成。
- 新增 `GET /api/recognitions/:task_id/knowledge-tags`；`RecognizeResult.meta.knowledge_tags` 同步下发快照。
- 落库链路：确认时定稿（`ConfirmedSolution.knowledge_points`）→ 定位兜底（官方题源/模型路径为空时回退确认标签）→ 批改写入 `GradingRec.knowledge_points`；`LocateResult.knowledge_points` 统一映射到受控词表。
- 前端：确认页新增标签编辑（删除 / 回车添加，≤5 个，单个 ≤40 字），批改页知识点改读定稿标签。

### T2：识别期费曼探针池

- 新增 `modules/feynman/pool.ts` 与 `feynman_probe_pool` 集合：识别期预生成不依赖具体错因的题目级追问（AI 优先、模板兜底）。
- 探针池优先按 `recognition_task_id` 精确关联，回退 `stem_hash`；`ensureProbes` 定向追问不足 3 条时自动从池补足（去重、优先不同类型），并记录 `origin: 'grade' | 'pool'`。
- `feynman/service.ts` 取题顺序统一为 定向追问 → 探针池 → 模板；`live.ts` 新增 `probe_kind=topic` 的题目级提示词分支。

### T3：按知识标签检索类似题

- 新增 `modules/similar/retrieve.ts`（纯函数打分：`0.55×标签交集 + 0.15×专题 + 0.10×难度 + 0.20×题干相似度`，高置信 = `score ≥ 0.62` 且共享 ≥1 个规范标签）与 `modules/similar/service.ts`（检索 + 缓存 + 降级）。
- 新增 `GET /api/gradings/:task_id/similar`、`POST /api/gradings/:task_id/similar/refresh`，结果缓存 24h（`similar_recommendations`），刷新按人限流 10 次/小时。
- `meta.ts` 的 `features.similar_questions` 由 `false` 改为 `true`，`scripts/e2e.ts` 断言同步；批改页「推荐同类题」按钮与结果面板开放（含来源、置信度、共享标签、推荐理由）。

### T4：高置信不足时联网补充（DeepSeek-V4.1-Flash）

- 新增 `modules/similar/online.ts`（触发判定、URL 白名单校验、置信度计算、后处理计数）与 `modules/similar/websearch-lite.ts`（web 取证层：优先 `SEARCH_PROVIDER` API，否则抓搜索结果页 HTML）。
- 触发条件：C1 题库高置信候选 < `SIMILAR_MIN_RESULTS`（默认 3）；C2 候选耗尽且不足 limit；C3 top1 未过 `SIMILAR_HIGH_SCORE`。`SIMILAR_ONLINE=0` 时不触发、不联网、不调模型。
- 硬约束：模型返回的 URL 必须属于本次检索结果集合，否则丢弃并计入 `dropped.fabricated_url`；置信度公式 `0.45×relevance + 0.35×tag_match + 0.20×0.6`，最高只到「中」（不得为「高」）；`verified` 恒为 false，`confidence_reason` 必含分数构成、共享标签、来源域名与「联网补充，未经题库互校」固定说明。
- 修复取证层缺陷：原用转纯文本的 `fetchHtml` 导致 `parseBingHtml` 解析恒为空，改为 `fetchRawHtml` 取原始 HTML；检索串改为「标签在前 + 清洗题面 + 固定尾巴」，并在首轮召回不足时按纯标签补一次检索。
- mock 模式硬拦：`status=disabled`、`error=mock_mode`，不产生任何外网请求。

### 兼容性

- 新增字段一律可选，`data/db.json` 旧数据不迁移也能启动；新集合（`feynman_probe_pool`、`similar_recommendations`）已并入 `store/db.ts` 的 `empty()`。

### 验证

- server typecheck ✅ / web `tsc --noEmit` ✅ / `test:unit` 72/72 ✅ / `test:symbols` 8/8 ✅ / `test:fixes` 37/37 ✅ / `test:similar` ✅ / `test:similar-online` ✅ / `test:e2e` 8 样本 ✅ / `build` ✅ / `check:secrets` ✅。

## [0.6.0] - 2026-12-19

### 版本号说明（历史漂移补记）

- 包版本从 `0.4.5` 直接升至 `0.6.0`（`a5aa960`），**中间没有发布过 0.5.0 / 0.5.x**。
- README 的「v0.5 需求落地」章节对应的是《修改说明书-下一迭代》的 12 项需求（A1～F3：复做 409、复制错题、协议勾选、完全相同优先、题干可修正、追问入库、联网取证、独立解题、字段补齐、题目写回、多设备、数据导出），这批内容实际**随 [0.4.2] 发布**，并已在 `[0.4.2]` 条目中完整归档（含「三次题库增量此前用 0.4.3/0.4.4/0.4.5 记录但未打 tag，一并归入 V0.4.2」的说明）。
- 因此 0.6.0 的实际内容只有下述题库订正与版本号更新。

### 题库订正（`d7bf445`，937 题口径，改动 142 题）

依据《春季题库订正任务单》（2026-12-19）逐项订正，源库修改后按基线重建 v4 题库：

- **解析内容（3 题）**：M-VEC-069 C 项否定理由改为重心的基底表示；M-VEC-071 分点系数纠正为 EP=2/3EF、P=1/3E+2/3F，k 值符号 k=1 → k=-1（同题同源笔误同步修正）；M-VEC-090 投影括号句改为 6/√5。
- **全库残句清理（13 个源文件、123 题、165 步、238 处）**：三种「代入化简得结果」坏形态清零（68 + 24 + 146 处）；65 题 120 处单次文风句原样保留；仅改 `full_derivation[].text`，不触碰 `latex / analysis / answer` 等字段。
- **题图重绘（18 题 19 张）**：全部改为印刷风格，清除手写批注、描线、水印、裁切残字与解题文字（q-v2-10a 修边裁切去红弧残片）；同步更新 18 题 `figures[].alt`；题图文件在源库目录，不在 git 跟踪范围。
- **回归核对（vs 0.4.5 基线 `7fa38ca`）**：answer / options / stem / stem_plain / knowledge_points / difficulty 等非目标字段零改动；全库 answer 与 standard_solution.answer 一致；构建 E=0 W=0；公式校验 5824 字段 0 失败。

### 其他

- `chore(release)`：三个 package.json 版本号 0.4.5 → 0.6.0（`a5aa960`，2026-12-19）。

## [0.4.5] - 2026-12-14

按《拍题识别与分步判分 · 需求对齐》改造两条主链路。

### 变更：拍题识别改为并行 + 识别期预取（需求①）

- **并行**：`POST /api/recognize` 里 OCR 与 GLM 视觉通道用 `Promise.allSettled` 同时起跑，不再「等 OCR 完成再启动 AI」；
  印刷体失败仍按原口径降级为空通道并告警，手写通道失败才算识别失败。
- **AI 顺带读题面**：视觉通道输出新增 `stem_text`（印刷体题干），作为官方题源检索的依据；缺失时回退印刷体通道文本。
- **识别期两路预取**：`modules/answer-prefetch.ts` 在 AI 给出题面后立即并行发起
  ① 官方题源检索（`modules/official/*`：限定青师帮/学科网 → 抓页 → AI 判同题并抽官方答案/步骤）
  ② 另一路 AI 按题面独立解答（复用 `solveWithAgent` 自检）。
  结果按题面缓存 6h，批改阶段直接复用，不发第二次外网请求；`GET /api/answers/:task_id/prefetch` 暴露实时状态。
- **定位顺序**：用户题池 / 公共题库精确命中 → 题库相似命中 → **官方题源（`source.type=official_web`）** → 模型独立解答。

### 变更：学生步骤先全量识别、再按逻辑分步、再逐步判分（需求②）

- **识别口径**：视觉提示词改为「先通读全图、原样转写、逐行切片，不预先合并步骤」。
- **逻辑分步**：`modules/steps/segment.ts` 按学生书写逻辑把切片合并为逻辑步（标记 ①②/（1）/综上 必断；上一行没写完或本行以运算符开头则合并；`STEP_MAX_LINES` 上限；只有标记的行并入下一行），
  可选模型复核（校验全覆盖、不重不漏、顺序递增，不满足则丢弃）。
  `RecognizeResult.channel_vision.logical_steps` 下发，确认页编辑单位由「行」改为「逻辑步」，并保留 `lines` 溯源。
- **逐步判分**：`modules/steps/audit.ts` 以学生每一步为单位判「本步是否成立 / 能否由上一步推出」：
  rule（比较符方向、字符串/SymPy 等价）→ verify（模型按判据 + 前后步核验）→ compare（无判据标待核）。
  `gradeConfirmed` 的首错步改为取学生步骤序列里第一处 `wrong`，标签由判定来源推导，逐条判定写入 `meta.step_judgement`；
  标准解节点判定保留为旁证（`node_judgement` 契约不变）。

### 新增：测试与配置

- `tests/unit/steps.test.ts`（10 条）：分步规则、覆盖性、逐步判分、官方题源白名单与 Bing 结果解析。
- 新增环境变量：`OFFICIAL_*`、`STEP_*`（见 README 与 `.env.example`）。
- 回归：typecheck / web tsc / test:unit 17 / test:symbols 8 / test:fixes 37 / e2e 8 样本 / build / check:secrets 全绿。

## [0.4.4] - 2026-12-13

按《PDF 归档与改进优先级 · AI 执行说明书》落地：**PDF 归档定为核心需求并排第一**，其余待改进项按性价比降序推进。

### 新增：PDF 归档（S1）

- **七项能力一次到位**：`apps/server/src/modules/pdf/{math,model,template,render}.ts` 与 `routes/pdf.ts`，
  覆盖 `POST /api/pdf/single`、`POST /api/pdf/bundle`、`GET /api/pdf/:id`（下载）、`/meta`、`/retry`、`DELETE`（软删）。
- **排版**：A4 归档 = 封面（学生/时间/题数/掌握态）+ 错因与掌握态统计 + 逐题卡片（原图缩略、学生步骤、首错步高亮、标准骨架、完整推导、标准答案、判定依据、讲解检验、复习记录）+ 免责声明。
- **公式**：服务端把 LaTeX 转 **MathML**（`katex` 的 `output:'mathml'`），不依赖 KaTeX 字体文件，PDF 里公式不走样；`katex` 不可用时降级等宽原文。
- **幂等**：`content_hash` 剔除 `generatedAt` 后计算，同题同数据再点一次复用同一 `pdf_id`，不重复渲染。
- **降级**：找不到 Chrome/Edge 或渲染超时 → 产出可打印 HTML（`status=html_only`），不抛 500；界面明示"降级"。
- **并发与配额**：同一学生生成请求串行化（避免多个 Chromium 进程）；每人每小时 `PDF_QUOTA_PER_HOUR`（默认 10）次。
- **前端入口**：批改页「导出本页 PDF」、台账详情「导出 PDF」、台账勾选「合订 PDF（N 题）」/「按筛选导出 PDF」；设置页与 `meta.features.pdf_archive` 同步为已开放。
- **下载鉴权**：前端用 `fetch` 取 blob 再触发下载（本站是 Bearer 身份，`<a href>` 会 401）。

### 改进：六个止血项（S2，按性价比降序）

| 项 | 状态 | 落地 |
|---|---|---|
| 非样本图去重 | ✅ | `routes/flow.ts` 去掉 `sampleId ?` 前置，同一张非样本图连传两次返回 `dedup_hit` |
| 费曼首问跑偏 | ✅ | `renderTemplate` 支持"剩余字数预算"：先扣模板固定文案，再按权重分配槽位；`renderWithFallback` 用裁剪后的槽位校验。七类错因首问全部命中首选模板（公式误用/符号错误/跳步 回到 A3） |
| 单测 + CI | ✅ | `tests/unit/pure-functions.test.ts` 7 条（对齐/相似度/双通道/模板），CI 增加单测、模板、符号集三步；用内置 `node:test`，**不引入 vitest**，lockfile 零变更 |
| 复做的标准解按题存 | ✅ | 新增 `question_solutions` 表；定位命中题库时归档题级解答，复做优先按 `question_id` 取节点，换一次上传也判分一致 |
| 首次批改接三档判题 | ✅ | `gradeConfirmed` 改为 async 并复用 `judgeNodes`：rule（比较符方向/字符串/SymPy）→ verify（按 `pass_criteria`）→ compare（无判据标 `no_rubric`）；主标签由判定来源推导（方向不符 → 符号错误，明确不等价 → 公式误用），`basis` 带 `judge_mode`；演示样本仍走人工标注、不调模型 |
| 符号错误验证集 | ✅ | `assets/qa-symbol-set/cases.json` 8 题 + `test:symbols`：首错步与标签 **8/8** 命中 |

### 测试

- 新增 `scripts/qa-pdf.ts`（20 条）、`scripts/qa-templates.ts`（23 条）、`scripts/qa-symbol-set.ts`（8 条）、`tests/unit/pure-functions.test.ts`（7 条）。
- 回归：`qa-fixes` 37/37、`qa-review` 全过、`e2e` 8 样本全过（功能开关断言随 `pdf_archive=true` 更新）、`qa-state` 随 qa-fixes 通过。

### 与说明书的差异（有意为之）

1. **不把 puppeteer-core 写进 `apps/server` 依赖**：改为动态 import（仓库已有，`qa-ui` 在用）。理由：CI 用 `--frozen-lockfile`，改依赖表必须同步锁文件；动态加载 + 降级已能满足"本地出真 PDF、缺浏览器出可打印 HTML"。
2. **单测不用 vitest**：改用 Node 内置 `node:test` + `tsx --test`。理由：同一目标（纯函数回归 + CI 可跑），少一个依赖与一次锁文件变更。
3. **符号验证集只收"方向型"错例**：丢负号、套错公式需要 SymPy 或 verify 档模型，离线环境结果不稳定，不放进 CI 断言；这 8 题由 rule 档确定性命中。
4. **真机照片集（S3-2）本轮未做**：需要 20 张真实拍摄（含隐私），无法由代码生成；已在 README「已知限制」保留该缺口。

## [0.4.3] - 2026-12-12

### 重构

- **抽出身份契约 `IdentityProvider`**（`apps/server/src/identity.ts`）：业务层只依赖「当前请求是谁」，不关心身份来源。独立站实现为 `JwtIdentityProvider`（`identity/jwt.ts`），rdfz 集成仓实现为 `HostIdentityProvider`。
- `requireUser()` 改为经由 provider 解析；路由、台账、批改、题库、导出、复习计划均无需改动。解析失败统一返回 `401`，provider 不抛异常、无副作用。
- 新增 `docs/identity-provider.md`：契约约定、两个实现、注册方式、验收基线。
- 新增 `scripts/qa-identity.ts`（13 项断言）：注册、JWT 解析规则、令牌吊销、provider 可替换；宿主模式自动跳过 JWT 组，可在两个仓库直接复用。

### 仓库

- 撤销 PR #4（rdfz 宿主改造），`main` 恢复为独立站版本；rdfz 集成迁至独立仓库 `john-BJ/feyman-study-wrongnotebook`。

## [0.4.2] - 2026-12-12

本次发布把两条并行工作流合并入库：题库数据化与导入、v0.5 需求（协议 / 导出 / 复制错题 / 联网取证 / 费曼追问），以及拍摄框选与识别提速。

### 新增：题库数据化与学习闭环（v0.5 需求）

- **题库完全相同优先**：`bank/loader.ts` 建题干指纹索引（归一化 sha256），`locate` 精确命中直接复用；相似度命中要求 >0.85 或与第二名拉开 ≥`LOCATE_MARGIN`，避免同模板换数字误命中。
- **题干可修正**：`/api/solutions/confirm` 支持 `stem`，确认页可编辑题干并参与匹配（`B2`）。
- **未命中联网取证**：新增 `modules/websearch.ts`，`SEARCH_PROVIDER=searxng|bing`；未配置时显式标注"没有外部来源"，不伪造 URL。
- **独立解题自检**：新增 `modules/agent.ts`，答案与推导末步一致性校验，不一致再解一次（≤2 轮）。
- **模型解字段补齐**：`liveReason` 输出 `knowledge_points` / `pass_criteria` / `misconceptions` / `mutation_candidates`。
- **题目写回公共题池**：未命中的题在批改后写入 `user_questions`（去标识化、全站共享），下次同题直接命中且不调用模型；单实例锁与原子落盘不变。
- **费曼追问前移**：新增 `feynman_probes`，首次批改同批生成（AI 优先、模板兜底），API 不下发原文，前端改为固定要求文案（`C1`）。
- **复制错题**：`POST /api/records/:id/copy` + `/api/copies/:id/submit`，题干带出、只补步骤、沿用标准解；`source=copy` 不进台账、不新建复习计划（`A2`）。
- **用户协议**：`docs/legal/terms-v1.md` + `GET /api/legal/terms`；登录/注册必选勾选，`POST /api/auth/consent` 记录版本与时间；版本升级用 `<TermsGate>` 拦截（`A3`）。
- **多设备令牌**：refresh 改 jti 列表，登录不再互踢；登出可只吊销当前设备（`F1`）。
- **数据导出**：`GET /api/export` + 设置面板「导出我的数据」（`F2`）。

### 修复：复做与死代码

- **复做必然 409**：`routes/review.ts` 的串题校验改为"原确认或本题复做确认"，复做跳过 `NOT_DUE`，并回退使用原批改的标准解节点（`A1`）。
- 删除未挂路由的 `pages/RecordsView.tsx`（死代码）。
- UI 回归脚本 `qa-v4` 适配登录页协议勾选。

### 修复：登录与注册

- **登录失败 = 后端未运行**：前端 `Failed to fetch` 属网络层失败，非账号问题。新增 `start-site.ps1`（固定 8790 + data 目录）与 `check-site.ps1`（健康检查 + 演示账号登录自检）。
- 修复 `routes/auth.ts` 缺少 `register` 导入导致的注册 500。

### 新增：拍摄框选与识别提速

- **拍摄框选**：选图后进入框选步骤（拖动方框 + 四角缩放 + 左/右/180° 旋转 + 全选），只把框内区域送去识别；手机端按钮 44px、画布高度限制 58vh，按钮始终可见。
- **上传前自动整理**：服务端 `normalizeForVision` 只做「按 EXIF 摆正 → 裁背景 → 居中补 2% 白边 → 限长边 1600」，不做角度猜测（投影类估计在真实照片上误判率高，宁可不转）。
- **视觉档位** `VISION_PROFILE`：`fast`=Qwen3-VL-8B（实测 13.4s/7 步）、`quality`=32B（55–130s/11–13 步），默认 fast；`VISION_TIMEOUT_SEC` 按档位 90/180s。
- OCR/视觉各只尝试一次（原来重试会把 3 分钟变 6 分钟），失败即降级或报错。

### 题库内容（三次增量，854 → 937 题）

以下三次题库增量此前用 `0.4.3 / 0.4.4 / 0.4.5` 作为小版本号记录但未打 tag，本次一并归入 V0.4.2。

#### 2026-12-06 早期增量

题库增量入库：秋季第 15、16 讲（三角恒等变换 1、2）50 题，全库 761 → 811 题。

- 新增 `M-TRG-044～093`（秋季 15 讲 28 题、秋季 16 讲 22 题），归入 `triangle` 专题（149 题），章节沿用“第七章 三角函数”。
- 秋季 16 讲题 1、8、9 与 15 讲练习重复，未重复入库；合计 50 题（源讲义 53 题）。
- 经 `imp_20261206_013` 提交：`insert 50 / update 0 / unchanged 0 / failed 0`，快照 `questions.20261206T144555.json`；`/api/meta` 的 `bank.math_questions` 761 → 811，示例题仍 8 道。
- 公式自检 `check-formulas.ts` 覆盖 811 题、5 016 个待渲染字段，`failing_parts=0`；页面截图 `shots/bank-811-all.png`、`bank-811-trg084-card.png`、`bank-811-trg084-solution.png`。
- 无站点主体逻辑改动：未改路由、判题、复习调度与前端组件，只增量补数据。

题库增量入库：秋季第 17、18 讲（三角函数的图象及性质、三角函数综合应用）43 题，全库 811 → 854 题。

- 新增 `M-TRG-094～136`（秋季 17 讲 21 题、秋季 18 讲 22 题），归入 `triangle` 专题（149 → 192 题），章节沿用“第七章 三角函数”。
- 18 讲讲义 PDF 从题 4 起，题 1–3 缺页，只录题 4–25 共 22 题，未臆造缺页题。
- 经 `imp_20261206_014` 提交：服务端已自动同步新数据，`preview` 与 `commit` 均为 `unchanged 43`，快照 `questions.20261206T150705.json`；`/api/meta` 的 `bank.math_questions` = 854。
- 公式自检 `check-formulas.ts` 覆盖 854 题、5 292 个待渲染字段，`failing_parts=0`；页面截图 `shots/bank-854-triangle.png`、`bank-854-figure.png`、`bank-854-q18.png`。
- 修复图片不显示：题库页 `BankView.tsx` 与拍照页 `UploadView.tsx` 的插图去掉 `loading="lazy"`（内置浏览器下懒加载不触发，图位留白），改默认立即加载，题图与样张缩略图现正常渲染。
- 无站点主体逻辑改动：未改路由、判题、复习调度与前端组件结构，只增量补数据并修一处图片加载属性。

#### 春季 1–2 讲（39 题）

题库增量入库：春季第 1、2 讲（平面向量线性运算题型拓展、平面向量数量积题型拓展）39 题，全库 854 → 893 题。

- 新增 `M-VEC-069～107`（春季 1 讲 19 题、春季 2 讲 20 题），归入 `vector` 专题（68 → 107 题），章节沿用“第六章 平面向量初步”。
- 题型分布：多选 12、单选 6、填空 18、解答 1；双空题 2 道（2 讲题 6 的 `DE` 表示与 `∠ACB` 最大值、题 7 的 `AE` 表示与 `AE·AF` 最大值）。
- 经 `imp_20261211_001` 提交：服务端 watcher 已先同步新数据，`preview` 与 `commit` 均为 `unchanged 39`，备份 `questions.20261211T133332.json`；`/api/meta` 的 `bank.math_questions` = 893，`vector` 专题 107 题。
- 题图 20 张（18 题带图），路径统一为相对前缀 `figures/xx.png`；首版写成 `/figures/xx.png` 被闸门 G4 判“绝对/越界路径”，已全部改掉。
- 公式自检 `check-formulas.ts` 覆盖 893 题、5 544 个待渲染字段，`failing_parts=0`；页面截图 `shots/bank-893-vector-p9.png`、`bank-893-q097-figure.png`、`bank-893-q099-figure.png`。
- 无站点主体逻辑改动：未改路由、判题、复习调度与前端组件结构，只增量补数据。

#### 春季 3–4 讲（44 题）

题库增量入库：春季第 3、4 讲（平面向量的综合性问题、正、余弦定理题型拓展）44 题，全库 893 → 937 题。

- 新增 `M-VEC-108～129`（第 3 讲 22 题，`vector` 107 → 129）、`M-TRI-057～078`（第 4 讲 22 题，`triangle` 192 → 214），章节分别沿用“第六章 平面向量初步”“第九章 解三角形”。
- 题型分布：单选 13、多选 7、填空 13、解答 7；双空题 3 道（第 3 讲题 2、第 4 讲题 5 与题 8）。
- 第 4 讲题 1 讲义按单选排版但 `sinA>sinB` 与 `cosA<cosB` 均可由 `a>b⇔A>B` 推出，按多选 `AB` 入库并给出 `tan`、`sin2A` 的反例。
- 第 3 讲题 13 的四个选项是坐标系阴影图，改为一张拼图题图（`figures/q-v3-13.png`，保留 A–D 标号）配“如图 A/B/C/D”式选项，不改动站点渲染逻辑；另新增 `q-t4-14.png`、`q-t4-16.png`、`q-t4-18.png` 三张题图，全库题图 53 → 57 处。
- 经 `imp_20261211_002` 提交：服务端 watcher 已先同步，`preview` 与 `commit` 均为 `unchanged 44`，备份 `questions.20261211T140506.json`；`/api/meta` 的 `bank.math_questions` = 937，`vector` 129、`triangle` 214。
- 公式自检 `check-formulas.ts` 覆盖 937 题、5 824 个待渲染字段，`failing_parts=0`；`pipeline.py --check` 44 轮全 PASS（seq 43、44 为本轮）。
- 无站点主体逻辑改动：未改路由、判题、复习调度与前端组件结构，只增量补数据。

#### 题图修订（第 28 轮四张图）

修复第 28 轮四张题图取自学生用讲义、带手写批注的问题。

- `q-v3-13-v2.png`：第 3 讲题 13 的四选项坐标系图按原卷重绘（轴、刻度、箭头、平行四边形、灰色阴影三角，A/B/C/D 标号），消除手写与扫描噪点。
- `q-t4-14-v2.png`、`q-t4-16-v2.png`、`q-t4-18-v2.png`：第 4 讲题 14/16/18 题图去除蓝红手写笔迹后重绘，保留印刷线框、字母、直角与角标、灰色山体，宽度统一 1000 px。
- 文件名加 `-v2` 后缀以绕过站点静态资源 7 天缓存；旧名文件已从 `data/bank/figures` 删除，`questions.json` 四处引用全部指向 `-v2`。
- 重建链路重跑通过：`build2.py` → 44 轮 `pipeline.py --check` 全 PASS → 937 题（题图 57 处，E=0 W=31）→ `imp_20261211_003` `unchanged 44`（备份 `questions.20261211T142010.json`）→ `check-formulas.ts` 5 824 字段 `failing_parts=0`。
- 页面验收截图：`shots/bank-937-vector-p10.png`、`bank-937-vector-p10-opt.png`、`bank-937-vector-p11.png`、`bank-937-tri-p17.png`、`bank-937-tri-p18.png`、`bank-937-tri-p18-fig16.png`、`bank-937-tri-p18-fig18.png`。

### 已知缺口

- **识别耗时与 5 秒目标**：13 步手写结构化输出约 700–1300 token，供应商实测 25–40 tok/s，仅生成就需 20–50s；`fast` 档（8B）端到端 13.4s、`quality` 档（32B）55–130s。流式首字实测 1.0s，但没有实现 SSE 增量渲染。
- **自动纠偏未启用**：投影/主轴类角度估计在真实照片（桌面背景、阴影、汉字多向笔画）上误判率高，实测把 0° 图判成 10°，因此只做「去背景 + 居中」，摆正交给拍摄页旋转按钮；180° 不自动判断。

## [0.4.1] - 2026-12-06

按《错题本 V4 缺陷修复需求单》修复 25 条缺陷（P0 3 条、P1 13 条、P2 9 条）。

### 判题与掌握态（P0）

- **BUG-01** 比较符归一化后严格比对（`> < ≥ ≤ ≠ =`），方向不一致直接判 `wrong`；新增“结论一致性”校验：标准答案与学生结论都投影到变量关系（`b>a>1>c` 与 `b>a>c` 视为同一结论），方向不符时不得判 `correct`。
- **BUG-02** 掌握态以 `review_states` 为唯一数据源，支持单轮会话（`rounds_planned=1`）；台账/详情/筛选复用同一 `stateOf`。
- **BUG-03** 复做串题防护改为校验「批改记录的 `confirm_id` 是否本次提交」，不一致返回 `409 CONFIRM_MISMATCH`。

### 数据一致性（P1）

- **BUG-04** 未到期返回 `409 NOT_DUE`；同一 `confirm_id` 重复提交返回上次结果，不新增 attempt、不推进 stage。
- **BUG-05** `POST /api/grade` 以 `confirm_id` 幂等，重复调用返回同一 `task_id`。
- **BUG-06** 存储写入合并：内存变更 → `setImmediate` 合并落盘；快照前备份 `db.json.bak`；失败指数退避并返回 `503 STORAGE_BUSY`；备注改追加日志（`notes.journal`）保证接口返回即耐久；任务进度仅内存更新；`DATA_DIR` 进程锁；退出前 flush。
- **BUG-07** 服务端按 `content-length` + 流式截断双重校验，超限 `413 FILE_TOO_LARGE`；前端原图 >12MB 直接提示。
- **BUG-08** 上传一律 `sharp` 解码并重编码 JPEG（长边 1800，q88）；仅接受 JPEG/PNG/WebP，SVG/HEIC `415`；回显固定 `image/jpeg` + `nosniff`。
- **BUG-09** 取消 `?token=` 通用凭证；图片改用 5 分钟 HMAC 签名地址（绑定 image_id + user），过期/篡改 `403`。
- **BUG-10** 新增 `token_version` 与 `POST /api/auth/logout`；refresh 轮换（旧 refresh 立即失效）；access 缩短至 30 分钟；生产环境缺 `JWT_SECRET` 拒绝启动。
- **BUG-11** 登录 5 次/分 + 20 次/时 + 10 次失败锁 15 分钟，超限 `429` 带 `Retry-After`；注册 3 次/时（`REGISTER_RATE_PER_HOUR` 可配），响应体对已注册/未注册完全一致。
- **BUG-12** 台账 `days` 缺省 0（不限），统计与分组基于全量，新增 `total_all/total_filtered`。
- **BUG-15** 移除真题 451 分支（`MODEL_EXAM_POLICY` 默认 `allow`），文案改为“仍会发送至第三方模型”。
- **BUG-19** `sample_id` 白名单 + 样本文件 sha256 校验；样本走原图直传，避免客户端重编码导致绑定失效。

### 列表、路由与体验（P2）

- **BUG-13** 新增台账详情页（`#/ledger/:id`）与只读批改页（`#/grade/:id`）；删除未挂载的 `RecordsView`。
- **BUG-14** 补齐 192/512/maskable 图标；SW 导航 network-first、哈希资源 cache-first、缓存名带构建版本、离线回退随 scope；更新后提示刷新。
- **BUG-16** 台账/复习/记录统一 `limit`（默认 20，≤50）+ `offset` + `has_more`，前端“加载更多”。
- **BUG-17** hash 路由（`#/flow`、`#/ledger/:id`、`#/grade/:id`、`#/review`、`#/feynman/:id`、`#/bank`）；批改完成写 URL，刷新可复原；确认页有未提交编辑时切换视图/关闭页面会二次确认。
- **BUG-18** 费曼页先查 `by-grade`，有会话直接展示结论，只有“再检验一次”才新建。
- **BUG-20** CORS 改 `CORS_ORIGINS` 白名单；补 CSP（含 `font-src data:`）、`X-Frame-Options`、`Referrer-Policy`、`nosniff`，HTTPS 下加 HSTS。
- **BUG-21** 凭据错误返回 `401 BAD_CREDENTIALS`。
- **BUG-22** 解锁失败与“确实为空”分开，失败可重试；备注保存失败保留输入并提示。
- **BUG-23** 缺失静态资源与未知非根路径返回 404；非法 `subject` 返回 `400 UNKNOWN_SUBJECT`。
- **BUG-24** 台账行内不再重复徽章；操作按钮横排换行。
- **BUG-25** 文案/版本/能力开关对齐：五通道、JSON 存储、`review_scheduling` 与 `feynman_followup` 置真。

### 题库导入（761 题）

- 题库从代码常量迁出到 `data/bank/questions.json`（761 题 / 3.25 MB / 24 张题图），`src/bank/loader.ts` 按 mtime 热加载；内置 8 道演示题改号 `M-DEMO-001～008`（`src/bank/builtin.ts`），`samples.ts`、`mock.ts` 同步。
- 新增管理接口 `/api/admin/bank/*`：`stats`、`import`（任务列表）、`import/preview`、`import/commit`、`import/:jobId`、`import/:jobId/rollback`；`ADMIN_TOKEN` 令牌鉴权，未配置时 `503 ADMIN_DISABLED`。
- 新增 `src/bank/import.ts`：19 类 E 级校验 + 5 类 W 级告警（全量跑完再汇总）、内容指纹去重、`skip/update/upsert` 三模式、快照 + 原子替换 + 回滚、JSONL 审计。
- `/api/bank/questions` 支持 `topic`/`limit`/`offset` 并返回专题分布；`/api/meta` 的 `bank.math_questions` 由 8 变 761，另给 `demo_questions`。
- 题库页新增专题筛选、每页 12 题分页、解析折叠；新增 `MathText` 支持中文与 LaTeX 混排（全库 4740 个待渲染字段零降级）。
- 新增脚本 `build-bank-file.mjs`、`bank-import.ts`、`qa-bank-import.ts`、`qa-locate.ts`、`check-formulas.ts`；自动化验收 8/8 通过。详见 `docs/题库导入说明.md`。

### 测试

- 新增 `scripts/qa-fixes.ts`（37 条断言）、`qa-review.ts`（到期与幂等，自启隔离实例）、`qa-state.ts`（掌握态规则）、`qa-full-loop.ts`（8 样本 ①→⑥）、`bench-store.ts`（5000 条写入基准）。
- `e2e-users.ts` 适配注册受理态契约；`qa-ui.ts` 适配台账详情与只读批改页。

### 已知缺口

- 5000 条 / 7.7MB 下，备注接口 P95 11.9ms、20 并发 92.6ms、写盘期间事件循环最大延迟 21ms；整库快照仍在主线程（后台任务），未拆 worker。
- 502 条记录的 26 页翻页未做端到端造数验证，只验证了 `limit/offset/has_more` 语义。
- 断网下的解锁失败提示、iOS Safari / Android Chrome / 微信内真机 PWA 安装未在真机验证。

## [0.4.0] - 2026-12-05

### 变更

- 存储层由 SQLite 改为 JSON 文件：全量内存 + 临时文件原子改名；多记录写操作单批次落盘，保持原有同步接口不变。
- 移除 `better-sqlite3` 及建表 SQL，运行时依赖全部为纯 JS 或官方预编译二进制。
- 构建改为 `tsc + tsc-alias`：一次 `pnpm run build` 产出前端静态目录与独立后台包 `build/server/`，可在源码树外 `node dist/index.js` 启动。
- 包管理迁移到 pnpm workspaces；CI 改为 `pnpm install --frozen-lockfile`。
- 新增 `BASE_PATH` 部署基址，联动 Vite base、Fastify 前缀、前端 API、静态资源、manifest 与 Service Worker。
- `PORT` 默认 8790；`HOSTNAME` 作为 `HOST` 别名（仅显式可绑定地址生效）。
- 新增 `scripts/export-sqlite-to-json.mjs`，只读导出旧库，支持一次迁移。

### 校验

- `typecheck`、`build`、`check:secrets`、`test:e2e`、`test:users`、`test:errors`、`test:v4`、`test:ui` 全部通过。
- 独立后台包在 `/v4` 基址下验证：health、页面、assets、manifest、样本图均 200。

## [0.3.0] - 2026-11-29

### 新增

- F2 智能自适应：`useLayoutTier`（断点 + pointer + 触控点 + 性能分档）、`styles/breakpoints.css`（44px 触控、手机底部操作条）。
- F3 页内取景（B 通道）：`getUserMedia` 取景、canvas 抓帧、手电开关、3 分钟上限、离开页面释放视频流；仅触屏小屏显示，失败自动隐藏。
- `nginx/routes.conf`：`/` 与 `/v4/` 灰度分流、`/api` 反代。

### 未完成

- F1 跨端同步：缺少 `questions.row_version/updated_at` 变更源，且 refresh 为无状态 JWT、无法按设备吊销；需先改认证与题库模型，本轮不冒险落地。

### 校验

- `npm run build`、`npm run check:secrets` 通过。
- 375 / 1440 两档：无横向溢出；375 显示页内取景入口，1440 隐藏。

## [0.2.0] - 2026-11-29

### 新增

- ⑤ 艾宾浩斯复习：1/2/4/7/15/30 调度、做错重置、今日清单、原地复做。
- 节点级判题：`pass_criteria` 前置，`rule / verify / compare` 三档降级，记录 `judge_mode`，无判据标 `no_rubric`。
- ⑥ 费曼两轮：模板只填槽、听众视角、术语闸门、四维评分、`effective_verdict` 回写。
- ⑮ 错题台账：三态、七类错因筛选、统计条、复习/检验/详情联动。
- 语音作答：`MediaRecorder` 录音 ≤60s → ASR → 回填可编辑文本。
- SymPy 等价判定，失败降级 LLM。
- 模型五通道探活；OCR 输出适配层；空白图与退化输出拦截。
- PWA 应用外壳缓存（`/api` 不缓存）。

### 变更

- 印刷体通道由 PaddleOCR-VL-1.5 替换为 DeepSeek-OCR（首响应从 50–91s 降至 0.3–1.0s）。
- 上传增加图片内容校验，拒绝"文本改名 .png"。

### 修复

- 识别结果退化（重复 `}`）时不再进入下游，自动切换视觉兜底。
- 空白图片不再触发模型编造题干。

### 文档

- 新增 `docs/ocr-replacement-verification.md`、`CONTRIBUTING.md`、`CHANGELOG.md`。
- README 重写为仓库首页，补充截图、目录结构、使用说明与已知限制。

## [0.1.0] - 2026-11-27

### 新增

- ① 拍照上传、② 双通道识别、②b 强制确认、③ 题库定位、④ 首次批改。
- 多用户邮箱登录与数据隔离；SQLite（WAL）存储。
- 8 条标注演示样本与题库/知识脉络。


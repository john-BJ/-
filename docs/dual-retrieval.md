# 双路检索互校（题库指纹 + 向量召回）

> 版本：V0.9.5 起（主站 / 扣子站 / 人大附中站同源；rdfz 托管环境默认关闭向量路）。  
> 代码：`apps/server/src/locate/{dual.ts,dual-index.ts,service.ts}`、`apps/server/src/gateway/embed.ts`、`apps/server/src/routes/locate.ts`；前端 `components/LocateChoiceCard.tsx`、`pages/GradeView.tsx`。

## 1. 判定口径

- **F 路（题库指纹召回）**：题库 + 公共题池的文本相似度 `similarity(stem, stem_plain)`，TopK ≥ 5。
  - `F_PASS = F_top1 ≥ LOCATE_HIGH_SCORE(默认 0.85)` 或 `F_top1 ≥ 0.62 且 (F_top1 − F_top2) ≥ LOCATE_MARGIN(默认 0.08)`。
- **V 路（向量召回）**：OpenAI 兼容 `/embeddings`（默认硅基流动 `BAAI/bge-m3`），索引内所有题库 + 公共题池题干向量做余弦 TopK（`VECTOR_TOP_K`）。
  - `V_PASS = V_top1 ≥ VECTOR_HIT_THRESHOLD(默认 0.80)` 且 `(V_top1 − V_second) ≥ VECTOR_MARGIN(默认 0.03)`；只有一个候选时边际记 1。
- **短路顺序**：强制未命中样本 → 用户题池 `stem_hash` 精确（`decision:'exact'`，不调用嵌入）→ 题库 `stem_hash` 精确（`exact`，不调用嵌入）→ 非精确双路判定。

| 场景 | 条件 | hit | matched_by | decision | 后续 |
| --- | --- | --- | --- | --- | --- |
| 强制未命中 | `forcedMiss` | 沿用现逻辑 | 现逻辑 | `skipped` | 不自动命中 |
| 精确命中 | 题池/题库 stem_hash 相等 | true | exact | exact | 复用，不调嵌入 |
| 双路一致 | 两路可用；F/V Top1 同候选（source+id）；F_PASS 且 V_PASS | true | dual | `dual_confirmed` | 复用题库解；不调 reason 模型 |
| 不一致/单路过阈值 | 两路可用、不满足自动命中、至少一路过阈值 | false | none | `needs_review` | 候选 Top3 供学生裁定；先走官方/模型解 |
| 两路均不过阈值 | 两路可用、均未过阈值 | false | none | `miss` | 模型解；候选仅排查 |
| 向量不可用 | 关闭/未配/构建中/失败/写盘失败 | 按 F_PASS | fingerprint / none | `degraded_single` | 旧行为 + 显式降级说明；`vector_score` 全 null |
| 人工裁定 | 学生从 needs_review 候选选定 | true | manual | `manual_confirmed` | 用所选候选题解覆盖缓存；已批改 409 |

## 2. 配置项（`.env.example` 同名字段，均有默认值）

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `DUAL_RETRIEVAL` | `auto` | `auto` 按可用条件启用；`off` 强制旧单路、不调用嵌入 |
| `EMBEDDING_PROVIDER` | `siliconflow` | 仅实现 `siliconflow`；`none` 等同关闭 |
| `EMBEDDING_BASE_URL` | 继承 `SILICONFLOW_BASE_URL` | 请求 `<base>/embeddings` |
| `EMBEDDING_KEY` | 空 | 空则回退 `SILICONFLOW_KEY_DEEPSEEK`（只在服务端） |
| `MODEL_EMBEDDING` | `BAAI/bge-m3` | 换模型 → 索引 `model` 不匹配自动重建 |
| `EMBEDDING_TIMEOUT_SEC` | `15` | 单次超时（1–120） |
| `EMBEDDING_BATCH_SIZE` | `32` | 批大小（1–64） |
| `VECTOR_TOP_K` | `5` | 每路内部候选数（3–20）；展示固定前 3 |
| `VECTOR_HIT_THRESHOLD` | `0.80` | V 路 Top1 命中阈值 |
| `VECTOR_MARGIN` | `0.03` | Top1 与 Top2 最小差 |
| `DUAL_INDEX_FILE` | 空 → `DATA_DIR/index/dual-retrieval.json` | 派生缓存，不进导出 |

启用条件：`DUAL_RETRIEVAL=auto` + `EMBEDDING_PROVIDER=siliconflow` + `effectiveMode==='live'` + 嵌入密钥存在 + 索引可用。`PROVIDER_MODE=mock` 下向量路默认关闭（`degraded_single`）。嵌入调用**不加入** `Role/ALL_ROLES`，不参与 `healthCheck()` 的 `live_ready`。rdfz 托管环境（`RDFZ_APPLICATION_TOKEN` / `modelMode=platform`）默认 `hostedDisabled=true`，`vector_state='disabled'`，不发任何出网嵌入请求。

## 3. 索引与对账

- 条目：`{kind:'bank'|'user', id, stem_hash, text_hash, embedding}`；元数据：`version/model/dim/source_digest/user_digest/built_at`。
- `source_digest` 对 `allQuestions()` 的 `question_id + sha256(题干)` 排序后整体摘要；`reloadBank()` / `BANK_FILE` mtime 变化后下一轮检测到摘要变化，后台单飞重建（重建期间本次请求按「向量索引构建中」降级）。
- 公共题池（`listUserQuestions()`）批改落库后由 `notifyUserPoolChanged()` 异步补嵌入，不阻塞批改；`user_questions.owner_id` 写账号 id，不按档案过滤。
- 写盘：`DATA_DIR/index/dual-retrieval.json`（临时文件 + 原子改名）；只读/写失败时置 `state='error'` 并降级，不崩溃、不阻断定位。
- 失败退避：构建或查询嵌入失败 30s 冷却；冷却期外下一轮自动重建/恢复。
- **嵌入只发题干**：`stem_plain`（为空退 `stem` 去 `$`），截断 2000 字符；不发送 hint/answer/analysis/method/full_derivation/学生步骤/备注/邮箱/档案名/owner_id。

## 4. 前端交互

- 确认 → `/api/locate` 返回 `decision='needs_review'` 且有候选时，流程暂停在「定位候选确认」（`LocateChoiceCard`）：候选 Top3 展示题干摘要、文本分、向量分与综合分；「就是这道题（采用题库解）」调用 `POST /api/locate/choice` 后继续 `/api/grade`；「都不是，按模型解批改」直接继续 `/api/grade`。
- 批改页「溯源与知识点」：展示定位方式（`exact/dual/fingerprint/manual/none`）、双路状态徽标、中文原因、两路 Top1 分数与模型名、决策标签；`degraded_single` 在命中/未命中都显示降级 Banner；旧快照缺字段时回退旧 `reason` 或「历史记录未保存双路明细」。

## 5. 阈值校准记录

- 当前默认值 `VECTOR_HIT_THRESHOLD=0.80`、`VECTOR_MARGIN=0.03`、`LOCATE_HIGH_SCORE=0.85`、`LOCATE_MARGIN=0.08` 沿用《实施说明书》与本仓原 F 路阈值；本轮修复前的 F 路自动命中行为保持不变（仅在新题「needs_review」与双路一致时变化）。
- 离线接口验收（`pnpm run test:dual`，确定性假嵌入 16 维 + 假上游）：覆盖精确短路（嵌入 0 次）、双路一致、首选不一致、仅单路、miss、`DUAL_RETRIEVAL=off`、嵌入 503、重建与持久化，35/35 通过。
- 真实 `BAAI/bge-m3` 上线前建议：抽取 50–100 道标注同义改写题，使用 `/api/locate` 输出记录 `channels.vector.top1 / margin`，按「误自动命中为 0」优先选择阈值并回填本表（当前默认是保守值，宁可多一次人工确认也不误用题库解）。

# 席位偏好语义工作台

客服收到自由书写的中文席位留言时，可以先核对旅客、行程和表达的态度，再把带有原文依据的偏好转给订座人员。工作台保存工单与处理记录，所有交接都只是偏好说明。实际席位由订座人员按剩余席位决定。

## 本地使用

使用 Node.js 20 或更新版本。依赖已预装后，可以直接构建、测试和体验完整流程。

```sh
npm run build
npm test
npm run demo
npm start
```

服务默认监听 `127.0.0.1:3000`。可通过 `PORT` 和 `DESK_FILE` 选择本地端口与持久化文件。每份文件由一个服务进程使用。服务面向可信的本地操作员，角色由调用方传入。普通业务请求需包含 `X-Desk-User` 员工编号和 `X-Desk-Role`（`agent`、`editor`、`auditor`）。对写入操作使用 `Idempotency-Key`，原样重试会得到当时的回执。换内容提交应使用新的编号。

例如在工单登记前先预览留言：

```sh
curl -sS http://127.0.0.1:3000/analyze \
  -H 'Content-Type: application/json' -H 'X-Desk-User: desk-01' -H 'X-Desk-Role: agent' \
  -d '{"text":"小林去程请不要静音车厢","context":{"travelers":[{"id":"lin","aliases":["小林"]}],"legs":[{"id":"out","aliases":["去程"]}]}}'
```

分析结果包括候选、按旅客和行程划分的判读、需要复核的原因与相关原文。用于定位的 `start` 和 `end` 是对原文字符串的 UTF-16 半开区间。一个没有单独登记旅客或行程的对象字段用 `*` 表示。登记了多个对象而未点名时，默认覆盖该维度的全部登记项。分号、句号、感叹号、问号或换行会结束前面建立的范围。引号内的转述保留候选出处供浏览，引述本身不形成可交接判读。

## 常用入口

| 操作 | 用法 |
| --- | --- |
| 留言预览 | `POST /analyze` 接收 `text`、可选 `context` 与词表 `version` |
| 整批预览 | `POST /intake/preview` 接收带 `id` 的 `messages` 与可选 `version`，汇总可处理、待澄清、原文待编辑和无明确意向 |
| 登记来件 | `POST /cases` 接收 `id`、`text` 与可选 `context`，保存首版及当时采用的词表 |
| 修改来件 | `POST /cases/:id/revisions` 接收当前版本号 `expected`、完整 `text` 和可选的更新范围 |
| 复核来件 | `GET /cases/:id/triage` 查看补问，`GET /cases/:id/reviews` 列出待办与已完成处理，`POST` 写入 `expected`、`key`、`action`、`reason`，确认时同时给出 `candidate`、`polarity`、`evidence` |
| 发出补问 | `GET /cases/:id/triage` 的每个问题都带有序 `options`（稳定 `id`、从 1 开始的 `ordinal`、短回复 `label` 与成套 `effects`）。`POST /cases/:id/questions` 接收 `id`、`expected` 与分组定位（`group`，或 `decisionKeys`，或 `code`+`traveler`+`leg`+可选 `topic`；只有一个待澄清分组时可省略定位），把**当时发出的选项顺序与候选语义冻结**为问题记录；也可用 `options` 提交坐席整理过的有序选项，其处置只能引用本分组的判读 |
| 登记旅客答复 | `POST /cases/:id/questions/:qid/answers`（另有 `POST /cases/:id/answers` 带 `questionId`，以及 `/clarifications/...` 同族入口）接收 `reply`（如“第二个”“第2个”“靠窗”）、`optionId` 或 `ordinal`。序号一律按**该问题发送时冻结的选项**解释，刷新或列表换序都不会改变“第二个”的去向；同一问题同一选项的重复回执只返回原答复 |
| 查看补问与当前有效性 | `GET /cases/:id/questions`、`GET /cases/:id/questions/:qid` 返回冻结选项，并逐选项给出相对当前工单版本的 `viability` 映射与原因（`target_missing`、`candidate_missing`、`candidate_changed`、`interpretation_changed`、`review_conflict`、`review_dismissed` 等）；已答复问题另带 `application` 与 `blockers` |
| 生成交接 | `POST /cases/:id/handoffs` 接收交接 `id` 和工单版本 `expected`。已有交接可通过 `GET /cases/:id/handoffs/:handoffId` 按原版本查阅 |
| 词表管理 | `GET /policies` 查看版本，维护人员用 `POST /policies` 登记完整词表，再用 `POST /policies/:version/activate` 和 `expected` 指定旧版本后启用 |
| 回归检查 | `POST /compare` 对比同条留言使用两个词表的判读和出处；工单用 `GET /cases/:id/policy-impact?version=...` |
| 语料校验 | `POST /quality/annotations` 接收 `documents`，每条含 `id`、`text`、`context` 和按标注人分开的 `ballots`。结论和原文依据均一致的记录可以转成带人工标签的语料 |
| 词表验收 | `POST /quality/score` 接收 `samples`，从人工标注计算覆盖、误判和出处命中。 `POST /quality/qualification` 接收 `from`、`to` 和 `cohorts`，可按强偏好反转、漏判、原文依据丢失和新增人工复核设定退化上限 |
| 用语覆盖 | `POST /quality/coverage` 接收 `messages`，查看未命中短句及未匹配到席位意向的修饰词 |
| 操作记录 | `GET /audit` 可按 `after`、`limit` 和 `subject` 查版本及业务操作 |

复核中的 `key` 对应分析输出，例如 `quiet/lin/out`。确认时引用的原文必须覆盖所选候选的席位表述。没有可确认的项可标记为 `dismiss` 并说明原因。工单发生修订后按新版本重新判读，历史复核和交接仍可查。现有用例与演示采用合成留言。

## 补问与旅客答复

当一句留言在同一旅客、同一段行程上存在互斥或态度缺失时，`triage` 会把同一歧义合并成一个补问分组（例如去程同时说靠窗和靠过道，分组为 `seat_side/lin/out/side`，`decisions` 同时包含 `window/lin/out` 与 `aisle/lin/out`），并生成一次可以列给旅客的有序回复。

- **发送即冻结。** `POST /cases/:id/questions` 保存的问题记录包含发送时的 `prompt`、适用的 `traveler`/`leg`/`decisionKeys`、争议原文 `evidence` 和完整 `options`。每个选项的 `effects` 是成套处置：直接选一个方向时，所选判读按候选确认，相斥的另一方在同一答复包内明确放弃；`reject_all`（“都不接受”）成套放弃两项；`conditional_choice`（“保留一个为首选，另一个在明确的条件下再考虑”）确认首选，并把另一方作为带 `condition` 的条件让步附到交接首选行的 `conditional` 中。这些都只是**一条旅客答复**，不会被拆成两条人工复核记录。
- **短答复按快照解释。** “第二个”“第2个”“2”“opt-2”或选项文案都能解析；序号对照的是问题记录里冻结的 `options` 顺序，而不是 `triage` 当前重新生成的草稿。因此客服刷新页面、分析列表换序或工单修订之后，旧答复仍指向发送时的那个选项和同一段行程，不会串到其他行程或分组。
- **答复只解决对应分组。** 去程选边不会改动返程的静音车厢判读；一个工单可以有多个补问，答完一处后仍可对剩余歧义或后续来件继续发问、收答。
- **与人工复核并行。** 人工复核写入的是当前修订的 `reviews`，不会抬高工单版本号；另一位客服在补问发出后完成无关复核，原问题答复照常登记和办理。同一判读已被人工确认/忽略时，复核结论优先，补问映射会标注 `compatible_review` 或冲突原因。
- **变化要显式呈现。** 工单修订或状态变化后，`GET /cases/:id/questions` 逐选项计算当前映射：办理对象消失为 `target_missing`，相斥候选丢失或态度反转为 `candidate_missing`/`candidate_changed`，旧让步与新原文解释冲突为 `interpretation_changed`，与人工复核冲突为 `review_conflict`/`review_dismissed`。已经成立且未受影响的选择继续有效；无法兑现的处置不会被强行拼进交接。
- **沉默不是确认，重复不重复办理。** 没有收到答复的补问不会产生任何选择，仍待澄清的判读会继续阻止交接；同一 `Idempotency-Key` 原样重试返回当时回执，同一问题同一选项的重复业务回执返回同一条答复并标记 `duplicate`。
- **交接可追溯。** 交接行带 `provenance`：人工复核为 `source: "manual_review"`；补问答复为 `source: "clarification_answer"`，其中保存问题编号、发送版本、选项编号/序号/文案、旅客答复原文与解析方式、登记人以及发送时的争议原文。明确放弃的判读除保留在 `dismissed` 外，还在 `dismissals` 中带有同样的溯源。订座人员因此能从一项确认或放弃回溯到发送时的选项和原来有争议的依据。
- **原文与问答分离。** 旅客答复只保存在工单的 `questions` 记录中，不会改写或重新拼接 `revisions` 里的原始留言；能否办理始终按当前有效判读与选择计算。手工复核流程和无需补问即可交接的流程保持不变。

## 结构

`src/language` 管理规范化坐标、词表、分句与引述。`src/semantics` 处理修饰范围、旅客与行程、选项冲突、补问选项生成与短答复解析（`clarify.ts`、`triage.ts`）以及语料质量。`src/workbench` 提供本地接口、工单修订、补问快照与答复登记（`clarifications.ts`）、交接和操作记录，文件内的业务变更与请求回执一同原子写入。

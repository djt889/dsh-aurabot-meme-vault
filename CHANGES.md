# 梗百科变更记录

## 2026-12-23 · 设置页放回关键项、档位写清楚数字

- 主人：12-22 精简过头，少了关键设置，档位区别没讲清。设置改成 5 页页签（`index.mjs` 导出 `configSections`，同鱼游记）：常用 / 聊天里怎么用梗 / 从哪收新梗 / 审核门槛 / 存放位置，共露 24 项。
- 档位说明由 `lib/config.mjs` 的 `collectLevelNote` / `aiLevelNote` 按档位表现算：每个来源多久看一次、每天最多几次、合计；AI 每天额度、每 10 分钟几个、一天大约几个词。下拉选项也带上合计数字。
- 档位与露出的来源开关不再冲突：`expandLevels` 改成「档位开 且 来源开关开」，档位不会把关掉的来源重新打开；间隔/上限/额度仍由档位换算且不露出。
- 新增 `llmAcceptConfidence`（AI 收录门槛，默认 0.7，线索词自动 +0.15），替代写死的常量，默认值与旧行为一致。
- 站点采集每日详情上限改跟档位走（少收 20 / 正常 40 / 多收 80），之前配置里已经按档位算出 20/80，但采集时一直按常量 40 走。
- 现有配置全部是默认值，升级后行为不变。

## 2026-12-23 01:20 · 建仓与上架整理

- 发布者定为 djt889：`package.json` 补 author、repository，`LICENSE` 版权行改成 djt889；包名仍是 `@dafeiyu/meme-vault`。
- `package.json`：category 改成市场认的 `tool`；capabilities 补 `process`（站点采集要启动 Python 子进程）；补 `platforms`；发布包不再带 `test/`、`docs/`、`scripts/`，加上 `CHANGES.md`。
- `lib/config.mjs`：旧版梗库位置 `v1DbPath` 默认值从本机路径改成空；已经导入过的不受影响（导入只在第一次跑）。
- `scripts/import-drill.mjs`：源文件改用环境变量 `MV_OFFICIAL_JSON`、`MV_V1_DB` 指定。
- README 改写成给用户看的说明；删掉空的 `tmp/`。

## 2026-12-22 13:21 · AI 自己审新梗、设置精简

- `lib/brain.mjs` `applyEnrichment`：待审核条目交给 AI 定。和相近的已有梗是同一个 → 并进已有条目（标题变别名）；不是梗或把握低于 0.6 → 进回收站（面板可恢复）；有把握 → 写好释义直接收录为 active。词库自带释义保留原文，AI 只补空项。手改 / 锁定条目不动。
- `enrichCandidates` 不再只挑「待整理」，所有待审核条目都排队；现有约 1500 条会按每 10 分钟几条慢慢消化。
- `lib/enrich.mjs`：提示词带上公开释义和疑似重复对象，多一个 `same_as_similar` 字段；仍然只发词本身，不发群聊原文。
- 设置只露 6 项：自动附解释、收新梗勤快程度、AI 审新梗档位、留意群里新词、在线查梗、采集脚本位置。其余细项隐藏，由 `lib/config.mjs` 的档位换算；没设档位时按旧细项走。

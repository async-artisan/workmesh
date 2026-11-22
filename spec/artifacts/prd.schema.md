# PRD 工件规范（kind: PRD）

允许扩展名：`.md`。交付时 `--kind PRD`。

## 推荐信息结构

正文应覆盖背景、目标与范围、用户场景、可判定验收、边界/异常和依赖。按风险合并或展开章节，不以固定标题、页数或章节数量决定质量；正式提交必须满足下方的候选元数据与基线约束。

```markdown
# <需求标题>（YFF-001）

## 背景

## 目标与非目标

## 用户故事

## 验收标准（可测、可判定）

## 边界与异常

## 外部依赖
```

## 自检项（`workmesh deliver` 本地执行）

| 检查项     | 要求                    |
| ---------- | ----------------------- |
| `exists`   | 文件真实存在            |
| `fileType` | 扩展名属于 PRD 允许列表 |
| `notEmpty` | 文件非空                |
| `anchor`   | 路径或摘要含需求编号    |

平台侧二次校验：uri 不得为绝对路径、不得含 `..`、必须声明 `schemaVersion`、自检项必须全部通过、锚点必须能被平台独立验证（agent 自称"已带锚点"不算）。

## 验收标准写法

每条标准必须可测、可判定，避免"体验良好"这类无法判定的描述：

```markdown
- [ ] 未配置 key 时，模型选择下拉禁用并提示"请先配置 key"
```

## 从本地理解稿生成待评审 PRD

用 `product update --request <id> --understanding @understanding.json` 更新理解稿。简单需求可以不配置 `prdReview`，沿用原草稿；需要评审多个场景或明确记录风险时，按实际情况写入结构：

```json
{
  "acceptance": [
    { "key": "import-ok", "text": "上传合法 CSV 后显示已导入的行数", "verification": "DEMO" },
    { "key": "import-limit", "text": "超过 1000 行时拒绝整批，不写入数据", "verification": "TEST" }
  ],
  "prdReview": {
    "scenarios": [
      {
        "priority": "P1",
        "title": "批量导入",
        "flow": "选择合法 CSV 并提交，查看结果",
        "acceptanceKeys": ["import-ok"]
      }
    ],
    "risks": [
      {
        "kind": "BOUNDARY",
        "text": "每批最多 1000 行，超限不执行部分导入",
        "acceptanceKeys": ["import-limit"]
      }
    ]
  }
}
```

- 场景按 `P1 / P2 / P3` 输出，同优先级保持输入顺序。每个场景写清用户所做的事和可观察结果；每项风险描述一个适用的约束或失败情形。`risks` 可省略；支持 `BOUNDARY`（边界）、`EXCEPTION`（异常）、`NON_FUNCTIONAL`（非功能要求）和 `DEPENDENCY`（外部依赖），只为填写的类别生成章节。
- 场景与风险的 `acceptanceKeys` 只能引用已有验收条款；每条正式验收至少被一个场景或风险引用。验收本身仍只有 `key / text / verification`，不在风险结构维护第二份成功标准。CLI 检查结构与引用，不判断是否漏掉业务风险。
- 运行 `product confirm` 后执行 `product draft --json`；从 `data.file` 取正文，从 `data.acceptance` 取候选所需的验收 JSON 数组。改动理解稿会使旧确认失效，需要重新确认和出稿，先前文件保留。设 `prdReview: null` 可回到普通草稿。

## 正式提交边界

prd.md 是本地 Product Agent 生成的正文。正式 PRD 必须通过 workmesh candidate --kind PRD 提交为 DocumentRevision 候选，并携带已确认的 Understanding 基线、deliveryScope 和 acceptance。候选会自动创建 PRD_PUBLICATION 评审请求，只有 Web 上的 HUMAN 评审全部批准后才会发布。

任务 ArtifactSet 的 deliver --kind PRD 只表示一次任务交付，不会自动更新正式 PRD 的 currentPrdRevisionId。需要让 PRD 成为需求事实基线时，必须走 DocumentRevision 候选路径。

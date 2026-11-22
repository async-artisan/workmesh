# 原型交付与验收

新发布的 `software-delivery` 模板在设计步骤要求原型。`prototypeRequired: true` 的步骤必须输出 `DESIGN`，使用 `PUBLISHED_PRD` 基线，并配置产品与 QA 的任务验收槽。设计直接消费已发布 PRD，不接受其他 PRD 工件替代。`software-delivery-no-ui` 不增加设计步骤或原型门禁；既有实例继续使用原工作流修订。

## 打包、验证与提交

从当前认领创建快照，准备一份独立 UTF-8 HTML（最多 2 MiB，以 HTML doctype 和根元素开头）。原型只用示例数据，不放凭据、真实业务数据或外部依赖。先在受控环境核对交互；不要在有真实账号和业务访问权限的浏览器中执行不受信任的原型。

```bash
workmesh prototype build --snapshot <snapshotId> --file prototype.html --bundle prototype.json --json
workmesh prototype verify --snapshot <snapshotId> --bundle prototype.json
```

将 `build` 输出的 `data.manifest` 保存为 `deliver-manifest.json`，沿用 `workmesh deliver --task <taskId> --claim <claimId> --snapshot <snapshotId> --expected-version <当前任务版本> --manifest deliver-manifest.json`，使用返回的 `reviewRequestId`，不要另创建评审。已存在的异内容包不会被覆盖；应为改过的原型指定新文件名。

原型包为 `DESIGN / HOSTED / application/vnd.workmesh.prototype+json`，字段为 `schemaVersion: "1.0" / snapshotId / prdRevisionId / prdSha256 / prototypeSha256 / htmlBase64`。服务端重算包和内部 HTML 的摘要，在交付事务中对照当前快照、需求代次及当前发布内容。`build` 和 `verify` 只检查结构、准确字节及绑定，不运行 HTML 或脚本，也不证明业务功能正确。需要记录行为时仍按现有评审证据机制说明验证来源与结果。

## 人工决定、返修与归档

- 评审页展示原型与所绑定的 PRD，下载时复核字节；平台不会在评审页运行 HTML。产品核对约定的场景和范围，QA 核对可见行为、边界和失败路径。两边分别在既有槽位通过一次性确认票据提交，全部批准后任务才完成。
- 要求修改会恢复原任务及下游受影响任务到新代次，释放旧认领、清除当前快照与工件引用。返修方重新认领、获取快照和构建包；旧槽位决定不能沿用。更换或撤回发布基线时，旧原型不能用来批准当前任务。
- 原评审、原工件集和两者的绑定构成归档。不另外写一份批准状态。拥有对应 PRD 知识库读取权的评审人可回读历史原型和绑定修订的验收条款，不以新版条款替换。归档不返回 PRD 正文，不扩大文档历史查询权限。历史决定只说明当时的结果，不替代当前验收。

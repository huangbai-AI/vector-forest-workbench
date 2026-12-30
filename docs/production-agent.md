# 用工作台助手查进度、回传成果

需要项目协作权限。可以在项目页问助手「这个项目的精剪还有几条修改意见？下一步谁负责？把审片链接也给我。」助手会读取当前项目的数据。同名项目请先核对月份和项目编号。

## 查询项目

已登录的助手可通过 `GET /api/workbench?agent_tools=1` 查看当前账号可用的工具。以下请求均以 JSON 发给 `POST /api/workbench`，沿用工作台的登录或助手授权。先用 `list_projects` 查到项目的 `id`，在下方替换 `项目编号`。

```json
{
  "action": "agent.tool",
  "input": {
    "name": "get_project_production",
    "args": { "projectId": "项目编号" }
  }
}
```

- `result.steps` 列出各步的编号、状态、负责人、前置条件和可用技能。`actions` 给出下一步、经手人和已有的时间安排。
- `project`、`materials`、`stageLinks`、`topics`、`cover` 和 `publishedWorks` 提供已有文字、链接及附件入口。外部文档需要另行读取。
- `videos` 提供在用版本的审片链接与状态。查逐条意见时，将对应版本的 `stageId` 和 `videoId` 传给 `list_review_comments`。
- `returns` 列出回传记录。超过 800 字的摘要只展示开头，完整内容可在项目页查看。

## 追加一版成果

用户明确要求回传后，核对项目编号，从 `steps[].key` 选择实际步骤。下例把脚本第二版交给项目成员核对。

```json
{
  "action": "agent.tool",
  "input": {
    "name": "report_project_delivery",
    "args": {
      "projectId": "项目编号",
      "stepKey": "script",
      "deliveryId": "script-v2",
      "title": "口播脚本第二版",
      "summary": "开头换成实测画面，第三段保留两个案例，请核对演示顺序。",
      "link": "https://example.org/script-v2"
    }
  }
}
```

只有 `link` 可省略，填写时用团队能打开的网页链接。标题最多 120 字，摘要最多 8000 字。回传人和时间由工作台记录。回传只追加一条成果，原稿、排期和审核状态保持不变。审片视频仍需单独上传并按原流程提审。

同一账号在同一项目内，每份成果用一个 `deliveryId`，限 1 到 120 位英文字母、数字或 `._:-`。网络中断后用原编号和相同内容重试。若已保存，返回 `result.duplicate=true` 和 `dataChanged=false`。同号不同内容返回 409，先查项目记录核对，新版本再换编号。

# 网球双打外卡的递补承诺

## 本地资料服务

资料使用模拟编号、组织和时点，供合作方在本机联调。它们记录各方分别报告的事实。准备 Node.js 22.23.4 与 npm 后，可直接运行：

```sh
npm ci --offline
npm test
npm run sources
```

默认在本机 8040 端口读取演练资料，环境变量 `PORT` 可更改监听端口。
`GET /feeds` 返回资料名称清单，`GET /feeds/资料名` 返回对应原始记录的 JSON 数组。所有资料也可直接从 `samples` 读取。
测试检查资料与读取接口、来源记录之间的关联和原始记录内容。

## 资料约定

draws 的 card_count 是按组合计的名额数，alternate_depth 是从颁卡名次之后可递补的组合数，roster_cutoff 包含到期时刻之前的提交。results 按赛区比赛编号和版本编号成组，同一组为完整名次。registrar 的 entry_code 是正赛系统系统发来的标识，来源 direct 代表已有效录取，来源 wildcard 的 received 只表示接收申请，listed 代表名册事实。replace_pool 用 qualified 列表示该规章下可做替补的名单，该名单不替代组别资格。offer_answers 发送原候选组合或补配组合的两人及各自答复，offer_ref 标识邀请。draw_versions 给赛区文件进入主管处的生效时间与登记号。outstanding 状态由注册处后续按提交号补录 accepted_list 或 refused。
原始资料的空值以 JSON null 表示，编号按各表的来源解释。除另有说明外，带时区的时间戳按实际时点比较。

- `draws` 包含 `id`、`category`、`card_count`、`alternate_depth`、`replacement`、`roster_cutoff`。
- `players` 包含 `id`、`name`、`category`。
- `results` 包含 `id`、`draw`、`revision`、`rank`、`left`、`right`。
- `replace_pool` 包含 `id`、`draw`、`qualified`。
- `registrar` 包含 `id`、`entry_code`、`player`、`channel`、`state`、`declared_at`。
- `appeals` 包含 `id`、`draw`、`result_revision`、`received_at`。
- `draw_versions` 包含 `id`、`draw`、`revision`、`official_at`、`registration_seq`。
- `offer_answers` 包含 `id`、`offer_ref`、`draw`、`left`、`right`、`person`、`answer`、`entered_at`。
- `submitted_pairs` 包含 `id`、`entry_code`、`offer_ref`、`left`、`right`。

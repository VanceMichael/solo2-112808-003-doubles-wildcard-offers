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

## 外卡办公室服务

`npm run office` 在本机 8050 端口（`PORT` 可改）启动外卡办公室，把上面的只读事实接成可办理的服务。
办公室只追加事实、不改写历史；所有派生状态在读取时按查询时点（`?at=`，缺省取当前墙钟）重算，因此任意时点都可重放。
读取类接口会先把到点该发的邀请幂等补发，再返回当前真相。

### 写入接口（赛区、球员、注册处）

- `POST /results`：赛区送交晋级文件。同一赛事同一版本只能用一次，需带 `official_at` 与 `registration_seq`，同组为完整名次。
- `POST /appeals`、`POST /appeal-resolutions`：登记成绩异议及其解决。异议未解决期间该组暂停，不向下一名发有效外卡。
- `POST /answers`：球员答复邀请，`answer` 取 `accept`、`decline`、`withdraw`；同一邀请同一人以最新答复为准，超过 `roster_cutoff` 的答复无效。
- `POST /substitution-requests`：一人退出后另一人申请替补。赛事规章须允许（`draws.replacement`），新搭档须在 `replace_pool` 内且具备组别资格。
- `POST /acknowledgements`：注册处按送交号 `entry_code` 回传 `listed`、`refused` 或 `withdrawn_main`。
- `POST /draws`、`POST /players`：登记新赛事与球员；`POST /office/advance`：按给定时点显式推进邀请发放。

### 读取接口（三方各取所需）

- `GET /registrar/roster`：注册处名册。`receivable` 是当前真正可以接收的组合，`frozen` 是撤回待核实、不得同时递补的卡，`listed` 是已入册名额，`integrity_violations` 校验一人不被承诺给两队。
- `GET /regions/:draw/board`：赛区看板。逐张卡列出邀请到了谁、每个候选为什么停住（`ineligible` 永久跳过 / `blocked` 等人解除约束 / `ready` 可通知）、暂停原因与何时继续。
- `GET /players/:id/portal`：球员门户。自己的邀请与答复状态、该回复哪个组合，以及来自其他赛区、并行保留在候选序列中的机会。
- `GET /offers`：全部邀请按实际发放顺序返回；`GET /state`：完整重算状态，供排查。

### 关键规则

- 直通渠道且 `state=listed` 的球员不能再凭外卡占第二个正赛名额；`channel=wildcard` 的 `received` 只代表收件，不构成约束。
- 一名球员在同组任一时刻只持一个排他邀请（待答、已占位、待核实都算占用）；别的赛区的合格机会留在候选序列，不提前视为拒绝。
- 双方在时限内分别接受才形成外卡占位并自动送交；一人接受后另一人拒绝或退出的，接受只对原组合有效，卡片按成绩递补。
- 注册处确认收件前的撤回只显示 `pending_verification`，卡片冻结；确认未编入（`refused`）才回收递补，已入册（`listed`）则按正赛退出处理并保留名额记录。
- 同组两份候选同时可通知一位自由球员时，先处理主管处生效更早（`official_at`）的资格文件，同一时刻生效按赛区登记顺序（`registration_seq`）裁定。
- 资格更正以更高 `revision` 的生效文件替换当前版本，只影响对应组别与引用旧成绩的邀请，旧邀请归入历史。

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

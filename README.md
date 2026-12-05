# 跨校图书馆签收接力站

接力站在馆站之间核验纸质图书的发运、签收、归还和入库消息。每次办理提交后，馆站会得到接力站签发的回执。发生网络中断时，发送馆可补领回执或用相同通信编号重新提交同一办理意图。服务使用书号和馆站标识，协议不含读者身份。

## 启动

使用 Linux 和 Node.js **22.23.4**。服务只使用 Node.js 内置模块，SQLite 台账由 `node:sqlite` 提供。Node.js 22 会为该模块输出实验性提示。

```sh
npm test
npm run build
npm run acceptance
```

验收脚本监听本机临时端口，生成合成馆站及临时密钥，办理一次跨校借还，重启后补领回执并核对备份。语法检查涵盖仓库内 JavaScript 文件。

可用 `node tools/provision.js demo --output state` 生成一个独立演练目录。命令输出新目录和接力站签名键编号。演练密钥只在本地生成，馆站验证键有效期为一天。在项目根目录执行以下命令，先将 `DEMO_DIR` 设为上一条命令输出的目录。

```sh
npm start -- --directory "$DEMO_DIR/directory.json" --relay-key "$DEMO_DIR/relay.pem" --relay-key-id relay-demo
```

默认服务监听 `127.0.0.1:8080` 并使用 `state/custody.sqlite`。多个独立演练使用不同的 `--database`。绑定其他地址时提供 `--tls-key` 与 `--tls-cert`，TLS 最低版本为 1.2。外部馆站使用与证书相符的 HTTPS 地址。使用私有 CA 时通过馆站工具的 `--ca` 指定信任证书。

可选 `--load-config load.json` 设定防过载容量与等待范围（也可写在目录的 `load` 字段），可选 `--admin-token` 保护 `/admin/load` 观察与调参接口；详见“防过载、车道隔离与处理机会预约”。

## 办理过程

| 馆站动作 | 适用条件与结果 |
| --- | --- |
| `dispatch` 发运 | 可外借复本的原馆确认调书单，借阅馆处于开放状态，目录中存在相应单向通道。原馆在借阅馆正式签收前仍承担台账责任。 |
| `receive` 签收 | 指定借阅馆确认在途复本，成为当前保管馆。 |
| `return` 归还 | 原馆、借阅馆或该笔调书约定的代收馆确认实际收到图书，操作馆成为当前保管馆。书况可登记为 `review`。 |
| `shelve` 入库 | 原馆确认已经收到归还复本，完好复本恢复可借，待核书况进入隔离。 |
| `inspect` 书况核验 | 原馆用原调书号登记隔离复本的书况单，`intact`、`repaired` 恢复可借，`unsafe` 停止借出。原馆内书况单号唯一。 |

一次调书使用全台账唯一的 `transferId`。变更操作同时提交 `copyId` 和 `expectedRevision`，发运还带 `borrower`。归还可提供 `condition`，默认为 `intact`。书况核验还带 `inspectionId` 和 `finding`。从 `status` 查询最新版本，版本从零开始，成功变更后递增一位。

例如把下列消息正文另存为 `state/dispatch.json`，然后由合成的河馆发运复本。

```json
{
  "copyId": "copy-river",
  "expectedRevision": 0,
  "transferId": "loan-river-one",
  "borrower": "garden-lib"
}
```

```sh
node station/submit.js dispatch --settings "$DEMO_DIR/river-lib.json" --key "$DEMO_DIR/river-lib.pem" --message-id msg-river-one --body state/dispatch.json
```

查询动作包括 `status`（`copyId`）、`receipt`（原通信 `messageId`）和 `activity`（`after`、`limit`、可选 `copyId`）。首次读活动时 `after` 从零开始，后续使用 `nextAfter`，直到 `hasMore` 变为假。取值上限为 100。全台账序号用于定位回执，馆站活动页按参与范围过滤，序号可能跳跃。仅符合代收范围的第三馆可以查看当笔待归还复本的最少信息。参与范围结束后，历史馆站只能查询历史活动或补领自身回执。

另有三个安排动作 `reserve`（预约一次有范围的处理机会）、`reservation`（查询预约是否已使用或仍可继续）和 `lend`（把空闲机会借给其他馆），所有业务正文都可携带可选 `reservationId` 兑现预约；详见下文“防过载、车道隔离与处理机会预约”。

有需要时可先用 `node station/queue.js stage dispatch msg-river-one` 登记相同的配置、密钥和正文。此后以 `deliver msg-river-one` 发送，或以 `recover msg-river-one` 补领，`list` 查看待发及已确认记录。待发目录默认是 `state/outbox`。馆站地方文件只由受信任的本机操作员管理，默认只给当前用户读写。回复未核验时保存原通信编号，先补领再决定重试。收到已签名的业务拒绝时，例如复本版本已经变化，先依当前业务状态判断是否需要发起另一笔独立办理。馆站工具退出码 2 表示已核验的拒绝，3 表示未能确认，1 表示本地准备错误。

## 信任目录和台账

目录绑定 `audience`、递增的 `revision`、馆站、单向通道及复本登记。馆站模式为 `active`、`return-only` 或 `suspended`。仅归还模式可归还、入库、核验书况和查询。每把密钥具有独立有效期及动作范围。建立调书时记录代收范围，之后仍按当前馆站和密钥的状态核验来信。修改目录后以更高版本重启服务，台账拒绝同版本的内容变化或回退，旧服务实例也会停止接受该台账的业务请求。

馆站可用 `node tools/provision.js key --output state/member.pem` 生成签名键，交付登记的材料是输出的公钥。接力站签名键独立保存。可用 `node tools/provision.js check --directory state/directory.json` 验证目录，或用 `enroll --directory state/directory.json --packet state/entry.json --output state/next.json` 把新密钥加入已登记馆站，生成下一版目录。登记来件包含 `member`、`keyId`、`publicKey`、`starts`、`expires`、`actions`。时间均为 UTC Unix 毫秒。实际投用由联盟管理员经可信渠道核实馆站公钥及发放接力站公钥，私钥保留在持有人本机。

```sh
node tools/register.js backup --database state/custody.sqlite --output state/custody-backup.sqlite
node tools/register.js check --database state/custody-backup.sqlite
```

备份通过 SQLite 在线备份取得一致文件。恢复时用 `check --audience` 核对接收范围，如已将末端摘要保存在独立可信位置，可加 `--head` 对照备份对应的摘要和事件进度。数据库内部的连锁摘要用于核对记录与投影的一致性，独立保存的摘要有助确认使用的是指定备份。完成校验后以匹配的目录在另一路径打开恢复副本，避免覆盖仍在使用的主台账；一套台账使用本地文件系统上的 SQLite，异地恢复副本由管理员择一接管。

## 防过载、车道隔离与处理机会预约

接力站把每次请求的压力分成三段可观察的来源：**等待核验**（报文已接收，但 Ed25519 签章、时间窗与当前许可尚未核验）、**已核验后的业务等待**（台账读写与回执签发排队）、**确认回程不畅**（回信发送失败或演练丢弃回信）。容量与允许等待的范围可以设定、观察和运行时调整。配置写在目录 JSON 的可选 `load` 字段，或通过 `--load-config load.json` 单独提供（命令行文件优先于目录内字段）；缺省值对普通演练足够宽松。

| 配置项 | 含义 | 默认 |
| --- | --- | --- |
| `verifyConcurrency` / `verifyQueue` / `verifyWaitMs` | 核验并发槽、身份未核实的等待队列上限、最长等待毫秒 | `8` / `256` / `4000` |
| `workConcurrency` | 已核验后的业务总槽 | `16` |
| `laneConcurrency` | 三车道并发：`write`（五种变更及 `reserve`/`lend`）、`reclaim`（`receipt` 补领与 `reservation` 核实）、`read`（`status`/`activity`） | `8` / `4` / `8` |
| `laneQueue` / `laneWaitMs` | 各车道等待队列上限与最长等待毫秒 | `256`、`128`、`256`；`6000` |
| `memberConcurrency` | 单个**已核验馆站身份**（登记的 `sender`  member，而非 `keyId` 或 TCP 连接）同时在办上限 | `8` |
| `reservationMaxActive` / `reservationTtlMs` | 每馆未使用预约数上限与预约默认有效期（毫秒） | `16` / `600000` |
| `drillVerifyMs` / `drillWorkMs` | 演练注入的核验/业务分段时延（毫秒，`0` 关闭） | `0` / `0` |

超限处理都是有界的：核验队列满或等待超时返回**未签名** 503 `CAPACITY_VERIFY_DEFERRED`（带 `Retry-After`），馆站无法核验其归属，按“办理结果待确认”处理（退出码 3）；已核验业务车道队列满或等待超时返回**接力站签章的** 503 `CAPACITY_WORK_DEFERRED`，馆站工具识别为“服务暂缓”，同样保持待发/未明状态并可稍后补领，不会误记为已确认拒绝（退出码 2 只留给已核验的业务拒绝）。未核验报文里自报的 `sender` 只写入台账 `load_events.raw_sender` 观察列，绝不计入任何馆站的份额；同一馆更换密钥编号或连接（包括另一个获准监听地址）都按同一个 member 身份合并计数。车道容量互相隔离，调度对普通请求按馆站轮转，预约承诺优先兑现，因此一馆的活动查询或补领洪峰不能占掉其他馆提交归还、入库或核实待定交接的机会。馆站是否获准办理仍完全由现有签章与当前目录版本、密钥有效期和动作范围决定。

观察与调参（值班人员）：

```sh
node tools/load.js live --endpoint http://127.0.0.1:8080
node tools/load.js stats --database state/custody.sqlite
node tools/load.js reservations --database state/custody.sqlite
node tools/load.js profile --endpoint http://127.0.0.1:8080 --name idle
node tools/load.js limits --endpoint http://127.0.0.1:8080 --patch '{"laneConcurrency":{"read":8}}'
```

服务另有 `GET /admin/load`（配置、实时 gauges/counters 与台账汇总）和 `POST /admin/load`（`{"profile":"balanced|peak|idle"}` 或部分限额补丁；调整后立即泵动先前等待的队列，切换到空闲设定时排队的普通查询会获得进展）。非回环绑定应提供 `--admin-token`，管理请求需带 `Authorization: Bearer <token>`。`tools/load.js stats` 把 SQLite 中的 `load_events` 台账汇总成“等待核验 / 已核验后业务等待 / 确认回程不畅”三类压力计数、分段等待耗时、暂缓原因、各车道办理量和预约结局；可与馆站 `station/queue.js list` 的 `pending`/`confirmed` 及馆站实际补领结果对照，核对处置效果。

### 预约一次有范围的处理机会

靠定时联网的代收点在下次连线前，需要知道某次提交或补领有没有可兑现的接收机会，否则会在同一时刻集中重试。有权限的馆可以用三个新签名动作预约安排（密钥动作范围包含即可，`return-only` 馆站同样允许）：

- `reserve`：正文 `{ reservationId, scope: { lane, actions? }, ttlMs? }`。`lane` 取 `write`（保管变更）、`reclaim`（回执补领/安排核实）、`query`（`status`/`activity` 普通查询）或 `any`；可选 `actions` 把范围收窄到具体动作（如仅 `['return']`）。`ttlMs` 范围 1 秒至 1 天，缺省用服务配置。
- `reservation`：正文 `{ reservationId }`，返回 `available`（仍能继续）、`used`（附 `usedMember`、`usedMessageId`、`usedSequence`、`usedKind`）或 `expired`，断网重连后可随时核对。
- `lend`：正文 `{ reservationId, to }`，把**空闲**机会的当前持有馆原子转给另一登记且未暂停的馆。预约只有一行记录、一个当前持有者和一次兑现；两个借出竞争只有一方成功，借入方与借出方不会拿到同一个承诺。

业务消息正文可带可选 `reservationId`（对五种变更和三种查询都开放，且包含在签名摘要内）。持票请求在业务调度中优先准入，并在台账事务内原子兑换：若业务因权限、版本、阶段或范围不符而回滚，预约仍为 `available`；首次办结后预约置为 `used` 并关联事件序号（补领类兑换关联既有事件序号）。同一通信编号的原样重发走既有幂等回执路径，**不再兑换或扣减一份容量**；“已受理但回信未送达”后用 `receipt` 补领只取回同一回执，馆站记录始终是结果未明直到拿到可核验回执。预约表与压力台账都在同一 SQLite 台账中（schema 版本 2，旧版库启动时自动幂等迁移），服务重启后 `reservation` 查询、`tools/register.js check` 与备份核对仍能给出可核对的结局。

馆站工具示例（预约本地缓存默认在 `state/appointments/<audience>/<sender>/`，0600 权限，仅作操作员备忘，权威结局以接力站台账为准）：

```sh
node station/appoint.js reserve --settings "$DEMO_DIR/garden-lib.json" --key "$DEMO_DIR/garden-lib.pem" \
  --scope write --id res-garden-one --ttl-ms 600000
node station/appoint.js status --settings "$DEMO_DIR/garden-lib.json" --key "$DEMO_DIR/garden-lib.pem" --id res-garden-one
node station/appoint.js lend --settings "$DEMO_DIR/garden-lib.json" --key "$DEMO_DIR/garden-lib.pem" \
  --id res-garden-one --to hill-lib
node station/submit.js receive --settings "$DEMO_DIR/garden-lib.json" --key "$DEMO_DIR/garden-lib.pem" \
  --message-id msg-receive-one --body receive.json --reservation-id res-garden-one
node station/queue.js stage receive msg-receive-one --settings "$DEMO_DIR/garden-lib.json" --key "$DEMO_DIR/garden-lib.pem" \
  --body receive.json --reservation-id res-garden-one
```

预约不绑定监听地址或连接：馆站从任一获准监听地址（例如本机演练端口或另一实例地址）用核验过的同一原身份密钥签名，都能使用同一张票。

### 演练与验证

`npm test` 的 `tests/overload.test.js` 全部使用本地正常 Ed25519 签名的合成请求，覆盖：两级队列有界与管理观察/调参；查询风暴与他馆归还、补领的车道隔离；同馆换密钥、换监听地址只计一份身份份额；伪造/无效身份洪流只进 `raw_sender`；预约跨地址使用、借出竞争唯一兑现、范围与过期、同号重放不重复扣减、重启后结局与备份核对；回信丢弃后补领遇忙保持“结果未明”、空闲切换后补领成功且台账只有一笔事务；切换空闲设定排空先前排队的普通查询；`station/appoint.js` 与 `tools/load.js` 子进程演练。`npm run acceptance` 在既有跨校借还、重启补领与备份核对之后，追加预约兑现、读车道洪峰暂缓（屏障演练下稳定出现 503）、压力台账 CLI 与再次重启核对。服务端演练钩子（注入分段时延、按车道挂起、按通信编号丢弃已办结回信）只由测试/演练控制面使用，不改变协议与签名。

## 通信格式与职责

`POST /v1/messages` 接受最多 8 KiB 的 UTF-8 JSON，拒绝重复字段、非整数字面量和未约定字段。传入信封含 `version`（1）、`audience`、`sender`、`keyId`、`sentAt`、`messageId`、`action`、`body` 与 `signature`。签名为 64 字节 Ed25519 签名的无填充 Base64URL。签名输入是 ASCII 前缀 `library-custody-message-v1`、换行、信封移除签名后的规范 JSON（递归按字段名的 UTF-16 顺序排序，UTF-8 编码，无多余空白）。默认接受过去 120 秒、未来最多 5 秒的请求。通信编号在发送馆内唯一，原样重发的业务语义与发送时间、密钥编号无关，且每次重发必须使用当时有效的密钥。

通过身份核验后的业务结果或拒绝均签名，响应签名域为 `library-custody-response-v1`。签章覆盖返回状态、接收方、请求摘要与业务结果。首次变更返回 201，同意图重发和查询返回 200。输入、身份或服务本身未能完成签发时，调用方会收到未签名的响应或连接错误；核验阶段的容量暂缓同样是未签名 503，已核验业务阶段的容量暂缓与业务拒绝一样签名。协议和配置约束位于 `federation/`（含 `load-policy.js` 的容量配置、车道与时段预设），业务责任转换、查询可见性与预约视图位于 `exchange/`，事务写入、预约安排、压力台账和恢复核对于 `register/` 实现（`schema.js` 为版本 2），两级有界调度与演练钩子位于 `http/governor.js`、`http/drill.js`，`http/server.js` 提供消息入口与 `/admin/load` 观察调参接口，馆站工具位于 `station/`（含 `appoint.js` 预约工具），值班台账 CLI 为 `tools/load.js`。

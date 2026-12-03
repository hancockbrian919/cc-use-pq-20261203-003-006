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

有需要时可先用 `node station/queue.js stage dispatch msg-river-one` 登记相同的配置、密钥和正文。此后以 `deliver msg-river-one` 发送，或以 `recover msg-river-one` 补领，`list` 查看待发及已确认记录。待发目录默认是 `state/outbox`。馆站地方文件只由受信任的本机操作员管理，默认只给当前用户读写。回复未核验时保存原通信编号，先补领再决定重试。收到已签名的业务拒绝时，例如复本版本已经变化，先依当前业务状态判断是否需要发起另一笔独立办理。馆站工具退出码 2 表示已核验的拒绝，3 表示未能确认，1 表示本地准备错误。

## 信任目录和台账

目录绑定 `audience`、递增的 `revision`、馆站、单向通道及复本登记。馆站模式为 `active`、`return-only` 或 `suspended`。仅归还模式可归还、入库、核验书况和查询。每把密钥具有独立有效期及动作范围。建立调书时记录代收范围，之后仍按当前馆站和密钥的状态核验来信。修改目录后以更高版本重启服务，台账拒绝同版本的内容变化或回退，旧服务实例也会停止接受该台账的业务请求。

馆站可用 `node tools/provision.js key --output state/member.pem` 生成签名键，交付登记的材料是输出的公钥。接力站签名键独立保存。可用 `node tools/provision.js check --directory state/directory.json` 验证目录，或用 `enroll --directory state/directory.json --packet state/entry.json --output state/next.json` 把新密钥加入已登记馆站，生成下一版目录。登记来件包含 `member`、`keyId`、`publicKey`、`starts`、`expires`、`actions`。时间均为 UTC Unix 毫秒。实际投用由联盟管理员经可信渠道核实馆站公钥及发放接力站公钥，私钥保留在持有人本机。

```sh
node tools/register.js backup --database state/custody.sqlite --output state/custody-backup.sqlite
node tools/register.js check --database state/custody-backup.sqlite
```

备份通过 SQLite 在线备份取得一致文件。恢复时用 `check --audience` 核对接收范围，如已将末端摘要保存在独立可信位置，可加 `--head` 对照备份对应的摘要和事件进度。数据库内部的连锁摘要用于核对记录与投影的一致性，独立保存的摘要有助确认使用的是指定备份。完成校验后以匹配的目录在另一路径打开恢复副本，避免覆盖仍在使用的主台账；一套台账使用本地文件系统上的 SQLite，异地恢复副本由管理员择一接管。

## 通信格式与职责

`POST /v1/messages` 接受最多 8 KiB 的 UTF-8 JSON，拒绝重复字段、非整数字面量和未约定字段。传入信封含 `version`（1）、`audience`、`sender`、`keyId`、`sentAt`、`messageId`、`action`、`body` 与 `signature`。签名为 64 字节 Ed25519 签名的无填充 Base64URL。签名输入是 ASCII 前缀 `library-custody-message-v1`、换行、信封移除签名后的规范 JSON（递归按字段名的 UTF-16 顺序排序，UTF-8 编码，无多余空白）。默认接受过去 120 秒、未来最多 5 秒的请求。通信编号在发送馆内唯一，原样重发的业务语义与发送时间、密钥编号无关，且每次重发必须使用当时有效的密钥。

通过身份核验后的业务结果或拒绝均签名，响应签名域为 `library-custody-response-v1`。签章覆盖返回状态、接收方、请求摘要与业务结果。首次变更返回 201，同意图重发和查询返回 200。输入、身份或服务本身未能完成签发时，调用方会收到未签名的响应或连接错误。协议和配置约束位于 `federation/`，业务责任转换和查询可见性位于 `exchange/`，事务写入和恢复核对于 `register/` 实现，馆站工具位于 `station/`，`http/` 提供服务入口。

# 小米汽车接口与数据说明（权威维护文档）

> **本文件是仓库内唯一权威的小米汽车接口与数据说明文档，随代码持续维护。**
> 每次新增/调整取数接口、请求参数、字段映射、D1 表结构或同步策略时，必须同步更新本文件。
> 协议事实来自对自有账号数据的实测与公开资料核对，仅记录协议事实与字段含义，用于个人数据管理。
> 凭据、令牌、车牌、VIN、坐标等敏感信息绝不写入本文件。

## 1. 登录与授权链路（小米 Passport）

| 步骤 | 接口 | 说明 |
|---|---|---|
| 二维码 | `GET https://account.xiaomi.com/longPolling/loginUrl` | 参数 `_qrsize=480`、`qs=?sid=iccc_app_api&_json=true`、`callback=https://mobile.iccc.xiaomiev.com/mobile/sts`、`sid=iccc_app_api`、`_locale=zh_CN`、`_dc=<ms>`；Cookie `deviceId=<uuid>`；手动配置了 `EUI` 时附加同名请求头；返回 `lp` / `loginUrl` / `qr` / `timeout` |
| 长轮询 | `GET <lp>` | 返回 `location`；再请求 location 取 `Set-Cookie` 中的 `iccc_app_api_serviceToken`、`cUserId` 等 |
| 续期 | `GET https://account.xiaomi.com/pass/serviceLogin` | `_json=true&appName=com.mi.car.mobile&sid=iccc_app_api&_locale=zh_CN`，Cookie `passToken=...;userId=...;deviceId=...`，手动配置了 `EUI` 时同样附加 |
| 设备列表 | `GET https://account.xiaomi.com/v3/device/user/list` | 参数 `userId/page=1/pageSize=50/_locale=zh_CN`，Cookie `passToken=...;userId=...;deviceId=...`；扫码成功拿到 `passToken` 后调用，列出账号常用设备供选择登录设备身份 |

**关键坑**：
- 扫码后若未完成设备确认，`passToken` 刷新得到的 `serviceToken` 仍可调用业务接口，但必须把 `cUserId` 设为账号绑定后的 `xiaomiUserId`（长 ID），而不是 `passToken` 里的短数字 `uid`，否则全部业务接口返回 HTTP 401。
- 其他端再次扫码登录会顶掉 `passToken`；此时续期会失败，但现有 `serviceToken` 仍可能有效。同步引擎在续期失败时保留现有凭据继续尝试业务接口，只有接口明确返回 401 才提示重新扫码。
- 扫码初始化优先复用设备号，优先级为 `sync_state.login_identity.deviceId`（显式配置）> `sync_state.auth_device_id.deviceId`（上次实际使用）> 旧凭据 `deviceId`，全空才生成 `an_<uuid>` 并立即记入 `auth_device_id`，避免每次扫码换号；`login_identity.eui` 非空时作为 `EUI` 请求头随 Passport 请求发送。长轮询与回调跳转逐跳累计 `Set-Cookie`，并保存 `cUserIdAlt` 备用候选（最终回调 Cookie 优先，其次长轮询响应 / 响应体 / 跳转链）。
- 扫码成功后的设备身份确认：`qr-poll` 将凭据加密暂存 `sync_state.pending_auth`（10 分钟过期），同时调用设备列表返回常用设备（含在线状态）；用户在弹窗中点选手机、手动填写 `deviceId` 或选择「沿用上次设备」后调用 `confirm-device`。显式选择/手填会写入 `login_identity` 供后续扫码复用；留空则按「上次实际使用 > 显式配置 > 旧凭据 > 本次扫码设备号」选中目标设备号。`bindDeviceIdentity` 把 `deviceId`/`mobileId` 统一为目标设备号，并在设备号变化时以目标设备号调用 `serviceLogin`（不带 `clientSign`）换取同设备身份的 `serviceToken`，确保登录、续期与业务会话使用同一个设备身份（与 Android 版米车助手一致）。
- 非扫码手动配置 `POST /api/auth/manual-identity`：`deviceId` 与 `EUI` 必须同时填写；两项都留空则清除 `login_identity` 显式配置（保留 `auth_device_id` 上次设备号）。已绑定且存在 `passToken` 时会立即以该设备身份重新续期并保存凭据。
- 续期时网页配置不带 `clientSign`，Android App 配置带 `clientSign = Base64(SHA1("nonce=<nonce>&<ssecurity>"))`；两套业务请求头必须各自内部一致（网页：iOS Runner UA + 仅 `serviceToken/cUserId`；Android：`okhttp/3.14.9` + Android 设备头 + `mobileId/ph/slh/ssecurity` Cookie，并先 `loginDevice` 注册本会话独立设备）。
- 401 恢复阶梯：先用另一套请求配置重试当前凭据 → 分别按 Android（带 `clientSign`）/ 网页配置静默续期 → 逐个尝试备用 `cUserId`（两套配置各一次），成功即保存新凭据并继续同步，全部失败才提示重新扫码。

## 2. 小米 ICCC 业务接口（均为 POST + JSON）

Base：`https://mobile.iccc.xiaomiev.com/mobile`
鉴权头：`Cookie: serviceToken=<token>;cUserId=<xiaomiUserId>`、`User-Agent: Runner/25121723 CFNetwork/3860.300.31 Darwin/25.2.0`、`Content-Type: application/json; charset=UTF-8`

| 能力 | 路径 | 请求体 | 响应要点 |
|---|---|---|---|
| 车辆列表 | `/clientbusiness/IcccUserAuthService/getUserCarListV3` | `{"viewList":["SIDE_VIEW_DARK","TOP_VIEW_DARK","OBLIQUE_VIEW_HALF","SIDE_VIEW_DARK_HD"]}` | `data.ownCarList[]`、`data.authorizedCarList[]`；`vid` 需由 `encodeVin` 做 Base64 解码获得（`carId` 为 null、`vin` 为空） |
| 有数据的月份 | `/trip/queryTripMonths` | `{"vid":"..."}` | `data.list=[{"year":"2025","months":["10","11","12"]},...]` |
| 月度统计 | `/trip/queryMonthStats` | `{"vid":"...","month":"YYYYMM"}` | `commonStats`（月里程/活跃天数）、`dayStats.dayMileages`（每日里程）、`energyStats`、`adStats`、`pilotStats` 等 |
| 行程数据页 | `/trip/dataPage` | `{"vid":"..."}` | `stat`（绑定天数/总里程/车型）、`energyStat`（排名/能耗）、`noaStat`（智驾占比）、`sharePoster` |
| 行程列表 | `/trip/list` | `{"vid":"...","direction":1,"beginDate":"YYYYMMDD"}` | `data=[]` 或 `[{"dayStr":"YYYYMMDD","summary":{...},"carTripList":[{tripId,drivingMileage,drivingDuration,startLocation,endLocation,tripStartTime,tripEndTime,...}]}]` |
| 行程详情 | `/trip/detail` | `{"vid":"...","tripId":"..."}` | 经纬度、平均/最高车速、驾驶评分、能耗、NOA 里程等 |
| 行程轨迹 | `/trip/track` | `{"vid":"...","tripId":"..."}` | 轨迹点数组 |
| 充电月份 | `/data-stats/charging/queryMonths` | `{"vid":"..."}` | `beginYear/endYear/beginMonth/endMonth` |
| 充电记录 | `/data-stats/charging/chargeList` | `{"vid":"...","direction":1,"beginMonth":"YYYYMM"}` | `data=[{"month":"YYYYMM","count":4,"totalEnergy":"254.7","list":[{startTime,energy,type,duration,batteryEnergy,chargeId}]}]`；一次可返回多个月份 |
| 停车位 | `/datasync/widget/parking-spot/query` | `{"vid":"..."}` | `data.parkingSpotNumber` |
| 实时车况 | `/clientbusiness/IcccCarControlService/refreshResults` | `{"vid":"...","iids":["7.2.1",...]}` | `data.iids=[{iid,value,timestamp}]` |
| 哨兵事件 | `/mobile/sentry/eventTotal`、`/eventList`、`/download` | — | 需额外设备权限，未纳入本项目 |

`refreshResults` 的 `iid` 字段字典（本项目 `REFRESH_IIDS` 与安卓版米车助手一致，共 33 项，实测均有返回，并与公开逆向项目交叉核对）：

| iid | 含义 | 值域 / 单位 | 前端用途 |
|---|---|---|---|
| `4.4.1` | 剩余电量 | % | 总览 / 车况 |
| `4.4.18` | CLTC 续航 | km | 总览 / 车况（优先作为剩余续航） |
| `4.4.3` | WLTC / 预估续航 | km | 总览 / 车况（无 `4.4.18` 时兜底） |
| `13.2.1` | 累计总里程 | km | 总览 / 车况 / 里程曲线末段锚点 |
| `13.3.1` | 当前车速 | km/h | 车况 |
| `13.6.1` | 档位 | 0=P 1=R 2=N 3=D | 车况 |
| `7.2.1` | 车内温度 | °C | 车况 |
| `7.2.3` | 空调目标温度 | °C | 车况（注意：不是车外温度） |
| `7.1.1` | 空调开关 | 0=关 1=开 | 车况 |
| `7.1.4` | 前挡除雾 / 空调除霜状态 | 0=关 1=开 | 车况 |
| `12.1.2` | 后档加热状态 | 0=关 1=开 | 车况 |
| `7.7.13` | 空调极速制冷状态 | 0=关 1=开 | 车况 |
| `7.7.12` | 空调极速制热状态 | 0=关 1=开 | 车况 |
| `2.1.3` | 车门锁状态 | 1=解锁 2=锁定 | 车况 |
| `2.7.1` | 前备箱状态 | 1=已打开 2/0=已关闭 | 车况 |
| `2.8.1` / `2.8.3` | 后备箱状态（优先 `2.8.1`，兼容旧编号 `2.8.3`） | 1=已打开 2/0=已关闭 | 车况 |
| `8.1.1` | 充电口状态 | 1=已打开 2/0=已关闭 | 车况 |
| `10.1.1` | 哨兵模式 | 0=已关闭 1=已开启 2=行车记录 | 车况 |
| `5.1.1` / `5.2.1` / `5.3.1` / `5.4.1` | 主驾/副驾/左后/右后车窗位置 | %（0=已关闭） | 车况 |
| `9.1.1` / `9.2.1` / `9.3.1` / `9.4.1` | 主驾/副驾/左后/右后胎压 | 随 `9.5.1` 单位 | 车况（统一换算为 kPa 展示） |
| `9.5.1` | 胎压单位 | 0=KPA 1=BAR 2=PSI（实测返回 `292` 即 kPa，另兼容 Pa 量级 `292000`） | 胎压换算（`status.tireKpa`，BAR×100、PSI×6.894757） |
| `13.11.4` | 远程启动状态 | 0=未启动 1=已启动 | 车况 |
| `13.11.5` | 上次远程启动时间 | 毫秒时间戳 | 车况 |
| `17.1.5` | 定时充电开关 | 0=关 1=开 | 车况 |
| `17.1.6` / `17.1.7` | 定时充电开始 / 结束时间 | `HHmm` 或 `HH:mm` | 车况（统一格式化为 `HH:mm`） |

> 已弃用：`4.2.2` 曾被旧版误映射为「档位」；其语义未确证（实测与 `13.6.1` 同值 0），按「宁缺毋滥」原则不再请求、不展示。GPS 坐标（`13.1.8` / `13.1.9` / `13.1.10`）属位置隐私且当前页面无地图展示场景，亦不纳入车况页。

## 3. 数据可用性实测

| 数据 | 实测结果 | 实现策略 |
|---|---|---|
| 车辆信息 | 可获取车型、车牌与车辆图片 | 必须 |
| 逐月统计 | 覆盖历史多个自然月，含每日里程、能耗、智驾；实测 `queryTripMonths` 与 `queryMonthStats` 仅可查最近约 14 个月，更早月份返回空 | 核心数据源，全量补拉（已入库数据长期归档保留） |
| 充电记录 | 每次含电量、时长、交直流、时间，可跨月批量返回 | 核心数据源，全量补拉 |
| 行程明细 | 服务端滚动清理：`trip/list`、`trip/detail`、`trip/track` 仅保留最近 365 天（更早日期返回 `code 200, data []`；`direction` 仅接受 `1`）；月度统计 `queryMonthStats` 可查约 14 个月 | 按活跃日增量补拉列表，再逐条补详情与轨迹；超出 365 天且已确认无明细的活跃日记入游标永久跳过 |
| 实时车况 | 电量、CLTC/WLTC 续航、总里程、车速、档位、座舱空调（含后档加热）、门锁/前备箱/后备箱/充电口、哨兵模式、四车窗、四轮胎压、远程启动、定时充电（共 33 项 iid） | 每次同步刷新 |
| 当月月报 | `queryTripMonths` 不含当月；直接请求 `queryMonthStats` 当月时 `commonStats` / `dayStats` 均为 `null`（月报未生成） | 里程曲线末段以实时总里程 `13.2.1` 锚定 |
| 哨兵/AI 助手 | 需额外权限或外部 AI 服务 | 暂不实现 |

## 4. 常见字段与单位（小米原格式，不转换入库）

| 字段 | 所在对象 | 含义 | 单位 |
|---|---|---|---|
| `drivingMileage` | `carTripList[]` | 单次行程里程 | 米（展示时 /1000 转 km） |
| `drivingDuration` | `carTripList[]` | 单次行程时长 | 毫秒（展示时 /60000 转分钟） |
| `tripStartTime` / `startTime` | 行程 / 充电 | 时间戳 | `trip/list` 为毫秒 Unix 时间；`trip/detail` 的 `tripStartTime`/`tripEndTime` 为 `"YYYY-MM-DD HH:mm:ss"` 字符串（本地时间），前端需兼容两种格式 |
| `energy` | 充电记录 | 充电电量 | kWh |
| `batteryEnergy` | 充电记录 | 进入电池的电量 | kWh |
| `duration` | 充电记录 | 充电时长 | 秒（展示时 /60 转分钟） |
| `type` | 充电记录 | 交直流类型 | `DC` 快充 / 其他慢充 |
| `monthMileage` | `commonStats` | 月里程 | km |
| `dayMileages[].date` | `dayStats` | 活跃日期 | `YYYYMMDD` |
| `dayMileages[].mileage` | `dayStats` | 当日里程 | km（>0 视为活跃日） |

## 5. 本地存储映射（D1 `raw_records`）

每条小米接口返回对象存一行 `raw_json`（完整原始 JSON，不裁剪字段），`source` 与主键规则如下：

| `source` | 来源接口 / 粒度 | `biz_key` 规则 | `occurred_on` |
|---|---|---|---|
| `getUserCarListV3` | 车辆列表，每辆车一行 | 解码后的 `vid` / `carPlate` / `carName` | — |
| `queryTripMonths` | 月份目录，一份 | `catalog` | — |
| `queryMonthStats` | 月度统计，每月一行 | `month`（`YYYYMM`） | `YYYY-MM` |
| `trip/dataPage` | 总览统计，一份 | `summary` | — |
| `trip/list` | 逐日行程列表，每日一行 | `dayStr` / `tripId` | `YYYY-MM-DD` |
| `trip/detail` | 单次行程详情（含起终点经纬度、评分、能耗、NOA） | `tripId` | 由时间戳推导 |
| `trip/track` | 单次行程 GPS 轨迹点（`locationTrack[]`） | `tripId` | 由时间戳推导 |
| `queryChargeMonths` | 充电月份范围，一份 | `months` | — |
| `charge/month` | 月度充电汇总 | `month` | `YYYY-MM` |
| `charge/record` | 单次充电记录 | `chargeId` 或 `startTime_energy` | `YYYY-MM-DD` |
| `parking-spot` | 停车位，一份 | `parking` | — |
| `refreshResults` | 实时车况快照，一份 | `latest` | — |

唯一约束 `(source, biz_key)`，UPSERT 幂等去重。业务视图 `/api/views` 全部由原始 JSON 即时重算，不落衍生表。

**备份与导入**：
- `GET /api/export`：导出全量原始格式 JSON（`records` 数组含 `source/biz_key/vid/occurred_on/raw_json/first_seen/updated_at`）；前端在浏览器用 zip.js 压缩为 `micar-backup.json` 的 zip，填写密码时使用 WinZip AES-256（与安卓版 zip4j 通用）。
- `POST /api/import`：接收 `{records:[...]}`（或纯数组，单次最多 2000 条），校验 `source/biz_key/raw_json` 后按 `(source, biz_key)` 幂等 UPSERT：更新 `raw_json/vid/occurred_on/updated_at`，保留已存在的 `first_seen`；导入后从 `getUserCarListV3` 原始记录重建 `vehicles` 快照。前端按 300 条一批上传，兼容旧版纯 JSON、普通 zip 与加密 zip（缺密码/密码错误会提示重新输入）。

## 6. 同步策略（游标 `sync_cursor`）

单次请求受 Workers Free 限制（10ms CPU / 50 子请求），按 9 阶段游标分步推进，每步最多 `SYNC_BATCH=6` 个子请求：

1. `cars` 车辆列表 → 解码 `vid`
2. `months` 月份目录 → 展开为 `YYYYMM`
3. `month_stats` 逐月补拉月度统计 → 从 `dayStats.dayMileages` 提取活跃日
4. `data_page` 总览统计 + 停车位
5. `charge_months` 充电月份范围
6. `charges` 逐月补拉充电记录（按 `charge/month` 去重）
7. `status` 实时车况快照
8. `trip_days` 按活跃日 + 近 7 天逐日补拉行程列表，收集 `pendingTrips`
9. `details` 逐条补拉缺失的行程详情与轨迹 → 回到 `cars` 做增量检查

Cron `0 * * * *` 每小时自动推进；手动 `/api/sync` 每次推进若干步。同步过程中遇到 401 会触发凭据恢复阶梯，成功后重试当前阶段并保存新凭据，游标不会丢失。

**累计里程曲线（`/api/views` 的 `mileage`）**：`queryMonthStats` 的 `dayStats.dayMileages` 覆盖历史各自然日（含 0 里程日），逐日累加得到累计里程；当月月报尚未生成时，与实时总里程 `13.2.1` 存在差额，接口返回 `{ points: [[YYYY-MM-DD, 累计km]], statsThrough, current, today, tail }`，前端用 SVG 折线图展示，`tail` 以虚线连接到今日实时总里程。游标新增 `lastOk` 记录最近一次成功同步时间（失败不覆盖），页面「最后同步」优先展示 `lastOk || lastRun`。

**行程之最（前端 `/api/extremes`）**：基于全部 `trip/detail` 用 SQL `json_extract` 仅取起止时间、里程、时长、均速、最高速、能耗（`tripEnergyConsumption`）、驾驶评分（`drivingPerformance`）与起终点，计算单次最远 / 最近 / 最久 / 最短、最早 / 最晚出发与抵达（时刻 HH:mm，非日期）、最高速度、最快 / 最慢均速、单次能耗最高 / 最低、百公里最费 / 最省（`energy / (mileage/1000) × 100`，仅统计 ≥1km 行程）、安全 / 节能 / 智能最高分，并返回对应 `tripId` 供点击跳转行程。最高速度仅统计里程 ≥ 10 km 的行程，过滤短途 GPS 瞬时跳变（无符合条件行程时回退全量）。

**地图渲染（前端 `/api/geo`）**：从 `trip/detail` 提取起终点经纬度与驾驶评分/能耗，从 `trip/track` 的 `locationTrack[]` 提取 GPS 轨迹点（足迹总览按 step=4 抽稀，行程详情按 `tripId` 取全量点）。注意：`trip/detail` 的起终点经纬度与轨迹首尾点存在数百米偏差，地图起终点标记实际取轨迹首尾点；两者都可点击显示地点名称。小米个别行程经纬度返回字符串 `'null'`，需在接口层过滤为 `null`。地图引擎默认 Leaflet + 高德公开瓦片（免 Key）；可选高德官方 JS API 2.0（Key 与安全密钥来自 Worker Secret `AMAP_KEY` / `AMAP_SECURITY_CODE`），设置页 `map_enabled` / `map_provider` 可开关与切换，关闭则不渲染地图。

## 7. 维护约定

- 本文件随代码一起提交到 git，保持唯一权威；`README.md` 链接到本文件。
- 变更 `src/constants.js`、`src/xiaomi.js`、`src/store.js`、`src/sync.js`、`src/index.js` 中任一接口、参数、iid、字段单位、`source` 映射或 `/api/geo` 字段时，**同一提交内更新本文件**。
- 小米接口变更或风控导致失效时，先更新本文件的实测记录，再调整代码。
- 本文件只写协议与字段事实，不写任何 token、密码、车牌、VIN、坐标或个人身份信息。

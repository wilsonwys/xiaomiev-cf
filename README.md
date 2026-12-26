# xiaomiev-cf

个人自用的小米汽车数据台账，部署在 **Cloudflare Workers 免费档**（Static Assets + D1 + Cron），采用独立实现的前后端代码与自有视觉风格。功能设计参考了开源项目 [xiaomiev-mate](https://github.com/Ponyix/xiaomiev-mate)，详见 [参考项目](#参考项目)。

- **无服务器**：无需自购服务器或数据库，Workers 免费额度即可运行。
- **原始格式留档**：小米接口返回的每个对象存为 D1 一行 `raw_json`，不裁剪字段，可随时重算统计。
- **自动补齐历史**：Cron 每小时按游标分批推进同步，逐条去重（UPSERT），贴合免费档 10ms CPU 限制。
- **凭据加密**：小米登录凭据经 AES-GCM 加密后存入 D1，密钥来自 Worker Secret；任何令牌、密码、账号信息均不入库。

> 接口与字段说明见 **[docs/XIAOMI_API.md](docs/XIAOMI_API.md)**。

## 界面预览

> 截图来自本地沙箱部署环境；车牌、地点名称、地图轨迹等敏感信息均已脱敏处理。

| 总览 | 行程 |
|---|---|
| ![总览](docs/screenshots/dashboard.jpg) | ![行程](docs/screenshots/trips.jpg) |
| **车况** | **能效** |
| ![车况](docs/screenshots/status.jpg) | ![能效](docs/screenshots/efficiency.jpg) |

## 功能

- **总览**：剩余电量 / 续航 / 累计里程 / 平均电耗 / 充电次数等 KPI；累计里程增长曲线（当月未汇总部分以虚线衔接实时总里程）；近 12 个月里程柱状图；车辆与同步信息、今日简报、最近行程。
- **行程**：年月日筛选 + 长途 / 短途筛选；轨迹地图（橙色细线、起点 / 终点标记、全屏）；选中行程的评分、能耗、NOA 详情；轨迹回放（高德引擎下支持车模转向）。
- **足迹**：按年月日筛选每日行程，地图展示所选日期轨迹与常去地点统计。
- **充电**：快充 / 慢充筛选、月度充电量柱状图与充电记录列表。
- **能效**：月度统计卡片（最新在前）与里程趋势；基于行程详情计算「行程之最」（单次最远 / 最近 / 最久 / 最短、最早 / 最晚出发与抵达、最高速度、最快 / 最慢均速），点击卡片跳转对应行程。
- **车况**：24 项实时状态分组卡片（电量与续航、空调与座舱、门锁与车窗、四轮胎压 kPa、车辆状态），支持手动同步与自动同步。
- **原始记录与备份**：内置原始记录浏览器；支持导出与安卓版米车助手兼容的原始格式 JSON 备份（可压缩为 zip 并用 AES-256 加密），以及导入 zip / JSON 备份并按 `(source, biz_key)` 幂等合并。可在设置页管理账号密码与地图引擎。
- **界面**：参考安卓版米车助手的单页布局——顶部左侧页面标题与同步副标题、右上角独立同步按钮与设置图标，底部五项导航（总览 / 车况 / 行程 / 统计 / 充电）；行程页内提供「行程 / 足迹」分段切换，设置页集中管理账号、设备身份、主题与地图。
- **登录与同步稳健性**：扫码复用历史设备号、完整累计登录跳转 Cookie；扫码成功后可列出账号常用设备并选择与小米汽车 App 一致的 `deviceId`（也可手动填写或沿用上次设备），支持非扫码手动配置 `deviceId + EUI`；遇到 401 时自动执行恢复阶梯（切换请求配置、静默续期、尝试备用 cUserId），仍失败才提示重新扫码。
- **主题与地图**：深色 / 浅色主题切换（设置页）；地图随主题适配。默认 Leaflet + 高德公开瓦片（免 Key），可选高德官方 JS API 2.0。

## 部署

### 前置条件

- 一个 Cloudflare 账号（免费套餐即可），已开通 Workers 与 D1。
- 本地安装 **Node.js 20+**，可使用 `npx wrangler` 或全局安装 `wrangler`。
- 一个用于登录管理后台的密码；`AUTH_SECRET` 用 `openssl rand -hex 32` 生成。

### 方式一：一键脚本（推荐）

脚本会自动创建 D1、建表、写入 Secrets 并部署，所有凭据只通过环境变量传入，不落盘、不入库。

```bash
git clone <你的仓库地址> xiaomiev-cf
cd xiaomiev-cf

export CLOUDFLARE_API_TOKEN="<Cloudflare API Token>"
export CLOUDFLARE_ACCOUNT_ID="<Account ID>"
export ADMIN_USERNAME="admin"
export ADMIN_PASSWORD="<自定义管理密码>"
export AUTH_SECRET="$(openssl rand -hex 32)"

bash scripts/deploy.sh
```

`CLOUDFLARE_API_TOKEN` 需要的权限：**Workers Scripts 编辑**、**D1 编辑**、**Account Settings 只读**（无需 R2）。

可选环境变量：

| 变量 | 说明 |
|---|---|
| `ADMIN_USERNAME` | 管理后台用户名，默认 `admin` |
| `AMAP_KEY` / `AMAP_SECURITY_CODE` | 可选，高德 JS API 2.0 的 Key 与安全密钥；不设置则使用免 Key 高德瓦片 |

### 方式二：手动使用 Wrangler 部署

```bash
# 1. 登录 Cloudflare（或在环境中提供 CLOUDFLARE_API_TOKEN）
npx wrangler login

# 2. 创建 D1 数据库，将输出的 database_id 填入 wrangler.toml 的对应位置
npx wrangler d1 create xiaomiev-cf-db

# 3. 初始化表结构
npx wrangler d1 execute xiaomiev-cf-db --remote --file=schema/001_init.sql

# 4. 写入 Secrets（按提示输入值）
npx wrangler secret put ADMIN_USERNAME
npx wrangler secret put ADMIN_PASSWORD
npx wrangler secret put AUTH_SECRET
# 可选：启用高德官方 JS API 2.0
# npx wrangler secret put AMAP_KEY
# npx wrangler secret put AMAP_SECURITY_CODE

# 5. 部署（包含静态资源与每小时同步的 Cron 触发器）
npx wrangler deploy
```

部署成功后 Wrangler 会输出 `https://xiaomiev-cf.<你的子域>.workers.dev`。如需自定义域名，可在 Cloudflare 控制台 → Workers & Pages → 该 Worker → Settings → Domains & Routes 中绑定。

### 首次使用

1. 打开部署得到的地址，用 `ADMIN_USERNAME` / `ADMIN_PASSWORD` 登录。
2. 进入「设置」→「小米账号」→ 生成二维码 → 用小米汽车 App 扫码并确认设备。
3. 回到总览点击「同步」，等待 Cron 或手动同步逐步补齐历史数据；行程详情与轨迹会按游标自后续同步补齐。
4. 如不再使用，可在设置页退出登录或重置小米绑定。

### 忘记管理密码

无需旧密码，也不经过公网登录接口，直接用部署时的 Cloudflare API Token 重置：

```bash
# 恢复为部署时的初始账号 / 密码
CLOUDFLARE_API_TOKEN="<令牌>" bash scripts/reset-password.sh <Account_ID>

# 或设置一个全新密码（需 AUTH_SECRET）
CLOUDFLARE_API_TOKEN="<令牌>" AUTH_SECRET="<部署时的 AUTH_SECRET>" \
  ADMIN_USERNAME="admin" bash scripts/reset-password.sh <Account_ID> "<新密码>"
```

重置后旧会话立即失效；小米账号绑定与已入库数据不受影响。

### 免费档说明

- **CPU 限制**：每次同步按游标分步推进，单次最多约 6 个子请求，避免超过 Workers Free 10ms CPU 限制。
- **存储**：全部原始数据逐条存 D1（免费档 5GB），不依赖 R2。
- **定时触发**：`wrangler.toml` 已配置 `crons = ["0 * * * *"]`，每小时自动推进同步；也可在页面手动触发。

## 目录结构

```text
xiaomiev-cf/
├── docs/
│   ├── XIAOMI_API.md        # 小米汽车接口、字段、存储与同步策略说明
│   └── screenshots/         # README 展示截图（已脱敏）
├── public/                  # 前端静态资源（原生 JS / CSS，无构建步骤）
│   ├── index.html
│   ├── app.js
│   ├── map.js               # Leaflet / 高德地图适配层
│   ├── styles.css
│   └── vendor/              # 自托管 Leaflet、车模图片与 zip.js（备份压缩/加密）
├── schema/001_init.sql      # D1 表结构
├── scripts/
│   ├── deploy.sh            # 一键部署
│   └── reset-password.sh    # 忘记密码重置
├── src/
│   ├── index.js             # Worker 路由与 API
│   ├── xiaomi.js            # 扫码登录与 ICCC 请求
│   ├── sync.js              # 游标同步引擎
│   ├── store.js             # D1 读写与原始记录映射
│   ├── constants.js         # 接口清单与车况 iid 字典
│   └── crypto.js            # 凭据加密与摘要
├── .env.example             # 环境变量说明
├── wrangler.toml            # Workers / D1 / Cron 配置
├── LICENSE
└── README.md
```

## 配置项

| 名称 | 类型 | 必需 | 说明 |
|---|---|---|---|
| `ADMIN_USERNAME` | Secret | 否 | 管理后台用户名，默认 `admin` |
| `ADMIN_PASSWORD` | Secret | 是 | 管理后台密码 |
| `AUTH_SECRET` | Secret | 是 | 会话签名与凭据加密密钥（`openssl rand -hex 32`） |
| `AMAP_KEY` | Secret | 否 | 高德 JS API 2.0 Key；不设置则用免 Key 高德瓦片 |
| `AMAP_SECURITY_CODE` | Secret | 否 | 高德 JS API 安全密钥 |

## 参考项目

本项目在功能设计与协议理解阶段参考了以下开源项目，特此致谢：

| 项目 | 参考内容 |
|---|---|
| [Ponyix/xiaomiev-mate](https://github.com/Ponyix/xiaomiev-mate) | 主要的功能与交互设计参考。本项目采用不同的技术栈（Cloudflare Workers + D1）与独立编写的后端、前端代码，未复制原项目源码与品牌资产。 |
| [guopenglong/xiaomicartoken](https://github.com/guopenglong/xiaomicartoken) | 小米汽车登录协议与令牌获取方式的参考。 |
| [chhc007/micar_homeassistant](https://github.com/chhc007/micar_homeassistant) | 小米汽车 ICCC 接口与车况 iid 字段含义的交叉核对参考（本项目未包含控车功能）。 |
| [gildas-lormeau/zip.js](https://github.com/gildas-lormeau/zip.js) | 前端 zip 压缩与 WinZip AES-256 加解密（BSD-3-Clause，许可证见 `public/vendor/ZIPJS-LICENSE.txt`）。 |

本项目与小米公司及上述项目作者无任何关联、合作或背书关系。接口说明来自对自有账号数据的实测与公开资料整理，仅用于自有数据的个人管理。

## 开源协议

本项目采用 [MIT License](LICENSE) 开源。

## 免责声明

非官方项目，仅用于本人账号与自有数据；小米汽车接口非官方公开协议，存在账号风控、接口变更或失效的风险。使用本项目产生的任何后果由使用者自行承担。

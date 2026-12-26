// 小米 Passport / ICCC 公共常量（协议事实复现，非私有接口拷贝）
export const ICCC_BASE = 'https://mobile.iccc.xiaomiev.com/mobile';
export const ACCOUNT_BASE = 'https://account.xiaomi.com/pass';
export const SID = 'iccc_app_api';
export const CALLBACK = `${ICCC_BASE}/sts`;
export const APP_PACKAGE = 'com.mi.car.mobile';

export const UA_HTTP = 'Runner/25121723 CFNetwork/3860.300.31 Darwin/25.2.0';
// Android App 配置：UA 与下方设备头必须成套使用（恢复阶梯备用）
export const UA_ANDROID_HTTP = 'okhttp/3.14.9';
export const DEVICE_MODEL = '25128PNA1C';
export const DEVICE_OS_VERSION = 'BP2A.250605.031.A3';
export const ANDROID_SDK = '36';
export const APP_VERSION = '2.3.25';
export const APP_VERSION_CODE = '26040914';
export const UA_PASSPORT =
  'Dalvik/2.1.0 (Linux; U; Android 15; 25128PNA1C Build/BP2A.250605.031.A3) ' +
  'APP/car.mobile APPV/26040914 MK/WGlhb21pIDE1IFVsdHJh ' +
  'SDKV/5.3.0 PassportSDK/5.3.0 XiaomiAccountSSO/5.3.0 ' +
  'CPN/com.mi.car.mobile passport-ui/5.3.0 ' +
  'DEVT/UGhvbmU= BRA/WGlhb21p DEVS/QW5kcm9pZA==';

export const CAR_VIEW_LIST = [
  'SIDE_VIEW_DARK', 'TOP_VIEW_DARK', 'OBLIQUE_VIEW_HALF', 'SIDE_VIEW_DARK_HD',
];

// 实时车况 iid 集合（与安卓版米车助手 / 小米汽车 App 车辆状态页编号对齐）：
// 电量 4.4.1、CLTC 4.4.18、WLTC 4.4.3、累计里程 13.2.1、车速 13.3.1、挡位 13.6.1；
// 座舱 7.2.1/7.2.3/7.1.1/7.1.4、后档加热 12.1.2、极速制冷/制热 7.7.13/7.7.12；
// 车锁 2.1.3、前备箱 2.7.1、后备箱 2.8.1（兼容旧编号 2.8.3）、充电口 8.1.1、哨兵 10.1.1；
// 车窗 5.1.1~5.4.1、胎压 9.1.1~9.4.1（单位 9.5.1）、远程启动 13.11.4/13.11.5、定时充电 17.1.5~17.1.7
export const REFRESH_IIDS = [
  '4.4.1', '4.4.18', '4.4.3', '13.2.1', '13.3.1', '13.6.1',
  '7.2.1', '7.2.3', '7.1.1', '7.1.4', '12.1.2', '7.7.13', '7.7.12',
  '2.1.3', '2.7.1', '2.8.1', '2.8.3', '8.1.1', '10.1.1',
  '5.1.1', '5.2.1', '5.3.1', '5.4.1',
  '9.1.1', '9.2.1', '9.3.1', '9.4.1', '9.5.1',
  '13.11.4', '13.11.5',
  '17.1.5', '17.1.6', '17.1.7',
];

// 单次 Cron/手动同步最多推进的阶段数（贴合 Workers Free 10ms CPU / 50 子请求）
export const SYNC_BATCH = 6;

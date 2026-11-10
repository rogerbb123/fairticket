// Hardhat 本機鏈的 demo 帳號分配（索引對應 hardhat 預設助記詞產生的 20 個帳號）。
// 這些私鑰是公開的測試金鑰，只能用在本機鏈，絕不可用在測試網或主網。
const DEMO_ACCOUNTS = {
  admin:     { index: 0,  role: "admin",     label: "平台管理者",        did: "did:me:demo:admin",     hasMeId: true,  kyc: true },
  organizer: { index: 1,  role: "organizer", label: "主辦方（學生會）",  did: "did:me:demo:organizer", hasMeId: true,  kyc: true },
  gate:      { index: 2,  role: "gate",      label: "驗票人員",          did: "did:me:demo:gate",      hasMeId: true,  kyc: true },
  fanA:      { index: 3,  role: "fan",       label: "粉絲 小安",         did: "did:me:demo:fanA",      hasMeId: true,  kyc: true },
  fanB:      { index: 4,  role: "fan",       label: "粉絲 小貝",         did: "did:me:demo:fanB",      hasMeId: true,  kyc: true },
  fanC:      { index: 5,  role: "fan",       label: "粉絲 小晴",         did: "did:me:demo:fanC",      hasMeId: true,  kyc: true },
  fanD:      { index: 6,  role: "fan",       label: "粉絲 阿德",         did: "did:me:demo:fanD",      hasMeId: true,  kyc: true },
  fanE:      { index: 7,  role: "fan",       label: "粉絲 小恩",         did: "did:me:demo:fanE",      hasMeId: true,  kyc: true },
  noMeId:    { index: 8,  role: "fan",       label: "未綁定 ME ID",      did: null,                    hasMeId: false, kyc: false },
  noKyc:     { index: 9,  role: "fan",       label: "未完成進階認證",    did: "did:me:demo:nokyc",     hasMeId: true,  kyc: false },
  // R-01 紅隊示範：同一個 ME ID 綁了 5 個錢包
  multi1:    { index: 10, role: "attacker",  label: "黃牛 錢包 1",       did: "did:me:demo:scalper",   hasMeId: true,  kyc: true },
  multi2:    { index: 11, role: "attacker",  label: "黃牛 錢包 2",       did: "did:me:demo:scalper",   hasMeId: true,  kyc: true },
  multi3:    { index: 12, role: "attacker",  label: "黃牛 錢包 3",       did: "did:me:demo:scalper",   hasMeId: true,  kyc: true },
  multi4:    { index: 13, role: "attacker",  label: "黃牛 錢包 4",       did: "did:me:demo:scalper",   hasMeId: true,  kyc: true },
  multi5:    { index: 14, role: "attacker",  label: "黃牛 錢包 5",       did: "did:me:demo:scalper",   hasMeId: true,  kyc: true },
  extra1:    { index: 15, role: "fan",       label: "同學 甲",           did: "did:me:demo:extra1",    hasMeId: true,  kyc: true },
  extra2:    { index: 16, role: "fan",       label: "同學 乙",           did: "did:me:demo:extra2",    hasMeId: true,  kyc: true },
  extra3:    { index: 17, role: "fan",       label: "同學 丙",           did: "did:me:demo:extra3",    hasMeId: true,  kyc: true },
  // 無障礙席示範：模擬已通過無障礙資格確認（ME ID 目前沒有這個欄位，正式版需串接身障證明）
  wheel:     { index: 18, role: "fan",       label: "輪椅使用者 阿哲",   did: "did:me:demo:wheel",     hasMeId: true,  kyc: true,  accessible: true },
};

/** 未列在 mock 名單的地址：mock 模式下視為一位獨立、已 KYC 的真人 */
const mockDid = (address) => `did:me:mock:${address.toLowerCase()}`;

module.exports = { DEMO_ACCOUNTS, mockDid };

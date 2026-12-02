// 把合約錯誤與服務錯誤轉成白話訊息，並告訴使用者下一步（規格書 14.4）
const CONTRACT_ERRORS = {
  InvalidPass: "身分驗證已過期或不符，請重新整理頁面再試一次",
  AlreadyJoined: "你已經登記過這場活動了，到「我的票券」查看狀態",
  WrongStatus: "現在不能進行這個操作（可能尚未開賣、已截止或活動已開始），請重新整理查看最新狀態",
  WrongPayment: "付款金額不正確，請重新整理後再試",
  PriceAboveFace: "轉讓價格不能高於原價",
  NotWinner: "這個位置不是你的中籤名額",
  NotHolder: "你不是這張票的持有人",
  TicketUsed: "這張票已經使用過了",
  BadSignature: "操作簽章無效或已過期，請重新簽署後再試", // C-3：代付驗證
  BadCheckIn: "入場碼無效或已過期，請請持票人重新整理入場碼",
  NotGate: "這個錢包沒有被授權驗票，請聯絡主辦方",
  TransferDisabled: "票券不能直接轉帳，請使用「釋出到候補池」或「轉給朋友」",
  SeedMismatch: "種子檔與建立活動時的承諾不符，請確認上傳的是這場活動的種子檔",
  InvalidParams: "資料有誤，請檢查填寫的內容",
  NotOrganizer: "只有這場活動的主辦方可以操作",
  LimitReached: "已達每人限購張數（每場累計），或這場活動的轉讓次數已用完",
  AlreadyClaimed: "這筆登記已經處理過了（已領票或已退款）",
  NothingToWithdraw: "目前沒有可提領的款項",
  UnknownEvent: "找不到此活動",
  TransferFailed: "提領失敗，請稍後再試",
  SoldOut: "這個票區已售完，可以改選其他票區或加入候補",
  HolderEntered: "同一位持票人已經入場過了：本場一人只能入場一張，多買的票要先分給朋友",
};

export function explainError(e, iface) {
  if (!e) return "發生錯誤，請稍後再試";
  if (e.code === "ACTION_REJECTED" || e.code === 4001) return "你取消了這次操作";
  // 瀏覽器錢包（MetaMask、ME Pass 內建瀏覽器）的標準錯誤代碼（EIP-1193）
  if (e.code === 4100) return "請先在錢包裡允許這個網站連線";
  if (e.code === -32002) return "錢包裡有一個待確認的請求，請先打開錢包處理";
  if (e.code === 4900 || e.code === 4901 || e.code === 4902) return "錢包沒有連到 ME Network 測試網，請在錢包切換網路後重新整理";
  if (e.code === "INSUFFICIENT_FUNDS") return "錢包餘額不足以支付票價與手續費";
  const data = e.data || e.info?.error?.data || e.error?.data;
  if (iface && data) {
    try {
      const parsed = iface.parseError(data);
      if (parsed && CONTRACT_ERRORS[parsed.name]) return CONTRACT_ERRORS[parsed.name];
    } catch {
      /* 不是合約錯誤 */
    }
  }
  if (e.revert?.name && CONTRACT_ERRORS[e.revert.name]) return CONTRACT_ERRORS[e.revert.name];
  if (e instanceof Error && e.name === "ApiError") return e.message;
  if (e.message && /[一-鿿]/.test(e.message)) return e.message;
  // 附上錯誤代碼（不放原始英文訊息），使用者回報時才查得到原因
  const code = e.code ?? e.error?.code ?? e.info?.error?.code;
  return `網路忙碌或操作失敗，請稍後再試${code !== undefined && code !== null ? `（錯誤代碼 ${code}）` : ""}`;
}

export function errorName(e, iface) {
  const data = e?.data || e?.info?.error?.data || e?.error?.data;
  try {
    return iface.parseError(data)?.name || e?.revert?.name || null;
  } catch {
    return e?.revert?.name || null;
  }
}

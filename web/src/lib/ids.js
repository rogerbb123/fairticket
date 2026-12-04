/** 網址編號必須是可安全表示的正整數。 */
export const isId = (s) => /^\d+$/.test(String(s)) && Number.isSafeInteger(Number(s)) && Number(s) > 0;

/** 查票輸入可帶票號前綴，但不能混入其他字元。 */
export function parseTicketId(input) {
  const match = String(input).match(/^\s*(?:no\.?|#)?\s*0*(\d+)\s*$/i);
  return match && isId(match[1]) ? String(Number(match[1])) : null;
}

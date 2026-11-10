// BIP-173 bech32（ME Network 位址前綴 "me"）
const CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
const GEN = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
function polymod(values) {
  let chk = 1;
  for (const v of values) {
    const top = chk >>> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ v;
    for (let i = 0; i < 5; i++) if ((top >>> i) & 1) chk ^= GEN[i];
  }
  return chk >>> 0;
}
const hrpExpand = (hrp) => [...[...hrp].map((c) => c.charCodeAt(0) >> 5), 0, ...[...hrp].map((c) => c.charCodeAt(0) & 31)];
function convertBits(data, from, to, pad) {
  let acc = 0, bits = 0; const out = []; const maxv = (1 << to) - 1;
  for (const v of data) {
    acc = (acc << from) | v; bits += from;
    while (bits >= to) { bits -= to; out.push((acc >> bits) & maxv); }
  }
  if (pad) { if (bits > 0) out.push((acc << (to - bits)) & maxv); }
  else if (bits >= from || ((acc << (to - bits)) & maxv)) throw new Error("bech32 位元填充錯誤");
  return out;
}
function encode(hrp, bytes) {
  const data = convertBits(bytes, 8, 5, true);
  const pm = polymod([...hrpExpand(hrp), ...data, 0, 0, 0, 0, 0, 0]) ^ 1;
  const chk = [0, 1, 2, 3, 4, 5].map((i) => (pm >> (5 * (5 - i))) & 31);
  return hrp + "1" + [...data, ...chk].map((d) => CHARSET[d]).join("");
}
function decode(str) {
  const s = str.toLowerCase(); const pos = s.lastIndexOf("1");
  if (pos < 1 || pos + 7 > s.length) throw new Error("不是 bech32 位址");
  const hrp = s.slice(0, pos);
  const data = [...s.slice(pos + 1)].map((c) => { const d = CHARSET.indexOf(c); if (d < 0) throw new Error("bech32 字元錯誤"); return d; });
  if (polymod([...hrpExpand(hrp), ...data]) !== 1) throw new Error("bech32 檢查碼錯誤");
  return { hrp, bytes: Uint8Array.from(convertBits(data.slice(0, -6), 5, 8, false)) };
}
/** 0x 位址 → me1… 位址（同一組 20 bytes，ME Network 的 ETH 子帳戶就是這樣編碼） */
function hexToMe(hex, hrp = "me") {
  if (!/^0x[0-9a-fA-F]{40}$/.test(hex)) throw new Error("不是 0x 位址");
  return encode(hrp, Buffer.from(hex.slice(2), "hex"));
}
function meToHex(addr) {
  return "0x" + Buffer.from(decode(addr).bytes).toString("hex");
}
module.exports = { encode, decode, hexToMe, meToHex };

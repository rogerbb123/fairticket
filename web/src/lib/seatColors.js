// 座位圖顏色分析（在瀏覽器裡跑，不送到任何伺服器）：座位圖通常依票價上色，所以「一種顏色 = 一個價位」。
// 1. 縮小圖片，略過白、黑、灰（背景、文字、舞台、未開放區）
// 2. 相近的顏色歸成一類（先量化成 4096 格，再依顏色距離合併）
// 3. 每一類算出有幾塊（連通區塊；太小的是文字邊緣或圖示，略過）
// 4. 排除圖例：好幾種顏色各有一個橫向的小色條、排在同一列，就是圖例
// 結果只是建議：票價、張數由主辦方填，區名可以改。

const MAX_W = 800;

function loadImage(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    if (/^https?:/.test(src)) img.crossOrigin = "anonymous";
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("座位圖載入失敗"));
    img.src = src;
  });
}

/** 讀取圖片並分析；src 可以是網址或 blob 網址 */
export async function detectSeatColors(src) {
  const img = await loadImage(src);
  const scale = Math.min(1, MAX_W / (img.naturalWidth || MAX_W));
  const w = Math.max(1, Math.round((img.naturalWidth || MAX_W) * scale));
  const h = Math.max(1, Math.round((img.naturalHeight || MAX_W) * scale));
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  ctx.drawImage(img, 0, 0, w, h);
  let data;
  try {
    data = ctx.getImageData(0, 0, w, h).data;
  } catch {
    throw new Error("這張圖放在別的網站，瀏覽器不允許分析。請下載後用「選擇圖片」上傳檔案再試一次。");
  }
  return analyzePixels(data, w, h);
}

const hex = (r, g, b) => `#${[r, g, b].map((v) => Math.round(v).toString(16).padStart(2, "0")).join("")}`;
const dist2 = (a, r, g, b) => (a.r - r) ** 2 + (a.g - g) ** 2 + (a.b - b) ** 2;

/** 有顏色的像素：夠鮮豔、不太暗也不太白 */
function colorful(r, g, b) {
  const max = Math.max(r, g, b), min = Math.min(r, g, b);
  const l = (max + min) / 510;
  if (l < 0.28 || l > 0.92) return false;
  const s = max === min ? 0 : (max - min) / (255 - Math.abs(max + min - 255));
  return s >= 0.3;
}

/** 純計算（可以在測試裡直接餵像素）：回傳 [{ color, blocks, share }]，依位置由上到下 */
export function analyzePixels(data, w, h) {
  const n = w * h;
  // 1. 量化
  const buckets = new Map();
  let colored = 0;
  for (let i = 0; i < n; i++) {
    const r = data[i * 4], g = data[i * 4 + 1], b = data[i * 4 + 2], a = data[i * 4 + 3];
    if (a < 128 || !colorful(r, g, b)) continue;
    colored++;
    const key = ((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4);
    const k = buckets.get(key) || { n: 0, r: 0, g: 0, b: 0 };
    k.n++; k.r += r; k.g += g; k.b += b;
    buckets.set(key, k);
  }
  if (!colored) return [];
  // 2. 合併相近的顏色（數量多的先當中心）
  const clusters = [];
  for (const k of [...buckets.values()].sort((x, y) => y.n - x.n)) {
    const r = k.r / k.n, g = k.g / k.n, b = k.b / k.n;
    const c = clusters.find((x) => dist2(x, r, g, b) < 46 ** 2);
    if (c) {
      const t = c.n + k.n;
      c.r = (c.r * c.n + k.r) / t; c.g = (c.g * c.n + k.g) / t; c.b = (c.b * c.n + k.b) / t; c.n = t;
    } else clusters.push({ n: k.n, r, g, b });
  }
  const main = clusters.filter((c) => c.n >= colored * 0.015);
  // 3. 每個像素歸到最近的顏色，再找連通區塊
  const label = new Int16Array(n).fill(-1);
  for (let i = 0; i < n; i++) {
    const r = data[i * 4], g = data[i * 4 + 1], b = data[i * 4 + 2];
    if (data[i * 4 + 3] < 128 || !colorful(r, g, b)) continue;
    let best = -1, bd = 64 ** 2;
    main.forEach((c, j) => { const d = dist2(c, r, g, b); if (d < bd) { bd = d; best = j; } });
    label[i] = best;
  }
  const minArea = Math.max(16, n * 0.0002);
  const seen = new Uint8Array(n);
  const comps = [];
  const stack = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    if (seen[i] || label[i] < 0) continue;
    const c = label[i];
    let top = 0, area = 0, edge = 0, x0 = w, y0 = h, x1 = 0, y1 = 0;
    stack[top++] = i; seen[i] = 1;
    while (top) {
      const p = stack[--top];
      const x = p % w, y = (p - x) / w;
      area++;
      if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
      const nb = [x > 0 ? p - 1 : -1, x < w - 1 ? p + 1 : -1, y > 0 ? p - w : -1, y < h - 1 ? p + w : -1];
      let onEdge = false;
      for (const q of nb) {
        if (q < 0 || label[q] !== c) { onEdge = true; continue; }
        if (!seen[q]) { seen[q] = 1; stack[top++] = q; }
      }
      if (onEdge) edge++;
    }
    // 區塊會填滿大部分外框、大多數像素在內部；文字筆畫與細線很空、幾乎都是邊緣，略過
    const bw = x1 - x0 + 1, bh = y1 - y0 + 1;
    if (area >= minArea && area / (bw * bh) >= 0.35 && edge / area < 0.5) comps.push({ c, area, x0, y0, x1, y1, cy: (y0 + y1) / 2 / h, bw, bh });
  }
  // 4. 圖例：多種顏色各有一個橫向小色條，而且排在同一列
  const live = main.map((_, j) => j).filter((j) => comps.some((k) => k.c === j));
  const pills = live.map((j) => comps.filter((k) => k.c === j && k.bw >= k.bh * 2.2 && k.area < n * 0.02).sort((a, b) => a.area - b.area)[0]).filter(Boolean);
  if (pills.length >= Math.max(2, Math.ceil(live.length / 2))) {
    const ys = pills.map((k) => k.cy).sort((a, b) => a - b);
    const mid = ys[Math.floor(ys.length / 2)];
    const row = pills.filter((k) => Math.abs(k.cy - mid) < 0.04);
    if (row.length >= Math.max(2, Math.ceil(live.length / 2))) for (const k of row) k.legend = true;
  }
  // 5. 整理：每種顏色幾塊、平均位置
  return main.map((c, j) => {
    const mine = comps.filter((k) => k.c === j && !k.legend);
    return { color: hex(c.r, c.g, c.b), blocks: mine.length, share: c.n / colored, y: mine.length ? mine.reduce((s, k) => s + k.cy, 0) / mine.length : 1 };
  }).filter((t) => t.blocks > 0).sort((a, b) => a.y - b.y).map(({ color, blocks, share }) => ({ color, blocks, share }));
}

// ── 座位圖點選：點到的位置換成票區 ──
const pixelCache = new Map();
function loadPixels(src) {
  if (!pixelCache.has(src)) {
    pixelCache.set(src, loadImage(src).then((img) => {
      const scale = Math.min(1, MAX_W / (img.naturalWidth || MAX_W));
      const w = Math.max(1, Math.round((img.naturalWidth || MAX_W) * scale));
      const h = Math.max(1, Math.round((img.naturalHeight || MAX_W) * scale));
      const canvas = document.createElement("canvas");
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext("2d", { willReadFrequently: true });
      ctx.drawImage(img, 0, 0, w, h);
      return { data: ctx.getImageData(0, 0, w, h).data, w, h };
    }).catch(() => null)); // 別的網站的圖不允許讀像素：就不支援點選
  }
  return pixelCache.get(src);
}

const rgbOf = (hexColor) => {
  const m = /^#?([0-9a-f]{6})$/i.exec(hexColor || "");
  if (!m) return null;
  const v = parseInt(m[1], 16);
  return { r: v >> 16, g: (v >> 8) & 255, b: v & 255 };
};

/**
 * 座位圖上 (fx, fy)（0–1）對應的票區：讀那一點附近的顏色，找顏色最接近的票區。
 * 同色兩區（搖滾 A／B、看台左／右）左半邊給編號小的；同色超過兩區分不出來、或讀不到顏色時回傳 null。
 */
export async function zoneAt(src, fx, fy, zones) {
  const px = await loadPixels(src);
  if (!px) return null;
  const { data, w, h } = px;
  const cx = Math.round(fx * (w - 1)), cy = Math.round(fy * (h - 1));
  let hit = null; // 點到區名文字時往外找最近的彩色像素
  for (let r = 0; r <= 8 && !hit; r++) {
    for (let y = cy - r; y <= cy + r && !hit; y++) {
      for (let x = cx - r; x <= cx + r && !hit; x++) {
        if (x < 0 || y < 0 || x >= w || y >= h) continue;
        const i = (y * w + x) * 4;
        if (data[i + 3] >= 128 && colorful(data[i], data[i + 1], data[i + 2])) hit = { r: data[i], g: data[i + 1], b: data[i + 2] };
      }
    }
  }
  if (!hit) return null;
  let best = null, bd = 70 ** 2;
  for (const z of zones) {
    const c = rgbOf(z.color);
    const d = c ? dist2(c, hit.r, hit.g, hit.b) : Infinity;
    if (d < bd) { bd = d; best = z.color.toLowerCase(); }
  }
  if (!best) return null;
  const same = zones.filter((z) => z.color?.toLowerCase() === best).sort((a, b) => a.index - b.index);
  if (same.length === 1) return same[0].index;
  if (same.length === 2) return same[fx < 0.5 ? 0 : 1].index;
  return null;
}

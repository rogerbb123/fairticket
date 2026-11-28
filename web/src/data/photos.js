import { imageUrl } from "../lib/api";

// 示範活動的海報照片：資料庫存原始的 https 網址（主辦方欄位只接受 https），網站改讀 web/public/posters 的本機副本，
// 避免 Wikimedia 限流；出處集中列在「平台資訊」頁底部（CC BY-SA 須標示作者）。主辦方自己填的海報網址不在這張表裡，就直接用原網址。
const W = "https://upload.wikimedia.org/wikipedia/commons/thumb/";
const C = "https://commons.wikimedia.org/wiki/File:";

const PHOTOS = [
  { url: W + "e/e9/Don_Quijote_in_Teatro_Teresa_Carre%C3%B1o.jpg/1280px-Don_Quijote_in_Teatro_Teresa_Carre%C3%B1o.jpg", local: "/posters/welcome.webp", by: "Wilfredor", href: C + "Don_Quijote_in_Teatro_Teresa_Carre%C3%B1o.jpg", license: "CC0" },
  { url: W + "d/d1/Lights_%282011-04-24_by_Ian_T._McFarland%29.jpg/1280px-Lights_%282011-04-24_by_Ian_T._McFarland%29.jpg", local: "/posters/campus.webp", by: "Ian T. McFarland", href: C + "Lights_(2011-04-24_by_Ian_T._McFarland).jpg", license: "CC BY-SA 2.0" },
  { url: W + "4/4f/Kratzen_at_Puch_Open_Air_2024_02.jpg/1280px-Kratzen_at_Puch_Open_Air_2024_02.jpg", local: "/posters/clubs.webp", by: "Kritzolina", href: C + "Kratzen_at_Puch_Open_Air_2024_02.jpg", license: "CC BY-SA 4.0" },
  { url: W + "1/14/Rob_Bourdon_HQ.jpg/1280px-Rob_Bourdon_HQ.jpg", local: "/posters/winter.webp", by: "Rickard Laurin", href: C + "Rob_Bourdon_HQ.jpg", license: "CC BY-SA 3.0" },
  { url: W + "1/17/Fireworks_lugano_2011-2.jpg/1280px-Fireworks_lugano_2011-2.jpg", local: "/posters/newyear.webp", by: "Philippe Moret", href: C + "Fireworks_lugano_2011-2.jpg", license: "CC BY-SA 4.0" },
  { url: W + "b/b5/783_3_%28%2B_3%29_dancers_performing_on_stage_V-P.jpg/1280px-783_3_%28%2B_3%29_dancers_performing_on_stage_V-P.jpg", local: "/posters/prom.webp", by: "Virtual-Pano", href: C + "783_3_(%2B_3)_dancers_performing_on_stage_V-P.jpg", license: "CC BY-SA 4.0" },
];
const BY_URL = new Map(PHOTOS.map((p) => [p.url, p]));

/** 海報實際要載入的網址：示範照片用本機副本，其他照原網址 */
export const posterSrc = (url) => (url ? BY_URL.get(url)?.local || imageUrl(url) : "");

/** 示範照片的出處（不是示範照片就回傳 null） */
export const posterCredit = (url) => BY_URL.get(url) || null;

/** 首頁主視覺照片 */
export const HERO_PHOTO = { by: "PinkBeachPlanet", href: C + "Beach-Please-2022-crowd-stage-lights-night-performance.jpg", license: "CC BY-SA 4.0" };

/** 網站用到的全部照片出處（平台資訊頁底部） */
export const ALL_CREDITS = [HERO_PHOTO, ...PHOTOS];

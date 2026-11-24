// 活動分類：key 存在活動資訊 category（與 pass-service sanitizeMeta、supabase/schema.sql 第九版一致），空字串＝未分類
export const CATEGORIES = [
  { key: "concert", label: "演唱會" },
  { key: "theatre", label: "戲劇" },
  { key: "exhibition", label: "展覽" },
  { key: "sports", label: "運動" },
  { key: "talk", label: "講座" },
  { key: "other", label: "其他" },
];

export const categoryLabel = (key) => CATEGORIES.find((c) => c.key === key)?.label || "";

/** Wall-clock stamp under a user bubble: `12月21日 10:50` / `Dec 21 10:50`. */
export function formatUserMessageTime(at: number, locale: "en" | "zh"): string {
  if (!Number.isFinite(at) || at <= 0) return "";
  const d = new Date(at);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  if (locale === "zh") return `${d.getMonth() + 1}月${d.getDate()}日 ${hh}:${mm}`;
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  return `${months[d.getMonth()]} ${d.getDate()} ${hh}:${mm}`;
}

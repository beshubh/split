/** How a group looks: a colour of its own and two letters, the same on every device. */

/** Terminal-style colours, light enough for dark text in both themes. */
const HUES = ["#e3b55b", "#8fc79a", "#7fc4c4", "#d49ad6", "#8cb0e8", "#e89a8a"];

export function groupHue(id: string): string {
  let h = 0;
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) >>> 0;
  return HUES[h % HUES.length]!;
}

/** "goa trip" -> "GT", "flat 4b" -> "F4", "diwali" -> "DI". */
export function monogram(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  const chars = words.length > 1 ? [...words[0]!].slice(0, 1).concat([...words[1]!].slice(0, 1)) : [...(words[0] ?? "?")].slice(0, 2);
  return chars.join("").toUpperCase();
}

/** "asha", "asha and bo", "asha, bo and 2 more". */
export function names(list: string[], max = 2): string {
  if (list.length === 0) return "";
  if (list.length === 1) return list[0]!;
  if (list.length <= max) return `${list.slice(0, -1).join(", ")} and ${list[list.length - 1]}`;
  return `${list.slice(0, max).join(", ")} and ${list.length - max} more`;
}

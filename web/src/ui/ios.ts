export type IosBrowser = "safari" | "ipad-safari" | "chrome" | "other" | "in-app";

export function detectIosBrowser(ua: string, platform: string, maxTouchPoints: number): IosBrowser {
  if (/CriOS/i.test(ua)) return "chrome";
  if (/FxiOS|EdgiOS|OPiOS/i.test(ua)) return "other";
  if (/FBAN|FBAV|Instagram|Line\/|MicroMessenger|Twitter|LinkedInApp|Snapchat|WhatsApp|TikTok|GSA\//i.test(ua) || !/Safari\//i.test(ua)) {
    return "in-app";
  }
  const ipad = /ipad/i.test(ua) || (platform === "MacIntel" && maxTouchPoints > 1);
  return ipad ? "ipad-safari" : "safari";
}

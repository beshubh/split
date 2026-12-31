import { describe, expect, test } from "vitest";
import { detectIosBrowser } from "../../web/src/ui/ios";

describe("detectIosBrowser", () => {
  test("detects iPhone Safari", () => {
    const ua =
      "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";
    expect(detectIosBrowser(ua, "iPhone", 5)).toBe("safari");
  });

  test("detects iPad Safari (desktop-mode UA with touch points)", () => {
    const ua = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15";
    expect(detectIosBrowser(ua, "MacIntel", 5)).toBe("ipad-safari");
  });

  test("detects iOS Chrome", () => {
    const ua =
      "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0.6778.73 Mobile/15E148 Safari/604.1";
    expect(detectIosBrowser(ua, "iPhone", 5)).toBe("chrome");
  });

  test("detects other iOS browsers (Firefox / Edge)", () => {
    const ua =
      "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) FxiOS/131.0 Mobile/15E148 Safari/605.1.15";
    expect(detectIosBrowser(ua, "iPhone", 5)).toBe("other");
  });

  test("detects in-app browsers (Instagram and generic WKWebView)", () => {
    const ig =
      "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Instagram 350.0.0";
    const wv = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148";
    expect(detectIosBrowser(ig, "iPhone", 5)).toBe("in-app");
    expect(detectIosBrowser(wv, "iPhone", 5)).toBe("in-app");
  });
});

/** The names devices give themselves for "Playing on …" and the device list (web/src/device.ts). */
import { describe, expect, test } from "bun:test";
import { describeDevice, deviceKind } from "../../web/src/device.ts";

const IPHONE_SAFARI =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";
const LINUX_CHROME = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";
const LINUX_FIREFOX = "Mozilla/5.0 (X11; Linux x86_64; rv:131.0) Gecko/20100101 Firefox/131.0";
const MAC_SAFARI =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15";
const ANDROID_CHROME =
  "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36";
const WINDOWS_EDGE =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36 Edg/130.0.0.0";

describe("describeDevice", () => {
  test("the installed app on a phone is just the phone", () => {
    expect(describeDevice(IPHONE_SAFARI, true)).toBe("iPhone");
    expect(describeDevice(ANDROID_CHROME, true)).toBe("Android phone");
  });

  test("a browser tab says which browser", () => {
    expect(describeDevice(IPHONE_SAFARI, false)).toBe("iPhone · Safari");
    expect(describeDevice(LINUX_CHROME, false)).toBe("Linux · Chrome");
    expect(describeDevice(LINUX_FIREFOX, false)).toBe("Linux · Firefox");
    expect(describeDevice(MAC_SAFARI, false)).toBe("Mac · Safari");
    expect(describeDevice(WINDOWS_EDGE, false)).toBe("Windows · Edge");
  });

  test("an iPad that reports itself as a Mac is told apart by touch", () => {
    expect(describeDevice(MAC_SAFARI, false, true)).toBe("iPad · Safari");
  });

  test("an installed app on a computer", () => {
    expect(describeDevice(LINUX_CHROME, true)).toBe("Linux · app");
  });
});

describe("deviceKind (the device list's icons)", () => {
  test("phones, tablets and computers, from the names devices give themselves", () => {
    expect(deviceKind(describeDevice(IPHONE_SAFARI, true))).toBe("phone");
    expect(deviceKind(describeDevice(ANDROID_CHROME, false))).toBe("phone");
    expect(deviceKind(describeDevice(MAC_SAFARI, false, true))).toBe("tablet");
    expect(deviceKind("Android tablet")).toBe("tablet");
    expect(deviceKind(describeDevice(LINUX_CHROME, false))).toBe("computer");
    expect(deviceKind(describeDevice(MAC_SAFARI, false))).toBe("computer");
  });

  test("a name of the user's own still says phone when it does", () => {
    expect(deviceKind("Nikos's phone")).toBe("phone");
    expect(deviceKind("Kitchen")).toBe("computer");
  });
});

import { describe, expect, it } from "vitest";
import { isPrivateAddress } from "../src/server/net.ts";

describe("isPrivateAddress", () => {
  it.each([
    ["127.0.0.1", true], ["10.1.2.3", true], ["172.20.0.1", true], ["192.168.1.1", true], ["169.254.169.254", true],
    ["100.64.0.1", true], ["0.0.0.0", true], ["::1", true], ["fd00::1", true], ["::ffff:10.0.0.1", true],
    ["8.8.8.8", false], ["172.32.0.1", false], ["2606:4700::1111", false],
  ])("%s → %s", (ip, priv) => expect(isPrivateAddress(ip)).toBe(priv));
});

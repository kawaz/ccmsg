import { describe, expect, test } from "bun:test";
import { resolvePaths } from "../src/index.ts";

describe("resolvePaths (DR-0002 §1)", () => {
  // CCMSG_STATE_DIR / CCMSG_CONFIG_DIR / CCMSG_DATA_DIR are direct overrides that tests
  // rely on. The three are independent dirs so "the thing you must not lose is only data/"
  // and "the thing you may hand-edit is only config/" are structural.
  test("explicit overrides win and place files under the right roots", () => {
    const p = resolvePaths({
      CCMSG_STATE_DIR: "/s",
      CCMSG_CONFIG_DIR: "/c",
      CCMSG_DATA_DIR: "/d",
    });
    expect(p.stateDir).toBe("/s");
    expect(p.configDir).toBe("/c");
    expect(p.dataDir).toBe("/d");
    expect(p.sock).toBe("/s/daemon.sock");
    expect(p.lock).toBe("/s/daemon.lock");
    expect(p.pid).toBe("/s/daemon.pid");
    expect(p.log).toBe("/s/daemon.log");
    // Hand-edited daemon configuration belongs in config/, beside the persisted
    // allowed-origins configuration — not under state/ or data/.
    expect(p.config).toBe("/c/config.json");
    expect(p.configJs).toBe("/c/config.js");
    expect(p.configTs).toBe("/c/config.ts");
    expect(p.allowedOrigins).toBe("/c/allowed-origins.json");
    expect(p.sayDictionary).toBe("/c/say-dictionary.tsv");
    // The webui's userscript is code the person writes, beside config.ts;
    // the JavaScript built from it is made again when lost (DR-0057 §2).
    expect(p.userscript).toBe("/c/userscript.ts");
    expect(p.userscriptBuilt).toBe("/s/userscript.js");
    expect(p.dumps).toBe("/d/dumps");
    // Each project's autoMode may be edited by hand; the settings files made
    // of it at each start are made again whenever they are missing
    // (DR-0063 §2, §4).
    expect(p.projectAutoMode).toBe("/c/project-auto-mode.json");
    expect(p.launchSettingsDir).toBe("/s/launch-settings");
    expect(p.loginSessions).toBe("/s/login-sessions");
  });

  // Without explicit overrides, XDG base dirs are honored, appending the ccmsg namespace.
  test("falls back to XDG base dirs", () => {
    const p = resolvePaths({
      XDG_STATE_HOME: "/xs",
      XDG_CONFIG_HOME: "/xc",
      XDG_DATA_HOME: "/xd",
    });
    expect(p.stateDir).toBe("/xs/ccmsg");
    expect(p.configDir).toBe("/xc/ccmsg");
    expect(p.dataDir).toBe("/xd/ccmsg");
  });
});

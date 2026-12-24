"use strict";

const { test, describe, after } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const plugin = require("../index.js");

const STATUS_ID = "doimus-energy-optimizer";
const SOLAR_ID = "weather-core-solar";
const T0 = Date.UTC(2026, 11, 20, 10, 0, 0) / 1000;

const dirs = [];
const previousDataDir = process.env.DOIMUS_DATA;
after(() => {
  plugin.stop();
  plugin.__setNow(null);
  if (previousDataDir === undefined) delete process.env.DOIMUS_DATA;
  else process.env.DOIMUS_DATA = previousDataDir;
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
});

function freshDataDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "energy-optimizer-"));
  dirs.push(dir);
  process.env.DOIMUS_DATA = dir;
  return dir;
}

function harness(config, devices = []) {
  const h = {
    registered: [],
    updates: [],
    commands: [],
    disposed: 0,
    logs: [],
    subscribed: 0,
    handlers: { snapshot: null, event: null, command: null, action: null },
  };
  const slot = (name) => (fn) => {
    h.handlers[name] = fn;
    return () => {
      if (h.handlers[name] === fn) {
        h.handlers[name] = null;
        h.disposed++;
      }
    };
  };
  h.api = {
    registerDevice: (device) => h.registered.push(device),
    updateDeviceState: (id, state) => h.updates.push({ id, state: { ...state } }),
    setDeviceValue: (id, key, value) => h.commands.push({ id, key, value }),
    subscribeDeviceEvents: () => {
      h.subscribed++;
      if (h.handlers.snapshot) h.handlers.snapshot(devices);
    },
    onDeviceSnapshot: slot("snapshot"),
    onDeviceEvent: slot("event"),
    onCommand: slot("command"),
    onAction: slot("action"),
    getConfig: () => config,
    log: (level, message) => h.logs.push({ level, message }),
  };
  h.emit = (ev) => h.handlers.event && h.handlers.event(ev);
  h.command = (...args) => h.handlers.command && h.handlers.command(...args);
  h.action = (...args) => h.handlers.action && h.handlers.action(...args);
  h.status = () => h.updates.filter((u) => u.id === STATUS_ID).pop().state;
  h.card = () => h.registered.filter((d) => d.id === STATUS_ID).pop();
  h.subtitle = () => h.card().metadata.subtitle;
  h.commandsTo = (id) => h.commands.filter((c) => c.id === id);
  return h;
}

function solar(whPerKwp, epoch = T0) {
  return {
    id: SOLAR_ID,
    name: "Solar Forecast",
    type: "sensor",
    capabilities: ["solar_hourly"],
    metadata: { hidden: true },
    state: {
      solar_hourly: [
        {
          time: new Date(epoch * 1000).toISOString().slice(0, 16),
          epoch,
          w_m2: whPerKwp,
          wh_per_kwp: whPerKwp,
        },
      ],
    },
  };
}

function plug(overrides = {}) {
  return {
    id: "plug-1",
    name: "Kitchen plug",
    type: "outlet",
    room: "Kitchen",
    plugin_id: "test",
    capabilities: ["on", "power"],
    state: { on: false, power: 0 },
    ...overrides,
  };
}

const BASE = {
  loads: ["plug-1"],
  pv_kwp: 2,
  cheap_hours: "22:00-06:00",
  price_per_kwh: 0.25,
  cheap_price_per_kwh: 0.12,
  house_load_w: 200,
  load_w: 1200,
  max_concurrent_loads: 1,
  run_minutes: 60,
  runs_per_day: 1,
  override_minutes: 30,
  interval_seconds: 60,
  timezone: "UTC",
};

function boot(config = BASE, devices = [plug(), solar(1500)], at = T0 + 60) {
  freshDataDir();
  plugin.__setNow(() => at * 1000);
  const h = harness(config, devices);
  plugin.start(config, h.api);
  return h;
}

describe("virtual card", () => {
  test("registers one intelligence card with declarative rows", () => {
    const h = boot({ ...BASE, loads: [] }, []);
    const card = h.card();
    assert.strictEqual(card.id, STATUS_ID);
    assert.strictEqual(card.metadata.virtual, true);
    assert.strictEqual(card.metadata.kind, "intelligence");
    assert.strictEqual(card.metadata.icon, "energy");
    assert.deepStrictEqual(card.capabilities, ["on"]);
    assert.deepStrictEqual(
      card.metadata.ui.sections[0].rows.map((r) => [r.type, r.key]),
      [
        ["value", "status_text"],
        ["value", "mode"],
        ["value", "solar_now"],
        ["value", "surplus"],
        ["value", "tariff"],
        ["value", "running"],
        ["value", "saved_today"],
        ["value", "next_window"],
        ["value", "details"],
      ],
    );
    assert.strictEqual(h.subtitle(), "Choose the loads to schedule in the plugin settings");
    assert.deepStrictEqual(h.commands, []);
    plugin.stop();
  });
});

describe("solar surplus scheduling", () => {
  test("starts a load when the forecast surplus covers it", () => {
    const h = boot();
    assert.deepStrictEqual(h.commands, [{ id: "plug-1", key: "on", value: true }]);
    assert.strictEqual(h.status().mode, "solar");
    assert.match(h.status().status_text, /Kitchen plug started — solar surplus/);
    assert.strictEqual(h.status().running, "Kitchen plug");
    assert.match(h.subtitle(), /Kitchen plug on solar/);
    plugin.stop();
  });

  test("waits when there is not enough surplus", () => {
    const h = boot(BASE, [plug(), solar(200)]);
    assert.deepStrictEqual(h.commands, []);
    assert.strictEqual(h.status().mode, "idle");
    assert.match(h.status().status_text, /Waiting for solar surplus or cheap hours/);
    assert.match(h.status().details, /needs about 1300 W surplus/);
    plugin.stop();
  });

  test("uses live inverter production when available", () => {
    const pv = {
      id: "solarman-1",
      name: "Solar",
      type: "sensor",
      capabilities: ["pv_power"],
      metadata: { virtual: true, kind: "intelligence" },
      state: { pv_power: 2600 },
    };
    const h = boot(BASE, [plug(), pv]);
    assert.deepStrictEqual(h.commands, [{ id: "plug-1", key: "on", value: true }]);
    assert.strictEqual(h.status().solar_now, 2600);
    plugin.stop();
  });
});

describe("cheap-hours scheduling", () => {
  test("starts a load during the cheap window without solar", () => {
    const at = Date.UTC(2026, 11, 20, 23, 30, 0) / 1000;
    const h = boot(BASE, [plug()], at);
    assert.deepStrictEqual(h.commands, [{ id: "plug-1", key: "on", value: true }]);
    assert.strictEqual(h.status().mode, "cheap");
    assert.strictEqual(h.status().tariff, "cheap");
    assert.match(h.status().status_text, /cheap hours/);
    plugin.stop();
  });

  test("handles a cheap window crossing midnight", () => {
    const at = Date.UTC(2026, 11, 21, 2, 0, 0) / 1000;
    const h = boot(BASE, [plug()], at);
    assert.strictEqual(h.status().tariff, "cheap");
    assert.deepStrictEqual(h.commands, [{ id: "plug-1", key: "on", value: true }]);
    plugin.stop();
  });
});

describe("run completion and daily limit", () => {
  test("switches the load off after the run time and records savings", () => {
    const h = boot();
    plugin.__setNow(() => (T0 + 60 + 61 * 60) * 1000);
    plugin.__tick();
    assert.deepStrictEqual(h.commands, [
      { id: "plug-1", key: "on", value: true },
      { id: "plug-1", key: "on", value: false },
    ]);
    assert.strictEqual(h.status().mode, "idle");
    assert.match(h.status().status_text, /Kitchen plug finished its run/);
    assert.strictEqual(h.status().saved_today, 1.2);
    assert.equal(h.status().running, "");
    plugin.stop();
  });

  test("does not start the same load twice in one day", () => {
    const h = boot();
    plugin.__setNow(() => (T0 + 60 + 61 * 60) * 1000);
    plugin.__tick();
    plugin.__setNow(() => (T0 + 60 + 120 * 60) * 1000);
    plugin.__tick();
    assert.strictEqual(h.commandsTo("plug-1").length, 2);
    assert.match(h.status().details, /already ran today/);
    plugin.stop();
  });
});

describe("manual override and declared capabilities", () => {
  test("respects a hand change and leaves the load alone", () => {
    const h = boot(BASE, [plug({ state: { on: false, power: 0 } }), solar(1500)]);
    assert.strictEqual(h.commandsTo("plug-1").length, 1);
    h.emit({
      deviceId: "plug-1",
      state: { on: false, power: 0 },
    });
    plugin.__tick();
    assert.equal(h.commandsTo("plug-1").length, 1);
    assert.strictEqual(h.status().mode, "manual");
    assert.match(h.status().details, /left alone after a hand change/);
    plugin.stop();
  });

  test("skips a device that does not declare an on control", () => {
    const sensor = {
      id: "plug-1",
      name: "Odd sensor",
      type: "outlet",
      capabilities: ["temperature"],
      state: { temperature: 21 },
    };
    const h = boot(BASE, [sensor, solar(1500)]);
    assert.deepStrictEqual(h.commands, []);
    assert.match(h.status().details, /does not declare an on control/);
    plugin.stop();
  });

  test("honours maximum concurrent loads", () => {
    const second = plug({ id: "plug-2", name: "Laundry plug", room: "Utility" });
    const config = { ...BASE, loads: ["plug-1", "plug-2"], max_concurrent_loads: 1 };
    const h = boot(config, [plug(), second, solar(1500)]);
    assert.deepStrictEqual(h.commands, [{ id: "plug-1", key: "on", value: true }]);
    assert.match(h.status().details, /Laundry plug: waiting for another load to finish/);
    plugin.stop();
  });
});

describe("actions and persistence", () => {
  test("discover offers switches and outlets, not lights", () => {
    const light = {
      id: "lamp-1",
      name: "Lamp",
      type: "light",
      room: "Living room",
      capabilities: ["on"],
      state: { on: false },
    };
    const h = boot(BASE, [plug(), light]);
    const result = h.action("discover");
    assert.deepStrictEqual(result.candidates, [
      { value: "plug-1", label: "Kitchen · Kitchen plug" },
    ]);
    plugin.stop();
  });

  test("testConfig reports readiness", () => {
    const h = boot();
    const result = h.action("testConfig");
    assert.strictEqual(result.ok, true);
    assert.match(result.message, /1 load\(s\) ready/);
    plugin.stop();
  });

  test("persists the master switch across restarts", () => {
    const h = boot();
    h.command(STATUS_ID, "on", false);
    assert.strictEqual(h.status().on, false);
    assert.strictEqual(h.status().mode, "paused");
    const dir = process.env.DOIMUS_DATA;
    const saved = JSON.parse(fs.readFileSync(path.join(dir, "doimus-energy-optimizer.json"), "utf8"));
    assert.deepStrictEqual(saved, { enabled: false });
    plugin.stop();
    plugin.__setNow(() => (T0 + 60) * 1000);
    const h2 = harness(BASE, [plug(), solar(1500)]);
    plugin.start(BASE, h2.api);
    assert.strictEqual(h2.status().on, false);
    assert.deepStrictEqual(h2.commands, []);
    plugin.stop();
  });
});

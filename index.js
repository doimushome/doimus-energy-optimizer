"use strict";

const fs = require("node:fs");
const path = require("node:path");

// doimus-energy-optimizer — local flexible-load intelligence. It switches the
// user-selected plugs and appliances on while solar surplus covers their draw
// or during the cheap tariff window, and switches them off after a configured
// run. It only ever commands loads the user selected, on keys they declare.

const STATUS_ID = "doimus-energy-optimizer";
const SOLAR_ID = "weather-core-solar";
const DATA_FILE = "doimus-energy-optimizer.json";
const LOAD_TYPES = new Set(["switch", "outlet", "appliance", "water_heater", "car_charger"]);

const STATUS_UI = {
  sections: [
    {
      rows: [
        { type: "value", key: "status_text", label: "Status" },
        { type: "value", key: "mode", label: "Mode" },
        { type: "value", key: "solar_now", label: "Solar now", unit: "W" },
        { type: "value", key: "surplus", label: "Surplus", unit: "W" },
        { type: "value", key: "tariff", label: "Tariff now" },
        { type: "value", key: "running", label: "Running" },
        { type: "value", key: "saved_today", label: "Saved today", unit: "kWh" },
        { type: "value", key: "next_window", label: "Next window" },
        { type: "value", key: "details", label: "Details", format: "long_text" },
      ],
    },
  ],
};

let state = null;
let clockOverride = null;

function nowMs() {
  return clockOverride ? clockOverride() : Date.now();
}

function log(level, message) {
  if (state && state.api && typeof state.api.log === "function") {
    state.api.log(level, `[Energy Optimizer] ${message}`);
  }
}

function dataFile() {
  const dir = process.env.DOIMUS_DATA || path.join(process.env.HOME || ".", ".doimus");
  return path.join(dir, DATA_FILE);
}

function readEnabled() {
  try {
    const saved = JSON.parse(fs.readFileSync(dataFile(), "utf8"));
    return typeof saved.enabled === "boolean" ? saved.enabled : true;
  } catch {
    return true;
  }
}

function writeEnabled(enabled) {
  const file = dataFile();
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ enabled }), { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (error) {
    log("warn", `could not persist the master switch: ${error.message}`);
  }
}

function num(value, fallback) {
  if (value === "" || value === null || value === undefined) return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function clamp(n, lo, hi) {
  return Math.min(hi, Math.max(lo, n));
}

function round(n, places) {
  const factor = 10 ** places;
  return Math.round(n * factor) / factor;
}

function truthyOn(value) {
  return value === true || value === 1 || value === "1" || value === "true";
}

function parseCheapWindows(text) {
  return String(text || "")
    .split(",")
    .map((segment) => segment.trim())
    .filter(Boolean)
    .map((segment) => {
      const match = /^(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})$/.exec(segment);
      if (!match) return null;
      const [sh, sm, eh, em] = [1, 2, 3, 4].map((i) => Number(match[i]));
      if (sh > 23 || eh > 23 || sm > 59 || em > 59) return null;
      return { start: sh * 60 + sm, end: eh * 60 + em };
    })
    .filter(Boolean);
}

function readConfig(raw) {
  const cfg = raw && typeof raw === "object" ? raw : {};
  const defaultTz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const loads = Array.isArray(cfg.loads)
    ? [...new Set(cfg.loads.map((v) => String(v).trim()).filter(Boolean))]
    : [];
  const cheapWindows = parseCheapWindows(cfg.cheap_hours || "22:00-06:00");
  return {
    loads,
    pvKwp: clamp(num(cfg.pv_kwp, 3), 0.1, 100),
    cheapWindows,
    cheapHoursText: cfg.cheap_hours || "22:00-06:00",
    pricePerKwh: Math.max(0, num(cfg.price_per_kwh, 0.25)),
    cheapPrice: Math.max(0, num(cfg.cheap_price_per_kwh, 0.12)),
    houseLoadW: clamp(num(cfg.house_load_w, 300), 0, 10000),
    loadW: clamp(num(cfg.load_w, 1200), 0, 20000),
    marginW: 100,
    maxConcurrent: clamp(Math.round(num(cfg.max_concurrent_loads, 1)), 1, 10),
    runMs: clamp(num(cfg.run_minutes, 120), 1, 1440) * 60000,
    runsPerDay: clamp(Math.round(num(cfg.runs_per_day, 1)), 1, 10),
    overrideMs: clamp(num(cfg.override_minutes, 30), 0, 480) * 60000,
    intervalMs: clamp(num(cfg.interval_seconds, 60), 15, 3600) * 1000,
    timezone: String(cfg.timezone || "").trim() || defaultTz,
  };
}

function localParts(now, timezone) {
  try {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: timezone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).formatToParts(new Date(now));
    const pick = (type) => parts.find((p) => p.type === type).value;
    const hour = Number(pick("hour")) % 24;
    return {
      date: `${pick("year")}-${pick("month")}-${pick("day")}`,
      minutes: hour * 60 + Number(pick("minute")),
    };
  } catch {
    const d = new Date(now);
    return {
      date: `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`,
      minutes: d.getHours() * 60 + d.getMinutes(),
    };
  }
}

function clockText(minutes) {
  const h = Math.floor(minutes / 60) % 24;
  const m = minutes % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

function inCheapWindow(now, windows, timezone) {
  if (!windows.length) return null;
  const { minutes } = localParts(now, timezone);
  return windows.find((w) =>
    w.start === w.end
      ? minutes === w.start
      : w.start < w.end
        ? minutes >= w.start && minutes < w.end
        : minutes >= w.start || minutes < w.end) || null;
}

function windowsText(windows) {
  if (!windows.length) return "not set";
  return windows.map((w) => `${clockText(w.start)}–${clockText(w.end)}`).join(", ");
}

function noteMirror(current, device) {
  const id = device && (device.id || device.deviceId);
  if (!id || id === STATUS_ID) return null;
  let entry = current.mirror.get(id);
  if (!entry) {
    entry = { id, name: "", type: "", room: "", capabilities: [], state: {}, virtual: false, kind: "" };
    current.mirror.set(id, entry);
  }
  if (device.name !== undefined) entry.name = String(device.name);
  if (device.type !== undefined) entry.type = String(device.type);
  if (typeof device.room === "string") entry.room = device.room.trim();
  if (device.metadata && device.metadata.virtual !== undefined) entry.virtual = Boolean(device.metadata.virtual);
  if (device.metadata && device.metadata.kind !== undefined) entry.kind = String(device.metadata.kind);
  if (Array.isArray(device.capabilities)) entry.capabilities = device.capabilities.slice();
  if (device.state && typeof device.state === "object") {
    for (const [key, value] of Object.entries(device.state)) {
      if (value !== null && value !== undefined) entry.state[key] = value;
    }
  }
  return entry;
}

function solarSlots(current) {
  const solar = current.mirror.get(SOLAR_ID);
  if (!solar || !Array.isArray(solar.state.solar_hourly)) return [];
  return solar.state.solar_hourly
    .filter((slot) => slot && typeof slot.epoch === "number" && Number.isFinite(slot.wh_per_kwp))
    .sort((a, b) => a.epoch - b.epoch);
}

function currentSlot(slots, nowSec) {
  return slots.find((slot) => slot.epoch <= nowSec && nowSec < slot.epoch + 3600) || null;
}

function forecastW(slot, cfg) {
  return slot ? Math.max(0, slot.wh_per_kwp * cfg.pvKwp) : 0;
}

function livePv(current) {
  const cards = [];
  const meters = [];
  for (const entry of current.mirror.values()) {
    if (entry.id === STATUS_ID) continue;
    const value = num(entry.state.pv_power, null);
    if (value === null || value < 0) continue;
    if (entry.kind === "intelligence") cards.push(value);
    else if (!entry.virtual) meters.push(value);
  }
  if (cards.length) return cards.reduce((total, v) => total + v, 0);
  if (meters.length) return Math.max(...meters);
  return null;
}

function livePlant(current) {
  for (const entry of current.mirror.values()) {
    if (entry.id === STATUS_ID) continue;
    if (entry.state.grid_power !== undefined || entry.state.load_power !== undefined) {
      return {
        loadW: num(entry.state.load_power, null),
        gridW: num(entry.state.grid_power, null),
        batterySoc: num(entry.state.battery_soc, null),
      };
    }
  }
  return null;
}

function labelFor(entry) {
  return (entry && (entry.name || entry.id)) || "";
}

function controllable(entry) {
  return Boolean(entry) && !entry.virtual && entry.capabilities.includes("on");
}

function loadCandidates(current) {
  return [...current.mirror.values()]
    .filter((entry) => entry.id !== STATUS_ID && controllable(entry) && LOAD_TYPES.has(entry.type))
    .map((entry) => ({
      value: entry.id,
      label: [entry.room, labelFor(entry)].filter(Boolean).join(" · "),
    }))
    .sort((a, b) => a.label.localeCompare(b.label));
}

function refreshObservedWatts(current) {
  for (const id of current.cfg.loads) {
    const entry = current.mirror.get(id);
    if (!entry) continue;
    if (truthyOn(entry.state.on)) {
      const draw = num(entry.state.power, null);
      if (draw !== null && draw > 20) current.onWatts.set(id, draw);
    }
  }
}

function nextSolarWindow(current, slots, nowSec, neededW) {
  for (const slot of slots) {
    if (slot.epoch + 3600 <= nowSec) continue;
    const surplus = forecastW(slot, current.cfg) - current.cfg.houseLoadW;
    if (surplus >= neededW) {
      const time = typeof slot.time === "string" && slot.time.length >= 16 ? slot.time.slice(11, 16) : "";
      return time || "soon";
    }
  }
  return "";
}

function nextCheapStart(now, cfg) {
  if (!cfg.cheapWindows.length) return "";
  if (inCheapWindow(now, cfg.cheapWindows, cfg.timezone)) return "now";
  const { minutes } = localParts(now, cfg.timezone);
  let best = null;
  for (const window of cfg.cheapWindows) {
    const delta = (window.start - minutes + 1440) % 1440;
    if (best === null || delta < best.delta) best = { delta, start: window.start };
  }
  return best ? clockText(best.start) : "";
}

function runRecord(current, id, today) {
  const record = current.runs.get(id);
  return record && record.date === today ? record.count : 0;
}

function startLoad(current, entry, now, today) {
  const id = entry.id;
  current.api.setDeviceValue(id, "on", true);
  entry.state.on = true;
  current.lastIssued.set(id, { value: true, at: now });
  current.owned.set(id, { startedAt: now, opportunity: current.opportunity });
  const count = runRecord(current, id, today) + 1;
  current.runs.set(id, { date: today, count });
  log("info", `${labelFor(entry)}: switched on (${current.opportunity})`);
}

function stopLoad(current, entry, now, today) {
  const id = entry.id;
  current.api.setDeviceValue(id, "on", false);
  entry.state.on = false;
  current.lastIssued.set(id, { value: false, at: now });
  const owned = current.owned.get(id);
  current.owned.delete(id);
  const watts = current.onWatts.get(id) || current.cfg.loadW;
  const kwh = (watts * current.cfg.runMs) / 3600000000;
  const opportunity = owned && owned.opportunity ? owned.opportunity : current.opportunity;
  const saved = opportunity === "cheap"
    ? kwh * Math.max(0, current.cfg.pricePerKwh - current.cfg.cheapPrice)
    : kwh * current.cfg.pricePerKwh;
  const day = current.savedByDay.get(today) || { kwh: 0, saved: 0 };
  day.kwh += kwh;
  day.saved += saved;
  current.savedByDay.set(today, day);
  log("info", `${labelFor(entry)}: finished its run (${round(kwh, 2)} kWh)`);
  return { watts, kwh, saved, elapsedMs: owned ? now - owned.startedAt : current.cfg.runMs };
}

function evaluate(current) {
  if (!current || current.stopped) return;
  const now = Number(current.now());
  const nowSec = Math.floor(now / 1000);
  const cfg = current.cfg;
  const { date: today } = localParts(now, cfg.timezone);
  refreshObservedWatts(current);

  const slots = solarSlots(current);
  const slot = currentSlot(slots, nowSec);
  const pv = livePv(current);
  const forecastNowW = slot ? forecastW(slot, cfg) : null;
  const solarNowW = pv !== null ? pv : forecastNowW;
  const cheapWindow = inCheapWindow(now, cfg.cheapWindows, cfg.timezone);
  const cheap = Boolean(cheapWindow);
  const tariffNow = cheap ? cfg.cheapPrice : cfg.pricePerKwh;
  const plant = livePlant(current);

  const statuses = [];
  let startedName = "";
  let finishedName = "";
  let activeCount = 0;
  let activeWatts = 0;
  const entries = cfg.loads.map((id) => ({ id, entry: current.mirror.get(id) }));

  for (const { id, entry } of entries) {
    if (entry && controllable(entry) && truthyOn(entry.state.on)) {
      activeCount++;
      activeWatts += current.onWatts.get(id) || cfg.loadW;
    }
  }

  if (!current.enabled) {
    for (const { id } of entries) statuses.push({ id, entry: current.mirror.get(id), state: "paused", note: "planning paused" });
  } else if (!cfg.loads.length) {
    statuses.push({ id: "", entry: null, state: "no_loads", note: "no flexible loads selected" });
  } else {
    for (const { id, entry } of entries) {
      if (!entry) {
        statuses.push({ id, entry: null, state: "missing", note: "waiting for the hub's device list" });
        continue;
      }
      if (!controllable(entry)) {
        statuses.push({ id, entry, state: "unsupported", note: "does not declare an on control" });
        continue;
      }
      const running = truthyOn(entry.state.on);
      const watt = current.onWatts.get(id) || cfg.loadW;
      const overrideUntil = current.overrides.get(id) || 0;
      if (overrideUntil > now) {
        statuses.push({ id, entry, state: "manual", note: "left alone after a hand change" });
        continue;
      }
      const owned = current.owned.get(id);
      if (running) {
        if (owned && now - owned.startedAt >= cfg.runMs) {
          const result = stopLoad(current, entry, now, today);
          activeCount = Math.max(0, activeCount - 1);
          activeWatts = Math.max(0, activeWatts - result.watts);
          finishedName = labelFor(entry);
          statuses.push({ id, entry, state: "finished", note: `ran ${Math.round(result.elapsedMs / 60000)} min, ~${round(result.kwh, 2)} kWh` });
          continue;
        }
        statuses.push({ id, entry, state: "running", note: owned ? "switched on by the optimizer" : "already on" });
        continue;
      }
      if (runRecord(current, id, today) >= cfg.runsPerDay) {
        statuses.push({ id, entry, state: "done", note: "already ran today" });
        continue;
      }
      if (activeCount >= cfg.maxConcurrent) {
        statuses.push({ id, entry, state: "queued", note: "waiting for another load to finish" });
        continue;
      }
      const surplus = solarNowW === null ? null : solarNowW - cfg.houseLoadW - activeWatts;
      const solarOk = solarNowW !== null && solarNowW > 0 && surplus >= watt + cfg.marginW;
      if (!solarOk && !cheap) {
        const need = Math.round(watt + cfg.marginW);
        const what = solarNowW === null
          ? "waiting for solar data or cheap hours"
          : `needs about ${need} W surplus (${Math.max(0, Math.round(surplus))} W free)`;
        statuses.push({ id, entry, state: "waiting", note: what });
        continue;
      }
      current.opportunity = cheap ? "cheap" : "solar";
      startLoad(current, entry, now, today);
      activeCount++;
      activeWatts += watt;
      startedName = labelFor(entry);
      statuses.push({ id, entry, state: "started", note: cheap ? "started on cheap hours" : "started on solar surplus" });
    }
  }

  const runningNames = entries
    .filter(({ entry }) => entry && controllable(entry) && truthyOn(entry.state.on))
    .map(({ entry }) => labelFor(entry));
  const savedDay = current.savedByDay.get(today) || { kwh: 0, saved: 0 };

  let mode = "idle";
  let statusText = "Waiting for solar surplus or cheap hours";
  if (!current.enabled) {
    mode = "paused";
    statusText = "Optimizer paused";
  } else if (!cfg.loads.length) {
    mode = "no_loads";
    statusText = "No flexible loads selected";
  } else if (startedName) {
    mode = cheap ? "cheap" : "solar";
    statusText = `${startedName} started — ${cheap ? "cheap hours" : "solar surplus"}`;
  } else if (finishedName) {
    mode = "idle";
    statusText = `${finishedName} finished its run`;
  } else if (runningNames.length) {
    mode = cheap ? "cheap" : solarNowW !== null && solarNowW > 0 ? "solar" : "running";
    statusText = `Running ${runningNames.join(", ")}`;
  } else if (statuses.some((s) => s.state === "manual")) {
    mode = "manual";
    statusText = "Paused — changed by hand";
  } else if (statuses.every((s) => s.state === "done")) {
    mode = "done";
    statusText = "Done for today — all loads ran";
  } else if (statuses.some((s) => s.state === "waiting" || s.state === "queued")) {
    mode = "idle";
    statusText = cheap ? "Waiting for the cheap window" : "Waiting for solar surplus or cheap hours";
  } else if (statuses.some((s) => s.state === "unsupported" || s.state === "missing")) {
    mode = "waiting";
    statusText = "Waiting for the selected loads to appear";
  }

  const surplusNow = solarNowW === null ? "" : round(solarNowW - cfg.houseLoadW - activeWatts, 0);
  const nextCheap = nextCheapStart(now, cfg);
  const pending = entries.find(({ id, entry }) => entry && controllable(entry) && !truthyOn(entry.state.on) && runRecord(current, id, today) < cfg.runsPerDay);
  const neededW = pending ? (current.onWatts.get(pending.id) || cfg.loadW) + cfg.marginW : cfg.loadW + cfg.marginW;
  const nextSolar = nextSolarWindow(current, slots, nowSec, neededW);
  const windows = [];
  if (nextSolar) windows.push(`solar ${nextSolar}`);
  if (nextCheap && !cheap) windows.push(`cheap ${nextCheap}`);
  if (cheap) windows.push("cheap now");
  const nextWindow = windows.join(" · ") || "—";

  const details = detailsFor(current, {
    statuses,
    solarNowW,
    forecastNowW,
    pv,
    surplus: surplusNow,
    cheap,
    cheapWindow,
    tariffNow,
    plant,
    savedDay,
    activeWatts,
  });

  const subtitle = subtitleFor(current, {
    enabled: current.enabled,
    mode,
    statusText,
    runningNames,
    cfg,
  });

  const patch = {
    on: current.enabled,
    status_text: statusText,
    mode,
    solar_now: solarNowW === null ? "" : round(solarNowW, 0),
    forecast_solar_w: forecastNowW === null ? "" : round(forecastNowW, 0),
    surplus: surplusNow,
    tariff: cheap ? "cheap" : "normal",
    price_now: round(tariffNow, 3),
    running: runningNames.join(", "),
    saved_today: round(savedDay.kwh, 2),
    saved_today_cost: round(savedDay.saved, 2),
    next_window: nextWindow,
    details,
  };
  current.api.updateDeviceState(STATUS_ID, patch);
  if (subtitle !== current.subtitle) {
    current.subtitle = subtitle;
    current.api.registerDevice(statusDevice(patch, subtitle));
  }
}

function subtitleFor(current, view) {
  if (!view.enabled) return "Paused — load planning is off";
  if (!view.cfg.loads.length) return "Choose the loads to schedule in the plugin settings";
  if (view.runningNames.length) {
    const names = view.runningNames.join(", ");
    return view.mode === "cheap" ? `${names} on cheap hours` : `${names} on solar`;
  }
  return view.statusText;
}

function detailsFor(current, view) {
  const lines = [];
  const cfg = current.cfg;
  if (view.solarNowW === null && view.forecastNowW === null) {
    lines.push("Solar: no live production and no forecast yet (set the hub location and enable Weather).");
  } else {
    const parts = [];
    if (view.pv !== null) parts.push(`${Math.round(view.pv)} W live`);
    if (view.forecastNowW !== null) parts.push(`${Math.round(view.forecastNowW)} W forecast`);
    const surplus = view.surplus === "" ? "—" : `${view.surplus} W`;
    lines.push(`Solar: ${parts.join(", ")}; home uses ${cfg.houseLoadW} W${view.activeWatts ? ` + ${Math.round(view.activeWatts)} W loads` : ""} → surplus ${surplus}`);
  }
  if (view.plant) {
    const bits = [];
    if (view.plant.loadW !== null) bits.push(`house ${Math.round(view.plant.loadW)} W`);
    if (view.plant.gridW !== null) bits.push(`grid ${view.plant.gridW > 0 ? `${Math.round(view.plant.gridW)} W import` : `${Math.round(Math.abs(view.plant.gridW))} W export`}`);
    if (view.plant.batterySoc !== null) bits.push(`battery ${Math.round(view.plant.batterySoc)}%`);
    if (bits.length) lines.push(`Inverter: ${bits.join(", ")}`);
  }
  lines.push(view.cheap
    ? `Tariff: cheap window until ${clockText(view.cheapWindow.end)} (${cfg.cheapPrice}/kWh)`
    : `Tariff: normal ${cfg.pricePerKwh}/kWh — cheap hours ${windowsText(cfg.cheapWindows)}`);
  for (const status of view.statuses) {
    const name = status.entry ? labelFor(status.entry) : status.id || "No loads";
    lines.push(`${name}: ${status.note}`);
  }
  const savedDay = view.savedDay;
  if (savedDay.kwh > 0) {
    lines.push(`Saved today: ${round(savedDay.kwh, 2)} kWh (about ${round(savedDay.saved, 2)} at your normal price)`);
  }
  return lines.join("\n");
}

function statusDevice(statePatch, subtitle) {
  return {
    id: STATUS_ID,
    name: "Energy Optimizer",
    type: "sensor",
    capabilities: ["on"],
    state: statePatch,
    metadata: {
      virtual: true,
      kind: "intelligence",
      icon: "energy",
      subtitle,
      ui: STATUS_UI,
    },
  };
}

function initialState() {
  return {
    on: true,
    status_text: "Waiting for solar surplus or cheap hours",
    mode: "idle",
    solar_now: "",
    forecast_solar_w: "",
    surplus: "",
    tariff: "normal",
    price_now: 0.25,
    running: "",
    saved_today: 0,
    saved_today_cost: 0,
    next_window: "—",
    details: "No solar or tariff data yet.",
  };
}

function start(config, api) {
  stop();
  const runtime = (typeof api.getConfig === "function" && api.getConfig()) || config;
  const cfg = readConfig(runtime);
  state = {
    api,
    cfg,
    mirror: new Map(),
    overrides: new Map(),
    lastIssued: new Map(),
    owned: new Map(),
    onWatts: new Map(),
    runs: new Map(),
    savedByDay: new Map(),
    opportunity: "solar",
    enabled: readEnabled(),
    subtitle: null,
    timer: null,
    disposers: [],
    stopped: false,
    now: nowMs,
  };

  const patch = { ...initialState(), on: state.enabled };
  state.api.registerDevice(statusDevice(
    patch,
    state.enabled ? "Waiting for the hub's device list" : "Paused — load planning is off",
  ));

  state.disposers.push(
    api.onCommand((id, key, value) => {
      const current = state;
      if (!current || current.stopped || id !== STATUS_ID || key !== "on") return;
      current.enabled = Boolean(value);
      writeEnabled(current.enabled);
      evaluate(current);
      log("info", current.enabled ? "Optimizer enabled from the app" : "Optimizer paused from the app");
    }),
  );

  state.disposers.push(
    api.onAction((action) => {
      const current = state;
      if (action === "discover") {
        if (!current) return { candidates: [], message: "Plugin is not running." };
        const candidates = loadCandidates(current);
        return candidates.length
          ? { candidates }
          : { candidates: [], message: "No switches or plugs on the hub yet." };
      }
      if (action !== "testConfig") throw new Error(`unknown action: ${action}`);
      if (!current) return { ok: false, message: "Plugin is not running." };
      if (!current.cfg.loads.length) {
        return { ok: false, message: "Choose the flexible loads to control first." };
      }
      const now = Number(current.now());
      const slots = solarSlots(current);
      const slot = currentSlot(slots, Math.floor(now / 1000));
      const pv = livePv(current);
      const solarNow = pv !== null ? pv : slot ? forecastW(slot, current.cfg) : null;
      const cheap = Boolean(inCheapWindow(now, current.cfg.cheapWindows, current.cfg.timezone));
      const controllableCount = current.cfg.loads.filter((id) => controllable(current.mirror.get(id))).length;
      if (!controllableCount) {
        return { ok: false, message: `None of the ${current.cfg.loads.length} selected load(s) is available yet.` };
      }
      const solarText = solarNow === null ? "no solar data" : `${Math.round(solarNow)} W solar`;
      return {
        ok: true,
        message: `${controllableCount} load(s) ready, ${solarText}, ${cheap ? "cheap hours now" : "normal tariff now"}.`,
      };
    }),
  );

  state.disposers.push(
    api.onDeviceSnapshot((devices) => {
      const current = state;
      if (!current || current.stopped) return;
      current.mirror.clear();
      for (const device of Array.isArray(devices) ? devices : []) noteMirror(current, device);
      log("info", `Mirrored ${current.mirror.size} devices from the hub snapshot`);
      evaluate(current);
    }),
  );

  state.disposers.push(
    api.onDeviceEvent((event) => {
      const current = state;
      if (!current || current.stopped || !event || !event.deviceId) return;
      const id = String(event.deviceId);
      const before = current.mirror.get(id);
      const previousOn = before && before.state ? before.state.on : undefined;
      const entry = noteMirror(current, event);
      if (!entry) return;
      if (current.cfg.loads.includes(id) && event.state && "on" in event.state) {
        const incoming = truthyOn(event.state.on);
        const prior = previousOn === undefined ? undefined : truthyOn(previousOn);
        const issued = current.lastIssued.get(id);
        const now = Number(current.now());
        const echo = issued && issued.value === incoming;
        if (prior !== undefined && incoming !== prior && !echo) {
          current.overrides.set(id, now + current.cfg.overrideMs);
          current.owned.delete(id);
          log("info", `${labelFor(entry)}: switched by hand — leaving it alone`);
        }
      }
      if (id === SOLAR_ID || current.cfg.loads.includes(id) ||
        entry.state.pv_power !== undefined || entry.state.solar_hourly !== undefined) {
        evaluate(current);
      }
    }),
  );

  api.subscribeDeviceEvents();
  state.timer = setInterval(() => evaluate(state), cfg.intervalMs);
  state.timer.unref();
}

function setConfig(config) {
  const api = state && state.api;
  if (!api) return;
  stop();
  start(config, api);
}

function stop() {
  if (!state) return;
  const current = state;
  current.stopped = true;
  if (current.timer) clearInterval(current.timer);
  current.timer = null;
  while (current.disposers.length) current.disposers.pop()();
  if (state === current) state = null;
}

function __tick() {
  evaluate(state);
}
function __setNow(fn) {
  clockOverride = fn || null;
}
function __status() {
  if (!state) return null;
  return { mirrored: state.mirror.size, enabled: state.enabled };
}

module.exports = { start, setConfig, stop, __tick, __setNow, __status };

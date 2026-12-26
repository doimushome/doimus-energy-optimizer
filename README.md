# doimus-energy-optimizer

A local Doimus **intelligence** that schedules the plugs and appliances you
choose: it switches them on while solar surplus covers their draw or during
your cheap tariff hours, and switches them off after a configured run. It owns
no hardware, account or cloud of its own.

## What it does

- **Solar first.** Reads the hub's solar forecast (`weather-core-solar`) scaled
  by your installed array size, and live production from Enphase or Solarman
  when present. A load starts when
  `solar − household load − running loads ≥ load draw + margin`.
- **Cheap hours otherwise.** Outside solar, a selected load can run during the
  cheap window (default `22:00–06:00`, several windows comma-separated).
- **One run per load per day by default.** A load started by the optimizer is
  switched off after **Run time once started** (120 min by default). It is not
  started again until the next day, or until **Runs per day per load** allows.
- **Manual changes win.** A load switched by hand is left alone for the
  override period and its echo of our own command is not mistaken for a change.
- **Only what you selected, only declared keys.** It commands a device only if
  it is in **Flexible loads** and declares `on`. It never turns off a load
  someone else switched on and never touches devices you did not list.
- **One plain-language card.** Shows what is running and why, solar now and
  forecast, the tariff, the next solar or cheap window, estimated kWh saved
  today, and a per-load breakdown.

## Setup

1. Install the plugin with `devices:read`, `devices:write`, `devices:virtual`
   and `notifications`.
2. Open **Configure → Flexible loads** and tap **Scan** to pick your plugs and
   appliances (washing machine, dishwasher, water heater booster…).
3. Set **Solar array size** if you have solar, and your **Cheap hours** and
   prices. Everything else has a sane default under Advanced.
4. Open **Intelligence → Energy Optimizer** and leave the card switch on.

## Configuration

| Setting | Default | Meaning |
|---|---|---|
| Flexible loads | none | Device ids the optimizer may switch on. |
| Solar array size (kWp) | 3 | Turns the forecast into expected watts. |
| Cheap hours | 22:00-06:00 | Local cheap-tariff window(s). |
| Normal / cheap price per kWh | 0.25 / 0.12 | Used for the savings estimate. |
| Max loads at once | 1 | How many selected loads may run together. |
| Run time once started | 120 min | How long a started load runs before being switched off. |
| Runs per day per load | 1 | Cap on starts per load per day. |
| Send notifications | on | Push when a load starts and when it finishes its run. |
| Respect hand changes | 30 min | Pause after a manual switch. |
| Household load / default draw | 300 W / 1200 W | Advanced solar budget values. |
| Check interval | 60 s | How often the plan is evaluated. |
| Timezone | hub's timezone | IANA zone used for the cheap-hour window. |

## Limits

- A load is assumed to finish at **Run time once started**. The optimizer does
  not detect the end of an appliance cycle — set the run time to cover your
  longest cycle.
- Solar start decisions use live production when an inverter is present,
  otherwise the hourly forecast. Clouds can change more quickly than the
  forecast.
- Ownership and daily counters live in memory: a plugin restart forgets what
  ran today and which loads it started, though the master switch and config
  survive.
- Two intelligences must not command the same device. Only list a load you have
  not given to another intelligence (for example Charge Planner's charger).

## Development

```bash
npm test
node --check index.js
```

## License

MIT — see [LICENSE.md](LICENSE.md).

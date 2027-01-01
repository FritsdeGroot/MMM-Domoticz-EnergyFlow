# MMM-Domoticz-EnergyFlow

A [MagicMirror²](https://magicmirror.builders) module that draws an animated energy flow between **solar**, **grid**, **battery** and **house**, styled for a mirror (black background, coloured lines, moving dashes). Below the map it shows today's gas and water. Optionally it adds a **price tag** with the current electricity price and a line with **today's costs**.

By default the module reads its configuration **from the Domoticz Energy Dashboard**, so you don't have to enter any device idx: whatever you assigned under *Setup → Settings → Energy Dashboard* is what the mirror shows. Roles that are set to *Disabled* (no battery, no solar) are hidden.

Alternatively it can read one retained JSON message from MQTT (e.g. published by Node-RED), if you want live values from another source.

*Nederlands: zie onderaan.*

![MMM-Domoticz-EnergyFlow: battery discharging to the house in the evening](screenshot.png)

## Requirements

- MagicMirror² with Node.js 18 or newer
- Domoticz with the Energy Dashboard configured (tested with 2026.4)
- A Domoticz user with **Viewer** rights (recommended), or a MagicMirror host in Domoticz' trusted networks

## Installation

```bash
cd ~/MagicMirror/modules
git clone https://github.com/FritsdeGroot/MMM-Domoticz-EnergyFlow.git
```

No `npm install` is needed for the Domoticz source. Only for the MQTT source:

```bash
cd ~/MagicMirror/modules/MMM-Domoticz-EnergyFlow && npm install --omit=dev
```

## Update

```bash
cd ~/MagicMirror/modules/MMM-Domoticz-EnergyFlow && git pull
```

Then restart MagicMirror (e.g. `pm2 restart MagicMirror`).

## Domoticz user

1. In Domoticz: *Setup → Users*, add a user (e.g. `mirror`) with rights **Viewer**. Menus and sharing can stay off; they don't affect the API.
2. Put the user in the module config. Keep `config.js` readable only for yourself (`chmod 600`).

Optional, extra restriction: with *Set Devices* you can limit the user to the Energy Dashboard devices. If you later assign another device in the Energy Dashboard, you must add it there too; the module shows *"Device … not found"* when it can't see a device.

If your Domoticz refuses basic authentication over plain HTTP, use an `https://` URL. A self-signed certificate is not accepted; use a reverse proxy with a valid certificate or the internal HTTP port with basic authentication allowed.

## Configuration

Minimal:

```js
{
  module: "MMM-Domoticz-EnergyFlow",
  position: "middle_center",
  config: {
    domoticzUrl: "http://192.168.1.10:8080",
    domoticzUser: "mirror",
    domoticzPassword: "…"
  }
},
```

| Option | Default | Description |
|---|---|---|
| `source` | auto | `"domoticz"` or `"mqtt"`. Empty: `mqtt` when `mqttServer` is set, otherwise `domoticz` |
| `domoticzUrl` | `http://127.0.0.1:8080` | Domoticz base URL |
| `domoticzUser` / `domoticzPassword` | — | login (Viewer is enough) |
| `updateInterval` | `10` | seconds between polls (minimum 5) |
| `devices` | `{}` | override the Energy Dashboard per role, e.g. `{ solar: 83, batteryWatt: -1 }` (`-1` = don't use). Roles: `p1`, `solar`, `gas`, `water`, `batteryWatt`, `batterySoc`, `batteryIn`, `batteryOut`, and `price` (only for `showPriceTag`, see [Prices](#prices)) |
| `settingsInterval` | `3600` | seconds between re-reading the Energy Dashboard assignment (minimum 60) |
| `timeoutWarnings` | live roles | roles that show a warning when Domoticz marks the device as timed out. Default `["p1", "solar", "batteryWatt", "batterySoc"]`; `false` = never |
| `invertBattery` | `false` | set to `true` if your battery power device is positive while *discharging* |
| `waterUnit` | `"auto"` | `"L"`, `"m3"`, or `"auto"` (follows *Convert water m³ to liter* of the Energy Dashboard) |
| `width` | `440` | width of the map in px; everything scales |
| `batteryThresholdW` | — | below this battery power (W, charge or discharge) the battery counts as *idle*: no battery lines, "idle" in the battery circle; the watts still count in the house total. Useful for inverter standby consumption (e.g. Victron: `100`) |
| `animation` | `true` | moving dashes on active lines |
| `thresholdW` | `20` | lines below this value stay off |
| `staleAfter` | `120` | seconds without new data → map dimmed with a message |
| `locale` | MagicMirror language | number format, e.g. `"nl-NL"` |
| `showGas` / `showWater` | `true` | today's gas / water in the footer |
| `showWarnings` | `true` | warning line below the map (device not found, timeout, connection) |
| `showPriceTag` | `false` | price tag on the grid circle with the current electricity price; needs `devices: { price: <idx> }` (see [Prices](#prices)) |
| `showCosts` | `false` | line with today's costs of electricity, gas and water |
| `priceStaleAfter` | `5400` | seconds; an older electricity price is not shown |
| `currency` | `"EUR"` | ISO currency code |
| `icons` | solar panel / plug / home / auto | Font Awesome per node: `{ solar, grid, house, battery }`, e.g. `"fa-sun"` or a full class `"fa-solid fa-sun"`. `battery: "auto"` follows the SoC (empty … full) |
| `colors` | yellow / blue / green / purple | `{ solar, grid, battery, house }`, e.g. `{ solar: "#ffcc00" }` |
| `mqttServer`, `username`, `password`, `clientId`, `topic` | `""`, `""`, `""`, `MMM-Domoticz-EnergyFlow`, `energie/flow` | MQTT source only |

By default a warning appears when a live device (grid, solar, battery power, SoC) is in timeout in Domoticz; counters such as gas and water may be quiet for hours and are not reported (see `timeoutWarnings`).

The Energy Dashboard assignment is read at start and every `settingsInterval` (1 hour), so a change in Domoticz reaches the mirror within that time (or immediately after restarting MagicMirror).

Use one instance of the module per mirror.

The Dutch node names `zon` (solar), `net` (grid), `huis` (house) and `accu` (battery) also work in `colors` and `icons`.

### Prices

![Price tag with the current electricity price and a line with today's costs](screenshot-prices.png)

*(example values)*

Both parts are off by default and can be used separately. Available since version 2.3.0.

```js
showPriceTag: true,         // current electricity price, needs devices.price
showCosts: true,            // today's costs of electricity, gas and water
devices: { price: 430 }     // idx of a Domoticz device holding the current price per kWh
```

- **Price tag**: the value of the `price` device, e.g. a Custom Sensor filled with your dynamic tariff. This role is not part of the Energy Dashboard, so the idx is needed here. If you limited the Domoticz user with *Set Devices*, add this device there too. The tag disappears when the price is older than `priceStaleAfter` or the device is in timeout.
- **Costs**: today's costs as calculated by Domoticz (the prices under *Setup → Settings*). For a P1 meter Domoticz subtracts the return; with a price device it uses the same price for usage and return.

With the MQTT source, add `"prijs": 0.281` (price per kWh) and `"kosten": { "stroom": 3.12, "gas": 4.17, "water": 0.14 }` (today's costs) to the message.

### Sign conventions

- Grid: + = import, − = export (P1 Smart Meter: usage − return).
- Battery: + = charging, − = discharging (use `invertBattery` if yours is the other way round).
- House (live) = grid + solar − battery. House (today) = import − export + solar − battery in + battery out, the same as the Energy Dashboard.

The flow lines are split like this: solar goes to the house first, then to the battery, the rest to the grid; discharging goes to the house first, the rest to the grid; the grid supplies whatever is left.

## MQTT source

Publish a retained message, e.g. on `energie/flow`:

```json
{ "ts": 1795543241540,
  "w": { "net": 1003, "zon": 0, "accu": -53, "huis": 1056 },
  "soc": 20,
  "vandaag": { "afname": 20.397, "teruglevering": 11.081, "zon": 2.954, "accuIn": 6.12,
               "accuUit": 3.2, "huis": 9.35, "gas": 4.959, "water": 69 } }
```

The keys are Dutch: `net` = grid, `zon` = solar, `accu` = battery, `huis` = house, `vandaag` = today, `afname`/`teruglevering` = import/export, `accuIn`/`accuUit` = battery charged/discharged. `ts` in ms; `w` in W; `vandaag` in kWh, gas in m³, water in litres. Any value may be `null`. Optional: `"heeft": { "zon": false, "accu": false }` hides those nodes.

## Dutch option names

The module started as a Dutch project. The Dutch option names `breedte`, `animatie`, `drempelW`, `verouderdNa` and `kleuren` are still accepted as aliases for `width`, `animation`, `thresholdW`, `staleAfter` and `colors`.

---

## Nederlands (kort)

De module leest standaard de apparaattoewijzing van het **Energie Dashboard** in Domoticz; idx invullen is niet nodig. Maak in Domoticz een gebruiker met rechten **Kijker** en zet `domoticzUrl`, `domoticzUser` en `domoticzPassword` in de config (config.js met `chmod 600`). Rollen die op *Niet actief* staan (geen accu, geen zon) worden niet getekend. Met `devices` kun je per rol een ander idx kiezen, met `invertBattery` het teken van het accuvermogen omdraaien, met `waterUnit` liters of m³ kiezen, met `showGas`/`showWater`/`showWarnings` regels weglaten en met `icons` andere Font Awesome-iconen kiezen. Met `batteryThresholdW` (bijv. `100`) toont de accu "rust" zolang het vermogen alleen het eigen verbruik van de omvormer is. `showPriceTag` hangt een prijskaartje met de stroomprijs van nu aan het net (met `devices: { price: <idx> }`), `showCosts` toont onderin de kosten van vandaag voor stroom, gas en water zoals Domoticz die berekent. Beide staan standaard uit en werken los van elkaar.

## License

MIT

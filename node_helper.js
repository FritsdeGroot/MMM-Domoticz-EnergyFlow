/* MMM-Domoticz-EnergyFlow node_helper
 * Bron "domoticz": leest de apparaattoewijzing van het Energie Dashboard (getenergydashboarddevices)
 *                  en haalt de devices periodiek op met getdevices&rid=…
 * Bron "mqtt":     één retained JSON-bericht (zie README).
 * Naar de spiegel gaat steeds hetzelfde formaat: { data: { ts, w, soc, vandaag, heeft, prijs, kosten }, meldingen: [] }.
 */
const NodeHelper = require("node_helper");

// Rollen van het Energie Dashboard → sleutel in ESettings
const ROLLEN = {
	p1: "idP1",
	solar: "idSolar",
	gas: "idGas",
	water: "idWater",
	batteryWatt: "idBatteryWatt",
	batterySoc: "idBatterySoc",
	batteryIn: "idBatteryEnergyIn",
	batteryOut: "idBatteryEnergyOut"
};
// Rollen buiten het Energie Dashboard: alleen via devices in de config
const EXTRA_ROLLEN = ["price"];
// Standaard alleen live devices: tellers (gas, water, accu in/uit) mogen lang stil zijn
const LIVE_ROLLEN = ["p1", "solar", "batteryWatt", "batterySoc"];

// ---------- waarden uit Domoticz-teksten ("156 Watt", "2.954 kWh", "0.069 m3", "20.00%") ----------
function getal(s) {
	if (s === null || s === undefined) return null;
	if (typeof s === "number") return s;
	const m = String(s).match(/-?\d+(?:\.\d+)?/);
	return m ? parseFloat(m[0]) : null;
}
function watt(s) {
	const n = getal(s);
	if (n === null) return null;
	return /\bkW\b/i.test(String(s)) && !/kWh/i.test(String(s)) ? n * 1000 : n;
}
function kwh(s) {
	const n = getal(s);
	if (n === null) return null;
	const t = String(s);
	if (/MWh/i.test(t)) return n * 1000;
	if (/kWh/i.test(t)) return n;
	if (/Wh/i.test(t)) return n / 1000;
	return n;
}
// bedrag uit Domoticz ("3.1200"); ontbreekt het veld, dan null
function bedrag(d) {
	return d ? getal(d.price) : null;
}
// "2027-01-01 19:47:00" → ms (alleen om twee tijden van Domoticz te vergelijken)
function tijd(s) {
	const t = Date.parse(String(s).replace(" ", "T") + "Z");
	return Number.isFinite(t) ? t : null;
}
function liter(s) {
	const n = getal(s);
	if (n === null) return null;
	const t = String(s);
	if (/\b(l|liter|litre|liters)\b/i.test(t)) return n;
	return n * 1000; // m3 (standaard in Domoticz)
}

module.exports = NodeHelper.create({
	start: function () {
		this.cfg = null;
		this.laatste = null;
		this.verbonden = false;
		this.client = null;
		this.timer = null;
		this.settings = null;
		this.settingsTijd = 0;
		this.gelogd = new Set();
	},

	socketNotificationReceived: function (naam, cfg) {
		if (naam !== "EF_CONFIG") return;
		if (this.cfg) {
			// opnieuw geladen pagina: huidige stand meteen terugsturen
			this.stuurStatus();
			if (this.laatste) this.sendSocketNotification("EF_DATA", this.laatste);
			return;
		}
		this.cfg = cfg;
		if (cfg.source === "mqtt") this.startMqtt(cfg);
		else this.pol();
	},

	stuurStatus: function (melding) {
		this.sendSocketNotification("EF_STATUS", { verbonden: this.verbonden, bron: this.cfg.source, melding: melding || null });
	},

	logEenmaal: function (tekst) {
		if (this.gelogd.has(tekst)) return;
		this.gelogd.add(tekst);
		console.warn(`[MMM-Domoticz-EnergyFlow] ${tekst}`);
	},

	// ================= Domoticz =================
	domoticz: async function (query) {
		const c = this.cfg;
		const url = c.domoticzUrl.replace(/\/+$/, "") + "/json.htm?type=command&" + query;
		const headers = {};
		if (c.domoticzUser) {
			headers.Authorization = "Basic " + Buffer.from(`${c.domoticzUser}:${c.domoticzPassword || ""}`).toString("base64");
		}
		const res = await fetch(url, { headers, signal: AbortSignal.timeout(8000) });
		if (res.status === 401 || res.status === 403) {
			const e = new Error(`HTTP ${res.status}`);
			e.auth = true;
			throw e;
		}
		if (!res.ok) throw new Error(`HTTP ${res.status}`);
		const j = await res.json();
		if (j.status !== "OK") {
			const e = new Error(`status ${j.status}`);
			e.auth = true; // Domoticz geeft bij te weinig rechten status ERR
			throw e;
		}
		return j;
	},

	// idx per rol: eigen config wint, anders het Energie Dashboard; -1 / false = niet gebruiken
	toewijzing: async function () {
		const eigen = this.cfg.devices || {};
		const allesEigen = Object.keys(ROLLEN).every((r) => eigen[r] !== undefined);
		const interval = Math.max(60, Number(this.cfg.settingsInterval) || 3600) * 1000;
		if (!allesEigen && (!this.settings || Date.now() - this.settingsTijd > interval)) {
			try {
				const j = await this.domoticz("param=getenergydashboarddevices");
				this.settings = (j.result && j.result.ESettings) || j.ESettings || {};
				this.settingsTijd = Date.now();
			} catch (e) {
				if (!this.settings) throw e; // zonder toewijzing kunnen we niets
				this.logEenmaal(`Energie Dashboard-instellingen niet ververst: ${e.message}`);
			}
		}
		const s = this.settings || {};
		const idx = {};
		for (const [rol, sleutel] of Object.entries(ROLLEN)) {
			let v = eigen[rol] !== undefined ? eigen[rol] : s[sleutel];
			v = v === false || v === null || v === undefined ? -1 : Number(v);
			idx[rol] = Number.isFinite(v) && v > 0 ? v : -1;
		}
		for (const rol of EXTRA_ROLLEN) {
			const v = Number(eigen[rol]);
			idx[rol] = this.cfg.showPriceTag && Number.isFinite(v) && v > 0 ? v : -1;
		}
		return { idx, waterInLiter: !!s.ConvertWaterM3ToLiter };
	},

	timeoutRollen: function () {
		const t = this.cfg.timeoutWarnings;
		if (t === false) return [];
		return Array.isArray(t) ? t : LIVE_ROLLEN;
	},

	pol: async function () {
		const c = this.cfg;
		try {
			const { idx, waterInLiter } = await this.toewijzing();
			const actief = Object.entries(idx).filter(([, v]) => v > 0);
			if (!actief.some(([rol]) => ROLLEN[rol])) throw Object.assign(new Error("geen devices in het Energie Dashboard"), { leeg: true });

			const meldingen = [];
			const dev = {};
			await Promise.all(
				actief.map(async ([rol, i]) => {
					try {
						const j = await this.domoticz(`param=getdevices&rid=${i}`);
						const d = j.result && j.result[0];
						if (!d) {
							meldingen.push({ key: "DEVICE_MISSING", vars: { idx: i, role: rol } });
							this.logEenmaal(`device ${i} (${rol}) niet gevonden of niet zichtbaar voor deze gebruiker`);
							return;
						}
						dev[rol] = d;
						if (rol === "price") d.servertijd = j.ServerTime;
						if (d.HaveTimeout && this.timeoutRollen().includes(rol)) meldingen.push({ key: "DEVICE_TIMEOUT", vars: { name: d.Name } });
					} catch (e) {
						if (e.auth) throw e;
						meldingen.push({ key: "DEVICE_MISSING", vars: { idx: i, role: rol } });
						this.logEenmaal(`device ${i} (${rol}): ${e.message}`);
					}
				})
			);

			const data = this.zetOm(dev, idx, waterInLiter);
			this.verbonden = true;
			this.laatste = { data, meldingen, ontvangen: Date.now() };
			this.sendSocketNotification("EF_DATA", this.laatste);
			this.stuurStatus();
		} catch (e) {
			this.verbonden = false;
			const key = e.auth ? "DOMOTICZ_AUTH" : e.leeg ? "NO_SETTINGS" : "NO_DOMOTICZ";
			this.logEenmaal(`Domoticz (${c.domoticzUrl}): ${e.message}`);
			this.stuurStatus(key);
		}
		this.timer = setTimeout(() => this.pol(), Math.max(5, c.updateInterval) * 1000);
	},

	zetOm: function (dev, idx, waterInLiter) {
		const c = this.cfg;
		const w = { net: null, zon: null, accu: null };
		const v = { afname: null, teruglevering: null, zon: null, accuIn: null, accuUit: null, huis: null, gas: null, water: null };
		let soc = null;

		const p1 = dev.p1;
		if (p1) {
			if (p1.UsageDeliv !== undefined) {
				// P1 Smart Meter: afname en teruglevering apart
				w.net = (watt(p1.Usage) || 0) - (watt(p1.UsageDeliv) || 0);
				v.afname = kwh(p1.CounterToday);
				v.teruglevering = kwh(p1.CounterDelivToday);
			} else {
				w.net = watt(p1.Usage !== undefined ? p1.Usage : p1.Data);
				v.afname = kwh(p1.CounterToday);
			}
		}
		if (dev.solar) {
			w.zon = Math.abs(watt(dev.solar.Usage !== undefined ? dev.solar.Usage : dev.solar.Data) || 0);
			v.zon = kwh(dev.solar.CounterToday);
		}
		if (dev.batteryWatt) {
			const b = watt(dev.batteryWatt.Usage !== undefined ? dev.batteryWatt.Usage : dev.batteryWatt.Data);
			w.accu = b === null ? null : c.invertBattery ? -b : b;
		}
		if (dev.batterySoc) soc = getal(dev.batterySoc.Data);
		if (dev.batteryIn) v.accuIn = kwh(dev.batteryIn.CounterToday);
		if (dev.batteryOut) v.accuUit = kwh(dev.batteryOut.CounterToday);
		if (dev.gas) v.gas = getal(dev.gas.CounterToday);
		if (dev.water) v.water = liter(dev.water.CounterToday);

		const heeft = {
			zon: idx.solar > 0,
			accu: idx.batteryWatt > 0 || idx.batterySoc > 0,
			gas: idx.gas > 0,
			water: idx.water > 0
		};
		if (!heeft.zon) w.zon = 0;
		if (!heeft.accu) w.accu = 0;

		// huis zoals het Energie Dashboard: afname − teruglevering + zon − accu in + accu uit
		if (v.afname !== null) {
			v.huis = v.afname - (v.teruglevering || 0) + (v.zon || 0) - (v.accuIn || 0) + (v.accuUit || 0);
		}
		w.huis = w.net === null ? null : w.net + (w.zon || 0) - (w.accu || 0);

		const data = { ts: Date.now(), w, soc, vandaag: v, heeft, waterInLiter };
		if (dev.price) data.prijs = this.prijsNu(dev.price);
		// "price" van een meter = kosten van vandaag; bij P1 heeft Domoticz de teruglevering er al af gehaald
		if (c.showCosts) data.kosten = { stroom: bedrag(dev.p1), gas: bedrag(dev.gas), water: bedrag(dev.water) };
		return data;
	},

	// stroomprijs van nu; null als hij te oud is. Leeftijd op de klok van Domoticz zelf
	prijsNu: function (d) {
		const bij = tijd(d.LastUpdate);
		const nu = tijd(d.servertijd);
		const max = (Number(this.cfg.priceStaleAfter) || 5400) * 1000;
		if (d.HaveTimeout || (bij !== null && nu !== null && nu - bij > max)) return null;
		const prijs = parseFloat(d.Data); // Domoticz schrijft heel kleine waarden als "5e-05"
		return Number.isFinite(prijs) ? prijs : null;
	},

	// ================= MQTT =================
	startMqtt: function (cfg) {
		let mqtt;
		try {
			mqtt = require("mqtt");
		} catch (e) {
			try {
				mqtt = require("../MMM-MQTT/node_modules/mqtt"); // pakket van MMM-MQTT hergebruiken
			} catch (e2) {
				this.logEenmaal("mqtt-pakket ontbreekt: npm install in de modulemap");
				this.stuurStatus("NO_MQTT");
				return;
			}
		}
		this.client = mqtt.connect(cfg.mqttServer, {
			username: cfg.username,
			password: cfg.password,
			clientId: cfg.clientId,
			clean: true,
			keepalive: 60,
			reconnectPeriod: 15000,
			connectTimeout: 10000
		});
		this.client.on("connect", () => {
			this.verbonden = true;
			console.log(`[MMM-Domoticz-EnergyFlow] verbonden met ${cfg.mqttServer} als ${cfg.clientId}`);
			this.client.subscribe(cfg.topic, { qos: 0 }, (err) => {
				if (err) console.error(`[MMM-Domoticz-EnergyFlow] abonneren op ${cfg.topic} mislukt: ${err.message}`);
			});
			this.stuurStatus();
		});
		this.client.on("message", (topic, buf) => {
			try {
				this.laatste = { data: JSON.parse(buf.toString()), meldingen: [], ontvangen: Date.now() };
				this.sendSocketNotification("EF_DATA", this.laatste);
			} catch (e) {
				console.error(`[MMM-Domoticz-EnergyFlow] geen geldige JSON op ${topic}: ${e.message}`);
			}
		});
		const weg = (reden) => {
			if (this.verbonden) console.log(`[MMM-Domoticz-EnergyFlow] verbinding weg (${reden})`);
			this.verbonden = false;
			this.stuurStatus("NO_MQTT");
		};
		this.client.on("close", () => weg("close"));
		this.client.on("offline", () => weg("offline"));
		this.client.on("error", (e) => console.error(`[MMM-Domoticz-EnergyFlow] MQTT-fout: ${e.message}`));
	},

	stop: function () {
		if (this.timer) clearTimeout(this.timer);
		if (this.client) this.client.end(true);
	}
});

// voor tests
module.exports._intern = { getal, watt, kwh, liter, tijd };

/* MMM-Domoticz-EnergyFlow - stroomkaart zon / net / accu / huis voor MagicMirror²
 * Bron "domoticz" (standaard): de module leest zelf de apparaattoewijzing van het Energie Dashboard.
 * Bron "mqtt": één retained JSON-bericht (zie README).
 * Intern formaat (beide bronnen):
 * {
 *   "ts": 1795543241540,                                          // ms
 *   "w": { "net": 1003, "zon": 0, "accu": -53, "huis": 1056 },   // W; net + = afname, accu + = laden
 *   "soc": 20,
 *   "vandaag": { "afname", "teruglevering", "zon", "accuIn", "accuUit", "huis", "gas", "water" },  // kWh, m³, L
 *   "heeft": { "zon": true, "accu": true, "gas": true, "water": true },                         // optioneel
 *   "prijs": 0.281,                                               // optioneel; stroomprijs van nu per kWh
 *   "kosten": { "stroom": 3.12, "gas": 4.17, "water": 0.14 }      // optioneel; kosten van vandaag
 * }
 */
/* global Module, config */

Module.register("MMM-Domoticz-EnergyFlow", {
	defaults: {
		source: null, // "domoticz" of "mqtt"; leeg = mqtt als mqttServer is ingevuld, anders domoticz

		// Domoticz
		domoticzUrl: "http://127.0.0.1:8080",
		domoticzUser: "",
		domoticzPassword: "",
		updateInterval: 10, // s
		devices: {}, // optioneel: { solar: 83, batteryWatt: -1, … } wint van het Energie Dashboard
		invertBattery: false, // true als het accuvermogen + bij ontladen is
		settingsInterval: 3600, // s; Energie Dashboard-toewijzing opnieuw lezen (minimaal 60)
		timeoutWarnings: null, // rollen met timeoutmelding; leeg = p1, solar, batteryWatt, batterySoc; false = nooit
		waterUnit: "auto", // "auto", "L" of "m3"

		// MQTT
		mqttServer: "",
		username: "",
		password: "",
		clientId: "MMM-Domoticz-EnergyFlow",
		topic: "energie/flow",

		// Weergave
		width: 440, // px, de kaart is vierkant
		animation: true, // bewegende streepjes op actieve lijnen
		thresholdW: 20, // lijnen onder deze waarde (W) blijven uit
		batteryThresholdW: null, // accu onder deze waarde (W) = rust: geen accu-lijnen; leeg = uit
		staleAfter: 120, // s; daarna wordt de kaart gedimd
		locale: null, // getalnotatie; leeg = taal van MagicMirror
		showGas: true,
		showWater: true,
		showWarnings: true, // meldingsregel onder de kaart
		showPriceTag: false, // prijskaartje aan het net; vraagt devices.price (idx van de stroomprijs)
		showCosts: false, // regel met de kosten van vandaag (stroom, gas, water)
		priceStaleAfter: 5400, // s; een oudere stroomprijs wordt niet getoond
		currency: "EUR", // ISO-code
		icons: { zon: "fa-solar-panel", net: "fa-plug", huis: "fa-home", accu: "auto" }, // Font Awesome; accu "auto" = volgt de SoC
		colors: { zon: "#f2c744", net: "#3ab4cf", accu: "#7fd17f", huis: "#cf6fcf" }
	},

	// Oude Nederlandse optienamen (versie 1) blijven werken
	ALIASSEN: { breedte: "width", animatie: "animation", drempelW: "thresholdW", verouderdNa: "staleAfter", kleuren: "colors" },

	// Posities in een vlak van 440 × 440 (viewBox), straal 62
	KNOPEN: {
		zon: { x: 220, y: 80 },
		net: { x: 80, y: 220 },
		huis: { x: 360, y: 220 },
		accu: { x: 220, y: 360 }
	},
	// Lijnen in de richting van de stroom; [x, y] = plek van het label
	LIJNEN: {
		zonNet: { d: "M 212 142 Q 212 212 142 212", label: [176, 190], knopen: ["zon"] },
		zonHuis: { d: "M 228 142 Q 228 212 298 212", label: [264, 190], knopen: ["zon"] },
		zonAccu: { d: "M 220 142 L 220 298", label: [236, 262], knopen: ["zon", "accu"] },
		netHuis: { d: "M 142 220 L 298 220", label: [180, 238], knopen: [] },
		netAccu: { d: "M 142 228 Q 212 228 212 298", label: [168, 262], knopen: ["accu"] },
		accuHuis: { d: "M 228 298 Q 228 228 298 228", label: [270, 262], knopen: ["accu"] }
	},

	start: function () {
		const c = this.config;
		for (const [oud, nieuw] of Object.entries(this.ALIASSEN)) {
			if (c[oud] !== undefined) c[nieuw] = c[oud];
		}
		// colors/icons: Engelse sleutels (solar, grid, house, battery) mogen ook
		const nlSleutel = { solar: "zon", grid: "net", house: "huis", battery: "accu" };
		const knopen = (o) => {
			const r = {};
			for (const [k, v] of Object.entries(o || {})) r[nlSleutel[k] || k] = v;
			return r;
		};
		c.colors = Object.assign({}, this.defaults.colors, knopen(c.colors));
		c.icons = Object.assign({}, this.defaults.icons, knopen(c.icons));
		if (!c.source) c.source = c.mqttServer ? "mqtt" : "domoticz";
		this.ontvangen = null;
		this.verbonden = false;
		this.melding = null;
		this.wrapper = null;
		this.sendSocketNotification("EF_CONFIG", c);
		setInterval(() => this.toonOuderdom(), 15000);
	},

	getStyles: function () {
		return ["font-awesome.css", "MMM-Domoticz-EnergyFlow.css"];
	},

	getTranslations: function () {
		return { nl: "translations/nl.json", en: "translations/en.json" };
	},

	socketNotificationReceived: function (naam, payload) {
		if (naam === "EF_DATA") {
			this.ontvangen = payload;
			this.toon();
		} else if (naam === "EF_STATUS") {
			this.verbonden = payload.verbonden;
			this.melding = payload.melding;
			this.toonOuderdom();
		}
	},

	// "fa-sun" → "fas fa-sun"; een volledige class ("fa-solid fa-sun") blijft zoals hij is
	icoonClass: function (icoon) {
		return /\s/.test(icoon) ? icoon : "fas " + icoon;
	},

	locale: function () {
		return this.config.locale || (typeof config !== "undefined" && (config.locale || config.language)) || "nl-NL";
	},

	// ---------- opbouw (eenmalig) ----------
	getDom: function () {
		if (this.wrapper) return this.wrapper;
		const NS = "http://www.w3.org/2000/svg";
		const c = this.config;
		const k = c.colors;
		const w = document.createElement("div");
		w.className = "ef";
		w.style.width = c.width + "px";
		w.style.height = Math.round(c.width * (c.showCosts ? 1.175 : 1.12)) + "px"; // ruimte voor voetregel, kosten en melding
		w.style.fontSize = (c.width / 440) * 16 + "px";

		const svg = document.createElementNS(NS, "svg");
		svg.setAttribute("viewBox", "0 0 440 440");
		svg.setAttribute("class", "ef-svg");
		svg.setAttribute("width", c.width);
		svg.setAttribute("height", c.width);
		this.el = { lijn: {}, label: {}, knoop: {}, cirkel: {} };
		for (const [id, l] of Object.entries(this.LIJNEN)) {
			const p = document.createElementNS(NS, "path");
			p.setAttribute("d", l.d);
			p.setAttribute("class", "ef-lijn");
			svg.appendChild(p);
			this.el.lijn[id] = p;
			const t = document.createElementNS(NS, "text");
			t.setAttribute("x", l.label[0]);
			t.setAttribute("y", l.label[1]);
			t.setAttribute("class", "ef-label");
			t.setAttribute("text-anchor", "middle");
			svg.appendChild(t);
			this.el.label[id] = t;
		}
		for (const [id, n] of Object.entries(this.KNOPEN)) {
			const ci = document.createElementNS(NS, "circle");
			ci.setAttribute("cx", n.x);
			ci.setAttribute("cy", n.y);
			ci.setAttribute("r", 62);
			ci.setAttribute("class", "ef-cirkel");
			ci.setAttribute("stroke", k[id]);
			svg.appendChild(ci);
			this.el.cirkel[id] = ci;
		}
		if (c.showPriceTag) this.maakKaartje(svg, NS, k.net);
		w.appendChild(svg);

		for (const [id, n] of Object.entries(this.KNOPEN)) {
			const d = document.createElement("div");
			d.className = "ef-knoop";
			d.style.left = (n.x / 440) * c.width + "px";
			d.style.top = (n.y / 440) * c.width + "px";
			const icoon = id === "accu" && c.icons.accu === "auto" ? "fa-battery-half" : c.icons[id];
			d.innerHTML =
				`<i class="${this.icoonClass(icoon)} ef-icoon" style="color:${k[id]}"></i>` +
				'<div class="ef-a bright">–</div><div class="ef-b dimmed"></div><div class="ef-c dimmed"></div>';
			w.appendChild(d);
			this.el.knoop[id] = {
				div: d,
				icoon: d.querySelector(".ef-icoon"),
				a: d.querySelector(".ef-a"),
				b: d.querySelector(".ef-b"),
				c: d.querySelector(".ef-c")
			};
		}
		const voet = document.createElement("div");
		voet.className = "ef-voet dimmed";
		voet.style.top = c.width + "px";
		w.appendChild(voet);
		this.el.voet = voet;
		if (c.showCosts) {
			const kosten = document.createElement("div");
			kosten.className = "ef-voet ef-kosten dimmed";
			kosten.style.top = c.width * 1.055 + "px";
			w.appendChild(kosten);
			this.el.kosten = kosten;
		}
		const melding = document.createElement("div");
		melding.className = "ef-melding dimmed";
		melding.style.top = c.width * (c.showCosts ? 1.115 : 1.06) + "px";
		w.appendChild(melding);
		this.el.melding = melding;
		this.wrapper = w;
		if (this.ontvangen) setTimeout(() => this.toon(), 0);
		return w;
	},

	// prijskaartje aan de onderkant van de net-cirkel
	maakKaartje: function (svg, NS, kleur) {
		const g = document.createElementNS(NS, "g");
		g.setAttribute("class", "ef-kaartje");
		g.setAttribute("transform", "rotate(-6 80 283)");
		g.style.display = "none";
		const maak = (soort, attrs) => {
			const e = document.createElementNS(NS, soort);
			for (const [naam, waarde] of Object.entries(attrs)) e.setAttribute(naam, waarde);
			g.appendChild(e);
			return e;
		};
		maak("path", { d: "M 71 296 H 89 L 107 309 V 341 H 53 V 309 Z", stroke: kleur, class: "ef-kaartje-rand" });
		maak("circle", { cx: 80, cy: 303, r: 2.5, stroke: kleur, class: "ef-kaartje-oog" });
		maak("path", { d: "M 80 283 V 301", stroke: kleur, class: "ef-kaartje-oog" });
		this.el.prijs = maak("text", { x: 80, y: 322, "text-anchor": "middle", class: "ef-prijs" });
		maak("text", { x: 80, y: 335, "text-anchor": "middle", class: "ef-prijs-eenheid" }).textContent = this.translate("PER_KWH");
		svg.appendChild(g);
		this.el.kaartje = g;
	},

	// knopen zonder device (geen zon, geen accu) verbergen
	zetZichtbaar: function (heeft) {
		const zichtbaar = { zon: heeft.zon !== false, accu: heeft.accu !== false, net: true, huis: true };
		for (const id of Object.keys(this.KNOPEN)) {
			const toon = zichtbaar[id];
			this.el.cirkel[id].style.display = toon ? "" : "none";
			this.el.knoop[id].div.style.display = toon ? "" : "none";
		}
		for (const [id, l] of Object.entries(this.LIJNEN)) {
			const toon = l.knopen.every((n) => zichtbaar[n]);
			this.el.lijn[id].style.display = toon ? "" : "none";
			this.el.label[id].style.display = toon ? "" : "none";
		}
	},

	// ---------- verdeling van de stromen ----------
	verdeel: function (w) {
		const S = Math.max(0, w.zon || 0);
		const G = w.net || 0;
		const B = w.accu || 0;
		const H = Math.max(0, G + S - B);
		const s2h = Math.min(S, H);
		let rest = S - s2h;
		const s2b = B > 0 ? Math.min(rest, B) : 0;
		rest -= s2b;
		const s2g = rest;
		const g2b = B > 0 ? B - s2b : 0;
		const ontl = B < 0 ? -B : 0;
		const b2h = Math.min(ontl, H - s2h);
		const b2g = ontl - b2h;
		const g2h = Math.max(0, H - s2h - b2h);
		return { H, s2h, s2b, s2g, g2b, b2h, b2g, g2h };
	},

	// ---------- opmaak ----------
	fmtW: function (v) {
		if (v === null || v === undefined) return "–";
		const a = Math.abs(v);
		return a < 1000 ? Math.round(v) + " W" : (v / 1000).toLocaleString(this.locale(), { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + " kW";
	},
	fmt: function (v, dec, eenheid) {
		if (v === null || v === undefined) return "";
		return (v.toLocaleString(this.locale(), { minimumFractionDigits: dec, maximumFractionDigits: dec }) + " " + eenheid).trim();
	},
	fmtGeld: function (v, dec) {
		const opties = { minimumFractionDigits: dec, maximumFractionDigits: dec };
		try {
			return v.toLocaleString(this.locale(), Object.assign({ style: "currency", currency: this.config.currency }, opties));
		} catch (e) {
			return this.config.currency + " " + v.toLocaleString(this.locale(), opties); // geen geldige ISO-code
		}
	},
	fmtWater: function (liters, waterInLiter) {
		let eenheid = this.config.waterUnit;
		if (eenheid === "auto") eenheid = waterInLiter === false ? "m3" : "L";
		return eenheid === "m3" ? this.fmt(liters / 1000, 3, "m³") : Math.round(liters) + " L";
	},

	zetLijn: function (id, waarde, kleur, omgekeerd) {
		const p = this.el.lijn[id];
		const t = this.el.label[id];
		const aan = waarde !== null && waarde !== undefined && waarde >= this.config.thresholdW;
		p.classList.toggle("actief", aan);
		p.classList.toggle("beweeg", aan && this.config.animation);
		p.classList.toggle("omgekeerd", aan && !!omgekeerd);
		p.style.stroke = aan ? kleur : "";
		t.textContent = aan ? this.fmtW(waarde) : "";
	},

	toon: function () {
		if (!this.wrapper || !this.ontvangen) return;
		const d = this.ontvangen.data || {};
		const w = d.w || {};
		const v = d.vandaag || {};
		const heeft = d.heeft || {};
		const k = this.config.colors;
		const ok = w.net !== null && w.net !== undefined && w.zon !== null && w.accu !== null;
		const f = ok ? this.verdeel(w) : null;
		this.zetZichtbaar(heeft);

		// accu in rust (bijv. eigen verbruik van de omvormer): geen accu-lijnen, wel meetellen in het huis
		const rust = this.config.batteryThresholdW && w.accu !== null && w.accu !== undefined && Math.abs(w.accu) < this.config.batteryThresholdW;
		const a = (x) => (rust ? 0 : x);

		this.zetLijn("zonHuis", f && f.s2h, k.zon);
		this.zetLijn("zonAccu", f && a(f.s2b), k.zon);
		this.zetLijn("zonNet", f && f.s2g, k.zon);
		this.zetLijn("netHuis", f && f.g2h, k.net);
		if (f && f.b2g >= f.g2b) this.zetLijn("netAccu", a(f.b2g), k.accu, true);
		else this.zetLijn("netAccu", f && a(f.g2b), k.net);
		this.zetLijn("accuHuis", f && a(f.b2h), k.accu);

		const kn = this.el.knoop;
		kn.zon.a.textContent = this.fmtW(w.zon);
		kn.zon.b.textContent = this.fmt(v.zon, 1, "kWh");
		kn.zon.c.textContent = "";

		kn.net.a.textContent = this.fmtW(w.net);
		kn.net.b.textContent = v.afname !== undefined && v.afname !== null ? "⇨ " + this.fmt(v.afname, 1, "kWh") : "";
		kn.net.c.textContent = v.teruglevering !== undefined && v.teruglevering !== null ? "⇦ " + this.fmt(v.teruglevering, 1, "kWh") : "";

		const soc = d.soc;
		const heeftSoc = soc !== null && soc !== undefined;
		kn.accu.a.textContent = heeftSoc ? Math.round(soc) + "%" : rust ? "0 W" : this.fmtW(w.accu);
		kn.accu.b.textContent = rust ? this.translate("IDLE") : heeftSoc ? this.fmtW(w.accu) : "";
		kn.accu.c.textContent =
			v.accuIn !== undefined && v.accuIn !== null && v.accuUit !== undefined && v.accuUit !== null
				? this.translate("IN") + " " + this.fmt(v.accuIn, 1, "") + " / " + this.translate("OUT") + " " + this.fmt(v.accuUit, 1, "")
				: "";
		const niveau = !heeftSoc ? "half" : soc >= 88 ? "full" : soc >= 63 ? "three-quarters" : soc >= 38 ? "half" : soc >= 13 ? "quarter" : "empty";
		if (this.config.icons.accu === "auto") kn.accu.icoon.className = `fas fa-battery-${niveau} ef-icoon`;

		kn.huis.a.textContent = this.fmtW(f ? f.H : w.huis);
		kn.huis.b.textContent = this.fmt(v.huis, 1, "kWh");
		kn.huis.c.textContent = "";

		const delen = [];
		if (this.config.showGas && v.gas !== undefined && v.gas !== null) delen.push(this.translate("GAS") + " " + this.fmt(v.gas, 2, "m³"));
		if (this.config.showWater && v.water !== undefined && v.water !== null) delen.push(this.translate("WATER") + " " + this.fmtWater(v.water, d.waterInLiter));
		this.el.voet.textContent = delen.length ? this.translate("TODAY") + " · " + delen.join(" · ") : "";

		if (this.el.kaartje) {
			const heeftPrijs = Number.isFinite(d.prijs);
			this.el.kaartje.style.display = heeftPrijs ? "" : "none";
			this.el.prijs.textContent = heeftPrijs ? this.fmtGeld(d.prijs, 3) : "";
		}
		if (this.el.kosten) {
			const kosten = d.kosten || {};
			const bedragen = [];
			if (Number.isFinite(kosten.stroom)) bedragen.push(this.translate("ELECTRICITY") + " " + this.fmtGeld(kosten.stroom, 2));
			if (this.config.showGas && Number.isFinite(kosten.gas)) bedragen.push(this.translate("GAS") + " " + this.fmtGeld(kosten.gas, 2));
			if (this.config.showWater && Number.isFinite(kosten.water)) bedragen.push(this.translate("WATER") + " " + this.fmtGeld(kosten.water, 2));
			this.el.kosten.textContent = bedragen.join(" · ");
		}

		const meldingen = (this.ontvangen.meldingen || []).map((m) => this.translate(m.key, this.vertaalVars(m.vars)));
		this.el.melding.textContent = this.config.showWarnings ? meldingen.join(" · ") : "";
		this.toonOuderdom();
	},

	vertaalVars: function (vars) {
		if (!vars) return vars;
		const r = Object.assign({}, vars);
		if (r.role) r.role = this.translate("ROLE_" + r.role.toUpperCase());
		return r;
	},

	toonOuderdom: function () {
		if (!this.wrapper) return;
		const ts = this.ontvangen && this.ontvangen.data && this.ontvangen.data.ts;
		const oud = !ts || Date.now() - ts > this.config.staleAfter * 1000;
		this.wrapper.classList.toggle("ef-oud", oud);
		if (oud) {
			let key = this.melding;
			if (!key) key = this.verbonden ? "NO_DATA" : this.config.source === "mqtt" ? "NO_MQTT" : "NO_DOMOTICZ";
			this.el.voet.textContent = this.translate(key);
			if (this.el.kaartje) this.el.kaartje.style.display = "none";
			if (this.el.kosten) this.el.kosten.textContent = "";
		} else if (this.melding && this.el.melding && this.config.showWarnings) {
			this.el.melding.textContent = this.translate(this.melding);
		}
	}
});

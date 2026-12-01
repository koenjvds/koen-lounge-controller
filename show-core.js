/* Køen Lounge controller: pure showlogica (geen netwerk, geen DOM), ook testbaar met node. */
(function (root) {
  "use strict";

  var FPS_DEFAULT = 25;

  // "HH:MM:SS:FF", "M:SS", "M:SS.s" of een getal in seconden -> seconden
  function parseTime(value, fps) {
    fps = fps || FPS_DEFAULT;
    if (typeof value === "number") return value;
    var s = String(value).trim();
    var parts = s.split(":");
    if (parts.length === 4) {
      return (+parts[0]) * 3600 + (+parts[1]) * 60 + (+parts[2]) + (+parts[3]) / fps;
    }
    var total = 0;
    for (var i = 0; i < parts.length; i++) total = total * 60 + parseFloat(parts[i]);
    if (isNaN(total)) throw new Error("Ongeldige tijd: " + value);
    return total;
  }

  function pad2(n) { return (n < 10 ? "0" : "") + n; }

  // seconden -> "HH:MM:SS:FF"
  function formatTimecode(sec, fps) {
    fps = fps || FPS_DEFAULT;
    if (!(sec > 0)) sec = 0;
    var frames = Math.floor(sec * fps + 1e-6);
    var ff = frames % fps, total = Math.floor(frames / fps);
    return pad2(Math.floor(total / 3600)) + ":" + pad2(Math.floor(total / 60) % 60) + ":" + pad2(total % 60) + ":" + pad2(ff);
  }

  function hexToXy(hex) {
    var h = String(hex).replace("#", "");
    if (!/^[0-9a-fA-F]{6}$/.test(h)) throw new Error("Ongeldige kleur: " + hex);
    var rgb = [0, 2, 4].map(function (i) { return parseInt(h.substr(i, 2), 16) / 255; })
      .map(function (v) { return v > 0.04045 ? Math.pow((v + 0.055) / 1.055, 2.4) : v / 12.92; });
    var r = rgb[0], g = rgb[1], b = rgb[2];
    var X = r * 0.664511 + g * 0.154324 + b * 0.162028;
    var Y = r * 0.283881 + g * 0.668433 + b * 0.047685;
    var Z = r * 0.000088 + g * 0.072310 + b * 0.986039;
    var t = X + Y + Z;
    if (t === 0) return null; // zwart = uit
    return [Math.round(X / t * 10000) / 10000, Math.round(Y / t * 10000) / 10000];
  }

  // Lampmogelijkheden uit de v1-API (GET /lights)
  function lightCaps(light) {
    var ctl = (light.capabilities && light.capabilities.control) || {};
    return {
      color: !!ctl.colorgamut || /color light/i.test(light.type || "") && !/temperature/i.test(light.type || ""),
      ct: ctl.ct ? { min: ctl.ct.min, max: ctl.ct.max } : (/temperature|extended color/i.test(light.type || "") ? { min: 153, max: 500 } : null),
      dim: !/on\/off/i.test(light.type || "")
    };
  }

  // Leesbare stand -> v1 lightstate voor één lamp. Kan een lamp iets niet, dan valt hij terug.
  function toLightState(state, light, transitionSec) {
    var caps = lightCaps(light);
    var out = { on: state.aan !== false };
    if (transitionSec != null) out.transitiontime = Math.max(0, Math.round(transitionSec * 10));
    if (!out.on) return out;
    if (state.helderheid != null && caps.dim) {
      out.bri = Math.max(1, Math.min(254, Math.round(state.helderheid / 100 * 254)));
    }
    if (state.kleur) {
      var xy = hexToXy(state.kleur);
      if (!xy) return { on: false, transitiontime: out.transitiontime };
      if (caps.color) out.xy = xy;
      else if (caps.ct) out.ct = caps.ct.max; // witte lamp: warmst mogelijke stand als vervanging
    } else if (state.kleurtemperatuur && caps.ct) {
      var mirek = Math.round(1e6 / state.kleurtemperatuur);
      out.ct = Math.max(caps.ct.min, Math.min(caps.ct.max, mirek));
    }
    return out;
  }

  // Stand per lamp voor een cue: eerst 'lampen' op naam, dan 'patroon' (kleuren om en om), dan 'alle'.
  function cueStateFor(cue, light, index) {
    var named = cue.lampen && Object.keys(cue.lampen).filter(function (n) {
      return n.toLowerCase() === String(light.name).toLowerCase();
    })[0];
    if (named) return cue.lampen[named];
    var base = {};
    var alle = cue.alle || {};
    for (var k in alle) base[k] = alle[k];
    if (cue.patroon && cue.patroon.length) {
      base.kleur = cue.patroon[index % cue.patroon.length];
      delete base.kleurtemperatuur;
    }
    return base;
  }

  function sceneName(show, cue, i) {
    var prefix = show.scene_prefix || "KL";
    var name = prefix + " " + pad2(i + 1) + " " + (cue.label || "Cue");
    return name.slice(0, 32);
  }

  // Controleert de show en geeft waarschuwingen terug.
  function validateShow(show) {
    var warnings = [];
    if (!show || !show.cues || !show.cues.length) throw new Error("De show heeft geen cues.");
    var fps = show.fps || FPS_DEFAULT;
    var prev = -Infinity;
    show.cues.forEach(function (c, i) {
      if (c.tijd == null) return; // cue zonder tijd: alleen als pad te gebruiken
      var t = parseTime(c.tijd, fps);
      if (t < prev) warnings.push("Cue " + (i + 1) + " (" + (c.label || "") + ") staat vóór de vorige cue.");
      else if (t - prev < 1) warnings.push("Cue " + (i + 1) + " (" + (c.label || "") + ") volgt binnen 1 seconde op de vorige; de bridge kan dat niet altijd bijhouden.");
      prev = t;
    });
    return warnings;
  }

  // Cues met tijd, gesorteerd: [{index, t}]
  function timeline(show) {
    var fps = show.fps || FPS_DEFAULT;
    return show.cues
      .map(function (c, i) { return c.tijd == null ? null : { index: i, t: parseTime(c.tijd, fps) }; })
      .filter(Boolean)
      .sort(function (a, b) { return a.t - b.t; });
  }

  // Index in de tijdlijn van de laatste cue die op 'sec' actief is (-1 als nog geen).
  function activeAt(tl, sec) {
    var idx = -1;
    for (var i = 0; i < tl.length; i++) { if (tl[i].t <= sec + 1e-6) idx = i; else break; }
    return idx;
  }

  var api = {
    parseTime: parseTime, formatTimecode: formatTimecode, hexToXy: hexToXy, lightCaps: lightCaps,
    toLightState: toLightState, cueStateFor: cueStateFor, sceneName: sceneName,
    validateShow: validateShow, timeline: timeline, activeAt: activeAt
  };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.ShowCore = api;
})(this);

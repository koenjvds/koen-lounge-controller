/* Køen Lounge controller: pure showlogica (geen netwerk, geen DOM), ook testbaar met node.
 *
 * Showbestand:
 *   looks: { "Naam": { alle, patroon, lampen } }      -> elke look wordt één scène op de bridge
 *   cues:  [ { tijd, look, overgang, label } ]         -> tijdlijn met scènewissels
 *   fx:    [ { tijd, lampen: [...], stand, overgang } ] -> losse lampcommando's op de beat
 * Oudere shows zonder 'looks' (stand direct in de cue) worden automatisch omgezet.
 */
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
    var type = light.type || "";
    return {
      color: !!ctl.colorgamut || (/color light/i.test(type) && !/temperature/i.test(type)),
      ct: ctl.ct ? { min: ctl.ct.min, max: ctl.ct.max } : (/temperature|extended color/i.test(type) ? { min: 153, max: 500 } : null),
      dim: !/on\/off/i.test(type)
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
    if (!caps.dim) return out; // schakelaar: alleen aan/uit
    if (state.kleur) {
      var xy = hexToXy(state.kleur);
      if (!xy) { var off = { on: false }; if (out.transitiontime != null) off.transitiontime = out.transitiontime; return off; }
      if (caps.color) out.xy = xy;
      else if (caps.ct) out.ct = caps.ct.max; // witte lamp: warmst mogelijke stand als vervanging
    } else if (state.kleurtemperatuur && caps.ct) {
      var mirek = Math.round(1e6 / state.kleurtemperatuur);
      out.ct = Math.max(caps.ct.min, Math.min(caps.ct.max, mirek));
    }
    return out;
  }

  // Stand per lamp in een look: eerst 'lampen' op naam, dan 'patroon' (kleuren om en om), dan 'alle'.
  // Noemt een look alleen lampen op naam (geen 'alle' of 'patroon'), dan doen andere lampen niet mee: null.
  function lookStateFor(look, light, index) {
    var named = look.lampen && Object.keys(look.lampen).filter(function (n) {
      return n.toLowerCase() === String(light.name).toLowerCase();
    })[0];
    if (named) return look.lampen[named];
    if (look.lampen && !look.alle && !(look.patroon && look.patroon.length)) return null;
    var base = {};
    var alle = look.alle || {};
    for (var k in alle) base[k] = alle[k];
    if (look.patroon && look.patroon.length) {
      base.kleur = look.patroon[index % look.patroon.length];
      delete base.kleurtemperatuur;
    }
    return base;
  }

  // Zet elk showformaat om naar { looks, cues: [{t, look, overgang, label}], fx: [...] }.
  function normalize(show) {
    if (!show || !show.cues) throw new Error("De show heeft geen cues.");
    var fps = show.fps || FPS_DEFAULT;
    var looks = {}, order = [];
    Object.keys(show.looks || {}).forEach(function (n) { looks[n] = show.looks[n]; order.push(n); });
    var cues = show.cues.map(function (c, i) {
      var name = c.look;
      if (!name) { // oud formaat: stand staat in de cue zelf
        name = c.label || ("Cue " + (i + 1));
        while (looks[name] && looks[name] !== c) name += "*";
        looks[name] = c; if (order.indexOf(name) < 0) order.push(name);
      } else if (!looks[name]) {
        throw new Error("Cue " + (i + 1) + " gebruikt onbekende look '" + name + "'.");
      }
      return { index: i, t: c.tijd == null ? null : parseTime(c.tijd, fps), look: name,
               overgang: c.overgang != null ? c.overgang : 1, label: c.label || name };
    });
    var fx = (show.fx || []).map(function (f) {
      return { t: parseTime(f.tijd, fps), lampen: f.lampen, stand: f.stand, overgang: f.overgang || 0 };
    }).sort(function (a, b) { return a.t - b.t; });
    var pads = (show.pads || order).filter(function (n) { return looks[n]; });
    return { looks: looks, order: order, pads: pads, cues: cues, fx: fx, fps: fps };
  }

  function sceneName(show, lookName) {
    var prefix = show.scene_prefix || "KL";
    return (prefix + " " + lookName).slice(0, 32);
  }

  // Cues met tijd, gesorteerd: [{index, t, look, ...}]
  function timeline(norm) {
    return norm.cues.filter(function (c) { return c.t != null; }).sort(function (a, b) { return a.t - b.t; });
  }

  // Index in de tijdlijn van de laatste cue die op 'sec' actief is (-1 als nog geen).
  function activeAt(tl, sec) {
    var idx = -1;
    for (var i = 0; i < tl.length; i++) { if (tl[i].t <= sec + 1e-6) idx = i; else break; }
    return idx;
  }

  // Eerste fx-index met tijd >= sec
  function fxIndexAt(fx, sec) {
    var lo = 0, hi = fx.length;
    while (lo < hi) { var mid = (lo + hi) >> 1; if (fx[mid].t < sec) lo = mid + 1; else hi = mid; }
    return lo;
  }

  // Grootste aantal bridge-commando's binnen één seconde (scènewissels + lampcommando's).
  function peakLoad(norm) {
    var ev = [];
    timeline(norm).forEach(function (c) { ev.push(c.t); });
    norm.fx.forEach(function (f) { for (var i = 0; i < f.lampen.length; i++) ev.push(f.t); });
    ev.sort(function (a, b) { return a - b; });
    var peak = 0, j = 0;
    for (var i = 0; i < ev.length; i++) { while (ev[i] - ev[j] >= 1) j++; peak = Math.max(peak, i - j + 1); }
    return peak;
  }

  // Controleert de show en geeft waarschuwingen terug.
  function validateShow(show) {
    var norm = normalize(show);
    var warnings = [];
    var prev = null;
    norm.cues.forEach(function (c) {
      if (c.t == null) return;
      if (prev && c.t < prev.t) warnings.push("Cue " + (c.index + 1) + " (" + c.label + ") staat vóór de vorige cue.");
      else if (prev && c.t - prev.t < 0.4) warnings.push("Cue " + (c.index + 1) + " (" + c.label + ") volgt binnen 0,4 seconde op de vorige; de bridge kan dat niet bijhouden.");
      prev = c;
    });
    var peak = peakLoad(norm);
    if (peak > 10) warnings.push("Op het drukste moment gaan er " + peak + " commando's per seconde naar de bridge; Hue adviseert maximaal 10.");
    return warnings;
  }

  var api = {
    parseTime: parseTime, formatTimecode: formatTimecode, hexToXy: hexToXy, lightCaps: lightCaps,
    toLightState: toLightState, lookStateFor: lookStateFor, cueStateFor: lookStateFor, normalize: normalize,
    sceneName: sceneName, validateShow: validateShow, timeline: timeline, activeAt: activeAt,
    fxIndexAt: fxIndexAt, peakLoad: peakLoad
  };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.ShowCore = api;
})(this);

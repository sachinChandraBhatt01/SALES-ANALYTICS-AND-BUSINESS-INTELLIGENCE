// TEST STAND-IN for Chart.js (the real library could not be downloaded in the sandbox).
// It records every chart configuration, runs the tooltip / tick / plugin callbacks (to catch exceptions in our code),
// and paints simple coloured bars so that exported chart pictures are not blank. It does not test Chart.js rendering.
(function () {
  window.__charts = {}; window.__errors = []; window.__created = 0;
  const tryCall = (fn, ...a) => { try { return fn(...a); } catch (e) { window.__errors.push(String(e && e.message || e)); } };
  window.__live = {};
  class Chart {
    constructor(canvas, cfg) {
      this.canvas = canvas; this.config = cfg; this.ctx = canvas.getContext("2d"); window.__created++;
      this.width = canvas.width; this.height = canvas.height;
      this.isStub = true; this._record(true);
      if (canvas.id) window.__live[canvas.id] = this;
      this._live = true;
    }
    // data / options can be replaced and update() called, exactly like the real Chart.js ("update in place")
    get data() { return this.config.data; } set data(v) { this.config.data = v; }
    get options() { return this.config.options; } set options(v) { this.config.options = v; }
    _record(first) {
      const cfg = this.config, canvas = this.canvas;
      const o = cfg.options || {}, tt = ((o.plugins || {}).tooltip || {}).callbacks || {};
      (cfg.data.datasets || []).forEach((ds, j) => (ds.data || []).forEach((v, i) => {
        const ctx = { dataset: ds, datasetIndex: j, dataIndex: i, label: (cfg.data.labels || [])[i], parsed: cfg.type === "doughnut" || cfg.type === "pie" ? v : { x: v, y: v } };
        if (tt.label) tryCall(tt.label, ctx);
        if (tt.afterLabel) tryCall(tt.afterLabel, ctx);
        if (tt.title) tryCall(tt.title, [ctx]);
        if (tt.footer) tryCall(tt.footer, [ctx]);
        if (tt.afterBody) tryCall(tt.afterBody, [ctx]);
      }));
      Object.values(o.scales || {}).forEach((s) => s.ticks && s.ticks.callback && [0, 5, 1500, 2.5e6].forEach((v) => tryCall(s.ticks.callback, v)));
      (cfg.plugins || []).forEach((p) => p.beforeDraw && tryCall(p.beforeDraw, { ctx: this.ctx, width: canvas.width, height: canvas.height }));
      if (first) {
        const c = this.ctx, w = canvas.width, h = canvas.height, ds0 = (cfg.data.datasets || [])[0];
        if (ds0 && w && h) {
          const vals = ds0.data.filter((x) => x != null), max = Math.max(...vals.map(Math.abs), 1), n = vals.length || 1;
          c.fillStyle = typeof ds0.backgroundColor === "string" ? ds0.backgroundColor : (Array.isArray(ds0.backgroundColor) ? ds0.backgroundColor[0] : "#3b5bdb");
          vals.forEach((v, i) => { const bw = w / n * 0.7, bh = Math.abs(v) / max * h * 0.8; c.fillRect(i * w / n + w / n * 0.15, h - bh - h * 0.08, bw, bh); });
          c.fillStyle = "#555"; c.font = Math.round(h / 18) + "px sans-serif"; c.fillText("[chart stub] " + cfg.type + ": " + ((cfg.data.labels || []).slice(0, 4).join(", ")), 10, h * 0.07);
        }
      }
      const id = canvas.id || ("offscreen" + window.__created);
      window.__charts[id] = { type: cfg.type, labels: cfg.data.labels, datasets: cfg.data.datasets.map((d) => ({ label: d.label, data: d.data, type: d.type, backgroundColor: d.backgroundColor })), tickColor: (((o.scales || {}).x || {}).ticks || {}).color, legendColor: ((((o.plugins || {}).legend || {}).labels) || {}).color, font: o.font, offscreen: o.responsive === false, updates: ((window.__charts[id] || {}).updates || 0) + (first ? 0 : 1), labelsOn: !!(((o.plugins || {}).valueLabels) || {}).show };
    }
    destroy() { if (this.canvas.id) { delete window.__charts[this.canvas.id]; delete window.__live[this.canvas.id]; } this._live = false; }
    update() { this._record(false); } resize() {} render() {} draw() {}
  }
  // Test helpers: simulate a click / hover on item `i` of a chart (calls the chart's own onClick / onHover options)
  window.__click = (id, i, mods = {}) => { const ch = window.__live[id]; const f = ch && ch.config.options && ch.config.options.onClick; if (f) f({ native: mods }, [{ index: i, datasetIndex: 0 }], ch); return !!f; };
  window.__hover = (id, hit) => { const ch = window.__live[id]; const f = ch && ch.config.options && ch.config.options.onHover; if (f) f({}, hit ? [{ index: 0 }] : [], ch); return ch ? ch.canvas.style.cursor : null; };
  Chart.defaults = { color: "", borderColor: "", font: {} };
  window.Chart = Chart;
})();

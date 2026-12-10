// Small map: real OpenStreetMap-style tiles when online, a drawn street grid underneath when tiles are blocked or offline.
// BRMap.draw(el, { pins:[{lat,lng,kind,label}], route:[[lat,lng],...], tileUrl, tiles:true })
(function () {
  var T = 256;
  function px(lat, lng, z) { var s = T * Math.pow(2, z), r = lat * Math.PI / 180; return { x: (lng + 180) / 360 * s, y: (1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2 * s }; }
  var ICON = {
    pickup: '<circle r="9" fill="#1FAA45" stroke="#fff" stroke-width="3"/>',
    dest: '<path d="M0-26a10 10 0 0 1 10 10c0 8-10 18-10 18s-10-10-10-18a10 10 0 0 1 10-10z" fill="#4A1FA5" stroke="#fff" stroke-width="2"/><circle cy="-16" r="4" fill="#fff"/>',
    car: '<circle r="14" fill="#F5B700" stroke="#fff" stroke-width="3"/><path d="M-7 2v-4l2-4h10l2 4v4zM-5 4a1.6 1.6 0 1 0 .01 0M5 4a1.6 1.6 0 1 0 .01 0" fill="#1A1400"/>',
    me: '<circle r="16" fill="#4A1FA5" opacity=".18"/><circle r="7" fill="#4A1FA5" stroke="#fff" stroke-width="3"/>'
  };
  function draw(el, o) {
    o = o || {}; var W = el.clientWidth || 360, H = el.clientHeight || 360, pins = (o.pins || []).filter(function (p) { return p && p.lat != null }), route = o.route || [];
    var pts = pins.map(function (p) { return [p.lat, p.lng] }).concat(route);
    if (!pts.length) pts = [[o.center ? o.center.lat : 7.34, o.center ? o.center.lng : -2.33]];
    var z = 16;
    function bbox(zz) { var xs = [], ys = []; pts.forEach(function (p) { var q = px(p[0], p[1], zz); xs.push(q.x); ys.push(q.y) }); return { x0: Math.min.apply(0, xs), x1: Math.max.apply(0, xs), y0: Math.min.apply(0, ys), y1: Math.max.apply(0, ys) } }
    for (; z > 3; z--) { var b = bbox(z); if (b.x1 - b.x0 < W - 90 && b.y1 - b.y0 < H - 150) break }
    var b = bbox(z), cx = (b.x0 + b.x1) / 2, cy = (b.y0 + b.y1) / 2 - 20, ox = cx - W / 2, oy = cy - H / 2;
    var h = '<div class="mapgrid"></div>';
    if (o.tiles !== false && o.tileUrl && navigator.onLine !== false) {
      var tx0 = Math.floor(ox / T), tx1 = Math.floor((ox + W) / T), ty0 = Math.floor(oy / T), ty1 = Math.floor((oy + H) / T), n = Math.pow(2, z);
      for (var x = tx0; x <= tx1; x++) for (var y = ty0; y <= ty1; y++) {
        if (y < 0 || y >= n) continue;
        h += '<img class="tile" alt="" loading="lazy" referrerpolicy="no-referrer" style="left:' + Math.round(x * T - ox) + 'px;top:' + Math.round(y * T - oy) + 'px" src="' + o.tileUrl.replace("{z}", z).replace("{x}", ((x % n) + n) % n).replace("{y}", y) + '" onerror="this.remove()">';
      }
    }
    var svg = '<svg width="' + W + '" height="' + H + '" viewBox="0 0 ' + W + ' ' + H + '">';
    if (route.length > 1) svg += '<polyline fill="none" stroke="#4A1FA5" stroke-width="5" stroke-linecap="round" stroke-linejoin="round" points="' + route.map(function (p) { var q = px(p[0], p[1], z); return Math.round(q.x - ox) + "," + Math.round(q.y - oy) }).join(" ") + '"/>';
    pins.forEach(function (p) { var q = px(p.lat, p.lng, z); svg += '<g transform="translate(' + Math.round(q.x - ox) + ' ' + Math.round(q.y - oy) + ')" class="pin ' + p.kind + '">' + (ICON[p.kind] || ICON.me) + '</g>' });
    el.innerHTML = h + svg + '</svg>' + (o.tiles !== false && o.attribution ? '<span class="attr">' + o.attribution + '</span>' : '');
  }
  window.BRMap = { draw: draw };
})();

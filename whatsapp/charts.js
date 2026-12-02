/* PG Manager V2 — D3: tiny SVG bar chart for owner trend questions.
   Pure: series in, SVG string out. The chart is sent as a document so
   the chat renders the numbers' shape without any external service. */
"use strict";

function trendChartSvg(series) {
  const W = 360, H = 200, pad = 36;
  const bars = series.length;
  const max = Math.max(1, ...series.map((s) => s.collected));
  const bw = bars ? (W - pad * 2) / bars : 0;
  const parts = [];
  parts.push('<svg xmlns="http://www.w3.org/2000/svg" width="' + W + '" height="' + H + '" viewBox="0 0 ' + W + ' ' + H + '">');
  parts.push('<rect width="' + W + '" height="' + H + '" fill="#ffffff"/>');
  for (let i = 0; i < bars; i++) {
    const s = series[i];
    const h = Math.round(((H - pad * 2) * s.collected) / max);
    const x = Math.round(pad + i * bw + bw * 0.15);
    const y = H - pad - h;
    parts.push('<rect x="' + x + '" y="' + y + '" width="' + Math.round(bw * 0.7) + '" height="' + h + '" fill="#2563eb"/>');
    parts.push('<text x="' + Math.round(pad + i * bw + bw / 2) + '" y="' + (H - pad + 14) + '" font-size="10" text-anchor="middle" fill="#334155">' + s.month.slice(2) + '</text>');
    parts.push('<text x="' + Math.round(pad + i * bw + bw / 2) + '" y="' + (y - 4) + '" font-size="9" text-anchor="middle" fill="#334155">' + s.collected + '</text>');
  }
  parts.push('</svg>');
  return parts.join("");
}

module.exports = { trendChartSvg };

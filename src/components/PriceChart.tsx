import React from 'react';

interface PricePoint {
  time: string;
  price: number;
  ema20: number;
  ema50: number;
  ema200: number;
}

interface PriceChartProps {
  symbol: string;
  data: PricePoint[];
  decimals: number;
}

export const PriceChart: React.FC<PriceChartProps> = ({ symbol, data, decimals }) => {
  if (!data || data.length < 2) {
    return (
      <div className="h-64 flex items-center justify-center border border-slate-200 rounded-lg bg-slate-50 text-sm text-slate-500">
        No live candle series available for {symbol}. Run a market scan when MT5 is connected.
      </div>
    );
  }

  const width = 760;
  const height = 240;
  const padLeft = 16;
  const padRight = 72;
  const padTop = 16;
  const padBottom = 28;
  const plotW = width - padLeft - padRight;
  const plotH = height - padTop - padBottom;

  const allValues = data.flatMap((d) => [d.price, d.ema20, d.ema50, d.ema200]);
  const rawMin = Math.min(...allValues);
  const rawMax = Math.max(...allValues);
  const padding = (rawMax - rawMin) * 0.15 || 0.0005;
  const minVal = rawMin - padding;
  const maxVal = rawMax + padding;
  const range = maxVal - minVal || 1;

  const xFor = (i: number) => padLeft + (i / (data.length - 1)) * plotW;
  const yFor = (val: number) => padTop + (1 - (val - minVal) / range) * plotH;

  const buildPath = (accessor: (d: PricePoint) => number) =>
    data
      .map((d, i) => `${i === 0 ? 'M' : 'L'} ${xFor(i).toFixed(1)} ${yFor(accessor(d)).toFixed(1)}`)
      .join(' ');

  const pricePath = buildPath((d) => d.price);
  const ema20Path = buildPath((d) => d.ema20);
  const ema50Path = buildPath((d) => d.ema50);
  const ema200Path = buildPath((d) => d.ema200);

  const areaPath = `${pricePath} L ${xFor(data.length - 1).toFixed(1)} ${(
    padTop + plotH
  ).toFixed(1)} L ${xFor(0).toFixed(1)} ${(padTop + plotH).toFixed(1)} Z`;

  const yTicks = [0, 0.25, 0.5, 0.75, 1].map((t) => {
    const val = maxVal - t * range;
    return { y: padTop + t * plotH, label: val.toFixed(decimals) };
  });

  const xIndices = [
    0,
    Math.floor((data.length - 1) / 3),
    Math.floor(((data.length - 1) * 2) / 3),
    data.length - 1,
  ];
  const latest = data[data.length - 1];

  return (
    <div className="w-full">
      <div className="flex flex-wrap items-center justify-between gap-4 mb-3">
        <div className="flex items-baseline gap-3">
          <span className="text-base font-semibold text-slate-900">{symbol}</span>
          <span className="font-mono tabular-nums text-sm font-medium text-slate-900">
            {latest.price.toFixed(decimals)}
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-4 text-xs text-slate-600">
          <span className="flex items-center gap-1.5">
            <span className="inline-block w-3 h-0.5 bg-slate-900" aria-hidden="true" />
            Close
          </span>
          <span className="flex items-center gap-1.5">
            <span className="inline-block w-3 h-0.5 bg-sky-600" aria-hidden="true" />
            EMA 20
          </span>
          <span className="flex items-center gap-1.5">
            <span className="inline-block w-3 h-0.5 bg-amber-600" aria-hidden="true" />
            EMA 50
          </span>
          <span className="flex items-center gap-1.5">
            <span className="inline-block w-3 h-0.5 bg-slate-400" aria-hidden="true" />
            EMA 200
          </span>
        </div>
      </div>

      <svg
        viewBox={`0 0 ${width} ${height}`}
        className="w-full h-60 select-none overflow-visible"
        role="img"
        aria-label={`${symbol} price and EMA 20/50/200 chart`}
      >
        <defs>
          <linearGradient id="priceArea" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="#0F172A" stopOpacity="0.08" />
            <stop offset="100%" stopColor="#0F172A" stopOpacity="0.0" />
          </linearGradient>
        </defs>

        {yTicks.map((tick, i) => (
          <g key={i}>
            <line
              x1={padLeft}
              y1={tick.y}
              x2={padLeft + plotW}
              y2={tick.y}
              stroke="#E2E8F0"
              strokeDasharray="3 3"
              strokeWidth="1"
            />
            <text
              x={padLeft + plotW + 8}
              y={tick.y + 3}
              className="fill-slate-500 font-mono text-[10px]"
            >
              {tick.label}
            </text>
          </g>
        ))}

        <path d={areaPath} fill="url(#priceArea)" />
        <path d={ema200Path} fill="none" stroke="#94A3B8" strokeWidth="1.25" strokeDasharray="2 2" />
        <path d={ema50Path} fill="none" stroke="#D97706" strokeWidth="1.5" strokeDasharray="4 2" />
        <path d={ema20Path} fill="none" stroke="#0284C7" strokeWidth="1.75" />
        <path d={pricePath} fill="none" stroke="#0F172A" strokeWidth="2" />

        <circle cx={xFor(data.length - 1)} cy={yFor(latest.price)} r="3.5" fill="#0F172A" />

        {xIndices.map((idx) => (
          <text
            key={idx}
            x={xFor(idx)}
            y={height - 6}
            textAnchor={idx === 0 ? 'start' : idx === data.length - 1 ? 'end' : 'middle'}
            className="fill-slate-400 font-mono text-[10px]"
          >
            {data[idx]?.time}
          </text>
        ))}
      </svg>
    </div>
  );
};

#!/usr/bin/env node

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

// ─── Binance API Base ─────────────────────────────────────────────────────────

const BINANCE_BASE = "https://api.binance.com";

async function binanceFetch(endpoint: string, params: Record<string, string> = {}): Promise<unknown> {
  const url = new URL(`${BINANCE_BASE}${endpoint}`);
  Object.entries(params).forEach(([k, v]) => url.searchParams.set(k, v));
  const res = await fetch(url.toString());
  if (!res.ok) throw new Error(`Binance API error: ${res.status} ${res.statusText}`);
  return res.json();
}

// ─── Technical Indicators ────────────────────────────────────────────────────

function calcSMA(closes: number[], period: number): number | null {
  if (closes.length < period) return null;
  const slice = closes.slice(-period);
  return slice.reduce((a, b) => a + b, 0) / period;
}

function calcEMA(closes: number[], period: number): number | null {
  if (closes.length < period) return null;
  const k = 2 / (period + 1);
  let ema = closes.slice(0, period).reduce((a, b) => a + b, 0) / period;
  for (let i = period; i < closes.length; i++) {
    ema = closes[i] * k + ema * (1 - k);
  }
  return ema;
}

function calcRSI(closes: number[], period = 14): number | null {
  if (closes.length < period + 1) return null;
  const changes = closes.slice(1).map((c, i) => c - closes[i]);
  let gains = 0, losses = 0;
  changes.slice(0, period).forEach(c => {
    if (c > 0) gains += c;
    else losses -= c;
  });
  let avgGain = gains / period;
  let avgLoss = losses / period;
  for (let i = period; i < changes.length; i++) {
    const c = changes[i];
    avgGain = (avgGain * (period - 1) + (c > 0 ? c : 0)) / period;
    avgLoss = (avgLoss * (period - 1) + (c < 0 ? -c : 0)) / period;
  }
  if (avgLoss === 0) return 100;
  const rs = avgGain / avgLoss;
  return 100 - 100 / (1 + rs);
}

function calcMACD(closes: number[]): { macd: number; signal: number; histogram: number } | null {
  const ema12 = calcEMA(closes, 12);
  const ema26 = calcEMA(closes, 26);
  if (ema12 === null || ema26 === null) return null;
  const macdLine = ema12 - ema26;

  // Signal line: 9-period EMA of MACD
  // Approximate using last values
  const macdValues: number[] = [];
  for (let i = 26; i <= closes.length; i++) {
    const e12 = calcEMA(closes.slice(0, i), 12);
    const e26 = calcEMA(closes.slice(0, i), 26);
    if (e12 !== null && e26 !== null) macdValues.push(e12 - e26);
  }
  const signal = calcEMA(macdValues, 9);
  if (signal === null) return null;
  return { macd: macdLine, signal, histogram: macdLine - signal };
}

function calcBollingerBands(closes: number[], period = 20, stdDev = 2): { upper: number; middle: number; lower: number } | null {
  if (closes.length < period) return null;
  const slice = closes.slice(-period);
  const middle = slice.reduce((a, b) => a + b, 0) / period;
  const variance = slice.reduce((a, b) => a + Math.pow(b - middle, 2), 0) / period;
  const std = Math.sqrt(variance);
  return { upper: middle + stdDev * std, middle, lower: middle - stdDev * std };
}

function calcATR(highs: number[], lows: number[], closes: number[], period = 14): number | null {
  if (closes.length < period + 1) return null;
  const trs: number[] = [];
  for (let i = 1; i < closes.length; i++) {
    const tr = Math.max(
      highs[i] - lows[i],
      Math.abs(highs[i] - closes[i - 1]),
      Math.abs(lows[i] - closes[i - 1])
    );
    trs.push(tr);
  }
  return trs.slice(-period).reduce((a, b) => a + b, 0) / period;
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

function fmt(n: number, decimals = 2): string {
  return n.toFixed(decimals);
}

function rsiLabel(rsi: number): string {
  if (rsi >= 80) return "Extremely Overbought 🔴";
  if (rsi >= 70) return "Overbought 🟠";
  if (rsi >= 60) return "Slightly Overbought 🟡";
  if (rsi >= 40) return "Neutral ⚪";
  if (rsi >= 30) return "Slightly Oversold 🟡";
  if (rsi >= 20) return "Oversold 🟢";
  return "Extremely Oversold 🟢";
}

function trendLabel(ema20: number | null, ema50: number | null, price: number): string {
  if (!ema20 || !ema50) return "Unknown";
  if (price > ema20 && ema20 > ema50) return "Strong Uptrend 📈";
  if (price > ema20 && ema20 < ema50) return "Weak Uptrend 📈";
  if (price < ema20 && ema20 < ema50) return "Strong Downtrend 📉";
  if (price < ema20 && ema20 > ema50) return "Weak Downtrend 📉";
  return "Sideways ↔️";
}

// ─── MCP Server ──────────────────────────────────────────────────────────────

const server = new McpServer({
  name: "binance-trading-advisor",
  version: "1.0.0",
});

// ─── Tool 1: Get Current Price ────────────────────────────────────────────────

server.tool(
  "get_price",
  "Get the current price of a trading pair on Binance (e.g. BTCUSDT, ETHUSDT, SOLUSDT)",
  {
    symbol: z.string().describe("Trading pair symbol, e.g. BTCUSDT"),
  },
  async ({ symbol }) => {
    try {
      const data = await binanceFetch("/api/v3/ticker/price", { symbol: symbol.toUpperCase() }) as { symbol: string; price: string };
      return {
        content: [{
          type: "text" as const,
          text: JSON.stringify({ symbol: data.symbol, price: parseFloat(data.price), currency: "USDT" }, null, 2),
        }],
      };
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      return { content: [{ type: "text" as const, text: `Error: ${message}` }] };
    }
  }
);

// ─── Tool 2: Get 24h Stats ───────────────────────────────────────────────────

server.tool(
  "get_24h_stats",
  "Get 24-hour trading statistics for a symbol including price change, volume, high/low",
  {
    symbol: z.string().describe("Trading pair symbol, e.g. BTCUSDT"),
  },
  async ({ symbol }) => {
    try {
      const data = await binanceFetch("/api/v3/ticker/24hr", { symbol: symbol.toUpperCase() }) as Record<string, string>;
      const result = {
        symbol: data.symbol,
        currentPrice: parseFloat(data.lastPrice),
        priceChange: parseFloat(data.priceChange),
        priceChangePercent: parseFloat(data.priceChangePercent),
        high24h: parseFloat(data.highPrice),
        low24h: parseFloat(data.lowPrice),
        volume24h: parseFloat(data.volume),
        quoteVolume24h: parseFloat(data.quoteVolume),
        openPrice: parseFloat(data.openPrice),
        trades24h: parseInt(data.count),
      };
      return {
        content: [{
          type: "text" as const,
          text: JSON.stringify(result, null, 2),
        }],
      };
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      return { content: [{ type: "text" as const, text: `Error: ${message}` }] };
    }
  }
);

// ─── Tool 3: Get Candlestick Data ────────────────────────────────────────────

server.tool(
  "get_klines",
  "Get candlestick/OHLCV data for technical analysis. Use this to analyze price trends.",
  {
    symbol: z.string().describe("Trading pair symbol, e.g. BTCUSDT"),
    interval: z.enum(["1m", "5m", "15m", "30m", "1h", "4h", "1d", "1w"]).describe("Candlestick interval"),
    limit: z.number().optional().default(100).describe("Number of candles (max 500, default 100)"),
  },
  async ({ symbol, interval, limit }) => {
    try {
      const data = await binanceFetch("/api/v3/klines", {
        symbol: symbol.toUpperCase(),
        interval,
        limit: String(Math.min(limit ?? 100, 500)),
      }) as unknown[][];

      const candles = data.map(k => ({
        openTime: new Date(k[0] as number).toISOString(),
        open: parseFloat(k[1] as string),
        high: parseFloat(k[2] as string),
        low: parseFloat(k[3] as string),
        close: parseFloat(k[4] as string),
        volume: parseFloat(k[5] as string),
      }));

      return {
        content: [{
          type: "text" as const,
          text: JSON.stringify({ symbol, interval, count: candles.length, candles }, null, 2),
        }],
      };
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      return { content: [{ type: "text" as const, text: `Error: ${message}` }] };
    }
  }
);

// ─── Tool 4: Get Order Book ──────────────────────────────────────────────────

server.tool(
  "get_orderbook",
  "Get the order book (bids and asks) to analyze buy/sell pressure for a trading pair",
  {
    symbol: z.string().describe("Trading pair symbol, e.g. BTCUSDT"),
    limit: z.number().optional().default(20).describe("Number of bids/asks (5, 10, 20, 50, 100)"),
  },
  async ({ symbol, limit }) => {
    try {
      const data = await binanceFetch("/api/v3/depth", {
        symbol: symbol.toUpperCase(),
        limit: String(limit ?? 20),
      }) as { bids: string[][]; asks: string[][] };

      const bids = data.bids.map(([price, qty]) => ({ price: parseFloat(price), quantity: parseFloat(qty) }));
      const asks = data.asks.map(([price, qty]) => ({ price: parseFloat(price), quantity: parseFloat(qty) }));

      const totalBidVolume = bids.reduce((a, b) => a + b.quantity * b.price, 0);
      const totalAskVolume = asks.reduce((a, b) => a + b.quantity * b.price, 0);
      const ratio = totalBidVolume / totalAskVolume;

      const pressure = ratio > 1.5 ? "Strong Buy Pressure 🟢" :
        ratio > 1.1 ? "Moderate Buy Pressure 🟡" :
        ratio < 0.67 ? "Strong Sell Pressure 🔴" :
        ratio < 0.9 ? "Moderate Sell Pressure 🟠" : "Balanced ⚪";

      return {
        content: [{
          type: "text" as const,
          text: JSON.stringify({
            symbol,
            topBid: bids[0],
            topAsk: asks[0],
            spread: asks[0].price - bids[0].price,
            spreadPercent: ((asks[0].price - bids[0].price) / bids[0].price * 100).toFixed(4),
            totalBidVolume: fmt(totalBidVolume),
            totalAskVolume: fmt(totalAskVolume),
            bidAskRatio: fmt(ratio, 3),
            pressure,
            bids: bids.slice(0, 5),
            asks: asks.slice(0, 5),
          }, null, 2),
        }],
      };
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      return { content: [{ type: "text" as const, text: `Error: ${message}` }] };
    }
  }
);

// ─── Tool 5: Get Technical Indicators ────────────────────────────────────────

server.tool(
  "get_indicators",
  "Calculate technical indicators (RSI, MACD, EMA, Bollinger Bands, ATR) for a trading pair",
  {
    symbol: z.string().describe("Trading pair symbol, e.g. BTCUSDT"),
    interval: z.enum(["15m", "1h", "4h", "1d"]).describe("Timeframe for analysis"),
  },
  async ({ symbol, interval }) => {
    try {
      const data = await binanceFetch("/api/v3/klines", {
        symbol: symbol.toUpperCase(),
        interval,
        limit: "200",
      }) as unknown[][];

      const closes = data.map(k => parseFloat(k[4] as string));
      const highs = data.map(k => parseFloat(k[2] as string));
      const lows = data.map(k => parseFloat(k[3] as string));
      const volumes = data.map(k => parseFloat(k[5] as string));

      const price = closes[closes.length - 1];
      const rsi = calcRSI(closes);
      const ema20 = calcEMA(closes, 20);
      const ema50 = calcEMA(closes, 50);
      const ema200 = calcEMA(closes, 200);
      const sma20 = calcSMA(closes, 20);
      const macd = calcMACD(closes);
      const bb = calcBollingerBands(closes);
      const atr = calcATR(highs, lows, closes);

      // Volume analysis
      const avgVolume = volumes.slice(-20).reduce((a, b) => a + b, 0) / 20;
      const currentVolume = volumes[volumes.length - 1];
      const volumeRatio = currentVolume / avgVolume;

      // Bollinger Band position
      let bbPosition = "Middle";
      if (bb) {
        if (price > bb.upper) bbPosition = "Above Upper Band (Overbought)";
        else if (price < bb.lower) bbPosition = "Below Lower Band (Oversold)";
        else if (price > bb.middle) bbPosition = "Upper Half";
        else bbPosition = "Lower Half";
      }

      const result = {
        symbol,
        interval,
        currentPrice: price,
        trend: trendLabel(ema20, ema50, price),
        indicators: {
          RSI: rsi !== null ? { value: fmt(rsi), interpretation: rsiLabel(rsi) } : null,
          MACD: macd !== null ? {
            macd: fmt(macd.macd, 4),
            signal: fmt(macd.signal, 4),
            histogram: fmt(macd.histogram, 4),
            interpretation: macd.histogram > 0 ? "Bullish 🟢" : "Bearish 🔴",
          } : null,
          EMA: {
            ema20: ema20 !== null ? fmt(ema20) : null,
            ema50: ema50 !== null ? fmt(ema50) : null,
            ema200: ema200 !== null ? fmt(ema200) : null,
            priceVsEMA20: ema20 ? (price > ema20 ? "Above ✅" : "Below ❌") : null,
            priceVsEMA50: ema50 ? (price > ema50 ? "Above ✅" : "Below ❌") : null,
            priceVsEMA200: ema200 ? (price > ema200 ? "Above ✅" : "Below ❌") : null,
          },
          SMA20: sma20 !== null ? fmt(sma20) : null,
          BollingerBands: bb !== null ? {
            upper: fmt(bb.upper),
            middle: fmt(bb.middle),
            lower: fmt(bb.lower),
            position: bbPosition,
            bandwidth: fmt((bb.upper - bb.lower) / bb.middle * 100) + "%",
          } : null,
          ATR: atr !== null ? {
            value: fmt(atr),
            percentOfPrice: fmt(atr / price * 100) + "%",
            interpretation: atr / price > 0.03 ? "High Volatility ⚠️" : atr / price > 0.015 ? "Medium Volatility" : "Low Volatility",
          } : null,
          Volume: {
            current: fmt(currentVolume),
            average20: fmt(avgVolume),
            ratio: fmt(volumeRatio, 2),
            interpretation: volumeRatio > 2 ? "Very High Volume 🔥" : volumeRatio > 1.5 ? "High Volume" : volumeRatio < 0.5 ? "Low Volume" : "Normal Volume",
          },
        },
        disclaimer: "⚠️ This is technical analysis only. Not financial advice. Always do your own research and never invest more than you can afford to lose.",
      };

      return {
        content: [{
          type: "text" as const,
          text: JSON.stringify(result, null, 2),
        }],
      };
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      return { content: [{ type: "text" as const, text: `Error: ${message}` }] };
    }
  }
);

// ─── Tool 6: Full Trading Analysis ───────────────────────────────────────────

server.tool(
  "analyze_trading_opportunity",
  "Run a complete trading analysis combining price, 24h stats, order book, and technical indicators to give a comprehensive trading assessment",
  {
    symbol: z.string().describe("Trading pair symbol, e.g. BTCUSDT"),
    interval: z.enum(["15m", "1h", "4h", "1d"]).describe("Primary timeframe for analysis"),
  },
  async ({ symbol, interval }) => {
    try {
      const sym = symbol.toUpperCase();

      // Fetch all data in parallel
      const [ticker, stats, klines, depth] = await Promise.all([
        binanceFetch("/api/v3/ticker/price", { symbol: sym }) as Promise<{ price: string }>,
        binanceFetch("/api/v3/ticker/24hr", { symbol: sym }) as Promise<Record<string, string>>,
        binanceFetch("/api/v3/klines", { symbol: sym, interval, limit: "200" }) as Promise<unknown[][]>,
        binanceFetch("/api/v3/depth", { symbol: sym, limit: "20" }) as Promise<{ bids: string[][]; asks: string[][] }>,
      ]);

      const price = parseFloat(ticker.price);
      const closes = klines.map(k => parseFloat(k[4] as string));
      const highs = klines.map(k => parseFloat(k[2] as string));
      const lows = klines.map(k => parseFloat(k[3] as string));
      const volumes = klines.map(k => parseFloat(k[5] as string));

      const rsi = calcRSI(closes);
      const ema20 = calcEMA(closes, 20);
      const ema50 = calcEMA(closes, 50);
      const ema200 = calcEMA(closes, 200);
      const macd = calcMACD(closes);
      const bb = calcBollingerBands(closes);
      const atr = calcATR(highs, lows, closes);

      // Order book pressure
      const bids = depth.bids.map(([p, q]) => ({ price: parseFloat(p), qty: parseFloat(q) }));
      const asks = depth.asks.map(([p, q]) => ({ price: parseFloat(p), qty: parseFloat(q) }));
      const bidVol = bids.reduce((a, b) => a + b.price * b.qty, 0);
      const askVol = asks.reduce((a, b) => a + b.price * b.qty, 0);
      const bookRatio = bidVol / askVol;

      // Scoring system (-3 to +3 per signal)
      let score = 0;
      const signals: string[] = [];

      // RSI signals
      if (rsi !== null) {
        if (rsi < 30) { score += 2; signals.push(`RSI ${fmt(rsi)} — Oversold (Bullish)`); }
        else if (rsi < 40) { score += 1; signals.push(`RSI ${fmt(rsi)} — Approaching Oversold`); }
        else if (rsi > 70) { score -= 2; signals.push(`RSI ${fmt(rsi)} — Overbought (Bearish)`); }
        else if (rsi > 60) { score -= 1; signals.push(`RSI ${fmt(rsi)} — Approaching Overbought`); }
        else { signals.push(`RSI ${fmt(rsi)} — Neutral`); }
      }

      // MACD signals
      if (macd !== null) {
        if (macd.histogram > 0 && macd.macd > 0) { score += 2; signals.push("MACD Bullish (above signal & zero)"); }
        else if (macd.histogram > 0) { score += 1; signals.push("MACD Bullish (above signal)"); }
        else if (macd.histogram < 0 && macd.macd < 0) { score -= 2; signals.push("MACD Bearish (below signal & zero)"); }
        else { score -= 1; signals.push("MACD Bearish (below signal)"); }
      }

      // EMA signals
      if (ema20 && ema50) {
        if (price > ema20 && ema20 > ema50) { score += 2; signals.push("Price above EMA20 > EMA50 (Strong Uptrend)"); }
        else if (price > ema20) { score += 1; signals.push("Price above EMA20"); }
        else if (price < ema20 && ema20 < ema50) { score -= 2; signals.push("Price below EMA20 < EMA50 (Strong Downtrend)"); }
        else { score -= 1; signals.push("Price below EMA20"); }
      }

      if (ema200) {
        if (price > ema200) { score += 1; signals.push("Price above EMA200 (Long-term Bullish)"); }
        else { score -= 1; signals.push("Price below EMA200 (Long-term Bearish)"); }
      }

      // Bollinger Band signals
      if (bb) {
        if (price < bb.lower) { score += 2; signals.push("Price below Bollinger Lower Band (Oversold)"); }
        else if (price > bb.upper) { score -= 2; signals.push("Price above Bollinger Upper Band (Overbought)"); }
        else { signals.push("Price within Bollinger Bands"); }
      }

      // Order book signals
      if (bookRatio > 1.3) { score += 1; signals.push(`Order Book Bullish (bid/ask ratio: ${fmt(bookRatio, 2)})`); }
      else if (bookRatio < 0.77) { score -= 1; signals.push(`Order Book Bearish (bid/ask ratio: ${fmt(bookRatio, 2)})`); }

      // 24h trend
      const change24h = parseFloat(stats.priceChangePercent);
      if (change24h > 5) { score += 1; signals.push(`Strong 24h momentum (+${fmt(change24h)}%)`); }
      else if (change24h < -5) { score -= 1; signals.push(`Negative 24h momentum (${fmt(change24h)}%)`); }

      // Overall recommendation
      const maxScore = 12;
      const normalizedScore = score / maxScore;

      let recommendation: string;
      let action: string;
      if (normalizedScore > 0.4) { recommendation = "STRONG BUY 🟢🟢"; action = "Multiple bullish signals align. Consider entering a long position."; }
      else if (normalizedScore > 0.2) { recommendation = "BUY 🟢"; action = "More bullish than bearish signals. Consider a small long position."; }
      else if (normalizedScore > -0.2) { recommendation = "NEUTRAL ⚪"; action = "Mixed signals. Wait for clearer direction before entering."; }
      else if (normalizedScore > -0.4) { recommendation = "SELL 🔴"; action = "More bearish than bullish signals. Consider reducing exposure."; }
      else { recommendation = "STRONG SELL 🔴🔴"; action = "Multiple bearish signals align. Consider exiting or shorting."; }

      // Support & Resistance
      const recentHighs = highs.slice(-50);
      const recentLows = lows.slice(-50);
      const resistance = Math.max(...recentHighs);
      const support = Math.min(...recentLows);

      // Stop loss & take profit suggestions
      const stopLoss = atr ? price - (atr * 2) : price * 0.97;
      const takeProfit1 = atr ? price + (atr * 2) : price * 1.03;
      const takeProfit2 = atr ? price + (atr * 4) : price * 1.06;
      const riskRewardRatio = (takeProfit1 - price) / (price - stopLoss);

      return {
        content: [{
          type: "text" as const,
          text: JSON.stringify({
            symbol: sym,
            interval,
            timestamp: new Date().toISOString(),
            price: {
              current: price,
              change24h: `${fmt(change24h)}%`,
              high24h: parseFloat(stats.highPrice),
              low24h: parseFloat(stats.lowPrice),
            },
            recommendation,
            action,
            score: `${score}/${maxScore}`,
            signals,
            levels: {
              resistance: fmt(resistance),
              support: fmt(support),
              suggestedStopLoss: fmt(stopLoss),
              suggestedTakeProfit1: fmt(takeProfit1),
              suggestedTakeProfit2: fmt(takeProfit2),
              riskRewardRatio: fmt(riskRewardRatio, 2),
            },
            keyIndicators: {
              RSI: rsi ? fmt(rsi) : "N/A",
              MACD: macd ? (macd.histogram > 0 ? "Bullish" : "Bearish") : "N/A",
              trend: trendLabel(ema20, ema50, price),
              volatility: atr ? `${fmt(atr / price * 100)}%` : "N/A",
              orderBookPressure: bookRatio > 1.1 ? "Buy" : bookRatio < 0.9 ? "Sell" : "Neutral",
            },
            disclaimer: "⚠️ IMPORTANT: This is algorithmic technical analysis only and NOT financial advice. Cryptocurrency trading involves significant risk. Never invest more than you can afford to lose. Always do your own research (DYOR).",
          }, null, 2),
        }],
      };
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      return { content: [{ type: "text" as const, text: `Error: ${message}` }] };
    }
  }
);

// ─── Tool 7: Get Top Movers ───────────────────────────────────────────────────

server.tool(
  "get_top_movers",
  "Get the top gaining and losing cryptocurrencies in the last 24 hours on Binance",
  {
    limit: z.number().optional().default(5).describe("Number of top gainers/losers to return (default 5)"),
    quoteAsset: z.enum(["USDT", "BTC", "ETH", "BNB"]).optional().default("USDT").describe("Quote asset to filter by"),
  },
  async ({ limit, quoteAsset }) => {
    try {
      const data = await binanceFetch("/api/v3/ticker/24hr") as Array<Record<string, string>>;

      const filtered = data
        .filter(t => t.symbol.endsWith(quoteAsset ?? "USDT") && parseFloat(t.quoteVolume) > 1000000)
        .map(t => ({
          symbol: t.symbol,
          price: parseFloat(t.lastPrice),
          change: parseFloat(t.priceChangePercent),
          volume: parseFloat(t.quoteVolume),
        }));

      const sorted = [...filtered].sort((a, b) => b.change - a.change);
      const gainers = sorted.slice(0, limit ?? 5);
      const losers = sorted.slice(-( limit ?? 5)).reverse();

      return {
        content: [{
          type: "text" as const,
          text: JSON.stringify({
            quoteAsset,
            topGainers: gainers.map(t => ({
              symbol: t.symbol,
              price: t.price,
              change24h: `+${fmt(t.change)}%`,
              volume: `$${(t.volume / 1_000_000).toFixed(1)}M`,
            })),
            topLosers: losers.map(t => ({
              symbol: t.symbol,
              price: t.price,
              change24h: `${fmt(t.change)}%`,
              volume: `$${(t.volume / 1_000_000).toFixed(1)}M`,
            })),
          }, null, 2),
        }],
      };
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      return { content: [{ type: "text" as const, text: `Error: ${message}` }] };
    }
  }
);

// ─── Tool 8: Get Market Overview ─────────────────────────────────────────────

server.tool(
  "get_market_overview",
  "Get a quick overview of the overall crypto market by checking BTC, ETH, BNB, SOL prices and dominance",
  {},
  async () => {
    try {
      const symbols = ["BTCUSDT", "ETHUSDT", "BNBUSDT", "SOLUSDT", "XRPUSDT", "ADAUSDT"];
      const data = await Promise.all(
        symbols.map(s => binanceFetch("/api/v3/ticker/24hr", { symbol: s }) as Promise<Record<string, string>>)
      );

      const market = data.map(t => ({
        symbol: t.symbol.replace("USDT", ""),
        price: parseFloat(t.lastPrice),
        change24h: `${parseFloat(t.priceChangePercent) >= 0 ? "+" : ""}${fmt(parseFloat(t.priceChangePercent))}%`,
        volume24h: `$${(parseFloat(t.quoteVolume) / 1_000_000).toFixed(0)}M`,
        sentiment: parseFloat(t.priceChangePercent) > 3 ? "Bullish 🟢" :
          parseFloat(t.priceChangePercent) > 0 ? "Slightly Bullish 🟡" :
          parseFloat(t.priceChangePercent) > -3 ? "Slightly Bearish 🟠" : "Bearish 🔴",
      }));

      const avgChange = data.reduce((a, t) => a + parseFloat(t.priceChangePercent), 0) / data.length;
      const overallSentiment = avgChange > 3 ? "Strong Bull Market 🚀" :
        avgChange > 1 ? "Bull Market 🟢" :
        avgChange > -1 ? "Sideways Market ↔️" :
        avgChange > -3 ? "Bear Market 🔴" : "Strong Bear Market 💀";

      return {
        content: [{
          type: "text" as const,
          text: JSON.stringify({
            timestamp: new Date().toISOString(),
            overallSentiment,
            avgChange24h: `${fmt(avgChange)}%`,
            coins: market,
            disclaimer: "⚠️ Not financial advice.",
          }, null, 2),
        }],
      };
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      return { content: [{ type: "text" as const, text: `Error: ${message}` }] };
    }
  }
);

// ─── DEX Tools (DexScreener API) ─────────────────────────────────────────────

const DEXSCREENER_BASE = "https://api.dexscreener.com";

async function dexFetch(endpoint: string): Promise<unknown> {
  const res = await fetch(`${DEXSCREENER_BASE}${endpoint}`);
  if (!res.ok) throw new Error(`DexScreener API error: ${res.status} ${res.statusText}`);
  return res.json();
}

// Tool 9: Get DEX token info by contract address
server.tool(
  "get_dex_token",
  "Get price, liquidity, volume and market data for any DEX token using its contract address. Works for Base, Ethereum, BSC, Solana and 50+ chains.",
  {
    contractAddress: z.string().describe("Token contract address (e.g. 0xd3f68c6e8aee820569d58adf8d85d94489315192)"),
    chain: z.enum(["base", "ethereum", "bsc", "solana", "arbitrum", "polygon", "avalanche", "optimism"]).optional().describe("Blockchain network (optional, auto-detected if omitted)"),
  },
  async ({ contractAddress, chain }) => {
    try {
      const endpoint = chain
        ? `/latest/dex/tokens/${contractAddress}`
        : `/latest/dex/tokens/${contractAddress}`;

      const data = await dexFetch(endpoint) as { pairs: Array<Record<string, unknown>> };

      if (!data.pairs || data.pairs.length === 0) {
        return { content: [{ type: "text" as const, text: `No trading pairs found for contract: ${contractAddress}` }] };
      }

      // Filter by chain if specified
      const pairs = chain
        ? data.pairs.filter((p: Record<string, unknown>) => (p.chainId as string)?.toLowerCase() === chain.toLowerCase())
        : data.pairs;

      if (pairs.length === 0) {
        return { content: [{ type: "text" as const, text: `No pairs found on ${chain} for this contract.` }] };
      }

      // Get the most liquid pair
      const mainPair = pairs.sort((a: Record<string, unknown>, b: Record<string, unknown>) => {
        const liqA = ((a.liquidity as Record<string, number>)?.usd ?? 0);
        const liqB = ((b.liquidity as Record<string, number>)?.usd ?? 0);
        return liqB - liqA;
      })[0];

      const priceChange = mainPair.priceChange as Record<string, number>;
      const volume = mainPair.volume as Record<string, number>;
      const liquidity = mainPair.liquidity as Record<string, number>;
      const txns = mainPair.txns as Record<string, Record<string, number>>;
      const baseToken = mainPair.baseToken as Record<string, string>;
      const quoteToken = mainPair.quoteToken as Record<string, string>;

      // Sentiment based on price changes
      const change24h = priceChange?.h24 ?? 0;
      const sentiment = change24h > 10 ? "Very Bullish 🚀" :
        change24h > 3 ? "Bullish 🟢" :
        change24h > -3 ? "Neutral ⚪" :
        change24h > -10 ? "Bearish 🔴" : "Very Bearish 💀";

      // Buy/sell ratio
      const buys24h = txns?.h24?.buys ?? 0;
      const sells24h = txns?.h24?.sells ?? 0;
      const buySellRatio = sells24h > 0 ? (buys24h / sells24h).toFixed(2) : "N/A";
      const buySellPressure = buys24h > sells24h * 1.2 ? "Buy Pressure 🟢" :
        sells24h > buys24h * 1.2 ? "Sell Pressure 🔴" : "Balanced ⚪";

      const result = {
        token: {
          name: baseToken?.name,
          symbol: baseToken?.symbol,
          contractAddress,
          chain: mainPair.chainId,
          dexId: mainPair.dexId,
          pairAddress: mainPair.pairAddress,
          quoteToken: quoteToken?.symbol,
        },
        price: {
          usd: mainPair.priceUsd,
          native: mainPair.priceNative,
        },
        priceChange: {
          "5m": `${priceChange?.m5 ?? 0}%`,
          "1h": `${priceChange?.h1 ?? 0}%`,
          "6h": `${priceChange?.h6 ?? 0}%`,
          "24h": `${priceChange?.h24 ?? 0}%`,
        },
        volume: {
          "5m": `$${(volume?.m5 ?? 0).toLocaleString()}`,
          "1h": `$${(volume?.h1 ?? 0).toLocaleString()}`,
          "6h": `$${(volume?.h6 ?? 0).toLocaleString()}`,
          "24h": `$${(volume?.h24 ?? 0).toLocaleString()}`,
        },
        liquidity: {
          usd: `$${(liquidity?.usd ?? 0).toLocaleString()}`,
          base: liquidity?.base,
          quote: liquidity?.quote,
        },
        marketCap: mainPair.marketCap ? `$${(mainPair.marketCap as number).toLocaleString()}` : "N/A",
        fdv: mainPair.fdv ? `$${(mainPair.fdv as number).toLocaleString()}` : "N/A",
        transactions24h: {
          buys: buys24h,
          sells: sells24h,
          ratio: buySellRatio,
          pressure: buySellPressure,
        },
        sentiment,
        links: {
          dexScreener: `https://dexscreener.com/${mainPair.chainId}/${mainPair.pairAddress}`,
        },
        allPairsCount: data.pairs.length,
        disclaimer: "⚠️ DEX tokens are highly risky. Not financial advice. Always DYOR.",
      };

      return {
        content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }],
      };
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      return { content: [{ type: "text" as const, text: `Error: ${message}` }] };
    }
  }
);

// Tool 10: Analyze DEX token trading opportunity
server.tool(
  "analyze_dex_token",
  "Full trading analysis for a DEX token using contract address. Gives buy/sell/hold recommendation based on price action, volume, liquidity and momentum.",
  {
    contractAddress: z.string().describe("Token contract address"),
    chain: z.enum(["base", "ethereum", "bsc", "solana", "arbitrum", "polygon", "avalanche", "optimism"]).optional().describe("Blockchain network"),
  },
  async ({ contractAddress, chain }) => {
    try {
      const data = await dexFetch(`/latest/dex/tokens/${contractAddress}`) as { pairs: Array<Record<string, unknown>> };

      if (!data.pairs || data.pairs.length === 0) {
        return { content: [{ type: "text" as const, text: `No trading pairs found for contract: ${contractAddress}` }] };
      }

      const pairs = chain
        ? data.pairs.filter((p: Record<string, unknown>) => (p.chainId as string)?.toLowerCase() === chain.toLowerCase())
        : data.pairs;

      const mainPair = (pairs.length > 0 ? pairs : data.pairs).sort((a: Record<string, unknown>, b: Record<string, unknown>) => {
        return ((b.liquidity as Record<string, number>)?.usd ?? 0) - ((a.liquidity as Record<string, number>)?.usd ?? 0);
      })[0];

      const priceChange = mainPair.priceChange as Record<string, number>;
      const volume = mainPair.volume as Record<string, number>;
      const liquidity = mainPair.liquidity as Record<string, number>;
      const txns = mainPair.txns as Record<string, Record<string, number>>;
      const baseToken = mainPair.baseToken as Record<string, string>;

      const change5m = priceChange?.m5 ?? 0;
      const change1h = priceChange?.h1 ?? 0;
      const change6h = priceChange?.h6 ?? 0;
      const change24h = priceChange?.h24 ?? 0;
      const liqUsd = liquidity?.usd ?? 0;
      const vol24h = volume?.h24 ?? 0;
      const buys24h = txns?.h24?.buys ?? 0;
      const sells24h = txns?.h24?.sells ?? 0;

      // Scoring system
      let score = 0;
      const signals: string[] = [];
      const warnings: string[] = [];

      // Price momentum signals
      if (change24h > 20) { score += 3; signals.push(`Strong 24h momentum (+${change24h}%) 🚀`); }
      else if (change24h > 5) { score += 2; signals.push(`Positive 24h momentum (+${change24h}%) 🟢`); }
      else if (change24h > 0) { score += 1; signals.push(`Slightly positive 24h (+${change24h}%)`); }
      else if (change24h < -20) { score -= 3; signals.push(`Strong 24h selloff (${change24h}%) 💀`); }
      else if (change24h < -5) { score -= 2; signals.push(`Negative 24h momentum (${change24h}%) 🔴`); }
      else { score -= 1; signals.push(`Slightly negative 24h (${change24h}%)`); }

      // Short-term momentum
      if (change1h > 3) { score += 2; signals.push(`Strong 1h momentum (+${change1h}%)`); }
      else if (change1h > 0) { score += 1; signals.push(`Positive 1h momentum (+${change1h}%)`); }
      else if (change1h < -3) { score -= 2; signals.push(`Negative 1h momentum (${change1h}%)`); }
      else { score -= 1; signals.push(`Slightly negative 1h (${change1h}%)`); }

      // 5m trend (very short term)
      if (change5m > 2) { score += 1; signals.push(`5m spike (+${change5m}%) — possible momentum`); }
      else if (change5m < -2) { score -= 1; signals.push(`5m drop (${change5m}%) — short-term weakness`); }

      // Buy/sell pressure
      const bsRatio = sells24h > 0 ? buys24h / sells24h : 1;
      if (bsRatio > 1.5) { score += 2; signals.push(`Strong buy pressure (${buys24h} buys vs ${sells24h} sells)`); }
      else if (bsRatio > 1.1) { score += 1; signals.push(`Moderate buy pressure`); }
      else if (bsRatio < 0.67) { score -= 2; signals.push(`Strong sell pressure (${sells24h} sells vs ${buys24h} buys)`); }
      else if (bsRatio < 0.9) { score -= 1; signals.push(`Moderate sell pressure`); }

      // Volume vs liquidity ratio (healthy = vol > 10% of liq)
      const volLiqRatio = liqUsd > 0 ? vol24h / liqUsd : 0;
      if (volLiqRatio > 1) { score += 1; signals.push(`High volume/liquidity ratio (${fmt(volLiqRatio, 2)}x) — active trading`); }
      else if (volLiqRatio < 0.05) { score -= 1; warnings.push(`Very low volume vs liquidity — low interest`); }

      // Liquidity warnings
      if (liqUsd < 10000) { score -= 3; warnings.push(`⚠️ VERY LOW LIQUIDITY ($${liqUsd.toLocaleString()}) — extreme slippage risk!`); }
      else if (liqUsd < 50000) { score -= 1; warnings.push(`Low liquidity ($${liqUsd.toLocaleString()}) — high slippage possible`); }
      else if (liqUsd > 500000) { score += 1; signals.push(`Good liquidity ($${liqUsd.toLocaleString()})`); }

      // 6h vs 24h trend comparison
      if (change6h > 0 && change24h > 0) { score += 1; signals.push(`Both 6h and 24h positive — sustained uptrend`); }
      else if (change6h < 0 && change24h < 0) { score -= 1; signals.push(`Both 6h and 24h negative — sustained downtrend`); }
      else if (change6h > 0 && change24h < 0) { signals.push(`Recovery in last 6h despite negative 24h — possible reversal`); }

      const maxScore = 14;
      const normalizedScore = score / maxScore;

      let recommendation: string;
      let action: string;
      if (normalizedScore > 0.4) { recommendation = "STRONG BUY 🟢🟢"; action = "Multiple bullish signals. Strong momentum and buy pressure."; }
      else if (normalizedScore > 0.15) { recommendation = "BUY 🟢"; action = "More bullish than bearish. Consider a position with strict stop loss."; }
      else if (normalizedScore > -0.15) { recommendation = "NEUTRAL ⚪"; action = "Mixed signals. Wait for clearer direction."; }
      else if (normalizedScore > -0.4) { recommendation = "SELL 🔴"; action = "More bearish signals. Consider reducing exposure."; }
      else { recommendation = "STRONG SELL 🔴🔴"; action = "Multiple bearish signals. High risk of further downside."; }

      return {
        content: [{
          type: "text" as const,
          text: JSON.stringify({
            token: {
              name: baseToken?.name,
              symbol: baseToken?.symbol,
              contractAddress,
              chain: mainPair.chainId,
              dex: mainPair.dexId,
            },
            price: {
              usd: mainPair.priceUsd,
              change: { "5m": `${change5m}%`, "1h": `${change1h}%`, "6h": `${change6h}%`, "24h": `${change24h}%` },
            },
            recommendation,
            action,
            score: `${score}/${maxScore}`,
            signals,
            warnings: warnings.length > 0 ? warnings : undefined,
            marketData: {
              liquidity: `$${liqUsd.toLocaleString()}`,
              volume24h: `$${vol24h.toLocaleString()}`,
              marketCap: mainPair.marketCap ? `$${(mainPair.marketCap as number).toLocaleString()}` : "N/A",
              buys24h,
              sells24h,
              buySellRatio: fmt(bsRatio, 2),
            },
            links: {
              dexScreener: `https://dexscreener.com/${mainPair.chainId}/${mainPair.pairAddress}`,
            },
            disclaimer: "⚠️ DEX tokens are HIGHLY SPECULATIVE and risky. This is NOT financial advice. Small cap tokens can lose all value instantly. Never invest more than you can afford to lose completely.",
          }, null, 2),
        }],
      };
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      return { content: [{ type: "text" as const, text: `Error: ${message}` }] };
    }
  }
);

// Tool 11: Search token by name on DexScreener
server.tool(
  "search_dex_token",
  "Search for a token by name or symbol on DexScreener across all chains",
  {
    query: z.string().describe("Token name or symbol to search for (e.g. 'RDAC', 'Pepe', 'SHIB')"),
  },
  async ({ query }) => {
    try {
      const data = await dexFetch(`/latest/dex/search?q=${encodeURIComponent(query)}`) as { pairs: Array<Record<string, unknown>> };

      if (!data.pairs || data.pairs.length === 0) {
        return { content: [{ type: "text" as const, text: `No tokens found for: ${query}` }] };
      }

      // Sort by liquidity and take top 5
      const top = data.pairs
        .sort((a, b) => ((b.liquidity as Record<string, number>)?.usd ?? 0) - ((a.liquidity as Record<string, number>)?.usd ?? 0))
        .slice(0, 5)
        .map(p => ({
          name: (p.baseToken as Record<string, string>)?.name,
          symbol: (p.baseToken as Record<string, string>)?.symbol,
          chain: p.chainId,
          dex: p.dexId,
          priceUsd: p.priceUsd,
          change24h: `${(p.priceChange as Record<string, number>)?.h24 ?? 0}%`,
          liquidity: `$${((p.liquidity as Record<string, number>)?.usd ?? 0).toLocaleString()}`,
          volume24h: `$${((p.volume as Record<string, number>)?.h24 ?? 0).toLocaleString()}`,
          contractAddress: (p.baseToken as Record<string, string>)?.address,
          pairAddress: p.pairAddress,
          dexScreenerUrl: `https://dexscreener.com/${p.chainId}/${p.pairAddress}`,
        }));

      return {
        content: [{
          type: "text" as const,
          text: JSON.stringify({ query, resultsFound: data.pairs.length, top5ByLiquidity: top }, null, 2),
        }],
      };
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      return { content: [{ type: "text" as const, text: `Error: ${message}` }] };
    }
  }
);

// ─── Start Server ────────────────────────────────────────────────────────────

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("Binance Trading Advisor MCP server v2.0.0 running on stdio");
}

main().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
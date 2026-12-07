import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DateTime } from "luxon";
import { Candle } from "../domain/chart/candle.ts";
import {
  replaySessionEvents,
  verifySessionEventLog,
  type FirstSeenEvent,
} from "../domain/session/replay-session-events.ts";
import { LuxonSessionClock } from "../infrastructure/time/luxon-session.clock.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const days = Number(process.argv[2] ?? 14);
const symbol = "BTCUSDT";
const clock = new LuxonSessionClock();
const to = DateTime.utc();
const from = to.minus({ days });

console.log(`бэктест ${symbol} 1h · ${from.toISO()} → ${to.toISO()} · шаг крона 5м`);

const candles = await loadHourly(symbol, from, to);
console.log(`свечи загружены: ${candles.length}`);
const fromMs = candles[0]?.openTime ?? from.toMillis();
const toMs = to.toMillis();
const log = replaySessionEvents(symbol, candles, fromMs, toMs, clock);
const issues = verifySessionEventLog(symbol, candles, log, clock, fromMs, toMs);

const outDir = path.resolve(here, "../../output/backtest-events", DateTime.utc().toFormat("yyyy-MM-dd_HHmmss"));
await mkdir(outDir, { recursive: true });
const logText = formatLog(log);
await writeFile(path.join(outDir, "events.log"), logText);
await writeFile(path.join(outDir, "report.json"), JSON.stringify({ issues, count: log.length }, null, 2));

console.log(logText);
console.log(`---`);
console.log(`свечи=${candles.length} событий=${log.length} ошибок=${issues.length}`);
console.log(outDir);
if (issues.length > 0) {
  for (const issue of issues) {
    console.error(`FAIL  ${issue.id}  ${issue.reason}`);
  }
  process.exitCode = 1;
} else {
  console.log("лог ивентов корректен");
}

function formatLog(rows: FirstSeenEvent[]): string {
  return rows
    .map((row) => {
      const when = DateTime.fromMillis(row.firstSeenAt, { zone: "utc" }).toFormat("yyyy-MM-dd HH:mm");
      const head = row.event.text.split("\n")[0];
      return `${when}  ${row.event.kind.padEnd(9)}  ${head}  ${row.event.id}`;
    })
    .join("\n");
}

async function loadHourly(ticker: string, start: DateTime, end: DateTime): Promise<Candle[]> {
  const candles: Candle[] = [];
  let cursor = start.toMillis();
  const stop = end.toMillis();

  while (cursor < stop) {
    const url = new URL("https://api.binance.com/api/v3/klines");
    url.searchParams.set("symbol", ticker);
    url.searchParams.set("interval", "1h");
    url.searchParams.set("startTime", String(cursor));
    url.searchParams.set("endTime", String(stop));
    url.searchParams.set("limit", "1000");

    const response = await fetch(url, { signal: AbortSignal.timeout(20_000) });
    if (!response.ok) {
      throw new Error(`Binance ${response.status}: ${await response.text()}`);
    }

    const rows = (await response.json()) as [number, string, string, string, string, string, ...unknown[]][];
    if (rows.length === 0) {
      break;
    }
    for (const row of rows) {
      candles.push(
        Candle.from({
          openTime: row[0],
          open: Number(row[1]),
          high: Number(row[2]),
          low: Number(row[3]),
          close: Number(row[4]),
          volume: Number(row[5]),
        }),
      );
    }
    const last = rows[rows.length - 1];
    if (last == null) {
      break;
    }
    cursor = last[0] + 3_600_000;
    if (rows.length < 1000) {
      break;
    }
  }

  return candles;
}

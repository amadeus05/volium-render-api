import assert from "node:assert/strict";
import { test } from "node:test";
import { DateTime } from "luxon";
import type { CandleDto } from "@volium/contracts";
import { Candle } from "../src/domain/chart/candle.ts";
import { replaySessionEvents, verifySessionEventLog } from "../src/domain/session/replay-session-events.ts";
import { LuxonSessionClock } from "../src/infrastructure/time/luxon-session.clock.ts";

const clock = new LuxonSessionClock();
const day = "2026-09-02";

test("бэктест лога: open/close и снятия, без Tokyo, без дублей", () => {
  const candles = [
    ...hours("2026-09-02", {
      "01:00": { high: 79800, low: 79000 },
      "02:00": { high: 77902, low: 77000 },
      "03:00": { high: 79600, low: 78900 },
      "04:00": { high: 79500, low: 78800 },
      "05:00": { high: 79400, low: 78950 },
      "06:00": { high: 79300, low: 78940 },
      "07:00": { open: 77600, high: 78175, low: 77500, close: 77700 },
      "08:00": { high: 79100, low: 77900 },
    }),
    ...hours("2026-09-03", {}),
  ];
  const from = utc("2026-09-02T06:50:00Z");
  const to = utc("2026-09-02T16:00:00Z");
  const log = replaySessionEvents("BTCUSDT", candles, from, to, clock);
  const issues = verifySessionEventLog("BTCUSDT", candles, log, clock, from, to);

  assert.deepEqual(issues, [], issues.map((item) => `${item.id}: ${item.reason}`).join("\n"));

  const kinds = log.map((row) => `${row.event.kind}:${row.event.text.split("\n")[0]}`);
  assert.equal(
    log.some((row) => row.event.kind !== "liquidity" && row.event.text.includes("Tokyo")),
    false,
  );
  assert.equal(
    log.filter((row) => row.event.kind === "open" && row.event.text === "London открылась").length,
    1,
  );
  assert.equal(
    log.filter((row) => row.event.kind === "open" && row.event.text === "New York открылась").length,
    1,
  );
  assert.equal(log.some((row) => row.event.kind === "liquidity"), true);
  assert.ok(kinds.includes("open:London открылась"));
  assert.ok(kinds.includes("open:New York открылась"));
});

test("бэктест лога: ETHUSDT пусто", () => {
  const candles = hours(day, { "07:00": { high: 78175, low: 77500 } });
  const log = replaySessionEvents("ETHUSDT", candles, utc(`${day}T07:00:00Z`), utc(`${day}T08:00:00Z`), clock);
  assert.deepEqual(log, []);
});

function hours(date: string, overlay: Record<string, Partial<CandleDto>> = {}): Candle[] {
  const candles: Candle[] = [];
  for (let hour = 0; hour < 20; hour += 1) {
    const openTime = DateTime.fromISO(`${date}T00:00:00Z`, { zone: "utc" })
      .plus({ hours: hour })
      .toMillis();
    const key = DateTime.fromMillis(openTime, { zone: "utc" }).toFormat("HH:mm");
    const marked = overlay[key] ?? {};
    candles.push(
      Candle.from({
        openTime,
        open: marked.open ?? 77000,
        high: marked.high ?? 77500,
        low: marked.low ?? 76800,
        close: marked.close ?? 77200,
        volume: 1,
      }),
    );
  }
  return candles;
}

function utc(iso: string): number {
  return DateTime.fromISO(iso, { zone: "utc" }).toMillis();
}

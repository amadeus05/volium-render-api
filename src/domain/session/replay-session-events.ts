import { DEFAULT_RENDER_CANDLES, type CandleDto, type SessionEventDto } from "@volium/contracts";
import { Candle } from "../chart/candle.ts";
import { DetectInternalSweeps } from "./detect-internal-sweeps.ts";
import { DetectLiquiditySweeps } from "./detect-liquidity-sweeps.ts";
import { DetectSessionBoxes } from "./detect-session-boxes.ts";
import { LiquiditySweep, sessionSweepText } from "./liquidity-sweep.ts";
import { SESSION_CLOSE_GRACE_MS, SESSION_SWEEP_LOOKBACK_MS, SessionEvents } from "./session-events.ts";
import { SessionHours } from "./session-hours.ts";
import type { SessionClockPort } from "./session-clock.port.ts";
import { SweepRules } from "./sweep-rules.ts";
import { TradeProfile } from "./trade-profile.ts";

export const CRON_STEP_MS = 5 * 60 * 1000;

export type FirstSeenEvent = {
  firstSeenAt: number;
  event: SessionEventDto;
};

export type VerifyIssue = {
  id: string;
  reason: string;
};

export function replaySessionEvents(
  symbol: string,
  candles: Candle[],
  fromMs: number,
  toMs: number,
  clock: SessionClockPort,
  stepMs = CRON_STEP_MS,
): FirstSeenEvent[] {
  const sessionEvents = new SessionEvents(clock);
  const claimed = new Set<string>();
  const log: FirstSeenEvent[] = [];
  const sorted = [...candles].sort((a, b) => a.openTime - b.openTime);
  const dtos = sorted.map(toDto);
  let end = 0;

  for (let now = alignUp(fromMs, stepMs); now <= toMs; now += stepMs) {
    while (end < dtos.length && (dtos[end]?.openTime ?? 0) <= now) {
      end += 1;
    }
    const start = Math.max(0, end - DEFAULT_RENDER_CANDLES);
    for (const event of sessionEvents.list(symbol, dtos.slice(start, end), now, "1h")) {
      if (claimed.has(event.id)) {
        continue;
      }
      claimed.add(event.id);
      log.push({ firstSeenAt: now, event });
    }
  }

  return log;
}

export function verifySessionEventLog(
  symbol: string,
  candles: Candle[],
  log: FirstSeenEvent[],
  clock: SessionClockPort,
  fromMs?: number,
  toMs?: number,
): VerifyIssue[] {
  const issues: VerifyIssue[] = [];
  const seen = new Set<string>();
  const sorted = [...candles].sort((a, b) => a.openTime - b.openTime);
  const boxes = new DetectSessionBoxes(clock);
  const sessionSweeps = new DetectLiquiditySweeps();
  const internals = new DetectInternalSweeps();

  for (const row of log) {
    if (seen.has(row.event.id)) {
      issues.push({ id: row.event.id, reason: "id повторяется в логе" });
      continue;
    }
    seen.add(row.event.id);

    if (row.event.kind === "open" || row.event.kind === "close") {
      issues.push(...verifySessionWindow(symbol, row, clock));
      continue;
    }

    if (row.event.kind !== "liquidity") {
      issues.push({ id: row.event.id, reason: `неизвестный kind ${row.event.kind}` });
      continue;
    }

    const window = sorted.filter((candle) => candle.openTime <= row.firstSeenAt).slice(-DEFAULT_RENDER_CANDLES);
    const sessionBoxes = boxes.detect(window, SessionHours.chartBoxes(), "1h");
    const found = [
      ...sessionSweeps.detect(window, sessionBoxes, SweepRules.default()),
      ...internals.detect(window, sessionBoxes, "1h"),
    ];
    issues.push(...verifyLiquidity(symbol, row, found, window));
  }

  const from = fromMs ?? log[0]?.firstSeenAt;
  const to = toMs ?? log.at(-1)?.firstSeenAt;
  if (from != null && to != null) {
    issues.push(...verifyExpectedOpens(symbol, log, from, to, clock));
    issues.push(...verifyExpectedSweeps(symbol, sorted, log, from, to, clock, boxes));
  }

  return issues;
}

function verifySessionWindow(symbol: string, row: FirstSeenEvent, clock: SessionClockPort): VerifyIssue[] {
  const parsed = parseWindowId(row.event.id, row.event.kind);
  if (parsed == null) {
    return [{ id: row.event.id, reason: "id open/close не разбирается" }];
  }
  if (parsed.symbol !== symbol) {
    return [{ id: row.event.id, reason: `символ ${parsed.symbol}, ждали ${symbol}` }];
  }
  if (parsed.title === "Tokyo" || parsed.title === "pre-London") {
    return [{ id: row.event.id, reason: `${parsed.title} не должен уходить в Telegram` }];
  }

  const profile = TradeProfile.for(symbol);
  const spec = profile?.sessionWindows.find((window) => window.title === parsed.title);
  if (spec == null) {
    return [{ id: row.event.id, reason: `нет окна ${parsed.title} в TradeProfile` }];
  }

  const bounds = spec.bounds(clock, row.firstSeenAt);
  if (bounds.start !== parsed.start) {
    return [{ id: row.event.id, reason: `start ${parsed.start} не совпадает с окном ${bounds.start}` }];
  }

  const inOpen = row.firstSeenAt >= bounds.start && row.firstSeenAt < bounds.end;
  const inClose =
    row.firstSeenAt >= bounds.end && row.firstSeenAt < bounds.end + SESSION_CLOSE_GRACE_MS;
  if (row.event.kind === "open" && !inOpen) {
    return [{ id: row.event.id, reason: "open вне окна сессии" }];
  }
  if (row.event.kind === "close" && !inClose) {
    return [{ id: row.event.id, reason: "close вне 6ч после закрытия" }];
  }

  const expectedText = row.event.kind === "open" ? `${parsed.title} открылась` : `${parsed.title} закрылась`;
  if (row.event.text !== expectedText) {
    return [{ id: row.event.id, reason: `текст «${row.event.text}», ждали «${expectedText}»` }];
  }
  return [];
}

function verifyLiquidity(
  symbol: string,
  row: FirstSeenEvent,
  found: LiquiditySweep[],
  window: Candle[],
): VerifyIssue[] {
  const parsed = parseLiquidityId(row.event.id);
  if (parsed == null) {
    return [{ id: row.event.id, reason: "id liquidity не разбирается" }];
  }
  if (parsed.symbol !== symbol) {
    return [{ id: row.event.id, reason: `символ ${parsed.symbol}, ждали ${symbol}` }];
  }

  const sweep = found.find(
    (item) =>
      item.fromBarTime === parsed.fromBarTime &&
      item.side === parsed.side &&
      item.pool === parsed.pool,
  );
  if (sweep == null) {
    return [{ id: row.event.id, reason: "в детекте на этом тике нет такого снятия" }];
  }
  if (row.event.text !== sessionSweepText(sweep)) {
    return [{ id: row.event.id, reason: "текст не совпадает с sessionSweepText" }];
  }
  if (sweep.sweepBarTime <= row.firstSeenAt - SESSION_SWEEP_LOOKBACK_MS) {
    return [{ id: row.event.id, reason: "снятие старше lookback 6ч" }];
  }
  if (row.firstSeenAt < sweep.sweepBarTime) {
    return [{ id: row.event.id, reason: "событие раньше бара снятия" }];
  }

  const take = window.find((candle) => candle.openTime === sweep.sweepBarTime);
  if (take == null) {
    return [{ id: row.event.id, reason: "нет свечи снятия в окне" }];
  }
  const hits = sweep.side === "high" ? take.high > sweep.level : take.low < sweep.level;
  if (!hits) {
    return [{ id: row.event.id, reason: "свеча снятия не пробивает уровень" }];
  }
  if (sweep.fromSession !== "Tokyo") {
    return [{ id: row.event.id, reason: `source ${sweep.fromSession}, ждали Tokyo` }];
  }
  if (parsed.pool === "internal" && sweep.toSession !== "London") {
    return [{ id: row.event.id, reason: `internal to ${sweep.toSession}, ждали London` }];
  }
  if (parsed.pool === "session" && sweep.toSession !== "London" && sweep.toSession !== "New York") {
    return [{ id: row.event.id, reason: `session to ${sweep.toSession}` }];
  }
  return [];
}

function verifyExpectedOpens(
  symbol: string,
  log: FirstSeenEvent[],
  from: number,
  to: number,
  clock: SessionClockPort,
): VerifyIssue[] {
  const issues: VerifyIssue[] = [];
  const profile = TradeProfile.for(symbol);
  if (profile == null) {
    return issues;
  }
  const logged = new Set(log.filter((row) => row.event.kind === "open").map((row) => row.event.id));
  const expected = new Set<string>();

  for (let now = alignUp(from, CRON_STEP_MS); now <= to; now += CRON_STEP_MS) {
    for (const window of profile.sessionWindows) {
      const { start, end } = window.bounds(clock, now);
      if (now < start || now >= end) {
        continue;
      }
      expected.add(`session-open:${symbol}:${window.title}:${start}`);
    }
  }
  for (const id of expected) {
    if (!logged.has(id)) {
      issues.push({ id, reason: "open должен был попасть в лог за это окно" });
    }
  }
  return issues;
}

function verifyExpectedSweeps(
  symbol: string,
  candles: Candle[],
  log: FirstSeenEvent[],
  from: number,
  to: number,
  clock: SessionClockPort,
  boxes: DetectSessionBoxes,
): VerifyIssue[] {
  const issues: VerifyIssue[] = [];
  const logged = new Set(log.filter((row) => row.event.kind === "liquidity").map((row) => row.event.id));
  const sessionBoxes = boxes.detect(candles, SessionHours.chartBoxes(), "1h");
  const found = [
    ...new DetectLiquiditySweeps().detect(candles, sessionBoxes, SweepRules.default()),
    ...new DetectInternalSweeps().detect(candles, sessionBoxes, "1h"),
  ];

  for (const sweep of found) {
    if (sweep.sweepBarTime < from || sweep.sweepBarTime > to) {
      continue;
    }
    const id =
      sweep.pool === "internal"
        ? `session-liquidity:internal:${symbol}:${sweep.fromBarTime}:${sweep.side}`
        : `session-liquidity:${symbol}:${sweep.fromBarTime}:${sweep.side}`;
    if (!logged.has(id)) {
      issues.push({
        id,
        reason: `снятие ${sweep.pool} ${sweep.side} ${sweep.level} не попало в лог`,
      });
    }
  }
  return issues;
}

function parseWindowId(
  id: string,
  kind: SessionEventDto["kind"],
): { symbol: string; title: string; start: number } | null {
  const match = id.match(new RegExp(`^session-${kind}:([^:]+):([^:]+):(\\d+)$`));
  if (match == null || match[1] == null || match[2] == null || match[3] == null) {
    return null;
  }
  return { symbol: match[1], title: match[2], start: Number(match[3]) };
}

function parseLiquidityId(
  id: string,
): { pool: "session" | "internal"; symbol: string; fromBarTime: number; side: "high" | "low" } | null {
  const internal = id.match(/^session-liquidity:internal:([^:]+):(\d+):(high|low)$/);
  if (internal != null && internal[1] != null && internal[2] != null && internal[3] != null) {
    return {
      pool: "internal",
      symbol: internal[1],
      fromBarTime: Number(internal[2]),
      side: internal[3] as "high" | "low",
    };
  }
  const session = id.match(/^session-liquidity:([^:]+):(\d+):(high|low)$/);
  if (session != null && session[1] != null && session[2] != null && session[3] != null) {
    return {
      pool: "session",
      symbol: session[1],
      fromBarTime: Number(session[2]),
      side: session[3] as "high" | "low",
    };
  }
  return null;
}

function alignUp(value: number, step: number): number {
  return Math.ceil(value / step) * step;
}

function toDto(candle: Candle): CandleDto {
  return {
    openTime: candle.openTime,
    open: candle.open,
    high: candle.high,
    low: candle.low,
    close: candle.close,
    volume: candle.volume,
  };
}

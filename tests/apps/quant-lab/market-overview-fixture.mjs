export function intradayCache(marketDate) {
  const times = { marketDate, asOf: marketDate + "T10:00:00+08:00", generatedAt: marketDate + "T10:01:00+08:00" };
  return {
    schemaVersion: 1, kind: "live-market-snapshot", ...times,
    session: { phase: "intraday", provisional: true },
    report: { schemaVersion: 1, kind: "market-overview", ...times, title: "模拟盘中", summary: "合成数据。" },
    breadth: { total: 100, up: 40, down: 40, flat: 20, limitUp: 0, limitDown: 0, aboveFive: 0, belowFive: 0,
      amount: 10, medianChange: 0, netBreadth: 0 },
    indexes: [], sectors: [], rankings: { gainers: [], losers: [], active: [] }, attention: [],
    dragonTiger: { entries: [] }, headlines: [], elapsedMs: 1,
  };
}

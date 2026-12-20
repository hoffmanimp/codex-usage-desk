'use strict';
const DeskSeries = (() => {
  // The hourly series follows the response index. Period totals and the daily
  // series keep their original ccusage basis. A missing hour is never interpolated.
  function seriesFor(history, cost, hourly, now) {
    const start = Date.parse(`${history.from}T00:00:00+08:00`);
    const perHour = history.days === 1 && hourly?.start === start && Array.isArray(hourly.rows);
    if (perHour) {
      const byHour = new Map(hourly.rows.map(r => [r.hour, r]));
      const last = Math.min(23, Math.max(0, Math.floor((now - start) / 3600000)));
      // Keep at least eight slots once the day is long enough. Preserve quiet
      // hours between observations and leave future hours off the axis.
      const first = Math.max(0, Math.min(last - 7, ...byHour.keys()));
      const rows = [];
      for (let i = first; i <= last; i++) {
        const r = byHour.get(i);
        const input = r?.input ?? 0, cached = r?.cached ?? 0, output = r?.output ?? 0;
        const label = String(i).padStart(2, '0') + ':00';
        rows.push({label, date:label, total:input + output, cached, fresh:input - cached, output, cost:r});
      }
      return {perHour, rows};
    }
    const daily = new Map(history.daily.map(d => [d.date,d]));
    const prices = new Map((cost?.daily || []).map(d => [d.date,d]));
    const rows = Array.from({length:history.days}, (_,i) => {
      const at = start + i * 86400000, date = new Date(at + 8 * 3600000).toISOString().slice(0,10), d = daily.get(date);
      return {
        label:date.slice(5).replace("-", "/"), date, total:d?.totalTokens || 0, cached:d?.cacheReadTokens || 0,
        fresh:(d?.inputTokens || 0) + (d?.cacheCreationTokens || 0), output:d?.outputTokens || 0,
        cost:prices.get(date),
      };
    });
    return {perHour, rows};
  }

  function chartStep(peak) {
    const base = 10 ** Math.floor(Math.log10((peak || 1) / 4));
    const step = [1,1.5,2,2.5,3,4,5,6,7.5,10].find(n => n * base * 4 >= peak);
    return (step ?? 10) * base;
  }

  function axisLabel(value, money) {
    if (!value) return money ? '$0' : '0';
    if (money && value < 1) return '$' + Number(value.toPrecision(2));
    const factor = value >= 1e9 ? 1e9 : value >= 1e6 ? 1e6 : value >= 1e3 ? 1e3 : 1;
    const suffix = {1:'',1000:'K',1000000:'M',1000000000:'B'}[factor];
    return (money ? '$' : '') + Number((value/factor).toFixed(2)) + suffix;
  }
  return {seriesFor,chartStep,axisLabel};
})();
if(typeof module==='object'&&module.exports)module.exports=DeskSeries;

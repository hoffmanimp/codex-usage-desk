//! Fit percentage used against priced requests. An intercept per uninterrupted
//! run absorbs missed levels. A time coefficient can only add consumption.
use super::source::Reading;
pub(super) const HOUR: i64 = 3600000;

#[derive(Default, Clone, Copy, Debug)]
pub(super) struct Edge {
    pub left: i64,
    pub right: i64,
    pub at: i64,
    pub pct: f64,
    pub credits: f64,
    pub active: f64,
    pub(super) run: usize,
}
#[derive(Default, Clone, Debug)]
pub(super) struct Estimate {
    pub full: Option<f64>,
    pub median: Option<f64>,
    pub split: Option<f64>,
    pub steps: usize,
    pub calibrated: bool,
    pub mixed: bool,
    pub pending: bool,
}

pub(super) fn edges(data: &[Reading], sum: &[(i64, f64)], activity: &[(i64, i64)]) -> Vec<Edge> {
    let mut out = Vec::<Edge>::new();
    let Some(&first) = data.first() else {
        return out;
    };
    let mut prev = first;
    let mut run = 0;
    for &r in data.iter().skip(1) {
        if r.pct >= 100. {
            break;
        }
        if r.pct < prev.pct || r.at <= prev.at {
            continue;
        }
        if r.pct == prev.pct {
            prev = r;
            continue;
        }
        if r.pct - prev.pct != 1. || r.pct.fract() != 0. || r.at - prev.at >= 5 * HOUR {
            run += 1;
            prev = r;
            continue;
        }
        let at = prev.at + (r.at - prev.at) / 2;
        if out.last().is_some_and(|e| at - e.at >= 5 * HOUR) {
            run += 1
        }
        let n = sum.partition_point(|(t, _)| *t <= at);
        let credits = if n == 0 { 0. } else { sum[n - 1].1 };
        let active = activity
            .iter()
            .take_while(|(from, _)| *from < at)
            .map(|(a, b)| b.min(&at) - a)
            .sum::<i64>() as f64
            / HOUR as f64;
        out.push(Edge {
            at,
            pct: r.pct,
            credits,
            active,
            run,
            left: prev.at,
            right: r.at,
        });
        prev = r;
    }
    out
}

fn steps(points: &[Edge]) -> usize {
    points.windows(2).filter(|w| w[0].run == w[1].run).count()
}
fn median(points: &[Edge]) -> Option<f64> {
    let mut v = points
        .windows(2)
        .filter(|w| w[0].run == w[1].run)
        .map(|w| 100. * (w[1].credits - w[0].credits))
        .filter(|v| *v > 0.)
        .collect::<Vec<_>>();
    v.sort_by(f64::total_cmp);
    let m = v.len() / 2;
    (!v.is_empty()).then(|| (v[m] + v[(v.len() - 1) / 2]) / 2.)
}

// Only three covariates. Enumerate the nonnegative faces instead of
// accepting negative background rates or an ill-conditioned solution.
fn solve(rows: &[[f64; 4]], mask: usize) -> Option<([f64; 3], f64, f64)> {
    let mut gram = [[0.; 4]; 3];
    let mut scale = [1.; 3];
    for i in 0..3 {
        if mask & (1 << i) != 0 {
            scale[i] = rows.iter().map(|r| r[i] * r[i]).sum::<f64>().sqrt();
            if scale[i] < 1e-8 {
                return None;
            }
        }
    }
    for i in 0..3 {
        if mask & (1 << i) == 0 {
            gram[i][i] = 1.;
            continue;
        }
        for j in 0..4 {
            if j == 3 || mask & (1 << j) != 0 {
                gram[i][j] = rows.iter().map(|r| r[i] * r[j]).sum::<f64>()
                    / scale[i]
                    / if j == 3 { 1. } else { scale[j] };
            }
        }
    }
    for i in 0..3 {
        let pivot = gram[i][i];
        if pivot < 0.0001 {
            return None;
        }
        for v in &mut gram[i] {
            *v /= pivot
        }
        let p = gram[i];
        for (j, row) in gram.iter_mut().enumerate() {
            if i == j {
                continue;
            }
            let factor = row[i];
            for k in 0..4 {
                row[k] -= p[k] * factor
            }
        }
    }
    let rates = std::array::from_fn(|i| gram[i][3] / scale[i]);
    if rates[0] <= 0. || rates.iter().any(|v| !v.is_finite() || *v < 0.) {
        return None;
    }
    let (mut low, mut high, mut loss) = (0_f64, 0_f64, 0.);
    for r in rows {
        let error = r[3] - (r[0] * rates[0] + r[1] * rates[1] + r[2] * rates[2]);
        low = low.min(error);
        high = high.max(error);
        loss += error * error;
    }
    Some((rates, loss, high - low))
}

#[derive(Clone, Copy)]
struct Fit {
    full: f64,
    loss: f64,
    mixed: bool,
}
fn regression(points: &[Edge], only: bool) -> Option<Fit> {
    if steps(points) < 5 {
        return None;
    }
    let mut rows = Vec::new();
    for run in points.chunk_by(|a, b| a.run == b.run) {
        if run.len() < 2 {
            continue;
        }
        let mut center = [0.; 4];
        for e in run {
            let elapsed = (e.at - run[0].at) as f64 / HOUR as f64;
            let active = e.active - run[0].active;
            let values = [e.credits, elapsed - active, active, e.pct];
            for i in 0..4 {
                center[i] += values[i] / run.len() as f64
            }
            rows.push(values)
        }
        for r in rows.iter_mut().rev().take(run.len()) {
            for i in 0..4 {
                r[i] -= center[i]
            }
        }
    }
    let mut best = solve(&rows, 1)?;
    let base = best.0;
    if !only {
        let mut combined = rows.clone();
        for row in &mut combined {
            row[1] += row[2];
            row[2] = 0.
        }
        // If both the local spend and the meter run like a clock, there is
        // no evidence to separate shared usage from local consumption.
        // Test increments. Correlation of cumulative values tends towards
        // one even for irregular activity on a long, well-observed cycle.
        let mut tt = 0.;
        let mut tx = 0.;
        let mut xx = 0.;
        let mut total = 0.;
        let mut n = 0.;
        for pair in points.windows(2).filter(|p| p[0].run == p[1].run) {
            let dt = (pair[1].at - pair[0].at) as f64 / HOUR as f64;
            let dx = pair[1].credits - pair[0].credits;
            tt += dt * dt;
            tx += dt * dx;
            xx += dx * dx;
            total += dt;
            n += 1.;
        }
        if total * total >= 0.9975 * tt * n || tx * tx >= 0.9999 * tt * xx {
            return None;
        }
        for (data, mask) in [(&combined, 3), (&rows, 3), (&rows, 5), (&rows, 7)] {
            if let Some(solution) = solve(data, mask)
                && solution.1 + 0.01 < best.1 * (if mask == 7 { 0.82 } else { 0.96 })
            {
                best = solution;
            }
        }
    }
    if best.2 > 1.0 || best.0[0] < base[0] * 0.25 {
        return None;
    }
    let full = 100. / best.0[0];
    (full.is_finite() && full > 0.).then_some(Fit {
        full,
        loss: best.1,
        mixed: best.0[1] > 0. || best.0[2] > 0.,
    })
}

fn segmented(points: &[Edge], only: bool) -> (Option<Fit>, Option<f64>) {
    let base = regression(points, only);
    if points.len() < 12 || base.is_some_and(|f| f.loss < 0.02) {
        return (base, None);
    }
    let mut chosen = (base, None);
    let mut best = base.map_or(f64::INFINITY, |b| b.loss * 0.35);
    for cut in 6..=points.len() - 6 {
        let Some(left) = regression(&points[..cut], only) else {
            continue;
        };
        let Some(right) = regression(&points[cut..], only) else {
            continue;
        };
        let diff = (left.full - right.full).abs() / left.full.max(right.full);
        if diff >= 0.22 && left.loss + right.loss < best && !(left.mixed && right.mixed) {
            best = left.loss + right.loss;
            chosen = (Some(right), Some(points[cut].pct));
        }
    }
    chosen
}

pub(super) fn estimate(points: &[Edge], windows: &[(i64, i64)], unsafe_times: &[i64]) -> Estimate {
    let (auto, split) = segmented(points, false);
    let mut est = Estimate {
        steps: steps(points),
        median: median(points),
        split,
        ..Estimate::default()
    };
    if !windows.is_empty() {
        est.calibrated = true;
        let mut best = 0;
        for &(a, b) in windows {
            if unsafe_times.iter().any(|t| *t >= a && *t < b) {
                continue;
            }
            let sample = points
                .iter()
                .copied()
                .filter(|e| e.left >= a && e.right < b && split.is_none_or(|p| e.pct >= p))
                .collect::<Vec<_>>();
            let count = steps(&sample);
            if count < 5 || count <= best {
                continue;
            }
            let (fit, boundary) = segmented(&sample, true);
            if let Some(f) = fit {
                est.full = Some(f.full);
                est.split = boundary.or(split);
                est.steps = count;
                best = count;
            }
        }
        est.pending = est.full.is_none();
    } else if let Some(fit) = auto {
        est.full = Some(fit.full);
        est.mixed = fit.mixed;
    } else {
        est.pending = true
    }
    est
}

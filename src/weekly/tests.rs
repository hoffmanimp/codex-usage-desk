use super::{
    fit::{Edge, HOUR, edges, estimate},
    *,
};
use serde_json::json;
use std::{fs, io::Write};

fn reading(t: i64, reset: i64, pct: f64) -> Reading {
    Reading {
        at: t,
        reset,
        pct,
        plan: Plan::Pro,
    }
}
fn trace(n: i64, regular: bool, change: bool, background: f64) -> Vec<Edge> {
    let mut x = 0.;
    let mut t = 0;
    (1..=n)
        .map(|i| {
            let step = if regular {
                120000
            } else {
                [25000, 110000, 250000, 60000, 450000, 32000][i as usize % 6]
            };
            t += step;
            let per = if change && i > n / 2 { 170. } else { 100. };
            x += per * (1. - background * (step as f64 / HOUR as f64));
            Edge {
                at: t,
                pct: i as f64,
                credits: x,
                run: 0,
                left: t - 10,
                right: t + 10,
                active: 0.,
            }
        })
        .collect()
}
#[test]
fn shared_regression_separates_background_from_local_spend() {
    for extra in [0., 1., 2.5, 4.] {
        let points = trace(36, false, false, extra);
        let fit = estimate(&points, &[], &[]);
        assert!((fit.full.unwrap() - 10000.).abs() < 1e-5);
        assert_eq!(fit.mixed, extra > 0.);
        assert_eq!(fit.split, None);
    }
}
#[test]
fn separate_known_activity_can_explain_a_different_rate() {
    let mut points = trace(42, false, false, 0.);
    let mut active = 0.;
    let mut prev = 0;
    for (n, e) in points.iter_mut().enumerate() {
        if (7..20).contains(&n) {
            active += (e.at - prev) as f64 / HOUR as f64
        }
        e.active = active;
        e.credits -= active * 500.;
        prev = e.at;
    }
    let fit = estimate(&points, &[], &[]);
    assert!(fit.mixed);
    assert!((fit.full.unwrap() - 10000.).abs() < 0.001);
}
#[test]
fn weak_evidence_remains_pending_and_calibration_checks_both_endpoints() {
    let p = trace(20, true, false, 0.);
    assert!(estimate(&p, &[], &[]).full.is_none());
    assert!(estimate(&p, &[(0, p[5].right)], &[]).full.is_none());
    let intervals = [(p[0].left, p[5].right + 1)];
    let f = estimate(&p, &intervals, &[]);
    assert!(f.calibrated && (f.full.unwrap() - 10000.).abs() < 1e-5);
    assert!(estimate(&p, &intervals, &[p[2].at]).full.is_none());
    assert!(interval(100, 100).is_err());
    assert!(interval(10, now() + DAY).is_err());
}
#[test]
fn sustained_change_uses_recent_segment_and_ignores_old_pin() {
    let p = trace(42, false, true, 0.);
    let f = estimate(&p, &[], &[]);
    assert!(f.split.is_some());
    assert!((f.full.unwrap() - 17000.).abs() < 70.);
    assert!(estimate(&p, &[(0, p[14].at)], &[]).full.is_none());
}
#[test]
fn chronological_resets_late_reports_and_single_steps() {
    let mut data = vec![
        reading(1, WEEK, 90.),
        reading(4, WEEK + 1200, 91.),
        reading(9, WEEK, 91.),
        reading(12, WEEK, 93.),
        reading(20, WEEK, 94.),
        reading(23, WEEK, 100.),
        reading(27, WEEK, 95.),
        reading(HOUR, WEEK + HOUR, 0.),
        reading(HOUR + 1, WEEK, 100.),
    ];
    data[2].plan = Plan::Unknown;
    let groups = cycles(&data);
    assert_eq!(groups.len(), 2);
    assert_eq!(groups[0].last().unwrap().pct, 100.);
    let e = edges(&groups[0], &[(2, 11.), (8, 10.)], &[]);
    assert_eq!(e.len(), 2);
    assert_eq!((e[0].at, e[1].at), (2, 16));
    assert_ne!(e[0].run, e[1].run);
    let result = report(
        &Account {
            readings: data,
            ..Account::default()
        },
        false,
        &[],
        0,
        &[],
        HOUR + 2,
    );
    assert_eq!(result["cycles"][1]["remaining"], 0.);
    assert_eq!(result["cycles"][1]["early"], true);
    assert!(result["cycles"][1]["full"].is_null());
}
#[test]
fn matched_spend_ignores_before_after_and_saturation() {
    let obs = [
        reading(2, WEEK, 10.),
        reading(6, WEEK, 40.),
        reading(9, WEEK, 100.),
    ];
    let gap = residual(
        &obs,
        &[(1, 110.), (3, 150.), (6, 300.), (7, 560.)],
        Some(1000.),
    )
    .unwrap();
    assert_eq!(gap["local"], 190.);
    assert_eq!(gap["net"], 110.);
    assert_eq!(gap["low"], 100.);
    assert_eq!(gap["high"], 120.);
    assert!(residual(&obs, &[], None).is_none());
    assert!(residual(&obs, &[(5, 700.)], Some(1000.)).is_none());
}

fn line(at: i64, kind: &str, p: Value) -> String {
    json!({"timestamp":at,"type":kind,"payload":p}).to_string() + "\n"
}
fn batch(start: i64, steps: usize, index: usize, owner: &str, model: &str) -> String {
    let id = format!("t-{index}");
    let mut data = line(
        start,
        "session_meta",
        json!({"id":id,"creator_account_id":owner,"base_instructions":"secret"}),
    );
    data += &line(
        start,
        "event_msg",
        json!({"type":"thread_settings_applied","thread_id":id,
        "thread_settings":{"model":model,"service_tier":"default"}}),
    );
    let reading = |t: i64, p: usize| {
        line(
            t,
            "event_msg",
            json!({"type":"token_count","rate_limits":{"limit_id":"codex","plan_type":"pro","primary":{"used_percent":98,"window_minutes":300,"resets_at":(start+HOUR)/1000},"secondary":{"used_percent":p,"window_minutes":10080,"resets_at":(start+WEEK)/1000}}}),
        )
    };
    data += &reading(start, 0);
    for i in 1..=steps {
        let at = start + i as i64 * 95000 + (i as i64 % 3) * 25000;
        data += &line(
            at - 5000,
            "token_usage_record",
            json!({"thread_id":id,"response_id":format!("r-{index}-{i}"),"turn_id":"test","model":model,"usage":{"input_tokens":1000000,"cached_input_tokens":100000,"output_tokens":1000,"reasoning_output_tokens":990}}),
        );
        data += &reading(at - 100, i - 1);
        data += &reading(at, i);
    }
    data
}
#[test]
fn readonly_replay_keeps_accounts_apart_and_skips_duplicate_archives() {
    let temp = tempfile::tempdir().unwrap();
    let home = temp.path().to_owned();
    let logs = home.join("sessions");
    fs::create_dir(&logs).unwrap();
    let cfg = Config {
        home: home.clone(),
        root: home.clone(),
        state: home.join("state"),
        port: 0,
    };
    let start = now() - 3 * HOUR;
    let body = batch(start, 38, 1, "sensitive", "gpt-6.3-astra");
    let file = logs.join("one.jsonl");
    fs::write(&file, &body).unwrap();
    fs::write(
        logs.join("two.jsonl.zst"),
        zstd::encode_all(body.as_bytes(), 1).unwrap(),
    )
    .unwrap();
    fs::write(
        logs.join("older.jsonl"),
        batch(start - 1, 3, 2, "unrelated", "gpt-6.2-sol"),
    )
    .unwrap();
    let mut index = Index::default();
    let data = index.calculate(&cfg, &vec![], &[], &|| false).unwrap();
    let row = &data["current"];
    assert_eq!(row["requests"], 38);
    assert_eq!(row["usedPercent"], 38.);
    assert_eq!(row["credits"], 38. * 182.);
    assert!((row["full"].as_f64().unwrap() - 18200.).abs() < 0.01);
    assert!(row.get("apiUsd").is_none());
    assert!(row["baseUsd"].is_null());
    assert_eq!(row["baseUsdCount"], 0);
    assert!(!data.to_string().contains("sensitive") && !data.to_string().contains("secret"));
    assert!(!cfg.state.exists());
    let mut f = fs::OpenOptions::new().append(true).open(&file).unwrap();
    let late = line(
        start + 2 * HOUR,
        "event_msg",
        json!({"type":"task_complete","turn_id":"test","service_tier":"priority"}),
    );
    f.write_all(late.trim_end().as_bytes()).unwrap();
    assert_eq!(
        index.calculate(&cfg, &vec![], &[], &|| false).unwrap()["current"]["credits"],
        38. * 182.
    );
    writeln!(f).unwrap();
    assert_eq!(
        index.calculate(&cfg, &vec![], &[], &|| false).unwrap()["current"]["credits"],
        38. * 364.
    );
}
#[test]
fn weekly_replay_matches_the_overview_across_cycles_and_delayed_reports() {
    let temp = tempfile::tempdir().unwrap();
    let home = temp.path().to_owned();
    let cfg = Config {
        root: home.clone(),
        state: home.clone(),
        home: home.clone(),
        port: 0,
    };
    fs::create_dir(home.join("sessions")).unwrap();
    let db = crate::db::open(&cfg).unwrap();
    let start = now() - HOUR;
    let model = "gpt-6.3-astra";
    let versions = vec![Arc::new(
        json!({"id":"old","observedAt":1,"models":{(model):{
            "standard":{"short":[8,0.4,null,40],"long":[16,0.8,null,60],"threshold":272000}
        }}}),
    )];
    for cycle in 0..2 {
        let at = start - cycle * WEEK;
        fs::write(
            home.join(format!("sessions/{cycle}.jsonl")),
            batch(at, 12, cycle as usize, "account", model),
        )
        .unwrap();
        for i in 1..=12 {
            let rec = crate::model::Record {
                id: format!("r-{cycle}-{i}"),
                model: model.into(),
                at: at + i * 95000,
                tier: "default".into(),
                input: 1_000_000,
                cached: 100_000,
                written: Some(0),
                output: 1_000,
                ..Default::default()
            };
            crate::db::charge(&db, &rec, &versions).unwrap();
        }
    }
    // The ledger timestamps completion, while a usage event can arrive later.
    db.execute(
        "UPDATE charges SET at=? WHERE id='r-1-1'",
        [now() - 30 * DAY - 500],
    )
    .unwrap();
    let mut index = Index::default();
    let result = index.calculate(&cfg, &versions, &[], &|| false).unwrap();
    assert_eq!(result["cycles"].as_array().unwrap().len(), 2);
    for row in result["cycles"].as_array().unwrap() {
        assert_eq!(row["credits"], 12. * 182.);
        assert_eq!(row["baseUsdCount"], 12);
        assert!((row["baseUsd"].as_f64().unwrap() - 12. * 7.28).abs() < 1e-9);
        assert!(row.get("apiUsd").is_none());
    }
    let incomplete = index.calculate(&cfg, &vec![], &[], &|| false).unwrap();
    assert_eq!(
        incomplete["current"]["baseUsd"],
        result["current"]["baseUsd"]
    );
    assert_eq!(incomplete["current"]["baseUsdCount"], 12);
    assert_eq!(incomplete["current"]["full"], result["current"]["full"]);
    let paid: f64 = db
        .query_row("SELECT sum(amount) FROM charges", [], |r| r.get(0))
        .unwrap();
    assert!((paid - 24. * 7.28).abs() < 1e-9);
}
#[test]
fn early_week_may_reference_two_complete_cycles_but_never_recycles_itself() {
    let tmp = tempfile::tempdir().unwrap();
    let home = tmp.path().to_owned();
    let cfg = Config {
        home: home.clone(),
        root: home.clone(),
        state: home.join("state"),
        port: 0,
    };
    let start = now() - HOUR;
    fs::create_dir(home.join("sessions")).unwrap();
    for i in 0..3 {
        let body = batch(
            start - i as i64 * WEEK,
            if i == 0 { 2 } else { 37 },
            i,
            "test",
            "gpt-6.3-astra",
        );
        fs::write(home.join(format!("sessions/{i}.jsonl")), body).unwrap();
    }
    let v = Index::default()
        .calculate(&cfg, &vec![], &[], &|| false)
        .unwrap();
    assert_eq!(v["current"]["method"], "history");
    assert_eq!(v["current"]["references"], 2);
    assert_eq!(v["cycles"][1]["history"], "used");
}

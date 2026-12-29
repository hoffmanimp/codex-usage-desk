use super::*;
use crate::model::{DAY, Record, Samples, day_start};
use crate::parser::{Parser, history_row};
use crate::pricing::{explain, parse_deprecations, parse_prices, quote};
use rusqlite::Connection;
use serde_json::json;
use tempfile::TempDir;

fn fixture() -> (TempDir, Config, Connection) {
    let dir = TempDir::new().unwrap();
    let state = dir.path().to_path_buf();
    let cfg = Config {
        root: state.clone(),
        home: state.join("codex"),
        state,
        port: 48765,
    };
    let db = db::open(&cfg).unwrap();
    (dir, cfg, db)
}
fn r(id: &str) -> Record {
    Record {
        kind: "response".into(),
        id: id.into(),
        thread: "thread".into(),
        model: "gpt-test".into(),
        tier: "default".into(),
        input: 1000,
        cached: 700,
        written: Some(0),
        output: 100,
        reasoning: 22,
        total: 1100,
        stream: Some(5000),
        duration: Some(10000),
        at: now() - 1000,
        ..Default::default()
    }
}
fn entry(kind: &str, payload: Value, t: i64) -> Value {
    json!({"type":kind,"payload":payload,"timestamp":t})
}
fn parser() -> Parser {
    let mut p = Parser::default();
    p.feed(&entry(
        "session_meta",
        json!({"id":"own","cwd":"C:/work/demo"}),
        0,
    ));
    p.feed(&entry(
        "turn_context",
        json!({"model":"gpt-test","service_tier":"priority"}),
        0,
    ));
    p
}
fn usage(id: &str, t: i64) -> Value {
    entry(
        "token_usage_record",
        json!({"response_id":id,"thread_id":"own","usage":{"input_tokens":1000,"output_tokens":100,"cached_input_tokens":700,"reasoning_output_tokens":30,"cache_write_input_tokens":0}}),
        t,
    )
}

#[test]
fn parser_separates_generation_tool_wait_and_late_accounting() {
    let mut p = parser();
    p.feed(&entry("event_msg", json!({"type":"task_started"}), 1000));
    p.feed(&entry("event_msg",json!({"type":"item_completed","item":{"type":"Reasoning","id":"a"},"started_at_ms":5000,"completed_at_ms":6000}),6000));
    p.feed(&entry(
        "response_item",
        json!({"type":"function_call","id":"tool"}),
        7000,
    ));
    p.feed(&entry(
        "response_item",
        json!({"type":"function_call_output"}),
        20000,
    ));
    p.feed(&entry(
        "event_msg",
        json!({"type":"thread_settings_applied","thread_settings":{"service_tier":"default"}}),
        20500,
    ));
    let one = p.feed(&usage("a", 21000)).unwrap();
    assert_eq!(
        (one.duration, one.stream, one.at, one.tier.as_str()),
        (Some(6000), Some(2000), 7000, "priority")
    );
    let mut p: Parser = serde_json::from_value(json!(p)).unwrap();
    p.feed(&entry(
        "response_item",
        json!({"type":"message","role":"assistant","id":"b","content":"PRIVATE"}),
        23000,
    ));
    p.feed(&entry("event_msg",json!({"type":"item_completed","item":{"type":"AgentMessage","id":"b"},"started_at_ms":22000,"completed_at_ms":23000}),23000));
    let two = p.feed(&usage("b", 24000)).unwrap();
    assert_eq!(
        (two.duration, two.stream, two.tier.as_str()),
        (Some(3000), Some(1000), "default")
    );
    assert!(!json!(p).to_string().contains("PRIVATE"));
}
#[test]
fn empty_reasoning_and_replayed_usage_never_create_speed() {
    let mut p = parser();
    p.feed(&entry("event_msg", json!({"type":"task_started"}), 1000));
    p.feed(&entry("event_msg",json!({"type":"item_completed","item":{"type":"Reasoning","id":"r","raw_content":[],"summary_text":[]},"started_at_ms":2000,"completed_at_ms":2001}),2001));
    let rec = p.feed(&usage("own", 2020)).unwrap();
    assert_eq!(rec.stream, None);
    assert_eq!(rec.duration, Some(1001));
    assert_eq!(rec.total, 1100);
    assert!(
        p.feed(&entry(
            "event_msg",
            json!({"type":"token_count","info":{"last_token_usage":{"output_tokens":100}}}),
            2500
        ))
        .is_none()
    );
}
#[test]
fn child_ignores_inherited_records() {
    let mut p = Parser::default();
    p.feed(&entry(
        "session_meta",
        json!({"id":"own","forked_from_id":"parent"}),
        3000,
    ));
    assert!(p.feed(&usage("earlier", 1000)).is_none());
    let mut foreign = usage("inherited", 5000);
    foreign["payload"]["thread_id"] = json!("foreign");
    assert!(p.feed(&foreign).is_none());
    assert_eq!(p.feed(&usage("mine", 6000)).unwrap().duration, None);
}
#[test]
fn compatibility_feed_contains_only_usage_and_routing() {
    for (kind, payload) in [
        (
            "session_meta",
            json!({"id":"a","instructions":"PRIVATE","cwd":"PRIVATE","source":{"subagent":{"thread_spawn":{"parent_thread_id":"t","message":"PRIVATE"}}}}),
        ),
        (
            "turn_context",
            json!({"metadata":{"model":"gpt-test","body":"PRIVATE"},"prompt":"PRIVATE"}),
        ),
        (
            "token_usage_record",
            json!({"response_id":"r","usage":{"output_tokens":2,"token":"PRIVATE"}}),
        ),
        (
            "event_msg",
            json!({"type":"token_count","info":{"last_token_usage":{"output_tokens":2},"body":"PRIVATE"}}),
        ),
    ] {
        let row =
            history_row(&json!({"type":kind,"payload":payload,"timestamp":"2026-10-13T01:00:00Z"}))
                .unwrap();
        assert!(!row.to_string().contains("PRIVATE"));
    }
    assert!(
        history_row(
            &json!({"type":"response_item","payload":{"type":"message","content":"PRIVATE"}})
        )
        .is_none()
    );
}
#[test]
fn shanghai_midnight_and_inclusive_history_window() {
    let t = chrono::DateTime::parse_from_rfc3339("2026-12-12T00:00:00+08:00")
        .unwrap()
        .timestamp_millis();
    assert_eq!(day_start(t), t);
    assert_eq!(day_start(t - 1), t - DAY);
    let snap = json!({"capturedAt":t,"daily":[{"date":"2026-12-12","totalTokens":1100,"inputTokens":200,"cacheReadTokens":700,"cacheCreationTokens":100,"outputTokens":100},{"date":"2026-12-11","totalTokens":5}]});
    let v = overview(&snap, &[], 1, t, false, false);
    assert_eq!(v["history"]["total"]["tokens"], 1100);
    assert_eq!(v["history"]["total"]["cacheRate"], 0.7);
    assert_eq!(
        overview(&snap, &[], 7, t, false, false)["history"]["total"]["tokens"],
        1105
    );
}
#[test]
fn burst_filter_does_not_discard_output_or_the_other_clock() {
    let mut burst = r("burst");
    burst.output = 665;
    burst.stream = Some(78);
    burst.duration = Some(26431);
    let limits = model::Limits::default();
    assert!(limits.screen(&mut burst));
    assert_eq!(burst.duration, Some(26431));
    assert_eq!(burst.stream, None);
    let s = model::speed(&[r("normal"), burst], now(), 60);
    assert_eq!(s["generation"], 20.0);
    assert_eq!(s["timedCount"], 2);
    assert_eq!(s["tokens"], 765);
    assert_eq!(s["throughput"], 12.75);
    assert_eq!(s["outlierCount"], 1);
}
#[test]
fn long_runs_of_delivery_bursts_do_not_train_the_rate_filter() {
    let mut s = Samples::default();
    let mut fast = r("batch");
    fast.output = 741;
    fast.stream = Some(32);
    fast.duration = Some(17980);
    fast.timing_version = 2;
    fast.first_delay = Some(17948);
    for _ in 0..600 {
        s.add(&fast)
    }
    let limits = s.limits();
    assert!(limits.screen(&mut fast));
    assert_eq!(
        (fast.stream, fast.duration, fast.first_delay),
        (None, Some(17980), None)
    );
    let data = model::speed(&[fast.clone()], now(), 300);
    assert!(data["generation"].is_null() && data["median"].is_null());
    assert_eq!(data["tokens"], 741);
    assert!(
        data["effective"]
            .as_f64()
            .is_some_and(|v| (41.0..42.).contains(&v))
    );
    let paired = model::speed(&[fast, r("clean")], now(), 300);
    assert_eq!(paired["pairedCount"], 1);
    assert_eq!(paired["effective"], 10.);
    assert_ne!(paired["effective"], paired["overallEffective"]);
    let mut longer = r("tail");
    longer.output = 663;
    longer.stream = Some(1666);
    longer.duration = Some(21504);
    longer.timing_version = 2;
    assert!(limits.screen(&mut longer));
    assert!(longer.stream.is_none() && longer.duration.is_some());
    let mut recovered = r("measured");
    recovered.timing_version = 2;
    assert!(!limits.screen(&mut recovered));
}
#[test]
fn high_rates_are_checked_only_against_peers() {
    let mut samples = Samples::default();
    for _ in 0..9 {
        samples.add(&r("a"));
    }
    let mut fast = r("b");
    fast.output = 500;
    fast.stream = Some(100);
    fast.duration = Some(1100);
    fast.tier = "priority".into();
    let bounds = samples.limits();
    assert!(!bounds.screen(&mut fast));
    fast.tier = "default".into();
    assert!(bounds.screen(&mut fast));
    assert_eq!(fast.duration, None);
    assert_eq!(fast.stream, None);
}
fn price_version(at: i64) -> Arc<Value> {
    let standard = json!({"short":[8,0.4,null,40],"long":[16,0.8,null,60],"threshold":272000,"cacheWrites":{"short":{"30m":10,"12h":20},"long":{"30m":20,"12h":40}}});
    Arc::new(
        json!({"id":"v1","observedAt":at,"models":{"gpt-test":{"standard":standard,"fast":{"short":[16,0.8,null,80],"long":[32,1.6,null,120],"threshold":272000}}}}),
    )
}
#[test]
fn price_versions_follow_request_time_and_preserve_unknown() {
    let mut rec = r("r");
    rec.requested_at = Some(1000);
    assert_eq!(
        quote(&rec, &vec![price_version(1001)])["reason"],
        "historical_price_unavailable"
    );
    let versions = vec![price_version(1000)];
    let original = quote(&rec, &versions);
    assert_eq!(original["amount"], 0.00668);
    assert_eq!(explain(&original, &versions)["available"], true);
    rec.tier = "priority".into();
    assert_eq!(quote(&rec, &versions)["amount"], 0.01336);
    rec.tier = "ultrafast".into();
    assert_eq!(quote(&rec, &versions)["reason"], "tier_not_listed");
    rec.tier = "unknown".into();
    assert_eq!(quote(&rec, &versions)["assumedTier"], true);
    rec.written = Some(100);
    assert_eq!(quote(&rec, &versions)["reason"], "cache_write_ttl_missing");
    rec.cache_write_ttl = Some("12h".into());
    let result = quote(&rec, &versions);
    assert_eq!(explain(&result, &versions)["parts"][2]["rate"], 20);
    rec.input = 272000;
    assert_eq!(quote(&rec, &versions)["long"], false);
    rec.input += 1;
    assert_eq!(quote(&rec, &versions)["long"], true);
}
#[test]
fn base_rates_keep_historical_speed_cache_write_and_output_categories() {
    let mut rec = r("old");
    rec.requested_at = Some(1000);
    rec.input = 300000;
    rec.cached = 280000;
    rec.written = Some(1000);
    rec.cache_write_ttl = Some("12h".into());
    rec.output = 10000;
    let versions = vec![price_version(1)];
    let frozen = quote(&rec, &versions);
    assert_eq!(frozen["amount"], 0.684);
    assert_eq!(frozen["cachedAmount"], 0.112);
    assert_eq!(frozen["long"], true);
    let mut next = (*price_version(2000)).clone();
    next["id"] = json!("new");
    next["models"]["gpt-test"]["standard"]["short"][0] = json!(90);
    let new = Arc::new(next);
    let both = vec![versions[0].clone(), new.clone()];
    let mut legacy = frozen.clone();
    legacy["basis"] = Value::Null;
    legacy["amount"] = json!(1.168);
    let mut no_ttl = legacy.clone();
    pricing::normalize_base(&mut legacy, &vec![new]);
    assert!(legacy["amount"].is_null());
    pricing::normalize_base(&mut legacy, &both);
    assert_eq!(legacy["amount"], 0.684);
    assert_eq!(explain(&legacy, &both)["parts"][2]["rate"], 20);
    assert_eq!(explain(&legacy, &both)["parts"][3]["rate"], 40);
    no_ttl["usage"]["cacheWriteTtl"] = Value::Null;
    pricing::normalize_base(&mut no_ttl, &both);
    assert!(no_ttl["amount"].is_null());
    rec.written = Some(0);
    rec.tier = "priority".into();
    let fast = quote(&rec, &versions);
    assert_eq!(fast["amount"], 1.344);
    rec.input = 272000;
    rec.cached = 270000;
    let edge = quote(&rec, &versions);
    rec.input += 1;
    let long = quote(&rec, &versions);
    assert!(
        (long["amount"].as_f64().unwrap() - edge["amount"].as_f64().unwrap() - 16e-6).abs() < 1e-10
    );
}
#[test]
fn upgrading_old_costs_once_keeps_both_forecast_windows_and_all_tokens() {
    let (_dir, _cfg, db) = fixture();
    let versions = vec![price_version(10)];
    let mut rec = r("legacy");
    let today = day_start(now());
    rec.at = today + 60000;
    rec.input = 300000;
    rec.cached = 280000;
    rec.output = 10000;
    rec.total = 310000;
    db::insert(&db, &rec, &versions).unwrap();
    let mut charge = quote(&rec, &versions);
    charge.as_object_mut().unwrap().remove("basis");
    charge.as_object_mut().unwrap().remove("cachedAmount");
    charge["amount"] = json!(1.144);
    db.execute(
        "update charges set data=?1,amount=1.144",
        [charge.to_string()],
    )
    .unwrap();
    let at = now();
    let mut last = Value::Null;
    for i in 0..=12 {
        let t = at - (12 - i) * 5 * 60000;
        last = json!({"limitId":"codex","time":t,
          "primary":{"minutes":300,"resetAt":at/1000+3600,"usedPercent":20+i},
          "secondary":{"minutes":10080,"resetAt":at/1000+86400,"usedPercent":4+i}});
        db.execute(
            "INSERT INTO quota_observations VALUES('codex',?,?)",
            rusqlite::params![t, last.to_string()],
        )
        .unwrap();
    }
    let view = || {
        let history = forecast::Series::load(&db, at).unwrap();
        let mut status = json!({"buckets":[last]});
        history.attach(&mut status, &forecast::Series::default(), at);
        status
    };
    let before = view();
    for k in ["primary", "secondary"] {
        assert!(
            before["buckets"][0][k]["forecasts"]
                .as_array()
                .unwrap()
                .iter()
                .any(|p| p["perHour"].as_f64() == Some(12.))
        );
    }
    for _ in 0..2 {
        db::normalize_codex_costs(&db, &versions).unwrap();
        assert_eq!(view(), before);
        let hourly = db::hourly_usage(&db, today).unwrap();
        let daily = db::daily_prices(&db).unwrap();
        assert_eq!(hourly[0]["input"], 300000);
        assert_eq!(hourly[0]["output"], 10000);
        assert_eq!(hourly[0]["amount"], 0.672);
        assert_eq!(daily[0]["amount"], 0.672);
        assert_eq!(daily[0]["cachedAmount"], 0.112);
        for days in [1, 7, 30] {
            let overview = overview(&Value::Null, &daily, days, at, false, false);
            assert_eq!(overview["versionedCost"]["amount"], 0.672);
            assert_eq!(overview["versionedCost"]["cachedAmount"], 0.112);
        }
    }
}
#[test]
fn ledger_restarts_and_new_rates_preserve_paid_rows() {
    let (_d, _cfg, db) = fixture();
    let mut item = r("a");
    assert!(db::insert(&db, &item, &vec![price_version(10)]).unwrap());
    let raw = || {
        db.query_row("SELECT data FROM charges WHERE id='a'", [], |r| {
            r.get::<_, String>(0)
        })
        .unwrap()
    };
    let frozen = raw();
    item.output = 900;
    assert!(!db::insert(&db, &item, &vec![]).unwrap());
    db::backfill(&db, &vec![]).unwrap();
    assert_eq!(frozen, raw());
}
#[test]
fn pricing_rejects_malformed_tables_and_understands_retention() {
    let head = "# Pricing\nPrices per 1M tokens.\nShort context: ≤272K input tokens. Long context: >272K input tokens.\n";
    let header = "| Model | Short context input | Short context output | Short context cached input | Short context 30m write | Short context 12h write | Long context input | Long context output | Long context cached input | Long context 30m write | Long context 12h write |\n";
    let table = format!(
        "{header}|{}|\n{}",
        ["---"; 11].join("|"),
        (0..5)
            .map(|i| format!(
                "| gpt-{i} | $8 | $40 | $0.4 | $10 | $20 | $16 | $60 | $0.8 | $20 | $40 |\n"
            ))
            .collect::<String>()
    );
    let doc = format!(
        "{head}### Standard pricing data\n{table}### Fast pricing data\n{table}### Ultrafast pricing data\n{table}### Batch pricing data\n#### Flex\n{table}"
    );
    let v = parse_prices(&doc).unwrap();
    assert_eq!(v["gpt-0"]["flex"]["long"], json!([16, 0.8, null, 60]));
    assert_eq!(v["gpt-0"]["standard"]["cacheWrites"]["short"]["12h"], 20);
    let prose=doc.replace(head,"# Pricing\nPrices per 1M tokens.\nUse **Short** for requests with up to 272,000 input tokens, including cached input. Above 272,000 input tokens, Long rates apply.\n");
    assert_eq!(parse_prices(&prose).unwrap(), v);
    assert!(parse_prices(&prose.replace("Above 272,000", "Above 270,000")).is_err());
    assert!(parse_prices(&prose.replace("272,000", "2,720,00")).is_err());
    assert!(parse_prices(&doc.replace("$10", "$NaN")).is_err());
    assert!(parse_prices("<html>").is_err());
    assert!(parse_deprecations("unavailable").is_err());
}
#[test]
fn invalid_price_manifest_blocks_refresh() {
    let tmp = TempDir::new().unwrap();
    fs::create_dir(tmp.path().join("pricing")).unwrap();
    fs::write(
        tmp.path().join("pricing/state.json"),
        r#"{"schema":1,"versions":[{"id":"../invalid"}]}"#,
    )
    .unwrap();
    assert!(Prices::load(tmp.path()).broken);
}
#[test]
fn quota_validation_and_retention() {
    let (_tmp, _c, db) = fixture();
    let mut q = quota::Quota::load(&db);
    let t = now() - 180000;
    q.started = t;
    let limit = |x: i64, n: i64| {
        quota::event(&json!({"limit_id":"codex","secret":"PRIVATE","primary":{"used_percent":n,"window_minutes":300}}),t+x,true).unwrap()
    };
    q.ingest(
        &db,
        vec![
            limit(0, 40),
            limit(1000, 40),
            limit(60000, 40),
            limit(61000, 41),
            limit(0, 5),
        ],
    );
    let result = quota::history(&db, &q.status(), "codex", 1).unwrap();
    assert_eq!(result["observations"], 3);
    assert_eq!(result["points"].as_array().unwrap().len(), 2);
    assert!(!result.to_string().contains("PRIVATE"));
    assert!(quota::event(&json!({"primary":{"used_percent":"bad"}}), t, true).is_none());
}
#[test]
fn weekly_only_logs_keep_the_last_five_hour_reading_but_not_in_history() {
    let (_tmp, _, db) = fixture();
    let t = now() - 120_000;
    let reset = (t + 100_000) / 1000;
    let five = json!({"used_percent":0,"window_minutes":300,"resets_at":reset});
    let week = json!({"used_percent":71,"window_minutes":10080});
    let mut q = quota::Quota::load(&db);
    q.started = t;
    let log = |delta, p: &Value, s: &Value| {
        quota::event(
            &json!({"limit_id":"codex","primary":p,"secondary":s}),
            t + delta,
            true,
        )
        .unwrap()
    };
    q.ingest(
        &db,
        vec![log(0, &five, &week), log(10_000, &week, &Value::Null)],
    );
    let mut q = quota::Quota::load(&db);
    q.ingest(&db, vec![log(20_000, &week, &Value::Null)]);
    let status = q.status();
    let b = &status["buckets"][0];
    assert_eq!(b["secondary"]["minutes"], 300.);
    assert_eq!(b["secondary"]["usedPercent"], 0.);
    assert_eq!(b["secondary"]["observedAt"], t);
    assert_eq!(b["time"], t + 20_000);
    let h = quota::history(&db, &status, "codex", 1).unwrap();
    assert_eq!(h["points"][0]["primary"]["minutes"], 300.);
    assert!(h["points"][1]["secondary"].is_null());
    assert!(!h.to_string().contains("observedAt"));
    q.ingest(&db, vec![log(110_000, &week, &Value::Null)]);
    assert!(q.status()["buckets"][0]["secondary"].is_null());
}
#[test]
fn upgrade_recovers_an_active_five_hour_reading_from_weekly_only_cache() {
    let (_tmp, _, db) = fixture();
    let t = now() - 90_000;
    let mut q = quota::Quota::load(&db);
    q.started = t;
    q.ingest(
        &db,
        vec![quota::event(&json!({"limit_id":"codex",
        "secondary":{"used_percent":10,"window_duration_mins":300,"resets_at":t/1000+800}
    }), t, true).unwrap()],
    );
    let weekly = quota::event(
        &json!({"limit_id":"codex","primary":{"used_percent":15,"window_minutes":10080}}),
        t + 1000,
        true,
    )
    .unwrap();
    let old = json!({"version":1,"startedAt":t,"buckets":[weekly]});
    db.execute(
        "UPDATE meta SET value=? WHERE key='quota-history-state'",
        [old.to_string()],
    )
    .unwrap();
    let upgraded = quota::Quota::load(&db).status();
    let short = &upgraded["buckets"][0]["secondary"];
    assert_eq!(short["minutes"], 300.);
    assert_eq!(short["observedAt"], t);
}
#[test]
fn active_windows_before_first_launch_can_seed_the_card_without_history() {
    let (_tmp, _, db) = fixture();
    let mut q = quota::Quota::load(&db);
    let t = q.started - 60_000;
    let event = quota::event(
        &json!({"limit_id":"codex",
            "primary":{"used_percent":11,"window_minutes":300,"resets_at":t/1000+500},
            "secondary":{"used_percent":4,"window_minutes":10080,"resets_at":t/1000+30}
        }),
        t,
        true,
    )
    .unwrap();
    q.ingest(&db, vec![event]);
    let q = quota::Quota::load(&db);
    let status = q.status();
    assert_eq!(status["buckets"][0]["primary"]["minutes"], 300.);
    assert!(status["buckets"][0]["secondary"].is_null());
    assert_eq!(
        quota::history(&db, &status, "codex", 1).unwrap()["points"],
        json!([])
    );
}
#[test]
fn account_windows_merge_by_duration_and_never_copy_private_or_unrelated_fields() {
    let t = now() - 2_000;
    let five =
        json!({"usedPercent":23,"windowDurationMins":300,"resetsAt":t/1000+350,"detail":"PRIVATE"});
    let week = json!({"usedPercent":81,"windowDurationMins":10080});
    let account = quota::account_windows(
        &json!({
            "rateLimits":{"limitId":"codex","primary":five,"secondary":null,"planType":"PRIVATE"},
            "rateLimitsByLimitId":{
                "codex":{"primary":week,"credits":{"id":"PRIVATE"}},
                "other":{"limitId":"other","secondary":week},
                "invalid":{"limitId":"other","primary":five}
            },
            "rateLimitResetCredits":{"credits":[{"id":"PRIVATE"}]}
        }),
        t,
    );
    assert_eq!(account.len(), 2);
    assert!(!json!(account).to_string().contains("PRIVATE"));
    let status = quota::display(&Value::Null, &account);
    let b = &status["buckets"][0];
    assert_eq!(b["limitId"], "codex");
    assert_eq!(b["secondary"]["minutes"], 300.);
    assert_eq!(
        b["secondary"]["resetAt"].as_f64(),
        Some((t / 1000 + 350) as f64)
    );
    assert_eq!(b["primary"]["minutes"], 10080.);
    assert!(status["buckets"][1]["primary"].is_null());
    let prior = quota::account_windows(&json!({"rateLimits":{"primary":five}}), t);
    assert_eq!(prior[0]["limitId"], "codex");
    let log = quota::event(&json!({"limitId":"codex","primary":week}), t + 1000, false).unwrap();
    let status = json!({"buckets":[log]});
    let joined = quota::display(&status, &prior);
    assert_eq!(joined["buckets"][0]["secondary"]["observedAt"], t);
    assert!(status["buckets"][0]["secondary"].is_null());
    assert!(quota::account_windows(&json!({"rateLimits":{"primary":null}}), t).is_empty());
}
#[test]
fn reset_count_is_authoritative_and_never_contains_credit_ids() {
    assert_eq!(
        runtime::reset_count(
            &json!({"rateLimitResetCredits":{"availableCount":0,"credits":[{"id":"secret"}]}})
        )
        .unwrap(),
        Some(0)
    );
    assert_eq!(runtime::reset_count(&json!({})).unwrap(), None);
    for value in [json!(-1), json!("2"), json!(0.2)] {
        assert!(
            runtime::reset_count(&json!({"rateLimitResetCredits":{"availableCount":value}}))
                .is_err()
        );
    }
}
#[test]
fn sessions_include_nested_delegation_but_not_forks() {
    let (_tmp, cfg, db) = fixture();
    for (id, parent) in [
        ("thread", None),
        ("child", Some("thread")),
        ("nested", Some("child")),
        ("fork", None),
    ] {
        let mut row = r(id);
        row.thread = id.into();
        db::ingest_agent(
            &db,
            &json!({"id":id,"source":"cli","parent_thread_id":parent,"forked_from_id":"thread"}),
        )
        .unwrap();
        db::insert(&db, &row, &vec![]).unwrap();
    }
    let agents = db::Directory::load(&db, Default::default()).unwrap();
    let mut s = Sessions::default();
    let mut p = Params::from([("id".into(), "thread".into())]);
    let limits = model::Limits::default();
    let v = s.query(&cfg, &p, true, &agents, &limits, &vec![]).unwrap();
    assert_eq!(v["session"]["count"], 3);
    assert_eq!(v["session"]["agentCount"], 3);
    assert_eq!(v["session"]["tokens"], 3300);
    assert_eq!(v["session"]["generationTps"], 20.0);
    assert_eq!(v["fees"]["unpriced"], 3);
    p.insert("view".into(), text(&v["view"]).into());
    p.insert("scope".into(), "agent".into());
    assert_eq!(
        s.query(&cfg, &p, true, &agents, &limits, &vec![])
            .unwrap_err()
            .to_string(),
        "expired"
    );
}
#[test]
fn malformed_or_cyclic_edges_terminate() {
    let (_tmp, _, db) = fixture();
    for (id, parent) in [
        ("a", "b"),
        ("b", "a"),
        ("self", "self"),
        ("bad", "../private"),
    ] {
        db::ingest_agent(&db, &json!({"id":id,"parent_thread_id":parent})).unwrap();
    }
    let a = db::Directory::load(&db, Default::default()).unwrap();
    assert_eq!(a.root("a"), ("a".into(), true));
    assert_eq!(a.root("b"), a.root("a"));
    assert!(a.parent("self").is_none() && a.parent("bad").is_none());
}

#[test]
fn old_checkpoint_keeps_unverified_timings_out_of_speed() {
    let mut p = Parser::restore(
        &json!({"thread":"own","active":{"end":900,"firstHasTiming":true,"firstStart":200}}),
    )
    .unwrap();
    let r = p.feed(&usage("request", 1000)).unwrap();
    assert_eq!(r.stream, None);
    assert_eq!(r.stream_reason.as_deref(), Some("unverified_item_timing"));
}

#[test]
#[ignore = "pass DESK_PRICE_FIXTURE pointing to an offline pricing directory"]
fn saved_markdown_reproduces_the_latest_catalog() {
    let dir = PathBuf::from(env::var_os("DESK_PRICE_FIXTURE").unwrap());
    let read = |f: PathBuf| fs::read_to_string(dir.join(f)).unwrap();
    let state: Value = serde_json::from_str(&read("state.json".into())).unwrap();
    let content =
        |key: &str| read(format!("sources/{}.md", text(&state["sources"][key]["digest"])).into());
    let latest = text(&state["versions"].as_array().unwrap().last().unwrap()["id"]);
    let v: Value = serde_json::from_str(&read(format!("versions/{latest}.json").into())).unwrap();
    let models = parse_prices(&content("pricing")).unwrap();
    let dep = parse_deprecations(&content("deprecations")).unwrap();
    assert_eq!(
        models.as_object().unwrap().len(),
        v["models"].as_object().unwrap().len()
    );
    for (k, m) in models.as_object().unwrap() {
        assert_eq!(v["models"][k], *m, "{k}");
    }
    assert_eq!(
        dep.as_object().unwrap().len(),
        v["deprecations"].as_object().unwrap().len()
    );
    for (k, d) in dep.as_object().unwrap() {
        assert_eq!(v["deprecations"][k], *d, "{k}");
    }
}

#[test]
fn timing_repair_is_opt_in_and_preserves_usage_and_charges() {
    let (_tmp, cfg, db) = fixture();
    let source = cfg.state.join("source.jsonl.zst");
    let lines = [
        entry("session_meta", json!({"id":"own"}), 1000),
        entry("event_msg", json!({"type":"task_started"}), 1100),
        entry(
            "event_msg",
            json!({"type":"item_completed","item":{"type":"Reasoning","id":"a","raw_content":[],"summary_text":[]},"started_at_ms":3300,"completed_at_ms":3400}),
            3400,
        ),
        usage("r", 3500),
    ];
    let data = lines
        .iter()
        .map(|v| v.to_string() + "\n")
        .collect::<String>();
    fs::write(&source, zstd::encode_all(data.as_bytes(), 1).unwrap()).unwrap();
    let mut row = collector::replay(&source).unwrap().pop().unwrap();
    row.stream = Some(100);
    row.timing_version = 0;
    row.requested_at = Some(1090);
    db::insert(&db, &row, &vec![]).unwrap();
    db.execute(
        "INSERT INTO files VALUES(?,0,?)",
        rusqlite::params![
            source.to_string_lossy(),
            json!({"parser":{"thread":"own"}}).to_string()
        ],
    )
    .unwrap();
    let charge = || {
        db.query_row("select data from charges", [], |r| r.get::<_, String>(0))
            .unwrap()
    };
    let record = || {
        serde_json::from_str::<Value>(
            &db.query_row("select data from responses", [], |r| r.get::<_, String>(0))
                .unwrap(),
        )
        .unwrap()
    };
    let original = charge();
    assert_eq!(repair::run(&cfg, false).unwrap()["corrected"], 1);
    assert_eq!(record()["stream"], 100);
    let report = repair::run(&cfg, true).unwrap();
    assert!(Path::new(text(&report["backup"])).exists());
    let corrected = record();
    assert_eq!(corrected["streamReason"], "hidden_reasoning_timing");
    assert_eq!(corrected["requestedAt"], 1090);
    assert_eq!(corrected["total"], 1100);
    assert_eq!(charge(), original);
    assert_eq!(repair::run(&cfg, true).unwrap()["reviewed"], 0);
}

#[test]
fn hourly_chart_uses_shanghai_boundaries_and_preserves_unknown_costs() {
    let (_tmp, _cfg, db) = fixture();
    let start = day_start(now());
    let prices = vec![price_version(10)];
    for (i, offset) in [-1, 0, 3599999, 3600000, DAY - 1, DAY]
        .into_iter()
        .enumerate()
    {
        let mut row = r(&format!("test-{i}"));
        row.at = start + offset;
        if i == 2 || i == 3 {
            row.model = "unlisted".into();
        }
        db::insert(&db, &row, &prices).unwrap();
    }
    let buckets = db::hourly_usage(&db, start).unwrap();
    assert_eq!(buckets.len(), 3);
    assert_eq!(
        buckets[0],
        json!({"hour":0,"input":2000,"cached":1400,"output":200,
        "records":2,"priced":1,"amount":0.00668})
    );
    assert_eq!(buckets[1]["hour"], 1);
    assert!(buckets[1]["amount"].is_null());
    assert_eq!(buckets[2]["hour"], 23);
    assert!(db::hourly_usage(&db, start + 2 * DAY).unwrap().is_empty());
}

//! Reproduce with `cargo run --release --example baseline`.
//! CSV on stdout, aggregate results on stderr. No user files are consulted.
use lifedesk_search::{Document, SearchHit, SearchIndex, SearchQuery};
use std::time::{Duration, Instant};
use tempfile::tempdir;

const COUNT: usize = 10_000;
const VAULTS: [&str; 3] = ["blue", "green", "gold"];
const TOPICS: [&str; 50] = [
    "订单", "退款", "库存", "发货", "拒收", "入库", "退货", "账单", "采购", "配送", "发票", "仓储",
    "客服", "拆包", "运费", "换货", "物流", "核销", "签收", "定价", "包装", "称重", "清单", "上架",
    "补货", "质检", "批次", "交接", "预约", "调拨", "陈列", "结算", "核算", "出库", "回访", "拣货",
    "审批", "对账", "理赔", "标签", "审核", "扫码", "盘点", "编码", "预算", "预售", "条码", "分拣",
    "统计", "追踪",
];

fn sample(i: usize) -> Document {
    let group = i % TOPICS.len();
    let topic = TOPICS[group];
    let related = TOPICS[(group + 7 + i / 50) % TOPICS.len()];
    let vault = VAULTS[i % VAULTS.len()];
    let serial = format!("{i:05}");
    let path = format!("{topic}/第{:02}组/{topic}记录{serial}.md", i % 13);
    let text = format!(
        "# {topic}记录 {serial}\n\n## 操作流程\n\n\
         订单编号 S{serial} 已登记。{topic} API{group:02} 的回执包含明细和处理时间，核对编号后在台账中登记，保留例外说明。\
         交接双方确认处理方式，仓库按照原始单据复核实际数量，并在当日汇总差异。\n\n\
         ## 关联事项\n\n\
         前序环节是{related}。如有客户中途拒收，按订单退款规则核对发货状态，再依据库存台账核对实物。\
         已提交的记录只允许追加说明，同一批次重复到达须提醒经办人查看先前登记的结果。\n\n\
         ## 审核与记录\n\n\
         当班人员比较纸质存根和工作台中的数据，补齐缺少的签字。附件按日期归档，每月比较异常原因，完成后通知相关人员。\
         如有异常先登记情况并等待负责人复核，再通知下一班次。[操作指南](../../指南/入门.md) \
         ![粘贴图](../../attachments/示意{serial}.png) [[月报|汇总]]\n"
    );
    Document {
        vault_id: vault.into(),
        doc_id: serial,
        path,
        revision: "one".into(),
        text,
    }
}

fn p95(samples: &[Duration]) -> f64 {
    let mut ordered = samples.to_vec();
    ordered.sort_unstable();
    ms(ordered[(ordered.len() * 95).div_ceil(100) - 1])
}

fn ms(time: Duration) -> f64 {
    time.as_secs_f64() * 1000.0
}

fn timed(db: &SearchIndex, query: &SearchQuery) -> (Duration, Vec<SearchHit>) {
    let started = Instant::now();
    let hits = db.search(query).expect("search");
    (started.elapsed(), hits)
}

fn main() {
    let dir = tempdir().expect("temporary directory");
    let path = dir.path().join("derived.sqlite");
    let docs: Vec<_> = (0..COUNT).map(sample).collect();
    let source_bytes: usize = docs.iter().map(|d| d.text.len()).sum();
    let mut db = SearchIndex::open(&path).expect("new database");
    let started = Instant::now();
    db.rebuild(&docs).expect("build");
    let initial = started.elapsed();
    let size = path.metadata().expect("index size").len();
    eprintln!(
        "platform={} arch={} sqlite={} debug_assertions={}",
        std::env::consts::OS,
        std::env::consts::ARCH,
        rusqlite::version(),
        cfg!(debug_assertions)
    );
    eprintln!(
        "documents={COUNT} source_bytes={source_bytes} index_bytes={size} build_ms={:.3}",
        ms(initial)
    );
    println!("group,query,elapsed_us,hits");
    println!("build,{COUNT},{},", initial.as_micros());
    let queries: Vec<_> = TOPICS
        .iter()
        .enumerate()
        .flat_map(|(i, t)| {
            [
                ("short", SearchQuery::new(*t, VAULTS)),
                ("mixed", SearchQuery::new(format!("{t} api{i:02}"), VAULTS)),
            ]
        })
        .collect();
    assert_eq!(queries.len(), 100);
    for (_, query) in &queries {
        assert!(!db.search(query).expect("warmup").is_empty());
    }
    let (mut all, mut short, mut mixed) = (Vec::new(), Vec::new(), Vec::new());
    for (i, (group, query)) in queries.iter().enumerate() {
        let (elapsed, hits) = timed(&db, query);
        assert_eq!(hits.len(), 6);
        for hit in &hits {
            let source = &docs[hit.doc_id.parse::<usize>().unwrap()];
            assert_eq!(source.vault_id, hit.vault_id);
            assert_eq!(
                hit.snippet,
                source.text[hit.snippet_range.start..hit.snippet_range.end]
            );
            assert!(hit.title.contains(TOPICS[i / 2]) || hit.snippet.contains(TOPICS[i / 2]));
            if *group == "mixed" {
                assert!(hit.snippet.contains(&format!("API{:02}", i / 2)));
            }
        }
        all.push(elapsed);
        if *group == "short" {
            short.push(elapsed);
        } else {
            mixed.push(elapsed);
        }
        println!(
            "{group},{},{},{}",
            query.query,
            elapsed.as_micros(),
            hits.len()
        );
    }
    eprintln!(
        "warm_p95_ms={:.3} short_p95_ms={:.3} mixed_p95_ms={:.3}",
        p95(&all),
        p95(&short),
        p95(&mixed)
    );
    let mut singles = Vec::new();
    for term in ["单", "款", "核", "簿", "琥", "签", "存", "锌", "运", "墩"] {
        let (elapsed, hits) = timed(&db, &SearchQuery::new(term, VAULTS));
        singles.push(elapsed);
        println!("single,{term},{},{}", elapsed.as_micros(), hits.len());
    }
    eprintln!("single_p95_ms={:.3}", p95(&singles));
    let mut updates = Vec::new();
    for i in 0..20 {
        let mut doc = docs[i * 499].clone();
        let query = SearchQuery::new(format!("修订 Z{i:04}"), VAULTS);
        doc.revision = "two".into();
        doc.text.push_str(&format!("\n修订 Z{i:04}\n"));
        let started = Instant::now();
        db.remove(&doc.vault_id, &doc.doc_id).expect("invalidate");
        db.upsert(&doc).expect("update");
        let hits = db.search(&query).expect("search after update");
        let elapsed = started.elapsed();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].revision, "two");
        assert_eq!(hits[0].doc_id, doc.doc_id);
        updates.push(elapsed);
        println!(
            "update,{},{},{}",
            query.query,
            elapsed.as_micros(),
            hits.len()
        );
    }
    eprintln!(
        "invalidate_to_hit_p95_ms={:.3} max_ms={:.3}",
        p95(&updates),
        ms(*updates.iter().max().unwrap())
    );
}

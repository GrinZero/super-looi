//! Comprehensive M1 unit tests for Intelligent UI compiler, protocol, single-live sandbox,
//! reconciler semantics, security lockdown, and host arbitration.

use std::sync::Arc;
use std::sync::Mutex;
use std::sync::atomic::AtomicBool;

use serde_json::{Value, json};

use super::compiler::{CompileStep, StreamingCompiler};
use super::protocol::{
    Action, EventName, FailureCode, Frame, FramePayload, MAX_AST_DEPTH, MAX_CALL_DEPTH,
    MAX_CHECKPOINT_BYTES, MAX_COMPONENTS, MAX_HOOKS, MAX_INTERACTIVE_NODES, MAX_KEY_LENGTH,
    MAX_LABEL_SCALARS, MAX_MAP_ITEMS, MAX_QUEUE_ITEMS, MAX_SERIALIZED_TREE_BYTES, MAX_SLIDER_STEPS,
    MAX_SOURCE_BYTES, MAX_TEXT_SCALARS, MAX_TOKENS, MAX_TOOL_CALLS_PER_SESSION, MAX_TREE_DEPTH,
    MAX_TREE_NODES, MAX_UNIT_SCALARS, OpenRequest, ScalarValue, StepBody, UiFailure, UiNode,
    apply_and_validate_frame, parse_open, parse_step, validate_action, validate_frame,
};
use super::sandbox::{IntelligentUiSandbox, reset_peak_vm_metric, vm_metrics};
use super::{IntelligentUiHost, MAX_QUEUE_BYTES, test_wait_idle};

static VM_TEST_LOCK: Mutex<()> = Mutex::new(());

fn fixture_json() -> Value {
    serde_json::from_str(include_str!("../../tests/fixtures/intelligent-ui-v1.json"))
        .expect("valid shared fixture JSON")
}

fn trip_split_source() -> String {
    fixture_json()["tripSplitSource"]
        .as_str()
        .unwrap()
        .to_owned()
}

fn find_node<'a>(
    node: &'a super::protocol::UiNode,
    key: &str,
) -> Option<&'a super::protocol::UiNode> {
    if node.key == key {
        return Some(node);
    }
    for ch in &node.children {
        if let Some(found) = find_node(ch, key) {
            return Some(found);
        }
    }
    None
}

fn find_first_type<'a>(
    node: &'a super::protocol::UiNode,
    ty: &str,
) -> Option<&'a super::protocol::UiNode> {
    if node.node_type == ty {
        return Some(node);
    }
    for ch in &node.children {
        if let Some(found) = find_first_type(ch, ty) {
            return Some(found);
        }
    }
    None
}

fn apply_frame_tree(
    current: Option<&super::protocol::UiNode>,
    frame: &Frame,
) -> super::protocol::UiNode {
    match &frame.payload {
        FramePayload::Tree { root } => (**root).clone(),
        FramePayload::Patch { ops } => {
            let mut root = current.expect("patch requires committed base tree").clone();
            for op in ops {
                match op {
                    super::protocol::PatchOp::Props { id, props, events } => {
                        patch_props(&mut root, id, props, events);
                    }
                    super::protocol::PatchOp::Children { id, children } => {
                        patch_children(&mut root, id, children);
                    }
                }
            }
            root
        }
    }
}

fn patch_props(
    node: &mut super::protocol::UiNode,
    target_id: &str,
    props: &serde_json::Map<String, Value>,
    events: &serde_json::Map<String, Value>,
) {
    if node.id == target_id {
        node.props = props.clone();
        node.events = events.clone();
        return;
    }
    for ch in &mut node.children {
        patch_props(ch, target_id, props, events);
    }
}

fn patch_children(
    node: &mut super::protocol::UiNode,
    target_id: &str,
    children: &[super::protocol::UiNode],
) {
    if node.id == target_id {
        node.children = children.to_vec();
        return;
    }
    for ch in &mut node.children {
        patch_children(ch, target_id, children);
    }
}

fn strip_ids_and_tokens(node: &super::protocol::UiNode) -> Value {
    let children: Vec<Value> = node.children.iter().map(strip_ids_and_tokens).collect();
    let event_keys: Vec<String> = {
        let mut keys: Vec<String> = node.events.keys().cloned().collect();
        keys.sort();
        keys
    };
    json!({
        "type": node.node_type,
        "key": node.key,
        "props": node.props,
        "eventKeys": event_keys,
        "children": children,
    })
}

fn assert_code(err: &UiFailure, expected: &str) {
    assert_eq!(
        err.code,
        FailureCode::Text(expected.to_owned()),
        "expected code {expected}, got {:?}",
        err
    );
}

#[test]
fn shared_fixture_protocol_cross_check() {
    let fx = fixture_json();
    assert_eq!(fx["version"].as_u64(), Some(1));
    let lim = &fx["limits"];
    assert_eq!(
        lim["maxSourceBytes"].as_u64(),
        Some(MAX_SOURCE_BYTES as u64)
    );
    assert_eq!(lim["maxTokens"].as_u64(), Some(MAX_TOKENS as u64));
    assert_eq!(lim["maxAstDepth"].as_u64(), Some(MAX_AST_DEPTH as u64));
    assert_eq!(lim["maxComponents"].as_u64(), Some(MAX_COMPONENTS as u64));
    assert_eq!(lim["maxHooks"].as_u64(), Some(MAX_HOOKS as u64));
    assert_eq!(lim["maxCallDepth"].as_u64(), Some(MAX_CALL_DEPTH as u64));
    assert_eq!(lim["maxMapItems"].as_u64(), Some(MAX_MAP_ITEMS as u64));
    assert_eq!(lim["maxTreeNodes"].as_u64(), Some(MAX_TREE_NODES as u64));
    assert_eq!(lim["maxTreeDepth"].as_u64(), Some(MAX_TREE_DEPTH as u64));
    assert_eq!(
        lim["maxInteractiveNodes"].as_u64(),
        Some(MAX_INTERACTIVE_NODES as u64)
    );
    assert_eq!(
        lim["maxSerializedTreeBytes"].as_u64(),
        Some(MAX_SERIALIZED_TREE_BYTES as u64)
    );
    assert_eq!(
        lim["maxCheckpointBytes"].as_u64(),
        Some(MAX_CHECKPOINT_BYTES as u64)
    );
    assert_eq!(lim["maxKeyLength"].as_u64(), Some(MAX_KEY_LENGTH as u64));
    assert_eq!(
        lim["maxLabelScalars"].as_u64(),
        Some(MAX_LABEL_SCALARS as u64)
    );
    assert_eq!(
        lim["maxTextScalars"].as_u64(),
        Some(MAX_TEXT_SCALARS as u64)
    );
    assert_eq!(
        lim["maxUnitScalars"].as_u64(),
        Some(MAX_UNIT_SCALARS as u64)
    );
    assert_eq!(
        lim["maxSliderSteps"].as_u64(),
        Some(MAX_SLIDER_STEPS as u64)
    );
    assert_eq!(lim["maxQueueItems"].as_u64(), Some(MAX_QUEUE_ITEMS as u64));
    assert_eq!(lim["maxQueueBytes"].as_u64(), Some(MAX_QUEUE_BYTES as u64));
    assert_eq!(
        lim["maxToolCallsPerSession"].as_u64(),
        Some(MAX_TOOL_CALLS_PER_SESSION as u64)
    );

    for item in fx["validOpen"].as_array().unwrap() {
        let raw = serde_json::to_string(item).unwrap();
        let req: OpenRequest = parse_open(&raw).expect("valid open should pass");
        assert_eq!(req.v, 1);
    }
    for item in fx["invalidOpen"].as_array().unwrap() {
        let name = item["name"].as_str().unwrap();
        let raw = item["raw"].as_str().unwrap();
        assert!(parse_open(raw).is_err(), "invalid open {name} should fail");
    }

    for item in fx["validSteps"].as_array().unwrap() {
        let raw = serde_json::to_string(item).unwrap();
        parse_step(&raw).expect("valid step should pass");
    }
    for item in fx["invalidSteps"].as_array().unwrap() {
        let name = item["name"].as_str().unwrap();
        let raw = item["raw"].as_str().unwrap();
        assert!(parse_step(raw).is_err(), "invalid step {name} should fail");
    }

    for item in fx["validFrames"].as_array().unwrap() {
        let raw = serde_json::to_string(item).unwrap();
        let frame: Frame = super::protocol::parse_frame(&raw).expect("valid frame should pass");
        validate_frame(&frame).expect("valid frame should pass");
    }
    for item in fx["invalidFrames"].as_array().unwrap() {
        let name = item["name"].as_str().unwrap();
        let raw = item["raw"].as_str().unwrap();
        assert!(
            super::protocol::parse_frame(raw).is_err(),
            "invalid frame {name} should fail strict parse_frame"
        );
    }

    for item in fx["validActions"].as_array().unwrap() {
        let act: Action = serde_json::from_value(item.clone()).expect("deserialize valid action");
        validate_action(&act).expect("valid action should pass");
    }
    for item in fx["invalidActions"].as_array().unwrap() {
        let name = item["name"].as_str().unwrap();
        let raw = item["raw"].as_str().unwrap();
        if let Ok(act) = serde_json::from_str::<Action>(raw) {
            assert!(
                validate_action(&act).is_err(),
                "invalid action {name} should fail"
            );
        }
    }
}

#[test]
fn trip_split_two_way_and_random_chunk_equivalence() {
    let _guard = VM_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    reset_peak_vm_metric();
    let src = trip_split_source();

    // Baseline one-shot strict compile, render, snapshot, and submit action.
    let (baseline_tree, baseline_actions) = {
        let mut vm = IntelligentUiSandbox::new(
            "sid-base".into(),
            "e1".into(),
            vec![],
            Arc::new(AtomicBool::new(false)),
        )
        .unwrap();
        let out = vm
            .handle_step(StepBody::Source {
                attempt: 0,
                offset: 0,
                chunk: src.clone(),
                eof: true,
            })
            .unwrap();
        let frame: Frame = serde_json::from_value(out["frame"].clone()).unwrap();
        let tree = apply_frame_tree(None, &frame);
        vm.handle_step(StepBody::Accept { rev: frame.rev }).unwrap();
        let snap = vm.handle_step(StepBody::Snapshot {}).unwrap();
        let sf: Frame = serde_json::from_value(snap["frame"].clone()).unwrap();
        let snap_tree = apply_frame_tree(None, &sf);
        let stripped = strip_ids_and_tokens(&snap_tree);
        let acts = if let Some(btn) = find_first_type(&tree, "Button")
            && btn.props.get("actionKind").and_then(Value::as_str) == Some("submit")
        {
            let ev = vm
                .handle_step(StepBody::Event {
                    rev: frame.rev,
                    event_seq: 1,
                    id: btn.id.clone(),
                    binding: btn.events["press"].as_str().unwrap().to_owned(),
                    name: EventName::Press,
                    value: None,
                })
                .unwrap();
            let ef: Frame = serde_json::from_value(ev["frame"].clone()).unwrap();
            let acc = vm.handle_step(StepBody::Accept { rev: ef.rev }).unwrap();
            serde_json::from_value::<Vec<Action>>(acc["actions"].clone()).unwrap()
        } else {
            Vec::new()
        };
        (stripped, acts)
    };

    // Every legal UTF-8 char boundary split into 2 chunks (+ empty EOF flush).
    let boundaries: Vec<usize> = src
        .char_indices()
        .map(|(i, _)| i)
        .chain(std::iter::once(src.len()))
        .collect();

    let mut compiler = StreamingCompiler::new();
    for &b in &boundaries {
        compiler.reset();
        let (left, right) = src.split_at(b);
        let r1 = compiler
            .push(0, left, false)
            .expect("prefix chunk must not hard-fail");
        if let CompileStep::Candidate(bundle) = &r1 {
            // Provisional candidates must never carry broken JS.
            assert!(!bundle.js.is_empty());
        }
        let r2 = compiler
            .push(left.len() as u32, right, false)
            .expect("suffix chunk must succeed");
        let _ = r2;
        let final_step = compiler
            .push(src.len() as u32, "", true)
            .expect("empty final EOF flush must succeed");
        let CompileStep::Candidate(final_bundle) = final_step else {
            panic!("expected final Candidate bundle at boundary {b}");
        };
        assert!(!final_bundle.provisional);
        assert_eq!(final_bundle.source_end as usize, src.len());
    }

    // Random multi-chunk splits including Chinese, emoji, escaped quotes, empty EOF.
    let emoji_src = r#"function App(){
  const [n,setN]=useState(4);
  const [tax,setTax]=useState(false);
  const total=useMemo(()=>tax?1980:1800,[tax]);
  return <Panel title="旅行分摊">
    <Text>{"预算🎉\"AA\"计算"}</Text>
    <Metric label="每人" value={round(total/n)} unit="元"/>
    <Slider key="people" label="人数" min={2} max={10} step={1} value={n} onChange={setN}/>
    <Switch key="tax" label="加收 10% 服务费" checked={tax} onChange={setTax}/>
    <Button key="send" label="提交给 LOOI" variant="primary" onPress={()=>submit()}/>
  </Panel>;
}"#;
    let emoji_baseline = {
        let mut comp = StreamingCompiler::new();
        match comp.push(0, emoji_src, true).unwrap() {
            CompileStep::Candidate(b) => b.js,
            _ => panic!("expected baseline bundle"),
        }
    };

    let char_offsets: Vec<usize> = emoji_src
        .char_indices()
        .map(|(i, _)| i)
        .chain(std::iter::once(emoji_src.len()))
        .collect();
    let mut seed: u64 = 0x9e37_79b9_7f4a_7c15;
    for _round in 0..16 {
        let mut comp = StreamingCompiler::new();
        let mut idx = 0usize;
        let mut off = 0u32;
        while idx < char_offsets.len() - 1 {
            seed = seed
                .wrapping_mul(6364136223846793005)
                .wrapping_add(1442695040888963407);
            let step = ((seed >> 32) as usize % 9) + 1;
            let next_idx = (idx + step).min(char_offsets.len() - 1);
            let chunk = &emoji_src[char_offsets[idx]..char_offsets[next_idx]];
            let res = comp
                .push(off, chunk, false)
                .expect("multi-chunk stream should not fail");
            if let CompileStep::Candidate(bundle) = res {
                assert!(bundle.source_end as usize <= emoji_src.len());
            }
            off += chunk.len() as u32;
            idx = next_idx;
        }
        let final_step = comp
            .push(off, "", true)
            .expect("final EOF must match strict compile");
        let CompileStep::Candidate(final_bundle) = final_step else {
            panic!("expected final bundle");
        };
        assert_eq!(final_bundle.js, emoji_baseline);
        assert!(!final_bundle.provisional);
    }

    // Re-check trip-split semantic equivalence end-to-end via VM across ALL UTF-8 char boundaries
    // with frame-by-frame apply/accept, final snapshot check, and submit action comparison.
    for &b in &boundaries {
        let mut vm = IntelligentUiSandbox::new(
            format!("sid-split-{b}"),
            "e2".into(),
            vec![],
            Arc::new(AtomicBool::new(false)),
        )
        .unwrap();
        let (left, right) = src.split_at(b);
        let mut offset = 0u32;
        let mut split_tree: Option<super::protocol::UiNode> = None;
        let mut last_rev = 0u64;
        for (chunk, eof) in [(left, false), (right, false), ("", true)] {
            let out = vm
                .handle_step(StepBody::Source {
                    attempt: 0,
                    offset,
                    chunk: chunk.to_owned(),
                    eof,
                })
                .unwrap();
            offset = out["consumedTo"].as_u64().unwrap() as u32;
            if let Some(f) = out.get("frame") {
                let frame: Frame = serde_json::from_value(f.clone()).unwrap();
                split_tree = Some(apply_frame_tree(split_tree.as_ref(), &frame));
                vm.handle_step(StepBody::Accept { rev: frame.rev }).unwrap();
                last_rev = frame.rev;
            }
        }
        let snap = vm.handle_step(StepBody::Snapshot {}).unwrap();
        let sf: Frame = serde_json::from_value(snap["frame"].clone()).unwrap();
        assert!(sf.is_final, "final snapshot at split {b} must be final");
        let snap_tree = apply_frame_tree(None, &sf);
        assert_eq!(
            strip_ids_and_tokens(&snap_tree),
            baseline_tree,
            "snapshot mismatch at split {b}"
        );
        assert_eq!(
            strip_ids_and_tokens(split_tree.as_ref().unwrap()),
            baseline_tree,
            "incremental tree mismatch at split {b}"
        );
        if !baseline_actions.is_empty() {
            let btn = find_first_type(&snap_tree, "Button").unwrap();
            let ev = vm
                .handle_step(StepBody::Event {
                    rev: last_rev,
                    event_seq: 1,
                    id: btn.id.clone(),
                    binding: btn.events["press"].as_str().unwrap().to_owned(),
                    name: EventName::Press,
                    value: None,
                })
                .unwrap();
            let ef: Frame = serde_json::from_value(ev["frame"].clone()).unwrap();
            let acc = vm.handle_step(StepBody::Accept { rev: ef.rev }).unwrap();
            let acts: Vec<Action> = serde_json::from_value(acc["actions"].clone()).unwrap();
            assert_eq!(
                acts, baseline_actions,
                "submit action mismatch at split {b}"
            );
        }
        drop(vm);
    }
    let (live, peak) = vm_metrics();
    assert_eq!(live, 0);
    assert!(peak <= 1);
}

#[test]
fn streaming_recovery_mismatched_and_incomplete_cases() {
    // Mismatched closing tag must fail immediately even on provisional chunks.
    let mut comp = StreamingCompiler::new();
    let bad_mismatch =
        r#"function App(){return <Panel title="t"><Column key="c"><Text>ok</Text></Row>"#;
    let err = comp.push(0, bad_mismatch, false).unwrap_err();
    assert_code(&err, "E_TAG_MISMATCH");

    // Incomplete Slider attribute withdraws the entire Slider while preserving Metric.
    let mut comp2 = StreamingCompiler::new();
    let partial_attr = r#"function App(){
  const [n,setN]=useState(4);
  return <Panel title="旅行分摊">
    <Metric label="每人" value={round(1800/n)} unit="元"/>
    <Slider key="people" label="人数" min={"#;
    match comp2.push(0, partial_attr, false).unwrap() {
        CompileStep::Candidate(bundle) => {
            assert!(bundle.provisional);
            assert!(!bundle.js.contains("Slider"));
            assert!(bundle.js.contains("Metric"));
        }
        other => panic!("expected provisional candidate with Metric only, got {other:?}"),
    }
    // EOF on incomplete attribute reports E_INCOMPLETE_ATTR or E_UNEXPECTED_EOF.
    let eof_err = comp2.push(partial_attr.len() as u32, "", true).unwrap_err();
    assert!(
        matches!(
            eof_err.code,
            FailureCode::Text(ref c)
                if c == "E_INCOMPLETE_ATTR"
                    || c == "E_INCOMPLETE_EXPR"
                    || c == "E_UNEXPECTED_EOF"
                    || c == "E_UNCLOSED_TAG"
        ),
        "unexpected EOF error: {eof_err:?}"
    );

    // Incomplete interpolation `{ready ? <Button .../> :` withdraws entire interpolation.
    let mut comp3 = StreamingCompiler::new();
    let partial_expr = r#"function App(){
  const [ready,setReady]=useState(true);
  return <Panel title="测试">
    <Text>标题</Text>
    {ready ? <Button key="b" label="ok" onPress={()=>close()}/> :"#;
    match comp3.push(0, partial_expr, false).unwrap() {
        CompileStep::Candidate(bundle) => {
            assert!(bundle.provisional);
            assert!(!bundle.js.contains("Button"));
        }
        other => panic!("expected provisional candidate without Button, got {other:?}"),
    }

    // EOF with unclosed container reports E_UNCLOSED_TAG.
    let mut comp4 = StreamingCompiler::new();
    let unclosed = r#"function App(){return <Panel title="t"><Column key="c"><Text>预算</Text>"#;
    let err4 = comp4.push(0, unclosed, true).unwrap_err();
    assert_code(&err4, "E_UNCLOSED_TAG");

    // Non-container leaf must never be auto-closed into a partial Button.
    let mut comp5 = StreamingCompiler::new();
    let partial_leaf = r#"function App(){return <Panel title="t"><Text>hi</Text><Button key="b" label="发送" onPress={()=>close()}>"#;
    match comp5.push(0, partial_leaf, false).unwrap() {
        CompileStep::Candidate(bundle) => {
            assert!(bundle.provisional);
            assert!(!bundle.js.contains("Button"));
        }
        other => panic!("expected provisional candidate without partial Button, got {other:?}"),
    }
}

#[test]
fn live_stream_interaction_repair_memo_ref_and_effect() {
    let _guard = VM_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    reset_peak_vm_metric();

    let mut vm = IntelligentUiSandbox::new(
        "sid-flow".into(),
        "e1".into(),
        vec!["facts.summary".into()],
        Arc::new(AtomicBool::new(false)),
    )
    .unwrap();

    // 1. Provisional prefix arrives with Metric + Slider (no Bars/Button yet).
    let prefix = r#"function App(){
  const [n,setN]=useState(4);
  const [tax,setTax]=useState(false);
  const total=useMemo(()=>tax?1980:1800,[tax]);
  const trace=useRef(0);
  useEffect(()=>{trace.current=trace.current+1;return ()=>{trace.current=trace.current+10;};},[tax]);
  return <Panel title="旅行分摊">
    <Metric label="每人" value={round(total/n)} unit="元"/>
    <Slider key="people" label="人数" min={2} max={10} step={1} value={n} onChange={setN}/>
"#;
    let step1 = vm
        .handle_step(StepBody::Source {
            attempt: 0,
            offset: 0,
            chunk: prefix.to_owned(),
            eof: false,
        })
        .unwrap();
    let f1: Frame = serde_json::from_value(step1["frame"].clone()).unwrap();
    assert!(!f1.is_final);
    let mut tree = apply_frame_tree(None, &f1);
    vm.handle_step(StepBody::Accept { rev: f1.rev }).unwrap();
    assert_eq!(
        find_first_type(&tree, "Metric").unwrap().props["value"],
        json!(450)
    );
    // Provisional frame does not run useEffect.
    assert_eq!(vm.inspect_ref_for_test("App\0root", 0), Some(json!(0)));

    // 2. Drag Slider from 4 -> 6 on the provisional frame.
    let slider = find_node(&tree, "people").unwrap().clone();
    let ev1 = vm
        .handle_step(StepBody::Event {
            rev: f1.rev,
            event_seq: 1,
            id: slider.id.clone(),
            binding: slider.events["change"].as_str().unwrap().to_owned(),
            name: EventName::Change,
            value: Some(ScalarValue::Number(6.0)),
        })
        .unwrap();
    let f2: Frame = serde_json::from_value(ev1["frame"].clone()).unwrap();
    tree = apply_frame_tree(Some(&tree), &f2);
    vm.handle_step(StepBody::Accept { rev: f2.rev }).unwrap();
    assert_eq!(
        find_first_type(&tree, "Metric").unwrap().props["value"],
        json!(300)
    );
    assert_eq!(vm.inspect_state_for_test("App\0root", 0), Some(json!(6)));

    // 3. Rest of source arrives (Switch + Bars + Submit Button), state stays 6!
    let suffix = r#"    <Switch key="tax" label="加收 10% 服务费" checked={tax} onChange={setTax}/>
    <Bars label="总额与人均" values={[total,round(total/n)]} labels={["总额","人均"]}/>
    <Button key="send" label="提交给 LOOI" variant="primary" onPress={()=>submit()}/>
  </Panel>;
}"#;
    let step_end = vm
        .handle_step(StepBody::Source {
            attempt: 0,
            offset: prefix.len() as u32,
            chunk: suffix.to_owned(),
            eof: true,
        })
        .unwrap();
    let f3: Frame = serde_json::from_value(step_end["frame"].clone()).unwrap();
    assert!(f3.is_final);
    tree = apply_frame_tree(Some(&tree), &f3);
    vm.handle_step(StepBody::Accept { rev: f3.rev }).unwrap();
    assert_eq!(find_node(&tree, "people").unwrap().props["value"], json!(6));
    assert_eq!(
        find_first_type(&tree, "Metric").unwrap().props["value"],
        json!(300)
    );
    // Initial final effect ran once: trace.current == 1
    assert_eq!(vm.inspect_ref_for_test("App\0root", 0), Some(json!(1)));

    // 4. Repair attempt (attempt=1) updates title while preserving hook order -> n stays 6, ref stays 1!
    let repaired = format!("{prefix}{suffix}").replace("旅行分摊", "旅行AA");
    let rep_step = vm
        .handle_step(StepBody::Source {
            attempt: 1,
            offset: 0,
            chunk: repaired,
            eof: true,
        })
        .unwrap();
    let f4: Frame = serde_json::from_value(rep_step["frame"].clone()).unwrap();
    tree = apply_frame_tree(Some(&tree), &f4);
    vm.handle_step(StepBody::Accept { rev: f4.rev }).unwrap();
    assert_eq!(tree.props["title"], json!("旅行AA"));
    assert_eq!(find_node(&tree, "people").unwrap().props["value"], json!(6));
    assert_eq!(vm.inspect_ref_for_test("App\0root", 0), Some(json!(1)));

    // 5. Toggle Switch false -> true: useMemo invalidates (1800 -> 1980), per-person 300 -> 330!
    // Old effect cleanup adds +10, new effect adds +1 => trace.current == 12!
    let sw = find_node(&tree, "tax").unwrap().clone();
    let ev2 = vm
        .handle_step(StepBody::Event {
            rev: f4.rev,
            event_seq: 2,
            id: sw.id.clone(),
            binding: sw.events["change"].as_str().unwrap().to_owned(),
            name: EventName::Change,
            value: Some(ScalarValue::Bool(true)),
        })
        .unwrap();
    let f5: Frame = serde_json::from_value(ev2["frame"].clone()).unwrap();
    tree = apply_frame_tree(Some(&tree), &f5);
    vm.handle_step(StepBody::Accept { rev: f5.rev }).unwrap();
    assert_eq!(
        find_first_type(&tree, "Metric").unwrap().props["value"],
        json!(330)
    );
    assert_eq!(vm.inspect_ref_for_test("App\0root", 0), Some(json!(12)));

    // 6. Stale rev submission must be rejected.
    let stale_err = vm
        .handle_step(StepBody::Event {
            rev: f4.rev, // stale!
            event_seq: 3,
            id: sw.id.clone(),
            binding: sw.events["change"].as_str().unwrap().to_owned(),
            name: EventName::Change,
            value: Some(ScalarValue::Bool(false)),
        })
        .unwrap_err();
    assert_code(&stale_err, "E_STALE_REV");

    // 7. Press submit button -> returns Action::Submit with visible input values only.
    let btn = find_node(&tree, "send").unwrap().clone();
    let ev3 = vm
        .handle_step(StepBody::Event {
            rev: f5.rev,
            event_seq: 3,
            id: btn.id.clone(),
            binding: btn.events["press"].as_str().unwrap().to_owned(),
            name: EventName::Press,
            value: None,
        })
        .unwrap();
    let f6: Frame = serde_json::from_value(ev3["frame"].clone()).unwrap();
    let acc = vm.handle_step(StepBody::Accept { rev: f6.rev }).unwrap();
    let actions: Vec<Action> = serde_json::from_value(acc["actions"].clone()).unwrap();
    assert_eq!(actions.len(), 1);
    match &actions[0] {
        Action::Submit { values } => {
            assert_eq!(values.get("people"), Some(&json!(6)));
            assert_eq!(values.get("tax"), Some(&json!(true)));
            assert_eq!(values.len(), 2);
        }
        other => panic!("expected Submit action, got {other:?}"),
    }

    drop(vm);

    // 8. Hook shape change during attempt=1 hot-update is rejected with E_HOOK_SHAPE.
    {
        let mut vm2 = IntelligentUiSandbox::new(
            "sid-hook-shape".into(),
            "e1".into(),
            vec![],
            Arc::new(AtomicBool::new(false)),
        )
        .unwrap();
        let initial = r#"function App(){
  const [n,setN]=useState(4);
  const [tax,setTax]=useState(false);
  return <Panel title="初始">
    <Slider key="people" label="人数" min={2} max={10} step={1} value={n} onChange={setN}/>
    <Switch key="tax" label="税" checked={tax} onChange={setTax}/>
  </Panel>;
}"#;
        let s0 = vm2
            .handle_step(StepBody::Source {
                attempt: 0,
                offset: 0,
                chunk: initial.to_owned(),
                eof: true,
            })
            .unwrap();
        let f0: Frame = serde_json::from_value(s0["frame"].clone()).unwrap();
        vm2.handle_step(StepBody::Accept { rev: f0.rev }).unwrap();

        let bad_hook = r#"function App(){
  const [tax,setTax]=useState(false);
  const [n,setN]=useState(4);
  return <Panel title="错序">
    <Slider key="people" label="人数" min={2} max={10} step={1} value={n} onChange={setN}/>
    <Switch key="tax" label="税" checked={tax} onChange={setTax}/>
  </Panel>;
}"#;
        let hook_err = vm2
            .handle_step(StepBody::Source {
                attempt: 1,
                offset: 0,
                chunk: bad_hook.to_owned(),
                eof: true,
            })
            .unwrap_err();
        assert_code(&hook_err, "E_HOOK_SHAPE");
    }

    let (live, peak) = vm_metrics();
    assert_eq!(live, 0);
    assert!(peak <= 1);
}

#[test]
fn invoke_tool_rate_limit_and_permission_isolation() {
    let _guard = VM_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    reset_peak_vm_metric();

    let src = r#"function App(){
  const [cnt,setCnt]=useState(0);
  return <Panel title="工具">
    <Metric label="条目" value={cnt}/>
    <Button key="q" label="汇总" onPress={()=>invokeTool("facts.summary",{},setCnt)}/>
  </Panel>;
}"#;

    // Without allow=["facts.summary"], press must fail with E_FORBIDDEN_TOOL.
    {
        let mut vm = IntelligentUiSandbox::new(
            "sid-no-allow".into(),
            "e1".into(),
            vec![],
            Arc::new(AtomicBool::new(false)),
        )
        .unwrap();
        let s = vm
            .handle_step(StepBody::Source {
                attempt: 0,
                offset: 0,
                chunk: src.to_owned(),
                eof: true,
            })
            .unwrap();
        let f: Frame = serde_json::from_value(s["frame"].clone()).unwrap();
        let tree = apply_frame_tree(None, &f);
        vm.handle_step(StepBody::Accept { rev: f.rev }).unwrap();
        let btn = find_node(&tree, "q").unwrap().clone();
        let err = vm
            .handle_step(StepBody::Event {
                rev: f.rev,
                event_seq: 1,
                id: btn.id.clone(),
                binding: btn.events["press"].as_str().unwrap().to_owned(),
                name: EventName::Press,
                value: None,
            })
            .unwrap_err();
        assert_code(&err, "E_FORBIDDEN_TOOL");
    }

    // With allow=["facts.summary"], max 4 calls and single in-flight enforced.
    {
        let mut vm = IntelligentUiSandbox::new(
            "sid-allow".into(),
            "e1".into(),
            vec!["facts.summary".into()],
            Arc::new(AtomicBool::new(false)),
        )
        .unwrap();
        let s = vm
            .handle_step(StepBody::Source {
                attempt: 0,
                offset: 0,
                chunk: src.to_owned(),
                eof: true,
            })
            .unwrap();
        let mut f: Frame = serde_json::from_value(s["frame"].clone()).unwrap();
        let mut tree = apply_frame_tree(None, &f);
        vm.handle_step(StepBody::Accept { rev: f.rev }).unwrap();
        let mut seq = 1u64;

        for call_idx in 1..=4 {
            let btn = find_node(&tree, "q").unwrap().clone();
            let ev = vm
                .handle_step(StepBody::Event {
                    rev: f.rev,
                    event_seq: seq,
                    id: btn.id.clone(),
                    binding: btn.events["press"].as_str().unwrap().to_owned(),
                    name: EventName::Press,
                    value: None,
                })
                .unwrap();
            seq += 1;
            f = serde_json::from_value(ev["frame"].clone()).unwrap();
            let acc = vm.handle_step(StepBody::Accept { rev: f.rev }).unwrap();
            let actions: Vec<Action> = serde_json::from_value(acc["actions"].clone()).unwrap();
            let req_id = match &actions[0] {
                Action::InvokeTool {
                    name, request_id, ..
                } => {
                    assert_eq!(name, "facts.summary");
                    request_id.clone()
                }
                other => panic!("expected InvokeTool, got {other:?}"),
            };

            if call_idx == 1 {
                // Concurrent second call while first is in flight must fail with E_TOOL_BUSY.
                let busy_err = vm
                    .handle_step(StepBody::Event {
                        rev: f.rev,
                        event_seq: seq,
                        id: btn.id.clone(),
                        binding: btn.events["press"].as_str().unwrap().to_owned(),
                        name: EventName::Press,
                        value: None,
                    })
                    .unwrap_err();
                assert_code(&busy_err, "E_TOOL_BUSY");
                seq += 1;
            }

            let res_out = vm
                .handle_step(StepBody::Result {
                    request_id: req_id,
                    value: Some(super::protocol::ToolCountValue {
                        count: call_idx * 3,
                    }),
                    error: None,
                })
                .unwrap();
            f = serde_json::from_value(res_out["frame"].clone()).unwrap();
            tree = apply_frame_tree(Some(&tree), &f);
            vm.handle_step(StepBody::Accept { rev: f.rev }).unwrap();
            assert_eq!(
                find_first_type(&tree, "Metric").unwrap().props["value"],
                json!(call_idx * 3)
            );
        }

        // 5th call must fail with E_TOOL_LIMIT.
        let btn = find_node(&tree, "q").unwrap().clone();
        let limit_err = vm
            .handle_step(StepBody::Event {
                rev: f.rev,
                event_seq: seq,
                id: btn.id.clone(),
                binding: btn.events["press"].as_str().unwrap().to_owned(),
                name: EventName::Press,
                value: None,
            })
            .unwrap_err();
        assert_code(&limit_err, "E_TOOL_LIMIT");
    }

    let (live, peak) = vm_metrics();
    assert_eq!(live, 0);
    assert!(peak <= 1);
}

#[test]
fn forbidden_syntax_and_prototype_pollution_rejected() {
    let cases = [
        (
            "import",
            r#"import x from "y"; function App(){return <Panel title="t"><Text>a</Text></Panel>;}"#,
        ),
        (
            "eval",
            r#"function App(){const x=eval("1");return <Panel title="t"><Text>{x}</Text></Panel>;}"#,
        ),
        (
            "Function",
            r#"function App(){const x=Function("return 1");return <Panel title="t"><Text>{x}</Text></Panel>;}"#,
        ),
        (
            "proto_obj",
            r#"function App(){const x={"__proto__":{}};return <Panel title="t"><Text>a</Text></Panel>;}"#,
        ),
        (
            "constructor_prop",
            r#"function App(){const [n,setN]=useState(1);return <Panel title="t"><Text>{n.constructor}</Text></Panel>;}"#,
        ),
        (
            "prototype_key",
            r#"function App(){const x={prototype:1};return <Panel title="t"><Text>a</Text></Panel>;}"#,
        ),
        (
            "duplicate_obj_key",
            r#"function App(){const x={a:1,a:2};return <Panel title="t"><Text>a</Text></Panel>;}"#,
        ),
        (
            "webview_tag",
            r#"function App(){return <Panel title="t"><WebView key="w"/></Panel>;}"#,
        ),
        (
            "style_attr",
            r#"function App(){return <Panel title="t"><Text style={{color:"red"}}>a</Text></Panel>;}"#,
        ),
        (
            "single_quote",
            r#"function App(){return <Panel title='t'><Text>a</Text></Panel>;}"#,
        ),
        (
            "template_str",
            r#"function App(){return <Panel title="t"><Text>{`hi`}</Text></Panel>;}"#,
        ),
        (
            "comment",
            r#"function App(){//hi
return <Panel title="t"><Text>a</Text></Panel>;}"#,
        ),
        (
            "for_loop",
            r#"function App(){for(let i=0;i<1;i++){}return <Panel title="t"><Text>a</Text></Panel>;}"#,
        ),
    ];

    for (name, src) in cases {
        let mut comp = StreamingCompiler::new();
        assert!(
            comp.push(0, src, true).is_err(),
            "forbidden case {name} should be rejected"
        );
    }

    // Plain code-like text inside <Text> is displayed safely, NOT blacklisted!
    let safe_text_src = r#"function App(){return <Panel title="代码说明"><Text>eval(1) __proto__ constructor</Text></Panel>;}"#;
    let mut comp = StreamingCompiler::new();
    match comp.push(0, safe_text_src, true).unwrap() {
        CompileStep::Candidate(b) => assert!(!b.provisional),
        _ => panic!("plain text inside <Text> should be allowed"),
    }
}

#[test]
fn sandbox_interrupt_oom_effect_loop_and_lockdown() {
    let _guard = VM_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    reset_peak_vm_metric();

    // 1. Infinite loop hits poll/deadline interrupt budget.
    {
        let vm = IntelligentUiSandbox::new(
            "sid-loop".into(),
            "e1".into(),
            vec![],
            Arc::new(AtomicBool::new(false)),
        )
        .unwrap();
        let err = vm
            .eval_raw_for_security_test("let i = 0; while (true) { i += 1; }")
            .unwrap_err();
        assert!(
            matches!(
                err.code,
                FailureCode::Text(ref c) if c == "E_POLL_LIMIT" || c == "E_TIMEOUT"
            ),
            "expected interrupt code, got {err:?}"
        );
    }

    // 2. Heap exhaustion hits 32 MiB memory limit deterministically via string doubling
    // (~21 iterations, well under poll/time limits).
    {
        let vm = IntelligentUiSandbox::new(
            "sid-oom".into(),
            "e1".into(),
            vec![],
            Arc::new(AtomicBool::new(false)),
        )
        .unwrap();
        let err = vm
            .eval_raw_for_security_test(
                "const a = []; for (let i = 0; i < 16; i += 1) { a.push(new Array(512 * 1024).fill(i)); }",
            )
            .unwrap_err();
        assert_code(&err, "E_OUT_OF_MEMORY");
    }

    // 3. Non-converging useEffect hits E_EFFECT_LOOP (<= 4 rounds).
    {
        let mut vm = IntelligentUiSandbox::new(
            "sid-eff".into(),
            "e1".into(),
            vec![],
            Arc::new(AtomicBool::new(false)),
        )
        .unwrap();
        let src = r#"function App(){
  const [n,setN]=useState(0);
  useEffect(()=>{setN(n+1);},[n]);
  return <Panel title="循环"><Metric label="n" value={n}/></Panel>;
}"#;
        let err = vm
            .handle_step(StepBody::Source {
                attempt: 0,
                offset: 0,
                chunk: src.to_owned(),
                eof: true,
            })
            .unwrap_err();
        assert_code(&err, "E_EFFECT_LOOP");
    }

    // 4. Prototype freeze prevents tampering.
    {
        let vm = IntelligentUiSandbox::new(
            "sid-freeze".into(),
            "e1".into(),
            vec![],
            Arc::new(AtomicBool::new(false)),
        )
        .unwrap();
        let err = vm
            .eval_raw_for_security_test("'use strict'; Object.prototype.polluted = 1;")
            .unwrap_err();
        assert!(
            matches!(err.code, FailureCode::Text(ref c) if c.contains("TypeError")),
            "expected frozen prototype TypeError, got {err:?}"
        );
    }

    let (live, peak) = vm_metrics();
    assert_eq!(live, 0);
    assert!(peak <= 1);
}

#[test]
fn dual_host_preemption_stale_drop_and_queue_overflow() {
    let _guard = VM_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    reset_peak_vm_metric();

    let host_a = IntelligentUiHost::new();
    let reply_a: Value = serde_json::from_str(
        &host_a
            .open(r#"{"v":1,"sid":"sid-A","attempt":0,"allow":[]}"#.into())
            .unwrap(),
    )
    .unwrap();
    let epoch_a = reply_a["epoch"].as_str().unwrap().to_owned();

    // Host B preempts Host A.
    let host_b = IntelligentUiHost::new();
    let reply_b: Value = serde_json::from_str(
        &host_b
            .open(r#"{"v":1,"sid":"sid-B","attempt":0,"allow":[]}"#.into())
            .unwrap(),
    )
    .unwrap();
    let epoch_b = reply_b["epoch"].as_str().unwrap().to_owned();
    assert_ne!(epoch_a, epoch_b);

    // Host A stale close and Drop must NOT affect Host B.
    host_a
        .close("sid-A".into(), epoch_a.clone(), "stale".into())
        .unwrap();
    drop(host_a);
    test_wait_idle();

    let (live_after_stale_drop, peak) = vm_metrics();
    assert_eq!(
        live_after_stale_drop, 1,
        "host B VM must stay alive after host A drop"
    );
    assert!(peak <= 1, "peak live VM count must never exceed 1");

    // Deterministic queue overflow check under the supervisor mutex so the worker
    // thread cannot race-drain between inserts.
    let sup = super::supervisor();
    let src_req = json!({
        "v": 1,
        "sid": "sid-B",
        "epoch": epoch_b,
        "kind": "snapshot",
    })
    .to_string();
    let parsed_req = parse_step(&src_req).unwrap();
    {
        let mut st = sup.inner.lock().unwrap();
        let mut held_rxs = Vec::new();
        for _ in 0..MAX_QUEUE_ITEMS {
            held_rxs.push(
                super::Supervisor::enqueue_step_locked(
                    &mut st,
                    &host_b.owner,
                    src_req.len(),
                    parsed_req.clone(),
                )
                .expect("enqueue within limit should succeed"),
            );
        }
        let err = super::Supervisor::enqueue_step_locked(
            &mut st,
            &host_b.owner,
            src_req.len(),
            parsed_req,
        )
        .unwrap_err();
        assert_code(&err, "E_BUSY");
        super::Supervisor::drain_replaced_locked(&mut st);
        drop(held_rxs);
    }

    // Close Host B and wait for physical teardown.
    host_b
        .close("sid-B".into(), epoch_b, "done".into())
        .unwrap();
    test_wait_idle();
    let (live_end, peak_end) = vm_metrics();
    assert_eq!(live_end, 0);
    assert!(peak_end <= 1);
}

// ---------- Round 1 Review Regression Tests (P0-1..P0-10 & P1-1..P1-13) ----------

#[test]
fn review_p0_1_non_eof_always_provisional_and_blocks_external_actions() {
    let _guard = VM_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    reset_peak_vm_metric();

    let mut vm = IntelligentUiSandbox::new(
        "sid-p01".into(),
        "e1".into(),
        vec!["facts.summary".into()],
        Arc::new(AtomicBool::new(false)),
    )
    .unwrap();
    let full = r#"function App(){
  const [n,setN]=useState(4);
  return <Panel title="非EOF">
    <Slider key="people" label="人数" min={2} max={10} step={1} value={n} onChange={setN}/>
    <Button key="send" label="提交给 LOOI" variant="primary" onPress={()=>submit()}/>
  </Panel>;
}"#;
    let out = vm
        .handle_step(StepBody::Source {
            attempt: 0,
            offset: 0,
            chunk: full.to_owned(),
            eof: false,
        })
        .unwrap();
    let f1: Frame = serde_json::from_value(out["frame"].clone()).unwrap();
    assert!(!f1.is_final, "non-EOF frame must always be provisional");
    let tree = apply_frame_tree(None, &f1);
    vm.handle_step(StepBody::Accept { rev: f1.rev }).unwrap();
    // Action button metadata is preserved in protocol.
    let btn = find_node(&tree, "send").unwrap().clone();
    assert_eq!(btn.props.get("actionKind"), Some(&json!("submit")));
    // Pressing submit on provisional frame must be denied.
    let err = vm
        .handle_step(StepBody::Event {
            rev: f1.rev,
            event_seq: 1,
            id: btn.id.clone(),
            binding: btn.events["press"].as_str().unwrap().to_owned(),
            name: EventName::Press,
            value: None,
        })
        .unwrap_err();
    assert_code(&err, "E_ACTION_DENIED");
    drop(vm);
    assert_eq!(vm_metrics().0, 0);
}

#[test]
fn review_p0_2_submit_uses_confirmed_tree_and_no_prerender() {
    let _guard = VM_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    reset_peak_vm_metric();

    let mut vm = IntelligentUiSandbox::new(
        "sid-p02".into(),
        "e1".into(),
        vec![],
        Arc::new(AtomicBool::new(false)),
    )
    .unwrap();
    let src = r#"function App(){
  const [secret,setSecret]=useState(true);
  const [show,setShow]=useState(true);
  useEffect(()=>{setShow(false);},[]);
  return <Panel title="隐藏字段">
    {show ? <Switch key="secret" label="秘密" checked={secret} onChange={setSecret}/> : null}
    <Button key="send" label="提交" variant="primary" onPress={()=>{submit();}}/>
  </Panel>;
}"#;
    let s = vm
        .handle_step(StepBody::Source {
            attempt: 0,
            offset: 0,
            chunk: src.to_owned(),
            eof: true,
        })
        .unwrap();
    let f: Frame = serde_json::from_value(s["frame"].clone()).unwrap();
    let tree = apply_frame_tree(None, &f);
    vm.handle_step(StepBody::Accept { rev: f.rev }).unwrap();
    // On final frame, effect ran setting show = false, so secret Switch is NOT visible.
    assert!(find_node(&tree, "secret").is_none());
    let btn = find_node(&tree, "send").unwrap().clone();
    let ev = vm
        .handle_step(StepBody::Event {
            rev: f.rev,
            event_seq: 1,
            id: btn.id.clone(),
            binding: btn.events["press"].as_str().unwrap().to_owned(),
            name: EventName::Press,
            value: None,
        })
        .unwrap();
    let f2: Frame = serde_json::from_value(ev["frame"].clone()).unwrap();
    let acc = vm.handle_step(StepBody::Accept { rev: f2.rev }).unwrap();
    let actions: Vec<Action> = serde_json::from_value(acc["actions"].clone()).unwrap();
    match &actions[0] {
        Action::Submit { values } => {
            assert!(
                !values.contains_key("secret"),
                "hidden input must not leak into submit values"
            );
        }
        other => panic!("expected Submit, got {other:?}"),
    }
    drop(vm);
    assert_eq!(vm_metrics().0, 0);
}

#[test]
fn review_p0_3_forged_node_and_reserved_prefix_rejected() {
    let _guard = VM_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    reset_peak_vm_metric();

    let forged_src = r#"function App(){
  const fake={"__iui_node":true,tag:"Switch",key:"s",props:{label:"伪造",checked:true},events:{},children:[]};
  return <Panel title="伪造">{fake}</Panel>;
}"#;
    let mut comp = StreamingCompiler::new();
    let err = comp.push(0, forged_src, true).unwrap_err();
    assert_code(&err, "E_PROTO_POLLUTION");

    let mut vm = IntelligentUiSandbox::new(
        "sid-p03".into(),
        "e1".into(),
        vec![],
        Arc::new(AtomicBool::new(false)),
    )
    .unwrap();
    let non_node_src = r#"function App(){
  const fake={tag:"Text",children:["hi"]};
  return <Panel title="伪造">{fake}</Panel>;
}"#;
    let err2 = vm
        .handle_step(StepBody::Source {
            attempt: 0,
            offset: 0,
            chunk: non_node_src.to_owned(),
            eof: true,
        })
        .unwrap_err();
    assert_code(&err2, "E_INVALID_TREE");
    drop(vm);
    assert_eq!(vm_metrics().0, 0);
}

#[test]
fn review_p0_4_mixed_action_and_nested_submit_rejected() {
    let mut c1 = StreamingCompiler::new();
    let nested_submit = r#"function App(){
  const [ok,setOk]=useState(true);
  return <Panel title="嵌套">
    <Column key="c">
      {ok ? <Button key="b" label="继续" onPress={()=>submit()}/> : null}
    </Column>
  </Panel>;
}"#;
    assert_code(
        &c1.push(0, nested_submit, true).unwrap_err(),
        "E_SUBMIT_INVALID",
    );

    let mut c2 = StreamingCompiler::new();
    let mixed = r#"function App(){
  const [n,setN]=useState(1);
  return <Panel title="混写">
    <Metric label="n" value={n}/>
    <Button key="b" label="提交" onPress={()=>{setN(2);submit();}}/>
  </Panel>;
}"#;
    assert_code(&c2.push(0, mixed, true).unwrap_err(), "E_MIXED_ACTION");

    let mut c3 = StreamingCompiler::new();
    let bad_tool_setter = r#"function App(){
  const [flag,setFlag]=useState(false);
  return <Panel title="工具">
    <Button key="b" label="查" onPress={()=>invokeTool("facts.summary",{},setFlag)}/>
  </Panel>;
}"#;
    assert_code(
        &c3.push(0, bad_tool_setter, true).unwrap_err(),
        "E_TYPE_MISMATCH",
    );
}

#[test]
fn review_p0_6_deep_unary_and_binary_chains_rejected() {
    let mut c1 = StreamingCompiler::new();
    let bangs = "!".repeat(42);
    let deep_unary = format!(
        r#"function App(){{const [b,setB]=useState(false);return <Panel title="深"><Text>{{{bangs}b}}</Text></Panel>;}}"#
    );
    assert_code(
        &c1.push(0, &deep_unary, true).unwrap_err(),
        "E_LIMIT_EXCEEDED",
    );

    let mut c2 = StreamingCompiler::new();
    let plus = std::iter::repeat_n("1", 40).collect::<Vec<_>>().join("+");
    let deep_bin = format!(
        r#"function App(){{return <Panel title="链"><Metric label="v" value={{{plus}}}/></Panel>;}}"#
    );
    assert_code(
        &c2.push(0, &deep_bin, true).unwrap_err(),
        "E_LIMIT_EXCEEDED",
    );
}

#[test]
fn review_p0_9_generator_and_error_prototypes_locked() {
    let _guard = VM_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    reset_peak_vm_metric();
    let vm = IntelligentUiSandbox::new(
        "sid-p09".into(),
        "e1".into(),
        vec![],
        Arc::new(AtomicBool::new(false)),
    )
    .unwrap();
    let gen_fn_proto_err = vm
        .eval_raw_for_security_test(
            "(function(){ 'use strict'; Object.getPrototypeOf(function*(){}).polluted = 1; })()",
        )
        .unwrap_err();
    assert!(matches!(gen_fn_proto_err.code, FailureCode::Text(ref c) if c.contains("TypeError")));
    let gen_proto_err = vm
        .eval_raw_for_security_test(
            "(function(){ 'use strict'; Object.getPrototypeOf(Object.getPrototypeOf((function*(){})())).polluted = 1; })()",
        )
        .unwrap_err();
    assert!(matches!(gen_proto_err.code, FailureCode::Text(ref c) if c.contains("TypeError")));
    let err_proto = vm
        .eval_raw_for_security_test("(function(){ 'use strict'; Error.prototype.polluted = 1; })()")
        .unwrap_err();
    assert!(matches!(err_proto.code, FailureCode::Text(ref c) if c.contains("TypeError")));
    let fn_proto_err = vm
        .eval_raw_for_security_test(
            "(function(){ 'use strict'; Object.getPrototypeOf(function(){}).polluted = 1; })()",
        )
        .unwrap_err();
    assert!(matches!(fn_proto_err.code, FailureCode::Text(ref c) if c.contains("TypeError")));
    let check_undefined = vm
        .eval_raw_for_security_test(
            "Object.getPrototypeOf(function*(){}).polluted === undefined && Object.getPrototypeOf(Object.getPrototypeOf((function*(){})())).polluted === undefined && typeof (function*(){}).constructor === 'undefined' && typeof Object.getPrototypeOf(function*(){}).constructor === 'undefined' && typeof Object.getPrototypeOf(Object.getPrototypeOf((function*(){})())).constructor === 'undefined'",
        )
        .unwrap();
    assert!(
        check_undefined.contains("true"),
        "generator prototypes must be clean and stripped of constructors: {check_undefined}"
    );
    drop(vm);
    assert_eq!(vm_metrics().0, 0);
}

#[test]
fn review_p0_10_pending_tx_isolation_reject_and_p1_1_attempt_monotonic() {
    let _guard = VM_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    reset_peak_vm_metric();
    let mut vm = IntelligentUiSandbox::new(
        "sid-p10".into(),
        "e1".into(),
        vec![],
        Arc::new(AtomicBool::new(false)),
    )
    .unwrap();
    let src = r#"function App(){
  const [n,setN]=useState(4);
  return <Panel title="事务">
    <Slider key="people" label="人数" min={2} max={10} step={1} value={n} onChange={setN}/>
    <Button key="send" label="提交" variant="primary" onPress={()=>submit()}/>
  </Panel>;
}"#;
    let s1 = vm
        .handle_step(StepBody::Source {
            attempt: 0,
            offset: 0,
            chunk: src.to_owned(),
            eof: true,
        })
        .unwrap();
    let f1: Frame = serde_json::from_value(s1["frame"].clone()).unwrap();
    // Second step before accept/reject must fail with E_TX_PENDING.
    let busy = vm
        .handle_step(StepBody::Source {
            attempt: 1,
            offset: 0,
            chunk: src.to_owned(),
            eof: true,
        })
        .unwrap_err();
    assert_code(&busy, "E_TX_PENDING");
    let tree = apply_frame_tree(None, &f1);
    vm.handle_step(StepBody::Accept { rev: f1.rev }).unwrap();

    // Drag to 6, then REJECT the transaction -> state must stay 4.
    let slider = find_node(&tree, "people").unwrap().clone();
    let ev1 = vm
        .handle_step(StepBody::Event {
            rev: f1.rev,
            event_seq: 1,
            id: slider.id.clone(),
            binding: slider.events["change"].as_str().unwrap().to_owned(),
            name: EventName::Change,
            value: Some(ScalarValue::Number(6.0)),
        })
        .unwrap();
    let f2: Frame = serde_json::from_value(ev1["frame"].clone()).unwrap();
    let rej = vm.handle_step(StepBody::Reject { rev: f2.rev }).unwrap();
    assert_eq!(rej["rev"], json!(1));
    assert_eq!(vm.inspect_state_for_test("App\0root", 0), Some(json!(4)));

    // Snapshot carries accurate metadata.
    let snap = vm.handle_step(StepBody::Snapshot {}).unwrap();
    assert_eq!(snap["frame"]["rev"], json!(1));
    assert_eq!(snap["frame"]["final"], json!(true));

    // Attempt 0 -> 1 succeeds, 1 -> 0 is rejected.
    let rep = vm
        .handle_step(StepBody::Source {
            attempt: 1,
            offset: 0,
            chunk: src.replace("事务", "修复"),
            eof: true,
        })
        .unwrap();
    let f3: Frame = serde_json::from_value(rep["frame"].clone()).unwrap();
    vm.handle_step(StepBody::Accept { rev: f3.rev }).unwrap();
    let regress = vm
        .handle_step(StepBody::Source {
            attempt: 0,
            offset: 0,
            chunk: src.to_owned(),
            eof: true,
        })
        .unwrap_err();
    assert_code(&regress, "E_INVALID_ATTEMPT");

    drop(vm);
    assert_eq!(vm_metrics().0, 0);
}

#[test]
fn review_p1_2_p1_3_p1_4_p1_5_p1_7_p1_11_p1_12_regressions() {
    let _guard = VM_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    reset_peak_vm_metric();

    // P1-2: `Count(p` and `in` prefixes must return NeedMore (not hard fail).
    let mut comp_p = StreamingCompiler::new();
    assert!(matches!(
        comp_p.push(0, "function Count(p", false).unwrap(),
        CompileStep::NeedMore
    ));
    let mut comp_in = StreamingCompiler::new();
    assert!(matches!(
        comp_in
            .push(
                0,
                r#"function App(){return <Panel title="t"><Button key="b" label="a" onPress={()=>in"#,
                false
            )
            .unwrap(),
        CompileStep::NeedMore
    ));
    // P1-2: Empty Column inside Panel must not emit a frame.
    let mut comp_empty_col = StreamingCompiler::new();
    assert!(matches!(
        comp_empty_col
            .push(
                0,
                r#"function App(){return <Panel title="t"><Column key="c">"#,
                false
            )
            .unwrap(),
        CompileStep::NeedMore
    ));

    // P1-3: Two Rows with same component key must keep independent state.
    let mut vm_comp = IntelligentUiSandbox::new(
        "sid-p13".into(),
        "e1".into(),
        vec![],
        Arc::new(AtomicBool::new(false)),
    )
    .unwrap();
    let two_rows = r#"function Leaf(props){
  return <Text>{props.name}</Text>;
}
function App(){
  return <Panel title="路径">
    <Row key="r1"><Leaf key="item" name="A"/></Row>
    <Row key="r2"><Leaf key="item" name="B"/></Row>
  </Panel>;
}"#;
    let sr = vm_comp
        .handle_step(StepBody::Source {
            attempt: 0,
            offset: 0,
            chunk: two_rows.to_owned(),
            eof: true,
        })
        .unwrap();
    let fr: Frame = serde_json::from_value(sr["frame"].clone()).unwrap();
    let tr = apply_frame_tree(None, &fr);
    let r1_text = &tr.children[0].children[0].props["text"];
    let r2_text = &tr.children[1].children[0].props["text"];
    assert_eq!(r1_text, &json!("A"));
    assert_eq!(r2_text, &json!("B"));
    assert_ne!(tr.children[0].children[0].id, tr.children[1].children[0].id);
    drop(vm_comp);

    // P1-4: Edited Switch rebound from x/setX to y/setY must fail with E_EDIT_CONFLICT.
    let mut vm_rebind = IntelligentUiSandbox::new(
        "sid-p14".into(),
        "e1".into(),
        vec![],
        Arc::new(AtomicBool::new(false)),
    )
    .unwrap();
    let s_a = r#"function App(){
  const [x,setX]=useState(false);
  const [y,setY]=useState(false);
  return <Panel title="改绑">
    <Switch key="sw" label="开" checked={x} onChange={setX}/>
    <Metric label="y" value={y?1:0}/>
  </Panel>;
}"#;
    let o0 = vm_rebind
        .handle_step(StepBody::Source {
            attempt: 0,
            offset: 0,
            chunk: s_a.to_owned(),
            eof: true,
        })
        .unwrap();
    let f0: Frame = serde_json::from_value(o0["frame"].clone()).unwrap();
    let t0 = apply_frame_tree(None, &f0);
    vm_rebind
        .handle_step(StepBody::Accept { rev: f0.rev })
        .unwrap();
    let sw = find_node(&t0, "sw").unwrap().clone();
    let o1 = vm_rebind
        .handle_step(StepBody::Event {
            rev: f0.rev,
            event_seq: 1,
            id: sw.id.clone(),
            binding: sw.events["change"].as_str().unwrap().to_owned(),
            name: EventName::Change,
            value: Some(ScalarValue::Bool(true)),
        })
        .unwrap();
    let f1: Frame = serde_json::from_value(o1["frame"].clone()).unwrap();
    vm_rebind
        .handle_step(StepBody::Accept { rev: f1.rev })
        .unwrap();
    let s_b = s_a.replace("checked={x} onChange={setX}", "checked={y} onChange={setY}");
    let rebind_err = vm_rebind
        .handle_step(StepBody::Source {
            attempt: 1,
            offset: 0,
            chunk: s_b,
            eof: true,
        })
        .unwrap_err();
    assert_code(&rebind_err, "E_EDIT_CONFLICT");
    drop(vm_rebind);

    // P1-5: Same-site useMemo body change invalidates memo value; hook removal fails E_HOOK_SHAPE.
    let mut vm_memo = IntelligentUiSandbox::new(
        "sid-p15".into(),
        "e1".into(),
        vec![],
        Arc::new(AtomicBool::new(false)),
    )
    .unwrap();
    let m1 = r#"function App(){
  const [n,setN]=useState(1);
  const val=useMemo(()=>1,[]);
  return <Panel title="Memo"><Metric label="v" value={val}/><Slider key="s" label="n" min={0} max={2} step={1} value={n} onChange={setN}/></Panel>;
}"#;
    let om1 = vm_memo
        .handle_step(StepBody::Source {
            attempt: 0,
            offset: 0,
            chunk: m1.to_owned(),
            eof: true,
        })
        .unwrap();
    let fm1: Frame = serde_json::from_value(om1["frame"].clone()).unwrap();
    let tm1 = apply_frame_tree(None, &fm1);
    vm_memo
        .handle_step(StepBody::Accept { rev: fm1.rev })
        .unwrap();
    assert_eq!(
        find_first_type(&tm1, "Metric").unwrap().props["value"],
        json!(1)
    );
    let om2 = vm_memo
        .handle_step(StepBody::Source {
            attempt: 1,
            offset: 0,
            chunk: m1.replace("()=>1", "()=>2"),
            eof: true,
        })
        .unwrap();
    let fm2: Frame = serde_json::from_value(om2["frame"].clone()).unwrap();
    let tm2 = apply_frame_tree(Some(&tm1), &fm2);
    assert_eq!(
        find_first_type(&tm2, "Metric").unwrap().props["value"],
        json!(2)
    );
    drop(vm_memo);

    // P1-5: Hook shrink fails E_HOOK_SHAPE.
    let mut vm_shrink = IntelligentUiSandbox::new(
        "sid-shrink".into(),
        "e1".into(),
        vec![],
        Arc::new(AtomicBool::new(false)),
    )
    .unwrap();
    let s1 = r#"function App(){
  const [n,setN]=useState(1);
  return <Panel title="删"><Metric label="n" value={n}/></Panel>;
}"#;
    let os1 = vm_shrink
        .handle_step(StepBody::Source {
            attempt: 0,
            offset: 0,
            chunk: s1.to_owned(),
            eof: true,
        })
        .unwrap();
    let fs1: Frame = serde_json::from_value(os1["frame"].clone()).unwrap();
    vm_shrink
        .handle_step(StepBody::Accept { rev: fs1.rev })
        .unwrap();
    let s2 = r#"function App(){
  return <Panel title="删"><Metric label="n" value={1}/></Panel>;
}"#;
    let shrink_err = vm_shrink
        .handle_step(StepBody::Source {
            attempt: 1,
            offset: 0,
            chunk: s2.to_owned(),
            eof: true,
        })
        .unwrap_err();
    assert_code(&shrink_err, "E_HOOK_SHAPE");
    drop(vm_shrink);

    // P1-7: result.error is preserved and releases in-flight lock.
    let mut vm_tool_err = IntelligentUiSandbox::new(
        "sid-p17".into(),
        "e1".into(),
        vec!["facts.summary".into()],
        Arc::new(AtomicBool::new(false)),
    )
    .unwrap();
    let tsrc = r#"function App(){
  const [c,setC]=useState(0);
  return <Panel title="工具"><Metric label="c" value={c}/><Button key="q" label="查" onPress={()=>invokeTool("facts.summary",{},setC)}/></Panel>;
}"#;
    let ot0 = vm_tool_err
        .handle_step(StepBody::Source {
            attempt: 0,
            offset: 0,
            chunk: tsrc.to_owned(),
            eof: true,
        })
        .unwrap();
    let ft0: Frame = serde_json::from_value(ot0["frame"].clone()).unwrap();
    let tt0 = apply_frame_tree(None, &ft0);
    vm_tool_err
        .handle_step(StepBody::Accept { rev: ft0.rev })
        .unwrap();
    let qbtn = find_node(&tt0, "q").unwrap().clone();
    let ot1 = vm_tool_err
        .handle_step(StepBody::Event {
            rev: ft0.rev,
            event_seq: 1,
            id: qbtn.id.clone(),
            binding: qbtn.events["press"].as_str().unwrap().to_owned(),
            name: EventName::Press,
            value: None,
        })
        .unwrap();
    let ft1: Frame = serde_json::from_value(ot1["frame"].clone()).unwrap();
    let acc1 = vm_tool_err
        .handle_step(StepBody::Accept { rev: ft1.rev })
        .unwrap();
    let acts1: Vec<Action> = serde_json::from_value(acc1["actions"].clone()).unwrap();
    let rid = match &acts1[0] {
        Action::InvokeTool { request_id, .. } => request_id.clone(),
        _ => panic!("expected invokeTool"),
    };
    let res_err_out = vm_tool_err
        .handle_step(StepBody::Result {
            request_id: rid,
            value: None,
            error: Some(UiFailure::new("facts.summary", "E_FACTS_DENIED", "denied")),
        })
        .unwrap();
    assert_eq!(res_err_out["error"]["code"], json!("E_FACTS_DENIED"));
    let ft2: Frame = serde_json::from_value(res_err_out["frame"].clone()).unwrap();
    vm_tool_err
        .handle_step(StepBody::Accept { rev: ft2.rev })
        .unwrap();
    // Next press must be allowed (in-flight lock cleared).
    let ot2 = vm_tool_err
        .handle_step(StepBody::Event {
            rev: ft2.rev,
            event_seq: 2,
            id: qbtn.id,
            binding: qbtn.events["press"].as_str().unwrap().to_owned(),
            name: EventName::Press,
            value: None,
        })
        .unwrap();
    assert!(ot2.get("frame").is_some());
    drop(vm_tool_err);

    // P1-11: Dynamic array index a[i], bare ref alias, and array in Text are rejected; false renders "false".
    let mut c_dyn = StreamingCompiler::new();
    let dyn_idx = r#"function App(){const a=[1,2];const [i,setI]=useState(0);return <Panel title="t"><Metric label="x" value={a[i]}/></Panel>;}"#;
    assert_code(
        &c_dyn.push(0, dyn_idx, true).unwrap_err(),
        "E_FORBIDDEN_SYNTAX",
    );
    let mut c_ref = StreamingCompiler::new();
    let bare_ref = r#"function App(){const r=useRef(0);const x=r;return <Panel title="t"><Metric label="x" value={0}/></Panel>;}"#;
    assert_code(&c_ref.push(0, bare_ref, true).unwrap_err(), "E_INVALID_REF");

    let mut vm_txt = IntelligentUiSandbox::new(
        "sid-p111".into(),
        "e1".into(),
        vec![],
        Arc::new(AtomicBool::new(false)),
    )
    .unwrap();
    let ftxt = r#"function App(){return <Panel title="文本"><Text>{false}</Text></Panel>;}"#;
    let ot = vm_txt
        .handle_step(StepBody::Source {
            attempt: 0,
            offset: 0,
            chunk: ftxt.to_owned(),
            eof: true,
        })
        .unwrap();
    let ft: Frame = serde_json::from_value(ot["frame"].clone()).unwrap();
    let tt = apply_frame_tree(None, &ft);
    assert_eq!(
        find_first_type(&tt, "Text").unwrap().props["text"],
        json!("false")
    );
    drop(vm_txt);

    // P1-12: Division by zero carries line/column/siteId from spans; min={ EOF reports E_INCOMPLETE_ATTR.
    let mut vm_div = IntelligentUiSandbox::new(
        "sid-p112".into(),
        "e1".into(),
        vec![],
        Arc::new(AtomicBool::new(false)),
    )
    .unwrap();
    let dsrc = r#"function App(){
  return <Panel title="除零">
    <Metric label="x" value={1/0}/>
  </Panel>;
}"#;
    let div_err = vm_div
        .handle_step(StepBody::Source {
            attempt: 0,
            offset: 0,
            chunk: dsrc.to_owned(),
            eof: true,
        })
        .unwrap_err();
    assert_code(&div_err, "E_DIV_ZERO");
    assert!(div_err.line.is_some() && div_err.column.is_some() && div_err.site_id.is_some());
    drop(vm_div);

    let mut c_attr = StreamingCompiler::new();
    let attr_eof = r#"function App(){const [n,setN]=useState(4);return <Panel title="t"><Slider key="s" label="n" min={"#;
    assert_code(
        &c_attr.push(0, attr_eof, true).unwrap_err(),
        "E_INCOMPLETE_ATTR",
    );

    // Verify all VM instances released.
    let (live, peak) = vm_metrics();
    assert_eq!(live, 0);
    assert!(peak <= 1);
}

#[test]
fn review_round2_p0_a_to_p0_f() {
    let _guard = VM_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    reset_peak_vm_metric();

    // P0-A: `seal` (old result cannot unseal repairing attempt), `newSource` (EOF seals stream), `prefix` (repair buffers).
    {
        let mut vm = IntelligentUiSandbox::new(
            "sid-r2-seal".into(),
            "e".into(),
            vec!["facts.summary".into()],
            Arc::new(AtomicBool::new(false)),
        )
        .unwrap();
        let src = r#"function App(){const [n,setN]=useState(0);return <Panel title="P"><Button key="q" label="查" onPress={()=>invokeTool("facts.summary",{},setN)}/><Progress label="N" value={n}/><Button key="ok" label="提交" onPress={()=>submit()}/></Panel>;}"#;
        let s1 = vm
            .handle_step(StepBody::Source {
                attempt: 0,
                offset: 0,
                chunk: src.to_owned(),
                eof: true,
            })
            .unwrap();
        let f1: Frame = serde_json::from_value(s1["frame"].clone()).unwrap();
        let t1 = apply_frame_tree(None, &f1);
        vm.handle_step(StepBody::Accept { rev: f1.rev }).unwrap();
        // Same attempt after accepted EOF must reject further source appends.
        let append_err = vm
            .handle_step(StepBody::Source {
                attempt: 0,
                offset: src.len() as u32,
                chunk: " ".into(),
                eof: true,
            })
            .unwrap_err();
        assert_code(&append_err, "E_INVALID_ATTEMPT");
        let q = find_node(&t1, "q").unwrap().clone();
        let ev1 = vm
            .handle_step(StepBody::Event {
                rev: f1.rev,
                event_seq: 1,
                id: q.id.clone(),
                binding: q.events["press"].as_str().unwrap().to_owned(),
                name: EventName::Press,
                value: None,
            })
            .unwrap();
        let f2: Frame = serde_json::from_value(ev1["frame"].clone()).unwrap();
        let acc2 = vm.handle_step(StepBody::Accept { rev: f2.rev }).unwrap();
        let req_id =
            match &serde_json::from_value::<Vec<Action>>(acc2["actions"].clone()).unwrap()[0] {
                Action::InvokeTool { request_id, .. } => request_id.clone(),
                _ => panic!("expected invokeTool"),
            };
        // Start repair attempt=1 (non-EOF must only buffer, not emit frame or conflict).
        let rep = vm
            .handle_step(StepBody::Source {
                attempt: 1,
                offset: 0,
                chunk: "function App(){".into(),
                eof: false,
            })
            .unwrap();
        assert!(rep.get("frame").is_none());
        // Old result from attempt=0 must be rejected and must NOT unseal events.
        let stale_res = vm
            .handle_step(StepBody::Result {
                request_id: req_id,
                value: Some(super::protocol::ToolCountValue { count: 1 }),
                error: None,
            })
            .unwrap_err();
        assert_code(&stale_res, "E_STALE_REQUEST");
        let ok = find_node(&t1, "ok").unwrap().clone();
        let sealed_ev = vm
            .handle_step(StepBody::Event {
                rev: f2.rev,
                event_seq: 2,
                id: ok.id,
                binding: ok.events["press"].as_str().unwrap().to_owned(),
                name: EventName::Press,
                value: None,
            })
            .unwrap_err();
        assert_code(&sealed_ev, "E_EVENTS_SEALED");
    }

    // P0-A `prefix` & `good`: partial repair prefix must not fail with E_EDIT_CONFLICT.
    {
        let mut vm = IntelligentUiSandbox::new(
            "sid-r2-prefix".into(),
            "e".into(),
            vec![],
            Arc::new(AtomicBool::new(false)),
        )
        .unwrap();
        let s0 = r#"function App(){const [x,setX]=useState(false);return <Panel title="P"><Switch key="s" label="S" checked={x} onChange={setX}/></Panel>;}"#;
        let o0 = vm
            .handle_step(StepBody::Source {
                attempt: 0,
                offset: 0,
                chunk: s0.to_owned(),
                eof: false,
            })
            .unwrap();
        let f0: Frame = serde_json::from_value(o0["frame"].clone()).unwrap();
        let t0 = apply_frame_tree(None, &f0);
        vm.handle_step(StepBody::Accept { rev: f0.rev }).unwrap();
        let sw = find_node(&t0, "s").unwrap().clone();
        let o1 = vm
            .handle_step(StepBody::Event {
                rev: f0.rev,
                event_seq: 1,
                id: sw.id,
                binding: sw.events["change"].as_str().unwrap().to_owned(),
                name: EventName::Change,
                value: Some(ScalarValue::Bool(true)),
            })
            .unwrap();
        let f1: Frame = serde_json::from_value(o1["frame"].clone()).unwrap();
        vm.handle_step(StepBody::Accept { rev: f1.rev }).unwrap();
        let half = r#"function App(){const [x,setX]=useState(false);return <Panel title="P"><Text>a</Text>"#;
        let buffered = vm
            .handle_step(StepBody::Source {
                attempt: 1,
                offset: 0,
                chunk: half.to_owned(),
                eof: false,
            })
            .unwrap();
        assert!(buffered.get("frame").is_none());
        let tail = r#"<Switch key="s" label="S" checked={x} onChange={setX}/></Panel>;}"#;
        let fin = vm
            .handle_step(StepBody::Source {
                attempt: 1,
                offset: half.len() as u32,
                chunk: tail.to_owned(),
                eof: true,
            })
            .unwrap();
        let f2: Frame = serde_json::from_value(fin["frame"].clone()).unwrap();
        vm.handle_step(StepBody::Accept { rev: f2.rev }).unwrap();
        assert_eq!(vm.inspect_state_for_test("App\0root", 0), Some(json!(true)));
    }

    // P0-B: `line_col` multibyte boundary safety, `prefixDiv` reads committed_source, `map17` has line/col.
    {
        let (ln, col) = super::lexer::line_col("你好世界", 1);
        assert_eq!((ln, col), (1, 1));
        let mut vm = IntelligentUiSandbox::new(
            "sid-r2-p0b".into(),
            "e".into(),
            vec!["facts.summary".into()],
            Arc::new(AtomicBool::new(false)),
        )
        .unwrap();
        let div_src = r#"function App(){const [n,setN]=useState(0);return <Panel title="P"><Button key="q" label="查" onPress={()=>invokeTool("facts.summary",{},setN)}/><Text>{1/(1-n)}</Text></Panel>;}"#;
        let s = vm
            .handle_step(StepBody::Source {
                attempt: 0,
                offset: 0,
                chunk: div_src.to_owned(),
                eof: true,
            })
            .unwrap();
        let f: Frame = serde_json::from_value(s["frame"].clone()).unwrap();
        let t = apply_frame_tree(None, &f);
        vm.handle_step(StepBody::Accept { rev: f.rev }).unwrap();
        let q = find_node(&t, "q").unwrap().clone();
        let ev = vm
            .handle_step(StepBody::Event {
                rev: f.rev,
                event_seq: 1,
                id: q.id,
                binding: q.events["press"].as_str().unwrap().to_owned(),
                name: EventName::Press,
                value: None,
            })
            .unwrap();
        let f2: Frame = serde_json::from_value(ev["frame"].clone()).unwrap();
        let acc = vm.handle_step(StepBody::Accept { rev: f2.rev }).unwrap();
        let req_id =
            match &serde_json::from_value::<Vec<Action>>(acc["actions"].clone()).unwrap()[0] {
                Action::InvokeTool { request_id, .. } => request_id.clone(),
                _ => panic!("expected invokeTool"),
            };
        let err = vm
            .handle_step(StepBody::Result {
                request_id: req_id,
                value: Some(super::protocol::ToolCountValue { count: 1 }),
                error: None,
            })
            .unwrap_err();
        assert_code(&err, "E_DIV_ZERO");
        assert_eq!(err.line, Some(1));
        assert!(err.column.unwrap_or(0) > 100);
        drop(vm);

        let mut vm_map = IntelligentUiSandbox::new(
            "sid-r2-map17".into(),
            "e".into(),
            vec![],
            Arc::new(AtomicBool::new(false)),
        )
        .unwrap();
        let map17_src = r#"function App(){const data=["k0","k1","k2","k3","k4","k5","k6","k7","k8","k9","k10","k11","k12","k13","k14","k15","k16"];return <Panel title="P"><List key="l">{data.map(x=><Text key={x}>{x}</Text>)}</List></Panel>;}"#;
        let map_err = vm_map
            .handle_step(StepBody::Source {
                attempt: 0,
                offset: 0,
                chunk: map17_src.to_owned(),
                eof: true,
            })
            .unwrap_err();
        assert_code(&map_err, "E_LIMIT_EXCEEDED");
        assert!(map_err.line.is_some() && map_err.column.is_some() && map_err.site_id.is_some());
    }

    // P0-C: `memo`, `memoNo`, `effRej` — reject preserves full committed hooks and rejects wrong rev.
    {
        let mut vm = IntelligentUiSandbox::new(
            "sid-r2-memo".into(),
            "e".into(),
            vec![],
            Arc::new(AtomicBool::new(false)),
        )
        .unwrap();
        let memo_src = r#"function App(){const [n,setN]=useState(0);const x=useMemo(()=>n+1,[n]);const r=useRef(0);return <Panel title="P"><Button key="b" label="up" onPress={()=>setN(n+1)}/><Text>{x}</Text></Panel>;}"#;
        let s = vm
            .handle_step(StepBody::Source {
                attempt: 0,
                offset: 0,
                chunk: memo_src.to_owned(),
                eof: true,
            })
            .unwrap();
        let f: Frame = serde_json::from_value(s["frame"].clone()).unwrap();
        let t = apply_frame_tree(None, &f);
        vm.handle_step(StepBody::Accept { rev: f.rev }).unwrap();
        // `memoNo`: reject with no pending tx must return E_STALE_REV and leave hooks intact.
        assert_code(
            &vm.handle_step(StepBody::Reject { rev: 99 }).unwrap_err(),
            "E_STALE_REV",
        );
        let btn = find_node(&t, "b").unwrap().clone();
        let ev1 = vm
            .handle_step(StepBody::Event {
                rev: f.rev,
                event_seq: 1,
                id: btn.id.clone(),
                binding: btn.events["press"].as_str().unwrap().to_owned(),
                name: EventName::Press,
                value: None,
            })
            .unwrap();
        let f2: Frame = serde_json::from_value(ev1["frame"].clone()).unwrap();
        vm.handle_step(StepBody::Reject { rev: f2.rev }).unwrap();
        // Clicking again with eventSeq=2 must work without TypeError on undefined.kind!
        let ev2 = vm
            .handle_step(StepBody::Event {
                rev: f.rev,
                event_seq: 2,
                id: btn.id,
                binding: btn.events["press"].as_str().unwrap().to_owned(),
                name: EventName::Press,
                value: None,
            })
            .unwrap();
        let f3: Frame = serde_json::from_value(ev2["frame"].clone()).unwrap();
        let t3 = apply_frame_tree(Some(&t), &f3);
        assert_eq!(
            find_first_type(&t3, "Text").unwrap().props["text"],
            json!("2")
        );
        drop(vm);

        // `effRej`: empty-deps effect must NOT re-run after reject of a no-op click.
        let mut vm_eff = IntelligentUiSandbox::new(
            "sid-r2-effrej".into(),
            "e".into(),
            vec![],
            Arc::new(AtomicBool::new(false)),
        )
        .unwrap();
        let eff_src = r#"function App(){const [n,setN]=useState(0);useEffect(()=>{setN(n+1);},[]);return <Panel title="P"><Button key="b" label="up" onPress={()=>setN(n)}/><Progress label="N" value={n}/></Panel>;}"#;
        let es = vm_eff
            .handle_step(StepBody::Source {
                attempt: 0,
                offset: 0,
                chunk: eff_src.to_owned(),
                eof: true,
            })
            .unwrap();
        let ef: Frame = serde_json::from_value(es["frame"].clone()).unwrap();
        let et = apply_frame_tree(None, &ef);
        vm_eff
            .handle_step(StepBody::Accept { rev: ef.rev })
            .unwrap();
        let eb = find_node(&et, "b").unwrap().clone();
        let e1 = vm_eff
            .handle_step(StepBody::Event {
                rev: ef.rev,
                event_seq: 1,
                id: eb.id.clone(),
                binding: eb.events["press"].as_str().unwrap().to_owned(),
                name: EventName::Press,
                value: None,
            })
            .unwrap();
        let ef2: Frame = serde_json::from_value(e1["frame"].clone()).unwrap();
        vm_eff
            .handle_step(StepBody::Reject { rev: ef2.rev })
            .unwrap();
        let e2 = vm_eff
            .handle_step(StepBody::Event {
                rev: ef.rev,
                event_seq: 2,
                id: eb.id,
                binding: eb.events["press"].as_str().unwrap().to_owned(),
                name: EventName::Press,
                value: None,
            })
            .unwrap();
        let ef3: Frame = serde_json::from_value(e2["frame"].clone()).unwrap();
        let et3 = apply_frame_tree(Some(&et), &ef3);
        assert_eq!(
            find_first_type(&et3, "Progress").unwrap().props["value"],
            json!(1)
        );
    }

    // P0-D: Consumed eventSeq cannot be replayed after reject to trigger submit.
    {
        let mut vm = IntelligentUiSandbox::new(
            "sid-r2-replay".into(),
            "e".into(),
            vec![],
            Arc::new(AtomicBool::new(false)),
        )
        .unwrap();
        let src = r#"function App(){const [n,setN]=useState(0);return <Panel title="P"><Button key="b" label="up" onPress={()=>setN(n+1)}/><Button key="ok" label="提交" onPress={()=>submit()}/></Panel>;}"#;
        let s = vm
            .handle_step(StepBody::Source {
                attempt: 0,
                offset: 0,
                chunk: src.to_owned(),
                eof: true,
            })
            .unwrap();
        let f: Frame = serde_json::from_value(s["frame"].clone()).unwrap();
        let t = apply_frame_tree(None, &f);
        vm.handle_step(StepBody::Accept { rev: f.rev }).unwrap();
        let b = find_node(&t, "b").unwrap().clone();
        let ok = find_node(&t, "ok").unwrap().clone();
        let ev1 = vm
            .handle_step(StepBody::Event {
                rev: f.rev,
                event_seq: 1,
                id: b.id,
                binding: b.events["press"].as_str().unwrap().to_owned(),
                name: EventName::Press,
                value: None,
            })
            .unwrap();
        let f2: Frame = serde_json::from_value(ev1["frame"].clone()).unwrap();
        vm.handle_step(StepBody::Reject { rev: f2.rev }).unwrap();
        let replay = vm
            .handle_step(StepBody::Event {
                rev: f.rev,
                event_seq: 1,
                id: ok.id,
                binding: ok.events["press"].as_str().unwrap().to_owned(),
                name: EventName::Press,
                value: None,
            })
            .unwrap_err();
        assert_code(&replay, "E_STALE_EVENT");
    }

    // P0-F: `clone` (shared immutable arrays don't blow quota on click) & `depth9`/`depth10` pass.
    {
        let mut vm = IntelligentUiSandbox::new(
            "sid-r2-clone".into(),
            "e".into(),
            vec![],
            Arc::new(AtomicBool::new(false)),
        )
        .unwrap();
        let clone_src = r#"function App(){const [n,setN]=useState(0);const one=[1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1];const two=[one,one,one,one,one,one,one,one,one,one,one,one,one,one,one,one];const more=useMemo(()=>[two,two,two,two,two],[]);return <Panel title="P"><Button key="b" label="up" onPress={()=>setN(n+1)}/><Progress label="N" value={n}/></Panel>;}"#;
        let s = vm
            .handle_step(StepBody::Source {
                attempt: 0,
                offset: 0,
                chunk: clone_src.to_owned(),
                eof: true,
            })
            .unwrap();
        let f: Frame = serde_json::from_value(s["frame"].clone()).unwrap();
        let t = apply_frame_tree(None, &f);
        vm.handle_step(StepBody::Accept { rev: f.rev }).unwrap();
        let b = find_node(&t, "b").unwrap().clone();
        let ev = vm
            .handle_step(StepBody::Event {
                rev: f.rev,
                event_seq: 1,
                id: b.id,
                binding: b.events["press"].as_str().unwrap().to_owned(),
                name: EventName::Press,
                value: None,
            })
            .unwrap();
        let f2: Frame = serde_json::from_value(ev["frame"].clone()).unwrap();
        vm.handle_step(StepBody::Accept { rev: f2.rev }).unwrap();
        drop(vm);

        let mut vm_d10 = IntelligentUiSandbox::new(
            "sid-r2-depth10".into(),
            "e".into(),
            vec![],
            Arc::new(AtomicBool::new(false)),
        )
        .unwrap();
        let d10_src = r#"function App(){return <Panel title="P"><Column key="c"><Column key="c"><Column key="c"><Column key="c"><Column key="c"><Column key="c"><Column key="c"><Column key="c"><Text>hi</Text></Column></Column></Column></Column></Column></Column></Column></Column></Panel>;}"#;
        let sd10 = vm_d10
            .handle_step(StepBody::Source {
                attempt: 0,
                offset: 0,
                chunk: d10_src.to_owned(),
                eof: true,
            })
            .unwrap();
        assert!(sd10.get("frame").is_some());
    }

    let (live, peak) = vm_metrics();
    assert_eq!(live, 0);
    assert!(peak <= 1);
}

#[test]
fn review_round2_p1_g_to_p1_p() {
    let _guard = VM_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    reset_peak_vm_metric();

    // P1-G: Extended prototype freeze checks (EvalError, URIError, iterators, %IteratorPrototype%).
    {
        let vm = IntelligentUiSandbox::new(
            "sid-r2-p1g".into(),
            "e".into(),
            vec![],
            Arc::new(AtomicBool::new(false)),
        )
        .unwrap();
        let ok = vm
            .eval_raw_for_security_test(
                "Object.isFrozen(EvalError.prototype) && Object.isFrozen(URIError.prototype) && Object.isFrozen(Object.getPrototypeOf([][Symbol.iterator]())) && Object.isFrozen(Object.getPrototypeOf(Object.getPrototypeOf([][Symbol.iterator]()))) && Object.isFrozen(Object.getPrototypeOf(new Map()[Symbol.iterator]())) && Object.isFrozen(Object.getPrototypeOf(new Set()[Symbol.iterator]()))",
            )
            .unwrap();
        assert!(
            ok.contains("true"),
            "all reachable prototypes must be frozen: {ok}"
        );
    }

    // P1-H: `longidx` (`const in`), `quote` (JSX Text quote across chunks), `hideEmpty` (provisional null).
    {
        let mut c_idx = StreamingCompiler::new();
        assert!(matches!(
            c_idx.push(0, "function App(){const in", false).unwrap(),
            CompileStep::NeedMore
        ));
        let mut c_q = StreamingCompiler::new();
        let q1 = r#"function App(){return <Panel title="P"><Text>say ""#;
        let q2 = r#"ok</Text><Text>b</Text>"#;
        let _ = c_q.push(0, q1, false).unwrap();
        assert!(matches!(
            c_q.push(q1.len() as u32, q2, false).unwrap(),
            CompileStep::Candidate(_)
        ));
        let mut vm_he = IntelligentUiSandbox::new(
            "sid-r2-he".into(),
            "e".into(),
            vec![],
            Arc::new(AtomicBool::new(false)),
        )
        .unwrap();
        let he = vm_he
            .handle_step(StepBody::Source {
                attempt: 0,
                offset: 0,
                chunk: r#"function App(){return <Panel title="P">{false?<Text>hi</Text>:null}"#
                    .into(),
                eof: false,
            })
            .unwrap();
        assert!(he.get("frame").is_none());
    }

    // P1-I: `dup` dynamic component keys rejected, `sib` sibling components emit distinct keys.
    {
        let mut vm_dup = IntelligentUiSandbox::new(
            "sid-r2-dup".into(),
            "e".into(),
            vec![],
            Arc::new(AtomicBool::new(false)),
        )
        .unwrap();
        let dup_src = r#"function Leaf(props){const [n,setN]=useState(0);return <Button key={props.name} label={props.name+n} onPress={()=>setN(n+1)}/>;}function App(){return <Panel title="P"><Leaf key={"same"} name="A"/><Leaf key={"same"} name="B"/></Panel>;}"#;
        let err = vm_dup
            .handle_step(StepBody::Source {
                attempt: 0,
                offset: 0,
                chunk: dup_src.to_owned(),
                eof: true,
            })
            .unwrap_err();
        assert_code(&err, "E_DUPLICATE_KEY");
        drop(vm_dup);

        let mut vm_sib = IntelligentUiSandbox::new(
            "sid-r2-sib".into(),
            "e".into(),
            vec![],
            Arc::new(AtomicBool::new(false)),
        )
        .unwrap();
        let sib_src = r#"function Leaf(props){return <Text>{props.name}</Text>;}function App(){return <Panel title="P"><Leaf key="A" name="A"/><Leaf key="B" name="B"/></Panel>;}"#;
        let ss = vm_sib
            .handle_step(StepBody::Source {
                attempt: 0,
                offset: 0,
                chunk: sib_src.to_owned(),
                eof: true,
            })
            .unwrap();
        let sf: Frame = serde_json::from_value(ss["frame"].clone()).unwrap();
        let st = apply_frame_tree(None, &sf);
        assert_ne!(st.children[0].key, st.children[1].key);
    }

    // P0-1 (Round 3): `removedHidden` MUST reject removing a self-hidden edited input with E_EDIT_CONFLICT;
    // `effectreset` rejects silent value overwrite.
    {
        let mut vm_eh = IntelligentUiSandbox::new(
            "sid-r2-eh".into(),
            "e".into(),
            vec![],
            Arc::new(AtomicBool::new(false)),
        )
        .unwrap();
        let s0 = r#"function App(){const [x,setX]=useState(true);return <Panel title="P">{x?<Switch key="s" label="S" checked={x} onChange={setX}/>:null}<Text>ok</Text></Panel>;}"#;
        let o0 = vm_eh
            .handle_step(StepBody::Source {
                attempt: 0,
                offset: 0,
                chunk: s0.to_owned(),
                eof: true,
            })
            .unwrap();
        let f0: Frame = serde_json::from_value(o0["frame"].clone()).unwrap();
        let t0 = apply_frame_tree(None, &f0);
        vm_eh.handle_step(StepBody::Accept { rev: f0.rev }).unwrap();
        let sw = find_node(&t0, "s").unwrap().clone();
        let o1 = vm_eh
            .handle_step(StepBody::Event {
                rev: f0.rev,
                event_seq: 1,
                id: sw.id,
                binding: sw.events["change"].as_str().unwrap().to_owned(),
                name: EventName::Change,
                value: Some(ScalarValue::Bool(false)),
            })
            .unwrap();
        let f1: Frame = serde_json::from_value(o1["frame"].clone()).unwrap();
        vm_eh.handle_step(StepBody::Accept { rev: f1.rev }).unwrap();
        let s1 = r#"function App(){const [x,setX]=useState(false);return <Panel title="P"><Text>ok</Text></Panel>;}"#;
        let rem_err = vm_eh
            .handle_step(StepBody::Source {
                attempt: 1,
                offset: 0,
                chunk: s1.to_owned(),
                eof: true,
            })
            .unwrap_err();
        assert_code(&rem_err, "E_EDIT_CONFLICT");
        drop(vm_eh);

        let mut vm_er = IntelligentUiSandbox::new(
            "sid-r2-er".into(),
            "e".into(),
            vec![],
            Arc::new(AtomicBool::new(false)),
        )
        .unwrap();
        let er0 = r#"function App(){const [x,setX]=useState(false);return <Panel title="P"><Switch key="s" label="S" checked={x} onChange={setX}/></Panel>;}"#;
        let eo0 = vm_er
            .handle_step(StepBody::Source {
                attempt: 0,
                offset: 0,
                chunk: er0.to_owned(),
                eof: false,
            })
            .unwrap();
        let ef0: Frame = serde_json::from_value(eo0["frame"].clone()).unwrap();
        let et0 = apply_frame_tree(None, &ef0);
        vm_er
            .handle_step(StepBody::Accept { rev: ef0.rev })
            .unwrap();
        let esw = find_node(&et0, "s").unwrap().clone();
        let eo1 = vm_er
            .handle_step(StepBody::Event {
                rev: ef0.rev,
                event_seq: 1,
                id: esw.id,
                binding: esw.events["change"].as_str().unwrap().to_owned(),
                name: EventName::Change,
                value: Some(ScalarValue::Bool(true)),
            })
            .unwrap();
        let ef1: Frame = serde_json::from_value(eo1["frame"].clone()).unwrap();
        vm_er
            .handle_step(StepBody::Accept { rev: ef1.rev })
            .unwrap();
        let er1 = r#"function App(){const [x,setX]=useState(false);useEffect(()=>{setX(false);},[]);return <Panel title="P"><Switch key="s" label="S" checked={x} onChange={setX}/></Panel>;}"#;
        let er_err = vm_er
            .handle_step(StepBody::Source {
                attempt: 1,
                offset: 0,
                chunk: er1.to_owned(),
                eof: true,
            })
            .unwrap_err();
        assert_code(&er_err, "E_EDIT_CONFLICT");
    }

    // P1-K: `memoDelim` length-prefixed AST hash & `arrEffect` stable array dep reference.
    {
        let mut vm_md = IntelligentUiSandbox::new(
            "sid-r2-md".into(),
            "e".into(),
            vec![],
            Arc::new(AtomicBool::new(false)),
        )
        .unwrap();
        let md0 = r#"function App(){const v=useMemo(()=>["a","b"],[]);return <Panel title="P"><Text>{v.length}</Text></Panel>;}"#;
        let md1 = r#"function App(){const v=useMemo(()=>["a\";\"b"],[]);return <Panel title="P"><Text>{v.length}</Text></Panel>;}"#;
        let o0 = vm_md
            .handle_step(StepBody::Source {
                attempt: 0,
                offset: 0,
                chunk: md0.to_owned(),
                eof: true,
            })
            .unwrap();
        let f0: Frame = serde_json::from_value(o0["frame"].clone()).unwrap();
        let t0 = apply_frame_tree(None, &f0);
        assert_eq!(
            find_first_type(&t0, "Text").unwrap().props["text"],
            json!("2")
        );
        vm_md.handle_step(StepBody::Accept { rev: f0.rev }).unwrap();
        let o1 = vm_md
            .handle_step(StepBody::Source {
                attempt: 1,
                offset: 0,
                chunk: md1.to_owned(),
                eof: true,
            })
            .unwrap();
        let f1: Frame = serde_json::from_value(o1["frame"].clone()).unwrap();
        let t1 = apply_frame_tree(Some(&t0), &f1);
        assert_eq!(
            find_first_type(&t1, "Text").unwrap().props["text"],
            json!("1")
        );
        drop(vm_md);

        let mut vm_ae = IntelligentUiSandbox::new(
            "sid-r2-ae".into(),
            "e".into(),
            vec![],
            Arc::new(AtomicBool::new(false)),
        )
        .unwrap();
        let ae_src = r#"function App(){const [n,setN]=useState(0);const [xs,setXs]=useState([1]);useEffect(()=>{setN(n+1);},[xs]);return <Panel title="P"><Button key="b" label="up" onPress={()=>setN(n)}/><Progress label="N" value={n}/></Panel>;}"#;
        let ao0 = vm_ae
            .handle_step(StepBody::Source {
                attempt: 0,
                offset: 0,
                chunk: ae_src.to_owned(),
                eof: true,
            })
            .unwrap();
        let af0: Frame = serde_json::from_value(ao0["frame"].clone()).unwrap();
        let at0 = apply_frame_tree(None, &af0);
        vm_ae
            .handle_step(StepBody::Accept { rev: af0.rev })
            .unwrap();
        let ab = find_node(&at0, "b").unwrap().clone();
        let ao1 = vm_ae
            .handle_step(StepBody::Event {
                rev: af0.rev,
                event_seq: 1,
                id: ab.id,
                binding: ab.events["press"].as_str().unwrap().to_owned(),
                name: EventName::Press,
                value: None,
            })
            .unwrap();
        let af1: Frame = serde_json::from_value(ao1["frame"].clone()).unwrap();
        let at1 = apply_frame_tree(Some(&at0), &af1);
        assert_eq!(
            find_first_type(&at1, "Progress").unwrap().props["value"],
            json!(1)
        );
    }

    // P1-L: `step` invalid initial Progress=101 must fail BEFORE useEffect runs.
    {
        let mut vm_l = IntelligentUiSandbox::new(
            "sid-r2-p1l".into(),
            "e".into(),
            vec![],
            Arc::new(AtomicBool::new(false)),
        )
        .unwrap();
        let src = r#"function App(){const [n,setN]=useState(101);useEffect(()=>{setN(50);},[]);return <Panel title="P"><Progress label="N" value={n}/></Panel>;}"#;
        let err = vm_l
            .handle_step(StepBody::Source {
                attempt: 0,
                offset: 0,
                chunk: src.to_owned(),
                eof: true,
            })
            .unwrap_err();
        assert_code(&err, "E_INVALID_TREE");
    }

    // P1-M: `toolBad` releases in-flight lock after invalid render (count=101 -> Progress).
    {
        let mut vm_m = IntelligentUiSandbox::new(
            "sid-r2-p1m".into(),
            "e".into(),
            vec!["facts.summary".into()],
            Arc::new(AtomicBool::new(false)),
        )
        .unwrap();
        let src = r#"function App(){const [n,setN]=useState(0);return <Panel title="P"><Button key="q" label="查" onPress={()=>invokeTool("facts.summary",{},setN)}/><Progress label="N" value={n}/></Panel>;}"#;
        let s = vm_m
            .handle_step(StepBody::Source {
                attempt: 0,
                offset: 0,
                chunk: src.to_owned(),
                eof: true,
            })
            .unwrap();
        let f: Frame = serde_json::from_value(s["frame"].clone()).unwrap();
        let t = apply_frame_tree(None, &f);
        vm_m.handle_step(StepBody::Accept { rev: f.rev }).unwrap();
        let q = find_node(&t, "q").unwrap().clone();
        let ev1 = vm_m
            .handle_step(StepBody::Event {
                rev: f.rev,
                event_seq: 1,
                id: q.id.clone(),
                binding: q.events["press"].as_str().unwrap().to_owned(),
                name: EventName::Press,
                value: None,
            })
            .unwrap();
        let f2: Frame = serde_json::from_value(ev1["frame"].clone()).unwrap();
        let acc = vm_m.handle_step(StepBody::Accept { rev: f2.rev }).unwrap();
        let req_id =
            match &serde_json::from_value::<Vec<Action>>(acc["actions"].clone()).unwrap()[0] {
                Action::InvokeTool { request_id, .. } => request_id.clone(),
                _ => panic!("expected invokeTool"),
            };
        let bad_res = vm_m
            .handle_step(StepBody::Result {
                request_id: req_id,
                value: Some(super::protocol::ToolCountValue { count: 101 }),
                error: None,
            })
            .unwrap_err();
        assert_code(&bad_res, "E_INVALID_TREE");
        // Next press must succeed (NOT E_TOOL_BUSY).
        let ev2 = vm_m
            .handle_step(StepBody::Event {
                rev: f2.rev,
                event_seq: 2,
                id: q.id,
                binding: q.events["press"].as_str().unwrap().to_owned(),
                name: EventName::Press,
                value: None,
            })
            .unwrap();
        assert!(ev2.get("frame").is_some());
    }

    // P1-N & P1-O: surrogate code, u32 overflow, jump, typeIdReused, empty patch.
    {
        let surr_err = parse_step(
            r#"{"v":1,"sid":"s","epoch":"e","kind":"source","attempt":0,"offset":0,"chunk":"\uD800a","eof":true}"#,
        )
        .unwrap_err();
        assert_code(&surr_err, "E_INVALID_UNICODE");

        let base_json = r#"{"id":"n1","type":"Panel","key":"root","props":{"title":"P"},"events":{},"children":[{"id":"n2","type":"Text","key":"a","props":{"text":"ok"},"events":{},"children":[]}]}"#;
        let base: UiNode = serde_json::from_str(base_json).unwrap();
        let jump: Frame = serde_json::from_str(
            r#"{"v":1,"sid":"s","epoch":"e","rev":55,"baseRev":1,"throughEvent":0,"attempt":0,"final":true,"kind":"patch","ops":[]}"#,
        )
        .unwrap();
        assert_code(
            &apply_and_validate_frame(Some(&base), 1, &jump).unwrap_err(),
            "E_STALE_REV",
        );
        let reuse: Frame = serde_json::from_str(
            r#"{"v":1,"sid":"s","epoch":"e","rev":2,"baseRev":1,"throughEvent":0,"attempt":0,"final":true,"kind":"patch","ops":[{"op":"children","id":"n1","children":[{"id":"n2","type":"Button","key":"a","props":{"label":"b"},"events":{"press":"p"},"children":[]}]}]}"#,
        )
        .unwrap();
        assert_code(
            &apply_and_validate_frame(Some(&base), 1, &reuse).unwrap_err(),
            "E_INVALID_TREE",
        );
        let empty: Frame = serde_json::from_str(
            r#"{"v":1,"sid":"s","epoch":"e","rev":2,"baseRev":1,"throughEvent":0,"attempt":0,"final":true,"kind":"patch","ops":[{"op":"children","id":"n1","children":[{"id":"n3","type":"Column","key":"c","props":{},"events":{},"children":[]}]}]}"#,
        )
        .unwrap();
        assert_code(
            &apply_and_validate_frame(Some(&base), 1, &empty).unwrap_err(),
            "E_EMPTY_PANEL",
        );
    }

    // P1-P: Plain data object `{kind:"useRef", name:"ok"}` must NOT trigger E_INVALID_REF.
    {
        let mut vm_sym = IntelligentUiSandbox::new(
            "sid-r2-sym".into(),
            "e".into(),
            vec![],
            Arc::new(AtomicBool::new(false)),
        )
        .unwrap();
        let sym_src = r#"function App(){const obj={kind:"useRef",name:"ok"};return <Panel title="P"><Text>{obj.name}</Text></Panel>;}"#;
        let ss = vm_sym
            .handle_step(StepBody::Source {
                attempt: 0,
                offset: 0,
                chunk: sym_src.to_owned(),
                eof: true,
            })
            .unwrap();
        let sf: Frame = serde_json::from_value(ss["frame"].clone()).unwrap();
        let st = apply_frame_tree(None, &sf);
        assert_eq!(
            find_first_type(&st, "Text").unwrap().props["text"],
            json!("ok")
        );
    }

    let (live, peak) = vm_metrics();
    assert_eq!(live, 0);
    assert!(peak <= 1);
}

#[test]
fn review_round3_all_findings() {
    let _guard = VM_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    reset_peak_vm_metric();

    // P0-1: hiddenStable (allowed, submits false) vs hiddenRemap (rejected E_EDIT_CONFLICT).
    {
        let src_ok = r#"function App(){const [x,setX]=useState(true);const [y,setY]=useState(true);const [z,setZ]=useState(false);return <Panel title="P">{x||z?<Switch key="s" label="S" checked={x} onChange={setX}/>:null}<Button key="show" label="Show" onPress={()=>setZ(true)}/><Button key="submit" label="Go" onPress={()=>submit()}/></Panel>;}"#;
        let src_remap =
            src_ok.replace("checked={x} onChange={setX}", "checked={y} onChange={setY}");

        let mut vm_ok = IntelligentUiSandbox::new(
            "sid-r3-hs".into(),
            "e".into(),
            vec![],
            Arc::new(AtomicBool::new(false)),
        )
        .unwrap();
        let o0 = vm_ok
            .handle_step(StepBody::Source {
                attempt: 0,
                offset: 0,
                chunk: src_ok.to_owned(),
                eof: true,
            })
            .unwrap();
        let f0: Frame = serde_json::from_value(o0["frame"].clone()).unwrap();
        let t0 = apply_frame_tree(None, &f0);
        vm_ok.handle_step(StepBody::Accept { rev: f0.rev }).unwrap();
        let sw = find_node(&t0, "s").unwrap().clone();
        let o1 = vm_ok
            .handle_step(StepBody::Event {
                rev: f0.rev,
                event_seq: 1,
                id: sw.id,
                binding: sw.events["change"].as_str().unwrap().to_owned(),
                name: EventName::Change,
                value: Some(ScalarValue::Bool(false)),
            })
            .unwrap();
        let f1: Frame = serde_json::from_value(o1["frame"].clone()).unwrap();
        let t1 = apply_frame_tree(Some(&t0), &f1);
        vm_ok.handle_step(StepBody::Accept { rev: f1.rev }).unwrap();
        let o2 = vm_ok
            .handle_step(StepBody::Source {
                attempt: 1,
                offset: 0,
                chunk: src_ok.to_owned(),
                eof: true,
            })
            .unwrap();
        let f2: Frame = serde_json::from_value(o2["frame"].clone()).unwrap();
        let t2 = apply_frame_tree(Some(&t1), &f2);
        vm_ok.handle_step(StepBody::Accept { rev: f2.rev }).unwrap();
        let show = find_node(&t2, "show").unwrap().clone();
        let o3 = vm_ok
            .handle_step(StepBody::Event {
                rev: f2.rev,
                event_seq: 2,
                id: show.id,
                binding: show.events["press"].as_str().unwrap().to_owned(),
                name: EventName::Press,
                value: None,
            })
            .unwrap();
        let f3: Frame = serde_json::from_value(o3["frame"].clone()).unwrap();
        let t3 = apply_frame_tree(Some(&t2), &f3);
        vm_ok.handle_step(StepBody::Accept { rev: f3.rev }).unwrap();
        let go = find_node(&t3, "submit").unwrap().clone();
        let o4 = vm_ok
            .handle_step(StepBody::Event {
                rev: f3.rev,
                event_seq: 3,
                id: go.id,
                binding: go.events["press"].as_str().unwrap().to_owned(),
                name: EventName::Press,
                value: None,
            })
            .unwrap();
        let f4: Frame = serde_json::from_value(o4["frame"].clone()).unwrap();
        let acc = vm_ok.handle_step(StepBody::Accept { rev: f4.rev }).unwrap();
        let acts: Vec<Action> = serde_json::from_value(acc["actions"].clone()).unwrap();
        assert_eq!(acts.len(), 1);
        match &acts[0] {
            Action::Submit { values } => assert_eq!(values.get("s"), Some(&json!(false))),
            other => panic!("expected Submit, got {other:?}"),
        }
        drop(vm_ok);

        let mut vm_rm = IntelligentUiSandbox::new(
            "sid-r3-hr".into(),
            "e".into(),
            vec![],
            Arc::new(AtomicBool::new(false)),
        )
        .unwrap();
        let o0 = vm_rm
            .handle_step(StepBody::Source {
                attempt: 0,
                offset: 0,
                chunk: src_ok.to_owned(),
                eof: true,
            })
            .unwrap();
        let f0: Frame = serde_json::from_value(o0["frame"].clone()).unwrap();
        let t0 = apply_frame_tree(None, &f0);
        vm_rm.handle_step(StepBody::Accept { rev: f0.rev }).unwrap();
        let sw = find_node(&t0, "s").unwrap().clone();
        let o1 = vm_rm
            .handle_step(StepBody::Event {
                rev: f0.rev,
                event_seq: 1,
                id: sw.id,
                binding: sw.events["change"].as_str().unwrap().to_owned(),
                name: EventName::Change,
                value: Some(ScalarValue::Bool(false)),
            })
            .unwrap();
        let f1: Frame = serde_json::from_value(o1["frame"].clone()).unwrap();
        vm_rm.handle_step(StepBody::Accept { rev: f1.rev }).unwrap();
        let remap_err = vm_rm
            .handle_step(StepBody::Source {
                attempt: 1,
                offset: 0,
                chunk: src_remap,
                eof: true,
            })
            .unwrap_err();
        assert_code(&remap_err, "E_EDIT_CONFLICT");
        drop(vm_rm);
    }

    // P0-2: Real two-thread publish-lock contention handshake past 250 ms deadline
    // strictly asserts `ui.sandbox.publish` / `E_TIMEOUT`.
    {
        let host = IntelligentUiHost::new();
        let open_json =
            json!({ "v": 1, "sid": "sid-r3-pub", "attempt": 0, "allow": [] }).to_string();
        let open_reply: super::protocol::OpenReply =
            serde_json::from_str(&host.open(open_json).unwrap()).unwrap();
        let (entered_tx, entered_rx) = std::sync::mpsc::channel();
        let (proceed_tx, proceed_rx) = std::sync::mpsc::channel();
        *super::TEST_PRE_PUBLISH_LOCK_HOOK.lock().unwrap() = Some(Box::new(move || {
            let _ = entered_tx.send(());
            let _ = proceed_rx.recv();
        }));
        let snap_req = json!({
            "v": 1,
            "sid": "sid-r3-pub",
            "epoch": open_reply.epoch,
            "kind": "snapshot",
        })
        .to_string();
        let sup = super::supervisor();
        let parsed = parse_step(&snap_req).unwrap();
        let rx = {
            let mut st = sup.inner.lock().unwrap();
            let rx = super::Supervisor::enqueue_step_locked(
                &mut st,
                &host.owner,
                snap_req.len(),
                parsed,
            )
            .unwrap();
            sup.wake.notify_all();
            rx
        };
        // Wait until worker is paused immediately before acquiring `sup.inner.lock()`.
        entered_rx
            .recv_timeout(std::time::Duration::from_secs(2))
            .expect("worker must reach pre-publish hook");
        {
            // Hold `sup.inner` mutex across the 250 ms deadline so worker genuinely blocks on lock.
            let _held = sup.inner.lock().unwrap();
            proceed_tx.send(()).unwrap();
            std::thread::sleep(std::time::Duration::from_millis(290));
        }
        let resp_err = rx.blocking_recv().unwrap().unwrap_err();
        assert_eq!(resp_err.stage, "ui.sandbox.publish");
        assert_code(&resp_err, "E_TIMEOUT");
        test_wait_idle();
    }

    // P0-3: `rejectContinue` & `reviveEof` keep monotonic consumed source bytes after rejecting first frame.
    {
        let mut vm = IntelligentUiSandbox::new(
            "sid-r3-rc".into(),
            "e".into(),
            vec![],
            Arc::new(AtomicBool::new(false)),
        )
        .unwrap();
        let p1 = r#"function App(){return <Panel title="P"><Text>ok</Text>"#;
        let p2 = r#"<Text>two</Text></Panel>;}"#;
        let o1 = vm
            .handle_step(StepBody::Source {
                attempt: 0,
                offset: 0,
                chunk: p1.to_owned(),
                eof: false,
            })
            .unwrap();
        assert_eq!(o1["consumedTo"], json!(p1.len()));
        vm.handle_step(StepBody::Reject { rev: 1 }).unwrap();
        let o2 = vm
            .handle_step(StepBody::Source {
                attempt: 0,
                offset: p1.len() as u32,
                chunk: p2.to_owned(),
                eof: true,
            })
            .unwrap();
        let f2: Frame = serde_json::from_value(o2["frame"].clone()).unwrap();
        assert!(f2.is_final);
        drop(vm);

        let mut vm2 = IntelligentUiSandbox::new(
            "sid-r3-re".into(),
            "e".into(),
            vec![],
            Arc::new(AtomicBool::new(false)),
        )
        .unwrap();
        let full = r#"function App(){const [n,setN]=useState(0);return <Panel title="P"><Text>{n}</Text></Panel>;}"#;
        vm2.handle_step(StepBody::Source {
            attempt: 0,
            offset: 0,
            chunk: full.to_owned(),
            eof: false,
        })
        .unwrap();
        vm2.handle_step(StepBody::Reject { rev: 1 }).unwrap();
        let rebuilt = vm2
            .handle_step(StepBody::Source {
                attempt: 0,
                offset: full.len() as u32,
                chunk: String::new(),
                eof: true,
            })
            .unwrap();
        assert!(rebuilt.get("frame").is_some());
        drop(vm2);
    }

    // P1-1: `validEOF` & `validRepair` sync accepted local button update into edited input baseline.
    {
        let src = r#"function App(){const [n,setN]=useState(0);return <Panel title="P"><Slider key="s" label="N" min={0} max={10} step={1} value={n} onChange={setN}/><Button key="b" label="up" onPress={()=>setN(n+1)}/></Panel>;}"#;
        let mut vm = IntelligentUiSandbox::new(
            "sid-r3-vr".into(),
            "e".into(),
            vec![],
            Arc::new(AtomicBool::new(false)),
        )
        .unwrap();
        let o0 = vm
            .handle_step(StepBody::Source {
                attempt: 0,
                offset: 0,
                chunk: src.to_owned(),
                eof: false,
            })
            .unwrap();
        let f0: Frame = serde_json::from_value(o0["frame"].clone()).unwrap();
        let t0 = apply_frame_tree(None, &f0);
        vm.handle_step(StepBody::Accept { rev: f0.rev }).unwrap();
        let sl = find_node(&t0, "s").unwrap().clone();
        let o1 = vm
            .handle_step(StepBody::Event {
                rev: f0.rev,
                event_seq: 1,
                id: sl.id,
                binding: sl.events["end"].as_str().unwrap().to_owned(),
                name: EventName::End,
                value: Some(ScalarValue::Number(5.0)),
            })
            .unwrap();
        let f1: Frame = serde_json::from_value(o1["frame"].clone()).unwrap();
        let t1 = apply_frame_tree(Some(&t0), &f1);
        vm.handle_step(StepBody::Accept { rev: f1.rev }).unwrap();
        let btn = find_node(&t1, "b").unwrap().clone();
        let o2 = vm
            .handle_step(StepBody::Event {
                rev: f1.rev,
                event_seq: 2,
                id: btn.id,
                binding: btn.events["press"].as_str().unwrap().to_owned(),
                name: EventName::Press,
                value: None,
            })
            .unwrap();
        let f2: Frame = serde_json::from_value(o2["frame"].clone()).unwrap();
        vm.handle_step(StepBody::Accept { rev: f2.rev }).unwrap();
        let eof_ok = vm
            .handle_step(StepBody::Source {
                attempt: 0,
                offset: src.len() as u32,
                chunk: String::new(),
                eof: true,
            })
            .unwrap();
        let f3: Frame = serde_json::from_value(eof_ok["frame"].clone()).unwrap();
        vm.handle_step(StepBody::Accept { rev: f3.rev }).unwrap();
        let rep_ok = vm
            .handle_step(StepBody::Source {
                attempt: 1,
                offset: 0,
                chunk: src.to_owned(),
                eof: true,
            })
            .unwrap();
        let f4: Frame = serde_json::from_value(rep_ok["frame"].clone()).unwrap();
        vm.handle_step(StepBody::Accept { rev: f4.rev }).unwrap();
        let snap = vm.handle_step(StepBody::Snapshot {}).unwrap();
        let sf: Frame = serde_json::from_value(snap["frame"].clone()).unwrap();
        let stree = apply_frame_tree(None, &sf);
        let snode = find_node(&stree, "s").unwrap();
        assert_eq!(snode.props.get("value"), Some(&json!(6)));
        drop(vm);
    }

    // P1-2: `toolRepair` — cross-attempt repair clears JS in-flight tool lock so new query succeeds.
    {
        let src = r#"function App(){const [n,setN]=useState(0);return <Panel title="P"><Button key="q" label="查" onPress={()=>invokeTool("facts.summary",{},setN)}/><Progress label="N" value={n}/><Button key="ok" label="提交" onPress={()=>submit()}/></Panel>;}"#;
        let mut vm = IntelligentUiSandbox::new(
            "sid-r3-tr".into(),
            "e".into(),
            vec!["facts.summary".into()],
            Arc::new(AtomicBool::new(false)),
        )
        .unwrap();
        let o0 = vm
            .handle_step(StepBody::Source {
                attempt: 0,
                offset: 0,
                chunk: src.to_owned(),
                eof: true,
            })
            .unwrap();
        let f0: Frame = serde_json::from_value(o0["frame"].clone()).unwrap();
        let t0 = apply_frame_tree(None, &f0);
        vm.handle_step(StepBody::Accept { rev: f0.rev }).unwrap();
        let q = find_node(&t0, "q").unwrap().clone();
        let o1 = vm
            .handle_step(StepBody::Event {
                rev: f0.rev,
                event_seq: 1,
                id: q.id.clone(),
                binding: q.events["press"].as_str().unwrap().to_owned(),
                name: EventName::Press,
                value: None,
            })
            .unwrap();
        let f1: Frame = serde_json::from_value(o1["frame"].clone()).unwrap();
        vm.handle_step(StepBody::Accept { rev: f1.rev }).unwrap();
        let o2 = vm
            .handle_step(StepBody::Source {
                attempt: 1,
                offset: 0,
                chunk: src.to_owned(),
                eof: true,
            })
            .unwrap();
        let f2: Frame = serde_json::from_value(o2["frame"].clone()).unwrap();
        vm.handle_step(StepBody::Accept { rev: f2.rev }).unwrap();
        assert_code(
            &vm.handle_step(StepBody::Result {
                request_id: "iui_req_1".into(),
                value: Some(super::protocol::ToolCountValue { count: 1 }),
                error: None,
            })
            .unwrap_err(),
            "E_STALE_REQUEST",
        );
        let o3 = vm
            .handle_step(StepBody::Event {
                rev: f2.rev,
                event_seq: 2,
                id: q.id,
                binding: q.events["press"].as_str().unwrap().to_owned(),
                name: EventName::Press,
                value: None,
            })
            .unwrap();
        let f3: Frame = serde_json::from_value(o3["frame"].clone()).unwrap();
        let acc3 = vm.handle_step(StepBody::Accept { rev: f3.rev }).unwrap();
        let acts3: Vec<Action> = serde_json::from_value(acc3["actions"].clone()).unwrap();
        assert!(matches!(acts3[0], Action::InvokeTool { .. }));
        drop(vm);
    }

    // P1-3: String literal `"<Panel"` does not trigger O(N^2) reparses; `arrow` callback chunking emits Button.
    {
        let mut comp = StreamingCompiler::new();
        let prefix = r#"function App(){const hint="<Panel";"#;
        comp.push(0, prefix, false).unwrap();
        let mut off = prefix.len() as u32;
        for i in 0..200 {
            let line = format!("const v{i}=round(1);");
            let st = comp.push(off, &line, false).unwrap();
            assert!(matches!(st, CompileStep::NeedMore));
            off += line.len() as u32;
        }
        assert_eq!(
            comp.parse_calls(),
            0,
            "string containing '<Panel' must not trigger prefix reparses"
        );
        assert_eq!(comp.parsed_bytes_total(), 0);

        let mut vm_arrow = IntelligentUiSandbox::new(
            "sid-r3-arrow".into(),
            "e".into(),
            vec![],
            Arc::new(AtomicBool::new(false)),
        )
        .unwrap();
        let p_head = r#"function App(){const [n,setN]=useState(0);return <Panel title="P"><Text>A</Text><Button key="b" label="up" onPress={()=>"#;
        let p_tail = r#"setN(n+1)}/>"#;
        let r1 = vm_arrow
            .handle_step(StepBody::Source {
                attempt: 0,
                offset: 0,
                chunk: p_head.to_owned(),
                eof: false,
            })
            .unwrap();
        let mut cur_tree: Option<UiNode> = None;
        if let Some(f) = r1.get("frame") {
            let fr: Frame = serde_json::from_value(f.clone()).unwrap();
            cur_tree = Some(apply_frame_tree(cur_tree.as_ref(), &fr));
            vm_arrow
                .handle_step(StepBody::Accept { rev: fr.rev })
                .unwrap();
        }
        let r2 = vm_arrow
            .handle_step(StepBody::Source {
                attempt: 0,
                offset: p_head.len() as u32,
                chunk: p_tail.to_owned(),
                eof: false,
            })
            .unwrap();
        let fr2: Frame = serde_json::from_value(r2["frame"].clone()).unwrap();
        let t2 = apply_frame_tree(cur_tree.as_ref(), &fr2);
        assert!(
            find_node(&t2, "b").is_some_and(|n| n.node_type == "Button"),
            "arrow callback chunk must actually emit the Button node"
        );
        drop(vm_arrow);
    }

    // P1-4: `crossKey` rejected; `autoKey` and `autoRev` both succeed without order sensitivity.
    {
        let mut vm_ck = IntelligentUiSandbox::new(
            "sid-r3-ck".into(),
            "e".into(),
            vec![],
            Arc::new(AtomicBool::new(false)),
        )
        .unwrap();
        let ck = r#"function Leaf(props){return <Text>{props.name}</Text>;}function App(){return <Panel title="P"><Leaf key={"x"} name="A"/><Text key={"x"}>B</Text></Panel>;}"#;
        assert_code(
            &vm_ck
                .handle_step(StepBody::Source {
                    attempt: 0,
                    offset: 0,
                    chunk: ck.to_owned(),
                    eof: true,
                })
                .unwrap_err(),
            "E_DUPLICATE_KEY",
        );
        drop(vm_ck);

        for (sid, src) in [
            (
                "sid-r3-ak",
                r#"function Leaf(props){return <Text>{props.name}</Text>;}function App(){return <Panel title="P"><Leaf key="a" name="A"/><Text key="Text_a">B</Text></Panel>;}"#,
            ),
            (
                "sid-r3-ar",
                r#"function Leaf(props){return <Text>{props.name}</Text>;}function App(){return <Panel title="P"><Text key="Text_a">B</Text><Leaf key="a" name="A"/></Panel>;}"#,
            ),
        ] {
            let mut vm = IntelligentUiSandbox::new(
                sid.into(),
                "e".into(),
                vec![],
                Arc::new(AtomicBool::new(false)),
            )
            .unwrap();
            let res = vm
                .handle_step(StepBody::Source {
                    attempt: 0,
                    offset: 0,
                    chunk: src.to_owned(),
                    eof: true,
                })
                .unwrap();
            let f: Frame = serde_json::from_value(res["frame"].clone()).unwrap();
            let t = apply_frame_tree(None, &f);
            assert_ne!(t.children[0].key, t.children[1].key);
            drop(vm);
        }
    }

    // P1-5: `text6` (109 nodes, depth 9, public tree 9460 bytes) passes public tree budget.
    {
        let mut lists = String::new();
        for i in 0..6 {
            lists.push_str(&format!(r#"<List key="l{i}">"#));
            for j in 0..16 {
                lists.push_str(&format!(r#"<Text key="t{j}">ok</Text>"#));
            }
            lists.push_str("</List>");
        }
        let k = "cccccccccccccccccccccccccccccccc";
        let t6 = format!(
            r#"function App(){{return <Panel title="P"><Column key="{k}"><Column key="{k}"><Column key="{k}"><Column key="{k}"><Column key="{k}"><Column key="{k}">{lists}</Column></Column></Column></Column></Column></Column></Panel>;}}"#
        );
        let mut vm = IntelligentUiSandbox::new(
            "sid-r3-t6".into(),
            "e".into(),
            vec![],
            Arc::new(AtomicBool::new(false)),
        )
        .unwrap();
        let res = vm
            .handle_step(StepBody::Source {
                attempt: 0,
                offset: 0,
                chunk: t6,
                eof: true,
            })
            .unwrap();
        assert!(res.get("frame").is_some());
        drop(vm);
    }

    // P1-6: Symbol, WeakMap, WeakSet, AggregateError, BigInt prototypes frozen.
    {
        let vm = IntelligentUiSandbox::new(
            "sid-r3-p16".into(),
            "e".into(),
            vec![],
            Arc::new(AtomicBool::new(false)),
        )
        .unwrap();
        let ok = vm
            .eval_raw_for_security_test(
                "Object.isFrozen(Symbol.prototype) && Object.isFrozen(WeakMap.prototype) && Object.isFrozen(WeakSet.prototype) && (typeof AggregateError !== 'function' || Object.isFrozen(AggregateError.prototype)) && (typeof BigInt !== 'function' || Object.isFrozen(BigInt.prototype))",
            )
            .unwrap();
        assert!(
            ok.contains("true"),
            "remaining built-in prototypes must be frozen: {ok}"
        );
        drop(vm);
    }

    // P1-7: `emptyEffect` rejected before effect runs; `provisionalHiddenEvent` returns E_EMPTY_PANEL cleanly.
    {
        let mut vm_ee = IntelligentUiSandbox::new(
            "sid-r3-ee".into(),
            "e".into(),
            vec![],
            Arc::new(AtomicBool::new(false)),
        )
        .unwrap();
        let ee_src = r#"function App(){const [x,setX]=useState(false);useEffect(()=>{setX(true);},[]);return <Panel title="P"><Column key="c">{x?<Text>ok</Text>:null}</Column></Panel>;}"#;
        assert_code(
            &vm_ee
                .handle_step(StepBody::Source {
                    attempt: 0,
                    offset: 0,
                    chunk: ee_src.to_owned(),
                    eof: true,
                })
                .unwrap_err(),
            "E_EMPTY_PANEL",
        );
        drop(vm_ee);

        let mut vm_ph = IntelligentUiSandbox::new(
            "sid-r3-ph".into(),
            "e".into(),
            vec![],
            Arc::new(AtomicBool::new(false)),
        )
        .unwrap();
        let ph_src = r#"function App(){const [x,setX]=useState(true);return <Panel title="P">{x?<Switch key="s" label="S" checked={x} onChange={setX}/>:null}</Panel>;}"#;
        let o0 = vm_ph
            .handle_step(StepBody::Source {
                attempt: 0,
                offset: 0,
                chunk: ph_src.to_owned(),
                eof: false,
            })
            .unwrap();
        let f0: Frame = serde_json::from_value(o0["frame"].clone()).unwrap();
        let t0 = apply_frame_tree(None, &f0);
        vm_ph.handle_step(StepBody::Accept { rev: f0.rev }).unwrap();
        let sw = find_node(&t0, "s").unwrap().clone();
        assert_code(
            &vm_ph
                .handle_step(StepBody::Event {
                    rev: f0.rev,
                    event_seq: 1,
                    id: sw.id,
                    binding: sw.events["change"].as_str().unwrap().to_owned(),
                    name: EventName::Change,
                    value: Some(ScalarValue::Bool(false)),
                })
                .unwrap_err(),
            "E_EMPTY_PANEL",
        );
        drop(vm_ph);
    }

    // P1-8: `result.error.line=4294967296` returns exact stage `protocol.failure` / code `E_INVALID_FIELD`.
    {
        let err = parse_step(
            r#"{"v":1,"sid":"s","epoch":"e","kind":"result","requestId":"r","error":{"stage":"tool","reason":"bad","code":123,"line":4294967296}}"#,
        )
        .unwrap_err();
        assert_eq!(err.stage, "protocol.failure");
        assert_code(&err, "E_INVALID_FIELD");
    }

    // P1-9: `noTreeRepair` — repair attempt=1 without LKG tree buffers until EOF (no unclickable provisional frame).
    {
        let mut vm = IntelligentUiSandbox::new(
            "sid-r3-ntr".into(),
            "e".into(),
            vec![],
            Arc::new(AtomicBool::new(false)),
        )
        .unwrap();
        let _ = vm
            .handle_step(StepBody::Source {
                attempt: 0,
                offset: 0,
                chunk: r#"function App(){return <Panel title="P"><Text>ok</Text>"#.into(),
                eof: true,
            })
            .unwrap_err();
        let rep = vm
            .handle_step(StepBody::Source {
                attempt: 1,
                offset: 0,
                chunk: r#"function App(){const [x,setX]=useState(false);return <Panel title="P"><Switch key="s" label="S" checked={x} onChange={setX}/></Panel>;}"#.into(),
                eof: false,
            })
            .unwrap();
        assert!(
            rep.get("frame").is_none(),
            "noTreeRepair must not publish unclickable provisional frame"
        );
        drop(vm);
    }

    // P1-10: Exact 128 KiB queue byte limit check (MAX_QUEUE_BYTES succeeds, +1 byte returns E_BUSY).
    {
        let host = IntelligentUiHost::new();
        let open_json =
            json!({ "v": 1, "sid": "sid-r3-qbytes", "attempt": 0, "allow": [] }).to_string();
        let open_reply: super::protocol::OpenReply =
            serde_json::from_str(&host.open(open_json).unwrap()).unwrap();
        let sup = super::supervisor();
        let snap_req = json!({
            "v": 1,
            "sid": "sid-r3-qbytes",
            "epoch": open_reply.epoch,
            "kind": "snapshot",
        })
        .to_string();
        let parsed = parse_step(&snap_req).unwrap();
        {
            let mut st = sup.inner.lock().unwrap();
            let rx_exact = super::Supervisor::enqueue_step_locked(
                &mut st,
                &host.owner,
                MAX_QUEUE_BYTES,
                parsed.clone(),
            )
            .expect("enqueue of exact 128 KiB must succeed");
            let err_over = super::Supervisor::enqueue_step_locked(&mut st, &host.owner, 1, parsed)
                .unwrap_err();
            assert_code(&err_over, "E_BUSY");
            super::Supervisor::drain_replaced_locked(&mut st);
            drop(rx_exact);
        }
        host.close("sid-r3-qbytes".into(), open_reply.epoch, "done".into())
            .unwrap();
        test_wait_idle();
    }

    let (live, peak) = vm_metrics();
    assert_eq!(live, 0);
    assert!(peak <= 1);
}

#[test]
fn review_round4_all_findings() {
    let _guard = VM_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    reset_peak_vm_metric();

    // Helper: run source -> accept -> toggle Switch "s" off (hiding it) -> accept.
    let setup_hidden_switch = |sid: &str, src: &str| {
        let mut vm = IntelligentUiSandbox::new(
            sid.into(),
            "e".into(),
            vec![],
            Arc::new(AtomicBool::new(false)),
        )
        .unwrap();
        let o0 = vm
            .handle_step(StepBody::Source {
                attempt: 0,
                offset: 0,
                chunk: src.to_owned(),
                eof: true,
            })
            .unwrap();
        let f0: Frame = serde_json::from_value(o0["frame"].clone()).unwrap();
        let t0 = apply_frame_tree(None, &f0);
        vm.handle_step(StepBody::Accept { rev: f0.rev }).unwrap();
        let sw = find_node(&t0, "s").unwrap().clone();
        let o1 = vm
            .handle_step(StepBody::Event {
                rev: f0.rev,
                event_seq: 1,
                id: sw.id,
                binding: sw.events["change"].as_str().unwrap().to_owned(),
                name: EventName::Change,
                value: Some(ScalarValue::Bool(false)),
            })
            .unwrap();
        let f1: Frame = serde_json::from_value(o1["frame"].clone()).unwrap();
        let t1 = apply_frame_tree(Some(&t0), &f1);
        vm.handle_step(StepBody::Accept { rev: f1.rev }).unwrap();
        (vm, f1.rev, t1)
    };

    // P0-1: `hiddenControl` (submits {"s":false}) vs `hiddenEffect` (rejected E_EDIT_CONFLICT during repair).
    {
        let src_ctrl = r#"function App(){const [x,setX]=useState(true);const [y,setY]=useState(true);const [z,setZ]=useState(false);return <Panel title="P">{x&&y||z?<Switch key="s" label="S" checked={x} onChange={setX}/>:null}<Button key="show" label="Show" onPress={()=>setZ(true)}/><Button key="submit" label="Go" onPress={()=>submit()}/></Panel>;}"#;
        let src_eff = r#"function App(){const [x,setX]=useState(true);const [y,setY]=useState(true);const [z,setZ]=useState(false);useEffect(()=>{setY(false);setX(true);},[]);return <Panel title="P">{x&&y||z?<Switch key="s" label="S" checked={x} onChange={setX}/>:null}<Button key="show" label="Show" onPress={()=>setZ(true)}/><Button key="submit" label="Go" onPress={()=>submit()}/></Panel>;}"#;

        let (mut vm, _, t1) = setup_hidden_switch("sid-r4-hctrl", src_ctrl);
        let o2 = vm
            .handle_step(StepBody::Source {
                attempt: 1,
                offset: 0,
                chunk: src_ctrl.to_owned(),
                eof: true,
            })
            .unwrap();
        let f2: Frame = serde_json::from_value(o2["frame"].clone()).unwrap();
        let t2 = apply_frame_tree(Some(&t1), &f2);
        vm.handle_step(StepBody::Accept { rev: f2.rev }).unwrap();
        let show = find_node(&t2, "show").unwrap().clone();
        let o3 = vm
            .handle_step(StepBody::Event {
                rev: f2.rev,
                event_seq: 2,
                id: show.id,
                binding: show.events["press"].as_str().unwrap().to_owned(),
                name: EventName::Press,
                value: None,
            })
            .unwrap();
        let f3: Frame = serde_json::from_value(o3["frame"].clone()).unwrap();
        let t3 = apply_frame_tree(Some(&t2), &f3);
        vm.handle_step(StepBody::Accept { rev: f3.rev }).unwrap();
        let go = find_node(&t3, "submit").unwrap().clone();
        let o4 = vm
            .handle_step(StepBody::Event {
                rev: f3.rev,
                event_seq: 3,
                id: go.id,
                binding: go.events["press"].as_str().unwrap().to_owned(),
                name: EventName::Press,
                value: None,
            })
            .unwrap();
        let f4: Frame = serde_json::from_value(o4["frame"].clone()).unwrap();
        let acc = vm.handle_step(StepBody::Accept { rev: f4.rev }).unwrap();
        let acts: Vec<Action> = serde_json::from_value(acc["actions"].clone()).unwrap();
        assert!(
            matches!(&acts[0], Action::Submit { values } if values.get("s") == Some(&json!(false)))
        );
        drop(vm);

        let (mut vm_eff, rev_before, _) = setup_hidden_switch("sid-r4-heff", src_ctrl);
        let err = vm_eff
            .handle_step(StepBody::Source {
                attempt: 1,
                offset: 0,
                chunk: src_eff.to_owned(),
                eof: true,
            })
            .unwrap_err();
        assert_code(&err, "E_EDIT_CONFLICT");
        let snap = vm_eff.handle_step(StepBody::Snapshot {}).unwrap();
        let sf: Frame = serde_json::from_value(snap["frame"].clone()).unwrap();
        assert_eq!(sf.rev, rev_before);
        drop(vm_eff);
    }

    // P0-2: `hiddenUnused` (dead component ignored), `hiddenMoved` (parent change rejected during repair).
    {
        let src = r#"function App(){const [x,setX]=useState(true);const [y,setY]=useState(true);const [z,setZ]=useState(false);return <Panel title="P">{x||z?<Switch key="s" label="S" checked={x} onChange={setX}/>:null}<Button key="show" label="Show" onPress={()=>setZ(true)}/><Button key="submit" label="Go" onPress={()=>submit()}/></Panel>;}"#;
        let src_unused = r#"function Dead(props){const [x,setX]=useState(false);return <Switch key="s" label="Same" checked={x} onChange={setX}/>;}function App(){const [x,setX]=useState(true);const [y,setY]=useState(true);const [z,setZ]=useState(false);return <Panel title="P"><Button key="show" label="Show" onPress={()=>setZ(true)}/><Button key="submit" label="Go" onPress={()=>submit()}/></Panel>;}"#;
        let src_moved = r#"function App(){const [x,setX]=useState(true);const [y,setY]=useState(true);const [z,setZ]=useState(false);return <Panel title="P"><Column key="holder">{x||z?<Switch key="s" label="S" checked={x} onChange={setX}/>:null}</Column><Button key="show" label="Show" onPress={()=>setZ(true)}/><Button key="submit" label="Go" onPress={()=>submit()}/></Panel>;}"#;

        let (mut vm_u, rev_u, _) = setup_hidden_switch("sid-r4-unused", src);
        assert_code(
            &vm_u
                .handle_step(StepBody::Source {
                    attempt: 1,
                    offset: 0,
                    chunk: src_unused.to_owned(),
                    eof: true,
                })
                .unwrap_err(),
            "E_EDIT_CONFLICT",
        );
        assert_eq!(
            vm_u.handle_step(StepBody::Snapshot {}).unwrap()["frame"]["rev"],
            json!(rev_u)
        );
        drop(vm_u);

        let (mut vm_m, rev_m, _) = setup_hidden_switch("sid-r4-moved", src);
        assert_code(
            &vm_m
                .handle_step(StepBody::Source {
                    attempt: 1,
                    offset: 0,
                    chunk: src_moved.to_owned(),
                    eof: true,
                })
                .unwrap_err(),
            "E_EDIT_CONFLICT",
        );
        assert_eq!(
            vm_m.handle_step(StepBody::Snapshot {}).unwrap()["frame"]["rev"],
            json!(rev_m)
        );
        drop(vm_m);
    }

    // P0-2: `hiddenDomain` (`max={10}` -> `{10+10}`) rejected during repair vs `hiddenDomainControl` (submits 0).
    {
        let src_ok = r#"function App(){const [n,setN]=useState(1);const [z,setZ]=useState(false);return <Panel title="P">{n>0||z?<Slider key="s" label="S" value={n} min={0} max={10} step={1} onChange={setN}/>:null}<Button key="show" label="Show" onPress={()=>setZ(true)}/><Button key="submit" label="Go" onPress={()=>submit()}/></Panel>;}"#;
        let src_bad = src_ok.replace("max={10}", "max={10+10}");

        let setup_hidden_slider = |sid: &str| {
            let mut vm = IntelligentUiSandbox::new(
                sid.into(),
                "e".into(),
                vec![],
                Arc::new(AtomicBool::new(false)),
            )
            .unwrap();
            let o0 = vm
                .handle_step(StepBody::Source {
                    attempt: 0,
                    offset: 0,
                    chunk: src_ok.to_owned(),
                    eof: true,
                })
                .unwrap();
            let f0: Frame = serde_json::from_value(o0["frame"].clone()).unwrap();
            let t0 = apply_frame_tree(None, &f0);
            vm.handle_step(StepBody::Accept { rev: f0.rev }).unwrap();
            let sl = find_node(&t0, "s").unwrap().clone();
            let o1 = vm
                .handle_step(StepBody::Event {
                    rev: f0.rev,
                    event_seq: 1,
                    id: sl.id,
                    binding: sl.events["change"].as_str().unwrap().to_owned(),
                    name: EventName::Change,
                    value: Some(ScalarValue::Number(0.0)),
                })
                .unwrap();
            let f1: Frame = serde_json::from_value(o1["frame"].clone()).unwrap();
            let t1 = apply_frame_tree(Some(&t0), &f1);
            vm.handle_step(StepBody::Accept { rev: f1.rev }).unwrap();
            (vm, f1.rev, t1)
        };

        let (mut vm_bad, rev_b, _) = setup_hidden_slider("sid-r4-dombad");
        assert_code(
            &vm_bad
                .handle_step(StepBody::Source {
                    attempt: 1,
                    offset: 0,
                    chunk: src_bad,
                    eof: true,
                })
                .unwrap_err(),
            "E_EDIT_CONFLICT",
        );
        assert_eq!(
            vm_bad.handle_step(StepBody::Snapshot {}).unwrap()["frame"]["rev"],
            json!(rev_b)
        );
        drop(vm_bad);

        let (mut vm_ok, _, t1) = setup_hidden_slider("sid-r4-domok");
        let o2 = vm_ok
            .handle_step(StepBody::Source {
                attempt: 1,
                offset: 0,
                chunk: src_ok.to_owned(),
                eof: true,
            })
            .unwrap();
        let f2: Frame = serde_json::from_value(o2["frame"].clone()).unwrap();
        let t2 = apply_frame_tree(Some(&t1), &f2);
        vm_ok.handle_step(StepBody::Accept { rev: f2.rev }).unwrap();
        let show = find_node(&t2, "show").unwrap().clone();
        let o3 = vm_ok
            .handle_step(StepBody::Event {
                rev: f2.rev,
                event_seq: 2,
                id: show.id,
                binding: show.events["press"].as_str().unwrap().to_owned(),
                name: EventName::Press,
                value: None,
            })
            .unwrap();
        let f3: Frame = serde_json::from_value(o3["frame"].clone()).unwrap();
        let t3 = apply_frame_tree(Some(&t2), &f3);
        vm_ok.handle_step(StepBody::Accept { rev: f3.rev }).unwrap();
        let go = find_node(&t3, "submit").unwrap().clone();
        let o4 = vm_ok
            .handle_step(StepBody::Event {
                rev: f3.rev,
                event_seq: 3,
                id: go.id,
                binding: go.events["press"].as_str().unwrap().to_owned(),
                name: EventName::Press,
                value: None,
            })
            .unwrap();
        let f4: Frame = serde_json::from_value(o4["frame"].clone()).unwrap();
        let acc = vm_ok.handle_step(StepBody::Accept { rev: f4.rev }).unwrap();
        let acts: Vec<Action> = serde_json::from_value(acc["actions"].clone()).unwrap();
        assert!(
            matches!(&acts[0], Action::Submit { values } if values.get("s") == Some(&json!(0)))
        );
        drop(vm_ok);
    }

    // P1-1: `hiddenExprEOF` and `hiddenExpr` (`key={"s"}`).
    {
        let src = r#"function App(){const [x,setX]=useState(true);const [y,setY]=useState(true);const [z,setZ]=useState(false);return <Panel title="P">{x||z?<Switch key={"s"} label="S" checked={x} onChange={setX}/>:null}<Button key="show" label="Show" onPress={()=>setZ(true)}/><Button key="submit" label="Go" onPress={()=>submit()}/></Panel>;}"#;

        let mut vm_eof = IntelligentUiSandbox::new(
            "sid-r4-expreof".into(),
            "e".into(),
            vec![],
            Arc::new(AtomicBool::new(false)),
        )
        .unwrap();
        let o0 = vm_eof
            .handle_step(StepBody::Source {
                attempt: 0,
                offset: 0,
                chunk: src.to_owned(),
                eof: false,
            })
            .unwrap();
        let f0: Frame = serde_json::from_value(o0["frame"].clone()).unwrap();
        let t0 = apply_frame_tree(None, &f0);
        vm_eof
            .handle_step(StepBody::Accept { rev: f0.rev })
            .unwrap();
        let sw = find_node(&t0, "s").unwrap().clone();
        let o1 = vm_eof
            .handle_step(StepBody::Event {
                rev: f0.rev,
                event_seq: 1,
                id: sw.id,
                binding: sw.events["change"].as_str().unwrap().to_owned(),
                name: EventName::Change,
                value: Some(ScalarValue::Bool(false)),
            })
            .unwrap();
        let f1: Frame = serde_json::from_value(o1["frame"].clone()).unwrap();
        vm_eof
            .handle_step(StepBody::Accept { rev: f1.rev })
            .unwrap();
        let o2 = vm_eof
            .handle_step(StepBody::Source {
                attempt: 0,
                offset: src.len() as u32,
                chunk: String::new(),
                eof: true,
            })
            .unwrap();
        let f2: Frame = serde_json::from_value(o2["frame"].clone()).unwrap();
        assert!(f2.is_final);
        vm_eof
            .handle_step(StepBody::Accept { rev: f2.rev })
            .unwrap();
        drop(vm_eof);

        let (mut vm_rep, _, t1) = setup_hidden_switch("sid-r4-exprrep", src);
        let o2 = vm_rep
            .handle_step(StepBody::Source {
                attempt: 1,
                offset: 0,
                chunk: src.to_owned(),
                eof: true,
            })
            .unwrap();
        let f2: Frame = serde_json::from_value(o2["frame"].clone()).unwrap();
        let t2 = apply_frame_tree(Some(&t1), &f2);
        vm_rep
            .handle_step(StepBody::Accept { rev: f2.rev })
            .unwrap();
        let show = find_node(&t2, "show").unwrap().clone();
        let o3 = vm_rep
            .handle_step(StepBody::Event {
                rev: f2.rev,
                event_seq: 2,
                id: show.id,
                binding: show.events["press"].as_str().unwrap().to_owned(),
                name: EventName::Press,
                value: None,
            })
            .unwrap();
        let f3: Frame = serde_json::from_value(o3["frame"].clone()).unwrap();
        let t3 = apply_frame_tree(Some(&t2), &f3);
        vm_rep
            .handle_step(StepBody::Accept { rev: f3.rev })
            .unwrap();
        let go = find_node(&t3, "submit").unwrap().clone();
        let o4 = vm_rep
            .handle_step(StepBody::Event {
                rev: f3.rev,
                event_seq: 3,
                id: go.id,
                binding: go.events["press"].as_str().unwrap().to_owned(),
                name: EventName::Press,
                value: None,
            })
            .unwrap();
        let f4: Frame = serde_json::from_value(o4["frame"].clone()).unwrap();
        let acc = vm_rep
            .handle_step(StepBody::Accept { rev: f4.rev })
            .unwrap();
        let acts: Vec<Action> = serde_json::from_value(acc["actions"].clone()).unwrap();
        assert!(
            matches!(&acts[0], Action::Submit { values } if values.get("s") == Some(&json!(false)))
        );
        drop(vm_rep);
    }

    // P1-2: `keyMatch`, `buttonMatch`, `instances`, and `hooks` (no false component-root collision).
    {
        for (sid, src) in [
            (
                "sid-r4-km",
                r#"function Leaf(props){return <Text key={props.name}>{props.name}</Text>;}function App(){return <Panel title="P"><Leaf key="a" name="a"/></Panel>;}"#,
            ),
            (
                "sid-r4-bm",
                r#"function Leaf(props){const [n,setN]=useState(0);return <Button key="up" label="up" onPress={()=>setN(n+1)}/>;}function App(){return <Panel title="P"><Leaf key="up"/></Panel>;}"#,
            ),
            (
                "sid-r4-inst",
                r#"function Leaf(props){const [n0,setN0]=useState(0);return <Text key={props.name}>{props.name}</Text>;}function App(){return <Panel title="P"><List key="l"><Leaf key="k0" name="k0"/><Leaf key="k1" name="k1"/><Leaf key="k2" name="k2"/><Leaf key="k3" name="k3"/><Leaf key="k4" name="k4"/><Leaf key="k5" name="k5"/><Leaf key="k6" name="k6"/><Leaf key="k7" name="k7"/><Leaf key="k8" name="k8"/><Leaf key="k9" name="k9"/><Leaf key="k10" name="k10"/><Leaf key="k11" name="k11"/></List></Panel>;}"#,
            ),
        ] {
            let mut vm = IntelligentUiSandbox::new(
                sid.into(),
                "e".into(),
                vec![],
                Arc::new(AtomicBool::new(false)),
            )
            .unwrap();
            let res = vm
                .handle_step(StepBody::Source {
                    attempt: 0,
                    offset: 0,
                    chunk: src.to_owned(),
                    eof: true,
                })
                .unwrap();
            assert!(res.get("frame").is_some(), "{sid} must succeed");
            drop(vm);
        }

        let mut vm_hk = IntelligentUiSandbox::new(
            "sid-r4-hooks".into(),
            "e".into(),
            vec![],
            Arc::new(AtomicBool::new(false)),
        )
        .unwrap();
        let hk_src = r#"function Leaf(props){const [n0,setN0]=useState(0);const [n1,setN1]=useState(0);const [n2,setN2]=useState(0);const [n3,setN3]=useState(0);const [n4,setN4]=useState(0);const [n5,setN5]=useState(0);const [n6,setN6]=useState(0);return <Text key={props.name}>{props.name}</Text>;}function App(){return <Panel title="P"><List key="l"><Leaf key="k0" name="k0"/><Leaf key="k1" name="k1"/><Leaf key="k2" name="k2"/><Leaf key="k3" name="k3"/><Leaf key="k4" name="k4"/><Leaf key="k5" name="k5"/><Leaf key="k6" name="k6"/><Leaf key="k7" name="k7"/><Leaf key="k8" name="k8"/><Leaf key="k9" name="k9"/></List></Panel>;}"#;
        assert_code(
            &vm_hk
                .handle_step(StepBody::Source {
                    attempt: 0,
                    offset: 0,
                    chunk: hk_src.to_owned(),
                    eof: true,
                })
                .unwrap_err(),
            "E_LIMIT_EXCEEDED",
        );
        drop(vm_hk);
    }

    // P1-3: Inter-tag whitespace after `<Panel title="P">` before first leaf is strictly linear (no O(N^2) reparse).
    {
        for pad in [1000usize, 2000, 4000, 8000] {
            let mut comp = StreamingCompiler::new();
            let head = r#"function App(){return <Panel title="P">"#;
            let _ = comp.push(0, head, false).unwrap();
            let mut off = head.len() as u32;
            for _ in 0..pad {
                let st = comp.push(off, " ", false).unwrap();
                assert!(matches!(st, CompileStep::NeedMore));
                off += 1;
            }
            let tail = r#"<Text>ok</Text></Panel>;}"#;
            let final_step = comp.push(off, tail, true).unwrap();
            assert!(matches!(final_step, CompileStep::Candidate(_)));
            assert!(
                comp.parse_calls() <= 3,
                "pad={pad}: expected <= 3 parse calls, got {}",
                comp.parse_calls()
            );
            let total = head.len() + pad + tail.len();
            assert!(
                comp.parsed_bytes_total() <= total * 3,
                "pad={pad}: parsed_bytes_total={} must stay linear relative to total={total}",
                comp.parsed_bytes_total()
            );
        }
    }

    // P1-4: 100 rounds of concurrent dual-host preemption preserve `peak <= 1` and `live_end == 0`.
    {
        for i in 0..100 {
            let ha = IntelligentUiHost::new();
            let ra: Value = serde_json::from_str(
                &ha.open(
                    json!({ "v": 1, "sid": format!("pre-a-{i}"), "attempt": 0, "allow": [] })
                        .to_string(),
                )
                .unwrap(),
            )
            .unwrap();
            let hb = IntelligentUiHost::new();
            let rb: Value = serde_json::from_str(
                &hb.open(
                    json!({ "v": 1, "sid": format!("pre-b-{i}"), "attempt": 0, "allow": [] })
                        .to_string(),
                )
                .unwrap(),
            )
            .unwrap();
            let _ = ha.close(
                format!("pre-a-{i}"),
                ra["epoch"].as_str().unwrap().into(),
                "stale".into(),
            );
            drop(ha);
            hb.close(
                format!("pre-b-{i}"),
                rb["epoch"].as_str().unwrap().into(),
                "done".into(),
            )
            .unwrap();
        }
        test_wait_idle();
    }

    let (live, peak) = vm_metrics();
    assert_eq!(live, 0);
    assert!(peak <= 1);
}

#[test]
fn review_round5_all_findings() {
    let _guard = VM_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    reset_peak_vm_metric();

    // P0-1: `repaired`, `initial`, `otherParent`, `diffKey`, and `never`.
    {
        let src_base = r#"function App(){const [x,setX]=useState(true);const [y,setY]=useState(true);const [z,setZ]=useState(false);return <Panel title="P">{x||z?<Switch key="s" label="S" checked={x} onChange={setX}/>:null}<Button key="show" label="Show" onPress={()=>setZ(true)}/><Button key="submit" label="Go" onPress={()=>submit()}/></Panel>;}"#;
        let src_repaired = r#"function App(){const [x,setX]=useState(true);const [y,setY]=useState(true);const [z,setZ]=useState(false);return <Panel title="P">{x?<Switch key="s" label="S" checked={x} onChange={setX}/>:null}{!x?<Column key="other"><Switch key={"s"} label="S" checked={y} onChange={setY}/></Column>:null}<Button key="show" label="Show" onPress={()=>setZ(true)}/><Button key="submit" label="Go" onPress={()=>submit()}/></Panel>;}"#;
        let src_other_parent = r#"function App(){const [x,setX]=useState(true);const [y,setY]=useState(true);const [z,setZ]=useState(false);return <Panel title="P">{false?<Switch key="s" label="S" checked={x} onChange={setX}/>:null}{z?<Column key="other"><Switch key={"s"} label="S" checked={y} onChange={setY}/></Column>:null}<Button key="show" label="Show" onPress={()=>setZ(true)}/><Button key="submit" label="Go" onPress={()=>submit()}/></Panel>;}"#;
        let src_diff_key = r#"function App(){const [x,setX]=useState(true);const [y,setY]=useState(true);const [z,setZ]=useState(false);return <Panel title="P">{x?<Switch key="s" label="S" checked={x} onChange={setX}/>:null}{z?<Column key="other"><Switch key={z?"s":"r"} label="S" checked={y} onChange={setY}/></Column>:null}<Button key="show" label="Show" onPress={()=>setZ(true)}/><Button key="submit" label="Go" onPress={()=>submit()}/></Panel>;}"#;
        let src_never = r#"function App(){const [x,setX]=useState(true);const [y,setY]=useState(true);const [z,setZ]=useState(false);return <Panel title="P">{false?<Switch key="s" label="S" checked={x} onChange={setX}/>:null}<Button key="show" label="Show" onPress={()=>setZ(true)}/><Button key="submit" label="Go" onPress={()=>submit()}/></Panel>;}"#;

        // `initial`: duplicate input key across literal and `{"s"}` rejected statically.
        let mut vm_init = IntelligentUiSandbox::new(
            "sid-r5-init".into(),
            "e".into(),
            vec![],
            Arc::new(AtomicBool::new(false)),
        )
        .unwrap();
        assert_code(
            &vm_init
                .handle_step(StepBody::Source {
                    attempt: 0,
                    offset: 0,
                    chunk: src_repaired.to_owned(),
                    eof: true,
                })
                .unwrap_err(),
            "E_DUPLICATE_KEY",
        );
        drop(vm_init);

        // `repaired`, `otherParent`, `never`: rejected during repair while preserving snapshot rev=2.
        for (sid, bad_repair, expected) in [
            ("sid-r5-rep", src_repaired, "E_DUPLICATE_KEY"),
            ("sid-r5-op", src_other_parent, "E_DUPLICATE_KEY"),
            ("sid-r5-never", src_never, "E_EDIT_CONFLICT"),
        ] {
            let mut vm = IntelligentUiSandbox::new(
                sid.into(),
                "e".into(),
                vec![],
                Arc::new(AtomicBool::new(false)),
            )
            .unwrap();
            let o0 = vm
                .handle_step(StepBody::Source {
                    attempt: 0,
                    offset: 0,
                    chunk: src_base.to_owned(),
                    eof: true,
                })
                .unwrap();
            let f0: Frame = serde_json::from_value(o0["frame"].clone()).unwrap();
            let t0 = apply_frame_tree(None, &f0);
            vm.handle_step(StepBody::Accept { rev: f0.rev }).unwrap();
            let sw = find_node(&t0, "s").unwrap().clone();
            let o1 = vm
                .handle_step(StepBody::Event {
                    rev: f0.rev,
                    event_seq: 1,
                    id: sw.id,
                    binding: sw.events["change"].as_str().unwrap().to_owned(),
                    name: EventName::Change,
                    value: Some(ScalarValue::Bool(false)),
                })
                .unwrap();
            let f1: Frame = serde_json::from_value(o1["frame"].clone()).unwrap();
            vm.handle_step(StepBody::Accept { rev: f1.rev }).unwrap();
            assert_code(
                &vm.handle_step(StepBody::Source {
                    attempt: 1,
                    offset: 0,
                    chunk: bad_repair.to_owned(),
                    eof: true,
                })
                .unwrap_err(),
                expected,
            );
            assert_eq!(
                vm.handle_step(StepBody::Snapshot {}).unwrap()["frame"]["rev"],
                json!(f1.rev)
            );
            drop(vm);
        }

        // `diffKey`: dynamic key `z ? "s" : "r"` passes static check, but MUST be rejected
        // with E_EDIT_CONFLICT when `Show` reveals `"s"` under another parent!
        {
            let mut vm = IntelligentUiSandbox::new(
                "sid-r5-diff".into(),
                "e".into(),
                vec![],
                Arc::new(AtomicBool::new(false)),
            )
            .unwrap();
            let o0 = vm
                .handle_step(StepBody::Source {
                    attempt: 0,
                    offset: 0,
                    chunk: src_base.to_owned(),
                    eof: true,
                })
                .unwrap();
            let f0: Frame = serde_json::from_value(o0["frame"].clone()).unwrap();
            let t0 = apply_frame_tree(None, &f0);
            vm.handle_step(StepBody::Accept { rev: f0.rev }).unwrap();
            let sw = find_node(&t0, "s").unwrap().clone();
            let o1 = vm
                .handle_step(StepBody::Event {
                    rev: f0.rev,
                    event_seq: 1,
                    id: sw.id,
                    binding: sw.events["change"].as_str().unwrap().to_owned(),
                    name: EventName::Change,
                    value: Some(ScalarValue::Bool(false)),
                })
                .unwrap();
            let f1: Frame = serde_json::from_value(o1["frame"].clone()).unwrap();
            let _t1 = apply_frame_tree(Some(&t0), &f1);
            vm.handle_step(StepBody::Accept { rev: f1.rev }).unwrap();
            let err = vm
                .handle_step(StepBody::Source {
                    attempt: 1,
                    offset: 0,
                    chunk: src_diff_key.to_owned(),
                    eof: true,
                })
                .unwrap_err();
            // Round 7 P0-2: changing hidden edited input's guard (`x||z` -> `x`) now fails closed
            // immediately during repair while preserving snapshot rev=2.
            assert_code(&err, "E_EDIT_CONFLICT");
            assert_eq!(
                vm.handle_step(StepBody::Snapshot {}).unwrap()["frame"]["rev"],
                json!(f1.rev)
            );
            drop(vm);
        }

        // Runtime cross-parent dynamic-key check: keeping guard `x||z` passes static repair,
        // then MUST be rejected with E_EDIT_CONFLICT when `Show` reveals `"s"` under another parent!
        let src_diff_key_same_guard = r#"function App(){const [x,setX]=useState(true);const [y,setY]=useState(true);const [z,setZ]=useState(false);return <Panel title="P">{x||z?<Switch key="s" label="S" checked={x} onChange={setX}/>:null}{z?<Column key="other"><Switch key={z?"s":"r"} label="S" checked={y} onChange={setY}/></Column>:null}<Button key="show" label="Show" onPress={()=>setZ(true)}/><Button key="submit" label="Go" onPress={()=>submit()}/></Panel>;}"#;
        {
            let mut vm = IntelligentUiSandbox::new(
                "sid-r5-diff-sg".into(),
                "e".into(),
                vec![],
                Arc::new(AtomicBool::new(false)),
            )
            .unwrap();
            let o0 = vm
                .handle_step(StepBody::Source {
                    attempt: 0,
                    offset: 0,
                    chunk: src_base.to_owned(),
                    eof: true,
                })
                .unwrap();
            let f0: Frame = serde_json::from_value(o0["frame"].clone()).unwrap();
            let t0 = apply_frame_tree(None, &f0);
            vm.handle_step(StepBody::Accept { rev: f0.rev }).unwrap();
            let sw = find_node(&t0, "s").unwrap().clone();
            let o1 = vm
                .handle_step(StepBody::Event {
                    rev: f0.rev,
                    event_seq: 1,
                    id: sw.id,
                    binding: sw.events["change"].as_str().unwrap().to_owned(),
                    name: EventName::Change,
                    value: Some(ScalarValue::Bool(false)),
                })
                .unwrap();
            let f1: Frame = serde_json::from_value(o1["frame"].clone()).unwrap();
            let t1 = apply_frame_tree(Some(&t0), &f1);
            vm.handle_step(StepBody::Accept { rev: f1.rev }).unwrap();
            let o2 = vm
                .handle_step(StepBody::Source {
                    attempt: 1,
                    offset: 0,
                    chunk: src_diff_key_same_guard.to_owned(),
                    eof: true,
                })
                .unwrap();
            let f2: Frame = serde_json::from_value(o2["frame"].clone()).unwrap();
            let t2 = apply_frame_tree(Some(&t1), &f2);
            vm.handle_step(StepBody::Accept { rev: f2.rev }).unwrap();
            let show = find_node(&t2, "show").unwrap().clone();
            assert_code(
                &vm.handle_step(StepBody::Event {
                    rev: f2.rev,
                    event_seq: 2,
                    id: show.id,
                    binding: show.events["press"].as_str().unwrap().to_owned(),
                    name: EventName::Press,
                    value: None,
                })
                .unwrap_err(),
                "E_INVALID_TREE",
            );
            assert_eq!(
                vm.handle_step(StepBody::Snapshot {}).unwrap()["frame"]["rev"],
                json!(f2.rev)
            );
            drop(vm);
        }
    }

    // P1-1: Unchanged constant/expression bounds and keys (`calc`, `const`, `concat`, `ternary`, `conststr`)
    // MUST succeed on empty EOF; changed domain (`10` -> `10+10`) MUST still be rejected.
    {
        for (sid, src) in [
            (
                "sid-r5-calc",
                r#"function App(){const [n,setN]=useState(1);const [z,setZ]=useState(false);const ten=10;return <Panel title="P">{n>0||z?<Slider key="s" label="S" value={n} min={0} max={5+5} step={1} onChange={setN}/>:null}<Button key="show" label="Show" onPress={()=>setZ(true)}/><Button key="submit" label="Go" onPress={()=>submit()}/></Panel>;}"#,
            ),
            (
                "sid-r5-const",
                r#"function App(){const [n,setN]=useState(1);const [z,setZ]=useState(false);const ten=10;return <Panel title="P">{n>0||z?<Slider key="s" label="S" value={n} min={0} max={ten} step={1} onChange={setN}/>:null}<Button key="show" label="Show" onPress={()=>setZ(true)}/><Button key="submit" label="Go" onPress={()=>submit()}/></Panel>;}"#,
            ),
        ] {
            let mut vm = IntelligentUiSandbox::new(
                sid.into(),
                "e".into(),
                vec![],
                Arc::new(AtomicBool::new(false)),
            )
            .unwrap();
            let o0 = vm
                .handle_step(StepBody::Source {
                    attempt: 0,
                    offset: 0,
                    chunk: src.to_owned(),
                    eof: false,
                })
                .unwrap();
            let f0: Frame = serde_json::from_value(o0["frame"].clone()).unwrap();
            let t0 = apply_frame_tree(None, &f0);
            vm.handle_step(StepBody::Accept { rev: f0.rev }).unwrap();
            let sl = find_node(&t0, "s").unwrap().clone();
            let o1 = vm
                .handle_step(StepBody::Event {
                    rev: f0.rev,
                    event_seq: 1,
                    id: sl.id,
                    binding: sl.events["change"].as_str().unwrap().to_owned(),
                    name: EventName::Change,
                    value: Some(ScalarValue::Number(0.0)),
                })
                .unwrap();
            let f1: Frame = serde_json::from_value(o1["frame"].clone()).unwrap();
            let t1 = apply_frame_tree(Some(&t0), &f1);
            vm.handle_step(StepBody::Accept { rev: f1.rev }).unwrap();
            let o2 = vm
                .handle_step(StepBody::Source {
                    attempt: 0,
                    offset: src.len() as u32,
                    chunk: String::new(),
                    eof: true,
                })
                .unwrap();
            let f2: Frame = serde_json::from_value(o2["frame"].clone()).unwrap();
            assert!(f2.is_final);
            let t2 = apply_frame_tree(Some(&t1), &f2);
            vm.handle_step(StepBody::Accept { rev: f2.rev }).unwrap();
            let show = find_node(&t2, "show").unwrap().clone();
            let o3 = vm
                .handle_step(StepBody::Event {
                    rev: f2.rev,
                    event_seq: 2,
                    id: show.id,
                    binding: show.events["press"].as_str().unwrap().to_owned(),
                    name: EventName::Press,
                    value: None,
                })
                .unwrap();
            let f3: Frame = serde_json::from_value(o3["frame"].clone()).unwrap();
            let t3 = apply_frame_tree(Some(&t2), &f3);
            vm.handle_step(StepBody::Accept { rev: f3.rev }).unwrap();
            let go = find_node(&t3, "submit").unwrap().clone();
            let o4 = vm
                .handle_step(StepBody::Event {
                    rev: f3.rev,
                    event_seq: 3,
                    id: go.id,
                    binding: go.events["press"].as_str().unwrap().to_owned(),
                    name: EventName::Press,
                    value: None,
                })
                .unwrap();
            let f4: Frame = serde_json::from_value(o4["frame"].clone()).unwrap();
            let acc = vm.handle_step(StepBody::Accept { rev: f4.rev }).unwrap();
            let acts: Vec<Action> = serde_json::from_value(acc["actions"].clone()).unwrap();
            assert!(
                matches!(&acts[0], Action::Submit { values } if values.get("s") == Some(&json!(0)))
            );
            drop(vm);
        }

        for (sid, src) in [
            (
                "sid-r5-concat",
                r#"function App(){const [x,setX]=useState(true);const [y,setY]=useState(true);const [z,setZ]=useState(false);const sk="s";return <Panel title="P">{x||z?<Switch key={"s"+""} label="S" checked={x} onChange={setX}/>:null}<Button key="show" label="Show" onPress={()=>setZ(true)}/><Button key="submit" label="Go" onPress={()=>submit()}/></Panel>;}"#,
            ),
            (
                "sid-r5-ternary",
                r#"function App(){const [x,setX]=useState(true);const [y,setY]=useState(true);const [z,setZ]=useState(false);const sk="s";return <Panel title="P">{x||z?<Switch key={y?"s":"s"} label="S" checked={x} onChange={setX}/>:null}<Button key="show" label="Show" onPress={()=>setZ(true)}/><Button key="submit" label="Go" onPress={()=>submit()}/></Panel>;}"#,
            ),
            (
                "sid-r5-conststr",
                r#"function App(){const [x,setX]=useState(true);const [y,setY]=useState(true);const [z,setZ]=useState(false);const sk="s";return <Panel title="P">{x||z?<Switch key={sk} label="S" checked={x} onChange={setX}/>:null}<Button key="show" label="Show" onPress={()=>setZ(true)}/><Button key="submit" label="Go" onPress={()=>submit()}/></Panel>;}"#,
            ),
        ] {
            let mut vm = IntelligentUiSandbox::new(
                sid.into(),
                "e".into(),
                vec![],
                Arc::new(AtomicBool::new(false)),
            )
            .unwrap();
            let o0 = vm
                .handle_step(StepBody::Source {
                    attempt: 0,
                    offset: 0,
                    chunk: src.to_owned(),
                    eof: false,
                })
                .unwrap();
            let f0: Frame = serde_json::from_value(o0["frame"].clone()).unwrap();
            let t0 = apply_frame_tree(None, &f0);
            vm.handle_step(StepBody::Accept { rev: f0.rev }).unwrap();
            let sw = find_node(&t0, "s").unwrap().clone();
            let o1 = vm
                .handle_step(StepBody::Event {
                    rev: f0.rev,
                    event_seq: 1,
                    id: sw.id,
                    binding: sw.events["change"].as_str().unwrap().to_owned(),
                    name: EventName::Change,
                    value: Some(ScalarValue::Bool(false)),
                })
                .unwrap();
            let f1: Frame = serde_json::from_value(o1["frame"].clone()).unwrap();
            vm.handle_step(StepBody::Accept { rev: f1.rev }).unwrap();
            let o2 = vm
                .handle_step(StepBody::Source {
                    attempt: 0,
                    offset: src.len() as u32,
                    chunk: String::new(),
                    eof: true,
                })
                .unwrap();
            let f2: Frame = serde_json::from_value(o2["frame"].clone()).unwrap();
            assert!(f2.is_final, "{sid} empty EOF must succeed");
            vm.handle_step(StepBody::Accept { rev: f2.rev }).unwrap();
            drop(vm);
        }
    }

    // P1-2: `autoFirst` and `autoLast` both succeed regardless of sibling order.
    {
        for (sid, src) in [
            (
                "sid-r5-af",
                r#"function Leaf(props){return <Text key={props.name}>{props.name}</Text>;}function App(){return <Panel title="P"><Text>hello</Text><Leaf key="a" name="Text_0"/></Panel>;}"#,
            ),
            (
                "sid-r5-al",
                r#"function Leaf(props){return <Text key={props.name}>{props.name}</Text>;}function App(){return <Panel title="P"><Leaf key="a" name="Text_0"/><Text>hello</Text></Panel>;}"#,
            ),
        ] {
            let mut vm = IntelligentUiSandbox::new(
                sid.into(),
                "e".into(),
                vec![],
                Arc::new(AtomicBool::new(false)),
            )
            .unwrap();
            let res = vm
                .handle_step(StepBody::Source {
                    attempt: 0,
                    offset: 0,
                    chunk: src.to_owned(),
                    eof: true,
                })
                .unwrap();
            let f: Frame = serde_json::from_value(res["frame"].clone()).unwrap();
            let t = apply_frame_tree(None, &f);
            assert_eq!(t.children.len(), 2);
            let explicit = t
                .children
                .iter()
                .find(|c| c.props.get("text") == Some(&json!("Text_0")))
                .unwrap();
            let auto = t
                .children
                .iter()
                .find(|c| c.props.get("text") == Some(&json!("hello")))
                .unwrap();
            assert_eq!(explicit.key, "Text_0");
            assert_eq!(auto.key, "Text_0_1");
            drop(vm);
        }
    }

    // P1-3: Byte-by-byte streaming of `<Text>{["a","a",...].length}</Text>` (250/500/1000/2000 items)
    // MUST stay O(1) parse calls / O(N) parsed_bytes_total.
    {
        let mut baseline_calls: Option<usize> = None;
        for n in [250usize, 500, 1000, 2000] {
            let mut arr = String::from("[");
            for i in 0..n {
                if i > 0 {
                    arr.push(',');
                }
                arr.push_str(r#""a""#);
            }
            arr.push(']');
            let src = format!(
                r#"function App(){{return <Panel title="P"><Text>{{{arr}.length}}</Text></Panel>;}}"#
            );
            let mut comp = StreamingCompiler::new();
            let mut off = 0u32;
            for (i, _) in src.char_indices() {
                let end = src[i..].chars().next().unwrap().len_utf8() + i;
                let _ = comp.push(off, &src[i..end], false).unwrap();
                off = end as u32;
            }
            let final_step = comp.push(off, "", true).unwrap();
            assert!(matches!(final_step, CompileStep::Candidate(_)));
            assert!(
                comp.parse_calls() <= 16,
                "n={n}: expected <= 16 constant parse calls, got {}",
                comp.parse_calls()
            );
            if let Some(expected_calls) = baseline_calls {
                assert_eq!(
                    comp.parse_calls(),
                    expected_calls,
                    "n={n}: parse calls must be independent of array length"
                );
            } else {
                baseline_calls = Some(comp.parse_calls());
            }
            assert!(
                comp.parsed_bytes_total() <= src.len() * 12,
                "n={n}: parsed_bytes_total={} must stay linear relative to len={}",
                comp.parsed_bytes_total(),
                src.len()
            );
        }
    }

    // Round 5 note: Two-thread barrier concurrent `open` verifying winner snapshot succeeds after loser close.
    {
        let sup = super::supervisor();
        for i in 0..100 {
            let barrier = Arc::new(std::sync::Barrier::new(2));
            let b2 = barrier.clone();
            let ha = Arc::new(IntelligentUiHost::new());
            let hb = Arc::new(IntelligentUiHost::new());
            let sid_a = format!("c-a-{i}");
            let sid_b = format!("c-b-{i}");
            let open_a = json!({ "v": 1, "sid": sid_a, "attempt": 0, "allow": [] }).to_string();
            let open_b = json!({ "v": 1, "sid": sid_b, "attempt": 0, "allow": [] }).to_string();
            let ha_ref = ha.clone();
            let t1 = std::thread::spawn(move || {
                b2.wait();
                let r: Value = serde_json::from_str(&ha_ref.open(open_a).unwrap()).unwrap();
                r["epoch"].as_str().unwrap().to_owned()
            });
            barrier.wait();
            let rb: Value = serde_json::from_str(&hb.open(open_b).unwrap()).unwrap();
            let ep_b = rb["epoch"].as_str().unwrap().to_owned();
            let ep_a = t1.join().unwrap();
            let (win_host, win_sid, win_ep, lose_host, lose_sid, lose_ep) = {
                let st = sup.inner.lock().unwrap();
                let active_ep = st.active.as_ref().map(|a| a.epoch.clone()).unwrap();
                if active_ep == ep_a {
                    (&ha, &sid_a, &ep_a, &hb, &sid_b, &ep_b)
                } else {
                    (&hb, &sid_b, &ep_b, &ha, &sid_a, &ep_a)
                }
            };
            lose_host
                .close(lose_sid.clone(), lose_ep.clone(), "loser".into())
                .unwrap();
            let snap_req = json!({
                "v": 1,
                "sid": win_sid,
                "epoch": win_ep,
                "kind": "snapshot",
            })
            .to_string();
            let parsed = parse_step(&snap_req).unwrap();
            let rx = {
                let mut st = sup.inner.lock().unwrap();
                let rx = super::Supervisor::enqueue_step_locked(
                    &mut st,
                    &win_host.owner,
                    snap_req.len(),
                    parsed,
                )
                .unwrap();
                sup.wake.notify_all();
                rx
            };
            let snap_ok = rx.blocking_recv().unwrap();
            assert!(
                snap_ok.is_ok(),
                "round {i}: winner snapshot must succeed after loser close, got {snap_ok:?}"
            );
            win_host
                .close(win_sid.clone(), win_ep.clone(), "done".into())
                .unwrap();
        }
        test_wait_idle();
    }

    let (live, peak) = vm_metrics();
    assert_eq!(live, 0);
    assert!(peak <= 1);
}

#[test]
fn review_round6_all_findings() {
    let _guard = VM_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    reset_peak_vm_metric();

    // P0-1: 14-layer exponential const string concatenation MUST NOT allocate unbounded strings
    // in host constant folding; unreferenced or overflowing consts stay safely bounded.
    {
        let mut src = String::from(r#"function App(){const s0="a";"#);
        for i in 1..=14 {
            src.push_str(&format!("const s{i}=s{}+s{};", i - 1, i - 1));
        }
        src.push_str(r#"return <Panel title="P"><Text>ok</Text></Panel>;}"#);
        let mut comp = StreamingCompiler::new();
        let step = comp.push(0, &src, true).unwrap();
        let CompileStep::Candidate(bundle) = step else {
            panic!("expected candidate bundle");
        };
        assert!(!bundle.provisional);

        // Even when referenced as a key, overflowing concat stays safely `None` without crashing.
        let mut src_ref =
            String::from(r#"function App(){const [x,setX]=useState(true);const s0="a";"#);
        for i in 1..=12 {
            src_ref.push_str(&format!("const s{i}=s{}+s{};", i - 1, i - 1));
        }
        src_ref.push_str(r#"return <Panel title="P"><Switch key={s12} label="S" checked={x} onChange={setX}/></Panel>;}"#);
        let mut comp_ref = StreamingCompiler::new();
        let step_ref = comp_ref.push(0, &src_ref, true).unwrap();
        let CompileStep::Candidate(b_ref) = step_ref else {
            panic!("expected candidate bundle");
        };
        assert!(
            b_ref.declared_inputs.iter().all(|d| d.key.is_none()),
            "exponentially concatenated key (>512 UTF-16) must stop before allocation and yield Unknown"
        );
    }

    // P0-2: `never2` (`x&&!x`), `neverB` (`x&&false`), `near` (`0.1+0.2===0.3`), `changed`
    // (`0.1+0.2===0.3?10:20`) ALL rejected at repair with snapshot preserved at rev=2;
    // `stable` (`0.1+0.2===0.3?20:10`) accepted and submits 0.
    {
        let sw_base = r#"function App(){const [x,setX]=useState(true);const [y,setY]=useState(true);const [z,setZ]=useState(false);return <Panel title="P">{x||z?<Switch key="s" label="S" checked={x} onChange={setX}/>:null}<Button key="show" label="Show" onPress={()=>setZ(true)}/><Button key="submit" label="Go" onPress={()=>submit()}/></Panel>;}"#;
        for (sid, cond) in [
            ("sid-r6-never2", "x&&!x"),
            ("sid-r6-neverb", "x&&false"),
            ("sid-r6-near", "0.1+0.2===0.3"),
        ] {
            let bad = sw_base.replace("x||z", cond);
            let mut vm = IntelligentUiSandbox::new(
                sid.into(),
                "e".into(),
                vec![],
                Arc::new(AtomicBool::new(false)),
            )
            .unwrap();
            let o0 = vm
                .handle_step(StepBody::Source {
                    attempt: 0,
                    offset: 0,
                    chunk: sw_base.to_owned(),
                    eof: true,
                })
                .unwrap();
            let f0: Frame = serde_json::from_value(o0["frame"].clone()).unwrap();
            let t0 = apply_frame_tree(None, &f0);
            vm.handle_step(StepBody::Accept { rev: f0.rev }).unwrap();
            let sw = find_node(&t0, "s").unwrap().clone();
            let o1 = vm
                .handle_step(StepBody::Event {
                    rev: f0.rev,
                    event_seq: 1,
                    id: sw.id,
                    binding: sw.events["change"].as_str().unwrap().to_owned(),
                    name: EventName::Change,
                    value: Some(ScalarValue::Bool(false)),
                })
                .unwrap();
            let f1: Frame = serde_json::from_value(o1["frame"].clone()).unwrap();
            vm.handle_step(StepBody::Accept { rev: f1.rev }).unwrap();
            assert_code(
                &vm.handle_step(StepBody::Source {
                    attempt: 1,
                    offset: 0,
                    chunk: bad,
                    eof: true,
                })
                .unwrap_err(),
                "E_EDIT_CONFLICT",
            );
            assert_eq!(
                vm.handle_step(StepBody::Snapshot {}).unwrap()["frame"]["rev"],
                json!(f1.rev)
            );
            drop(vm);
        }

        let sl_base = r#"function App(){const [n,setN]=useState(1);const [z,setZ]=useState(false);return <Panel title="P">{n>0||z?<Slider key="s" label="S" value={n} min={0} max={10} step={1} onChange={setN}/>:null}<Button key="show" label="Show" onPress={()=>setZ(true)}/><Button key="submit" label="Go" onPress={()=>submit()}/></Panel>;}"#;
        let sl_changed = sl_base.replace("max={10}", "max={0.1+0.2===0.3?10:20}");
        let sl_stable = sl_base.replace("max={10}", "max={0.1+0.2===0.3?20:10}");

        let mut vm_ch = IntelligentUiSandbox::new(
            "sid-r6-changed".into(),
            "e".into(),
            vec![],
            Arc::new(AtomicBool::new(false)),
        )
        .unwrap();
        let o0 = vm_ch
            .handle_step(StepBody::Source {
                attempt: 0,
                offset: 0,
                chunk: sl_base.to_owned(),
                eof: true,
            })
            .unwrap();
        let f0: Frame = serde_json::from_value(o0["frame"].clone()).unwrap();
        let t0 = apply_frame_tree(None, &f0);
        vm_ch.handle_step(StepBody::Accept { rev: f0.rev }).unwrap();
        let sl = find_node(&t0, "s").unwrap().clone();
        let o1 = vm_ch
            .handle_step(StepBody::Event {
                rev: f0.rev,
                event_seq: 1,
                id: sl.id,
                binding: sl.events["change"].as_str().unwrap().to_owned(),
                name: EventName::Change,
                value: Some(ScalarValue::Number(0.0)),
            })
            .unwrap();
        let f1: Frame = serde_json::from_value(o1["frame"].clone()).unwrap();
        vm_ch.handle_step(StepBody::Accept { rev: f1.rev }).unwrap();
        assert_code(
            &vm_ch
                .handle_step(StepBody::Source {
                    attempt: 1,
                    offset: 0,
                    chunk: sl_changed,
                    eof: true,
                })
                .unwrap_err(),
            "E_EDIT_CONFLICT",
        );
        assert_eq!(
            vm_ch.handle_step(StepBody::Snapshot {}).unwrap()["frame"]["rev"],
            json!(f1.rev)
        );
        drop(vm_ch);

        let mut vm_st = IntelligentUiSandbox::new(
            "sid-r6-stable".into(),
            "e".into(),
            vec![],
            Arc::new(AtomicBool::new(false)),
        )
        .unwrap();
        let o0 = vm_st
            .handle_step(StepBody::Source {
                attempt: 0,
                offset: 0,
                chunk: sl_base.to_owned(),
                eof: true,
            })
            .unwrap();
        let f0: Frame = serde_json::from_value(o0["frame"].clone()).unwrap();
        let t0 = apply_frame_tree(None, &f0);
        vm_st.handle_step(StepBody::Accept { rev: f0.rev }).unwrap();
        let sl = find_node(&t0, "s").unwrap().clone();
        let o1 = vm_st
            .handle_step(StepBody::Event {
                rev: f0.rev,
                event_seq: 1,
                id: sl.id,
                binding: sl.events["change"].as_str().unwrap().to_owned(),
                name: EventName::Change,
                value: Some(ScalarValue::Number(0.0)),
            })
            .unwrap();
        let f1: Frame = serde_json::from_value(o1["frame"].clone()).unwrap();
        let t1 = apply_frame_tree(Some(&t0), &f1);
        vm_st.handle_step(StepBody::Accept { rev: f1.rev }).unwrap();
        let o2 = vm_st
            .handle_step(StepBody::Source {
                attempt: 1,
                offset: 0,
                chunk: sl_stable,
                eof: true,
            })
            .unwrap();
        let f2: Frame = serde_json::from_value(o2["frame"].clone()).unwrap();
        let t2 = apply_frame_tree(Some(&t1), &f2);
        vm_st.handle_step(StepBody::Accept { rev: f2.rev }).unwrap();
        let show = find_node(&t2, "show").unwrap().clone();
        let o3 = vm_st
            .handle_step(StepBody::Event {
                rev: f2.rev,
                event_seq: 2,
                id: show.id,
                binding: show.events["press"].as_str().unwrap().to_owned(),
                name: EventName::Press,
                value: None,
            })
            .unwrap();
        let f3: Frame = serde_json::from_value(o3["frame"].clone()).unwrap();
        let t3 = apply_frame_tree(Some(&t2), &f3);
        vm_st.handle_step(StepBody::Accept { rev: f3.rev }).unwrap();
        let go = find_node(&t3, "submit").unwrap().clone();
        let o4 = vm_st
            .handle_step(StepBody::Event {
                rev: f3.rev,
                event_seq: 3,
                id: go.id,
                binding: go.events["press"].as_str().unwrap().to_owned(),
                name: EventName::Press,
                value: None,
            })
            .unwrap();
        let f4: Frame = serde_json::from_value(o4["frame"].clone()).unwrap();
        let acc = vm_st.handle_step(StepBody::Accept { rev: f4.rev }).unwrap();
        let acts: Vec<Action> = serde_json::from_value(acc["actions"].clone()).unwrap();
        assert!(
            matches!(&acts[0], Action::Submit { values } if values.get("s") == Some(&json!(0)))
        );
        drop(vm_st);
    }

    // P1-1: `func` (`max={min(10,20)}`), `memo` (`max={round(10)}`), and `sameKey` (`key={"s"+1}`)
    // succeed cleanly on empty EOF via canonical declaration fingerprinting.
    {
        for (sid, src) in [
            (
                "sid-r6-func",
                r#"function App(){const [n,setN]=useState(1);const [z,setZ]=useState(false);const ten=10;return <Panel title="P">{n>0||z?<Slider key="s" label="S" value={n} min={0} max={min(10,20)} step={1} onChange={setN}/>:null}<Button key="show" label="Show" onPress={()=>setZ(true)}/><Button key="submit" label="Go" onPress={()=>submit()}/></Panel>;}"#,
            ),
            (
                "sid-r6-memo",
                r#"function App(){const [n,setN]=useState(1);const [z,setZ]=useState(false);const ten=10;return <Panel title="P">{n>0||z?<Slider key="s" label="S" value={n} min={0} max={round(10)} step={1} onChange={setN}/>:null}<Button key="show" label="Show" onPress={()=>setZ(true)}/><Button key="submit" label="Go" onPress={()=>submit()}/></Panel>;}"#,
            ),
        ] {
            let mut vm = IntelligentUiSandbox::new(
                sid.into(),
                "e".into(),
                vec![],
                Arc::new(AtomicBool::new(false)),
            )
            .unwrap();
            let o0 = vm
                .handle_step(StepBody::Source {
                    attempt: 0,
                    offset: 0,
                    chunk: src.to_owned(),
                    eof: false,
                })
                .unwrap();
            let f0: Frame = serde_json::from_value(o0["frame"].clone()).unwrap();
            let t0 = apply_frame_tree(None, &f0);
            vm.handle_step(StepBody::Accept { rev: f0.rev }).unwrap();
            let sl = find_node(&t0, "s").unwrap().clone();
            let o1 = vm
                .handle_step(StepBody::Event {
                    rev: f0.rev,
                    event_seq: 1,
                    id: sl.id,
                    binding: sl.events["change"].as_str().unwrap().to_owned(),
                    name: EventName::Change,
                    value: Some(ScalarValue::Number(0.0)),
                })
                .unwrap();
            let f1: Frame = serde_json::from_value(o1["frame"].clone()).unwrap();
            vm.handle_step(StepBody::Accept { rev: f1.rev }).unwrap();
            let o2 = vm
                .handle_step(StepBody::Source {
                    attempt: 0,
                    offset: src.len() as u32,
                    chunk: String::new(),
                    eof: true,
                })
                .unwrap();
            let f2: Frame = serde_json::from_value(o2["frame"].clone()).unwrap();
            assert!(f2.is_final, "{sid} empty EOF must succeed");
            vm.handle_step(StepBody::Accept { rev: f2.rev }).unwrap();
            drop(vm);
        }

        let same_key_src = r#"function App(){const [x,setX]=useState(true);const [y,setY]=useState(true);const [z,setZ]=useState(false);return <Panel title="P">{x||z?<Switch key={"s"+1} label="S" checked={x} onChange={setX}/>:null}<Button key="show" label="Show" onPress={()=>setZ(true)}/><Button key="submit" label="Go" onPress={()=>submit()}/></Panel>;}"#;
        let mut vm_sk = IntelligentUiSandbox::new(
            "sid-r6-samekey".into(),
            "e".into(),
            vec![],
            Arc::new(AtomicBool::new(false)),
        )
        .unwrap();
        let o0 = vm_sk
            .handle_step(StepBody::Source {
                attempt: 0,
                offset: 0,
                chunk: same_key_src.to_owned(),
                eof: false,
            })
            .unwrap();
        let f0: Frame = serde_json::from_value(o0["frame"].clone()).unwrap();
        let t0 = apply_frame_tree(None, &f0);
        vm_sk.handle_step(StepBody::Accept { rev: f0.rev }).unwrap();
        let sw = find_node(&t0, "s1").unwrap().clone();
        let o1 = vm_sk
            .handle_step(StepBody::Event {
                rev: f0.rev,
                event_seq: 1,
                id: sw.id,
                binding: sw.events["change"].as_str().unwrap().to_owned(),
                name: EventName::Change,
                value: Some(ScalarValue::Bool(false)),
            })
            .unwrap();
        let f1: Frame = serde_json::from_value(o1["frame"].clone()).unwrap();
        vm_sk.handle_step(StepBody::Accept { rev: f1.rev }).unwrap();
        let o2 = vm_sk
            .handle_step(StepBody::Source {
                attempt: 0,
                offset: same_key_src.len() as u32,
                chunk: String::new(),
                eof: true,
            })
            .unwrap();
        let f2: Frame = serde_json::from_value(o2["frame"].clone()).unwrap();
        assert!(f2.is_final, "sameKey empty EOF must succeed");
        drop(vm_sk);
    }

    // P1-2: Adjacent interpolations inside unclosed `<Text>{"x"}{""}...</Text>` (250..2000)
    // MUST stay constant parse calls / linear parsed_bytes_total.
    {
        let mut baseline_calls: Option<usize> = None;
        for n in [250usize, 500, 1000, 2000] {
            let mut parts = String::from(r#"{"x"}"#);
            for _ in 0..n {
                parts.push_str(r#"{""}"#);
            }
            let src = format!(
                r#"function App(){{return <Panel title="P"><Text>{parts}</Text></Panel>;}}"#
            );
            let mut comp = StreamingCompiler::new();
            let mut off = 0u32;
            for (i, _) in src.char_indices() {
                let end = src[i..].chars().next().unwrap().len_utf8() + i;
                let _ = comp.push(off, &src[i..end], false).unwrap();
                off = end as u32;
            }
            let final_step = comp.push(off, "", true).unwrap();
            assert!(matches!(final_step, CompileStep::Candidate(_)));
            assert!(
                comp.parse_calls() <= 12,
                "parts={n}: expected <= 12 constant parse calls, got {}",
                comp.parse_calls()
            );
            if let Some(expected) = baseline_calls {
                assert_eq!(comp.parse_calls(), expected);
            } else {
                baseline_calls = Some(comp.parse_calls());
            }
            assert!(
                comp.parsed_bytes_total() <= src.len() * 12,
                "parts={n}: parsed_bytes_total={} must stay linear relative to len={}",
                comp.parsed_bytes_total(),
                src.len()
            );
        }
    }

    // P1-3: Definite forbidden syntax inside `{...}` MUST fail immediately across chunk splits
    // with exact same error code and (line, col) as one-shot compilation.
    {
        let head = r#"function App(){return <Panel title="P"><Text>ok</Text>"#;
        for tail in ["{'bad'", "{`bad`", "{/*bad*/"] {
            let full = format!("{head}{tail}");
            let mut c_one = StreamingCompiler::new();
            let e_one = c_one.push(0, &full, false).unwrap_err();
            assert_code(&e_one, "E_FORBIDDEN_SYNTAX");

            let mut c_two = StreamingCompiler::new();
            let _ = c_two.push(0, head, false).unwrap();
            let e_two = c_two.push(head.len() as u32, tail, false).unwrap_err();
            assert_eq!(e_two.code, e_one.code);
            assert_eq!(e_two.line, e_one.line);
            assert_eq!(e_two.column, e_one.column);
        }

        // Cross-chunk split right between `/` and `*`.
        let mut c_slash = StreamingCompiler::new();
        let _ = c_slash.push(0, head, false).unwrap();
        let _ = c_slash.push(head.len() as u32, "{/", false).unwrap();
        let e_slash = c_slash
            .push((head.len() + 2) as u32, "*bad*/", false)
            .unwrap_err();
        assert_code(&e_slash, "E_FORBIDDEN_SYNTAX");
    }

    let (live, peak) = vm_metrics();
    assert_eq!(live, 0);
    assert!(peak <= 1);
}

#[test]
fn review_round7_all_findings() {
    use super::compiler::const_eval_cache_stats_for_test;

    let _guard = VM_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    reset_peak_vm_metric();

    let new_sandbox = || {
        IntelligentUiSandbox::new(
            "sid-r7".into(),
            "e".into(),
            vec![],
            Arc::new(AtomicBool::new(false)),
        )
        .unwrap()
    };

    let find_node_id = |frame: &Value, key: &str| -> String {
        fn walk(n: &Value, key: &str) -> Option<String> {
            if n.get("key").and_then(Value::as_str) == Some(key) {
                return n.get("id").and_then(Value::as_str).map(str::to_owned);
            }
            if let Some(children) = n.get("children").and_then(Value::as_array) {
                for c in children {
                    if let Some(found) = walk(c, key) {
                        return Some(found);
                    }
                }
            }
            None
        }
        walk(&frame["root"], key)
            .or_else(|| {
                frame.get("ops").and_then(Value::as_array).and_then(|ops| {
                    ops.iter().find_map(|op| {
                        op.get("children")
                            .and_then(Value::as_array)
                            .and_then(|cs| cs.iter().find_map(|c| walk(c, key)))
                    })
                })
            })
            .unwrap_or_else(|| panic!("node id not found for key {key} in frame: {frame}"))
    };

    // P0-1: `memoKeyChanged` rejected at repair preserving rev=2; `memoKeySame` submits {"s1":false}.
    {
        let v1 = r#"function App(){const [x,setX]=useState(true);const [y,setY]=useState(true);const [z,setZ]=useState(false);const code=useMemo(()=>1,[]);return <Panel title="P">{x||z?<Switch key={"s"+code} label="S" checked={x} onChange={setX}/>:null}<Button key="show" label="Show" onPress={()=>setZ(true)}/><Button key="submit" label="Go" onPress={()=>submit()}/></Panel>;}"#;
        let v2 = r#"function App(){const [x,setX]=useState(true);const [y,setY]=useState(true);const [z,setZ]=useState(false);const code=useMemo(()=>2,[]);return <Panel title="P">{x||z?<Switch key={"s"+code} label="S" checked={x} onChange={setX}/>:null}<Button key="show" label="Show" onPress={()=>setZ(true)}/><Button key="submit" label="Go" onPress={()=>submit()}/></Panel>;}"#;

        let mut sb = new_sandbox();
        let r1 = sb
            .handle_step(StepBody::Source {
                attempt: 0,
                offset: 0,
                chunk: v1.to_owned(),
                eof: true,
            })
            .unwrap();
        let s1_id = find_node_id(&r1["frame"], "s1");
        sb.handle_step(StepBody::Accept { rev: 1 }).unwrap();
        sb.handle_step(StepBody::Event {
            rev: 1,
            event_seq: 1,
            id: s1_id.clone(),
            binding: format!("tok_{s1_id}_change"),
            name: EventName::Change,
            value: Some(ScalarValue::Bool(false)),
        })
        .unwrap();
        sb.handle_step(StepBody::Accept { rev: 2 }).unwrap();

        let err = sb
            .handle_step(StepBody::Source {
                attempt: 1,
                offset: 0,
                chunk: v2.to_owned(),
                eof: true,
            })
            .unwrap_err();
        assert_code(&err, "E_EDIT_CONFLICT");
        let snap = sb.handle_step(StepBody::Snapshot {}).unwrap();
        assert_eq!(snap["frame"]["rev"], 2);
        drop(sb);

        // Same `useMemo` succeeds and submits {"s1":false}.
        let mut sb_ok = new_sandbox();
        let r1 = sb_ok
            .handle_step(StepBody::Source {
                attempt: 0,
                offset: 0,
                chunk: v1.to_owned(),
                eof: true,
            })
            .unwrap();
        let s1_id = find_node_id(&r1["frame"], "s1");
        let show_id = find_node_id(&r1["frame"], "show");
        let submit_id = find_node_id(&r1["frame"], "submit");
        sb_ok.handle_step(StepBody::Accept { rev: 1 }).unwrap();
        sb_ok
            .handle_step(StepBody::Event {
                rev: 1,
                event_seq: 1,
                id: s1_id.clone(),
                binding: format!("tok_{s1_id}_change"),
                name: EventName::Change,
                value: Some(ScalarValue::Bool(false)),
            })
            .unwrap();
        sb_ok.handle_step(StepBody::Accept { rev: 2 }).unwrap();
        sb_ok
            .handle_step(StepBody::Source {
                attempt: 1,
                offset: 0,
                chunk: v1.to_owned(),
                eof: true,
            })
            .unwrap();
        sb_ok.handle_step(StepBody::Accept { rev: 3 }).unwrap();
        sb_ok
            .handle_step(StepBody::Event {
                rev: 3,
                event_seq: 2,
                id: show_id.clone(),
                binding: format!("tok_{show_id}_press"),
                name: EventName::Press,
                value: None,
            })
            .unwrap();
        sb_ok.handle_step(StepBody::Accept { rev: 4 }).unwrap();
        sb_ok
            .handle_step(StepBody::Event {
                rev: 4,
                event_seq: 3,
                id: submit_id.clone(),
                binding: format!("tok_{submit_id}_press"),
                name: EventName::Press,
                value: None,
            })
            .unwrap();
        let out = sb_ok.handle_step(StepBody::Accept { rev: 5 }).unwrap();
        assert_eq!(out["actions"][0]["values"], json!({ "s1": false }));
    }

    // P0-1: `memoChanged` rejected at repair preserving rev=2; `memoSame` submits {"s":0}.
    {
        let v1 = r#"function App(){const [n,setN]=useState(1);const [z,setZ]=useState(false);const limit=useMemo(()=>10,[]);return <Panel title="P">{n>0||z?<Slider key="s" label="S" value={n} min={0} max={limit} step={1} onChange={setN}/>:null}<Button key="show" label="Show" onPress={()=>setZ(true)}/><Button key="submit" label="Go" onPress={()=>submit()}/></Panel>;}"#;
        let v2 = r#"function App(){const [n,setN]=useState(1);const [z,setZ]=useState(false);const limit=useMemo(()=>20,[]);return <Panel title="P">{n>0||z?<Slider key="s" label="S" value={n} min={0} max={limit} step={1} onChange={setN}/>:null}<Button key="show" label="Show" onPress={()=>setZ(true)}/><Button key="submit" label="Go" onPress={()=>submit()}/></Panel>;}"#;

        let mut sb = new_sandbox();
        let r1 = sb
            .handle_step(StepBody::Source {
                attempt: 0,
                offset: 0,
                chunk: v1.to_owned(),
                eof: true,
            })
            .unwrap();
        let s_id = find_node_id(&r1["frame"], "s");
        sb.handle_step(StepBody::Accept { rev: 1 }).unwrap();
        sb.handle_step(StepBody::Event {
            rev: 1,
            event_seq: 1,
            id: s_id.clone(),
            binding: format!("tok_{s_id}_change"),
            name: EventName::Change,
            value: Some(ScalarValue::Number(0.0)),
        })
        .unwrap();
        sb.handle_step(StepBody::Accept { rev: 2 }).unwrap();

        let err = sb
            .handle_step(StepBody::Source {
                attempt: 1,
                offset: 0,
                chunk: v2.to_owned(),
                eof: true,
            })
            .unwrap_err();
        assert_code(&err, "E_EDIT_CONFLICT");
        let snap = sb.handle_step(StepBody::Snapshot {}).unwrap();
        assert_eq!(snap["frame"]["rev"], 2);
        drop(sb);

        let mut sb_ok = new_sandbox();
        let r1 = sb_ok
            .handle_step(StepBody::Source {
                attempt: 0,
                offset: 0,
                chunk: v1.to_owned(),
                eof: true,
            })
            .unwrap();
        let s_id = find_node_id(&r1["frame"], "s");
        let show_id = find_node_id(&r1["frame"], "show");
        let submit_id = find_node_id(&r1["frame"], "submit");
        sb_ok.handle_step(StepBody::Accept { rev: 1 }).unwrap();
        sb_ok
            .handle_step(StepBody::Event {
                rev: 1,
                event_seq: 1,
                id: s_id.clone(),
                binding: format!("tok_{s_id}_change"),
                name: EventName::Change,
                value: Some(ScalarValue::Number(0.0)),
            })
            .unwrap();
        sb_ok.handle_step(StepBody::Accept { rev: 2 }).unwrap();
        sb_ok
            .handle_step(StepBody::Source {
                attempt: 1,
                offset: 0,
                chunk: v1.to_owned(),
                eof: true,
            })
            .unwrap();
        sb_ok.handle_step(StepBody::Accept { rev: 3 }).unwrap();
        sb_ok
            .handle_step(StepBody::Event {
                rev: 3,
                event_seq: 2,
                id: show_id.clone(),
                binding: format!("tok_{show_id}_press"),
                name: EventName::Press,
                value: None,
            })
            .unwrap();
        sb_ok.handle_step(StepBody::Accept { rev: 4 }).unwrap();
        sb_ok
            .handle_step(StepBody::Event {
                rev: 4,
                event_seq: 3,
                id: submit_id.clone(),
                binding: format!("tok_{submit_id}_press"),
                name: EventName::Press,
                value: None,
            })
            .unwrap();
        let out = sb_ok.handle_step(StepBody::Accept { rev: 5 }).unwrap();
        assert_eq!(out["actions"][0]["values"], json!({ "s": 0 }));
    }

    // P0-2: `neverC`, `constGuard`, and `guardLost` fail closed at repair preserving rev=2.
    {
        let base = r#"function App(){const [x,setX]=useState(true);const [y,setY]=useState(true);const [z,setZ]=useState(false);return <Panel title="P">{x||z?<Switch key="s" label="S" checked={x} onChange={setX}/>:null}<Button key="show" label="Show" onPress={()=>setZ(true)}/><Button key="submit" label="Go" onPress={()=>submit()}/></Panel>;}"#;
        for guard_expr in ["x===true&&x===false", "min(1,2)>10", "x"] {
            let repaired = base.replace("x||z?", &format!("{guard_expr}?"));
            let mut sb = new_sandbox();
            let r1 = sb
                .handle_step(StepBody::Source {
                    attempt: 0,
                    offset: 0,
                    chunk: base.to_owned(),
                    eof: true,
                })
                .unwrap();
            let s_id = find_node_id(&r1["frame"], "s");
            sb.handle_step(StepBody::Accept { rev: 1 }).unwrap();
            sb.handle_step(StepBody::Event {
                rev: 1,
                event_seq: 1,
                id: s_id.clone(),
                binding: format!("tok_{s_id}_change"),
                name: EventName::Change,
                value: Some(ScalarValue::Bool(false)),
            })
            .unwrap();
            sb.handle_step(StepBody::Accept { rev: 2 }).unwrap();

            let err = sb
                .handle_step(StepBody::Source {
                    attempt: 1,
                    offset: 0,
                    chunk: repaired,
                    eof: true,
                })
                .unwrap_err();
            assert_code(&err, "E_EDIT_CONFLICT");
            let snap = sb.handle_step(StepBody::Snapshot {}).unwrap();
            assert_eq!(snap["frame"]["rev"], 2);
        }
    }

    // P1-1: `lateFunc` (control first mounted during event) survives unchanged empty EOF.
    {
        let src = r#"function App(){const [n,setN]=useState(1);const [z,setZ]=useState(false);return <Panel title="P"><Button key="show" label="Show" onPress={()=>setZ(true)}/>{n>0&&z?<Slider key="s" label="S" value={n} min={0} max={min(10,20)} step={1} onChange={setN}/>:null}</Panel>;}"#;
        let mut sb = new_sandbox();
        let r1 = sb
            .handle_step(StepBody::Source {
                attempt: 0,
                offset: 0,
                chunk: src.to_owned(),
                eof: false,
            })
            .unwrap();
        let show_id = find_node_id(&r1["frame"], "show");
        sb.handle_step(StepBody::Accept { rev: 1 }).unwrap();
        let r2 = sb
            .handle_step(StepBody::Event {
                rev: 1,
                event_seq: 1,
                id: show_id.clone(),
                binding: format!("tok_{show_id}_press"),
                name: EventName::Press,
                value: None,
            })
            .unwrap();
        let s_id = find_node_id(&r2["frame"], "s");
        sb.handle_step(StepBody::Accept { rev: 2 }).unwrap();
        sb.handle_step(StepBody::Event {
            rev: 2,
            event_seq: 2,
            id: s_id.clone(),
            binding: format!("tok_{s_id}_change"),
            name: EventName::Change,
            value: Some(ScalarValue::Number(0.0)),
        })
        .unwrap();
        sb.handle_step(StepBody::Accept { rev: 3 }).unwrap();
        let r4 = sb
            .handle_step(StepBody::Source {
                attempt: 0,
                offset: src.len() as u32,
                chunk: String::new(),
                eof: true,
            })
            .unwrap();
        assert_eq!(r4["frame"]["final"], true);
        sb.handle_step(StepBody::Accept { rev: 4 }).unwrap();
    }

    // P1-1: `parentExpr` (`<Column key={"holder"+1}>`) survives unchanged empty EOF and submits 0.
    {
        let src = r#"function App(){const [n,setN]=useState(1);const [z,setZ]=useState(false);const ten=10;return <Panel title="P"><Column key={"holder"+1}>{n>0||z?<Slider key="s" label="S" value={n} min={0} max={10} step={1} onChange={setN}/>:null}</Column><Button key="show" label="Show" onPress={()=>setZ(true)}/><Button key="submit" label="Go" onPress={()=>submit()}/></Panel>;}"#;
        let mut sb = new_sandbox();
        let r1 = sb
            .handle_step(StepBody::Source {
                attempt: 0,
                offset: 0,
                chunk: src.to_owned(),
                eof: false,
            })
            .unwrap();
        let s_id = find_node_id(&r1["frame"], "s");
        let show_id = find_node_id(&r1["frame"], "show");
        let submit_id = find_node_id(&r1["frame"], "submit");
        sb.handle_step(StepBody::Accept { rev: 1 }).unwrap();
        sb.handle_step(StepBody::Event {
            rev: 1,
            event_seq: 1,
            id: s_id.clone(),
            binding: format!("tok_{s_id}_change"),
            name: EventName::Change,
            value: Some(ScalarValue::Number(0.0)),
        })
        .unwrap();
        sb.handle_step(StepBody::Accept { rev: 2 }).unwrap();
        let r3 = sb
            .handle_step(StepBody::Source {
                attempt: 0,
                offset: src.len() as u32,
                chunk: String::new(),
                eof: true,
            })
            .unwrap();
        assert_eq!(r3["frame"]["final"], true);
        sb.handle_step(StepBody::Accept { rev: 3 }).unwrap();
        sb.handle_step(StepBody::Event {
            rev: 3,
            event_seq: 2,
            id: show_id.clone(),
            binding: format!("tok_{show_id}_press"),
            name: EventName::Press,
            value: None,
        })
        .unwrap();
        sb.handle_step(StepBody::Accept { rev: 4 }).unwrap();
        sb.handle_step(StepBody::Event {
            rev: 4,
            event_seq: 3,
            id: submit_id.clone(),
            binding: format!("tok_{submit_id}_press"),
            name: EventName::Press,
            value: None,
        })
        .unwrap();
        let out = sb.handle_step(StepBody::Accept { rev: 5 }).unwrap();
        assert_eq!(out["actions"][0]["values"], json!({ "s": 0 }));
    }

    // P1-2: Keyed `<Text key="a">` with 250..2000 adjacent interpolations stays O(1) parse calls / O(N) bytes.
    {
        let mut baseline_calls = None;
        for n in [250usize, 500, 1000, 2000] {
            let mut parts = String::from(r#"{"x"}"#);
            for _ in 0..n {
                parts.push_str(r#"{""}"#);
            }
            let src = format!(
                r#"function App(){{return <Panel title="P"><Text key="a">{parts}</Text></Panel>;}}"#
            );
            let mut comp = StreamingCompiler::new();
            let mut off = 0u32;
            for (i, _) in src.char_indices() {
                let end = src[i..].chars().next().unwrap().len_utf8() + i;
                let _ = comp.push(off, &src[i..end], false).unwrap();
                off = end as u32;
            }
            let final_step = comp.push(off, "", true).unwrap();
            assert!(matches!(final_step, CompileStep::Candidate(_)));
            assert!(
                comp.parse_calls() <= 12,
                "keyed parts={n}: expected <= 12 parse calls, got {}",
                comp.parse_calls()
            );
            if let Some(expected) = baseline_calls {
                assert_eq!(comp.parse_calls(), expected);
            } else {
                baseline_calls = Some(comp.parse_calls());
            }
            assert!(
                comp.parsed_bytes_total() <= src.len() * 12,
                "keyed parts={n}: parsed_bytes_total={} must stay linear relative to len={}",
                comp.parsed_bytes_total(),
                src.len()
            );
        }
    }

    // P1-3: Closed invalid interpolations inside an unclosed `<Text>` leaf match one-shot code & (line, col).
    {
        let head = r#"function App(){return <Panel title="P"><Text>ok</Text><Text>"#;
        for (tail, expected_code) in [
            ("{1+}", "E_EXPECTED_EXPR"),
            ("{@}", "E_UNEXPECTED_CHAR"),
            ("{test()}", "E_FORBIDDEN_SYNTAX"),
            ("{1.2.3}", "E_EXPECTED_IDENT"),
            ("{x=1}", "E_INCOMPLETE_EXPR"),
            (r#"{"\uZZZZ"}"#, "E_INVALID_ESCAPE"),
            ("{/*bad*/", "E_FORBIDDEN_SYNTAX"),
            ("{true?<Text>bad</Column>", "E_TAG_MISMATCH"),
        ] {
            let full = format!("{head}{tail}");
            let mut c_one = StreamingCompiler::new();
            let e_one = c_one.push(0, &full, false).unwrap_err();
            assert_code(&e_one, expected_code);

            let mut c_two = StreamingCompiler::new();
            let _ = c_two.push(0, head, false).unwrap();
            let e_two = c_two.push(head.len() as u32, tail, false).unwrap_err();
            assert_eq!(e_two.code, e_one.code, "tail={tail}");
            assert_eq!(e_two.line, e_one.line, "tail={tail}");
            assert_eq!(e_two.column, e_one.column, "tail={tail}");
        }
    }

    // Direct non-empty ConstEval cache budget assertion (exponential concat capped <= 512 UTF-16 & <= 4096B).
    {
        let mut decls = String::from(r#"const s0="a";"#);
        for i in 1..=14 {
            decls.push_str(&format!("const s{i}=s{p}+s{p};", p = i - 1));
        }
        let src =
            format!(r#"function App(){{{decls}return <Panel title="P"><Text>ok</Text></Panel>;}}"#);
        let (cache_len, max_utf16, total_bytes, resolved_9) =
            const_eval_cache_stats_for_test(&src, "s9").expect("parse failed");
        assert!(cache_len >= 10, "expected non-empty const eval cache");
        assert!(resolved_9, "s9 (512 bytes) should resolve");
        assert!(max_utf16 <= 512, "max_utf16={max_utf16} exceeded 512");
        assert!(
            total_bytes <= 4096,
            "total_bytes={total_bytes} exceeded 4096"
        );
        let (cache_len_14, max_utf16_14, total_bytes_14, resolved_14) =
            const_eval_cache_stats_for_test(&src, "s14").expect("parse failed");
        assert!(cache_len_14 >= 14);
        assert!(!resolved_14, "s14 must be capped as unknown");
        assert!(max_utf16_14 <= 512);
        assert!(total_bytes_14 <= 4096);
    }

    let (live, peak) = vm_metrics();
    assert_eq!(live, 0);
    assert!(peak <= 1);
}

#[test]
fn review_round8_all_findings() {
    let _guard = VM_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    reset_peak_vm_metric();

    let new_sandbox = || {
        IntelligentUiSandbox::new(
            "sid-r8".into(),
            "e".into(),
            vec![],
            Arc::new(AtomicBool::new(false)),
        )
        .unwrap()
    };

    let find_in_frame = |frame: &Value, key: &str, col_key: Option<&str>| -> Value {
        fn walk(n: &Value, key: &str, col_key: Option<&str>, in_col: bool) -> Option<Value> {
            let is_col = n.get("type").and_then(Value::as_str) == Some("Column");
            let cur_in_col = in_col || (is_col && n.get("key").and_then(Value::as_str) == col_key);
            if !is_col
                && n.get("key").and_then(Value::as_str) == Some(key)
                && (col_key.is_none() || cur_in_col)
            {
                return Some(n.clone());
            }
            if let Some(children) = n.get("children").and_then(Value::as_array) {
                for c in children {
                    if let Some(found) = walk(c, key, col_key, cur_in_col) {
                        return Some(found);
                    }
                }
            }
            None
        }
        walk(&frame["root"], key, col_key, false)
            .unwrap_or_else(|| panic!("node {key} (col={col_key:?}) not found in {frame}"))
    };

    // P0-1: `twins` (`change`, `unchanged`, `control`, `both`, and swapped sibling order).
    {
        let make_twins = |a_show: bool, b_show: bool, swap: bool| {
            let a = format!(r#"<Field key="a" name="first" show={{{a_show}}}/>"#);
            let b = format!(r#"<Field key="b" name="second" show={{{b_show}}}/>"#);
            let pair = if swap {
                format!("{b}{a}")
            } else {
                format!("{a}{b}")
            };
            format!(
                r#"function Field(props){{const [x,setX]=useState(true);const [z,setZ]=useState(false);return <Column key={{props.name}}>{{(x||z)&&props.show?<Switch key={{props.name}} label="S" checked={{x}} onChange={{setX}}/>:null}}<Button key="show" label="Show" onPress={{()=>setZ(true)}}/></Column>;}}function App(){{return <Panel title="P">{pair}<Button key="submit" label="Go" onPress={{()=>submit()}}/></Panel>;}}"#
            )
        };

        for swap in [false, true] {
            // `change`: changing second instance show true -> false MUST fail at repair, rev=2.
            let mut sb = new_sandbox();
            let v1 = make_twins(false, true, swap);
            let v2 = make_twins(false, false, swap);
            let r1 = sb
                .handle_step(StepBody::Source {
                    attempt: 0,
                    offset: 0,
                    chunk: v1.clone(),
                    eof: true,
                })
                .unwrap();
            let f1: Frame = serde_json::from_value(r1["frame"].clone()).unwrap();
            let t1 = apply_frame_tree(None, &f1);
            sb.handle_step(StepBody::Accept { rev: 1 }).unwrap();
            let s_id = find_in_frame(&r1["frame"], "second", Some("second"))["id"]
                .as_str()
                .unwrap()
                .to_owned();
            let _ = t1;
            sb.handle_step(StepBody::Event {
                rev: 1,
                event_seq: 1,
                id: s_id.clone(),
                binding: format!("tok_{s_id}_change"),
                name: EventName::Change,
                value: Some(ScalarValue::Bool(false)),
            })
            .unwrap();
            sb.handle_step(StepBody::Accept { rev: 2 }).unwrap();
            let err = sb
                .handle_step(StepBody::Source {
                    attempt: 1,
                    offset: 0,
                    chunk: v2,
                    eof: true,
                })
                .unwrap_err();
            assert_code(&err, "E_EDIT_CONFLICT");
            assert_eq!(
                sb.handle_step(StepBody::Snapshot {}).unwrap()["frame"]["rev"],
                2
            );
            drop(sb);

            // `unchanged`: identical repair succeeds, Show re-mounts `second`, submit {"second":false}.
            let mut sb_ok = new_sandbox();
            let r1 = sb_ok
                .handle_step(StepBody::Source {
                    attempt: 0,
                    offset: 0,
                    chunk: v1.clone(),
                    eof: true,
                })
                .unwrap();
            let s_id = find_in_frame(&r1["frame"], "second", Some("second"))["id"]
                .as_str()
                .unwrap()
                .to_owned();
            let show_id = find_in_frame(&r1["frame"], "show", Some("second"))["id"]
                .as_str()
                .unwrap()
                .to_owned();
            let submit_id = find_in_frame(&r1["frame"], "submit", None)["id"]
                .as_str()
                .unwrap()
                .to_owned();
            sb_ok.handle_step(StepBody::Accept { rev: 1 }).unwrap();
            sb_ok
                .handle_step(StepBody::Event {
                    rev: 1,
                    event_seq: 1,
                    id: s_id.clone(),
                    binding: format!("tok_{s_id}_change"),
                    name: EventName::Change,
                    value: Some(ScalarValue::Bool(false)),
                })
                .unwrap();
            sb_ok.handle_step(StepBody::Accept { rev: 2 }).unwrap();
            sb_ok
                .handle_step(StepBody::Source {
                    attempt: 1,
                    offset: 0,
                    chunk: v1,
                    eof: true,
                })
                .unwrap();
            sb_ok.handle_step(StepBody::Accept { rev: 3 }).unwrap();
            sb_ok
                .handle_step(StepBody::Event {
                    rev: 3,
                    event_seq: 2,
                    id: show_id.clone(),
                    binding: format!("tok_{show_id}_press"),
                    name: EventName::Press,
                    value: None,
                })
                .unwrap();
            sb_ok.handle_step(StepBody::Accept { rev: 4 }).unwrap();
            sb_ok
                .handle_step(StepBody::Event {
                    rev: 4,
                    event_seq: 3,
                    id: submit_id.clone(),
                    binding: format!("tok_{submit_id}_press"),
                    name: EventName::Press,
                    value: None,
                })
                .unwrap();
            let out = sb_ok.handle_step(StepBody::Accept { rev: 5 }).unwrap();
            assert_eq!(out["actions"][0]["values"], json!({ "second": false }));
            drop(sb_ok);
        }

        // `control` (a=true, b=true -> b=false rejected) & `both` (a=true, b=true unchanged accepted).
        let mut sb_c = new_sandbox();
        let both_src = make_twins(true, true, false);
        let r1 = sb_c
            .handle_step(StepBody::Source {
                attempt: 0,
                offset: 0,
                chunk: both_src.clone(),
                eof: true,
            })
            .unwrap();
        let s_id = find_in_frame(&r1["frame"], "second", Some("second"))["id"]
            .as_str()
            .unwrap()
            .to_owned();
        sb_c.handle_step(StepBody::Accept { rev: 1 }).unwrap();
        sb_c.handle_step(StepBody::Event {
            rev: 1,
            event_seq: 1,
            id: s_id.clone(),
            binding: format!("tok_{s_id}_change"),
            name: EventName::Change,
            value: Some(ScalarValue::Bool(false)),
        })
        .unwrap();
        sb_c.handle_step(StepBody::Accept { rev: 2 }).unwrap();
        let err = sb_c
            .handle_step(StepBody::Source {
                attempt: 1,
                offset: 0,
                chunk: make_twins(true, false, false),
                eof: true,
            })
            .unwrap_err();
        assert_code(&err, "E_EDIT_CONFLICT");
        assert_eq!(
            sb_c.handle_step(StepBody::Snapshot {}).unwrap()["frame"]["rev"],
            2
        );
        drop(sb_c);

        let mut sb_b = new_sandbox();
        let r1 = sb_b
            .handle_step(StepBody::Source {
                attempt: 0,
                offset: 0,
                chunk: both_src.clone(),
                eof: true,
            })
            .unwrap();
        let s_id = find_in_frame(&r1["frame"], "second", Some("second"))["id"]
            .as_str()
            .unwrap()
            .to_owned();
        sb_b.handle_step(StepBody::Accept { rev: 1 }).unwrap();
        sb_b.handle_step(StepBody::Event {
            rev: 1,
            event_seq: 1,
            id: s_id.clone(),
            binding: format!("tok_{s_id}_change"),
            name: EventName::Change,
            value: Some(ScalarValue::Bool(false)),
        })
        .unwrap();
        sb_b.handle_step(StepBody::Accept { rev: 2 }).unwrap();
        let r3 = sb_b
            .handle_step(StepBody::Source {
                attempt: 1,
                offset: 0,
                chunk: both_src,
                eof: true,
            })
            .unwrap();
        assert_eq!(r3["frame"]["rev"], 3);
        sb_b.handle_step(StepBody::Accept { rev: 3 }).unwrap();
        drop(sb_b);
    }

    // P0-1: `props0` and `props1` (second instance with `show={1===1}` empty EOF succeeds).
    {
        let src = r#"function Field(props){const [x,setX]=useState(true);return <Column key={props.name}>{x&&props.show?<Switch key={props.name} label="S" checked={x} onChange={setX}/>:null}<Text>ok</Text></Column>;}function App(){return <Panel title="P"><Field key="a" name="first" show={true}/><Field key="b" name="second" show={1===1}/></Panel>;}"#;
        for target_key in ["first", "second"] {
            let mut sb = new_sandbox();
            let r1 = sb
                .handle_step(StepBody::Source {
                    attempt: 0,
                    offset: 0,
                    chunk: src.to_owned(),
                    eof: false,
                })
                .unwrap();
            let id = find_in_frame(&r1["frame"], target_key, Some(target_key))["id"]
                .as_str()
                .unwrap()
                .to_owned();
            sb.handle_step(StepBody::Accept { rev: 1 }).unwrap();
            sb.handle_step(StepBody::Event {
                rev: 1,
                event_seq: 1,
                id: id.clone(),
                binding: format!("tok_{id}_change"),
                name: EventName::Change,
                value: Some(ScalarValue::Bool(false)),
            })
            .unwrap();
            sb.handle_step(StepBody::Accept { rev: 2 }).unwrap();
            let r3 = sb
                .handle_step(StepBody::Source {
                    attempt: 0,
                    offset: src.len() as u32,
                    chunk: String::new(),
                    eof: true,
                })
                .unwrap();
            assert_eq!(r3["frame"]["final"], true, "props target={target_key}");
            sb.handle_step(StepBody::Accept { rev: 3 }).unwrap();
            drop(sb);
        }
    }

    // P0-2: `parentChanged` rejected at repair preserving rev=2; `parentSame` submits {"s":0}.
    {
        let make = |v: u8| {
            format!(
                r#"function App(){{const [n,setN]=useState(1);const [z,setZ]=useState(false);const code=useMemo(()=> {v},[]);return <Panel title="P"><Column key={{"holder"+code}}>{{n>0||z?<Slider key="s" label="S" value={{n}} min={{0}} max={{10}} step={{1}} onChange={{setN}}/>:null}}</Column><Button key="show" label="Show" onPress={{()=>setZ(true)}}/><Button key="submit" label="Go" onPress={{()=>submit()}}/></Panel>;}}"#
            )
        };
        let v1 = make(1);
        let v2 = make(2);

        let mut sb = new_sandbox();
        let r1 = sb
            .handle_step(StepBody::Source {
                attempt: 0,
                offset: 0,
                chunk: v1.clone(),
                eof: true,
            })
            .unwrap();
        let s_id = find_in_frame(&r1["frame"], "s", None)["id"]
            .as_str()
            .unwrap()
            .to_owned();
        sb.handle_step(StepBody::Accept { rev: 1 }).unwrap();
        sb.handle_step(StepBody::Event {
            rev: 1,
            event_seq: 1,
            id: s_id.clone(),
            binding: format!("tok_{s_id}_change"),
            name: EventName::Change,
            value: Some(ScalarValue::Number(0.0)),
        })
        .unwrap();
        sb.handle_step(StepBody::Accept { rev: 2 }).unwrap();
        let err = sb
            .handle_step(StepBody::Source {
                attempt: 1,
                offset: 0,
                chunk: v2,
                eof: true,
            })
            .unwrap_err();
        assert_code(&err, "E_EDIT_CONFLICT");
        assert_eq!(
            sb.handle_step(StepBody::Snapshot {}).unwrap()["frame"]["rev"],
            2
        );
        drop(sb);

        let mut sb_ok = new_sandbox();
        let r1 = sb_ok
            .handle_step(StepBody::Source {
                attempt: 0,
                offset: 0,
                chunk: v1.clone(),
                eof: true,
            })
            .unwrap();
        let s_id = find_in_frame(&r1["frame"], "s", None)["id"]
            .as_str()
            .unwrap()
            .to_owned();
        let show_id = find_in_frame(&r1["frame"], "show", None)["id"]
            .as_str()
            .unwrap()
            .to_owned();
        let submit_id = find_in_frame(&r1["frame"], "submit", None)["id"]
            .as_str()
            .unwrap()
            .to_owned();
        sb_ok.handle_step(StepBody::Accept { rev: 1 }).unwrap();
        sb_ok
            .handle_step(StepBody::Event {
                rev: 1,
                event_seq: 1,
                id: s_id.clone(),
                binding: format!("tok_{s_id}_change"),
                name: EventName::Change,
                value: Some(ScalarValue::Number(0.0)),
            })
            .unwrap();
        sb_ok.handle_step(StepBody::Accept { rev: 2 }).unwrap();
        sb_ok
            .handle_step(StepBody::Source {
                attempt: 1,
                offset: 0,
                chunk: v1,
                eof: true,
            })
            .unwrap();
        sb_ok.handle_step(StepBody::Accept { rev: 3 }).unwrap();
        sb_ok
            .handle_step(StepBody::Event {
                rev: 3,
                event_seq: 2,
                id: show_id.clone(),
                binding: format!("tok_{show_id}_press"),
                name: EventName::Press,
                value: None,
            })
            .unwrap();
        sb_ok.handle_step(StepBody::Accept { rev: 4 }).unwrap();
        sb_ok
            .handle_step(StepBody::Event {
                rev: 4,
                event_seq: 3,
                id: submit_id.clone(),
                binding: format!("tok_{submit_id}_press"),
                name: EventName::Press,
                value: None,
            })
            .unwrap();
        let out = sb_ok.handle_step(StepBody::Accept { rev: 5 }).unwrap();
        assert_eq!(out["actions"][0]["values"], json!({ "s": 0 }));
        drop(sb_ok);
    }

    // P0-2: `changedBound` / `sameBound` and `changedVis` / `sameVis`.
    {
        let b1 = r#"function App(){const [n,setN]=useState(1);const [z,setZ]=useState(false);const [limit,setLimit]=useState(10);return <Panel title="P">{n>0||z?<Slider key="s" label="S" value={n} min={0} max={limit} step={1} onChange={setN}/>:null}<Button key="show" label="Show" onPress={()=>setZ(true)}/><Button key="submit" label="Go" onPress={()=>submit()}/></Panel>;}"#;
        let b_bad = r#"function App(){const [n,setN]=useState(1);const [z,setZ]=useState(false);const [limit,setLimit]=useState(10);useEffect(()=>{setLimit(20);},[]);return <Panel title="P">{n>0||z?<Slider key="s" label="S" value={n} min={0} max={limit} step={1} onChange={setN}/>:null}<Button key="show" label="Show" onPress={()=>setZ(true)}/><Button key="submit" label="Go" onPress={()=>submit()}/></Panel>;}"#;
        let b_same = r#"function App(){const [n,setN]=useState(1);const [z,setZ]=useState(false);const [limit,setLimit]=useState(10);useEffect(()=>{setLimit(10);},[]);return <Panel title="P">{n>0||z?<Slider key="s" label="S" value={n} min={0} max={limit} step={1} onChange={setN}/>:null}<Button key="show" label="Show" onPress={()=>setZ(true)}/><Button key="submit" label="Go" onPress={()=>submit()}/></Panel>;}"#;

        let mut sb = new_sandbox();
        let r1 = sb
            .handle_step(StepBody::Source {
                attempt: 0,
                offset: 0,
                chunk: b1.to_owned(),
                eof: true,
            })
            .unwrap();
        let s_id = find_in_frame(&r1["frame"], "s", None)["id"]
            .as_str()
            .unwrap()
            .to_owned();
        sb.handle_step(StepBody::Accept { rev: 1 }).unwrap();
        sb.handle_step(StepBody::Event {
            rev: 1,
            event_seq: 1,
            id: s_id.clone(),
            binding: format!("tok_{s_id}_change"),
            name: EventName::Change,
            value: Some(ScalarValue::Number(0.0)),
        })
        .unwrap();
        sb.handle_step(StepBody::Accept { rev: 2 }).unwrap();
        let err = sb
            .handle_step(StepBody::Source {
                attempt: 1,
                offset: 0,
                chunk: b_bad.to_owned(),
                eof: true,
            })
            .unwrap_err();
        assert_code(&err, "E_EDIT_CONFLICT");
        assert_eq!(
            sb.handle_step(StepBody::Snapshot {}).unwrap()["frame"]["rev"],
            2
        );
        drop(sb);

        let mut sb_ok = new_sandbox();
        let r1 = sb_ok
            .handle_step(StepBody::Source {
                attempt: 0,
                offset: 0,
                chunk: b1.to_owned(),
                eof: true,
            })
            .unwrap();
        let s_id = find_in_frame(&r1["frame"], "s", None)["id"]
            .as_str()
            .unwrap()
            .to_owned();
        let show_id = find_in_frame(&r1["frame"], "show", None)["id"]
            .as_str()
            .unwrap()
            .to_owned();
        let submit_id = find_in_frame(&r1["frame"], "submit", None)["id"]
            .as_str()
            .unwrap()
            .to_owned();
        sb_ok.handle_step(StepBody::Accept { rev: 1 }).unwrap();
        sb_ok
            .handle_step(StepBody::Event {
                rev: 1,
                event_seq: 1,
                id: s_id.clone(),
                binding: format!("tok_{s_id}_change"),
                name: EventName::Change,
                value: Some(ScalarValue::Number(0.0)),
            })
            .unwrap();
        sb_ok.handle_step(StepBody::Accept { rev: 2 }).unwrap();
        sb_ok
            .handle_step(StepBody::Source {
                attempt: 1,
                offset: 0,
                chunk: b_same.to_owned(),
                eof: true,
            })
            .unwrap();
        sb_ok.handle_step(StepBody::Accept { rev: 3 }).unwrap();
        sb_ok
            .handle_step(StepBody::Event {
                rev: 3,
                event_seq: 2,
                id: show_id.clone(),
                binding: format!("tok_{show_id}_press"),
                name: EventName::Press,
                value: None,
            })
            .unwrap();
        sb_ok.handle_step(StepBody::Accept { rev: 4 }).unwrap();
        sb_ok
            .handle_step(StepBody::Event {
                rev: 4,
                event_seq: 3,
                id: submit_id.clone(),
                binding: format!("tok_{submit_id}_press"),
                name: EventName::Press,
                value: None,
            })
            .unwrap();
        let out = sb_ok.handle_step(StepBody::Accept { rev: 5 }).unwrap();
        assert_eq!(out["actions"][0]["values"], json!({ "s": 0 }));
        drop(sb_ok);

        let v1 = r#"function App(){const [x,setX]=useState(true);const [y,setY]=useState(true);const [z,setZ]=useState(false);return <Panel title="P">{(x||z)&&y?<Switch key="s" label="S" checked={x} onChange={setX}/>:null}<Button key="show" label="Show" onPress={()=>setZ(true)}/><Button key="submit" label="Go" onPress={()=>submit()}/></Panel>;}"#;
        let v_bad = r#"function App(){const [x,setX]=useState(true);const [y,setY]=useState(true);const [z,setZ]=useState(false);useEffect(()=>{setY(false);},[]);return <Panel title="P">{(x||z)&&y?<Switch key="s" label="S" checked={x} onChange={setX}/>:null}<Button key="show" label="Show" onPress={()=>setZ(true)}/><Button key="submit" label="Go" onPress={()=>submit()}/></Panel>;}"#;
        let v_same = r#"function App(){const [x,setX]=useState(true);const [y,setY]=useState(true);const [z,setZ]=useState(false);useEffect(()=>{setY(true);},[]);return <Panel title="P">{(x||z)&&y?<Switch key="s" label="S" checked={x} onChange={setX}/>:null}<Button key="show" label="Show" onPress={()=>setZ(true)}/><Button key="submit" label="Go" onPress={()=>submit()}/></Panel>;}"#;

        let mut sb_v = new_sandbox();
        let r1 = sb_v
            .handle_step(StepBody::Source {
                attempt: 0,
                offset: 0,
                chunk: v1.to_owned(),
                eof: true,
            })
            .unwrap();
        let s_id = find_in_frame(&r1["frame"], "s", None)["id"]
            .as_str()
            .unwrap()
            .to_owned();
        sb_v.handle_step(StepBody::Accept { rev: 1 }).unwrap();
        sb_v.handle_step(StepBody::Event {
            rev: 1,
            event_seq: 1,
            id: s_id.clone(),
            binding: format!("tok_{s_id}_change"),
            name: EventName::Change,
            value: Some(ScalarValue::Bool(false)),
        })
        .unwrap();
        sb_v.handle_step(StepBody::Accept { rev: 2 }).unwrap();
        let err = sb_v
            .handle_step(StepBody::Source {
                attempt: 1,
                offset: 0,
                chunk: v_bad.to_owned(),
                eof: true,
            })
            .unwrap_err();
        assert_code(&err, "E_EDIT_CONFLICT");
        assert_eq!(
            sb_v.handle_step(StepBody::Snapshot {}).unwrap()["frame"]["rev"],
            2
        );
        drop(sb_v);

        let mut sb_vs = new_sandbox();
        let r1 = sb_vs
            .handle_step(StepBody::Source {
                attempt: 0,
                offset: 0,
                chunk: v1.to_owned(),
                eof: true,
            })
            .unwrap();
        let s_id = find_in_frame(&r1["frame"], "s", None)["id"]
            .as_str()
            .unwrap()
            .to_owned();
        let show_id = find_in_frame(&r1["frame"], "show", None)["id"]
            .as_str()
            .unwrap()
            .to_owned();
        let submit_id = find_in_frame(&r1["frame"], "submit", None)["id"]
            .as_str()
            .unwrap()
            .to_owned();
        sb_vs.handle_step(StepBody::Accept { rev: 1 }).unwrap();
        sb_vs
            .handle_step(StepBody::Event {
                rev: 1,
                event_seq: 1,
                id: s_id.clone(),
                binding: format!("tok_{s_id}_change"),
                name: EventName::Change,
                value: Some(ScalarValue::Bool(false)),
            })
            .unwrap();
        sb_vs.handle_step(StepBody::Accept { rev: 2 }).unwrap();
        sb_vs
            .handle_step(StepBody::Source {
                attempt: 1,
                offset: 0,
                chunk: v_same.to_owned(),
                eof: true,
            })
            .unwrap();
        sb_vs.handle_step(StepBody::Accept { rev: 3 }).unwrap();
        sb_vs
            .handle_step(StepBody::Event {
                rev: 3,
                event_seq: 2,
                id: show_id.clone(),
                binding: format!("tok_{show_id}_press"),
                name: EventName::Press,
                value: None,
            })
            .unwrap();
        sb_vs.handle_step(StepBody::Accept { rev: 4 }).unwrap();
        sb_vs
            .handle_step(StepBody::Event {
                rev: 4,
                event_seq: 3,
                id: submit_id.clone(),
                binding: format!("tok_{submit_id}_press"),
                name: EventName::Press,
                value: None,
            })
            .unwrap();
        let out = sb_vs.handle_step(StepBody::Accept { rev: 5 }).unwrap();
        assert_eq!(out["actions"][0]["values"], json!({ "s": false }));
        drop(sb_vs);
    }

    // P1-1: `dynComp`, `staticComp`, and rejecting a changed dynamic component call key.
    {
        let dyn_src = r#"function Field(props){const [x,setX]=useState(true);return <Column key="group">{x?<Switch key="s" label="S" checked={x} onChange={setX}/>:null}<Text>ok</Text></Column>;}function App(){return <Panel title="P"><Field key={"child"+1}/></Panel>;}"#;
        let static_src = r#"function Field(props){const [x,setX]=useState(true);return <Column key="group">{x?<Switch key="s" label="S" checked={x} onChange={setX}/>:null}<Text>ok</Text></Column>;}function App(){return <Panel title="P"><Field key="child1"/></Panel>;}"#;
        let dyn_changed = dyn_src.replace(r#"{"child"+1}"#, r#"{"child"+2}"#);

        for (label, src) in [("dynComp", dyn_src), ("staticComp", static_src)] {
            let mut sb = new_sandbox();
            let r1 = sb
                .handle_step(StepBody::Source {
                    attempt: 0,
                    offset: 0,
                    chunk: src.to_owned(),
                    eof: false,
                })
                .unwrap();
            let s_id = find_in_frame(&r1["frame"], "s", None)["id"]
                .as_str()
                .unwrap()
                .to_owned();
            sb.handle_step(StepBody::Accept { rev: 1 }).unwrap();
            sb.handle_step(StepBody::Event {
                rev: 1,
                event_seq: 1,
                id: s_id.clone(),
                binding: format!("tok_{s_id}_change"),
                name: EventName::Change,
                value: Some(ScalarValue::Bool(false)),
            })
            .unwrap();
            sb.handle_step(StepBody::Accept { rev: 2 }).unwrap();
            let r3 = sb
                .handle_step(StepBody::Source {
                    attempt: 0,
                    offset: src.len() as u32,
                    chunk: String::new(),
                    eof: true,
                })
                .unwrap();
            assert_eq!(r3["frame"]["final"], true, "{label} empty EOF");
            sb.handle_step(StepBody::Accept { rev: 3 }).unwrap();
            drop(sb);
        }

        let mut sb_dc = new_sandbox();
        let r1 = sb_dc
            .handle_step(StepBody::Source {
                attempt: 0,
                offset: 0,
                chunk: dyn_src.to_owned(),
                eof: true,
            })
            .unwrap();
        let s_id = find_in_frame(&r1["frame"], "s", None)["id"]
            .as_str()
            .unwrap()
            .to_owned();
        sb_dc.handle_step(StepBody::Accept { rev: 1 }).unwrap();
        sb_dc
            .handle_step(StepBody::Event {
                rev: 1,
                event_seq: 1,
                id: s_id.clone(),
                binding: format!("tok_{s_id}_change"),
                name: EventName::Change,
                value: Some(ScalarValue::Bool(false)),
            })
            .unwrap();
        sb_dc.handle_step(StepBody::Accept { rev: 2 }).unwrap();
        let err = sb_dc
            .handle_step(StepBody::Source {
                attempt: 1,
                offset: 0,
                chunk: dyn_changed,
                eof: true,
            })
            .unwrap_err();
        assert_code(&err, "E_EDIT_CONFLICT");
        assert_eq!(
            sb_dc.handle_step(StepBody::Snapshot {}).unwrap()["frame"]["rev"],
            2
        );
        drop(sb_dc);
    }

    // P1-2: `linkedSecond` and `linkedBoth` allow a second distinct input bound to the same state.
    {
        let linked_second = r#"function App(){const [x,setX]=useState(false);return <Panel title="P"><Switch key="s" label="S" checked={x} onChange={setX}/>{x?<Switch key="second" label="S2" checked={x} onChange={setX}/>:null}</Panel>;}"#;
        let linked_both = r#"function App(){const [x,setX]=useState(false);return <Panel title="P"><Switch key="s" label="S" checked={x} onChange={setX}/>{true?<Switch key="second" label="S2" checked={x} onChange={setX}/>:null}</Panel>;}"#;

        for (label, src) in [("linkedSecond", linked_second), ("linkedBoth", linked_both)] {
            let mut sb = new_sandbox();
            let r1 = sb
                .handle_step(StepBody::Source {
                    attempt: 0,
                    offset: 0,
                    chunk: src.to_owned(),
                    eof: true,
                })
                .unwrap();
            let f1: Frame = serde_json::from_value(r1["frame"].clone()).unwrap();
            let t1 = apply_frame_tree(None, &f1);
            let s_id = find_node(&t1, "s").unwrap().id.clone();
            sb.handle_step(StepBody::Accept { rev: 1 }).unwrap();
            let r2 = sb
                .handle_step(StepBody::Event {
                    rev: 1,
                    event_seq: 1,
                    id: s_id.clone(),
                    binding: format!("tok_{s_id}_change"),
                    name: EventName::Change,
                    value: Some(ScalarValue::Bool(true)),
                })
                .unwrap();
            let f2: Frame = serde_json::from_value(r2["frame"].clone()).unwrap();
            let t2 = apply_frame_tree(Some(&t1), &f2);
            assert_eq!(
                find_node(&t2, "s").unwrap().props["checked"],
                json!(true),
                "{label}"
            );
            assert_eq!(
                find_node(&t2, "second").unwrap().props["checked"],
                json!(true),
                "{label}"
            );
            sb.handle_step(StepBody::Accept { rev: 2 }).unwrap();
            drop(sb);
        }
    }

    // P1-3: `eltrue` / `elfalse` match on stage, code, line, column, AND real `siteId`.
    {
        let src = r#"function App(){const x=useRef(1);return <Panel title="标题🐱"><Text key="old">ok</Text><Text key="show">{true?<Text>abc</Text>:null}</Text></Panel>;}"#;
        let mut sb_true = new_sandbox();
        let e_true = sb_true
            .handle_step(StepBody::Source {
                attempt: 0,
                offset: 0,
                chunk: src.to_owned(),
                eof: true,
            })
            .unwrap_err();
        drop(sb_true);

        let mut sb_false = new_sandbox();
        let e_false = sb_false
            .handle_step(StepBody::Source {
                attempt: 0,
                offset: 0,
                chunk: src.to_owned(),
                eof: false,
            })
            .unwrap_err();
        drop(sb_false);

        assert_eq!(e_false.stage, e_true.stage);
        assert_eq!(e_false.code, e_true.code);
        assert_eq!(e_false.line, e_true.line);
        assert_eq!(e_false.column, e_true.column);
        assert!(e_true.site_id.is_some());
        assert_eq!(e_false.site_id, e_true.site_id);

        // Also verify split chunking right before `{true?<Text>abc</Text>:null}`.
        let split_at = src.find("{true?").unwrap();
        let mut comp = StreamingCompiler::new();
        let _ = comp.push(0, &src[..split_at], false).unwrap();
        let e_split = comp
            .push(split_at as u32, &src[split_at..], false)
            .unwrap_err();
        assert_eq!(e_split.stage, e_true.stage);
        assert_eq!(e_split.code, e_true.code);
        assert_eq!(e_split.line, e_true.line);
        assert_eq!(e_split.column, e_true.column);
        assert_eq!(e_split.site_id, e_true.site_id);
    }

    let (live, peak) = vm_metrics();
    assert_eq!(live, 0);
    assert!(peak <= 1);
}

#[test]
fn review_round9_all_findings() {
    let _guard = VM_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    reset_peak_vm_metric();

    let new_sandbox = || {
        IntelligentUiSandbox::new(
            "sid-r9".into(),
            "e".into(),
            vec![],
            Arc::new(AtomicBool::new(false)),
        )
        .unwrap()
    };

    let find_non_col = |frame: &Value, key: &str| -> Value {
        fn walk(n: &Value, key: &str) -> Option<Value> {
            let is_col = n.get("type").and_then(Value::as_str) == Some("Column");
            if !is_col && n.get("key").and_then(Value::as_str) == Some(key) {
                return Some(n.clone());
            }
            if let Some(children) = n.get("children").and_then(Value::as_array) {
                for c in children {
                    if let Some(found) = walk(c, key) {
                        return Some(found);
                    }
                }
            }
            None
        }
        walk(&frame["root"], key).unwrap_or_else(|| panic!("node {key} not found in {frame}"))
    };

    // P0-1: `visdyn0`/`visdyn1`/`visstatic0`/`visstatic1` and
    //       `bounddyn0`/`bounddyn1`/`boundstatic0`/`boundstatic1`.
    {
        let make_vis = |key_expr: &str, effect: &str| {
            format!(
                r#"function Field(props){{const [x,setX]=useState(true);const [z,setZ]=useState(false);return <Column key="col">{{(x||z)&&props.visible?<Switch key="s" label="S" checked={{x}} onChange={{setX}}/>:null}}<Button key="show" label="Show" onPress={{()=>setZ(true)}}/></Column>;}}function Outer(props){{const [v,setV]=useState(true);{effect}return <Field key="f" visible={{v}}/>;}}function App(){{return <Panel title="P"><Outer key={key_expr}/><Button key="submit" label="Go" onPress={{()=>submit()}}/></Panel>;}}"#
            )
        };
        for (label, key_expr) in [("dyn", r#"{"o"+1}"#), ("static", r#""o1""#)] {
            let base = make_vis(key_expr, "");
            let same = make_vis(key_expr, "useEffect(()=>{setV(true);},[]);");
            let changed = make_vis(key_expr, "useEffect(()=>{setV(false);},[]);");

            // Changed value MUST fail at repair time preserving rev=2.
            let mut sb = new_sandbox();
            let r1 = sb
                .handle_step(StepBody::Source {
                    attempt: 0,
                    offset: 0,
                    chunk: base.clone(),
                    eof: true,
                })
                .unwrap();
            let s_id = find_non_col(&r1["frame"], "s")["id"]
                .as_str()
                .unwrap()
                .to_owned();
            sb.handle_step(StepBody::Accept { rev: 1 }).unwrap();
            sb.handle_step(StepBody::Event {
                rev: 1,
                event_seq: 1,
                id: s_id.clone(),
                binding: format!("tok_{s_id}_change"),
                name: EventName::Change,
                value: Some(ScalarValue::Bool(false)),
            })
            .unwrap();
            sb.handle_step(StepBody::Accept { rev: 2 }).unwrap();
            let err = sb
                .handle_step(StepBody::Source {
                    attempt: 1,
                    offset: 0,
                    chunk: changed,
                    eof: true,
                })
                .unwrap_err();
            assert_code(&err, "E_EDIT_CONFLICT");
            assert_eq!(
                sb.handle_step(StepBody::Snapshot {}).unwrap()["frame"]["rev"],
                2,
                "vis{label}1 must keep rev=2"
            );
            drop(sb);

            // Same value MUST succeed and submit {"s":false}.
            let mut sb_ok = new_sandbox();
            let r1 = sb_ok
                .handle_step(StepBody::Source {
                    attempt: 0,
                    offset: 0,
                    chunk: base,
                    eof: true,
                })
                .unwrap();
            let s_id = find_non_col(&r1["frame"], "s")["id"]
                .as_str()
                .unwrap()
                .to_owned();
            let show_id = find_non_col(&r1["frame"], "show")["id"]
                .as_str()
                .unwrap()
                .to_owned();
            let submit_id = find_non_col(&r1["frame"], "submit")["id"]
                .as_str()
                .unwrap()
                .to_owned();
            sb_ok.handle_step(StepBody::Accept { rev: 1 }).unwrap();
            sb_ok
                .handle_step(StepBody::Event {
                    rev: 1,
                    event_seq: 1,
                    id: s_id.clone(),
                    binding: format!("tok_{s_id}_change"),
                    name: EventName::Change,
                    value: Some(ScalarValue::Bool(false)),
                })
                .unwrap();
            sb_ok.handle_step(StepBody::Accept { rev: 2 }).unwrap();
            sb_ok
                .handle_step(StepBody::Source {
                    attempt: 1,
                    offset: 0,
                    chunk: same,
                    eof: true,
                })
                .unwrap();
            sb_ok.handle_step(StepBody::Accept { rev: 3 }).unwrap();
            sb_ok
                .handle_step(StepBody::Event {
                    rev: 3,
                    event_seq: 2,
                    id: show_id.clone(),
                    binding: format!("tok_{show_id}_press"),
                    name: EventName::Press,
                    value: None,
                })
                .unwrap();
            sb_ok.handle_step(StepBody::Accept { rev: 4 }).unwrap();
            sb_ok
                .handle_step(StepBody::Event {
                    rev: 4,
                    event_seq: 3,
                    id: submit_id.clone(),
                    binding: format!("tok_{submit_id}_press"),
                    name: EventName::Press,
                    value: None,
                })
                .unwrap();
            let out = sb_ok.handle_step(StepBody::Accept { rev: 5 }).unwrap();
            assert_eq!(
                out["actions"][0]["values"],
                json!({ "s": false }),
                "vis{label}0 submit"
            );
            drop(sb_ok);
        }

        let make_bound = |key_expr: &str, effect: &str| {
            format!(
                r#"function Field(props){{const [n,setN]=useState(1);const [z,setZ]=useState(false);return <Column key="col">{{n>0||z?<Slider key="s" label="S" value={{n}} min={{0}} max={{props.limit}} step={{1}} onChange={{setN}}/>:null}}<Button key="show" label="Show" onPress={{()=>setZ(true)}}/></Column>;}}function Outer(props){{const [v,setV]=useState(10);{effect}return <Field key="f" limit={{v}}/>;}}function App(){{return <Panel title="P"><Outer key={key_expr}/><Button key="submit" label="Go" onPress={{()=>submit()}}/></Panel>;}}"#
            )
        };
        for (label, key_expr) in [("dyn", r#"{"o"+1}"#), ("static", r#""o1""#)] {
            let base = make_bound(key_expr, "");
            let same = make_bound(key_expr, "useEffect(()=>{setV(10);},[]);");
            let changed = make_bound(key_expr, "useEffect(()=>{setV(20);},[]);");

            let mut sb = new_sandbox();
            let r1 = sb
                .handle_step(StepBody::Source {
                    attempt: 0,
                    offset: 0,
                    chunk: base.clone(),
                    eof: true,
                })
                .unwrap();
            let s_id = find_non_col(&r1["frame"], "s")["id"]
                .as_str()
                .unwrap()
                .to_owned();
            sb.handle_step(StepBody::Accept { rev: 1 }).unwrap();
            sb.handle_step(StepBody::Event {
                rev: 1,
                event_seq: 1,
                id: s_id.clone(),
                binding: format!("tok_{s_id}_change"),
                name: EventName::Change,
                value: Some(ScalarValue::Number(0.0)),
            })
            .unwrap();
            sb.handle_step(StepBody::Accept { rev: 2 }).unwrap();
            let err = sb
                .handle_step(StepBody::Source {
                    attempt: 1,
                    offset: 0,
                    chunk: changed,
                    eof: true,
                })
                .unwrap_err();
            assert_code(&err, "E_EDIT_CONFLICT");
            assert_eq!(
                sb.handle_step(StepBody::Snapshot {}).unwrap()["frame"]["rev"],
                2,
                "bound{label}1 must keep rev=2"
            );
            drop(sb);

            let mut sb_ok = new_sandbox();
            let r1 = sb_ok
                .handle_step(StepBody::Source {
                    attempt: 0,
                    offset: 0,
                    chunk: base,
                    eof: true,
                })
                .unwrap();
            let s_id = find_non_col(&r1["frame"], "s")["id"]
                .as_str()
                .unwrap()
                .to_owned();
            let show_id = find_non_col(&r1["frame"], "show")["id"]
                .as_str()
                .unwrap()
                .to_owned();
            let submit_id = find_non_col(&r1["frame"], "submit")["id"]
                .as_str()
                .unwrap()
                .to_owned();
            sb_ok.handle_step(StepBody::Accept { rev: 1 }).unwrap();
            sb_ok
                .handle_step(StepBody::Event {
                    rev: 1,
                    event_seq: 1,
                    id: s_id.clone(),
                    binding: format!("tok_{s_id}_change"),
                    name: EventName::Change,
                    value: Some(ScalarValue::Number(0.0)),
                })
                .unwrap();
            sb_ok.handle_step(StepBody::Accept { rev: 2 }).unwrap();
            sb_ok
                .handle_step(StepBody::Source {
                    attempt: 1,
                    offset: 0,
                    chunk: same,
                    eof: true,
                })
                .unwrap();
            sb_ok.handle_step(StepBody::Accept { rev: 3 }).unwrap();
            sb_ok
                .handle_step(StepBody::Event {
                    rev: 3,
                    event_seq: 2,
                    id: show_id.clone(),
                    binding: format!("tok_{show_id}_press"),
                    name: EventName::Press,
                    value: None,
                })
                .unwrap();
            sb_ok.handle_step(StepBody::Accept { rev: 4 }).unwrap();
            sb_ok
                .handle_step(StepBody::Event {
                    rev: 4,
                    event_seq: 3,
                    id: submit_id.clone(),
                    binding: format!("tok_{submit_id}_press"),
                    name: EventName::Press,
                    value: None,
                })
                .unwrap();
            let out = sb_ok.handle_step(StepBody::Accept { rev: 5 }).unwrap();
            assert_eq!(
                out["actions"][0]["values"],
                json!({ "s": 0 }),
                "bound{label}0 submit"
            );
            drop(sb_ok);
        }
    }

    // P0-2: Deep shallow-const alias chains (`visible31`/`32`/`40`, `limit32`/`33`/`40`).
    {
        let make_aliases = |root: &str, count: usize| {
            let mut s = format!("const a0={root};");
            for i in 1..count {
                s.push_str(&format!("const a{i}=a{p};", p = i - 1));
            }
            s
        };

        for count in [31usize, 32, 40] {
            let aliases = make_aliases("y", count);
            let last = format!("a{}", count - 1);
            let base = format!(
                r#"function App(){{const [x,setX]=useState(true);const [y,setY]=useState(true);const [z,setZ]=useState(false);{aliases}return <Panel title="P">{{(x||z)&&{last}?<Switch key="s" label="S" checked={{x}} onChange={{setX}}/>:null}}<Button key="show" label="Show" onPress={{()=>setZ(true)}}/><Button key="submit" label="Go" onPress={{()=>submit()}}/></Panel>;}}"#
            );
            let bad = base.replace(
                "const [z,setZ]=useState(false);",
                "const [z,setZ]=useState(false);useEffect(()=>{setY(false);},[]);",
            );
            let same = base.replace(
                "const [z,setZ]=useState(false);",
                "const [z,setZ]=useState(false);useEffect(()=>{setY(true);},[]);",
            );

            let mut sb = new_sandbox();
            let r1 = sb
                .handle_step(StepBody::Source {
                    attempt: 0,
                    offset: 0,
                    chunk: base.clone(),
                    eof: true,
                })
                .unwrap();
            let s_id = find_non_col(&r1["frame"], "s")["id"]
                .as_str()
                .unwrap()
                .to_owned();
            sb.handle_step(StepBody::Accept { rev: 1 }).unwrap();
            sb.handle_step(StepBody::Event {
                rev: 1,
                event_seq: 1,
                id: s_id.clone(),
                binding: format!("tok_{s_id}_change"),
                name: EventName::Change,
                value: Some(ScalarValue::Bool(false)),
            })
            .unwrap();
            sb.handle_step(StepBody::Accept { rev: 2 }).unwrap();
            let err = sb
                .handle_step(StepBody::Source {
                    attempt: 1,
                    offset: 0,
                    chunk: bad,
                    eof: true,
                })
                .unwrap_err();
            assert_code(&err, "E_EDIT_CONFLICT");
            assert_eq!(
                sb.handle_step(StepBody::Snapshot {}).unwrap()["frame"]["rev"],
                2,
                "visible{count} must reject keeping rev=2"
            );
            drop(sb);

            let mut sb_ok = new_sandbox();
            let r1 = sb_ok
                .handle_step(StepBody::Source {
                    attempt: 0,
                    offset: 0,
                    chunk: base,
                    eof: true,
                })
                .unwrap();
            let s_id = find_non_col(&r1["frame"], "s")["id"]
                .as_str()
                .unwrap()
                .to_owned();
            let show_id = find_non_col(&r1["frame"], "show")["id"]
                .as_str()
                .unwrap()
                .to_owned();
            let submit_id = find_non_col(&r1["frame"], "submit")["id"]
                .as_str()
                .unwrap()
                .to_owned();
            sb_ok.handle_step(StepBody::Accept { rev: 1 }).unwrap();
            sb_ok
                .handle_step(StepBody::Event {
                    rev: 1,
                    event_seq: 1,
                    id: s_id.clone(),
                    binding: format!("tok_{s_id}_change"),
                    name: EventName::Change,
                    value: Some(ScalarValue::Bool(false)),
                })
                .unwrap();
            sb_ok.handle_step(StepBody::Accept { rev: 2 }).unwrap();
            sb_ok
                .handle_step(StepBody::Source {
                    attempt: 1,
                    offset: 0,
                    chunk: same,
                    eof: true,
                })
                .unwrap();
            sb_ok.handle_step(StepBody::Accept { rev: 3 }).unwrap();
            sb_ok
                .handle_step(StepBody::Event {
                    rev: 3,
                    event_seq: 2,
                    id: show_id.clone(),
                    binding: format!("tok_{show_id}_press"),
                    name: EventName::Press,
                    value: None,
                })
                .unwrap();
            sb_ok.handle_step(StepBody::Accept { rev: 4 }).unwrap();
            sb_ok
                .handle_step(StepBody::Event {
                    rev: 4,
                    event_seq: 3,
                    id: submit_id.clone(),
                    binding: format!("tok_{submit_id}_press"),
                    name: EventName::Press,
                    value: None,
                })
                .unwrap();
            let out = sb_ok.handle_step(StepBody::Accept { rev: 5 }).unwrap();
            assert_eq!(out["actions"][0]["values"], json!({ "s": false }));
            drop(sb_ok);
        }

        for count in [32usize, 33, 40] {
            let aliases = make_aliases("limit", count);
            let last = format!("a{}", count - 1);
            let base = format!(
                r#"function App(){{const [n,setN]=useState(1);const [z,setZ]=useState(false);const [limit,setLimit]=useState(10);{aliases}return <Panel title="P">{{n>0||z?<Slider key="s" label="S" value={{n}} min={{0}} max={{{last}}} step={{1}} onChange={{setN}}/>:null}}<Button key="show" label="Show" onPress={{()=>setZ(true)}}/><Button key="submit" label="Go" onPress={{()=>submit()}}/></Panel>;}}"#
            );
            let bad = base.replace(
                "const [limit,setLimit]=useState(10);",
                "const [limit,setLimit]=useState(10);useEffect(()=>{setLimit(20);},[]);",
            );
            let same = base.replace(
                "const [limit,setLimit]=useState(10);",
                "const [limit,setLimit]=useState(10);useEffect(()=>{setLimit(10);},[]);",
            );

            let mut sb = new_sandbox();
            let r1 = sb
                .handle_step(StepBody::Source {
                    attempt: 0,
                    offset: 0,
                    chunk: base.clone(),
                    eof: true,
                })
                .unwrap();
            let s_id = find_non_col(&r1["frame"], "s")["id"]
                .as_str()
                .unwrap()
                .to_owned();
            sb.handle_step(StepBody::Accept { rev: 1 }).unwrap();
            sb.handle_step(StepBody::Event {
                rev: 1,
                event_seq: 1,
                id: s_id.clone(),
                binding: format!("tok_{s_id}_change"),
                name: EventName::Change,
                value: Some(ScalarValue::Number(0.0)),
            })
            .unwrap();
            sb.handle_step(StepBody::Accept { rev: 2 }).unwrap();
            let err = sb
                .handle_step(StepBody::Source {
                    attempt: 1,
                    offset: 0,
                    chunk: bad,
                    eof: true,
                })
                .unwrap_err();
            assert_code(&err, "E_EDIT_CONFLICT");
            assert_eq!(
                sb.handle_step(StepBody::Snapshot {}).unwrap()["frame"]["rev"],
                2,
                "limit{count} must reject keeping rev=2"
            );
            drop(sb);

            let mut sb_ok = new_sandbox();
            let r1 = sb_ok
                .handle_step(StepBody::Source {
                    attempt: 0,
                    offset: 0,
                    chunk: base,
                    eof: true,
                })
                .unwrap();
            let s_id = find_non_col(&r1["frame"], "s")["id"]
                .as_str()
                .unwrap()
                .to_owned();
            let show_id = find_non_col(&r1["frame"], "show")["id"]
                .as_str()
                .unwrap()
                .to_owned();
            let submit_id = find_non_col(&r1["frame"], "submit")["id"]
                .as_str()
                .unwrap()
                .to_owned();
            sb_ok.handle_step(StepBody::Accept { rev: 1 }).unwrap();
            sb_ok
                .handle_step(StepBody::Event {
                    rev: 1,
                    event_seq: 1,
                    id: s_id.clone(),
                    binding: format!("tok_{s_id}_change"),
                    name: EventName::Change,
                    value: Some(ScalarValue::Number(0.0)),
                })
                .unwrap();
            sb_ok.handle_step(StepBody::Accept { rev: 2 }).unwrap();
            sb_ok
                .handle_step(StepBody::Source {
                    attempt: 1,
                    offset: 0,
                    chunk: same,
                    eof: true,
                })
                .unwrap();
            sb_ok.handle_step(StepBody::Accept { rev: 3 }).unwrap();
            sb_ok
                .handle_step(StepBody::Event {
                    rev: 3,
                    event_seq: 2,
                    id: show_id.clone(),
                    binding: format!("tok_{show_id}_press"),
                    name: EventName::Press,
                    value: None,
                })
                .unwrap();
            sb_ok.handle_step(StepBody::Accept { rev: 4 }).unwrap();
            sb_ok
                .handle_step(StepBody::Event {
                    rev: 4,
                    event_seq: 3,
                    id: submit_id.clone(),
                    binding: format!("tok_{submit_id}_press"),
                    name: EventName::Press,
                    value: None,
                })
                .unwrap();
            let out = sb_ok.handle_step(StepBody::Accept { rev: 5 }).unwrap();
            assert_eq!(out["actions"][0]["values"], json!({ "s": 0 }));
            drop(sb_ok);
        }
    }

    // P1-1: `dynBoth` (original order, swapped sibling order, changed show rejected) and `dynOuter`.
    {
        let make_dyn = |inner_key: &str, swap: bool, b_show: bool| {
            let a = r#"<Field key={"a"+1} name="first" show={false}/>"#;
            let b = format!(r#"<Field key={{"b"+1}} name="second" show={{{b_show}}}/>"#);
            let pair = if swap {
                format!("{b}{a}")
            } else {
                format!("{a}{b}")
            };
            format!(
                r#"function Field(props){{const [x,setX]=useState(true);const [z,setZ]=useState(false);return <Column key={{props.name}}>{{(x||z)&&props.show?<Switch key={{{inner_key}}} label="S" checked={{x}} onChange={{setX}}/>:null}}<Button key="show" label="Show" onPress={{()=>setZ(true)}}/></Column>;}}function App(){{return <Panel title="P">{pair}<Button key="submit" label="Go" onPress={{()=>submit()}}/></Panel>;}}"#
            )
        };

        for (label, inner_key, expected_key, swap) in [
            ("dynBoth", "props.name+1", "second1", false),
            ("dynBothSwapped", "props.name+1", "second1", true),
            ("dynOuter", "props.name", "second", false),
        ] {
            let src = make_dyn(inner_key, swap, true);
            let mut sb = new_sandbox();
            let r1 = sb
                .handle_step(StepBody::Source {
                    attempt: 0,
                    offset: 0,
                    chunk: src.clone(),
                    eof: false,
                })
                .unwrap();
            let s_id = find_non_col(&r1["frame"], expected_key)["id"]
                .as_str()
                .unwrap()
                .to_owned();
            sb.handle_step(StepBody::Accept { rev: 1 }).unwrap();
            sb.handle_step(StepBody::Event {
                rev: 1,
                event_seq: 1,
                id: s_id.clone(),
                binding: format!("tok_{s_id}_change"),
                name: EventName::Change,
                value: Some(ScalarValue::Bool(false)),
            })
            .unwrap();
            sb.handle_step(StepBody::Accept { rev: 2 }).unwrap();
            let r3 = sb
                .handle_step(StepBody::Source {
                    attempt: 0,
                    offset: src.len() as u32,
                    chunk: String::new(),
                    eof: true,
                })
                .unwrap();
            assert_eq!(r3["frame"]["final"], true, "{label} empty EOF must succeed");
            sb.handle_step(StepBody::Accept { rev: 3 }).unwrap();
            drop(sb);
        }

        // Changing `show` on the second dual-dynamic instance MUST fail at repair preserving rev=2.
        let v1 = make_dyn("props.name+1", false, true);
        let v2 = make_dyn("props.name+1", false, false);
        let mut sb_bad = new_sandbox();
        let r1 = sb_bad
            .handle_step(StepBody::Source {
                attempt: 0,
                offset: 0,
                chunk: v1,
                eof: true,
            })
            .unwrap();
        let s_id = find_non_col(&r1["frame"], "second1")["id"]
            .as_str()
            .unwrap()
            .to_owned();
        sb_bad.handle_step(StepBody::Accept { rev: 1 }).unwrap();
        sb_bad
            .handle_step(StepBody::Event {
                rev: 1,
                event_seq: 1,
                id: s_id.clone(),
                binding: format!("tok_{s_id}_change"),
                name: EventName::Change,
                value: Some(ScalarValue::Bool(false)),
            })
            .unwrap();
        sb_bad.handle_step(StepBody::Accept { rev: 2 }).unwrap();
        let err = sb_bad
            .handle_step(StepBody::Source {
                attempt: 1,
                offset: 0,
                chunk: v2,
                eof: true,
            })
            .unwrap_err();
        assert_code(&err, "E_EDIT_CONFLICT");
        assert_eq!(
            sb_bad.handle_step(StepBody::Snapshot {}).unwrap()["frame"]["rev"],
            2
        );
        drop(sb_bad);
    }

    let (live, peak) = vm_metrics();
    assert_eq!(live, 0);
    assert!(peak <= 1);
}

#[test]
fn review_round10_all_findings() {
    let _guard = VM_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    reset_peak_vm_metric();

    let new_sandbox = || {
        IntelligentUiSandbox::new(
            "sid-r10".into(),
            "e".into(),
            vec![],
            Arc::new(AtomicBool::new(false)),
        )
        .unwrap()
    };

    let find_non_col = |frame: &Value, key: &str| -> Value {
        fn walk(n: &Value, key: &str) -> Option<Value> {
            let is_col = n.get("type").and_then(Value::as_str) == Some("Column");
            if !is_col && n.get("key").and_then(Value::as_str) == Some(key) {
                return Some(n.clone());
            }
            if let Some(children) = n.get("children").and_then(Value::as_array) {
                for c in children {
                    if let Some(found) = walk(c, key) {
                        return Some(found);
                    }
                }
            }
            None
        }
        walk(&frame["root"], key).unwrap_or_else(|| panic!("node {key} not found in {frame}"))
    };

    // Cut 1 (P0-1): `mapachange`, `mapbchange`, `mapanochange`, `swapfirst`, `swapsecond`.
    {
        let make_map = |data: &str, effect: &str| {
            format!(
                r#"function Field(props){{const [x,setX]=useState(true);const [z,setZ]=useState(false);const [v,setV]=useState(true);{effect}return <Column key={{props.name}}>{{(x||z)&&v?<Switch key={{props.name}} label="S" checked={{x}} onChange={{setX}}/>:null}}<Button key={{props.name+"show"}} label="Show" onPress={{()=>setZ(true)}}/></Column>;}}function App(){{const data={data};return <Panel title="P">{{data.map(t=><Field key={{t}} name={{t}}/>)}}<Button key="submit" label="Go" onPress={{()=>submit()}}/></Panel>;}}"#
            )
        };

        for (label, data, target, effect, should_reject) in [
            (
                "mapachange",
                r#"["a","b"]"#,
                "a",
                r#"useEffect(()=>{setV(props.name!=="a");},[]);"#,
                true,
            ),
            (
                "mapbchange",
                r#"["a","b"]"#,
                "b",
                r#"useEffect(()=>{setV(props.name!=="b");},[]);"#,
                true,
            ),
            (
                "mapanochange",
                r#"["a","b"]"#,
                "a",
                r#"useEffect(()=>{setV(true);},[]);"#,
                false,
            ),
            (
                "swapfirst",
                r#"["b","a"]"#,
                "b",
                r#"useEffect(()=>{setV(props.name!=="b");},[]);"#,
                true,
            ),
            (
                "swapsecond",
                r#"["b","a"]"#,
                "a",
                r#"useEffect(()=>{setV(props.name!=="a");},[]);"#,
                true,
            ),
        ] {
            let v1 = make_map(data, "");
            let v2 = make_map(data, effect);
            let mut sb = new_sandbox();
            let r1 = sb
                .handle_step(StepBody::Source {
                    attempt: 0,
                    offset: 0,
                    chunk: v1,
                    eof: true,
                })
                .unwrap();
            let s_id = find_non_col(&r1["frame"], target)["id"]
                .as_str()
                .unwrap()
                .to_owned();
            let show_id = find_non_col(&r1["frame"], &format!("{target}show"))["id"]
                .as_str()
                .unwrap()
                .to_owned();
            let submit_id = find_non_col(&r1["frame"], "submit")["id"]
                .as_str()
                .unwrap()
                .to_owned();
            sb.handle_step(StepBody::Accept { rev: 1 }).unwrap();
            sb.handle_step(StepBody::Event {
                rev: 1,
                event_seq: 1,
                id: s_id.clone(),
                binding: format!("tok_{s_id}_change"),
                name: EventName::Change,
                value: Some(ScalarValue::Bool(false)),
            })
            .unwrap();
            sb.handle_step(StepBody::Accept { rev: 2 }).unwrap();

            let r3 = sb.handle_step(StepBody::Source {
                attempt: 1,
                offset: 0,
                chunk: v2,
                eof: true,
            });
            if should_reject {
                assert_code(&r3.unwrap_err(), "E_EDIT_CONFLICT");
                assert_eq!(
                    sb.handle_step(StepBody::Snapshot {}).unwrap()["frame"]["rev"],
                    2,
                    "{label} must preserve rev=2"
                );
            } else {
                r3.unwrap();
                sb.handle_step(StepBody::Accept { rev: 3 }).unwrap();
                sb.handle_step(StepBody::Event {
                    rev: 3,
                    event_seq: 2,
                    id: show_id.clone(),
                    binding: format!("tok_{show_id}_press"),
                    name: EventName::Press,
                    value: None,
                })
                .unwrap();
                sb.handle_step(StepBody::Accept { rev: 4 }).unwrap();
                sb.handle_step(StepBody::Event {
                    rev: 4,
                    event_seq: 3,
                    id: submit_id.clone(),
                    binding: format!("tok_{submit_id}_press"),
                    name: EventName::Press,
                    value: None,
                })
                .unwrap();
                let out = sb.handle_step(StepBody::Accept { rev: 5 }).unwrap();
                assert_eq!(out["actions"][0]["values"]["a"], json!(false), "{label}");
                assert_eq!(out["actions"][0]["values"]["b"], json!(true), "{label}");
            }
            drop(sb);
        }
    }

    // Cut 2 (P0-2): `aa`/`bb`/`ab`/`ba`/`asame`/`bsame`/`amove`/`bmove` and
    //               `datafirstfalse`/`datasecondfalse`/`datafirsttrue`/`datasecondtrue`.
    {
        let make_slider_map = |data: &str| {
            format!(
                r#"function Field(props){{const [x,setX]=useState(1);const [z,setZ]=useState(false);const [v,setV]=useState(true);return <Column key={{props.name}}>{{x>0||z?<Slider key={{props.name}} label="S" value={{x}} min={{0}} max={{props.limit}} step={{1}} onChange={{setX}}/>:null}}<Button key={{props.name+"show"}} label="Show" onPress={{()=>setZ(true)}}/></Column>;}}function App(){{const data={data};return <Panel title="P">{{data.map(t=><Field key={{t.id}} name={{t.id}} limit={{t.max}}/>)}}<Button key="submit" label="Go" onPress={{()=>submit()}}/></Panel>;}}"#
            )
        };
        let d_base = r#"[{id:"a",max:10},{id:"b",max:10}]"#;
        let d_a20 = r#"[{id:"a",max:20},{id:"b",max:10}]"#;
        let d_b20 = r#"[{id:"a",max:10},{id:"b",max:20}]"#;
        let d_swap = r#"[{id:"b",max:10},{id:"a",max:10}]"#;
        for (label, target, next_data, should_reject) in [
            ("aa", "a", d_a20, true),
            ("bb", "b", d_b20, true),
            ("ab", "a", d_b20, false),
            ("ba", "b", d_a20, false),
            ("asame", "a", d_base, false),
            ("bsame", "b", d_base, false),
            ("amove", "a", d_swap, false),
            ("bmove", "b", d_swap, false),
        ] {
            let mut sb = new_sandbox();
            let r1 = sb
                .handle_step(StepBody::Source {
                    attempt: 0,
                    offset: 0,
                    chunk: make_slider_map(d_base),
                    eof: true,
                })
                .unwrap();
            let s_id = find_non_col(&r1["frame"], target)["id"]
                .as_str()
                .unwrap()
                .to_owned();
            let show_id = find_non_col(&r1["frame"], &format!("{target}show"))["id"]
                .as_str()
                .unwrap()
                .to_owned();
            let submit_id = find_non_col(&r1["frame"], "submit")["id"]
                .as_str()
                .unwrap()
                .to_owned();
            sb.handle_step(StepBody::Accept { rev: 1 }).unwrap();
            sb.handle_step(StepBody::Event {
                rev: 1,
                event_seq: 1,
                id: s_id.clone(),
                binding: format!("tok_{s_id}_change"),
                name: EventName::Change,
                value: Some(ScalarValue::Number(0.0)),
            })
            .unwrap();
            sb.handle_step(StepBody::Accept { rev: 2 }).unwrap();

            let r3 = sb.handle_step(StepBody::Source {
                attempt: 1,
                offset: 0,
                chunk: make_slider_map(next_data),
                eof: true,
            });
            if should_reject {
                assert_code(&r3.unwrap_err(), "E_EDIT_CONFLICT");
                assert_eq!(
                    sb.handle_step(StepBody::Snapshot {}).unwrap()["frame"]["rev"],
                    2,
                    "{label} must preserve rev=2"
                );
            } else {
                r3.unwrap();
                sb.handle_step(StepBody::Accept { rev: 3 }).unwrap();
                sb.handle_step(StepBody::Event {
                    rev: 3,
                    event_seq: 2,
                    id: show_id.clone(),
                    binding: format!("tok_{show_id}_press"),
                    name: EventName::Press,
                    value: None,
                })
                .unwrap();
                sb.handle_step(StepBody::Accept { rev: 4 }).unwrap();
                sb.handle_step(StepBody::Event {
                    rev: 4,
                    event_seq: 3,
                    id: submit_id.clone(),
                    binding: format!("tok_{submit_id}_press"),
                    name: EventName::Press,
                    value: None,
                })
                .unwrap();
                let out = sb.handle_step(StepBody::Accept { rev: 5 }).unwrap();
                assert_eq!(out["actions"][0]["values"][target], json!(0), "{label}");
            }
            drop(sb);
        }

        let make_vis_map = |data: &str| {
            format!(
                r#"function Field(props){{const [x,setX]=useState(true);const [z,setZ]=useState(false);const [v,setV]=useState(true);return <Column key={{props.name}}>{{(x||z)&&props.visible?<Switch key={{props.name}} label="S" checked={{x}} onChange={{setX}}/>:null}}<Button key={{props.name+"show"}} label="Show" onPress={{()=>setZ(true)}}/></Column>;}}function App(){{const data={data};return <Panel title="P">{{data.map(t=><Field key={{t.id}} name={{t.id}} visible={{t.show}}/>)}}<Button key="submit" label="Go" onPress={{()=>submit()}}/></Panel>;}}"#
            )
        };
        let dv_base = r#"[{id:"a",show:true},{id:"b",show:true}]"#;
        let dv_a_false = r#"[{id:"a",show:false},{id:"b",show:true}]"#;
        let dv_b_false = r#"[{id:"a",show:true},{id:"b",show:false}]"#;
        for (label, target, next_data, should_reject) in [
            ("datafirstfalse", "a", dv_a_false, true),
            ("datasecondfalse", "b", dv_b_false, true),
            ("datafirsttrue", "a", dv_base, false),
            ("datasecondtrue", "b", dv_base, false),
        ] {
            let mut sb = new_sandbox();
            let r1 = sb
                .handle_step(StepBody::Source {
                    attempt: 0,
                    offset: 0,
                    chunk: make_vis_map(dv_base),
                    eof: true,
                })
                .unwrap();
            let s_id = find_non_col(&r1["frame"], target)["id"]
                .as_str()
                .unwrap()
                .to_owned();
            let show_id = find_non_col(&r1["frame"], &format!("{target}show"))["id"]
                .as_str()
                .unwrap()
                .to_owned();
            let submit_id = find_non_col(&r1["frame"], "submit")["id"]
                .as_str()
                .unwrap()
                .to_owned();
            sb.handle_step(StepBody::Accept { rev: 1 }).unwrap();
            sb.handle_step(StepBody::Event {
                rev: 1,
                event_seq: 1,
                id: s_id.clone(),
                binding: format!("tok_{s_id}_change"),
                name: EventName::Change,
                value: Some(ScalarValue::Bool(false)),
            })
            .unwrap();
            sb.handle_step(StepBody::Accept { rev: 2 }).unwrap();

            let r3 = sb.handle_step(StepBody::Source {
                attempt: 1,
                offset: 0,
                chunk: make_vis_map(next_data),
                eof: true,
            });
            if should_reject {
                assert_code(&r3.unwrap_err(), "E_EDIT_CONFLICT");
                assert_eq!(
                    sb.handle_step(StepBody::Snapshot {}).unwrap()["frame"]["rev"],
                    2,
                    "{label} must preserve rev=2"
                );
            } else {
                r3.unwrap();
                sb.handle_step(StepBody::Accept { rev: 3 }).unwrap();
                sb.handle_step(StepBody::Event {
                    rev: 3,
                    event_seq: 2,
                    id: show_id.clone(),
                    binding: format!("tok_{show_id}_press"),
                    name: EventName::Press,
                    value: None,
                })
                .unwrap();
                sb.handle_step(StepBody::Accept { rev: 4 }).unwrap();
                sb.handle_step(StepBody::Event {
                    rev: 4,
                    event_seq: 3,
                    id: submit_id.clone(),
                    binding: format!("tok_{submit_id}_press"),
                    name: EventName::Press,
                    value: None,
                })
                .unwrap();
                let out = sb.handle_step(StepBody::Accept { rev: 5 }).unwrap();
                assert_eq!(out["actions"][0]["values"][target], json!(false), "{label}");
            }
            drop(sb);
        }
    }

    // Cut 3 (P0-3, P0-4, P1-1): `a2043`/`a2044`/`a2050`, `veoffalse2038`/`2039`/`veoftrue2039`, `key2041`/`2042`.
    {
        let zeros = |n: usize| std::iter::repeat_n("0", n).collect::<Vec<_>>().join(",");

        for n in [2043usize, 2044, 2050] {
            let z = zeros(n);
            let make = |v: u8| {
                format!(
                    r#"function App(){{const [n,setN]=useState(1);const [z,setZ]=useState(false);const code=useMemo(()=> {v},[]);return <Panel title="P"><Column key={{"holder"+(true?code:[{z}].length)}}>{{n>0||z?<Slider key="s" label="S" value={{n}} min={{0}} max={{10}} step={{1}} onChange={{setN}}/>:null}}</Column><Button key="show" label="Show" onPress={{()=>setZ(true)}}/><Button key="submit" label="Go" onPress={{()=>submit()}}/></Panel>;}}"#
                )
            };
            let mut sb = new_sandbox();
            let r1 = sb
                .handle_step(StepBody::Source {
                    attempt: 0,
                    offset: 0,
                    chunk: make(1),
                    eof: true,
                })
                .unwrap();
            let s_id = find_non_col(&r1["frame"], "s")["id"]
                .as_str()
                .unwrap()
                .to_owned();
            sb.handle_step(StepBody::Accept { rev: 1 }).unwrap();
            sb.handle_step(StepBody::Event {
                rev: 1,
                event_seq: 1,
                id: s_id.clone(),
                binding: format!("tok_{s_id}_change"),
                name: EventName::Change,
                value: Some(ScalarValue::Number(0.0)),
            })
            .unwrap();
            sb.handle_step(StepBody::Accept { rev: 2 }).unwrap();
            let err = sb
                .handle_step(StepBody::Source {
                    attempt: 1,
                    offset: 0,
                    chunk: make(2),
                    eof: true,
                })
                .unwrap_err();
            assert_code(&err, "E_EDIT_CONFLICT");
            assert_eq!(
                sb.handle_step(StepBody::Snapshot {}).unwrap()["frame"]["rev"],
                2,
                "a{n} must reject keeping rev=2"
            );
            drop(sb);
        }

        for (label, n, eff_val, should_reject) in [
            ("veoffalse2038", 2038usize, "false", true),
            ("veoffalse2039", 2039, "false", true),
            ("veoftrue2039", 2039, "true", false),
        ] {
            let z = zeros(n);
            let src = format!(
                r#"function App(){{const [x,setX]=useState(true);const [y,setY]=useState(true);const [z,setZ]=useState(false);useEffect(()=>{{setY({eff_val});}},[]);return <Panel title="P">{{(x||z)&&y&&(true?true:[{z}].length>0)?<Switch key="s" label="S" checked={{x}} onChange={{setX}}/>:null}}<Button key="show" label="Show" onPress={{()=>setZ(true)}}/><Button key="submit" label="Go" onPress={{()=>submit()}}/></Panel>;}}"#
            );
            let mut sb = new_sandbox();
            let r1 = sb
                .handle_step(StepBody::Source {
                    attempt: 0,
                    offset: 0,
                    chunk: src.clone(),
                    eof: false,
                })
                .unwrap();
            let s_id = find_non_col(&r1["frame"], "s")["id"]
                .as_str()
                .unwrap()
                .to_owned();
            let show_id = find_non_col(&r1["frame"], "show")["id"]
                .as_str()
                .unwrap()
                .to_owned();
            let submit_id = find_non_col(&r1["frame"], "submit")["id"]
                .as_str()
                .unwrap()
                .to_owned();
            sb.handle_step(StepBody::Accept { rev: 1 }).unwrap();
            sb.handle_step(StepBody::Event {
                rev: 1,
                event_seq: 1,
                id: s_id.clone(),
                binding: format!("tok_{s_id}_change"),
                name: EventName::Change,
                value: Some(ScalarValue::Bool(false)),
            })
            .unwrap();
            sb.handle_step(StepBody::Accept { rev: 2 }).unwrap();
            let r3 = sb.handle_step(StepBody::Source {
                attempt: 0,
                offset: src.len() as u32,
                chunk: String::new(),
                eof: true,
            });
            if should_reject {
                assert_code(&r3.unwrap_err(), "E_EDIT_CONFLICT");
                assert_eq!(
                    sb.handle_step(StepBody::Snapshot {}).unwrap()["frame"]["rev"],
                    2,
                    "{label} must preserve rev=2"
                );
            } else {
                r3.unwrap();
                sb.handle_step(StepBody::Accept { rev: 3 }).unwrap();
                sb.handle_step(StepBody::Event {
                    rev: 3,
                    event_seq: 2,
                    id: show_id.clone(),
                    binding: format!("tok_{show_id}_press"),
                    name: EventName::Press,
                    value: None,
                })
                .unwrap();
                sb.handle_step(StepBody::Accept { rev: 4 }).unwrap();
                sb.handle_step(StepBody::Event {
                    rev: 4,
                    event_seq: 3,
                    id: submit_id.clone(),
                    binding: format!("tok_{submit_id}_press"),
                    name: EventName::Press,
                    value: None,
                })
                .unwrap();
                let out = sb.handle_step(StepBody::Accept { rev: 5 }).unwrap();
                assert_eq!(
                    out["actions"][0]["values"],
                    json!({ "s": false }),
                    "{label}"
                );
            }
            drop(sb);
        }

        for n in [2041usize, 2042] {
            let z = zeros(n);
            let src = format!(
                r#"function Field(props){{const [x,setX]=useState(true);const [z,setZ]=useState(false);return <Column key="col">{{(x||z)&&props.visible?<Switch key={{true?"s"+1:[{z}].length}} label="S" checked={{x}} onChange={{setX}}/>:null}}<Button key="show" label="Show" onPress={{()=>setZ(true)}}/></Column>;}}function Outer(props){{const [v,setV]=useState(true);return <Field key="f" visible={{v}}/>;}}function App(){{return <Panel title="P"><Outer key="o1"/><Button key="submit" label="Go" onPress={{()=>submit()}}/></Panel>;}}"#
            );
            let mut sb = new_sandbox();
            let r1 = sb
                .handle_step(StepBody::Source {
                    attempt: 0,
                    offset: 0,
                    chunk: src.clone(),
                    eof: false,
                })
                .unwrap();
            let s_id = find_non_col(&r1["frame"], "s1")["id"]
                .as_str()
                .unwrap()
                .to_owned();
            let show_id = find_non_col(&r1["frame"], "show")["id"]
                .as_str()
                .unwrap()
                .to_owned();
            let submit_id = find_non_col(&r1["frame"], "submit")["id"]
                .as_str()
                .unwrap()
                .to_owned();
            sb.handle_step(StepBody::Accept { rev: 1 }).unwrap();
            sb.handle_step(StepBody::Event {
                rev: 1,
                event_seq: 1,
                id: s_id.clone(),
                binding: format!("tok_{s_id}_change"),
                name: EventName::Change,
                value: Some(ScalarValue::Bool(false)),
            })
            .unwrap();
            sb.handle_step(StepBody::Accept { rev: 2 }).unwrap();
            let r3 = sb
                .handle_step(StepBody::Source {
                    attempt: 0,
                    offset: src.len() as u32,
                    chunk: String::new(),
                    eof: true,
                })
                .unwrap();
            assert_eq!(r3["frame"]["final"], true, "key{n} empty EOF must succeed");
            sb.handle_step(StepBody::Accept { rev: 3 }).unwrap();
            sb.handle_step(StepBody::Event {
                rev: 3,
                event_seq: 2,
                id: show_id.clone(),
                binding: format!("tok_{show_id}_press"),
                name: EventName::Press,
                value: None,
            })
            .unwrap();
            sb.handle_step(StepBody::Accept { rev: 4 }).unwrap();
            sb.handle_step(StepBody::Event {
                rev: 4,
                event_seq: 3,
                id: submit_id.clone(),
                binding: format!("tok_{submit_id}_press"),
                name: EventName::Press,
                value: None,
            })
            .unwrap();
            let out = sb.handle_step(StepBody::Accept { rev: 5 }).unwrap();
            assert_eq!(
                out["actions"][0]["values"],
                json!({ "s1": false }),
                "key{n}"
            );
            drop(sb);
        }
    }

    let (live, peak) = vm_metrics();
    assert_eq!(live, 0);
    assert!(peak <= 1);
}

#[test]
fn review_round11_all_findings() {
    let _g = VM_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    reset_peak_vm_metric();

    let find_non_col = |frame: &Value, target_key: &str| -> Value {
        fn walk(node: &Value, target_key: &str) -> Option<Value> {
            let t = node.get("type").and_then(Value::as_str).unwrap_or("");
            if node.get("key").and_then(Value::as_str) == Some(target_key) && t != "Column" {
                return Some(node.clone());
            }
            if let Some(ch) = node.get("children").and_then(Value::as_array) {
                for c in ch {
                    if let Some(found) = walk(c, target_key) {
                        return Some(found);
                    }
                }
            }
            None
        }
        walk(&frame["root"], target_key).unwrap_or_else(|| panic!("missing key {target_key}"))
    };

    let run_repair_case = |label: &str,
                           src0: &str,
                           src1: &str,
                           target_key: &str,
                           edit_val: ScalarValue,
                           show_key: &str,
                           expect_reject: bool,
                           expected_submit: Option<Value>| {
        let mut sb = IntelligentUiSandbox::new(
            "s".into(),
            "e".into(),
            vec![],
            Arc::new(AtomicBool::new(false)),
        )
        .unwrap();
        let r1 = sb
            .handle_step(StepBody::Source {
                attempt: 0,
                offset: 0,
                chunk: src0.into(),
                eof: true,
            })
            .unwrap();
        let target_id = find_non_col(&r1["frame"], target_key)["id"]
            .as_str()
            .unwrap()
            .to_owned();
        let show_id = find_non_col(&r1["frame"], show_key)["id"]
            .as_str()
            .unwrap()
            .to_owned();
        let submit_id = find_non_col(&r1["frame"], "submit")["id"]
            .as_str()
            .unwrap()
            .to_owned();
        sb.handle_step(StepBody::Accept { rev: 1 }).unwrap();
        sb.handle_step(StepBody::Event {
            rev: 1,
            event_seq: 1,
            id: target_id.clone(),
            binding: format!("tok_{target_id}_change"),
            name: EventName::Change,
            value: Some(edit_val),
        })
        .unwrap();
        sb.handle_step(StepBody::Accept { rev: 2 }).unwrap();
        let repair_res = sb.handle_step(StepBody::Source {
            attempt: 1,
            offset: 0,
            chunk: src1.into(),
            eof: true,
        });
        if expect_reject {
            let err = repair_res.expect_err(&format!("{label} must reject repair"));
            assert_eq!(
                err.code,
                FailureCode::Text("E_EDIT_CONFLICT".into()),
                "{label}"
            );
            let snap = sb.handle_step(StepBody::Snapshot {}).unwrap();
            assert_eq!(snap["frame"]["rev"], 2, "{label} must keep rev=2");
        } else {
            repair_res.unwrap_or_else(|e| panic!("{label} must allow repair: {e:?}"));
            sb.handle_step(StepBody::Accept { rev: 3 }).unwrap();
            sb.handle_step(StepBody::Event {
                rev: 3,
                event_seq: 2,
                id: show_id.clone(),
                binding: format!("tok_{show_id}_press"),
                name: EventName::Press,
                value: None,
            })
            .unwrap();
            sb.handle_step(StepBody::Accept { rev: 4 }).unwrap();
            sb.handle_step(StepBody::Event {
                rev: 4,
                event_seq: 3,
                id: submit_id.clone(),
                binding: format!("tok_{submit_id}_press"),
                name: EventName::Press,
                value: None,
            })
            .unwrap();
            let out = sb.handle_step(StepBody::Accept { rev: 5 }).unwrap();
            if let Some(exp) = expected_submit {
                assert_eq!(out["actions"][0]["values"], exp, "{label}");
            }
        }
        drop(sb);
    };

    let run_empty_eof_case = |label: &str,
                              src: &str,
                              target_key: &str,
                              edit_val: ScalarValue,
                              show_key: &str,
                              expected_submit: Value| {
        let mut sb = IntelligentUiSandbox::new(
            "s".into(),
            "e".into(),
            vec![],
            Arc::new(AtomicBool::new(false)),
        )
        .unwrap();
        let r1 = sb
            .handle_step(StepBody::Source {
                attempt: 0,
                offset: 0,
                chunk: src.into(),
                eof: false,
            })
            .unwrap();
        let target_id = find_non_col(&r1["frame"], target_key)["id"]
            .as_str()
            .unwrap()
            .to_owned();
        sb.handle_step(StepBody::Accept { rev: 1 }).unwrap();
        sb.handle_step(StepBody::Event {
            rev: 1,
            event_seq: 1,
            id: target_id.clone(),
            binding: format!("tok_{target_id}_change"),
            name: EventName::Change,
            value: Some(edit_val),
        })
        .unwrap();
        sb.handle_step(StepBody::Accept { rev: 2 }).unwrap();
        let r3 = sb
            .handle_step(StepBody::Source {
                attempt: 0,
                offset: src.len() as u32,
                chunk: String::new(),
                eof: true,
            })
            .unwrap_or_else(|e| panic!("{label} empty EOF must succeed: {e:?}"));
        assert_eq!(r3["frame"]["final"], true, "{label}");
        sb.handle_step(StepBody::Accept { rev: 3 }).unwrap();
        let snap3 = sb.handle_step(StepBody::Snapshot {}).unwrap();
        let show_id = find_non_col(&snap3["frame"], show_key)["id"]
            .as_str()
            .unwrap()
            .to_owned();
        let submit_id = find_non_col(&snap3["frame"], "submit")["id"]
            .as_str()
            .unwrap()
            .to_owned();
        sb.handle_step(StepBody::Event {
            rev: 3,
            event_seq: 2,
            id: show_id.clone(),
            binding: format!("tok_{show_id}_press"),
            name: EventName::Press,
            value: None,
        })
        .unwrap();
        sb.handle_step(StepBody::Accept { rev: 4 }).unwrap();
        sb.handle_step(StepBody::Event {
            rev: 4,
            event_seq: 3,
            id: submit_id.clone(),
            binding: format!("tok_{submit_id}_press"),
            name: EventName::Press,
            value: None,
        })
        .unwrap();
        let out = sb.handle_step(StepBody::Accept { rev: 5 }).unwrap();
        assert_eq!(out["actions"][0]["values"], expected_submit, "{label}");
        drop(sb);
    };

    // P0-1: Direct primitive map (`remove`, `rename`, `intact`, `rawvistrue`, `rawvisfalse`, `rawboundtrue`, `rawboundfalse`).
    let raw_sw_base = r#"function App(){const [x,setX]=useState(true);const [z,setZ]=useState(false);const data=[{id:"a",show:true,max:10}];return <Panel title="P">{data.map(t=><Column key={t.id}>{(x||z)&&t.show?<Switch key={t.id} label="S" checked={x} onChange={setX}/>:null}<Button key="show" label="Show" onPress={()=>setZ(true)}/></Column>)}<Button key="submit" label="Go" onPress={()=>submit()}/></Panel>;}"#;
    let raw_sw_remove = r#"function App(){const [x,setX]=useState(true);const [z,setZ]=useState(false);const data=[];return <Panel title="P">{data.map(t=><Column key={t.id}>{(x||z)&&t.show?<Switch key={t.id} label="S" checked={x} onChange={setX}/>:null}<Button key="show" label="Show" onPress={()=>setZ(true)}/></Column>)}<Button key="submit" label="Go" onPress={()=>submit()}/></Panel>;}"#;
    let raw_sw_rename = r#"function App(){const [x,setX]=useState(true);const [z,setZ]=useState(false);const data=[{id:"b",show:true,max:10}];return <Panel title="P">{data.map(t=><Column key={t.id}>{(x||z)&&t.show?<Switch key={t.id} label="S" checked={x} onChange={setX}/>:null}<Button key="show" label="Show" onPress={()=>setZ(true)}/></Column>)}<Button key="submit" label="Go" onPress={()=>submit()}/></Panel>;}"#;
    let raw_sw_hide = r#"function App(){const [x,setX]=useState(true);const [z,setZ]=useState(false);const data=[{id:"a",show:false,max:10}];return <Panel title="P">{data.map(t=><Column key={t.id}>{(x||z)&&t.show?<Switch key={t.id} label="S" checked={x} onChange={setX}/>:null}<Button key="show" label="Show" onPress={()=>setZ(true)}/></Column>)}<Button key="submit" label="Go" onPress={()=>submit()}/></Panel>;}"#;
    run_repair_case(
        "remove",
        raw_sw_base,
        raw_sw_remove,
        "a",
        ScalarValue::Bool(false),
        "show",
        true,
        None,
    );
    run_repair_case(
        "rename",
        raw_sw_base,
        raw_sw_rename,
        "a",
        ScalarValue::Bool(false),
        "show",
        true,
        None,
    );
    run_repair_case(
        "rawvistrue",
        raw_sw_base,
        raw_sw_hide,
        "a",
        ScalarValue::Bool(false),
        "show",
        true,
        None,
    );
    run_repair_case(
        "intact/rawvisfalse",
        raw_sw_base,
        raw_sw_base,
        "a",
        ScalarValue::Bool(false),
        "show",
        false,
        Some(json!({ "a": false })),
    );

    let raw_sl_base = r#"function App(){const [x,setX]=useState(1);const [z,setZ]=useState(false);const data=[{id:"a",show:true,max:10}];return <Panel title="P">{data.map(t=><Column key={t.id}>{x>0||z?<Slider key={t.id} label="S" value={x} min={0} max={t.max} step={1} onChange={setX}/>:null}<Button key="show" label="Show" onPress={()=>setZ(true)}/></Column>)}<Button key="submit" label="Go" onPress={()=>submit()}/></Panel>;}"#;
    let raw_sl_20 = r#"function App(){const [x,setX]=useState(1);const [z,setZ]=useState(false);const data=[{id:"a",show:true,max:20}];return <Panel title="P">{data.map(t=><Column key={t.id}>{x>0||z?<Slider key={t.id} label="S" value={x} min={0} max={t.max} step={1} onChange={setX}/>:null}<Button key="show" label="Show" onPress={()=>setZ(true)}/></Column>)}<Button key="submit" label="Go" onPress={()=>submit()}/></Panel>;}"#;
    run_repair_case(
        "rawboundtrue",
        raw_sl_base,
        raw_sl_20,
        "a",
        ScalarValue::Number(0.0),
        "show",
        true,
        None,
    );
    run_repair_case(
        "rawboundfalse",
        raw_sl_base,
        raw_sl_base,
        "a",
        ScalarValue::Number(0.0),
        "show",
        false,
        Some(json!({ "a": 0 })),
    );

    // P0-2: Deeply nested props (12 & 14 levels), object identity, and undefined vs null.
    for depth in [12usize, 14] {
        let access = vec!["p"; depth].join(".");
        let wrap_open = vec!["{p:"; depth].join("");
        let wrap_close = vec!["}"; depth].join("");
        let vis0 = format!(
            "function Field(props){{const [x,setX]=useState(true);const [z,setZ]=useState(false);const [v,setV]=useState(true);return <Column key={{props.name}}>{{(x||z)&&props.item.{access}.show?<Switch key={{props.name}} label=\"S\" checked={{x}} onChange={{setX}}/>:null}}<Button key={{props.name+\"show\"}} label=\"Show\" onPress={{()=>setZ(true)}}/></Column>;}}function App(){{const data=[{{id:\"a\",show:true}},{{id:\"b\",show:true}}];return <Panel title=\"P\">{{data.map(t=><Field key={{t.id}} name={{t.id}} item={{{wrap_open}t{wrap_close}}}/>)}}<Button key=\"submit\" label=\"Go\" onPress={{()=>submit()}}/></Panel>;}}"
        );
        let vis1 = vis0.replace(r#"{id:"a",show:true}"#, r#"{id:"a",show:false}"#);
        run_repair_case(
            &format!("deepvis{depth}"),
            &vis0,
            &vis1,
            "a",
            ScalarValue::Bool(false),
            "ashow",
            true,
            None,
        );
        run_repair_case(
            &format!("deepvis{depth}same"),
            &vis0,
            &vis0,
            "a",
            ScalarValue::Bool(false),
            "ashow",
            false,
            Some(json!({ "a": false, "b": true })),
        );

        let bnd0 = format!(
            "function Field(props){{const [x,setX]=useState(1);const [z,setZ]=useState(false);const [v,setV]=useState(true);return <Column key={{props.name}}>{{x>0||z?<Slider key={{props.name}} label=\"S\" value={{x}} min={{0}} max={{props.item.{access}.max}} step={{1}} onChange={{setX}}/>:null}}<Button key={{props.name+\"show\"}} label=\"Show\" onPress={{()=>setZ(true)}}/></Column>;}}function App(){{const data=[{{id:\"a\",max:10}},{{id:\"b\",max:10}}];return <Panel title=\"P\">{{data.map(t=><Field key={{t.id}} name={{t.id}} item={{{wrap_open}t{wrap_close}}}/>)}}<Button key=\"submit\" label=\"Go\" onPress={{()=>submit()}}/></Panel>;}}"
        );
        let bnd1 = bnd0.replace(r#"{id:"a",max:10}"#, r#"{id:"a",max:20}"#);
        run_repair_case(
            &format!("deepbound{depth}"),
            &bnd0,
            &bnd1,
            "a",
            ScalarValue::Number(0.0),
            "ashow",
            true,
            None,
        );
        run_repair_case(
            &format!("deepbound{depth}same"),
            &bnd0,
            &bnd0,
            "a",
            ScalarValue::Number(0.0),
            "ashow",
            false,
            Some(json!({ "a": 0, "b": 1 })),
        );
    }

    let id0 = r#"function Field(props){const [x,setX]=useState(true);const [z,setZ]=useState(false);const [v,setV]=useState(true);return <Column key={props.name}>{(x||z)&&props.p===props.q?<Switch key={props.name} label="S" checked={x} onChange={setX}/>:null}<Button key={props.name+"show"} label="Show" onPress={()=>setZ(true)}/></Column>;}function App(){const q={ok:true};const r={ok:true};const data=[{id:"a",p:q,q:q},{id:"b",p:q,q:q}];return <Panel title="P">{data.map(t=><Field key={t.id} name={t.id} p={t.p} q={t.q}/>)}<Button key="submit" label="Go" onPress={()=>submit()}/></Panel>;}"#;
    let id1 = r#"function Field(props){const [x,setX]=useState(true);const [z,setZ]=useState(false);const [v,setV]=useState(true);return <Column key={props.name}>{(x||z)&&props.p===props.q?<Switch key={props.name} label="S" checked={x} onChange={setX}/>:null}<Button key={props.name+"show"} label="Show" onPress={()=>setZ(true)}/></Column>;}function App(){const q={ok:true};const r={ok:true};const data=[{id:"a",p:q,q:r},{id:"b",p:q,q:q}];return <Panel title="P">{data.map(t=><Field key={t.id} name={t.id} p={t.p} q={t.q}/>)}<Button key="submit" label="Go" onPress={()=>submit()}/></Panel>;}"#;
    run_repair_case(
        "identitytrue",
        id0,
        id1,
        "a",
        ScalarValue::Bool(false),
        "ashow",
        true,
        None,
    );
    run_repair_case(
        "identityfalse",
        id0,
        id0,
        "a",
        ScalarValue::Bool(false),
        "ashow",
        false,
        Some(json!({ "a": false, "b": true })),
    );

    let und0 = r#"function Field(props){const [x,setX]=useState(true);const [z,setZ]=useState(false);const [v,setV]=useState(true);return <Column key={props.name}>{(x||z)&&props.visible[0]!==null?<Switch key={props.name} label="S" checked={x} onChange={setX}/>:null}<Button key={props.name+"show"} label="Show" onPress={()=>setZ(true)}/></Column>;}function App(){const data=[{id:"a",show:[{}.missing]},{id:"b",show:[true]}];return <Panel title="P">{data.map(t=><Field key={t.id} name={t.id} visible={t.show}/>)}<Button key="submit" label="Go" onPress={()=>submit()}/></Panel>;}"#;
    let und1 = r#"function Field(props){const [x,setX]=useState(true);const [z,setZ]=useState(false);const [v,setV]=useState(true);return <Column key={props.name}>{(x||z)&&props.visible[0]!==null?<Switch key={props.name} label="S" checked={x} onChange={setX}/>:null}<Button key={props.name+"show"} label="Show" onPress={()=>setZ(true)}/></Column>;}function App(){const data=[{id:"a",show:[null]},{id:"b",show:[true]}];return <Panel title="P">{data.map(t=><Field key={t.id} name={t.id} visible={t.show}/>)}<Button key="submit" label="Go" onPress={()=>submit()}/></Panel>;}"#;
    run_repair_case(
        "undeftrue",
        und0,
        und1,
        "a",
        ScalarValue::Bool(false),
        "ashow",
        true,
        None,
    );
    run_repair_case(
        "undeffalse",
        und0,
        und0,
        "a",
        ScalarValue::Bool(false),
        "ashow",
        false,
        Some(json!({ "a": false, "b": true })),
    );

    // P1-1: Unrelated ancestor props (`note` / `label`) must NOT reject empty EOF or repair.
    let anc_note_eof_new = r#"function Field(props){const [x,setX]=useState(1);const [z,setZ]=useState(false);const [v,setV]=useState(true);return <Column key={props.name}>{x>0||z?<Slider key={props.name} label="S" value={x} min={0} max={props.limit} step={1} onChange={setX}/>:null}<Button key={props.name+"show"} label="Show" onPress={()=>setZ(true)}/></Column>;}function App(){const [note,setNote]=useState("Old");useEffect(()=>{setNote("New");},[]);const data=[{"id":"a","max":10},{"id":"b","max":10}];return <Panel title="P">{data.map(t=><Field key={t.id} name={t.id} limit={t.max} note={note}/>)}<Button key="submit" label="Go" onPress={()=>submit()}/></Panel>;}"#;
    let anc_note_eof_old = anc_note_eof_new.replace(r#"setNote("New")"#, r#"setNote("Old")"#);
    let anc_label_eof_new = anc_note_eof_new.replace(r#"label="S""#, r#"label={props.note}"#);
    let anc_label_eof_old = anc_label_eof_new.replace(r#"setNote("New")"#, r#"setNote("Old")"#);
    run_empty_eof_case(
        "ancnotetrue",
        anc_note_eof_new,
        "a",
        ScalarValue::Number(0.0),
        "ashow",
        json!({ "a": 0, "b": 1 }),
    );
    run_empty_eof_case(
        "ancnotefalse",
        &anc_note_eof_old,
        "a",
        ScalarValue::Number(0.0),
        "ashow",
        json!({ "a": 0, "b": 1 }),
    );
    run_empty_eof_case(
        "anclabeltrue",
        &anc_label_eof_new,
        "a",
        ScalarValue::Number(0.0),
        "ashow",
        json!({ "a": 0, "b": 1 }),
    );
    run_empty_eof_case(
        "anclabelfalse",
        &anc_label_eof_old,
        "a",
        ScalarValue::Number(0.0),
        "ashow",
        json!({ "a": 0, "b": 1 }),
    );

    let anc_note0 = r#"function Field(props){const [x,setX]=useState(1);const [z,setZ]=useState(false);const [v,setV]=useState(true);return <Column key={props.name}>{x>0||z?<Slider key={props.name} label="S" value={x} min={0} max={props.limit} step={1} onChange={setX}/>:null}<Button key={props.name+"show"} label="Show" onPress={()=>setZ(true)}/></Column>;}function App(){const data=[{"id":"a","max":10},{"id":"b","max":10}];return <Panel title="P">{data.map(t=><Field key={t.id} name={t.id} limit={t.max} note="Old"/>)}<Button key="submit" label="Go" onPress={()=>submit()}/></Panel>;}"#;
    let anc_note1 = anc_note0.replace(r#"note="Old""#, r#"note="New""#);
    let anc_label0 = anc_note0.replace(r#"label="S""#, r#"label={props.note}"#);
    let anc_label1 = anc_label0.replace(r#"note="Old""#, r#"note="New""#);
    let whole0 = r#"function Field(props){const [x,setX]=useState(true);const [z,setZ]=useState(false);const [v,setV]=useState(true);return <Column key={props.name}>{(x||z)&&props.row.show?<Switch key={props.name} label="S" checked={x} onChange={setX}/>:null}<Button key={props.name+"show"} label="Show" onPress={()=>setZ(true)}/></Column>;}function App(){const data=[{id:"a",show:true,note:"old"},{id:"b",show:true}];return <Panel title="P">{data.map(t=><Field key={t.id} name={t.id} row={t}/>)}<Button key="submit" label="Go" onPress={()=>submit()}/></Panel>;}"#;
    let whole1 = whole0.replace(r#"note:"old""#, r#"note:"new""#);
    run_repair_case(
        "ancnote",
        anc_note0,
        &anc_note1,
        "a",
        ScalarValue::Number(0.0),
        "ashow",
        false,
        Some(json!({ "a": 0, "b": 1 })),
    );
    run_repair_case(
        "anclabel",
        &anc_label0,
        &anc_label1,
        "a",
        ScalarValue::Number(0.0),
        "ashow",
        false,
        Some(json!({ "a": 0, "b": 1 })),
    );
    run_repair_case(
        "wholetrue",
        whole0,
        &whole1,
        "a",
        ScalarValue::Bool(false),
        "ashow",
        false,
        Some(json!({ "a": false, "b": true })),
    );

    // P1-2: `snapshot_accounting_r11` — 8 LineItems sharing large `meta` must NOT bloat internal metadata.
    for repeat in [1usize, 4, 12, 16, 24] {
        let mut sb = IntelligentUiSandbox::new(
            "s".into(),
            "e".into(),
            vec![],
            Arc::new(AtomicBool::new(false)),
        )
        .unwrap();
        let obj = (0..32)
            .map(|i| format!("option_display_name_group_{i}:[]"))
            .collect::<Vec<_>>()
            .join(",");
        let items = (0..8)
            .map(|i| format!("\"row{i}\""))
            .collect::<Vec<_>>()
            .join(",");
        let row = vec!["meta"; repeat].join(",");
        let src = format!(
            "function LineItem(props){{return <Text key={{props.name}}>{{props.name}}</Text>;}}function App(){{const meta={{{obj}}};const choices=[{row}];const rows=[{items}];return <Panel title=\"P\">{{rows.map(t=><LineItem key={{t}} name={{t}} choices={{choices}}/>)}}</Panel>;}}"
        );
        let res = sb
            .handle_step(StepBody::Source {
                attempt: 0,
                offset: 0,
                chunk: src,
                eof: true,
            })
            .unwrap_or_else(|e| panic!("snapshot_accounting_r11 repeat={repeat} failed: {e:?}"));
        assert!(
            res.to_string().len() < 8192,
            "snapshot_accounting_r11 repeat={repeat} response too large: {}",
            res.to_string().len()
        );
        sb.handle_step(StepBody::Accept { rev: 1 }).unwrap();
        assert_eq!(sb.witness_counts_for_test(), (0, 0));
        drop(sb);
    }

    // P1-2 (Round 12): Legitimate `List` witness budget boundary (12 rows pass; 14 & 16 hit
    // `ui.reconciler / E_LIMIT_EXCEEDED / serialized payload exceeds budget` and keep rev=1).
    for (row_count, expect_ok) in [(12usize, true), (14, false), (16, false)] {
        let mut sb = IntelligentUiSandbox::new(
            "s".into(),
            "e".into(),
            vec![],
            Arc::new(AtomicBool::new(false)),
        )
        .unwrap();
        let ok_src = r#"function App(){const [v,setV]=useState("opt_0_0123456789abcdef");const [show,setShow]=useState(false);return <Panel title="P"><Text>OK</Text></Panel>;}"#;
        sb.handle_step(StepBody::Source {
            attempt: 0,
            offset: 0,
            chunk: ok_src.into(),
            eof: true,
        })
        .unwrap();
        sb.handle_step(StepBody::Accept { rev: 1 }).unwrap();
        let opts = (0..4)
            .map(|i| format!("{{label:\"L\",value:\"opt_{i}_0123456789abcdef\"}}"))
            .collect::<Vec<_>>()
            .join(",");
        let opts_arr = format!("[{opts}]");
        let mut cols = String::new();
        for c in 0..8 {
            cols.push_str(&format!(
                "{{show?<Segments key={{t+\"s{c}\"}} label=\"S\" value={{v}} options={{{opts_arr}}} onChange={{setV}}/>:null}}"
            ));
        }
        let rows = (0..row_count)
            .map(|i| format!("\"r{i}\""))
            .collect::<Vec<_>>()
            .join(",");
        let bloat_src = format!(
            "function App(){{const [v,setV]=useState(\"opt_0_0123456789abcdef\");const [show,setShow]=useState(false);const rows=[{rows}];return <Panel title=\"P\"><List key=\"l\">{{rows.map(t=><Column key={{t}}>{cols}</Column>)}}</List><Text>Ok</Text></Panel>;}}"
        );
        let res = sb.handle_step(StepBody::Source {
            attempt: 1,
            offset: 0,
            chunk: bloat_src,
            eof: true,
        });
        if expect_ok {
            res.unwrap_or_else(|e| panic!("row_count={row_count} must fit witness budget: {e:?}"));
        } else {
            let err = res.expect_err(&format!(
                "row_count={row_count} must hit witness payload budget"
            ));
            assert_eq!(err.stage, "ui.reconciler", "row_count={row_count}");
            assert_eq!(
                err.code,
                FailureCode::Text("E_LIMIT_EXCEEDED".into()),
                "row_count={row_count}"
            );
            assert!(
                err.reason.contains("serialized payload exceeds budget"),
                "unexpected reason for row_count={row_count}: {}",
                err.reason
            );
            let snap = sb.handle_step(StepBody::Snapshot {}).unwrap();
            assert_eq!(snap["frame"]["rev"], 1, "prior snapshot must be preserved");
        }
        drop(sb);
    }

    // Extra edge cases: const-aliased guard & custom-component map remove.
    let alias_eof = r#"function App(){const [x,setX]=useState(true);const [z,setZ]=useState(false);const vis=(x||z)&&true;return <Panel title="P">{vis?<Switch key="a" label="S" checked={x} onChange={setX}/>:null}<Button key="show" label="Show" onPress={()=>setZ(true)}/><Button key="submit" label="Go" onPress={()=>submit()}/></Panel>;}"#;
    run_empty_eof_case(
        "constAliasGuardEof",
        alias_eof,
        "a",
        ScalarValue::Bool(false),
        "show",
        json!({ "a": false }),
    );

    let comp_map0 = r#"function Field(props){const [x,setX]=useState(true);const [z,setZ]=useState(false);return <Column key={props.name}>{(x||z)?<Switch key={props.name} label="S" checked={x} onChange={setX}/>:null}<Button key={props.name+"show"} label="Show" onPress={()=>setZ(true)}/></Column>;}function App(){const data=[{id:"a"}];return <Panel title="P">{data.map(t=><Field key={t.id} name={t.id}/>)}<Button key="submit" label="Go" onPress={()=>submit()}/></Panel>;}"#;
    let comp_map_rm = r#"function Field(props){const [x,setX]=useState(true);const [z,setZ]=useState(false);return <Column key={props.name}>{(x||z)?<Switch key={props.name} label="S" checked={x} onChange={setX}/>:null}<Button key={props.name+"show"} label="Show" onPress={()=>setZ(true)}/></Column>;}function App(){const data=[];return <Panel title="P">{data.map(t=><Field key={t.id} name={t.id}/>)}<Button key="submit" label="Go" onPress={()=>submit()}/></Panel>;}"#;
    run_repair_case(
        "compMapRemove",
        comp_map0,
        comp_map_rm,
        "a",
        ScalarValue::Bool(false),
        "ashow",
        true,
        None,
    );

    let (live, peak) = vm_metrics();
    assert_eq!(live, 0);
    assert!(peak <= 1);
}

#[test]
fn review_round12_all_findings() {
    let _g = VM_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    reset_peak_vm_metric();

    let find_non_col = |frame: &Value, target_key: &str| -> Value {
        fn walk(node: &Value, target_key: &str) -> Option<Value> {
            let t = node.get("type").and_then(Value::as_str).unwrap_or("");
            if node.get("key").and_then(Value::as_str) == Some(target_key) && t != "Column" {
                return Some(node.clone());
            }
            if let Some(ch) = node.get("children").and_then(Value::as_array) {
                for c in ch {
                    if let Some(found) = walk(c, target_key) {
                        return Some(found);
                    }
                }
            }
            None
        }
        walk(&frame["root"], target_key).unwrap_or_else(|| panic!("missing key {target_key}"))
    };

    let run_repair_case = |label: &str,
                           src0: &str,
                           src1: &str,
                           target_key: &str,
                           edit_val: ScalarValue,
                           show_key: &str,
                           expect_reject: bool,
                           expected_submit: Option<Value>| {
        let mut sb = IntelligentUiSandbox::new(
            "s".into(),
            "e".into(),
            vec![],
            Arc::new(AtomicBool::new(false)),
        )
        .unwrap();
        let r1 = sb
            .handle_step(StepBody::Source {
                attempt: 0,
                offset: 0,
                chunk: src0.into(),
                eof: true,
            })
            .unwrap();
        let target_id = find_non_col(&r1["frame"], target_key)["id"]
            .as_str()
            .unwrap()
            .to_owned();
        let show_id = find_non_col(&r1["frame"], show_key)["id"]
            .as_str()
            .unwrap()
            .to_owned();
        let submit_id = find_non_col(&r1["frame"], "submit")["id"]
            .as_str()
            .unwrap()
            .to_owned();
        sb.handle_step(StepBody::Accept { rev: 1 }).unwrap();
        sb.handle_step(StepBody::Event {
            rev: 1,
            event_seq: 1,
            id: target_id.clone(),
            binding: format!("tok_{target_id}_change"),
            name: EventName::Change,
            value: Some(edit_val),
        })
        .unwrap();
        sb.handle_step(StepBody::Accept { rev: 2 }).unwrap();
        let repair_res = sb.handle_step(StepBody::Source {
            attempt: 1,
            offset: 0,
            chunk: src1.into(),
            eof: true,
        });
        if expect_reject {
            let err = repair_res.expect_err(&format!("{label} must reject repair"));
            assert_eq!(
                err.code,
                FailureCode::Text("E_EDIT_CONFLICT".into()),
                "{label}"
            );
            let snap = sb.handle_step(StepBody::Snapshot {}).unwrap();
            assert_eq!(snap["frame"]["rev"], 2, "{label} must keep rev=2");
        } else {
            repair_res.unwrap_or_else(|e| panic!("{label} must allow repair: {e:?}"));
            sb.handle_step(StepBody::Accept { rev: 3 }).unwrap();
            sb.handle_step(StepBody::Event {
                rev: 3,
                event_seq: 2,
                id: show_id.clone(),
                binding: format!("tok_{show_id}_press"),
                name: EventName::Press,
                value: None,
            })
            .unwrap();
            sb.handle_step(StepBody::Accept { rev: 4 }).unwrap();
            sb.handle_step(StepBody::Event {
                rev: 4,
                event_seq: 3,
                id: submit_id.clone(),
                binding: format!("tok_{submit_id}_press"),
                name: EventName::Press,
                value: None,
            })
            .unwrap();
            let out = sb.handle_step(StepBody::Accept { rev: 5 }).unwrap();
            if let Some(exp) = expected_submit {
                assert_eq!(out["actions"][0]["values"], exp, "{label}");
            }
        }
        drop(sb);
    };

    let run_empty_eof_case = |label: &str,
                              src: &str,
                              target_key: &str,
                              edit_val: ScalarValue,
                              show_key: &str,
                              expected_submit: Value| {
        let mut sb = IntelligentUiSandbox::new(
            "s".into(),
            "e".into(),
            vec![],
            Arc::new(AtomicBool::new(false)),
        )
        .unwrap();
        let r1 = sb
            .handle_step(StepBody::Source {
                attempt: 0,
                offset: 0,
                chunk: src.into(),
                eof: false,
            })
            .unwrap();
        let target_id = find_non_col(&r1["frame"], target_key)["id"]
            .as_str()
            .unwrap()
            .to_owned();
        sb.handle_step(StepBody::Accept { rev: 1 }).unwrap();
        sb.handle_step(StepBody::Event {
            rev: 1,
            event_seq: 1,
            id: target_id.clone(),
            binding: format!("tok_{target_id}_change"),
            name: EventName::Change,
            value: Some(edit_val),
        })
        .unwrap();
        sb.handle_step(StepBody::Accept { rev: 2 }).unwrap();
        let r3 = sb
            .handle_step(StepBody::Source {
                attempt: 0,
                offset: src.len() as u32,
                chunk: String::new(),
                eof: true,
            })
            .unwrap_or_else(|e| panic!("{label} empty EOF must succeed: {e:?}"));
        assert_eq!(r3["frame"]["final"], true, "{label}");
        sb.handle_step(StepBody::Accept { rev: 3 }).unwrap();
        let snap3 = sb.handle_step(StepBody::Snapshot {}).unwrap();
        let show_id = find_non_col(&snap3["frame"], show_key)["id"]
            .as_str()
            .unwrap()
            .to_owned();
        let submit_id = find_non_col(&snap3["frame"], "submit")["id"]
            .as_str()
            .unwrap()
            .to_owned();
        sb.handle_step(StepBody::Event {
            rev: 3,
            event_seq: 2,
            id: show_id.clone(),
            binding: format!("tok_{show_id}_press"),
            name: EventName::Press,
            value: None,
        })
        .unwrap();
        sb.handle_step(StepBody::Accept { rev: 4 }).unwrap();
        sb.handle_step(StepBody::Event {
            rev: 4,
            event_seq: 3,
            id: submit_id.clone(),
            binding: format!("tok_{submit_id}_press"),
            name: EventName::Press,
            value: None,
        })
        .unwrap();
        let out = sb.handle_step(StepBody::Accept { rev: 5 }).unwrap();
        assert_eq!(out["actions"][0]["values"], expected_submit, "{label}");
        drop(sb);
    };

    // P0-1: `fieldeqtrue` / `fieldeqfalse`, `eqtrue` / `eqfalse`, `eq2true` / `eq2false`.
    let feq0 = r#"function Field(props){const [x,setX]=useState(true);const [z,setZ]=useState(false);const [v,setV]=useState(true);return <Column key={props.name}>{(((x||z)&&props.visible)===true)?<Switch key={props.name} label="S" checked={x} onChange={setX}/>:null}<Button key={props.name+"show"} label="Show" onPress={()=>setZ(true)}/></Column>;}function App(){const data=[{id:"a",show:true},{id:"b",show:true}];return <Panel title="P">{data.map(t=><Field key={t.id} name={t.id} visible={t.show}/>)}<Button key="submit" label="Go" onPress={()=>submit()}/></Panel>;}"#;
    let feq1 = feq0.replace(r#"{id:"a",show:true}"#, r#"{id:"a",show:false}"#);
    run_repair_case(
        "fieldeqtrue",
        feq0,
        &feq1,
        "a",
        ScalarValue::Bool(false),
        "ashow",
        true,
        None,
    );
    run_repair_case(
        "fieldeqfalse",
        feq0,
        feq0,
        "a",
        ScalarValue::Bool(false),
        "ashow",
        false,
        Some(json!({ "a": false, "b": true })),
    );

    let eq0 = r#"function App(){const [x,setX]=useState(true);const [z,setZ]=useState(false);const data=[{id:"a",show:true,max:10}];return <Panel title="P">{data.map(t=><Column key={t.id}>{(((x||z)&&t.show)===true)?<Switch key={t.id} label="S" checked={x} onChange={setX}/>:null}<Button key="show" label="Show" onPress={()=>setZ(true)}/></Column>)}<Button key="submit" label="Go" onPress={()=>submit()}/></Panel>;}"#;
    let eq1 = eq0.replace("show:true", "show:false");
    run_repair_case(
        "eqtrue",
        eq0,
        &eq1,
        "a",
        ScalarValue::Bool(false),
        "show",
        true,
        None,
    );
    run_repair_case(
        "eqfalse",
        eq0,
        eq0,
        "a",
        ScalarValue::Bool(false),
        "show",
        false,
        Some(json!({ "a": false })),
    );

    let eq2_0 = r#"function App(){const [x,setX]=useState(true);const [z,setZ]=useState(false);const data=[{id:"a",show:true,max:10}];return <Panel title="P">{data.map(t=><Column key={t.id}>{(((x||z)===t.show)&&(x||z))?<Switch key={t.id} label="S" checked={x} onChange={setX}/>:null}<Button key="show" label="Show" onPress={()=>setZ(true)}/></Column>)}<Button key="submit" label="Go" onPress={()=>submit()}/></Panel>;}"#;
    let eq2_1 = eq2_0.replace("show:true", "show:false");
    run_repair_case(
        "eq2true",
        eq2_0,
        &eq2_1,
        "a",
        ScalarValue::Bool(false),
        "show",
        true,
        None,
    );
    run_repair_case(
        "eq2false",
        eq2_0,
        eq2_0,
        "a",
        ScalarValue::Bool(false),
        "show",
        false,
        Some(json!({ "a": false })),
    );

    // P0-1: `cap14true` / `cap15true` / `fieldcaptrue` (pure literals never consume probe quota).
    for count in [14usize, 15] {
        let trues = vec!["true"; count].join("&&");
        let cap0 = format!(
            "function App(){{const [x,setX]=useState(true);const [z,setZ]=useState(false);const data=[{{id:\"a\",show:true,max:10}}];return <Panel title=\"P\">{{data.map(t=><Column key={{t.id}}>{{((x||z)&&{trues}&&t.show)?<Switch key={{t.id}} label=\"S\" checked={{x}} onChange={{setX}}/>:null}}<Button key=\"show\" label=\"Show\" onPress={{()=>setZ(true)}}/></Column>)}}<Button key=\"submit\" label=\"Go\" onPress={{()=>submit()}}/></Panel>;}}"
        );
        let cap1 = cap0.replace("show:true", "show:false");
        run_repair_case(
            &format!("cap{count}true"),
            &cap0,
            &cap1,
            "a",
            ScalarValue::Bool(false),
            "show",
            true,
            None,
        );
        run_repair_case(
            &format!("cap{count}false"),
            &cap0,
            &cap0,
            "a",
            ScalarValue::Bool(false),
            "show",
            false,
            Some(json!({ "a": false })),
        );
    }
    let trues15 = vec!["true"; 15].join("&&");
    let fcap0 = format!(
        "function Field(props){{const [x,setX]=useState(true);const [z,setZ]=useState(false);return <Column key={{props.name}}>{{((x||z)&&{trues15}&&props.visible)?<Switch key={{props.name}} label=\"S\" checked={{x}} onChange={{setX}}/>:null}}<Button key={{props.name+\"show\"}} label=\"Show\" onPress={{()=>setZ(true)}}/></Column>;}}function App(){{const data=[{{id:\"a\",show:true}},{{id:\"b\",show:true}}];return <Panel title=\"P\">{{data.map(t=><Field key={{t.id}} name={{t.id}} visible={{t.show}}/>)}}<Button key=\"submit\" label=\"Go\" onPress={{()=>submit()}}/></Panel>;}}"
    );
    let fcap1 = fcap0.replace(r#"{id:"a",show:true}"#, r#"{id:"a",show:false}"#);
    run_repair_case(
        "fieldcaptrue",
        &fcap0,
        &fcap1,
        "a",
        ScalarValue::Bool(false),
        "ashow",
        true,
        None,
    );

    // P0-1: `alias62true` / `alias63true` / `alias63false` + mixed binding alias chain.
    for count in [62usize, 63] {
        let mut decls = String::from("const a0=props.visible;");
        for i in 1..count {
            decls.push_str(&format!("const a{i}=a{};", i - 1));
        }
        let last = format!("a{}", count - 1);
        let al0 = format!(
            "function Field(props){{const [x,setX]=useState(true);const [z,setZ]=useState(false);const [v,setV]=useState(true);{decls}return <Column key={{props.name}}>{{(x||z)&&{last}?<Switch key={{props.name}} label=\"S\" checked={{x}} onChange={{setX}}/>:null}}<Button key={{props.name+\"show\"}} label=\"Show\" onPress={{()=>setZ(true)}}/></Column>;}}function App(){{const data=[{{id:\"a\",show:true}},{{id:\"b\",show:true}}];return <Panel title=\"P\">{{data.map(t=><Field key={{t.id}} name={{t.id}} visible={{t.show}}/>)}}<Button key=\"submit\" label=\"Go\" onPress={{()=>submit()}}/></Panel>;}}"
        );
        let al1 = al0.replace(r#"{id:"a",show:true}"#, r#"{id:"a",show:false}"#);
        run_repair_case(
            &format!("alias{count}true"),
            &al0,
            &al1,
            "a",
            ScalarValue::Bool(false),
            "ashow",
            true,
            None,
        );
        run_repair_case(
            &format!("alias{count}false"),
            &al0,
            &al0,
            "a",
            ScalarValue::Bool(false),
            "ashow",
            false,
            Some(json!({ "a": false, "b": true })),
        );
    }

    // P0-1 / P1-2 (Round 13): Fail-closed when real external probes exceed MAX_WITNESS_PROBES (32).
    // Note: local `useState` slots (`z`, `x`) do NOT consume external probe quota, so `t.id` +
    // 30 `t.bN` items + `t.show` = 32 probes (exact fit, caught by visibility guard diff), while
    // `t.id` + 31 `t.bN` items + `t.show` = 33 probes (overflow, MUST fail closed with
    // `probe witness is incomplete`).
    {
        let build_balanced_cap_src = |n: usize, show_expr: &str, submit_label: &str| {
            let mut fields = String::new();
            let mut conds = Vec::with_capacity(n);
            for i in 0..n {
                fields.push_str(&format!(",b{i}:true"));
                conds.push(format!("(x||t.b{i})"));
            }
            let mut level = conds;
            while level.len() > 1 {
                let mut next = Vec::with_capacity(level.len().div_ceil(2));
                let mut i = 0;
                while i < level.len() {
                    if i + 1 < level.len() {
                        next.push(format!("({}&&{})", level[i], level[i + 1]));
                    } else {
                        next.push(level[i].clone());
                    }
                    i += 2;
                }
                level = next;
            }
            let joined = level.pop().unwrap();
            format!(
                "function App(){{const [x,setX]=useState(true);const [z,setZ]=useState(false);const [v,setV]=useState(true);const data=[{{id:\"a\",show:{show_expr}{fields}}}];return <Panel title=\"P\">{{data.map(t=><Column key={{t.id}}>{{((x||z)&&{joined}&&t.show)?<Switch key={{t.id}} label=\"S\" checked={{x}} onChange={{setX}}/>:null}}<Button key=\"show\" label=\"Show\" onPress={{()=>setZ(true)}}/></Column>)}}<Button key=\"submit\" label=\"{submit_label}\" onPress={{()=>submit()}}/></Panel>;}}"
            )
        };
        let run_cap_repair = |label: &str, n: usize, expect_reason: &str| {
            let src0 = build_balanced_cap_src(n, "v", "Go");
            let src1 = build_balanced_cap_src(n, "false", "Go2");
            let mut sb = IntelligentUiSandbox::new(
                "s".into(),
                "e".into(),
                vec![],
                Arc::new(AtomicBool::new(false)),
            )
            .unwrap();
            let r1 = sb
                .handle_step(StepBody::Source {
                    attempt: 0,
                    offset: 0,
                    chunk: src0,
                    eof: true,
                })
                .unwrap();
            let target_id = find_non_col(&r1["frame"], "a")["id"]
                .as_str()
                .unwrap()
                .to_owned();
            sb.handle_step(StepBody::Accept { rev: 1 }).unwrap();
            sb.handle_step(StepBody::Event {
                rev: 1,
                event_seq: 1,
                id: target_id.clone(),
                binding: format!("tok_{target_id}_change"),
                name: EventName::Change,
                value: Some(ScalarValue::Bool(false)),
            })
            .unwrap();
            sb.handle_step(StepBody::Accept { rev: 2 }).unwrap();
            let err = sb
                .handle_step(StepBody::Source {
                    attempt: 1,
                    offset: 0,
                    chunk: src1,
                    eof: true,
                })
                .expect_err(&format!("{label} must reject repair"));
            assert_eq!(err.stage, "ui.reconciler", "{label}");
            assert_eq!(
                err.code,
                FailureCode::Text("E_EDIT_CONFLICT".into()),
                "{label}"
            );
            assert!(
                err.reason.contains(expect_reason),
                "{label}: expected reason containing {expect_reason:?}, got {:?}",
                err.reason
            );
            let snap = sb.handle_step(StepBody::Snapshot {}).unwrap();
            assert_eq!(snap["frame"]["rev"], 2, "{label} must keep rev=2");
            drop(sb);
        };
        run_cap_repair(
            "repair30true",
            30,
            "visibility condition changed during update",
        );
        run_cap_repair("repair31true", 31, "probe witness is incomplete");
        run_cap_repair("repair32true", 32, "probe witness is incomplete");
    }

    // P0-2: `compchangedelayed`, `compsamedelayed`, `rawchangedelayed`, `rawsamedelayed`.
    let cd0 = r#"function Field(props){const [x,setX]=useState(1);const [z,setZ]=useState(false);const [v,setV]=useState(true);return <Column key={props.name}>{x>0||z?<Slider key={props.name} label="S" value={x} min={0} max={x>0||z?props.limit:10} step={1} onChange={setX}/>:null}<Button key={props.name+"show"} label="Show" onPress={()=>setZ(true)}/></Column>;}function App(){const data=[{"id":"a","max":10},{"id":"b","max":10}];return <Panel title="P">{data.map(t=><Field key={t.id} name={t.id} limit={t.max}/>)}<Button key="submit" label="Go" onPress={()=>submit()}/></Panel>;}"#;
    let cd1 = cd0.replace(r#"{"id":"a","max":10}"#, r#"{"id":"a","max":20}"#);
    run_repair_case(
        "compchangedelayed",
        cd0,
        &cd1,
        "a",
        ScalarValue::Number(0.0),
        "ashow",
        true,
        None,
    );
    run_repair_case(
        "compsamedelayed",
        cd0,
        cd0,
        "a",
        ScalarValue::Number(0.0),
        "ashow",
        false,
        Some(json!({ "a": 0, "b": 1 })),
    );

    let rd0 = r#"function App(){const [x,setX]=useState(1);const [z,setZ]=useState(false);const data=[{id:"a",show:true,max:10}];return <Panel title="P">{data.map(t=><Column key={t.id}>{x>0||z?<Slider key={t.id} label="S" value={x} min={0} max={x>0||z?t.max:10} step={1} onChange={setX}/>:null}<Button key="show" label="Show" onPress={()=>setZ(true)}/></Column>)}<Button key="submit" label="Go" onPress={()=>submit()}/></Panel>;}"#;
    let rd1 = rd0.replace("max:10", "max:20");
    run_repair_case(
        "rawchangedelayed",
        rd0,
        &rd1,
        "a",
        ScalarValue::Number(0.0),
        "show",
        true,
        None,
    );
    run_repair_case(
        "rawsamedelayed",
        rd0,
        rd0,
        "a",
        ScalarValue::Number(0.0),
        "show",
        false,
        Some(json!({ "a": 0 })),
    );

    // P0-3: Memoized linear DAG emission for `aN = aPrev && aPrev` (12/16/24 layers) + cancellation.
    let mut visited_counts = Vec::new();
    for layers in [12usize, 16, 24] {
        let mut decls = String::from("const a0=x;");
        for i in 1..layers {
            decls.push_str(&format!("const a{i}=a{}&&a{};", i - 1, i - 1));
        }
        let last = format!("a{}", layers - 1);
        let src = format!(
            "function App(){{const [x,setX]=useState(true);{decls}return <Panel title=\"P\">{{{last}?<Switch key=\"s\" label=\"S\" checked={{x}} onChange={{setX}}/>:null}}<Text>Ok</Text></Panel>;}}"
        );
        let super::parser::ParseOutcome::Complete(prog) =
            super::parser::parse_program_with_budget(&src, false, None, None).unwrap()
        else {
            panic!("expected complete parse");
        };
        let t0 = std::time::Instant::now();
        let (_out, visited) = super::emit::emit_program_stats_for_test(
            &prog,
            Some(t0 + std::time::Duration::from_millis(250)),
            None,
        )
        .expect("memoized DAG emit must succeed without timeout");
        let elapsed = t0.elapsed();
        assert!(
            elapsed < std::time::Duration::from_millis(100),
            "layers={layers} emit took {elapsed:?}"
        );
        visited_counts.push((layers, visited));

        let cancelled = AtomicBool::new(true);
        let cancel_err = super::emit::emit_program_stats_for_test(&prog, None, Some(&cancelled))
            .err()
            .expect("cancelled emit must abort immediately");
        assert_eq!(cancel_err.code, FailureCode::Text("E_CANCELLED".into()));
    }
    // Verify linear growth (24 layers visits at most ~4x of 12 layers, never 2^12 = 4096x).
    let v12 = visited_counts[0].1;
    let v24 = visited_counts[2].1;
    assert!(
        v24 <= v12 * 4 + 32,
        "emit DAG visit count must be linear: {:?}",
        visited_counts
    );

    // P1-1: Dual baseline (`dom`, `zero`, `key`, `parent`) must pass identical-source empty EOF
    // and recover value `1` on Show.
    let same_dom = r#"function App(){const [x,setX]=useState(1);const [z,setZ]=useState(false);const data=[{id:"a",show:true,max:10}];return <Panel title="P">{data.map(t=><Column key={t.id}>{x>0?<Slider key={t.id} label="S" value={x} min={0} max={x>0?10:9} step={1} onChange={setX}/>:null}<Button key="show" label="Show" onPress={()=>setX(1)}/></Column>)}<Button key="submit" label="Go" onPress={()=>submit()}/></Panel>;}"#;
    let same_zero = r#"function App(){const [x,setX]=useState(1);const [z,setZ]=useState(false);const data=[{id:"a",show:true,max:10}];return <Panel title="P">{data.map(t=><Column key={t.id}>{x>0?<Slider key={t.id} label="S" value={x} min={0} max={10/x} step={1} onChange={setX}/>:null}<Button key="show" label="Show" onPress={()=>setX(1)}/></Column>)}<Button key="submit" label="Go" onPress={()=>submit()}/></Panel>;}"#;
    let same_key = r#"function App(){const [x,setX]=useState(1);const [z,setZ]=useState(false);const data=[{id:"a",show:true,max:10}];return <Panel title="P">{data.map(t=><Column key={t.id}>{x>0?<Slider key={x>0?t.id:"hidden"} label="S" value={x} min={0} max={t.max} step={1} onChange={setX}/>:null}<Button key="show" label="Show" onPress={()=>setX(1)}/></Column>)}<Button key="submit" label="Go" onPress={()=>submit()}/></Panel>;}"#;
    let same_parent = r#"function App(){const [x,setX]=useState(1);const [z,setZ]=useState(false);const data=[{id:"a",show:true,max:10}];return <Panel title="P">{data.map(t=><Column key={x>0?t.id:"hidden"}>{x>0?<Slider key={t.id} label="S" value={x} min={0} max={t.max} step={1} onChange={setX}/>:null}<Button key="show" label="Show" onPress={()=>setX(1)}/></Column>)}<Button key="submit" label="Go" onPress={()=>submit()}/></Panel>;}"#;
    run_empty_eof_case(
        "dom",
        same_dom,
        "a",
        ScalarValue::Number(0.0),
        "show",
        json!({ "a": 1 }),
    );
    run_empty_eof_case(
        "zero",
        same_zero,
        "a",
        ScalarValue::Number(0.0),
        "show",
        json!({ "a": 1 }),
    );
    run_empty_eof_case(
        "key",
        same_key,
        "a",
        ScalarValue::Number(0.0),
        "show",
        json!({ "a": 1 }),
    );
    run_empty_eof_case(
        "parent",
        same_parent,
        "a",
        ScalarValue::Number(0.0),
        "show",
        json!({ "a": 1 }),
    );

    let (live, peak) = vm_metrics();
    assert_eq!(live, 0);
    assert!(peak <= 1);
}

#[test]
fn review_round13_all_findings() {
    let find_non_col = |frame: &Value, key: &str| -> Value {
        fn walk(n: &Value, key: &str) -> Option<Value> {
            if n.get("type").and_then(Value::as_str) != Some("Column")
                && n.get("key").and_then(Value::as_str) == Some(key)
            {
                return Some(n.clone());
            }
            for ch in n.get("children").and_then(Value::as_array)? {
                if let Some(found) = walk(ch, key) {
                    return Some(found);
                }
            }
            None
        }
        walk(&frame["root"], key).unwrap_or_else(|| panic!("missing node {key} in {frame}"))
    };

    let run_repair_case = |label: &str,
                           src0: &str,
                           src1: &str,
                           target_key: &str,
                           edit_val: ScalarValue,
                           show_key: &str,
                           expect_reject: bool,
                           expected_submit: Option<Value>| {
        let mut sb = IntelligentUiSandbox::new(
            "s".into(),
            "e".into(),
            vec![],
            Arc::new(AtomicBool::new(false)),
        )
        .unwrap();
        let r1 = sb
            .handle_step(StepBody::Source {
                attempt: 0,
                offset: 0,
                chunk: src0.into(),
                eof: true,
            })
            .unwrap();
        let target_id = find_non_col(&r1["frame"], target_key)["id"]
            .as_str()
            .unwrap()
            .to_owned();
        let show_id = find_non_col(&r1["frame"], show_key)["id"]
            .as_str()
            .unwrap()
            .to_owned();
        let submit_id = find_non_col(&r1["frame"], "submit")["id"]
            .as_str()
            .unwrap()
            .to_owned();
        sb.handle_step(StepBody::Accept { rev: 1 }).unwrap();
        sb.handle_step(StepBody::Event {
            rev: 1,
            event_seq: 1,
            id: target_id.clone(),
            binding: format!("tok_{target_id}_change"),
            name: EventName::Change,
            value: Some(edit_val),
        })
        .unwrap();
        sb.handle_step(StepBody::Accept { rev: 2 }).unwrap();
        let repair_res = sb.handle_step(StepBody::Source {
            attempt: 1,
            offset: 0,
            chunk: src1.into(),
            eof: true,
        });
        if expect_reject {
            let err = repair_res.expect_err(&format!("{label} must reject repair"));
            assert_eq!(err.stage, "ui.reconciler", "{label}");
            assert_eq!(
                err.code,
                FailureCode::Text("E_EDIT_CONFLICT".into()),
                "{label}"
            );
            let snap = sb.handle_step(StepBody::Snapshot {}).unwrap();
            assert_eq!(snap["frame"]["rev"], 2, "{label} must keep rev=2");
        } else {
            repair_res.unwrap_or_else(|e| panic!("{label} must allow repair: {e:?}"));
            sb.handle_step(StepBody::Accept { rev: 3 }).unwrap();
            let snap3 = sb.handle_step(StepBody::Snapshot {}).unwrap();
            let show_id = find_non_col(&snap3["frame"], show_key)["id"]
                .as_str()
                .unwrap_or(&show_id)
                .to_owned();
            let submit_id = find_non_col(&snap3["frame"], "submit")["id"]
                .as_str()
                .unwrap_or(&submit_id)
                .to_owned();
            sb.handle_step(StepBody::Event {
                rev: 3,
                event_seq: 2,
                id: show_id.clone(),
                binding: format!("tok_{show_id}_press"),
                name: EventName::Press,
                value: None,
            })
            .unwrap();
            sb.handle_step(StepBody::Accept { rev: 4 }).unwrap();
            sb.handle_step(StepBody::Event {
                rev: 4,
                event_seq: 3,
                id: submit_id.clone(),
                binding: format!("tok_{submit_id}_press"),
                name: EventName::Press,
                value: None,
            })
            .unwrap();
            let out = sb.handle_step(StepBody::Accept { rev: 5 }).unwrap();
            if let Some(exp) = expected_submit {
                assert_eq!(out["actions"][0]["values"], exp, "{label}");
            }
        }
        drop(sb);
    };

    let run_stream_eof_case = |label: &str,
                               first_chunk: &str,
                               tail_chunk: &str,
                               target_key: &str,
                               edit_val: ScalarValue,
                               show_key: &str,
                               expect_reject: bool,
                               expected_submit: Option<Value>| {
        let mut sb = IntelligentUiSandbox::new(
            "s".into(),
            "e".into(),
            vec![],
            Arc::new(AtomicBool::new(false)),
        )
        .unwrap();
        let r1 = sb
            .handle_step(StepBody::Source {
                attempt: 0,
                offset: 0,
                chunk: first_chunk.into(),
                eof: false,
            })
            .unwrap();
        let target_id = find_non_col(&r1["frame"], target_key)["id"]
            .as_str()
            .unwrap()
            .to_owned();
        sb.handle_step(StepBody::Accept { rev: 1 }).unwrap();
        sb.handle_step(StepBody::Event {
            rev: 1,
            event_seq: 1,
            id: target_id.clone(),
            binding: format!("tok_{target_id}_change"),
            name: EventName::Change,
            value: Some(edit_val),
        })
        .unwrap();
        sb.handle_step(StepBody::Accept { rev: 2 }).unwrap();
        let r3 = sb.handle_step(StepBody::Source {
            attempt: 0,
            offset: first_chunk.len() as u32,
            chunk: tail_chunk.into(),
            eof: true,
        });
        if expect_reject {
            let err = r3.expect_err(&format!("{label} must reject EOF"));
            assert_eq!(err.stage, "ui.reconciler", "{label}");
            assert_eq!(
                err.code,
                FailureCode::Text("E_EDIT_CONFLICT".into()),
                "{label}"
            );
            let snap = sb.handle_step(StepBody::Snapshot {}).unwrap();
            assert_eq!(snap["frame"]["rev"], 2, "{label} must keep rev=2");
        } else {
            let ok = r3.unwrap_or_else(|e| panic!("{label} EOF must succeed: {e:?}"));
            assert_eq!(ok["frame"]["final"], true, "{label}");
            sb.handle_step(StepBody::Accept { rev: 3 }).unwrap();
            let snap3 = sb.handle_step(StepBody::Snapshot {}).unwrap();
            let show_id = find_non_col(&snap3["frame"], show_key)["id"]
                .as_str()
                .unwrap()
                .to_owned();
            let submit_id = find_non_col(&snap3["frame"], "submit")["id"]
                .as_str()
                .unwrap()
                .to_owned();
            sb.handle_step(StepBody::Event {
                rev: 3,
                event_seq: 2,
                id: show_id.clone(),
                binding: format!("tok_{show_id}_press"),
                name: EventName::Press,
                value: None,
            })
            .unwrap();
            sb.handle_step(StepBody::Accept { rev: 4 }).unwrap();
            sb.handle_step(StepBody::Event {
                rev: 4,
                event_seq: 3,
                id: submit_id.clone(),
                binding: format!("tok_{submit_id}_press"),
                name: EventName::Press,
                value: None,
            })
            .unwrap();
            let out = sb.handle_step(StepBody::Accept { rev: 5 }).unwrap();
            if let Some(exp) = expected_submit {
                assert_eq!(out["actions"][0]["values"], exp, "{label}");
            }
        }
        drop(sb);
    };

    // P0-1: Short-circuit & conditional guards controlled by ANOTHER mutable state `z`.
    let field_short0 = r#"function Field(props){const [x,setX]=useState(true);const [z,setZ]=useState(false);const [v,setV]=useState(true);return <Column key={props.name}>{x||(z&&props.visible)?<Switch key={props.name} label="S" checked={x} onChange={setX}/>:null}<Button key={props.name+"show"} label="Show" onPress={()=>setZ(true)}/></Column>;}function App(){const data=[{id:"a",show:true},{id:"b",show:true}];return <Panel title="P">{data.map(t=><Field key={t.id} name={t.id} visible={t.show}/>)}<Button key="submit" label="Go" onPress={()=>submit()}/></Panel>;}"#;
    let field_short1 = field_short0.replace(r#"{id:"a",show:true}"#, r#"{id:"a",show:false}"#);
    run_repair_case(
        "fieldshorttrue",
        field_short0,
        &field_short1,
        "a",
        ScalarValue::Bool(false),
        "ashow",
        true,
        None,
    );
    run_repair_case(
        "fieldshortfalse",
        field_short0,
        field_short0,
        "a",
        ScalarValue::Bool(false),
        "ashow",
        false,
        Some(json!({ "a": false, "b": true })),
    );

    let raw_short0 = r#"function App(){const [x,setX]=useState(true);const [z,setZ]=useState(false);const data=[{id:"a",show:true,max:10}];return <Panel title="P">{data.map(t=><Column key={t.id}>{x||(z&&t.show)?<Switch key={t.id} label="S" checked={x} onChange={setX}/>:null}<Button key="show" label="Show" onPress={()=>setZ(true)}/></Column>)}<Button key="submit" label="Go" onPress={()=>submit()}/></Panel>;}"#;
    let raw_short1 = raw_short0.replace("show:true", "show:false");
    run_repair_case(
        "rawshorttrue",
        raw_short0,
        &raw_short1,
        "a",
        ScalarValue::Bool(false),
        "show",
        true,
        None,
    );
    run_repair_case(
        "rawshortfalse",
        raw_short0,
        raw_short0,
        "a",
        ScalarValue::Bool(false),
        "show",
        false,
        Some(json!({ "a": false })),
    );

    for (label, expr) in [
        ("fieldalttrue", "(x||z)&&(!z||props.visible)"),
        ("fieldbranchtrue", "x||(z?props.visible:false)"),
        ("fieldchoicetrue", "x||((z?props.visible:false)===true)"),
    ] {
        let src0 = field_short0.replace("x||(z&&props.visible)", expr);
        let src1 = src0.replace(r#"{id:"a",show:true}"#, r#"{id:"a",show:false}"#);
        run_repair_case(
            label,
            &src0,
            &src1,
            "a",
            ScalarValue::Bool(false),
            "ashow",
            true,
            None,
        );
    }

    // P0-2: Conditional domain (`max`) controlled by ANOTHER mutable state `z`.
    let field_bound0 = r#"function Field(props){const [x,setX]=useState(1);const [z,setZ]=useState(false);const [v,setV]=useState(true);return <Column key={props.name}>{x>0||z?<Slider key={props.name} label="S" value={x} min={0} max={z?props.limit:10} step={1} onChange={setX}/>:null}<Button key={props.name+"show"} label="Show" onPress={()=>setZ(true)}/></Column>;}function App(){const data=[{"id":"a","max":10},{"id":"b","max":10}];return <Panel title="P">{data.map(t=><Field key={t.id} name={t.id} limit={t.max}/>)}<Button key="submit" label="Go" onPress={()=>submit()}/></Panel>;}"#;
    let field_bound1 = field_bound0.replace(r#"{"id":"a","max":10}"#, r#"{"id":"a","max":20}"#);
    run_repair_case(
        "fieldboundtrue",
        field_bound0,
        &field_bound1,
        "a",
        ScalarValue::Number(0.0),
        "ashow",
        true,
        None,
    );
    run_repair_case(
        "fieldboundfalse",
        field_bound0,
        field_bound0,
        "a",
        ScalarValue::Number(0.0),
        "ashow",
        false,
        Some(json!({ "a": 0, "b": 1 })),
    );

    let raw_bound0 = r#"function App(){const [x,setX]=useState(1);const [z,setZ]=useState(false);const data=[{id:"a",show:true,max:10}];return <Panel title="P">{data.map(t=><Column key={t.id}>{x>0||z?<Slider key={t.id} label="S" value={x} min={0} max={z?t.max:10} step={1} onChange={setX}/>:null}<Button key="show" label="Show" onPress={()=>setZ(true)}/></Column>)}<Button key="submit" label="Go" onPress={()=>submit()}/></Panel>;}"#;
    let raw_bound1 = raw_bound0.replace("max:10", "max:20");
    run_repair_case(
        "rawboundtrue",
        raw_bound0,
        &raw_bound1,
        "a",
        ScalarValue::Number(0.0),
        "show",
        true,
        None,
    );
    run_repair_case(
        "rawboundfalse",
        raw_bound0,
        raw_bound0,
        "a",
        ScalarValue::Number(0.0),
        "show",
        false,
        Some(json!({ "a": 0 })),
    );

    let field_arith0 = field_bound0.replace("z?props.limit:10", "10+(z?props.limit-10:0)");
    let field_arith1 = field_arith0.replace(r#"{"id":"a","max":10}"#, r#"{"id":"a","max":20}"#);
    run_repair_case(
        "fieldarithtrue",
        &field_arith0,
        &field_arith1,
        "a",
        ScalarValue::Number(0.0),
        "ashow",
        true,
        None,
    );
    run_repair_case(
        "fieldarithfalse",
        &field_arith0,
        &field_arith0,
        "a",
        ScalarValue::Number(0.0),
        "ashow",
        false,
        Some(json!({ "a": 0, "b": 1 })),
    );

    let raw_arith0 = raw_bound0.replace("z?t.max:10", "10+(z?t.max-10:0)");
    let raw_arith1 = raw_arith0.replace("max:10", "max:20");
    run_repair_case(
        "rawarithtrue",
        &raw_arith0,
        &raw_arith1,
        "a",
        ScalarValue::Number(0.0),
        "show",
        true,
        None,
    );
    run_repair_case(
        "rawarithfalse",
        &raw_arith0,
        &raw_arith0,
        "a",
        ScalarValue::Number(0.0),
        "show",
        false,
        Some(json!({ "a": 0 })),
    );

    // P0-3: Identical-source empty EOF MUST NOT skip `probes_incomplete` checks.
    for n in [30usize, 31, 32, 33] {
        let mut fields = String::new();
        let mut conds = Vec::with_capacity(n);
        for i in 0..n {
            fields.push_str(&format!(",b{i}:true"));
            conds.push(format!("(x||t.b{i})"));
        }
        let mut level = conds;
        while level.len() > 1 {
            let mut next = Vec::with_capacity(level.len().div_ceil(2));
            let mut i = 0;
            while i < level.len() {
                if i + 1 < level.len() {
                    next.push(format!("({}&&{})", level[i], level[i + 1]));
                } else {
                    next.push(level[i].clone());
                }
                i += 2;
            }
            level = next;
        }
        let joined = level.pop().unwrap();
        let src_true = format!(
            "function App(){{const [x,setX]=useState(true);const [z,setZ]=useState(false);const [v,setV]=useState(true);useEffect(()=>{{setV(false);}},[]);const data=[{{id:\"a\",show:v{fields},max:10}}];return <Panel title=\"P\">{{data.map(t=><Column key={{t.id}}>{{(x||z)&&{joined}&&t.show?<Switch key={{t.id}} label=\"S\" checked={{x}} onChange={{setX}}/>:null}}<Button key=\"show\" label=\"Show\" onPress={{()=>setZ(true)}}/></Column>)}}<Button key=\"submit\" label=\"Go\" onPress={{()=>submit()}}/></Panel>;}}"
        );
        let src_false = src_true.replace("setV(false)", "setV(true)");
        run_stream_eof_case(
            &format!("eof{n}true"),
            &src_true,
            "",
            "a",
            ScalarValue::Bool(false),
            "show",
            true,
            None,
        );
        run_stream_eof_case(
            &format!("eof{n}false"),
            &src_false,
            "",
            "a",
            ScalarValue::Bool(false),
            "show",
            false,
            Some(json!({ "a": false })),
        );
    }

    // P1-1: `hidden_baseline` applies on exact target declaration match (streaming tail,
    // trailing whitespace, and unrelated submit label edits) across `dom`, `zero`, `key`, `parent`.
    let tail = "<Button key=\"submit\" label=\"Go\" onPress={()=>submit()}/></Panel>;}";
    for (name, full) in [
        (
            "dom",
            r#"function App(){const [x,setX]=useState(1);const [z,setZ]=useState(false);const data=[{id:"a",show:true,max:10}];return <Panel title="P">{data.map(t=><Column key={t.id}>{x>0?<Slider key={t.id} label="S" value={x} min={0} max={x>0?10:9} step={1} onChange={setX}/>:null}<Button key="show" label="Show" onPress={()=>setX(1)}/></Column>)}<Button key="submit" label="Go" onPress={()=>submit()}/></Panel>;}"#,
        ),
        (
            "zero",
            r#"function App(){const [x,setX]=useState(1);const [z,setZ]=useState(false);const data=[{id:"a",show:true,max:10}];return <Panel title="P">{data.map(t=><Column key={t.id}>{x>0?<Slider key={t.id} label="S" value={x} min={0} max={10/x} step={1} onChange={setX}/>:null}<Button key="show" label="Show" onPress={()=>setX(1)}/></Column>)}<Button key="submit" label="Go" onPress={()=>submit()}/></Panel>;}"#,
        ),
        (
            "key",
            r#"function App(){const [x,setX]=useState(1);const [z,setZ]=useState(false);const data=[{id:"a",show:true,max:10}];return <Panel title="P">{data.map(t=><Column key={t.id}>{x>0?<Slider key={x>0?t.id:"hidden"} label="S" value={x} min={0} max={t.max} step={1} onChange={setX}/>:null}<Button key="show" label="Show" onPress={()=>setX(1)}/></Column>)}<Button key="submit" label="Go" onPress={()=>submit()}/></Panel>;}"#,
        ),
        (
            "parent",
            r#"function App(){const [x,setX]=useState(1);const [z,setZ]=useState(false);const data=[{id:"a",show:true,max:10}];return <Panel title="P">{data.map(t=><Column key={x>0?t.id:"hidden"}>{x>0?<Slider key={t.id} label="S" value={x} min={0} max={t.max} step={1} onChange={setX}/>:null}<Button key="show" label="Show" onPress={()=>setX(1)}/></Column>)}<Button key="submit" label="Go" onPress={()=>submit()}/></Panel>;}"#,
        ),
    ] {
        let prefix = full.strip_suffix(tail).unwrap();
        let relabel = full.replace("label=\"Go\"", "label=\"Submit\"");
        run_stream_eof_case(
            &format!("{name}same"),
            full,
            "",
            "a",
            ScalarValue::Number(0.0),
            "show",
            false,
            Some(json!({ "a": 1 })),
        );
        run_stream_eof_case(
            &format!("{name}space"),
            full,
            "\n",
            "a",
            ScalarValue::Number(0.0),
            "show",
            false,
            Some(json!({ "a": 1 })),
        );
        run_stream_eof_case(
            &format!("{name}incomplete"),
            prefix,
            tail,
            "a",
            ScalarValue::Number(0.0),
            "show",
            false,
            Some(json!({ "a": 1 })),
        );
        run_repair_case(
            &format!("{name}label"),
            full,
            &relabel,
            "a",
            ScalarValue::Number(0.0),
            "show",
            false,
            Some(json!({ "a": 1 })),
        );
    }

    let (live, peak) = vm_metrics();
    assert_eq!(live, 0);
    assert!(peak <= 1);
}

#[test]
fn review_round14_all_findings() {
    let find_non_col = |frame: &Value, key: &str| -> Value {
        fn walk(n: &Value, key: &str) -> Option<Value> {
            if n.get("type").and_then(Value::as_str) != Some("Column")
                && n.get("key").and_then(Value::as_str) == Some(key)
            {
                return Some(n.clone());
            }
            for ch in n.get("children").and_then(Value::as_array)? {
                if let Some(found) = walk(ch, key) {
                    return Some(found);
                }
            }
            None
        }
        walk(&frame["root"], key).unwrap_or_else(|| panic!("missing node {key} in {frame}"))
    };

    let run_repair_case = |label: &str,
                           src0: &str,
                           src1: &str,
                           target_key: &str,
                           edit_val: ScalarValue,
                           show_key: &str,
                           expect_reject: bool,
                           expected_submit: Option<Value>| {
        let mut sb = IntelligentUiSandbox::new(
            "s".into(),
            "e".into(),
            vec![],
            Arc::new(AtomicBool::new(false)),
        )
        .unwrap();
        let r1 = sb
            .handle_step(StepBody::Source {
                attempt: 0,
                offset: 0,
                chunk: src0.into(),
                eof: true,
            })
            .unwrap();
        let target_id = find_non_col(&r1["frame"], target_key)["id"]
            .as_str()
            .unwrap()
            .to_owned();
        let show_id = find_non_col(&r1["frame"], show_key)["id"]
            .as_str()
            .unwrap()
            .to_owned();
        let submit_id = find_non_col(&r1["frame"], "submit")["id"]
            .as_str()
            .unwrap()
            .to_owned();
        sb.handle_step(StepBody::Accept { rev: 1 }).unwrap();
        sb.handle_step(StepBody::Event {
            rev: 1,
            event_seq: 1,
            id: target_id.clone(),
            binding: format!("tok_{target_id}_change"),
            name: EventName::Change,
            value: Some(edit_val),
        })
        .unwrap();
        sb.handle_step(StepBody::Accept { rev: 2 }).unwrap();
        let repair_res = sb.handle_step(StepBody::Source {
            attempt: 1,
            offset: 0,
            chunk: src1.into(),
            eof: true,
        });
        if expect_reject {
            let err = repair_res.expect_err(&format!("{label} must reject repair"));
            assert_eq!(err.stage, "ui.reconciler", "{label}");
            assert_eq!(
                err.code,
                FailureCode::Text("E_EDIT_CONFLICT".into()),
                "{label}"
            );
            let snap = sb.handle_step(StepBody::Snapshot {}).unwrap();
            assert_eq!(snap["frame"]["rev"], 2, "{label} must keep rev=2");
        } else {
            repair_res.unwrap_or_else(|e| panic!("{label} must allow repair: {e:?}"));
            sb.handle_step(StepBody::Accept { rev: 3 }).unwrap();
            let snap3 = sb.handle_step(StepBody::Snapshot {}).unwrap();
            let show_id = find_non_col(&snap3["frame"], show_key)["id"]
                .as_str()
                .unwrap_or(&show_id)
                .to_owned();
            let submit_id = find_non_col(&snap3["frame"], "submit")["id"]
                .as_str()
                .unwrap_or(&submit_id)
                .to_owned();
            sb.handle_step(StepBody::Event {
                rev: 3,
                event_seq: 2,
                id: show_id.clone(),
                binding: format!("tok_{show_id}_press"),
                name: EventName::Press,
                value: None,
            })
            .unwrap();
            sb.handle_step(StepBody::Accept { rev: 4 }).unwrap();
            sb.handle_step(StepBody::Event {
                rev: 4,
                event_seq: 3,
                id: submit_id.clone(),
                binding: format!("tok_{submit_id}_press"),
                name: EventName::Press,
                value: None,
            })
            .unwrap();
            let out = sb.handle_step(StepBody::Accept { rev: 5 }).unwrap();
            if let Some(exp) = expected_submit {
                assert_eq!(out["actions"][0]["values"], exp, "{label}");
            }
        }
        drop(sb);
    };

    let run_empty_eof_case = |label: &str,
                              src: &str,
                              target_key: &str,
                              edit_val: ScalarValue,
                              show_key: &str,
                              expect_reject: bool,
                              expected_submit: Option<Value>| {
        let mut sb = IntelligentUiSandbox::new(
            "s".into(),
            "e".into(),
            vec![],
            Arc::new(AtomicBool::new(false)),
        )
        .unwrap();
        let r1 = sb
            .handle_step(StepBody::Source {
                attempt: 0,
                offset: 0,
                chunk: src.into(),
                eof: false,
            })
            .unwrap();
        let target_id = find_non_col(&r1["frame"], target_key)["id"]
            .as_str()
            .unwrap()
            .to_owned();
        sb.handle_step(StepBody::Accept { rev: 1 }).unwrap();
        sb.handle_step(StepBody::Event {
            rev: 1,
            event_seq: 1,
            id: target_id.clone(),
            binding: format!("tok_{target_id}_change"),
            name: EventName::Change,
            value: Some(edit_val),
        })
        .unwrap();
        sb.handle_step(StepBody::Accept { rev: 2 }).unwrap();
        let r3 = sb.handle_step(StepBody::Source {
            attempt: 0,
            offset: src.len() as u32,
            chunk: String::new(),
            eof: true,
        });
        if expect_reject {
            let err = r3.expect_err(&format!("{label} must reject EOF"));
            assert_eq!(err.stage, "ui.reconciler", "{label}");
            assert_eq!(
                err.code,
                FailureCode::Text("E_EDIT_CONFLICT".into()),
                "{label}"
            );
            let snap = sb.handle_step(StepBody::Snapshot {}).unwrap();
            assert_eq!(snap["frame"]["rev"], 2, "{label} must keep rev=2");
        } else {
            let ok = r3.unwrap_or_else(|e| panic!("{label} EOF must succeed: {e:?}"));
            assert_eq!(ok["frame"]["final"], true, "{label}");
            sb.handle_step(StepBody::Accept { rev: 3 }).unwrap();
            let snap3 = sb.handle_step(StepBody::Snapshot {}).unwrap();
            let show_id = find_non_col(&snap3["frame"], show_key)["id"]
                .as_str()
                .unwrap()
                .to_owned();
            let submit_id = find_non_col(&snap3["frame"], "submit")["id"]
                .as_str()
                .unwrap()
                .to_owned();
            sb.handle_step(StepBody::Event {
                rev: 3,
                event_seq: 2,
                id: show_id.clone(),
                binding: format!("tok_{show_id}_press"),
                name: EventName::Press,
                value: None,
            })
            .unwrap();
            sb.handle_step(StepBody::Accept { rev: 4 }).unwrap();
            sb.handle_step(StepBody::Event {
                rev: 4,
                event_seq: 3,
                id: submit_id.clone(),
                binding: format!("tok_{submit_id}_press"),
                name: EventName::Press,
                value: None,
            })
            .unwrap();
            let out = sb.handle_step(StepBody::Accept { rev: 5 }).unwrap();
            if let Some(exp) = expected_submit {
                assert_eq!(out["actions"][0]["values"], exp, "{label}");
            }
        }
        drop(sb);
    };

    // P0-1 (`external-out.json`): Visibility guards passed via row fields or parent props.
    let row_short0 = r#"function App(){const [x,setX]=useState(true);const [z,setZ]=useState(false);const data=[{id:"a",open:z,show:true,max:10}];return <Panel title="P">{data.map(t=><Column key={t.id}>{x||(t.open&&t.show)?<Switch key={t.id} label="S" checked={x} onChange={setX}/>:null}<Button key="show" label="Show" onPress={()=>setZ(true)}/></Column>)}<Button key="submit" label="Go" onPress={()=>submit()}/></Panel>;}"#;
    let row_short1 = row_short0.replace("show:true", "show:false");
    run_repair_case(
        "rowshorttrue",
        row_short0,
        &row_short1,
        "a",
        ScalarValue::Bool(false),
        "show",
        true,
        None,
    );
    run_repair_case(
        "rowshortfalse",
        row_short0,
        row_short0,
        "a",
        ScalarValue::Bool(false),
        "show",
        false,
        Some(json!({ "a": false })),
    );

    let props_short0 = r#"function Field(props){const [x,setX]=useState(true);return <Column key={props.name}>{x||(props.open&&props.visible)?<Switch key={props.name} label="S" checked={x} onChange={setX}/>:null}</Column>;}function App(){const [z,setZ]=useState(false);const data=[{id:"a",show:true,max:10}];return <Panel title="P">{data.map(t=><Field key={t.id} name={t.id} open={z} visible={t.show} limit={t.max}/>)}<Button key="show" label="Show" onPress={()=>setZ(true)}/><Button key="submit" label="Go" onPress={()=>submit()}/></Panel>;}"#;
    let props_short1 = props_short0.replace("show:true", "show:false");
    run_repair_case(
        "propsshorttrue",
        props_short0,
        &props_short1,
        "a",
        ScalarValue::Bool(false),
        "show",
        true,
        None,
    );
    run_repair_case(
        "propsshortfalse",
        props_short0,
        props_short0,
        "a",
        ScalarValue::Bool(false),
        "show",
        false,
        Some(json!({ "a": false })),
    );

    let direct_short0 = r#"function App(){const [x,setX]=useState(true);const [z,setZ]=useState(false);const data=[{id:"a",show:true,max:10}];return <Panel title="P">{data.map(t=><Column key={t.id}>{x||(z&&t.show)?<Switch key={t.id} label="S" checked={x} onChange={setX}/>:null}<Button key="show" label="Show" onPress={()=>setZ(true)}/></Column>)}<Button key="submit" label="Go" onPress={()=>submit()}/></Panel>;}"#;
    let direct_short1 = direct_short0.replace("show:true", "show:false");
    run_repair_case(
        "directshorttrue",
        direct_short0,
        &direct_short1,
        "a",
        ScalarValue::Bool(false),
        "show",
        true,
        None,
    );

    // P0-1 (`same14-out.json`): Identical-source empty EOF with `useEffect` mutating `v`.
    let eof_row_true = r#"function App(){const [x,setX]=useState(true);const [z,setZ]=useState(false);const [v,setV]=useState(true);useEffect(()=>{setV(false);},[]);const data=[{id:"a",open:z,show:v,max:10}];return <Panel title="P">{data.map(t=><Column key={t.id}>{x||(t.open&&t.show)?<Switch key={t.id} label="S" checked={x} onChange={setX}/>:null}<Button key="show" label="Show" onPress={()=>setZ(true)}/></Column>)}<Button key="submit" label="Go" onPress={()=>submit()}/></Panel>;}"#;
    let eof_row_false = eof_row_true.replace("setV(false)", "setV(true)");
    run_empty_eof_case(
        "rowtrue",
        eof_row_true,
        "a",
        ScalarValue::Bool(false),
        "show",
        true,
        None,
    );
    run_empty_eof_case(
        "rowfalse",
        &eof_row_false,
        "a",
        ScalarValue::Bool(false),
        "show",
        false,
        Some(json!({ "a": false })),
    );

    let eof_props_true = r#"function Field(props){const [x,setX]=useState(true);return <Column key={props.name}>{x||(props.open&&props.visible)?<Switch key={props.name} label="S" checked={x} onChange={setX}/>:null}</Column>;}function App(){const [z,setZ]=useState(false);const [v,setV]=useState(true);useEffect(()=>{setV(false);},[]);const data=[{id:"a",show:v,max:10}];return <Panel title="P">{data.map(t=><Field key={t.id} name={t.id} open={z} visible={t.show} limit={t.max}/>)}<Button key="show" label="Show" onPress={()=>setZ(true)}/><Button key="submit" label="Go" onPress={()=>submit()}/></Panel>;}"#;
    let eof_props_false = eof_props_true.replace("setV(false)", "setV(true)");
    run_empty_eof_case(
        "propstrue",
        eof_props_true,
        "a",
        ScalarValue::Bool(false),
        "show",
        true,
        None,
    );
    run_empty_eof_case(
        "propsfalse",
        &eof_props_false,
        "a",
        ScalarValue::Bool(false),
        "show",
        false,
        Some(json!({ "a": false })),
    );

    let eof_direct_true = r#"function App(){const [x,setX]=useState(true);const [z,setZ]=useState(false);const [v,setV]=useState(true);useEffect(()=>{setV(false);},[]);const data=[{id:"a",show:v,max:10}];return <Panel title="P">{data.map(t=><Column key={t.id}>{x||(z&&t.show)?<Switch key={t.id} label="S" checked={x} onChange={setX}/>:null}<Button key="show" label="Show" onPress={()=>setZ(true)}/></Column>)}<Button key="submit" label="Go" onPress={()=>submit()}/></Panel>;}"#;
    run_empty_eof_case(
        "directtrue",
        eof_direct_true,
        "a",
        ScalarValue::Bool(false),
        "show",
        true,
        None,
    );

    // P0-2 (`external-out.json`): Conditional Slider `max` passed via props or row fields.
    let props_bound0 = r#"function Field(props){const [x,setX]=useState(1);return <Column key={props.name}>{x>0||props.open?<Slider key={props.name} label="S" value={x} min={0} max={props.open?props.limit:10} step={1} onChange={setX}/>:null}</Column>;}function App(){const [z,setZ]=useState(false);const data=[{id:"a",show:true,max:10}];return <Panel title="P">{data.map(t=><Field key={t.id} name={t.id} open={z} visible={t.show} limit={t.max}/>)}<Button key="show" label="Show" onPress={()=>setZ(true)}/><Button key="submit" label="Go" onPress={()=>submit()}/></Panel>;}"#;
    let props_bound1 = props_bound0.replace("max:10", "max:20");
    run_repair_case(
        "propsboundtrue",
        props_bound0,
        &props_bound1,
        "a",
        ScalarValue::Number(0.0),
        "show",
        true,
        None,
    );
    run_repair_case(
        "propsboundfalse",
        props_bound0,
        props_bound0,
        "a",
        ScalarValue::Number(0.0),
        "show",
        false,
        Some(json!({ "a": 0 })),
    );

    let row_bound0 = r#"function App(){const [x,setX]=useState(1);const [z,setZ]=useState(false);const data=[{id:"a",open:z,show:true,max:10}];return <Panel title="P">{data.map(t=><Column key={t.id}>{x>0||t.open?<Slider key={t.id} label="S" value={x} min={0} max={t.open?t.max:10} step={1} onChange={setX}/>:null}<Button key="show" label="Show" onPress={()=>setZ(true)}/></Column>)}<Button key="submit" label="Go" onPress={()=>submit()}/></Panel>;}"#;
    let row_bound1 = row_bound0.replace("max:10", "max:20");
    run_repair_case(
        "rowboundtrue",
        row_bound0,
        &row_bound1,
        "a",
        ScalarValue::Number(0.0),
        "show",
        true,
        None,
    );
    run_repair_case(
        "rowboundfalse",
        row_bound0,
        row_bound0,
        "a",
        ScalarValue::Number(0.0),
        "show",
        false,
        Some(json!({ "a": 0 })),
    );

    let direct_bound0 = r#"function App(){const [x,setX]=useState(1);const [z,setZ]=useState(false);const data=[{id:"a",show:true,max:10}];return <Panel title="P">{data.map(t=><Column key={t.id}>{x>0||z?<Slider key={t.id} label="S" value={x} min={0} max={z?t.max:10} step={1} onChange={setX}/>:null}<Button key="show" label="Show" onPress={()=>setZ(true)}/></Column>)}<Button key="submit" label="Go" onPress={()=>submit()}/></Panel>;}"#;
    let direct_bound1 = direct_bound0.replace("max:10", "max:20");
    run_repair_case(
        "directboundtrue",
        direct_bound0,
        &direct_bound1,
        "a",
        ScalarValue::Number(0.0),
        "show",
        true,
        None,
    );

    let (live, peak) = vm_metrics();
    assert_eq!(live, 0);
    assert!(peak <= 1);
}

#[test]
fn review_round15_all_findings() {
    let find_non_col = |frame: &Value, key: &str| -> Value {
        fn walk(n: &Value, key: &str) -> Option<Value> {
            if n.get("type").and_then(Value::as_str) != Some("Column")
                && n.get("key").and_then(Value::as_str) == Some(key)
            {
                return Some(n.clone());
            }
            for ch in n.get("children").and_then(Value::as_array)? {
                if let Some(found) = walk(ch, key) {
                    return Some(found);
                }
            }
            None
        }
        walk(&frame["root"], key).unwrap_or_else(|| panic!("missing node {key} in {frame}"))
    };

    let run_repair_case = |label: &str,
                           src0: &str,
                           src1: &str,
                           target_key: &str,
                           edit_val: ScalarValue,
                           show_key: &str,
                           expect_reject: bool,
                           expected_submit: Option<Value>| {
        let mut sb = IntelligentUiSandbox::new(
            "s".into(),
            "e".into(),
            vec![],
            Arc::new(AtomicBool::new(false)),
        )
        .unwrap();
        let r1 = sb
            .handle_step(StepBody::Source {
                attempt: 0,
                offset: 0,
                chunk: src0.into(),
                eof: true,
            })
            .unwrap();
        let target_id = find_non_col(&r1["frame"], target_key)["id"]
            .as_str()
            .unwrap()
            .to_owned();
        let show_id = find_non_col(&r1["frame"], show_key)["id"]
            .as_str()
            .unwrap()
            .to_owned();
        let submit_id = find_non_col(&r1["frame"], "submit")["id"]
            .as_str()
            .unwrap()
            .to_owned();
        sb.handle_step(StepBody::Accept { rev: 1 }).unwrap();
        sb.handle_step(StepBody::Event {
            rev: 1,
            event_seq: 1,
            id: target_id.clone(),
            binding: format!("tok_{target_id}_change"),
            name: EventName::Change,
            value: Some(edit_val),
        })
        .unwrap();
        sb.handle_step(StepBody::Accept { rev: 2 }).unwrap();
        let repair_res = sb.handle_step(StepBody::Source {
            attempt: 1,
            offset: 0,
            chunk: src1.into(),
            eof: true,
        });
        if expect_reject {
            let err = repair_res.expect_err(&format!("{label} must reject repair"));
            assert_eq!(err.stage, "ui.reconciler", "{label}");
            assert_eq!(
                err.code,
                FailureCode::Text("E_EDIT_CONFLICT".into()),
                "{label}"
            );
            let snap = sb.handle_step(StepBody::Snapshot {}).unwrap();
            assert_eq!(snap["frame"]["rev"], 2, "{label} must keep rev=2");
        } else {
            repair_res.unwrap_or_else(|e| panic!("{label} must allow repair: {e:?}"));
            sb.handle_step(StepBody::Accept { rev: 3 }).unwrap();
            sb.handle_step(StepBody::Event {
                rev: 3,
                event_seq: 2,
                id: show_id.clone(),
                binding: format!("tok_{show_id}_press"),
                name: EventName::Press,
                value: None,
            })
            .unwrap();
            sb.handle_step(StepBody::Accept { rev: 4 }).unwrap();
            sb.handle_step(StepBody::Event {
                rev: 4,
                event_seq: 3,
                id: submit_id.clone(),
                binding: format!("tok_{submit_id}_press"),
                name: EventName::Press,
                value: None,
            })
            .unwrap();
            let out = sb.handle_step(StepBody::Accept { rev: 5 }).unwrap();
            if let Some(exp) = expected_submit {
                assert_eq!(out["actions"][0]["values"], exp, "{label}");
            }
        }
        drop(sb);
    };

    let run_empty_eof_case = |label: &str,
                              src: &str,
                              target_key: &str,
                              edit_val: ScalarValue,
                              show_key: &str,
                              expect_reject: bool,
                              expected_submit: Option<Value>| {
        let mut sb = IntelligentUiSandbox::new(
            "s".into(),
            "e".into(),
            vec![],
            Arc::new(AtomicBool::new(false)),
        )
        .unwrap();
        let r1 = sb
            .handle_step(StepBody::Source {
                attempt: 0,
                offset: 0,
                chunk: src.into(),
                eof: false,
            })
            .unwrap();
        let target_id = find_non_col(&r1["frame"], target_key)["id"]
            .as_str()
            .unwrap()
            .to_owned();
        sb.handle_step(StepBody::Accept { rev: 1 }).unwrap();
        sb.handle_step(StepBody::Event {
            rev: 1,
            event_seq: 1,
            id: target_id.clone(),
            binding: format!("tok_{target_id}_change"),
            name: EventName::Change,
            value: Some(edit_val),
        })
        .unwrap();
        sb.handle_step(StepBody::Accept { rev: 2 }).unwrap();
        let r3 = sb.handle_step(StepBody::Source {
            attempt: 0,
            offset: src.len() as u32,
            chunk: String::new(),
            eof: true,
        });
        if expect_reject {
            let err = r3.expect_err(&format!("{label} must reject EOF"));
            assert_eq!(err.stage, "ui.reconciler", "{label}");
            assert_eq!(
                err.code,
                FailureCode::Text("E_EDIT_CONFLICT".into()),
                "{label}"
            );
            let snap = sb.handle_step(StepBody::Snapshot {}).unwrap();
            assert_eq!(snap["frame"]["rev"], 2, "{label} must keep rev=2");
        } else {
            let ok = r3.unwrap_or_else(|e| panic!("{label} EOF must succeed: {e:?}"));
            assert_eq!(ok["frame"]["final"], true, "{label}");
            sb.handle_step(StepBody::Accept { rev: 3 }).unwrap();
            let snap3 = sb.handle_step(StepBody::Snapshot {}).unwrap();
            let show_id = find_non_col(&snap3["frame"], show_key)["id"]
                .as_str()
                .unwrap()
                .to_owned();
            let submit_id = find_non_col(&snap3["frame"], "submit")["id"]
                .as_str()
                .unwrap()
                .to_owned();
            sb.handle_step(StepBody::Event {
                rev: 3,
                event_seq: 2,
                id: show_id.clone(),
                binding: format!("tok_{show_id}_press"),
                name: EventName::Press,
                value: None,
            })
            .unwrap();
            sb.handle_step(StepBody::Accept { rev: 4 }).unwrap();
            sb.handle_step(StepBody::Event {
                rev: 4,
                event_seq: 3,
                id: submit_id.clone(),
                binding: format!("tok_{submit_id}_press"),
                name: EventName::Press,
                value: None,
            })
            .unwrap();
            let out = sb.handle_step(StepBody::Accept { rev: 5 }).unwrap();
            if let Some(exp) = expected_submit {
                assert_eq!(out["actions"][0]["values"], exp, "{label}");
            }
        }
        drop(sb);
    };

    // P0-1 (`derive-out.json`): Outer Member field read preserved across `?:`, `||`, `&&`.
    let bs0 = r#"function App(){const [x,setX]=useState(true);const [z,setZ]=useState(false);const data=[{id:"a",active:true,left:{show:true,max:10},right:{show:false,max:5}}];return <Panel title="P">{data.map(t=><Column key={t.id}>{x||(z&&(t.active?t.left:t.right).show)?<Switch key={t.id} label="S" checked={x} onChange={setX}/>:null}<Button key="show" label="Show" onPress={()=>setZ(true)}/></Column>)}<Button key="submit" label="Go" onPress={()=>submit()}/></Panel>;}"#;
    let bs1 = bs0.replace("left:{show:true,max:10}", "left:{show:false,max:10}");
    run_repair_case(
        "branchshorttrue",
        bs0,
        &bs1,
        "a",
        ScalarValue::Bool(false),
        "show",
        true,
        None,
    );
    run_repair_case(
        "branchshortfalse",
        bs0,
        bs0,
        "a",
        ScalarValue::Bool(false),
        "show",
        false,
        Some(json!({ "a": false })),
    );

    let ns0 = bs0.replace("(t.active?t.left:t.right).show", "(t.left||t.right).show");
    let ns1 = ns0.replace("left:{show:true,max:10}", "left:{show:false,max:10}");
    run_repair_case(
        "nestedshorttrue",
        &ns0,
        &ns1,
        "a",
        ScalarValue::Bool(false),
        "show",
        true,
        None,
    );
    run_repair_case(
        "nestedshortfalse",
        &ns0,
        &ns0,
        "a",
        ScalarValue::Bool(false),
        "show",
        false,
        Some(json!({ "a": false })),
    );

    let as0 = bs0.replace("(t.active?t.left:t.right).show", "(t.active&&t.left).show");
    let as1 = as0.replace("left:{show:true,max:10}", "left:{show:false,max:10}");
    run_repair_case(
        "aliasshorttrue",
        &as0,
        &as1,
        "a",
        ScalarValue::Bool(false),
        "show",
        true,
        None,
    );
    run_repair_case(
        "aliasshortfalse",
        &as0,
        &as0,
        "a",
        ScalarValue::Bool(false),
        "show",
        false,
        Some(json!({ "a": false })),
    );

    let bb0 = r#"function App(){const [x,setX]=useState(1);const [z,setZ]=useState(false);const data=[{id:"a",active:true,left:{show:true,max:10},right:{show:false,max:5}}];return <Panel title="P">{data.map(t=><Column key={t.id}>{x>0||z?<Slider key={t.id} label="S" value={x} min={0} max={z?(t.active?t.left:t.right).max:10} step={1} onChange={setX}/>:null}<Button key="show" label="Show" onPress={()=>setZ(true)}/></Column>)}<Button key="submit" label="Go" onPress={()=>submit()}/></Panel>;}"#;
    let bb1 = bb0.replace("left:{show:true,max:10}", "left:{show:true,max:20}");
    run_repair_case(
        "branchboundtrue",
        bb0,
        &bb1,
        "a",
        ScalarValue::Number(0.0),
        "show",
        true,
        None,
    );
    run_repair_case(
        "branchboundfalse",
        bb0,
        bb0,
        "a",
        ScalarValue::Number(0.0),
        "show",
        false,
        Some(json!({ "a": 0 })),
    );

    let ab0 = bb0.replace("(t.active?t.left:t.right).max", "(t.active&&t.left).max");
    let ab1 = ab0.replace("left:{show:true,max:10}", "left:{show:true,max:20}");
    run_repair_case(
        "aliasboundtrue",
        &ab0,
        &ab1,
        "a",
        ScalarValue::Number(0.0),
        "show",
        true,
        None,
    );

    let nb0 = bb0.replace("(t.active?t.left:t.right).max", "(t.left||t.right).max");
    let nb1 = nb0.replace("left:{show:true,max:10}", "left:{show:true,max:20}");
    run_repair_case(
        "nestedboundtrue",
        &nb0,
        &nb1,
        "a",
        ScalarValue::Number(0.0),
        "show",
        true,
        None,
    );

    // P0-1 (`stream15-out.json`): Identical-source empty EOF with `useEffect` mutating `v`.
    let eof_branch_true = r#"function App(){const [x,setX]=useState(true);const [z,setZ]=useState(false);const [v,setV]=useState(true);useEffect(()=>{setV(false);},[]);const data=[{id:"a",active:true,left:{show:v},right:{show:false},max:10}];return <Panel title="P">{data.map(t=><Column key={t.id}>{x||(z&&(t.active?t.left:t.right).show)?<Switch key={t.id} label="S" checked={x} onChange={setX}/>:null}<Button key="show" label="Show" onPress={()=>setZ(true)}/></Column>)}<Button key="submit" label="Go" onPress={()=>submit()}/></Panel>;}"#;
    let eof_branch_false = eof_branch_true.replace("setV(false)", "setV(true)");
    run_empty_eof_case(
        "branchtrue",
        eof_branch_true,
        "a",
        ScalarValue::Bool(false),
        "show",
        true,
        None,
    );
    run_empty_eof_case(
        "branchfalse",
        &eof_branch_false,
        "a",
        ScalarValue::Bool(false),
        "show",
        false,
        Some(json!({ "a": false })),
    );

    let eof_nested_true =
        eof_branch_true.replace("(t.active?t.left:t.right).show", "(t.left||t.right).show");
    let eof_nested_false = eof_nested_true.replace("setV(false)", "setV(true)");
    run_empty_eof_case(
        "nestedtrue",
        &eof_nested_true,
        "a",
        ScalarValue::Bool(false),
        "show",
        true,
        None,
    );
    run_empty_eof_case(
        "nestedfalse",
        &eof_nested_false,
        "a",
        ScalarValue::Bool(false),
        "show",
        false,
        Some(json!({ "a": false })),
    );

    let (live, peak) = vm_metrics();
    assert_eq!(live, 0);
    assert!(peak <= 1);
}

#[test]
fn pressure_revokes_active_vm_drains_queue_and_allows_reopen() {
    let _guard = VM_TEST_LOCK.lock().unwrap();
    let sup = super::supervisor();
    test_wait_idle();
    reset_peak_vm_metric();

    let mut revoked_rx = sup.revoked_tx.subscribe();
    let host = IntelligentUiHost::new();
    let src = trip_split_source();

    // 1) Open session 1, materialize live VM3 via source step.
    let open1 = json!({ "v": 1, "sid": "press-1", "attempt": 0, "allow": [] }).to_string();
    let r1: Value = serde_json::from_str(&host.open(open1).unwrap()).unwrap();
    let ep1 = r1["epoch"].as_str().unwrap().to_owned();

    let step1 = json!({
        "v": 1,
        "sid": "press-1",
        "epoch": ep1,
        "kind": "source",
        "attempt": 0,
        "offset": 0,
        "chunk": src,
        "eof": true,
    })
    .to_string();
    let parsed1 = parse_step(&step1).unwrap();
    let rx1 = {
        let mut st = sup.inner.lock().unwrap();
        let rx = super::Supervisor::enqueue_step_locked(&mut st, &host.owner, step1.len(), parsed1)
            .unwrap();
        sup.wake.notify_all();
        rx
    };
    assert!(rx1.blocking_recv().unwrap().is_ok());
    test_wait_idle();
    assert_eq!(vm_metrics().0, 1);
    assert!(vm_metrics().1 <= 1);

    // 2) Enqueue a pending step WITHOUT waking worker, then trigger OS low_memory pressure.
    let queued_step = json!({
        "v": 1,
        "sid": "press-1",
        "epoch": ep1,
        "kind": "snapshot",
    })
    .to_string();
    let parsed_q = parse_step(&queued_step).unwrap();
    let rx_q = {
        let mut st = sup.inner.lock().unwrap();
        super::Supervisor::enqueue_step_locked(&mut st, &host.owner, queued_step.len(), parsed_q)
            .unwrap()
    };

    super::pressure::simulate_os_pressure("low_memory");

    // Queued step must be drained with ui.pressure / E_SYSTEM_PRESSURE.
    let drained_err = rx_q.blocking_recv().unwrap().unwrap_err();
    assert_eq!(drained_err.stage, "ui.pressure");
    assert_eq!(
        drained_err.code,
        FailureCode::Text("E_SYSTEM_PRESSURE".into())
    );
    assert_eq!(drained_err.reason, "low_memory");

    // Broadcast event must match owner, sid, epoch, and reason.
    let (target_owner, payload_json) = revoked_rx.try_recv().expect("expected revocation event");
    assert_eq!(target_owner, host.owner);
    let payload: Value = serde_json::from_str(&payload_json).unwrap();
    assert_eq!(payload["sid"], "press-1");
    assert_eq!(payload["epoch"], ep1);
    assert_eq!(payload["reason"], "low_memory");

    test_wait_idle();
    assert_eq!(vm_metrics().0, 0);

    // 3) Reopen cleanly after pressure revocation and verify thermal_critical path too.
    let open2 = json!({ "v": 1, "sid": "press-2", "attempt": 0, "allow": [] }).to_string();
    let r2: Value = serde_json::from_str(&host.open(open2).unwrap()).unwrap();
    let ep2 = r2["epoch"].as_str().unwrap().to_owned();
    let step2 = json!({
        "v": 1,
        "sid": "press-2",
        "epoch": ep2,
        "kind": "source",
        "attempt": 0,
        "offset": 0,
        "chunk": src,
        "eof": true,
    })
    .to_string();
    let parsed2 = parse_step(&step2).unwrap();
    let rx2 = {
        let mut st = sup.inner.lock().unwrap();
        let rx = super::Supervisor::enqueue_step_locked(&mut st, &host.owner, step2.len(), parsed2)
            .unwrap();
        sup.wake.notify_all();
        rx
    };
    assert!(rx2.blocking_recv().unwrap().is_ok());
    test_wait_idle();
    assert_eq!(vm_metrics().0, 1);

    super::pressure::simulate_os_pressure("thermal_critical");
    let (target_owner2, payload_json2) = revoked_rx
        .try_recv()
        .expect("expected thermal revocation event");
    assert_eq!(target_owner2, host.owner);
    let payload2: Value = serde_json::from_str(&payload_json2).unwrap();
    assert_eq!(payload2["sid"], "press-2");
    assert_eq!(payload2["epoch"], ep2);
    assert_eq!(payload2["reason"], "thermal_critical");

    test_wait_idle();
    let (live, peak) = vm_metrics();
    assert_eq!(live, 0);
    assert!(peak <= 1);
}

#[test]
fn qrcode_primitive_compiles_valid_https_and_rejects_unsafe_schemes() {
    let _guard = VM_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    reset_peak_vm_metric();

    let valid_src = r#"function App(){
        return <Panel title="飞书权限开通">
            <QrCode url="https://open.feishu.cn/page/scope-apply?clientID=cli_123&scopes=im:message" label="扫码开通权限" description="请用手机扫码完成飞书应用授权"/>
        </Panel>;
    }"#;
    let mut vm = IntelligentUiSandbox::new(
        "sid-qr-ok".into(),
        "e1".into(),
        vec![],
        Arc::new(AtomicBool::new(false)),
    )
    .unwrap();
    let step = vm
        .handle_step(StepBody::Source {
            attempt: 0,
            offset: 0,
            chunk: valid_src.to_owned(),
            eof: true,
        })
        .expect("valid QrCode should evaluate cleanly");
    let frame: Frame = serde_json::from_value(step["frame"].clone()).unwrap();
    assert!(frame.is_final);
    let tree = apply_frame_tree(None, &frame);
    let qr = find_first_type(&tree, "QrCode").expect("expected QrCode node in tree");
    assert_eq!(
        qr.props["url"],
        json!("https://open.feishu.cn/page/scope-apply?clientID=cli_123&scopes=im:message")
    );
    assert_eq!(qr.props["label"], json!("扫码开通权限"));
    assert_eq!(
        qr.props["description"],
        json!("请用手机扫码完成飞书应用授权")
    );
    drop(vm);

    // Static parser rejects non-https schemes, credentials, whitespace, and missing url.
    for bad_src in [
        r#"function App(){ return <Panel title="T"><QrCode url="http://open.feishu.cn/a"/></Panel>; }"#,
        r#"function App(){ return <Panel title="T"><QrCode url="javascript:alert(1)"/></Panel>; }"#,
        r#"function App(){ return <Panel title="T"><QrCode url="data:text/html,hi"/></Panel>; }"#,
        r#"function App(){ return <Panel title="T"><QrCode url="https://user:pass@open.feishu.cn/a"/></Panel>; }"#,
        r#"function App(){ return <Panel title="T"><QrCode label="缺少链接"/></Panel>; }"#,
    ] {
        let mut comp = StreamingCompiler::new();
        assert!(
            comp.push(0, bad_src, true).is_err(),
            "expected static rejection for: {bad_src}"
        );
    }

    // Dynamic expression producing an illegal scheme is rejected at runtime protocol validation.
    let dyn_bad = r#"function App(){
        const proto = "http://";
        return <Panel title="T"><QrCode url={proto + "evil.example/x"}/></Panel>;
    }"#;
    let mut vm2 = IntelligentUiSandbox::new(
        "sid-qr-dyn-bad".into(),
        "e1".into(),
        vec![],
        Arc::new(AtomicBool::new(false)),
    )
    .unwrap();
    let dyn_err = vm2
        .handle_step(StepBody::Source {
            attempt: 0,
            offset: 0,
            chunk: dyn_bad.to_owned(),
            eof: true,
        })
        .expect_err("dynamic http:// URL must be rejected by runtime protocol validation");
    assert!(
        dyn_err.reason.contains("https://"),
        "unexpected error reason: {}",
        dyn_err.reason
    );
    drop(vm2);

    let (live, peak) = vm_metrics();
    assert_eq!(live, 0);
    assert!(peak <= 1);
}

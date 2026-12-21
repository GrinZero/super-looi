//! Comprehensive M1 unit tests for Intelligent UI compiler, protocol, single-live sandbox,
//! reconciler semantics, security lockdown, and host arbitration.

use std::sync::Arc;
use std::sync::Mutex;
use std::sync::atomic::AtomicBool;

use serde_json::{Value, json};

use super::compiler::{CompileStep, StreamingCompiler};
use super::protocol::{
    Action, EventName, FailureCode, Frame, FramePayload, MAX_QUEUE_ITEMS, OpenRequest, ScalarValue,
    StepBody, UiFailure, parse_open, parse_step, validate_action, validate_frame,
};
use super::sandbox::{IntelligentUiSandbox, reset_peak_vm_metric, vm_metrics};
use super::{IntelligentUiHost, test_wait_idle};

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
        FramePayload::Tree { root } => root.clone(),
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
        let frame: Frame = serde_json::from_value(item.clone()).expect("deserialize valid frame");
        validate_frame(&frame).expect("valid frame should pass");
    }
    for item in fx["invalidFrames"].as_array().unwrap() {
        let name = item["name"].as_str().unwrap();
        let raw = item["raw"].as_str().unwrap();
        let dup_err = super::protocol::scan_json_duplicate_keys(raw);
        if dup_err.is_err() {
            continue;
        }
        let parsed: Result<Frame, _> = serde_json::from_str(raw);
        if let Ok(frame) = parsed {
            assert!(
                validate_frame(&frame).is_err(),
                "invalid frame {name} should fail validation"
            );
        }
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

    // Baseline one-shot strict compile & render.
    let baseline_tree = {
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
        strip_ids_and_tokens(&tree)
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

    // Re-check trip-split semantic equivalence end-to-end via VM.
    let mut vm = IntelligentUiSandbox::new(
        "sid-split".into(),
        "e2".into(),
        vec![],
        Arc::new(AtomicBool::new(false)),
    )
    .unwrap();
    let mut offset = 0u32;
    let mut split_tree: Option<super::protocol::UiNode> = None;
    let mid = src.char_indices().nth(src.chars().count() / 2).unwrap().0;
    let out1 = vm
        .handle_step(StepBody::Source {
            attempt: 0,
            offset,
            chunk: src[..mid].to_owned(),
            eof: false,
        })
        .unwrap();
    offset = out1["consumedTo"].as_u64().unwrap() as u32;
    if let Some(f) = out1.get("frame") {
        let frame: Frame = serde_json::from_value(f.clone()).unwrap();
        split_tree = Some(apply_frame_tree(split_tree.as_ref(), &frame));
        vm.handle_step(StepBody::Accept { rev: frame.rev }).unwrap();
    }
    let out2 = vm
        .handle_step(StepBody::Source {
            attempt: 0,
            offset,
            chunk: src[mid..].to_owned(),
            eof: true,
        })
        .unwrap();
    let frame: Frame = serde_json::from_value(out2["frame"].clone()).unwrap();
    let tree = apply_frame_tree(split_tree.as_ref(), &frame);
    vm.handle_step(StepBody::Accept { rev: frame.rev }).unwrap();
    assert_eq!(strip_ids_and_tokens(&tree), baseline_tree);

    drop(vm);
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

    // 2. Heap exhaustion hits 32 MiB memory limit.
    {
        let vm = IntelligentUiSandbox::new(
            "sid-oom".into(),
            "e1".into(),
            vec![],
            Arc::new(AtomicBool::new(false)),
        )
        .unwrap();
        let err = vm
            .eval_raw_for_security_test("const a = []; for (let i = 0; i < 10000000; i += 1) { a.push('xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx'); }")
            .unwrap_err();
        assert!(
            matches!(
                err.code,
                FailureCode::Text(ref c)
                    if c == "E_OUT_OF_MEMORY" || c == "E_POLL_LIMIT" || c == "E_TIMEOUT"
            ),
            "expected OOM or interrupt, got {err:?}"
        );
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

package main

import (
	"context"
	"encoding/json"
	"errors"
	"google.golang.org/grpc"
	"google.golang.org/grpc/credentials/insecure"
	"google.golang.org/grpc/metadata"
	"google.golang.org/grpc/test/bufconn"
	"net"
	"super-looi/codex-cloud/wire"
	"testing"
)

// Exercise the wire client against a local ThreadService over HTTP/2.
func TestCloudThread(t *testing.T) {
	for _, env := range []string{"asenvcfg_base", "team~asenvcfg_project"} {
		t.Run(env, func(t *testing.T) {
			listener := bufconn.Listen(1 << 20)
			server := grpc.NewServer(grpc.UnknownServiceHandler(func(_ any, stream grpc.ServerStream) error {
				method, _ := grpc.MethodFromServerStream(stream)
				switch method {
				case service + "Prewarm":
					var req wire.Prewarm
					if err := stream.RecvMsg(&req); err != nil {
						return err
					}
					expected := env
					if env == "asenvcfg_base" {
						expected = ""
					}
					if len(req.GetEnvironments().GetValues()) != 1 || req.Environments.Values[0].GetManaged() == nil ||
						req.Environments.Values[0].Managed.ConfigId != expected || req.Deferred != (expected != "") {
						t.Errorf("unexpected environment: %v", &req)
					}
					return stream.SendMsg(&wire.Prepared{Thread: &wire.Thread{Id: "thread-1"}})
				case service + "AddUserMessage":
					var req wire.Add
					if err := stream.RecvMsg(&req); err != nil {
						return err
					}
					if req.ThreadId != "thread-1" || req.MessageId != "message-1" || req.Mode != 3 || req.Input.Values[0].GetText().GetText() != "hello" {
						t.Errorf("unexpected submission: %v", &req)
					}
					return stream.SendMsg(&wire.Admission{MessageId: req.MessageId, Outcome: 1, Turn: &wire.Turn{Id: "turn-1", Status: 4}})
				case service + "ListTurns":
					var req wire.ListTurns
					if err := stream.RecvMsg(&req); err != nil {
						return err
					}
					return stream.SendMsg(&wire.TurnsPage{Data: &wire.Turns{Values: []*wire.Turn{{Id: "turn-1", Status: 1}}}})
				case service + "ListItems":
					var req wire.ListItems
					if err := stream.RecvMsg(&req); err != nil {
						return err
					}
					msg, cursor := "first", "next"
					if req.Cursor == "next" {
						msg, cursor = "last", ""
					}
					return stream.SendMsg(&wire.ItemsPage{Data: &wire.Items{Values: []*wire.Entry{{TurnId: req.TurnId, Item: &wire.Item{AgentMessage: &wire.AgentMessage{Text: msg}}}}}, NextCursor: cursor})
				default:
					t.Errorf("unexpected RPC %s", method)
					return nil
				}
			}))
			go server.Serve(listener)
			defer server.Stop()
			conn, err := grpc.NewClient("passthrough:///test", grpc.WithTransportCredentials(insecure.NewCredentials()), grpc.WithContextDialer(func(context.Context, string) (net.Conn, error) { return listener.Dial() }))
			if err != nil {
				t.Fatal(err)
			}
			defer conn.Close()
			task, f := submit(t.Context(), conn, env, "message-1", "hello")
			if f != nil || task.(map[string]string)["turnId"] != "turn-1" {
				t.Fatalf("submit: %v, %v", task, f)
			}
			value, f := history(t.Context(), conn, "thread-1")
			if f != nil {
				t.Fatal(f)
			}
			state := value.(map[string]any)
			msgs := state["messages"].([]string)
			if state["status"] != "completed" || len(msgs) != 2 || msgs[1] != "last" {
				t.Fatal(state)
			}
		})
	}
}

func TestTraceContextPropagationAndSpans(t *testing.T) {
	const tp = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01"
	const ts = "congo=t61rcWkgMzE"
	t.Setenv("TRACEPARENT", tp)
	t.Setenv("TRACESTATE", ts)

	var seenTp, seenTs string
	listener := bufconn.Listen(1 << 20)
	server := grpc.NewServer(grpc.UnknownServiceHandler(func(_ any, stream grpc.ServerStream) error {
		if md, ok := metadata.FromIncomingContext(stream.Context()); ok {
			if vals := md.Get("traceparent"); len(vals) > 0 {
				seenTp = vals[0]
			}
			if vals := md.Get("tracestate"); len(vals) > 0 {
				seenTs = vals[0]
			}
		}
		method, _ := grpc.MethodFromServerStream(stream)
		switch method {
		case service + "Prewarm":
			return stream.SendMsg(&wire.Prepared{Thread: &wire.Thread{Id: "t-trace"}})
		case service + "AddUserMessage":
			return stream.SendMsg(&wire.Admission{MessageId: "m-1", Outcome: 1, Turn: &wire.Turn{Id: "turn-9"}})
		case service + "ListTurns":
			return stream.SendMsg(&wire.TurnsPage{Data: &wire.Turns{Values: []*wire.Turn{{Id: "turn-9", Status: 1}}}})
		case service + "ListItems":
			return stream.SendMsg(&wire.ItemsPage{Data: &wire.Items{}})
		}
		return nil
	}))
	go server.Serve(listener)
	defer server.Stop()

	conn, err := grpc.NewClient("passthrough:///trace", grpc.WithTransportCredentials(insecure.NewCredentials()), grpc.WithContextDialer(func(context.Context, string) (net.Conn, error) { return listener.Dial() }))
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()

	rec := &traceRecorder{}
	ctx := withSpanRecorder(withTraceMetadata(t.Context()), rec)
	val, f := submit(ctx, conn, "asenvcfg_base", "m-1", "hi")
	if f != nil {
		t.Fatalf("submit failed: %v", f)
	}
	if seenTp != tp || seenTs != ts {
		t.Fatalf("unexpected gRPC metadata: traceparent=%q tracestate=%q", seenTp, seenTs)
	}
	val, f = attachTraceSpans(val, f, rec.spans)
	rawOk, _ := json.Marshal(val)
	var decoded map[string]any
	if err := json.Unmarshal(rawOk, &decoded); err != nil {
		t.Fatal(err)
	}
	spansSlice, ok := decoded["traceSpans"].([]any)
	if !ok || len(spansSlice) != 2 {
		t.Fatalf("expected 2 submit spans, got %v", decoded["traceSpans"])
	}

	failRec := &traceRecorder{}
	failCtx := withSpanRecorder(t.Context(), failRec)
	recordSpan(failCtx, "cloud.connect", 10, 20, errors.New("dial failed"))
	_, attachedFail := attachTraceSpans(nil, failed("cloud.connect", errors.New("dial failed")), failRec.spans)
	rawErr, _ := json.Marshal(attachedFail)
	var errMap map[string]any
	if err := json.Unmarshal(rawErr, &errMap); err != nil {
		t.Fatal(err)
	}
	if errSpans, ok := errMap["traceSpans"].([]any); !ok || len(errSpans) != 1 {
		t.Fatalf("expected traceSpans on failure payload, got %v", errMap)
	}
}

// looi-cloud runs inside the App Linux guest with the same account as its Codex CLI.
package main

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"fmt"
	"google.golang.org/grpc"
	"google.golang.org/grpc/credentials"
	"google.golang.org/grpc/metadata"
	"google.golang.org/grpc/status"
	"os"
	"strings"
	"super-looi/codex-cloud/wire"
	"syscall"
	"time"
)

const service = "/oaiproto.codex_app_server_backend.ThreadService/"

type rpcSpan struct {
	Name        string `json:"name"`
	StartTimeMs int64  `json:"startTimeMs"`
	EndTimeMs   int64  `json:"endTimeMs"`
	Error       string `json:"error,omitempty"`
}

type traceRecorder struct {
	spans []rpcSpan
}

type spanRecorderKey struct{}

func withSpanRecorder(ctx context.Context, rec *traceRecorder) context.Context {
	if rec == nil {
		return ctx
	}
	return context.WithValue(ctx, spanRecorderKey{}, rec)
}

func recordSpan(ctx context.Context, name string, startMs, endMs int64, err error) {
	rec, ok := ctx.Value(spanRecorderKey{}).(*traceRecorder)
	if !ok || rec == nil {
		return
	}
	span := rpcSpan{Name: name, StartTimeMs: startMs, EndTimeMs: endMs}
	if err != nil {
		span.Error = err.Error()
	}
	rec.spans = append(rec.spans, span)
}

func withTraceMetadata(ctx context.Context) context.Context {
	tp := strings.TrimSpace(os.Getenv("TRACEPARENT"))
	ts := strings.TrimSpace(os.Getenv("TRACESTATE"))
	var pairs []string
	if tp != "" {
		pairs = append(pairs, "traceparent", tp)
	}
	if ts != "" {
		pairs = append(pairs, "tracestate", ts)
	}
	if len(pairs) == 0 {
		return ctx
	}
	return metadata.AppendToOutgoingContext(ctx, pairs...)
}

type failure struct {
	Stage      string    `json:"stage"`
	Code       any       `json:"code"`
	Reason     string    `json:"reason"`
	Thread     string    `json:"threadId,omitempty"`
	TraceSpans []rpcSpan `json:"traceSpans,omitempty"`
}

func attachTraceSpans(value any, f *failure, spans []rpcSpan) (any, *failure) {
	if len(spans) == 0 {
		return value, f
	}
	if f != nil {
		f.TraceSpans = spans
		return value, f
	}
	switch v := value.(type) {
	case map[string]any:
		v["traceSpans"] = spans
		return v, nil
	case map[string]string:
		out := make(map[string]any, len(v)+1)
		for k, val := range v {
			out[k] = val
		}
		out["traceSpans"] = spans
		return out, nil
	default:
		return value, nil
	}
}

func failed(stage string, err error) *failure {
	var code any = "ERR_CLOUD_RESPONSE"
	if s, ok := status.FromError(err); ok {
		code = int(s.Code())
		err = errors.New(s.Message())
	}
	var errno syscall.Errno
	if errors.As(err, &errno) {
		code = int(errno)
	}
	return &failure{Stage: stage, Code: code, Reason: err.Error()}
}

func submit(ctx context.Context, c grpc.ClientConnInterface, env, messageID, prompt string) (any, *failure) {
	if strings.TrimSpace(prompt) == "" {
		return nil, failed("cloud.configuration", errors.New("Cloud prompt is empty"))
	}
	prepared := new(wire.Prepared)
	managed := &wire.Environment{}
	if env != "asenvcfg_base" {
		managed.ConfigId = env
	}
	req := &wire.Prewarm{
		Plugins:      &wire.Plugins{Product: "codex"},
		Deferred:     managed.ConfigId != "",
		Environments: &wire.EnvironmentList{Values: []*wire.Selection{{Managed: managed}}},
	}
	prewarmStart := time.Now().UnixMilli()
	err := c.Invoke(ctx, service+"Prewarm", req, prepared)
	recordSpan(ctx, "cloud.prewarm", prewarmStart, time.Now().UnixMilli(), err)
	if err != nil {
		return nil, failed("cloud.prewarm", err)
	}
	thread := prepared.GetThread().GetId()
	if thread == "" {
		return nil, failed("cloud.prewarm", errors.New("Prewarm returned no thread ID"))
	}
	if err := json.NewEncoder(os.Stdout).Encode(map[string]string{"preparedThreadId": thread}); err != nil {
		return nil, failed("cloud.prewarm", err)
	}
	msg := &wire.Add{ThreadId: thread, MessageId: messageID, Mode: 3, Input: &wire.Input{Values: []*wire.UserInput{{Text: &wire.Text{Text: prompt}}}}}
	admitted := new(wire.Admission)
	admitStart := time.Now().UnixMilli()
	err = c.Invoke(ctx, service+"AddUserMessage", msg, admitted)
	if err == nil {
		valid := false
		switch admitted.Outcome {
		case 1, 2:
			valid = admitted.GetTurn().GetId() != ""
		case 3:
			valid = true
		case 4:
			valid = admitted.GetQueued().GetId() != "" && admitted.GetQueued().GetMessageId() == messageID
		}
		if !valid || admitted.MessageId != messageID {
			err = errors.New("AddUserMessage returned an invalid admission receipt")
		}
	}
	recordSpan(ctx, "cloud.admission", admitStart, time.Now().UnixMilli(), err)
	if err != nil {
		f := failed("cloud.admission", err)
		f.Thread = thread
		return nil, f
	}
	return map[string]string{"id": thread, "turnId": admitted.GetTurn().GetId(), "messageId": messageID}, nil
}

func history(ctx context.Context, c grpc.ClientConnInterface, thread string) (any, *failure) {
	page := new(wire.TurnsPage)
	turnsStart := time.Now().UnixMilli()
	turnsErr := c.Invoke(ctx, service+"ListTurns", &wire.ListTurns{ThreadId: thread, Limit: 1, Order: 2}, page)
	recordSpan(ctx, "cloud.history.turns", turnsStart, time.Now().UnixMilli(), turnsErr)
	if turnsErr != nil {
		return nil, failed("cloud.history.turns", turnsErr)
	}
	if page.Data == nil {
		return nil, failed("cloud.history.turns", errors.New("ListTurns returned no data field"))
	}
	if len(page.Data.Values) == 0 {
		return map[string]string{"status": "no_turns"}, nil
	}
	turn := page.Data.Values[0]
	if turn.Id == "" || turn.Status == 0 {
		return nil, failed("cloud.history.turns", errors.New("ListTurns returned an incomplete turn"))
	}
	states := map[int32]string{1: "completed", 2: "interrupted", 3: "failed", 4: "in_progress"}
	state := states[turn.Status]
	if state == "" {
		state = fmt.Sprintf("unknown(%d)", turn.Status)
	}
	var messages []string
	req := &wire.ListItems{ThreadId: thread, TurnId: turn.Id, Order: 1}
	for {
		items := new(wire.ItemsPage)
		itemsStart := time.Now().UnixMilli()
		itemsErr := c.Invoke(ctx, service+"ListItems", req, items)
		recordSpan(ctx, "cloud.history.items", itemsStart, time.Now().UnixMilli(), itemsErr)
		if itemsErr != nil {
			return nil, failed("cloud.history.items", itemsErr)
		}
		if items.Data == nil {
			return nil, failed("cloud.history.items", errors.New("ListItems returned no data field"))
		}
		for _, entry := range items.Data.Values {
			if entry.TurnId != turn.Id {
				return nil, failed("cloud.history.items", errors.New("ListItems returned a different turn"))
			}
			if msg := entry.GetItem().GetAgentMessage(); msg != nil {
				messages = append(messages, msg.Text)
			}
		}
		if items.NextCursor == "" {
			break
		}
		req.Cursor = items.NextCursor
	}
	return map[string]any{"status": state, "turnId": turn.Id, "error": turn.Error, "messages": messages}, nil
}

func run() (any, *failure) {
	auth, authFailure := cloudAccount()
	if authFailure != nil {
		return nil, authFailure
	}
	if len(os.Args) == 2 && os.Args[1] == "credentials" {
		return auth, nil
	}
	rec := &traceRecorder{}
	ctx := withSpanRecorder(withTraceMetadata(context.Background()), rec)
	ctx = metadata.AppendToOutgoingContext(ctx, "authorization", "Bearer "+auth.Tokens.Token, "chatgpt-account-id", auth.Tokens.Account)

	connStart := time.Now().UnixMilli()
	conn, err := grpc.NewClient("dns:///codex-cloud-backend.chatgpt.com:443", grpc.WithTransportCredentials(credentials.NewTLS(&tls.Config{})), grpc.WithDisableRetry(), grpc.WithDefaultCallOptions(grpc.MaxCallRecvMsgSize(64<<20)))
	recordSpan(ctx, "cloud.connect", connStart, time.Now().UnixMilli(), err)
	if err != nil {
		return attachTraceSpans(nil, failed("cloud.connect", err), rec.spans)
	}
	defer conn.Close()
	var value any
	var f *failure
	switch {
	case len(os.Args) == 5 && os.Args[1] == "submit":
		value, f = submit(ctx, conn, os.Args[2], os.Args[3], os.Args[4])
	case len(os.Args) == 3 && os.Args[1] == "status":
		value, f = history(ctx, conn, os.Args[2])
	default:
		return attachTraceSpans(nil, failed("cloud.configuration", errors.New("expected submit ENV MESSAGE_ID PROMPT or status THREAD")), rec.spans)
	}
	if f != nil {
		f.Reason = strings.ReplaceAll(f.Reason, auth.Tokens.Token, "[redacted]")
	}
	return attachTraceSpans(value, f, rec.spans)
}
func main() {
	value, f := run()
	if f != nil {
		json.NewEncoder(os.Stderr).Encode(f)
		os.Exit(1)
	}
	json.NewEncoder(os.Stdout).Encode(value)
}

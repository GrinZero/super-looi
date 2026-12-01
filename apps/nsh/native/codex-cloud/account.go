package main

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"strings"
	"time"
)

// Only these fields leave the guest for the settings directory request.
type account struct {
	Tokens struct {
		Token   string `json:"access_token"`
		Account string `json:"account_id"`
	} `json:"tokens"`
}

func readAccount() (account, error) {
	var a account
	data, err := os.ReadFile("/root/.codex/auth.json")
	if err == nil {
		err = json.Unmarshal(data, &a)
	}
	if err == nil && (a.Tokens.Token == "" || a.Tokens.Account == "") {
		err = errors.New("Cloud requires a ChatGPT account and access token")
	}
	return a, err
}
func expiresBy(token string, deadline time.Time) bool {
	parts := strings.Split(token, ".")
	if len(parts) != 3 {
		return false
	}
	payload, err := base64.RawURLEncoding.DecodeString(parts[1])
	var claims struct{ Exp int64 }
	return err == nil && json.Unmarshal(payload, &claims) == nil && claims.Exp > 0 && claims.Exp <= deadline.Unix()
}

// Codex owns refresh-token rotation and writes the refreshed credentials to auth.json.
func cloudAccount() (account, *failure) {
	a, err := readAccount()
	if err != nil {
		return a, failed("cloud.auth", err)
	}
	if !expiresBy(a.Tokens.Token, time.Now().Add(time.Minute)) {
		return a, nil
	}
	cmd := exec.Command("codex", "-c", `cli_auth_credentials_store="file"`, "app-server")
	in, err := cmd.StdinPipe()
	if err != nil {
		return a, failed("cloud.auth.refresh", err)
	}
	out, err := cmd.StdoutPipe()
	if err != nil {
		return a, failed("cloud.auth.refresh", err)
	}
	if err = cmd.Start(); err != nil {
		return a, failed("cloud.auth.refresh", err)
	}
	defer func() { in.Close(); cmd.Process.Kill(); cmd.Wait() }()
	decoder := json.NewDecoder(out)
	rpc := func(id int, method string, params any) *failure {
		if err := json.NewEncoder(in).Encode(map[string]any{"id": id, "method": method, "params": params}); err != nil {
			return failed("cloud.auth.refresh", err)
		}
		for {
			var reply struct {
				ID    *int
				Error *struct {
					Code    int
					Message string
				}
			}
			if err := decoder.Decode(&reply); err != nil {
				return failed("cloud.auth.refresh", err)
			}
			if reply.ID == nil || *reply.ID != id {
				continue
			}
			if reply.Error != nil {
				return &failure{Stage: "cloud.auth.refresh", Code: reply.Error.Code, Reason: strings.ReplaceAll(reply.Error.Message, a.Tokens.Token, "[redacted]")}
			}
			return nil
		}
	}
	if f := rpc(1, "initialize", map[string]any{"clientInfo": map[string]string{"name": "super-looi", "version": "1"}}); f != nil {
		return a, f
	}
	if err := json.NewEncoder(in).Encode(map[string]string{"method": "initialized"}); err != nil {
		return a, failed("cloud.auth.refresh", err)
	}
	if f := rpc(2, "account/read", map[string]bool{"refreshToken": true}); f != nil {
		return a, f
	}
	a, err = readAccount()
	if err != nil {
		return a, failed("cloud.auth.refresh", err)
	}
	if expiresBy(a.Tokens.Token, time.Now()) {
		return a, &failure{Stage: "cloud.auth.refresh", Code: "ERR_CLOUD_TOKEN_EXPIRED", Reason: "Codex account/read returned with an expired access token in auth.json"}
	}
	return a, nil
}

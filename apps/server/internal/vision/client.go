package vision

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"
)

// Client invokes the one-shot JSON-stdio Python worker.
type Client struct {
	Python    string // path to venv python
	Script    string // path to worker.py
	ModelsDir string // directory holding the MediaPipe .task assets
}

var modelFiles = []string{"hand_landmarker.task", "pose_landmarker_lite.task", "face_landmarker.task"}

// ModelsPresent reports whether the reproducible model assets have been fetched.
func (c Client) ModelsPresent() bool {
	if c.ModelsDir == "" {
		return false
	}
	for _, name := range modelFiles {
		if _, err := os.Stat(filepath.Join(c.ModelsDir, name)); err != nil {
			return false
		}
	}
	return true
}

func (c Client) MissingModels() []string {
	missing := []string{}
	for _, name := range modelFiles {
		if _, err := os.Stat(filepath.Join(c.ModelsDir, name)); err != nil {
			missing = append(missing, name)
		}
	}
	return missing
}

func (c Client) Available() bool {
	if c.Python == "" || c.Script == "" {
		return false
	}
	if _, err := os.Stat(c.Python); err != nil {
		return false
	}
	if _, err := os.Stat(c.Script); err != nil {
		return false
	}
	return true
}

type Request struct {
	ProtocolVersion string         `json:"protocolVersion"`
	JobID           string         `json:"jobId"`
	Kind            string         `json:"kind"`
	Input           map[string]any `json:"input,omitempty"`
	Output          map[string]any `json:"output,omitempty"`
	Options         map[string]any `json:"options,omitempty"`
}

type Response struct {
	ProtocolVersion string `json:"protocolVersion"`
	JobID           string `json:"jobId"`
	OK              bool   `json:"ok"`
	Result          struct {
		Kind         string         `json:"kind"`
		FeaturesPath string         `json:"featuresPath"`
		FrameCount   int            `json:"frameCount"`
		Meta         map[string]any `json:"meta"`
		Health       *struct {
			PythonVersion    string   `json:"pythonVersion"`
			MediapipeVersion string   `json:"mediapipeVersion"`
			MissingModels    []string `json:"missingModels"`
		} `json:"health"`
	} `json:"result"`
	Error *struct {
		Code    string `json:"code"`
		Message string `json:"message"`
	} `json:"error"`
}

// Run executes one worker job with a timeout and bounded stdout.
func (c Client) Run(ctx context.Context, req Request, timeout time.Duration) (Response, error) {
	var resp Response
	if !c.Available() {
		return resp, errors.New("vision worker not installed")
	}
	body, err := json.Marshal(req)
	if err != nil {
		return resp, err
	}
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, c.Python, c.Script)
	cmd.Stdin = bytes.NewReader(body)
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	cmd.Dir = filepath.Dir(c.Script)
	if err := cmd.Run(); err != nil {
		msg := strings.TrimSpace(stderr.String())
		if msg == "" {
			msg = err.Error()
		}
		return resp, fmt.Errorf("worker failed: %s", msg)
	}
	if stdout.Len() > 8<<20 {
		return resp, errors.New("worker response too large")
	}
	if err := json.Unmarshal(stdout.Bytes(), &resp); err != nil {
		return resp, fmt.Errorf("invalid worker response: %w", err)
	}
	if !resp.OK {
		msg := "worker reported failure"
		if resp.Error != nil {
			msg = resp.Error.Code + ": " + resp.Error.Message
		}
		return resp, errors.New(msg)
	}
	return resp, nil
}

func (c Client) Health(ctx context.Context) (Response, error) {
	return c.Run(ctx, Request{ProtocolVersion: "1.0", JobID: fmt.Sprintf("health-%d", time.Now().UnixMilli()), Kind: "health"}, 20*time.Second)
}

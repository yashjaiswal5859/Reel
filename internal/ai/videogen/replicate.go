package videogen

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"

	"reel/internal/config"
)

const replicateBaseURL = "https://api.replicate.com/v1"

func init() {
	Register("replicate", NewReplicate)
}

type replicateClient struct {
	baseURL      string
	apiKey       string
	defaultModel string
	httpClient   *http.Client
	pollInterval time.Duration
}

// NewReplicate creates a VideoGen Strategy backed by Replicate (Minimax / Kling).
func NewReplicate(cfg config.AIConfig) (Strategy, error) {
	if strings.TrimSpace(cfg.ReplicateAPIKey) == "" {
		return nil, errors.New("replicate api key is required")
	}
	model := cfg.ReplicateVideoGenModel
	if model == "" {
		model = cfg.VideoGenModel
	}
	if model == "" {
		model = "minimax/video-01-live"
	}
	return &replicateClient{
		baseURL:      replicateBaseURL,
		apiKey:       cfg.ReplicateAPIKey,
		defaultModel: model,
		httpClient:   sharedHTTPClient,
		pollInterval: defaultPollInterval,
	}, nil
}

// NewReplicateWithBaseURL allows overriding baseURL and httpClient in tests.
func NewReplicateWithBaseURL(baseURL, apiKey, model string, hc *http.Client) Strategy {
	if hc == nil {
		hc = sharedHTTPClient
	}
	return &replicateClient{
		baseURL:      strings.TrimRight(baseURL, "/"),
		apiKey:       apiKey,
		defaultModel: model,
		httpClient:   hc,
		pollInterval: 10 * time.Millisecond,
	}
}

func (r *replicateClient) Name() string { return "replicate" }

func (r *replicateClient) Generate(ctx context.Context, req GenerateRequest) (*GenerateResponse, error) {
	if strings.TrimSpace(req.Prompt) == "" {
		return nil, errors.New("prompt is required")
	}
	model := req.Model
	if model == "" {
		model = r.defaultModel
	}

	input := map[string]any{
		"prompt": req.Prompt,
	}
	if strings.TrimSpace(req.SourceImageURL) != "" {
		input["first_frame_image"] = req.SourceImageURL
	}

	payloadBytes, err := json.Marshal(map[string]any{"input": input})
	if err != nil {
		return nil, err
	}

	endpoint := fmt.Sprintf("%s/models/%s/predictions", r.baseURL, model)
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(payloadBytes))
	if err != nil {
		return nil, err
	}
	httpReq.Header.Set("Authorization", "Bearer "+r.apiKey)
	httpReq.Header.Set("Content-Type", "application/json")
	httpReq.Header.Set("Prefer", "wait=60")

	resp, err := r.httpClient.Do(httpReq)
	if err != nil {
		return nil, fmt.Errorf("replicate videogen request failed: %w", err)
	}
	defer resp.Body.Close()

	body, err := io.ReadAll(io.LimitReader(resp.Body, 4*1024*1024))
	if err != nil {
		return nil, err
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, fmt.Errorf("replicate videogen api error (%d): %s", resp.StatusCode, strings.TrimSpace(string(body)))
	}

	var pred replicatePrediction
	if err := json.Unmarshal(body, &pred); err != nil {
		return nil, fmt.Errorf("decode replicate prediction: %w", err)
	}

	if pred.Status != "succeeded" {
		if pred.URLs.Get == "" {
			return nil, fmt.Errorf("replicate prediction %s status=%s without poll url", pred.ID, pred.Status)
		}
		pred, err = r.poll(ctx, pred.URLs.Get)
		if err != nil {
			return nil, err
		}
	}

	outURL, err := extractReplicateVideoURL(pred.Output)
	if err != nil {
		return nil, err
	}

	vidBytes, err := downloadVideo(ctx, r.httpClient, outURL)
	if err != nil {
		return nil, err
	}

	return &GenerateResponse{
		Provider:   "replicate",
		Model:      model,
		VideoURL:   outURL,
		VideoBytes: vidBytes,
	}, nil
}

type replicatePrediction struct {
	ID     string          `json:"id"`
	Status string          `json:"status"`
	Error  string          `json:"error"`
	Output json.RawMessage `json:"output"`
	URLs   struct {
		Get string `json:"get"`
	} `json:"urls"`
}

func (r *replicateClient) poll(ctx context.Context, url string) (replicatePrediction, error) {
	ticker := time.NewTicker(r.pollInterval)
	defer ticker.Stop()

	for {
		select {
		case <-ctx.Done():
			return replicatePrediction{}, ctx.Err()
		case <-ticker.C:
			req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
			if err != nil {
				return replicatePrediction{}, err
			}
			req.Header.Set("Authorization", "Bearer "+r.apiKey)
			resp, err := r.httpClient.Do(req)
			if err != nil {
				return replicatePrediction{}, err
			}
			body, err := io.ReadAll(io.LimitReader(resp.Body, 2*1024*1024))
			resp.Body.Close()
			if err != nil {
				return replicatePrediction{}, err
			}

			var pred replicatePrediction
			if err := json.Unmarshal(body, &pred); err != nil {
				return replicatePrediction{}, err
			}
			switch pred.Status {
			case "succeeded":
				return pred, nil
			case "failed", "canceled":
				return replicatePrediction{}, fmt.Errorf("replicate prediction %s: %s", pred.Status, pred.Error)
			}
		}
	}
}

func extractReplicateVideoURL(raw json.RawMessage) (string, error) {
	var single string
	if err := json.Unmarshal(raw, &single); err == nil && single != "" {
		return single, nil
	}
	var list []string
	if err := json.Unmarshal(raw, &list); err == nil && len(list) > 0 {
		return list[0], nil
	}
	return "", errors.New("replicate prediction returned no output video url")
}

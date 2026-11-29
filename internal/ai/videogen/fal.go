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

const (
	falQueueBaseURL     = "https://queue.fal.run"
	maxVideoDownload    = 150 * 1024 * 1024 // 150MB cap per generated clip
	defaultPollInterval = 3 * time.Second
)

var sharedHTTPClient = &http.Client{
	Timeout: 5 * time.Minute,
	Transport: &http.Transport{
		MaxIdleConns:        32,
		MaxIdleConnsPerHost: 16,
		IdleConnTimeout:     90 * time.Second,
	},
}

func init() {
	Register("fal", NewFal)
}

type falClient struct {
	baseURL      string
	apiKey       string
	defaultModel string
	httpClient   *http.Client
	pollInterval time.Duration
}

// NewFal creates a VideoGen Strategy backed by fal.ai (e.g. Kling Video Image-to-Video).
func NewFal(cfg config.AIConfig) (Strategy, error) {
	if strings.TrimSpace(cfg.FalAPIKey) == "" {
		return nil, errors.New("fal api key is required")
	}
	model := cfg.FalVideoGenModel
	if model == "" {
		model = cfg.VideoGenModel
	}
	if model == "" {
		model = "fal-ai/kling-video/v2/master/image-to-video"
	}
	return &falClient{
		baseURL:      falQueueBaseURL,
		apiKey:       cfg.FalAPIKey,
		defaultModel: model,
		httpClient:   sharedHTTPClient,
		pollInterval: defaultPollInterval,
	}, nil
}

// NewFalWithBaseURL allows overriding baseURL and httpClient in tests.
func NewFalWithBaseURL(baseURL, apiKey, model string, hc *http.Client) Strategy {
	if hc == nil {
		hc = sharedHTTPClient
	}
	return &falClient{
		baseURL:      strings.TrimRight(baseURL, "/"),
		apiKey:       apiKey,
		defaultModel: model,
		httpClient:   hc,
		pollInterval: 10 * time.Millisecond,
	}
}

func (f *falClient) Name() string { return "fal" }

func (f *falClient) Generate(ctx context.Context, req GenerateRequest) (*GenerateResponse, error) {
	if strings.TrimSpace(req.Prompt) == "" {
		return nil, errors.New("prompt is required")
	}
	model := req.Model
	if model == "" {
		model = f.defaultModel
	}

	dur := "5"
	if req.DurationSec > 6.5 {
		dur = "10"
	}

	payload := map[string]any{
		"prompt":   req.Prompt,
		"duration": dur,
	}
	if strings.TrimSpace(req.SourceImageURL) != "" {
		payload["image_url"] = req.SourceImageURL
	}

	bodyBytes, err := json.Marshal(payload)
	if err != nil {
		return nil, err
	}

	submitURL := fmt.Sprintf("%s/%s", f.baseURL, strings.TrimPrefix(model, "/"))
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, submitURL, bytes.NewReader(bodyBytes))
	if err != nil {
		return nil, err
	}
	httpReq.Header.Set("Authorization", "Key "+f.apiKey)
	httpReq.Header.Set("Content-Type", "application/json")

	resp, err := f.httpClient.Do(httpReq)
	if err != nil {
		return nil, fmt.Errorf("fal videogen request failed: %w", err)
	}
	defer resp.Body.Close()

	respBody, err := io.ReadAll(io.LimitReader(resp.Body, 4*1024*1024))
	if err != nil {
		return nil, err
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, fmt.Errorf("fal videogen api error (%d): %s", resp.StatusCode, strings.TrimSpace(string(respBody)))
	}

	// Synchronous response if video.url is already present.
	if videoURL := extractFalVideoURL(respBody); videoURL != "" {
		vidBytes, err := downloadVideo(ctx, f.httpClient, videoURL)
		if err != nil {
			return nil, err
		}
		return &GenerateResponse{
			Provider:   "fal",
			Model:      model,
			VideoURL:   videoURL,
			VideoBytes: vidBytes,
		}, nil
	}

	// Queue response: poll status_url / response_url.
	var queued struct {
		StatusURL   string `json:"status_url"`
		ResponseURL string `json:"response_url"`
	}
	if err := json.Unmarshal(respBody, &queued); err != nil || queued.ResponseURL == "" {
		return nil, fmt.Errorf("unexpected fal videogen response: %s", strings.TrimSpace(string(respBody)))
	}

	statusURL := queued.StatusURL
	if statusURL == "" {
		statusURL = queued.ResponseURL
	}

	videoURL, err := f.pollUntilReady(ctx, statusURL, queued.ResponseURL)
	if err != nil {
		return nil, err
	}

	vidBytes, err := downloadVideo(ctx, f.httpClient, videoURL)
	if err != nil {
		return nil, err
	}

	return &GenerateResponse{
		Provider:   "fal",
		Model:      model,
		VideoURL:   videoURL,
		VideoBytes: vidBytes,
	}, nil
}

func (f *falClient) pollUntilReady(ctx context.Context, statusURL, responseURL string) (string, error) {
	ticker := time.NewTicker(f.pollInterval)
	defer ticker.Stop()

	for {
		select {
		case <-ctx.Done():
			return "", ctx.Err()
		case <-ticker.C:
			req, err := http.NewRequestWithContext(ctx, http.MethodGet, statusURL, nil)
			if err != nil {
				return "", err
			}
			req.Header.Set("Authorization", "Key "+f.apiKey)
			resp, err := f.httpClient.Do(req)
			if err != nil {
				return "", err
			}
			body, err := io.ReadAll(io.LimitReader(resp.Body, 2*1024*1024))
			resp.Body.Close()
			if err != nil {
				return "", err
			}

			var st struct {
				Status string `json:"status"`
				Error  string `json:"error"`
			}
			_ = json.Unmarshal(body, &st)

			switch strings.ToUpper(st.Status) {
			case "FAILED":
				return "", fmt.Errorf("fal videogen failed: %s", st.Error)
			case "COMPLETED":
				if u := extractFalVideoURL(body); u != "" {
					return u, nil
				}
				return f.fetchResult(ctx, responseURL)
			}
		}
	}
}

func (f *falClient) fetchResult(ctx context.Context, responseURL string) (string, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, responseURL, nil)
	if err != nil {
		return "", err
	}
	req.Header.Set("Authorization", "Key "+f.apiKey)
	resp, err := f.httpClient.Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(io.LimitReader(resp.Body, 2*1024*1024))
	if err != nil {
		return "", err
	}
	u := extractFalVideoURL(body)
	if u == "" {
		return "", errors.New("fal videogen completed without video url")
	}
	return u, nil
}

func extractFalVideoURL(body []byte) string {
	var parsed struct {
		Video struct {
			URL string `json:"url"`
		} `json:"video"`
	}
	if err := json.Unmarshal(body, &parsed); err == nil && parsed.Video.URL != "" {
		return parsed.Video.URL
	}
	return ""
}

func downloadVideo(ctx context.Context, hc *http.Client, url string) ([]byte, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return nil, fmt.Errorf("create video download request: %w", err)
	}
	resp, err := hc.Do(req)
	if err != nil {
		return nil, fmt.Errorf("download video: %w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, fmt.Errorf("video download status %d", resp.StatusCode)
	}
	data, err := io.ReadAll(io.LimitReader(resp.Body, maxVideoDownload))
	if err != nil {
		return nil, fmt.Errorf("read video bytes: %w", err)
	}
	return data, nil
}
